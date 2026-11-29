import { explicitStop, normalized, overlapType } from './conversation.mjs';

export class InterruptionController {
  local(state, candidate, spoken, elapsed) {
    candidate.echo ||= !!state.echo_dominated;
    const echo = !!state.echo_dominated || (!state.speech_active && candidate.echo);
    const duration = state.speech_duration_ms ?? 0;
    const type = overlapType(state.current_utterance, duration, spoken, echo);
    const explicit = explicitStop(state.current_utterance) || /[?？]\s*$/u.test(state.current_utterance);
    const matchesOutput = type === 'noise_or_echo' || (type === 'interruption' && echo &&
      normalized(spoken).includes(normalized(state.current_utterance)));
    if (matchesOutput || (echo && !state.current_utterance)) return state.speech_active ? null : 'echo';
    if ((type === 'interruption' && (explicit || duration >= 550)) || (!state.speech_active && type === 'acknowledgment')) return type;
    if (echo && state.speech_active) return null;
    if (!state.speech_active && !state.current_utterance && state.pause_ms >= 400) return 'noise';
    if (elapsed >= (candidate.requested ? 1450 : 1100)) {
      if (echo) return 'echo';
      if (type === 'acknowledgment') return 'acknowledgment';
      if (!state.speech_active && duration < 550 && !explicit) return 'noise';
      return state.current_utterance || state.speech_active ? 'interruption' : 'noise';
    }
    return null;
  }

  semantic(answers, state) {
    const intent = answers.interruption_intent.noul;
    const acknowledgment = answers.user_backchannel.noul;
    if (acknowledgment >= .72 && intent < .35) return 'acknowledgment';
    if (intent >= .75 && !state.echo_dominated) return 'interruption';
    const { choice, probabilities } = answers.interruption_type;
    if (choice === 'noise_or_echo' && state.echo_dominated) return 'echo';
    if (choice !== 'uncertain' && choice !== 'noise_or_echo' && probabilities[choice] >= .65) return choice;
    return null;
  }
}
