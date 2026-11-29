import { labeledPhrases, loadSpeech, Output, playedPrefix, prefetchedChunks, shortOpening, voiceOptions } from './audio.mjs';
import { BackchannelController } from './backchannels.mjs';
import { createAudioRing } from './dsp.mjs';
import { InterruptionController } from './interruption.mjs';
import { DUPLEX_OVERLAP_QUESTIONS, DUPLEX_PREDICTION_QUESTIONS, DUPLEX_TURN_QUESTIONS,
  fuse, LEGACY_TURN_QUESTIONS, normalized, overlapType, OVERLAP_QUESTIONS, PACES, PREDICTION_QUESTIONS,
  reactionCandidate, REUSE_QUESTIONS, Transcript, TURN_QUESTIONS } from './conversation.mjs';
import { Metrics } from './metrics.mjs';
import { decide, streamReply } from './openrouter.mjs';

const contextClass = () => globalThis.AudioContext ?? globalThis.webkitAudioContext;
const localReply = {
  uk: 'Я почула: ', en: 'I heard: ', ru: 'Я услышала: ',
};
export const ASR_QUEUE_MS = [400, 800, 1600];
export const ASR_FRAME_MS = 40;
export const DUPLEX_PROFILES = { A: 'A', B: 'A', C: 'A', D: 'C', E: 'D', F: 'E' };
const criticalTokens = text => normalized(text).match(/\b\d+\b|(?<!\p{L})(?:не|ні|без|ніколи|not|no|never)(?!\p{L})/gu)?.join(' ') ?? '';

export class Duplex {
  constructor(settings, { update, error, cue }) {
    this.settings = settings;
    this.update = update;
    this.error = error;
    this.cue = cue;
    this.signal = new AbortController();
    this.metrics = new Metrics();
    const cloud = !!settings.key;
    this.profile = Object.hasOwn(DUPLEX_PROFILES, settings.duplexProfile) ? settings.duplexProfile : 'A';
    this.extended = this.profile !== 'A';
    this.echoEnabled = ['C', 'D', 'E', 'F'].includes(this.profile);
    if (this.echoEnabled) this.interruption = new InterruptionController();
    if (this.extended) this.backchannels = new BackchannelController(this.metrics, settings);
    const experiment = this.extended ? DUPLEX_PROFILES[this.profile] : settings.experiment;
    this.experiment = cloud && settings.mode === 'D' && ['B', 'C', 'D', 'E'].includes(experiment) ? experiment : 'A';
    this.turnQuestions = this.extended ? DUPLEX_TURN_QUESTIONS : settings.decisionSchema === 'legacy' ? LEGACY_TURN_QUESTIONS : TURN_QUESTIONS;
    this.predictQuestions = this.extended ? DUPLEX_PREDICTION_QUESTIONS : PREDICTION_QUESTIONS;
    this.overlapQuestions = this.echoEnabled ? DUPLEX_OVERLAP_QUESTIONS : OVERLAP_QUESTIONS;
    this.metrics.session = Object.freeze({
      mode: settings.mode,
      llm: cloud ? settings.llm : null,
      decisions: cloud && ['C', 'D'].includes(settings.mode) ? settings.decision : null,
      backchannels: cloud && settings.mode === 'D' && settings.cooldown > 0,
      speculation: cloud ? this.experiment !== 'A' : settings.pace === 'responsive' && settings.mode !== 'A',
      cloud,
      experiment: cloud ? this.experiment : 'Локальна',
      decision_schema: this.turnQuestions === LEGACY_TURN_QUESTIONS ? 'legacy' : 'independent',
      duplex_profile: this.profile, naturalness: settings.naturalness ?? 'natural',
      ...(this.backchannels && { backchannel_policy: Object.freeze({ ...this.backchannels.policy }) }),
      asr_queue_ms: ASR_QUEUE_MS.includes(settings.asrQueueMs) ? settings.asrQueueMs : ASR_QUEUE_MS[0],
    });
    this.transcript = new Transcript();
    this.history = [];
    this.historyVersion = 0;
    this.epoch = 1;
    this.pendingFrames = 0;
    this.lastRingEnd = null;
    this.asrBacklog = [];
    this.sequence = 0;
    this.decisionAt = -Infinity;
    this.checkedPauseBucket = -1;
    this.outputState = 'silent';
    this.generationState = 'idle';
    this.assistantOutputActive = false;
    this.cues = [];
    this.utteranceStart = null;
    this.pauseAt = null;
    this.inputTiming = {};
    this.lastSpoken = '';
    this.latestAction = 'Готово до розмови';
  }

  setOutputGain(targetGain, rampMs = 14) {
    this.gate?.port.postMessage({ targetGain, rampMs });
  }

  syncAssistantActive() {
    const active = ['speaking', 'backchannel', 'ducked'].includes(this.outputState);
    if (active !== this.assistantOutputActive) {
      this.assistantOutputActive = active;
      this.capture?.port.postMessage({ type: 'assistant', active });
    }
  }

  get semantic() { return !!this.settings.key && ['C', 'D'].includes(this.settings.mode); }
  get active() { return !this.signal.signal.aborted; }

  duplexState() {
    return {
      input: { capturing: !!this.ready && !this.muted, userSpeaking: !!this.speaking,
        asrActive: !!this.ready && !this.muted, echoSuspected: this.isEchoDominant(this.context?.currentTime) },
      output: { assistantSpeaking: !!this.reply?.approved && !!this.reply.started, backchannelPlaying: !!this.cueAbort,
        ducked: this.outputState === 'ducked' },
      conversation: { userTurnActive: !!this.utteranceStart, assistantTurnActive: !!this.reply?.approved, interruptionCandidate: !!this.overlap },
      generation: { llmActive: !!this.reply && !this.reply.done, ttsActive: !!this.reply?.ttsStreamOpen,
        speculative: !!this.reply?.speculative && !this.reply.approved },
    };
  }

  isEchoDominant(at) {
    return (this.echoWindows?.filter(window =>
      window.at <= at + .03 && window.at >= at - .28 && window.score >= .85 && !window.doubleTalk
    ).length ?? 0) >= 2;
  }

  async start({ replayContext, prepareCues } = {}) {
    const signal = this.signal.signal;
    if (!replayContext && (!navigator.mediaDevices?.getUserMedia || !contextClass())) throw new Error('Потрібні HTTPS або localhost та доступ до мікрофона');
    const Context = contextClass();
    this.replay = !!replayContext;
    this.context = replayContext ?? new Context({ latencyHint: 'interactive' });
    this.ring = typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated
      ? createAudioRing(65536) : null;
    const mic = replayContext ? null : navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    } }).then(stream => {
      if (!this.active) stream.getTracks().forEach(track => track.stop());
      signal.throwIfAborted();
      this.media = stream;
      return stream;
    });
    const asr = new Promise((resolve, reject) => {
      this.worker = new Worker(new URL('../workers/asr.worker.mjs', import.meta.url), { type: 'module' });
      this.worker.onerror = () => this.ready ? this.fail('Помилка виконання TinyASR') : reject(new Error('Помилка запуску TinyASR'));
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'ready') { this.metrics.peak('asr_wasm_bytes', data.bytes); resolve(); }
        if (data.type === 'error') this.ready ? this.fail(data.detail) : reject(new Error(data.detail));
        if (data.type === 'events') this.asr(data);
      };
      this.worker.postMessage({ type: 'init', language: this.settings.language, epoch: this.epoch,
        ...(this.ring && { ringSab: this.ring.sab, ringCapacity: this.ring.capacity }) });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const tts = loadSpeech(signal, ({ loadedBytes, totalBytes }) => {
      this.latestAction = `Завантаження голосу · ${(loadedBytes / 1e6).toFixed(0)} / ${(totalBytes / 1e6).toFixed(0)} МБ`;
      this.update();
    }, { mode: 'w4a8-asym', warmup: !replayContext, language: this.settings.language, voice: this.settings.voice }).then(({ sdk, model }) => {
      if (!this.active) sdk.dispose();
      signal.throwIfAborted();
      this.tts = sdk;
      this.metrics.peak('tts_wasm_bytes', model.linearMemoryBytes);
    });
    await Promise.all([mic, asr, tts, this.context.resume(),
      this.context.audioWorklet.addModule(new URL('../workers/microphone.worklet.mjs', import.meta.url)),
      prepareCues?.(this.context)]);
    signal.throwIfAborted();
    this.capture = new AudioWorkletNode(this.context, 'duplex-microphone', {
      numberOfInputs: this.echoEnabled ? 2 : 1, channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
      processorOptions: { threshold: this.settings.vad, echoGuard: this.echoEnabled,
        ...(this.ring && { ringSab: this.ring.sab, ringCapacity: this.ring.capacity }) },
    });
    this.gate = new AudioWorkletNode(this.context, 'duplex-output', { numberOfInputs: this.extended ? 3 : 2, outputChannelCount: [1] });
    this.gate.port.postMessage({ useGateInput: false, targetGain: 1 });
    this.gate.port.postMessage(this.settings.mode !== 'A');
    const mix = this.context.createGain();
    mix.connect(this.gate);
    this.mix = mix;
    this.output = new Output(this.context, mix);
    if (this.extended) {
      this.cueMix = this.context.createGain();
      this.cueMix.connect(this.gate, 0, 2);
      this.cueOutput = new Output(this.context, this.cueMix);
    }
    // Pure DAG (no feedback cycle): actual post-gain, post-cueMix speaker signal feeds EchoGuard.
    if (this.echoEnabled) this.gate.connect(this.capture, 0, 1);
    // Keep capture pulled every render quantum while guaranteeing microphone never reaches speakers.
    this.captureSink = this.context.createGain();
    this.captureSink.gain.value = 0;
    this.capture.connect(this.captureSink).connect(this.context.destination);
    if (replayContext) {
      this.silentOutput = this.context.createGain();
      this.silentOutput.gain.value = 0;
      this.gate.connect(this.silentOutput).connect(this.context.destination);
    } else {
      this.source = this.context.createMediaStreamSource(this.media);
      this.source.connect(this.capture);
      this.gate.connect(this.context.destination);
      const track = this.media.getAudioTracks()[0];
      track.addEventListener('ended', () => { if (this.active) this.fail('Мікрофон від’єднано'); });
      this.trackSettings = track.getSettings();
    }
    this.ready = true;
    this.capture.port.onmessage = ({ data }) => this.captureEvent(data);
    this.latestAction = this.replay ? 'Відтворення запису готове' : 'Мікрофон активний';
    this.metrics.event(this.replay ? 'replay' : 'microphone', 'ready');
    this.tickTimer = setInterval(() => { this.tick(); this.update(); }, this.extended ? 35 : 75);
    this.update();
  }

  fail(message) { this.stop(); this.error(message); }

  captureEvent(data) {
    if (!this.active) return;
    if (data.type === 'pcm') this.capture.port.postMessage('credit');
    if (data.type === 'pcm-ring' && Number.isInteger(data.ringPos)) {
      this.lastRingEnd = (data.ringPos + 640) | 0;
    }
    if (this.muted) {
      if (data.type === 'pcm' && data.pcm?.buffer instanceof ArrayBuffer) {
        this.capture?.port.postMessage({ type: 'recycle', buffer: data.pcm.buffer }, [data.pcm.buffer]);
      } else if (data.type === 'pcm-ring' && this.lastRingEnd !== null) {
        this.worker?.postMessage({ type: 'ring-advance', to: this.lastRingEnd });
      }
      return;
    }
    if (data.type === 'level') { this.level = data.rms; this.troughMs = data.quiet_ms; }
    if (data.type === 'echo') {
      this.echoEvidence = data;
      this.echoWindows ??= [];
      this.echoWindows.push(data);
      if (this.echoWindows.length > 25) this.echoWindows.shift();
      if (data.score >= .85 && !data.doubleTalk) this.metrics.count('echo_candidate_windows');
    }
    if (data.type === 'vad') this.vad(data);
    if (data.type !== 'pcm' && data.type !== 'pcm-ring') return;
    if (data.dropped) {
      this.metrics.count('capture_dropped_frames', data.dropped);
      this.metrics.count('capture_dropped_vad_speech', data.droppedSpeech ?? 0);
      this.metrics.count('capture_lost_audio_ms', data.dropped * ASR_FRAME_MS);
    }
    this.metrics.record('capture_worklet_to_main_ms', (this.context.currentTime - data.at) * 1000);
    this.metrics.count('asr_input_frames');
    if (Number.isFinite(data.sequence)) {
      if (this.captureSequence !== undefined && data.sequence > this.captureSequence + 1) {
        this.metrics.peak('capture_largest_gap_ms', (data.sequence - this.captureSequence - 1) * ASR_FRAME_MS);
      }
      this.captureSequence = data.sequence;
    }
    const slots = this.pendingFrames + this.asrBacklog.length;
    if (slots * ASR_FRAME_MS >= this.metrics.session.asr_queue_ms) {
      // Unified speech-priority eviction for both MessagePort PCM and random-access SAB ring slots.
      const spare = this.echoEnabled && data.speech ? this.asrBacklog.findIndex(frame => !frame.speech) : -1;
      if (spare < 0) { this.dropFrame(data); return; }
      this.dropFrame(this.asrBacklog.splice(spare, 1)[0]);
    }
    data.queuedAt = performance.timeOrigin + performance.now();
    if (this.echoEnabled || data.type === 'pcm-ring') {
      this.asrBacklog.push(data);
      this.metrics.peak('asr_queue_audio_ms', (this.pendingFrames + this.asrBacklog.length) * ASR_FRAME_MS);
      this.flushASR();
    } else this.sendFrame(data);
  }

  dropFrame(data) {
    this.metrics.count('asr_dropped_frames');
    this.metrics.count('asr_lost_audio_ms', ASR_FRAME_MS);
    this.metrics.count(data.speech ? 'asr_dropped_vad_speech' : 'asr_dropped_vad_quiet');
    if (data.speech) this.metrics.count('asr_lost_speech_ms', ASR_FRAME_MS);
    if (this.reply?.ttsStreamOpen) this.metrics.count('asr_dropped_while_tts_stream_open');
    if (data.type === 'pcm' && data.pcm?.buffer instanceof ArrayBuffer) {
      this.capture?.port.postMessage({ type: 'recycle', buffer: data.pcm.buffer }, [data.pcm.buffer]);
    } else if (data.type === 'pcm-ring' && Number.isInteger(data.ringPos) && !this.asrBacklog.length && this.pendingFrames === 0) {
      this.worker?.postMessage({ type: 'ring-advance', to: (data.ringPos + 640) | 0 });
    }
  }

  flushASR() {
    if (!this.active || this.muted) return;
    while (this.pendingFrames < 2 && this.asrBacklog.length) this.sendFrame(this.asrBacklog.shift());
  }

  sendFrame(data) {
    this.pendingFrames++;
    this.metrics.peak('asr_queue_audio_ms', this.pendingFrames * ASR_FRAME_MS);
    if (Number.isFinite(data.sequence)) {
      if (this.asrSequence !== undefined && data.sequence > this.asrSequence + 1) {
        this.metrics.peak('asr_largest_input_gap_ms', (data.sequence - this.asrSequence - 1) * ASR_FRAME_MS);
      }
      this.asrSequence = data.sequence;
    }
    if (data.type === 'pcm-ring') {
      this.worker.postMessage({ type: 'pcm-ring', ringPos: data.ringPos, at: data.at, sequence: data.sequence,
        epoch: this.epoch, speech: data.speech, sentAt: data.queuedAt });
    } else {
      this.worker.postMessage({ type: 'pcm', pcm: data.pcm, at: data.at, sequence: data.sequence, epoch: this.epoch,
        speech: data.speech, sentAt: data.queuedAt }, [data.pcm.buffer]);
    }
  }

  vad({ active, at, edge, echoAtGate }) {
    const now = performance.now();
    const estimate = now - Math.max(0, this.context.currentTime - edge) * 1000;
    // Ignore assistant's own speaker echo detected by EchoGuard during playback.
    if (active && this.echoEnabled && (echoAtGate || this.isEchoDominant(at)) && (this.reply?.approved || this.cueAbort)) {
      this.metrics.count('echo_vad_suppressed');
      return;
    }
    this.speaking = active;
    if (active || !this.predictingTurn) this.dropDecision(active ? 'SPEECH_RESUMED' : 'PAUSE_STARTED');
    if (active) {
      this.inputTiming.speech_start ??= estimate;
      delete this.inputTiming.speech_end;
      delete this.inputTiming.vad_pause;
      delete this.inputTiming.eou;
      this.metrics.record('vad_start_estimate_ms', (at - edge) * 1000);
      this.metrics.event('vad', 'speech start');
      this.pauseAt = null;
      this.eou = null;
      this.utteranceStart ??= estimate;
      this.checkedRevision = null;
      this.checkedPauseBucket = -1;
      this.closeReaction('SPEECH_RESUMED');
      this.lastDecision = null;
      if (this.settings.mode !== 'A') {
        if (this.outputState === 'backchannel' && !this.activeCueOverlap) this.stopCue('SPEECH_RESUMED');
        if (this.reply && !this.reply.approved && this.experiment !== 'E') this.cancelReply('Користувач продовжив говорити', 'SPEECH_RESUMED');
        if (this.reply?.approved) {
          if (!this.reply.started) this.cancelReply('Нова репліка перед відтворенням');
          else if (!this.overlap) {
            this.overlap = { startedAt: now };
            // Always soft-pause playback (with click-free fade) so words are never skipped silently.
            this.output.pause();
            this.setOutputGain(0.07, 14);
            this.outputState = 'ducked';
            this.syncAssistantActive();
            this.metrics.record('barge_in_main_estimate_ms', now - estimate);
            this.metrics.event('playback', 'duck');
          }
        } else if (this.echoEnabled && now - (this.lastOutputAt ?? -Infinity) < 260 && !this.overlap) {
          this.overlap = { startedAt: now, tail: true };
        }
      }
    } else {
      this.pauseAt = estimate;
      this.inputTiming.speech_end = estimate;
      this.inputTiming.vad_pause = now;
      this.checkedRevision = null;
      this.checkedPauseBucket = -1;
      this.metrics.event('vad', 'speech end');
    }
    this.update();
  }

  asr(data) {
    if (data.recycle instanceof ArrayBuffer) {
      this.capture?.port.postMessage({ type: 'recycle', buffer: data.recycle }, [data.recycle]);
    }
    if (Number.isFinite(data.ms)) this.pendingFrames = Math.max(0, this.pendingFrames - 1);
    if (data.epoch !== this.epoch || this.muted || !this.active) { this.flushASR(); return; }
    this.metrics.peak('asr_wasm_bytes', data.bytes);
    this.metrics.record('asr_rtf', data.ms / ASR_FRAME_MS);
    this.metrics.record('asr_worker_queue_ms', data.queueMs);
    this.metrics.record('asr_wasm_push_ms', data.wasmMs);
    if (data.events.some(event => event.type === 'commit' || event.type === 'eou')) {
      this.metrics.record('asr_push_with_eou_or_commit_ms', data.wasmMs);
    }
    const now = performance.now();
    const first = !this.transcript.text;
    const changed = this.transcript.apply(data.events, now);
    if (changed) {
      if (first) this.inputTiming.asr_first ??= now;
      this.metrics.event('asr', first ? 'first partial' : 'revision');
      if (first && this.utteranceStart !== null) this.metrics.record('asr_partial_from_vad_ms', now - this.utteranceStart);
      this.dropDecision('TRANSCRIPT_CHANGED');
      this.closeReaction('TRANSCRIPT_CHANGED');
      this.lastDecision = null;
      this.checkedPauseBucket = -1;
      if (this.reply && !this.reply.approved && this.reply.match !== normalized(this.transcript.text)) {
        if (this.reply.validation?.match === normalized(this.transcript.text)) {
          this.reply.validation.revision = this.transcript.revision;
        } else if (!this.canVerifySpeculation(this.reply)) this.cancelReply('Транскрипція змінилась', 'TRANSCRIPT_CHANGED');
      }
    }
    for (const event of data.events) {
      if (event.type === 'eou' && Number.isFinite(event.p)) {
        this.inputTiming.eou = now;
        this.eou = { p: event.p, at: now };
        this.checkedRevision = null;
        this.checkedPauseBucket = -1;
        this.metrics.event('eou', String(event.p.toFixed(2)));
        if (this.pauseAt !== null) this.metrics.record('eou_from_vad_ms', now - this.pauseAt);
      }
      if (event.type === 'language') this.recognizedLanguage = event.lang;
    }
    if (this.overlap) {
      const state = this.state();
      if (this.echoEnabled && changed) state.echo_dominated ||= this.isEchoDominant(data.at);
      this.classify(state);
    }
    this.flushASR();
    if (changed || this.transcript.displayChanged || data.events.length) this.update();
  }

  state(now = performance.now()) {
    const pause = this.pauseAt === null ? null : now - this.pauseAt;
    return { language: this.recognizedLanguage ?? this.settings.language, user_turn_id: this.transcript.turn,
      transcript_revision: this.transcript.revision, current_utterance: this.transcript.text.slice(-1800),
      speech_active: !!this.speaking, pause_ms: pause === null ? null : Math.round(pause),
      ...(this.extended && { local_trough_ms: this.troughMs ?? 0 }),
      speech_duration_ms: this.utteranceStart === null ? null : Math.round((this.pauseAt ?? now) - this.utteranceStart),
      eou_probability: this.eou?.p ?? null, eou_age_ms: this.eou ? Math.round(now - this.eou.at) : null,
      transcript_stable_ms: this.transcript.changedAt ? Math.round(now - this.transcript.changedAt) : null,
      assistant_speaking: ['speaking', 'backchannel', 'ducked'].includes(this.outputState),
      assistant_last_spoken_text: this.lastSpoken.slice(-380),
      ...(this.echoEnabled && { echo_reference_score: this.echoEvidence?.score ?? null,
        echo_dominated: this.duplexState().input.echoSuspected,
        assistant_current_scheduled_text: this.reply?.scheduledText?.slice(-380) ?? '' }),
      last_backchannel: this.cues.at(-1)?.category ?? null,
      last_backchannel_ms_ago: this.cues.length ? Math.round(now - this.cues.at(-1).time) : null,
      recent_context: this.history.slice(-4).map(({ role, content }) => ({ role, content: content.slice(-280) })),
    };
  }

  tick() {
    if (!this.active || this.muted) return;
    const now = performance.now(), state = this.state(now), pace = PACES[this.settings.pace];
    if (this.overlap) { this.classify(state); return; }
    if (this.reply?.approved || (this.cueAbort && !this.extended) || !state.current_utterance) return;
    if (this.reply?.speculative && this.reply.match !== normalized(this.transcript.text) && this.canVerifySpeculation(this.reply) &&
        state.transcript_stable_ms >= (state.speech_active ? 450 : 200) && (state.speech_active || state.pause_ms >= 200)) {
      void this.verifySpeculation(this.reply);
    }
    const predictive = ['C', 'D', 'E'].includes(this.experiment) && this.turnQuestions !== LEGACY_TURN_QUESTIONS;
    const pauseBucket = state.speech_active ? 0 : (state.pause_ms >= pace.localPause ? 2 : 1);
    const alreadyChecked = this.checkedRevision === state.transcript_revision &&
      (state.speech_active || this.checkedPauseBucket >= pauseBucket);
    if (this.semantic && !this.decisionAbort && now - this.decisionAt >= pace.interval &&
        (!state.speech_active && state.pause_ms >= pace.minPause || state.speech_active && state.transcript_stable_ms >= 150 &&
          state.speech_duration_ms >= (predictive || this.extended ? 1800 : 3500)) &&
        !alreadyChecked) {
      this.checkedRevision = state.transcript_revision;
      this.checkedPauseBucket = pauseBucket;
      const early = predictive && state.speech_active && this.speculatedTurn !== state.user_turn_id;
      if (this.experiment !== 'A' && !state.speech_active && state.transcript_stable_ms >= 120) this.startSpeculation('parallel_decision');
      void this.request(state, early ? this.predictQuestions : this.turnQuestions);
    }
    const fast = this.settings.pace === 'responsive' && this.settings.mode !== 'A';
    const enoughEvidence = state.eou_probability >= this.settings.eou ||
      fast && state.pause_ms >= 460 && state.transcript_stable_ms >= 230 && state.current_utterance.trim().split(/\s+/u).length >= 4;
    if (!this.settings.key && this.metrics.session.speculation && !this.reply && this.speculatedTurn !== state.user_turn_id &&
        !state.speech_active && state.pause_ms >= Math.max(260, pace.minPause - 80) &&
        state.transcript_stable_ms >= 150 && enoughEvidence) {
      this.startSpeculation('local_pause', fast);
    }
    const recent = this.lastDecision?.answers.turn_complete && now - this.lastDecision.at <= 1000 ? this.lastDecision.answers : null;
    if (!recent) this.closeReaction('DECISION_EXPIRED');
    this.cues = this.cues.filter(cue => now - cue.time < 15000);
    let cueBlock;
    if (this.settings.mode !== 'D') cueBlock = 'MODE_DISABLED';
    else if (!(this.settings.cooldown > 0)) cueBlock = 'REACTIONS_DISABLED';
    else if (this.cues.length >= 2) cueBlock = 'REACTION_LIMIT';
    else if (now - (this.cues.at(-1)?.time ?? -Infinity) < this.settings.cooldown) cueBlock = 'COOLDOWN';
    const mode = !this.semantic && this.settings.mode !== 'A' ? 'B' : this.settings.mode;
    const turnState = this.extended && this.cueAbort ? { ...state, assistant_speaking: false } : state;
    const result = fuse(turnState, recent, this.settings, { mode, canCue: !cueBlock && !this.backchannels, cueBlock, fallback: this.decisionFailed });
    const trace = recent && this.lastDecision.trace;
    if (!this.backchannels && trace?.recommended && result.reactionBlock && !trace.closed && !trace.permitted) {
      // Once the pause expires, keep the earlier gate that prevented playback.
      if (result.reactionBlock !== 'PAUSE_EXPIRED' || !trace.block) trace.block = result.reactionBlock;
      this.metrics.step(trace, 'blocked', result.reactionBlock, now);
    }
    if (result.action === 'take_turn') {
      const intro = this.profile === 'F' && !this.reply?.firstChunkAt ? this.chooseCue(state, now, true) : null;
      if (this.extended && this.cueAbort) this.stopCue('TURN_ALLOWED');
      this.commit(result.reason);
      if (intro) void this.playCue({ action: intro.category, reason: 'Коротка реакція перед відповіддю' }, now, intro.trace, intro.clip, true);
    }
    else if (result.action !== 'hold') void this.playCue(result, now, trace);
    else {
      const cue = this.chooseCue(state, now);
      if (cue) void this.playCue({ action: cue.category, reason: 'Коротка реакція в паузі' }, now, cue.trace, cue.clip);
      else if (state.pause_ms >= pace.minPause) this.latestAction = result.reason;
    }
  }

  chooseCue(state, now, preface = false) {
    if (!this.backchannels || this.settings.mode !== 'D' || !(this.settings.cooldown > 0)) return null;
    return this.backchannels.select(state, now, state.assistant_speaking, category => this.cue(category, this.settings), { preface });
  }

  async request(state, questions) {
    const controller = new AbortController();
    this.decisionAbort = controller;
    this.predictingTurn = questions === this.predictQuestions || this.extended && questions === this.turnQuestions && state.speech_active;
    const requestId = ++this.sequence;
    this.decisionAt = performance.now();
    const isTurnDecision = questions !== this.overlapQuestions;
    const trace = isTurnDecision ? this.metrics.trace('backchannels', {
      id: requestId, turn: state.user_turn_id, revision: state.transcript_revision,
    }) : null;
    if (isTurnDecision) {
      this.inputTiming.decision_request = this.decisionAt;
      delete this.inputTiming.decision_received;
    }
    this.metrics.step(trace, 'requested', null, this.decisionAt);
    this.metrics.count('decision_requests');
    this.metrics.event('decisions', 'request');
    try {
      const result = await decide({ key: this.settings.key, model: this.settings.decision, state, questions, signal: controller.signal });
      const receivedAt = performance.now();
      this.metrics.usage('decisions', result.usage);
      this.metrics.record('decisions_ms', result.ms);
      this.metrics.step(trace, 'received', null, receivedAt);
      if (!this.active || controller.signal.aborted || this.decisionAbort !== controller || this.transcript.turn !== state.user_turn_id ||
          this.transcript.revision !== state.transcript_revision || result.ms > 900) {
        this.metrics.count('decision_stale');
        this.metrics.step(trace, 'rejected', controller.signal.reason ?? 'STALE_DECISION');
        return;
      }
      this.decisionFailed = false;
      if (isTurnDecision) {
        this.inputTiming.decision_received = receivedAt;
        if (this.backchannels) this.backchannels.offer(state, result.answers, trace, receivedAt);
        else {
          Object.assign(trace, reactionCandidate(result.answers));
          this.metrics.step(trace, trace.recommended ? 'recommended' : 'not_recommended',
            trace.recommended ? null : 'MODEL_NO_RECOMMENDATION');
        }
      }
      this.closeReaction('DECISION_REPLACED');
      this.lastDecision = { ...result, requestId, at: receivedAt, trace };
      this.metrics.event('decisions', result.answers.next_action?.choice ?? result.answers.interruption_type?.choice ?? 'turn signals');
      const readiness = result.answers.speculation_ready?.noul;
      const queuedFrames = this.pendingFrames + this.asrBacklog.length;
      const pressured = queuedFrames * ASR_FRAME_MS > this.metrics.session.asr_queue_ms * .45;
      if (questions === this.predictQuestions && readiness >= (this.profile === 'F' && pressured ? .88 : .78)) {
        // Keep speculative LLM streaming light; only prefetch TTS WASM when ASR queue is clear.
        const allowTtsPrefetch = this.experiment === 'E' && readiness >= .90 && queuedFrames <= 3 &&
          (this.profile !== 'F' || (!pressured && state.transcript_stable_ms >= 220));
        this.startSpeculation('jev_prediction', allowTtsPrefetch);
      }
      if (questions === this.overlapQuestions && this.overlap) {
        const answer = result.answers.interruption_type;
        const candidate = this.interruption ? this.interruption.semantic(result.answers, { ...state,
          echo_dominated: state.echo_dominated || this.overlap.echo }) :
          answer.probabilities[answer.choice] >= .65 && answer.choice !== 'uncertain' ? answer.choice : null;
        if (candidate) this.resolveOverlap(candidate);
      }
    } catch (error) {
      if (controller.signal.aborted) {
        this.metrics.count('decision_cancelled');
        this.metrics.step(trace, 'cancelled', controller.signal.reason ?? 'STALE_DECISION');
        return;
      }
      this.decisionFailed = true;
      const timeout = error.name === 'TimeoutError';
      this.metrics.count(timeout ? 'decision_timeout' : 'decision_error');
      this.metrics.step(trace, 'failed', timeout ? 'DECISION_TIMEOUT' : 'DECISION_FAILED');
      this.metrics.event('decisions', error.message);
      if (this.replay) this.error(error.message);
    } finally {
      if (this.decisionAbort === controller) {
        this.decisionAbort = null;
        this.predictingTurn = false;
      }
      this.update();
    }
  }

  dropDecision(reason = 'STALE_DECISION') { this.decisionAbort?.abort(reason); }

  closeReaction(reason) {
    if (this.backchannels) return;
    const trace = this.lastDecision?.trace;
    if (!trace?.recommended || trace.closed || trace.permitted) return;
    trace.closed = true;
    trace.end_reason = reason;
    this.metrics.step(trace, 'rejected', trace.block ?? reason);
  }

  startSpeculation(trigger, prepare = false) {
    if (this.reply || this.speculatedTurn === this.transcript.turn) return;
    this.speculatedTurn = this.transcript.turn;
    const reply = this.makeReply(this.transcript.text, true);
    reply.specTrace.trigger = trigger;
    if (prepare || this.experiment === 'D') this.prepareAudio(reply);
  }

  canVerifySpeculation(reply) {
    return this.experiment === 'E' && reply.done && !reply.error && !reply.validation &&
      !!reply.text.trim() && reply.text.length <= 1800 && criticalTokens(reply.inputText) === criticalTokens(this.transcript.text);
  }

  async verifySpeculation(reply) {
    const { revision, text } = this.transcript;
    reply.validation = { revision, match: normalized(text), valid: false };
    this.metrics.count('speculation_validation_requests');
    this.metrics.step(reply.specTrace, 'validation_requested');
    try {
      const state = { original_transcript: reply.inputText, updated_transcript: text, prepared_answer: reply.text,
        recent_context: this.state().recent_context };
      const { answers, usage, ms } = await decide({ key: this.settings.key, model: this.settings.decision,
        state, questions: REUSE_QUESTIONS, signal: reply.abort.signal });
      this.metrics.usage('decisions', usage);
      this.metrics.record('speculation_validation_ms', ms);
      if (this.reply !== reply || this.transcript.revision !== reply.validation.revision) return;
      reply.validation.valid = answers.response_still_valid.noul >= 0.9;
      this.metrics.step(reply.specTrace, reply.validation.valid ? 'validation_accepted' : 'validation_rejected');
      if (!reply.validation.valid) this.cancelReply('Jev відхилив попередню відповідь', 'VALIDATION_REJECTED');
    } catch {
      if (this.reply === reply) this.cancelReply('Перевірка заготовки недоступна', 'VALIDATION_FAILED');
    }
  }

  classify(state = this.state()) {
    const overlap = this.overlap;
    if (!overlap) return;
    const duration = state.speech_duration_ms ?? 0;
    const spoken = this.reply?.scheduledText ?? this.reply?.text ?? this.lastSpoken;
    const now = performance.now();
    if (this.interruption) {
      const candidate = this.interruption.local(state, overlap, spoken, now - overlap.startedAt);
      if (candidate) { this.resolveOverlap(candidate); return; }
    } else {
      const type = overlapType(state.current_utterance, duration, spoken);
      if (type === 'interruption' || (!state.speech_active && type !== 'uncertain')) { this.resolveOverlap(type); return; }
      if (!state.speech_active && duration < 300 && !state.current_utterance && state.pause_ms >= 500) {
        this.resolveOverlap('noise_or_echo'); return;
      }
    }
    if (!state.speech_active && state.pause_ms >= 330 && this.semantic && !this.decisionAbort && !overlap.requested &&
        now - this.decisionAt >= 600 && state.current_utterance && !state.echo_dominated) {
      overlap.requested = true;
      void this.request(state, this.overlapQuestions);
    }
    if (!this.interruption && (now - overlap.startedAt >= (overlap.requested ? 1750 : 1200) || state.speech_active && duration >= 1100)) {
      this.resolveOverlap(!state.speech_active && !state.current_utterance ? 'noise_or_echo' : 'interruption');
    }
  }

  resolveOverlap(type) {
    const confirmation = performance.now() - this.overlap?.startedAt;
    this.metrics.record('barge_in_confirmation_ms', confirmation);
    this.metrics.record(`overlap_${type}_confirmation_ms`, confirmation);
    const tail = this.overlap?.tail;
    this.overlap = null;
    this.metrics.count(`overlap_${type}`);
    if (type === 'acknowledgment') this.metrics.count('acknowledgments_continued');
    if (type === 'echo') this.metrics.count('echo_recovered');
    this.latestAction = type === 'interruption' ? 'Користувач перебив відповідь' : 'Продовжуємо відтворення';
    this.metrics.event('interruption', type);
    this.setOutputGain(1, 14);
    if (type === 'interruption') this.cancelReply(this.latestAction);
    else {
      if (!this.speaking) this.resetInput();
      if (this.reply?.approved) this.output.resume();
      this.outputState = this.reply?.approved ? 'speaking' : 'silent';
      this.syncAssistantActive();
    }
    if (tail && type === 'interruption') {
      this.outputState = 'silent';
      this.syncAssistantActive();
    }
  }

  resetInput(reason = 'TURN_RESET') {
    this.dropDecision(reason);
    this.closeReaction(reason);
    this.backchannels?.reject(reason);
    if (this.asrBacklog.length) {
      this.metrics.count('asr_reset_pending_speech_ms', this.asrBacklog.filter(frame => frame.speech).length * ASR_FRAME_MS);
      for (const frame of this.asrBacklog) {
        if (frame.type !== 'pcm-ring' && frame.pcm?.buffer instanceof ArrayBuffer) {
          this.capture?.port.postMessage({ type: 'recycle', buffer: frame.pcm.buffer }, [frame.pcm.buffer]);
        }
      }
      this.asrBacklog.length = 0;
    }
    this.transcript.next();
    this.worker?.postMessage({ type: 'reset', epoch: ++this.epoch,
      ...(this.lastRingEnd !== null && { advanceTo: this.lastRingEnd }) });
    this.eou = this.pauseAt = this.utteranceStart = this.checkedRevision = this.lastDecision = null;
    this.checkedPauseBucket = -1;
    this.inputTiming = {};
  }

  commit(reason) {
    const text = this.transcript.text;
    const speechEnd = this.pauseAt;
    const input = this.inputTiming;
    const { turn, revision } = this.transcript;
    const validated = this.reply?.validation?.valid && this.reply.validation.revision === revision;
    if (this.reply && ((!validated && this.reply.match !== normalized(text)) || this.reply.error)) {
      this.cancelReply('Непридатна попередня відповідь', this.reply.error ? 'GENERATION_FAILED' : 'FINAL_TRANSCRIPT_MISMATCH');
    }
    this.resetInput('TURN_ALLOWED');
    this.latestAction = reason;
    this.metrics.event('turn', 'take_turn');
    const allowedAt = performance.now();
    const reply = this.reply ?? this.makeReply(text, false, { turn, revision });
    if (validated && reply.speculative) this.metrics.count('speculative_semantic_reuse');
    if (reply.speculative) this.metrics.count('speculative_promoted');
    for (const [stage, at] of Object.entries(input)) this.metrics.mark(reply.trace, stage, at);
    reply.trace.committed_revision = revision;
    reply.trace.turn_reason = reason;
    if (this.replay) reply.trace.recognized_text = text;
    this.metrics.mark(reply.trace, 'turn_allowed', allowedAt);
    this.metrics.step(reply.trace, 'approved');
    this.metrics.step(reply.specTrace, 'promoted');
    reply.approved = true;
    this.generationState = 'generating';
    this.remember('user', text);
    void this.speak(reply, speechEnd, allowedAt);
  }

  makeReply(text, speculative, { turn, revision } = this.transcript) {
    const reply = { id: ++this.sequence, abort: new AbortController(), match: normalized(text), inputText: text, text: '', parts: [],
      speculative, approved: false, done: false };
    const metadata = { id: reply.id, turn, revision, source: this.settings.key ? 'llm' : 'local' };
    reply.trace = this.metrics.trace('responses', { ...metadata, speculative, marks: {} });
    if (speculative) {
      this.metrics.count('speculative_started');
      reply.specTrace = this.metrics.trace('speculation', { ...metadata });
      this.metrics.step(reply.specTrace, 'started');
      for (const [stage, at] of Object.entries(this.inputTiming)) this.metrics.mark(reply.trace, stage, at);
    }
    this.reply = reply;
    this.generationState = speculative ? 'speculating' : 'generating';
    const messages = [{ role: 'system', content: this.settings.prompt }, ...this.history, { role: 'user', content: text }];
    const start = performance.now();
    this.metrics.mark(reply.trace, 'generation_start', start);
    this.metrics.step(reply.trace, 'started', null, start);
    const timer = setTimeout(() => reply.abort.abort(new DOMException('LLM: час очікування вичерпано', 'TimeoutError')), 25000);
    const pump = async () => {
      try {
        const params = { key: this.settings.key, model: this.settings.llm, messages, signal: reply.abort.signal,
          onUsage: usage => { reply.usage = usage; this.metrics.usage('llm', usage); } };
        const deltas = this.settings.key ? streamReply(params) : [localReply[this.settings.language] + text.slice(0, 300)];
        for await (const delta of deltas) {
          reply.abort.signal.throwIfAborted();
          if (!reply.text && delta) {
            const at = performance.now();
            this.metrics.mark(reply.trace, 'first_text', at);
            this.metrics.step(reply.specTrace, 'first_text', null, at);
            if (this.settings.key) {
              this.metrics.record('llm_ttft_ms', at - start);
              this.metrics.event('llm', 'first text');
            }
          }
          reply.text += delta;
          if (reply.text.length > 4000 || reply.parts.length > 2000) throw new Error('Відповідь перевищила ліміт');
          reply.parts.push(delta);
          reply.notify?.();
        }
      } catch (error) {
        reply.error = error;
        if (reply.speculative && !reply.approved && !reply.cancelledAt) {
          this.metrics.step(reply.specTrace, 'generation_error', reply.abort.signal.reason?.name === 'TimeoutError' ? 'GENERATION_TIMEOUT' : 'GENERATION_FAILED');
        }
      }
      finally { clearTimeout(timer); reply.done = true; reply.notify?.(); this.update(); }
    };
    void pump();
    return reply;
  }

  async *deltas(reply) {
    const signal = reply.abort.signal;
    while (!reply.done || reply.parts.length) {
      signal.throwIfAborted();
      if (reply.parts.length) yield reply.parts.shift();
      else await new Promise(resolve => { reply.notify = resolve; });
    }
    if (reply.error) throw reply.error;
  }

  synthesis(reply) {
    const input = this.deltas(reply);
    const deltas = this.settings.pace === 'responsive' ? shortOpening(input) : input;
    const onFirstAudioStage = (stage, at) => this.metrics.mark(reply.trace, stage, at);
    const chunks = this.extended ? labeledPhrases(this.tts, deltas, this.settings, reply.abort.signal, (chunk, ready, received) => {
      if (chunk.text) reply.synthesizedText = [reply.synthesizedText, chunk.text].filter(Boolean).join(' ');
      const started = chunk.synthesisStartEpochMs - performance.timeOrigin;
      this.metrics.record('tts_worker_wait_ms', started - ready);
      if (reply.cancelledAt) this.metrics.record('tts_obsolete_worker_ms', received - reply.cancelledAt);
      if (!Number.isFinite(reply.trace.marks.first_pcm)) {
        this.metrics.mark(reply.trace, 'phrase_ready', ready);
        this.metrics.mark(reply.trace, 'wasm_start', started);
        this.metrics.mark(reply.trace, 'wasm_end', started + chunk.synthesisMs);
        this.metrics.mark(reply.trace, 'first_pcm', received);
      }
    }, onFirstAudioStage) : this.tts.synthesizeStream(deltas, {
      ...voiceOptions(this.settings), signal: reply.abort.signal, onFirstAudioStage,
    });
    return (async function* () {
      reply.ttsStreamOpen = true;
      try { yield* chunks; } finally { reply.ttsStreamOpen = false; }
    })();
  }

  prepareAudio(reply) {
    this.metrics.event('tts', 'prefetch first phrase');
    this.metrics.step(reply.specTrace, 'prefetch_started');
    reply.pcm = this.synthesis(reply);
    reply.firstChunk = reply.pcm.next().then(chunk => {
      if (!chunk.done) {
        reply.firstChunkAt = performance.now();
        if (!reply.cancelledAt) this.metrics.step(reply.specTrace, 'pcm_ready', null, reply.firstChunkAt);
      }
      return chunk;
    }, error => {
      if (!reply.cancelledAt) this.metrics.step(reply.specTrace, 'prefetch_failed', 'TTS_FAILED');
      return { error };
    });
  }

  async speak(reply, speechEnd, approvedAt) {
    const signal = reply.abort.signal;
    const pcm = reply.pcm ? prefetchedChunks(reply.pcm, reply.firstChunk, signal) : this.synthesis(reply);
    try {
      await this.output.play(pcm, { signal, onChunk: (chunk, gap) => {
        if (gap > 30) this.metrics.count('playback_gap_over_30ms');
        this.metrics.record('tts_rtf', chunk.rtf);
        this.metrics.peak('tts_wasm_bytes', chunk.linearMemoryBytes);
      }, onScheduled: (chunk, at) => {
        if (chunk.text) reply.scheduledText = [reply.scheduledText, chunk.text].filter(Boolean).join(' ');
        if (!reply.started) {
          if (this.preface) this.stopCue('TURN_ALLOWED');
          reply.started = true;
          if (this.replay) reply.trace.generated_text = reply.text;
          this.outputState = 'speaking';
          this.syncAssistantActive();
          this.metrics.record('tts_ttfa_ms', chunk.ttfaMs);
          this.metrics.record('turn_to_playback_schedule_ms', at - approvedAt);
          if (reply.firstChunkAt < approvedAt) this.metrics.count('prefetch_ready_at_turn');
          if (speechEnd !== null) this.metrics.record('vad_end_to_playback_schedule_ms', at - speechEnd);
          this.metrics.firstAudio(reply.trace, at);
          this.metrics.step(reply.trace, 'scheduled', null, at);
          this.metrics.step(reply.specTrace, 'scheduled', null, at);
          this.metrics.event('playback', 'first schedule');
        }
      }, onPlayed: chunk => {
        this.lastOutputAt = performance.now();
        if (chunk.text) reply.estimatedPlayedText = [reply.estimatedPlayedText, chunk.text].filter(Boolean).join(' ');
      } });
      if (this.reply === reply && reply.started && reply.text.trim()) {
        this.metrics.step(reply.trace, 'completed');
        if (this.replay) this.recordReplayText(reply);
        this.lastSpoken = this.extended ? reply.estimatedPlayedText ?? '' : reply.text.trim();
        this.remember('assistant', this.lastSpoken);
      }
    } catch (error) {
      if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
        this.metrics.count('reply_error');
        this.metrics.step(reply.trace, 'failed', signal.reason?.name === 'TimeoutError' ? 'GENERATION_TIMEOUT' : 'REPLY_FAILED');
        this.error(signal.reason?.name === 'TimeoutError' ? signal.reason.message : error.message);
      }
    } finally {
      if (reply.cancelledAt) this.metrics.record('tts_stream_cancel_settled_ms', performance.now() - reply.cancelledAt);
      if (this.reply === reply) {
        this.reply = null;
        if (!this.echoEnabled) this.overlap = null;
        this.outputState = 'silent';
        this.generationState = 'idle';
        this.setOutputGain(1, 14);
        this.syncAssistantActive();
      }
      this.update();
    }
  }

  async playCue(result, requestedAt, trace, cached, preface = false) {
    const cue = cached ?? this.cue(result.action, this.settings);
    if (!cue) {
      if (trace) trace.block = 'NO_AUDIO_CLIP';
      this.metrics.step(trace, 'blocked', 'NO_AUDIO_CLIP', requestedAt);
      this.latestAction = 'Потрібна схвалена реакція для цього голосу';
      return;
    }
    const controller = new AbortController();
    this.cueAbort = controller;
    this.preface = preface;
    this.activeCueOverlap = this.backchannels?.policy.overlap && cue.allowsOverlap === true;
    this.gate?.port.postMessage({ cueOverlap: !!this.activeCueOverlap });
    const allowedAt = performance.now();
    if (trace) {
      trace.permitted = true;
      trace.clip_id = cue.id;
    }
    this.metrics.step(trace, 'permitted', null, allowedAt);
    this.outputState = 'backchannel';
    this.syncAssistantActive();
    this.latestAction = result.reason;
    this.cues.push({ ...cue, time: requestedAt });
    this.metrics.event('backchannel', result.action);
    try {
      await (this.cueOutput ?? this.output).play([cue], { signal: controller.signal,
        onScheduled: (_, at) => {
          this.metrics.record('backchannel_to_schedule_ms', at - allowedAt);
          if (preface && this.reply) {
            this.metrics.mark(this.reply.trace, 'preface_scheduled', at);
            const end = this.reply.trace.marks.speech_end;
            this.metrics.record('pause_to_preface_ms', at - this.metrics.startedAt - end);
          }
          this.metrics.step(trace, 'scheduled', null, at);
        }, onPlayed: () => {
          this.lastOutputAt = performance.now();
          this.metrics.step(trace, 'played');
        } });
    } catch (error) {
      if (controller.signal.aborted || error.name === 'AbortError') {
        this.metrics.step(trace, 'interrupted', controller.signal.reason ?? 'PLAYBACK_INTERRUPTED');
      } else {
        this.metrics.step(trace, 'failed', 'PLAYBACK_FAILED');
        this.error(error.message);
      }
    } finally {
      if (trace) trace.closed = true;
      if (this.cueAbort === controller) this.stopCue();
    }
  }

  stopCue(reason = 'PLAYBACK_INTERRUPTED') {
    this.cueAbort?.abort(reason);
    this.cueAbort = null;
    this.preface = this.activeCueOverlap = false;
    this.gate?.port.postMessage({ cueOverlap: false });
    if (this.outputState === 'backchannel') {
      this.outputState = 'silent';
      this.syncAssistantActive();
    }
  }

  cancelReply(reason, code = 'PLAYBACK_INTERRUPTED') {
    const reply = this.reply;
    if (!reply) return;
    const stopped = performance.now();
    if (reply.approved && this.extended && typeof this.output?.currentProgress === 'function') {
      const progress = this.output.currentProgress();
      if (progress?.chunk?.text) {
        const partial = playedPrefix(progress.chunk.text, progress.fraction);
        if (partial && !(reply.estimatedPlayedText ?? '').endsWith(partial)) {
          reply.estimatedPlayedText = [reply.estimatedPlayedText, partial].filter(Boolean).join(' ');
        }
      }
    }
    if (reply.approved && this.replay) this.recordReplayText(reply);
    if (reply.approved && this.extended && reply.estimatedPlayedText) {
      this.lastSpoken = reply.estimatedPlayedText;
      this.remember('assistant', this.lastSpoken);
      this.metrics.count('interrupted_replies_with_played_prefix');
    }
    if (reply.approved) this.output.stop();
    this.setOutputGain(1, 14);
    if (reply.started) this.metrics.record('playback_stop_command_ms', performance.now() - stopped);
    const discarded = reply.speculative && !reply.approved;
    this.metrics.count(discarded ? 'speculative_discarded' : 'reply_cancelled');
    if (discarded) {
      if (this.settings.key) this.metrics.usage('discarded_speculation', reply.usage);
      const { wasm_start, wasm_end } = reply.trace.marks;
      if (Number.isFinite(wasm_end - wasm_start)) this.metrics.record('discarded_speculation_wasm_ms', wasm_end - wasm_start);
      else if (reply.ttsStreamOpen) this.metrics.count('discarded_speculation_with_tts_stream_open');
    }
    this.latestAction = reason;
    this.metrics.step(reply.trace, 'cancelled', code, stopped);
    this.metrics.step(reply.specTrace, reply.approved ? 'interrupted' : 'cancelled', code, stopped);
    if (reply.specTrace) reply.specTrace.cancelled_at_revision = this.transcript.revision;
    this.reply = null;
    reply.cancelledAt = stopped;
    reply.abort.abort();
    reply.notify?.();
    if (!reply.approved && reply.pcm) {
      void reply.pcm.return().catch(() => {}).then(() => this.metrics.record('tts_stream_cancel_settled_ms', performance.now() - stopped));
    }
    this.generationState = 'cancelled';
    if (reply.approved) this.outputState = 'interrupted';
    this.syncAssistantActive();
  }

  recordReplayText(reply) {
    Object.assign(reply.trace, { generated_text: reply.text,
      ...(this.extended && { synthesized_text: reply.synthesizedText ?? '', scheduled_text: reply.scheduledText ?? '',
        estimated_played_text: reply.estimatedPlayedText ?? '' }) });
  }

  remember(role, content) {
    this.history.push({ role, content });
    if (this.history.length > 24) this.history.splice(0, this.history.length - 24);
    this.historyVersion++;
  }

  toggleMute() {
    this.muted = !this.muted;
    this.speaking = false;
    this.level = 0;
    this.capture.port.postMessage(!this.muted);
    for (const track of this.media.getAudioTracks()) track.enabled = !this.muted;
    this.resetInput('MICROPHONE_CHANGED');
    if (this.reply && !this.reply.approved) this.cancelReply('Мікрофон вимкнено', 'MICROPHONE_CHANGED');
    if (this.overlap) this.resolveOverlap(this.interruption ? 'noise' : 'noise_or_echo');
    this.update();
  }

  interrupt(reason = 'MANUAL_INTERRUPT') {
    this.stopCue(reason);
    this.cancelReply('Асистента зупинено', reason);
    this.dropDecision(reason);
    this.overlap = null;
    this.update();
  }

  clear() {
    this.interrupt('HISTORY_CLEARED');
    this.history.length = 0;
    this.historyVersion++;
    this.lastSpoken = '';
    this.resetInput();
    if (this.replay) {
      this.decisionAt = -Infinity;
      this.decisionFailed = false;
      this.cues.length = 0;
      if (this.backchannels) this.backchannels.starts.length = 0;
    }
    this.update();
  }

  stop() {
    this.signal.abort();
    clearInterval(this.tickTimer);
    this.stopCue('SESSION_ENDED');
    this.cancelReply('Розмову завершено', 'SESSION_ENDED');
    this.dropDecision('SESSION_ENDED');
    this.closeReaction('SESSION_ENDED');
    this.capture?.port.close();
    this.captureSink?.disconnect();
    this.mix?.disconnect();
    this.cueMix?.disconnect();
    this.media?.getTracks().forEach(track => track.stop());
    this.worker?.terminate();
    this.tts?.dispose();
    if (this.replay) {
      this.capture?.disconnect();
      this.gate?.disconnect();
      this.gate?.port.close();
      this.silentOutput?.disconnect();
    } else void this.context?.close().catch(() => {});
    this.settings.key = '';
    this.ready = false;
    this.update();
  }
}
