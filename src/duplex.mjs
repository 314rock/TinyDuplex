import { loadSpeech, Output, prefetchedChunks, shortOpening, voiceOptions } from './audio.mjs';
import { fuse, normalized, overlapType, OVERLAP_QUESTIONS, PACES, Transcript, TURN_QUESTIONS } from './conversation.mjs';
import { Metrics } from './metrics.mjs';
import { decide, streamReply } from './openrouter.mjs';

const contextClass = () => globalThis.AudioContext ?? globalThis.webkitAudioContext;
const localReply = {
  uk: 'Я почула: ', en: 'I heard: ', ru: 'Я услышала: ',
};

export class Duplex {
  constructor(settings, { update, error, cue }) {
    this.settings = settings;
    this.update = update;
    this.error = error;
    this.cue = cue;
    this.signal = new AbortController();
    this.metrics = new Metrics();
    this.transcript = new Transcript();
    this.history = [];
    this.epoch = 1;
    this.pendingFrames = 0;
    this.sequence = 0;
    this.decisionAt = -Infinity;
    this.outputState = 'silent';
    this.generationState = 'idle';
    this.cues = [];
    this.utteranceStart = null;
    this.pauseAt = null;
    this.lastSpoken = '';
    this.latestAction = 'Готово до розмови';
  }

  get semantic() { return !!this.settings.key && ['C', 'D'].includes(this.settings.mode); }
  get active() { return !this.signal.signal.aborted; }

  async start() {
    const signal = this.signal.signal;
    if (!navigator.mediaDevices?.getUserMedia || !contextClass()) throw new Error('Потрібні HTTPS або localhost та доступ до мікрофона');
    const Context = contextClass();
    this.context = new Context({ latencyHint: 'interactive' });
    const mic = navigator.mediaDevices.getUserMedia({ audio: {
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
      this.worker.postMessage({ type: 'init', language: this.settings.language, epoch: this.epoch });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const tts = loadSpeech(signal, ({ loadedBytes, totalBytes }) => {
      this.latestAction = `Завантаження голосу · ${(loadedBytes / 1e6).toFixed(0)} / ${(totalBytes / 1e6).toFixed(0)} МБ`;
      this.update();
    }).then(({ sdk, model }) => {
      if (!this.active) sdk.dispose();
      signal.throwIfAborted();
      this.tts = sdk;
      this.metrics.peak('tts_wasm_bytes', model.linearMemoryBytes);
    });
    await Promise.all([mic, asr, tts, this.context.resume(),
      this.context.audioWorklet.addModule(new URL('../workers/microphone.worklet.mjs', import.meta.url))]);
    signal.throwIfAborted();
    this.capture = new AudioWorkletNode(this.context, 'duplex-microphone', {
      channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1], processorOptions: { threshold: this.settings.vad },
    });
    this.gate = new AudioWorkletNode(this.context, 'duplex-output', { numberOfInputs: 2, outputChannelCount: [1] });
    this.gate.port.postMessage(this.settings.mode !== 'A');
    this.output = new Output(this.context, this.gate);
    this.source = this.context.createMediaStreamSource(this.media);
    this.source.connect(this.capture);
    this.capture.connect(this.gate, 0, 1);
    this.gate.connect(this.context.destination);
    const track = this.media.getAudioTracks()[0];
    track.addEventListener('ended', () => { if (this.active) this.fail('Мікрофон від’єднано'); });
    this.trackSettings = track.getSettings();
    this.ready = true;
    this.capture.port.onmessage = ({ data }) => this.captureEvent(data);
    this.latestAction = 'Мікрофон активний';
    this.metrics.event('microphone', 'ready');
    this.tickTimer = setInterval(() => { this.tick(); this.update(); }, 75);
    this.update();
  }

  fail(message) { this.stop(); this.error(message); }

  captureEvent(data) {
    if (!this.active) return;
    if (data.type === 'pcm') this.capture.port.postMessage('credit');
    if (this.muted) return;
    if (data.type === 'level') this.level = data.rms;
    if (data.type === 'vad') this.vad(data);
    if (data.type !== 'pcm') return;
    if (data.dropped) this.metrics.count('capture_dropped_frames', data.dropped);
    this.metrics.record('capture_worklet_to_main_ms', (this.context.currentTime - data.at) * 1000);
    if (this.pendingFrames >= 10) { this.metrics.count('asr_dropped_frames'); return; }
    this.pendingFrames++;
    this.worker.postMessage({ ...data, epoch: this.epoch }, [data.pcm.buffer]);
  }

  vad({ active, at, edge }) {
    const now = performance.now();
    const estimate = now - Math.max(0, this.context.currentTime - edge) * 1000;
    this.speaking = active;
    this.dropDecision();
    if (active) {
      this.metrics.record('vad_start_estimate_ms', (at - edge) * 1000);
      this.metrics.event('vad', 'speech start');
      this.pauseAt = null;
      this.eou = null;
      this.utteranceStart ??= estimate;
      this.checkedRevision = null;
      this.lastDecision = null;
      if (this.settings.mode !== 'A') {
        if (this.outputState === 'backchannel') this.stopCue();
        if (this.reply && !this.reply.approved) this.cancelReply('Користувач продовжив говорити');
        if (this.reply?.approved) {
          if (!this.reply.started) this.cancelReply('Нова репліка перед відтворенням');
          else if (!this.overlap) {
            this.overlap = { startedAt: now };
            this.output.pause();
            this.outputState = 'ducked';
            this.metrics.record('barge_in_main_estimate_ms', now - estimate);
            this.metrics.event('playback', 'duck');
          }
        }
      }
    } else {
      this.pauseAt = estimate;
      this.checkedRevision = null;
      this.metrics.event('vad', 'speech end');
    }
    this.update();
  }

  asr(data) {
    if (Number.isFinite(data.ms)) this.pendingFrames = Math.max(0, this.pendingFrames - 1);
    if (data.epoch !== this.epoch || this.muted || !this.active) return;
    this.metrics.peak('asr_wasm_bytes', data.bytes);
    this.metrics.record('asr_rtf', data.ms / 40);
    const now = performance.now();
    const first = !this.transcript.text;
    const changed = this.transcript.apply(data.events, now);
    if (changed) {
      this.metrics.event('asr', first ? 'first partial' : 'revision');
      if (first && this.utteranceStart !== null) this.metrics.record('asr_partial_from_vad_ms', now - this.utteranceStart);
      this.dropDecision();
      this.lastDecision = null;
      if (this.reply && !this.reply.approved && this.reply.match !== normalized(this.transcript.text)) this.cancelReply('Транскрипція змінилась');
    }
    for (const event of data.events) {
      if (event.type === 'eou' && Number.isFinite(event.p)) {
        this.eou = { p: event.p, at: now };
        this.checkedRevision = null;
        this.metrics.event('eou', String(event.p.toFixed(2)));
        if (this.pauseAt !== null) this.metrics.record('eou_from_vad_ms', now - this.pauseAt);
      }
      if (event.type === 'language') this.recognizedLanguage = event.lang;
    }
    if (this.overlap) this.classify();
    if (changed || data.events.length) this.update();
  }

  state(now = performance.now()) {
    const pause = this.pauseAt === null ? null : now - this.pauseAt;
    return { language: this.recognizedLanguage ?? this.settings.language, user_turn_id: this.transcript.turn,
      transcript_revision: this.transcript.revision, current_utterance: this.transcript.text.slice(-1800),
      speech_active: !!this.speaking, pause_ms: pause === null ? null : Math.round(pause),
      speech_duration_ms: this.utteranceStart === null ? null : Math.round((this.pauseAt ?? now) - this.utteranceStart),
      eou_probability: this.eou?.p ?? null, eou_age_ms: this.eou ? Math.round(now - this.eou.at) : null,
      transcript_stable_ms: this.transcript.changedAt ? Math.round(now - this.transcript.changedAt) : null,
      assistant_speaking: ['speaking', 'backchannel', 'ducked'].includes(this.outputState),
      assistant_last_spoken_text: this.lastSpoken.slice(-380),
      last_backchannel: this.cues.at(-1)?.category ?? null,
      last_backchannel_ms_ago: this.cues.length ? Math.round(now - this.cues.at(-1).time) : null,
      recent_context: this.history.slice(-4).map(({ role, content }) => ({ role, content: content.slice(-280) })),
    };
  }

  tick() {
    if (!this.active || this.muted) return;
    const now = performance.now(), state = this.state(now), pace = PACES[this.settings.pace];
    if (this.overlap) { this.classify(state); return; }
    if (this.reply?.approved || this.cueAbort || !state.current_utterance) return;
    if (this.semantic && !this.decisionAbort && now - this.decisionAt >= pace.interval &&
        (!state.speech_active && state.pause_ms >= pace.minPause || state.speech_active && state.speech_duration_ms >= 3500) &&
        this.checkedRevision !== state.transcript_revision) {
      this.checkedRevision = state.transcript_revision;
      void this.request(state, TURN_QUESTIONS);
    }
    const fast = this.settings.pace === 'responsive' && this.settings.mode !== 'A';
    const cloudSpeculation = this.settings.key && this.settings.mode === 'D' && this.settings.speculate;
    const localSpeculation = !this.settings.key && fast;
    const enoughEvidence = state.eou_probability >= this.settings.eou ||
      fast && state.pause_ms >= 460 && state.transcript_stable_ms >= 230 && state.current_utterance.trim().split(/\s+/u).length >= 4;
    if ((cloudSpeculation || localSpeculation) && !this.reply && this.speculatedTurn !== state.user_turn_id &&
        !state.speech_active && state.pause_ms >= Math.max(260, pace.minPause - 80) &&
        state.transcript_stable_ms >= 150 && enoughEvidence) {
      this.speculatedTurn = state.user_turn_id;
      const reply = this.makeReply(this.transcript.text, true);
      if (fast) this.prepareAudio(reply);
    }
    const recent = this.lastDecision && now - this.lastDecision.at <= 1000 ? this.lastDecision.answers : null;
    this.cues = this.cues.filter(cue => now - cue.time < 15000);
    const canCue = this.settings.mode === 'D' && this.settings.cooldown > 0 && this.cues.length < 2 &&
      now - (this.cues.at(-1)?.time ?? -Infinity) >= this.settings.cooldown;
    const mode = !this.semantic && this.settings.mode !== 'A' ? 'B' : this.settings.mode;
    const result = fuse(state, recent, this.settings, { mode, canCue, fallback: this.decisionFailed || !this.lastDecision && state.pause_ms > 4700 });
    if (result.action === 'take_turn') this.commit(result.reason);
    else if (result.action !== 'hold') void this.playCue(result, now);
    else if (state.pause_ms >= pace.minPause) this.latestAction = result.reason;
  }

  async request(state, questions) {
    const controller = new AbortController();
    this.decisionAbort = controller;
    const requestId = ++this.sequence;
    this.decisionAt = performance.now();
    this.metrics.count('decision_requests');
    this.metrics.event('decisions', 'request');
    try {
      const result = await decide({ key: this.settings.key, model: this.settings.decision, state, questions, signal: controller.signal });
      this.metrics.usage('decisions', result.usage);
      this.metrics.record('decisions_ms', result.ms);
      if (!this.active || controller.signal.aborted || this.decisionAbort !== controller || this.transcript.turn !== state.user_turn_id ||
          this.transcript.revision !== state.transcript_revision || result.ms > 900) {
        this.metrics.count('decision_stale');
        return;
      }
      this.decisionFailed = false;
      this.lastDecision = { ...result, requestId, at: performance.now() };
      this.metrics.event('decisions', result.answers.next_action?.choice ?? result.answers.interruption_type?.choice);
      if (questions === OVERLAP_QUESTIONS && this.overlap) {
        const answer = result.answers.interruption_type;
        if (answer.probabilities[answer.choice] >= 0.65 && answer.choice !== 'uncertain') this.resolveOverlap(answer.choice);
      }
    } catch (error) {
      if (controller.signal.aborted) { this.metrics.count('decision_cancelled'); return; }
      this.decisionFailed = true;
      this.metrics.count(error.name === 'TimeoutError' ? 'decision_timeout' : 'decision_error');
      this.metrics.event('decisions', error.message);
    } finally {
      if (this.decisionAbort === controller) this.decisionAbort = null;
    }
  }

  dropDecision() { this.decisionAbort?.abort(); }

  classify(state = this.state()) {
    const overlap = this.overlap;
    if (!overlap) return;
    const duration = state.speech_duration_ms ?? 0;
    const type = overlapType(state.current_utterance, duration, this.reply?.text ?? this.lastSpoken);
    if (type === 'interruption' || (!state.speech_active && type !== 'uncertain')) { this.resolveOverlap(type); return; }
    if (!state.speech_active && duration < 300 && !state.current_utterance && state.pause_ms >= 500) {
      this.resolveOverlap('noise_or_echo'); return;
    }
    const now = performance.now();
    if (!state.speech_active && state.pause_ms >= 330 && this.semantic && !this.decisionAbort && !overlap.requested &&
        now - this.decisionAt >= 600 && state.current_utterance) {
      overlap.requested = true;
      void this.request(state, OVERLAP_QUESTIONS);
    }
    if (now - overlap.startedAt >= (overlap.requested ? 1750 : 1200) || state.speech_active && duration >= 1100) {
      this.resolveOverlap(state.speech_active || state.current_utterance ? 'interruption' : 'noise_or_echo');
    }
  }

  resolveOverlap(type) {
    this.overlap = null;
    this.metrics.count(`overlap_${type}`);
    this.latestAction = type === 'interruption' ? 'Користувач перебив відповідь' : 'Продовжуємо відтворення';
    this.metrics.event('interruption', type);
    if (type === 'interruption') this.cancelReply(this.latestAction);
    else {
      this.resetInput();
      this.output.resume();
      this.outputState = 'speaking';
    }
  }

  resetInput() {
    this.dropDecision();
    this.transcript.next();
    this.worker?.postMessage({ type: 'reset', epoch: ++this.epoch });
    this.eou = this.pauseAt = this.utteranceStart = this.checkedRevision = this.lastDecision = null;
  }

  commit(reason) {
    const text = this.transcript.text;
    const speechEnd = this.pauseAt;
    this.resetInput();
    this.latestAction = reason;
    this.metrics.event('turn', 'take_turn');
    if (this.reply && (this.reply.match !== normalized(text) || this.reply.error)) this.cancelReply('Непридатна попередня відповідь');
    const reply = this.reply ?? this.makeReply(text, false);
    reply.approved = true;
    this.generationState = 'generating';
    this.remember('user', text);
    void this.speak(reply, speechEnd);
  }

  makeReply(text, speculative) {
    const reply = { id: ++this.sequence, abort: new AbortController(), match: normalized(text), text: '', parts: [],
      speculative, approved: false, done: false };
    this.reply = reply;
    this.generationState = speculative ? 'speculating' : 'generating';
    const messages = [{ role: 'system', content: this.settings.prompt }, ...this.history, { role: 'user', content: text }];
    const start = performance.now();
    const timer = setTimeout(() => reply.abort.abort(new DOMException('LLM: час очікування вичерпано', 'TimeoutError')), 25000);
    const pump = async () => {
      try {
        const params = { key: this.settings.key, model: this.settings.llm, messages, signal: reply.abort.signal,
          onUsage: usage => { reply.usage = usage; this.metrics.usage('llm', usage); } };
        const deltas = this.settings.key ? streamReply(params) : [localReply[this.settings.language] + text.slice(0, 300)];
        for await (const delta of deltas) {
          if (!reply.text && this.settings.key) {
            this.metrics.record('llm_ttft_ms', performance.now() - start);
            this.metrics.event('llm', 'first text');
          }
          reply.text += delta;
          if (reply.text.length > 4000 || reply.parts.length > 2000) throw new Error('Відповідь перевищила ліміт');
          reply.parts.push(delta);
          reply.notify?.();
        }
      } catch (error) { reply.error = error; }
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
    return this.tts.synthesizeStream(deltas, { ...voiceOptions(this.settings), signal: reply.abort.signal });
  }

  prepareAudio(reply) {
    this.metrics.event('tts', 'prefetch first phrase');
    reply.pcm = this.synthesis(reply);
    reply.firstChunk = reply.pcm.next().then(chunk => {
      if (!chunk.done) reply.firstChunkAt = performance.now();
      return chunk;
    }, error => ({ error }));
  }

  async speak(reply, speechEnd) {
    const signal = reply.abort.signal;
    const pcm = reply.pcm ? prefetchedChunks(reply.pcm, reply.firstChunk, signal) : this.synthesis(reply);
    const approvedAt = performance.now();
    try {
      await this.output.play(pcm, { signal, onChunk: (chunk, gap) => {
        if (!reply.started) {
          reply.started = true;
          this.outputState = 'speaking';
          this.metrics.record('tts_ttfa_ms', chunk.ttfaMs);
          this.metrics.record('turn_to_playback_schedule_ms', performance.now() - approvedAt);
          if (reply.firstChunkAt < approvedAt) this.metrics.count('prefetch_ready_at_turn');
          if (speechEnd !== null) this.metrics.record('vad_end_to_playback_schedule_ms', performance.now() - speechEnd);
          this.metrics.event('playback', 'first schedule');
        }
        if (gap > 30) this.metrics.count('playback_gap_over_30ms');
        this.metrics.record('tts_rtf', chunk.rtf);
        this.metrics.peak('tts_wasm_bytes', chunk.linearMemoryBytes);
      } });
      if (this.reply === reply && reply.started && reply.text.trim()) {
        this.lastSpoken = reply.text.trim();
        this.remember('assistant', this.lastSpoken);
      }
    } catch (error) {
      if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
        this.metrics.count('reply_error');
        this.error(signal.reason?.name === 'TimeoutError' ? signal.reason.message : error.message);
      }
    } finally {
      if (reply.cancelledAt) this.metrics.record('tts_stream_cancel_settled_ms', performance.now() - reply.cancelledAt);
      if (this.reply === reply) {
        this.reply = null;
        this.overlap = null;
        this.outputState = 'silent';
        this.generationState = 'idle';
      }
      this.update();
    }
  }

  async playCue(result, requestedAt) {
    const cue = this.cue(result.action, this.settings);
    if (!cue) { this.latestAction = 'Потрібна схвалена реакція для цього голосу'; return; }
    const controller = new AbortController();
    this.cueAbort = controller;
    this.outputState = 'backchannel';
    this.latestAction = result.reason;
    this.cues.push({ ...cue, time: requestedAt });
    this.metrics.event('backchannel', result.action);
    try {
      await this.output.play([cue], { signal: controller.signal,
        onChunk: () => this.metrics.record('backchannel_to_schedule_ms', performance.now() - requestedAt) });
    } catch (error) { if (error.name !== 'AbortError') this.error(error.message); }
    finally { if (this.cueAbort === controller) this.stopCue(); }
  }

  stopCue() {
    this.cueAbort?.abort();
    this.cueAbort = null;
    if (this.outputState === 'backchannel') this.outputState = 'silent';
  }

  cancelReply(reason) {
    const reply = this.reply;
    if (!reply) return;
    const stopped = performance.now();
    if (reply.approved) this.output.stop();
    if (reply.started) this.metrics.record('playback_stop_command_ms', performance.now() - stopped);
    this.metrics.count(reply.speculative && !reply.approved ? 'speculative_discarded' : 'reply_cancelled');
    if (this.settings.key && reply.speculative && !reply.approved) this.metrics.usage('discarded_speculation', reply.usage);
    this.latestAction = reason;
    this.reply = null;
    reply.cancelledAt = stopped;
    reply.abort.abort();
    reply.notify?.();
    if (!reply.approved) void reply.pcm?.return().catch(() => {});
    this.generationState = 'cancelled';
    if (reply.approved) this.outputState = 'interrupted';
  }

  remember(role, content) {
    this.history.push({ role, content });
    if (this.history.length > 24) this.history.splice(0, this.history.length - 24);
  }

  toggleMute() {
    this.muted = !this.muted;
    this.speaking = false;
    this.level = 0;
    this.capture.port.postMessage(!this.muted);
    for (const track of this.media.getAudioTracks()) track.enabled = !this.muted;
    this.resetInput();
    if (this.reply && !this.reply.approved) this.cancelReply('Мікрофон вимкнено');
    if (this.overlap) this.resolveOverlap('noise_or_echo');
    this.update();
  }

  interrupt() {
    this.stopCue();
    this.cancelReply('Асистента зупинено');
    this.dropDecision();
    this.overlap = null;
    this.update();
  }

  clear() {
    this.interrupt();
    this.history.length = 0;
    this.lastSpoken = '';
    this.resetInput();
    this.update();
  }

  stop() {
    this.signal.abort();
    clearInterval(this.tickTimer);
    this.stopCue();
    this.cancelReply('Розмову завершено');
    this.dropDecision();
    this.capture?.port.close();
    this.media?.getTracks().forEach(track => track.stop());
    this.worker?.terminate();
    this.tts?.dispose();
    void this.context?.close().catch(() => {});
    this.settings.key = '';
    this.ready = false;
    this.update();
  }
}
