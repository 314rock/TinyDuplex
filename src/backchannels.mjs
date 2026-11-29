import { normalized } from './conversation.mjs';
import { REACTIONS } from './reactions.mjs';

export const NATURALNESS = {
  conservative: { cooldown: 6500, limit: 1, overlap: false, threshold: .72, preface: false },
  natural: { cooldown: 3500, limit: 3, overlap: true, threshold: .50, preface: true },
  expressive: { cooldown: 2500, limit: 4, overlap: true, threshold: .48, preface: true },
};

const critical = words => words.filter(word => /^(?:не|ні|але|стоп|зачекай|not|no|but|stop|\d+)$/u.test(word));

export class BackchannelController {
  constructor(metrics, settings) {
    this.metrics = metrics;
    this.policy = { ...NATURALNESS[settings.naturalness] ?? NATURALNESS.natural, ...settings.backchannelPolicy };
    this.starts = [];
  }

  reject(reason) {
    if (this.pending) this.metrics.step(this.pending.trace, 'rejected', reason);
    this.pending = null;
  }

  offer(state, answers, trace, now) {
    const { choice, probabilities } = answers.backchannel_type;
    const score = answers.backchannel_appropriate.noul;
    const upcoming = answers.backchannel_upcoming?.noul ?? 0;
    const upcomingThreshold = this.policy.upcoming ?? .55;
    const safe = answers.sensitive_context.noul < .18;
    const isNeutral = REACTIONS[choice]?.overlap === true;
    const threshold = this.policy.threshold + (isNeutral ? 0 : .16);
    Object.assign(trace, { score: probabilities[choice], timing: score, upcoming, sensitive: answers.sensitive_context.noul,
      gate: { threshold, upcoming: upcomingThreshold, sensitive: .18 }, category: choice, speech_active: state.speech_active,
      pause_ms: state.pause_ms, assistant_speaking: state.assistant_speaking });
    if (!safe || probabilities[choice] < .38 || (score < threshold && upcoming < upcomingThreshold) || (!isNeutral && score < threshold)) {
      const reason = !safe ? 'SENSITIVE_CONTEXT' : probabilities[choice] < .38 ? 'LOW_REACTION_SCORE' : 'LOW_APPROPRIATENESS';
      this.reject('DECISION_REPLACED');
      this.metrics.step(trace, 'rejected', reason);
      return;
    }
    this.reject('DECISION_REPLACED');
    this.pending = { trace, turn: state.user_turn_id, revision: state.transcript_revision, text: normalized(state.current_utterance),
      category: choice, isNeutral, score, upcoming, createdAt: now, expiresAt: now + (this.policy.ttlMs ?? 1500) };
    trace.recommended = true;
    this.metrics.step(trace, 'permission_granted');
    this.metrics.step(trace, 'waiting_for_boundary');
  }

  select(state, now, hasOutput, findClip, { preface = false } = {}) {
    const item = this.pending;
    if (!item) return null;
    if (item.turn !== state.user_turn_id || now > item.expiresAt) { this.reject('DECISION_EXPIRED'); return null; }
    const words = normalized(state.current_utterance).split(' ');
    const original = item.text.split(' ');
    if (original.some((word, index) => word !== words[index]) || critical(words).join(' ') !== critical(original).join(' ')) {
      this.reject('TRANSCRIPT_CHANGED'); return null;
    }
    const trough = state.speech_active && !preface && this.policy.overlap && item.isNeutral && item.upcoming >= .65;
    const boundary = trough ? state.local_trough_ms : state.pause_ms;
    if (hasOutput || (state.speech_active && !trough) || state.speech_duration_ms < (this.policy.minimumSpeechMs ?? 1800) ||
        boundary < (this.policy.minimumPauseMs ?? 100) || boundary > (preface ? 1800 : this.policy.maximumPauseMs ?? 700)) return null;
    if (preface && (!this.policy.preface || !item.isNeutral || item.score < .65)) return null;
    if (!preface && state.eou_probability > .82) return null;
    this.starts = this.starts.filter(at => now - at < 15000);
    if (this.starts.length >= this.policy.limit || now - (this.starts.at(-1) ?? -Infinity) < this.policy.cooldown) {
      this.reject('COOLDOWN'); return null;
    }
    this.metrics.step(item.trace, 'boundary_detected');
    const clip = findClip(item.category);
    item.trace.clip_available = !!clip;
    if (!clip) { this.reject('NO_AUDIO_CLIP'); return null; }
    if (trough && clip.allowsOverlap !== true) return null;
    this.pending = null;
    this.starts.push(now);
    this.metrics.step(item.trace, 'audio_selected');
    return { ...item, clip };
  }
}
