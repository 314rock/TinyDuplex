import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { AudioRingView, createAudioRing, Resampler16k, SpeechVad } from '../src/dsp.mjs';
import { EchoGuard } from '../src/echo-guard.mjs';
import { BackchannelController } from '../src/backchannels.mjs';
import { labeledPhrases, Output, playedPrefix } from '../src/audio.mjs';
import { Duplex } from '../src/duplex.mjs';
import { overlapType } from '../src/conversation.mjs';
import { Metrics } from '../src/metrics.mjs';
import { InterruptionController } from '../src/interruption.mjs';
import { REACTIONS } from '../src/reactions.mjs';

test('Delayed output is recognizable while unrelated simultaneous speech leaves a large residual', () => {
  let seed = 19;
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - .5) * .46;
  const rate = 2000;
  const audio = Array.from({ length: rate }, noise);
  const pure = new EchoGuard(rate);
  const mixed = new EchoGuard(rate);
  const delay = 134;
  const signals = [];
  for (const [i, sample] of audio.entries()) {
    const reflected = .72 * (audio[i - delay] ?? 0);
    const echo = pure.push(reflected, sample);
    const double = mixed.push(reflected + noise(), sample);
    if (i > delay + pure.window && echo) signals.push([echo, double]);
  }
  assert.ok(signals.length > 6);
  assert.ok(signals.every(([echo, speech]) => echo.score > .99 && speech.residual > .42));
  assert.equal(overlapType('Маю одну важливу деталь', 620, 'Маю одну важливу деталь', false), 'interruption');
  assert.equal(overlapType('Маю одну важливу деталь', 620, 'Маю одну важливу деталь', true), 'noise_or_echo');
  assert.equal(overlapType('Ні, зачекай', 130, '', false), 'interruption');
  assert.equal(overlapType('М-м', 325, '', false), 'acknowledgment');
});

test('Predictive permission survives an extension, plays at a trough, and rejects a correction', () => {
  const metrics = new Metrics();
  const controller = new BackchannelController(metrics, { naturalness: 'natural' });
  const original = { user_turn_id: 1, transcript_revision: 1, current_utterance: 'Мені треба більше часу', speech_active: true,
    speech_duration_ms: 3000, local_trough_ms: 110 };
  const answers = { backchannel_appropriate: { noul: .72 }, backchannel_upcoming: { noul: .8 }, sensitive_context: { noul: .03 },
    backchannel_type: { choice: 'neutral_mhm', probabilities: { neutral_mhm: .9 } } };
  const trace = metrics.trace('backchannels', {});
  controller.offer(original, answers, trace, 1000);
  assert.equal(controller.select({ ...original, local_trough_ms: 60 }, 1050, false, () => ({})), null);
  const clip = { allowsOverlap: true };
  assert.equal(controller.select({ ...original, current_utterance: `${original.current_utterance} сьогодні` }, 1100, false, () => clip).clip, clip);
  assert.deepEqual(trace.steps.map(step => step.stage), ['permission_granted', 'waiting_for_boundary', 'boundary_detected', 'audio_selected']);
  const second = metrics.trace('backchannels', {});
  controller.offer(original, answers, second, 5200);
  assert.equal(controller.select({ ...original, current_utterance: `${original.current_utterance} але я не можу` }, 5300, false, () => clip), null);
  assert.equal(second.steps.at(-1).reason, 'TRANSCRIPT_CHANGED');
});

test('Bounded ASR backlog preserves the order of speech by evicting queued quiet frames', () => {
  const run = new Duplex({ mode: 'D', duplexProfile: 'F', asrQueueMs: 400 }, { update() {} });
  const sent = [];
  run.worker = { postMessage: data => sent.push(data.sequence) };
  run.capture = { port: { postMessage() {} } };
  run.context = { currentTime: 1 };
  const frame = (sequence, speech) => run.captureEvent({ type: 'pcm', pcm: new Float32Array(640), at: sequence / 25, sequence, speech });
  for (let i = 1; i <= 10; i++) frame(i, false);
  frame(11, true);
  frame(12, true);
  assert.equal(run.metrics.counts.asr_dropped_vad_quiet, 2);
  assert.equal(run.metrics.counts.asr_lost_audio_ms, 80);
  assert.equal(run.metrics.counts.asr_dropped_vad_speech, undefined);
  for (let i = 0; i < 12; i++) run.asr({ epoch: run.epoch, ms: 0, events: [] });
  assert.deepEqual(sent, [1, 2, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(run.metrics.peaks.asr_largest_input_gap_ms, 80);
});

test('Interrupted reply memory keeps the completed phrase by itself', () => {
  const run = new Duplex({ mode: 'D', duplexProfile: 'F' }, { update() {} });
  run.output = { stop() {} };
  run.reply = { approved: true, started: true, abort: new AbortController(), text: 'Перше речення. Друге речення.',
    estimatedPlayedText: 'Перше речення.', scheduledText: 'Перше речення. Друге речення.', trace: { marks: {}, steps: [] } };
  run.cancelReply('Перебивання');
  assert.deepEqual(run.history, [{ role: 'assistant', content: 'Перше речення.' }]);
  assert.equal(run.metrics.counts.interrupted_replies_with_played_prefix, 1);
});

test('Overlap controller separates acknowledgment, commands, silent noise and own echo', () => {
  const controller = new InterruptionController();
  const state = { speech_active: false, pause_ms: 420, speech_duration_ms: 310 };
  assert.equal(controller.local({ ...state, current_utterance: 'Угу.' }, {}, '', 470), 'acknowledgment');
  assert.equal(controller.local({ ...state, speech_active: true, current_utterance: 'Ні, зачекай' }, {}, '', 150), 'interruption');
  assert.equal(controller.local({ ...state, current_utterance: '' }, {}, '', 470), 'noise');
  assert.equal(controller.local({ ...state, current_utterance: 'о у гу' }, {}, '', 470), null);
  assert.equal(controller.local({ ...state, speech_active: true, speech_duration_ms: 440, current_utterance: 'о у гу' }, {}, '', 350), null);
  assert.equal(controller.local({ ...state, current_utterance: 'о у гу' }, {}, '', 1150), 'noise');
  assert.equal(controller.local({ ...state, current_utterance: 'Сьогодні гарна погода' }, { echo: true }, 'Сьогодні гарна погода', 500), 'echo');
});

test('Echo detected at VAD onset stays an overlap until its ASR text can be cleared', () => {
  const run = new Duplex({ mode: 'D', duplexProfile: 'F', pace: 'responsive', language: 'uk', eou: .62 }, { update() {} });
  run.context = { currentTime: 10 };
  run.reply = { approved: true, started: true, scheduledText: 'Сьогодні гарна погода.' };
  run.outputState = 'speaking';
  run.echoWindows = [{ at: 9.94, score: .99 }, { at: 9.98, score: .99 }];
  run.vad({ active: true, at: 10, edge: 9.96, echoAtGate: true });
  assert.equal(run.overlap.echo, true);
  run.asr({ epoch: run.epoch, at: 10, ms: 0, events: [{ type: 'partial', open: [{ text: 'Сьогодні гарна погода.' }] }] });
  run.reply = null;
  run.lastSpoken = 'Сьогодні гарна погода.';
  run.vad({ active: false, at: 10.5, edge: 10.36 });
  run.tick();
  assert.equal(run.transcript.text, '');
  assert.equal(run.metrics.counts.overlap_echo, 1);
});

test('Ten Ukrainian voices each have 26 opt-in reaction clips with correct PCM duration', async () => {
  const database = new URL('../audio/duplex/manifest.json', import.meta.url);
  const catalog = JSON.parse(await readFile(database, 'utf8'));
  assert.equal(catalog.length, 260);
  assert.equal(new Set(catalog.map(entry => entry.id)).size, catalog.length);
  for (const voice of ['M1', 'M2', 'M3', 'M4', 'M5', 'F1', 'F2', 'F3', 'F4', 'F5']) {
    for (const [category, config] of Object.entries(REACTIONS)) {
      const group = catalog.filter(entry => entry.voice === voice && entry.category === category);
      assert.equal(group.length, config.count);
      for (const descriptor of group) {
        assert.equal(descriptor.approved, false);
        assert.equal(descriptor.allowsOverlap, !!config.overlap);
        const wav = await readFile(new URL(`../${descriptor.file}`, database));
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
        assert.equal(Math.round((wav.length - 44) * 500 / wav.readUInt32LE(24)), descriptor.duration_ms);
      }
    }
  }
});

test('Resampler16k provides >50 dB anti-aliasing on 48 kHz and accurate 44.1 kHz polyphase decimation', () => {
  const pass = new Resampler16k(48000, 16000);
  const stop = new Resampler16k(48000, 16000);
  const outPass = new Float32Array(2000), outStop = new Float32Array(2000);
  let nPass = 0, nStop = 0;
  for (let i = 0; i < 4800; i++) {
    nPass = pass.pushSample(Math.sin(2 * Math.PI * 1000 * i / 48000), outPass, nPass);
    nStop = stop.pushSample(Math.sin(2 * Math.PI * 12000 * i / 48000), outStop, nStop);
  }
  assert.equal(nPass, 1600);
  const rms = (arr, from, to) => Math.sqrt(arr.subarray(from, to).reduce((s, v) => s + v * v, 0) / (to - from));
  const stopDb = 20 * Math.log10(rms(outStop, 100, nStop) / rms(outPass, 100, nPass));
  assert.ok(stopDb < -50, `Expected <-50 dB stopband attenuation, got ${stopDb.toFixed(1)} dB`);

  const frac = new Resampler16k(44100, 16000);
  const outFrac = new Float32Array(2000);
  let nFrac = 0;
  for (let i = 0; i < 4410; i++) {
    nFrac = frac.pushSample(Math.sin(2 * Math.PI * 1000 * i / 44100), outFrac, nFrac);
  }
  assert.ok(Math.abs(nFrac - 1600) <= 1, `Expected ~1600 samples from 4410 @ 44.1 kHz, got ${nFrac}`);
  assert.ok(Math.abs(rms(outFrac, 100, nFrac) - Math.SQRT1_2) < 0.03);
});

test('SpeechVad detects Ukrainian speech while rejecting 90 Hz thumps, clicks and stationary fan hum', async () => {
  const raw = await readFile(new URL('../audio/duplex/uk_M1_gentle_reassurance_01.wav', import.meta.url));
  const sr = raw.readUInt32LE(24);
  const i16 = new Int16Array(raw.buffer, raw.byteOffset + 44, (raw.length - 44) / 2);
  const resampler = new Resampler16k(sr, 16000);
  const speech = new Float32Array(Math.ceil(i16.length * 16000 / sr) + 16);
  let n = 0;
  for (let i = 0; i < i16.length; i++) n = resampler.pushSample(i16[i] / 32768, speech, n);

  const countActive = (signal, from = 0) => {
    const vad = new SpeechVad({ sampleRate: 16000, threshold: 0.012 });
    let active = 0;
    for (let i = 0; i < signal.length; i++) {
      const r = vad.push(signal[i], i / 16000);
      if (r && r.active && i >= from) active++;
    }
    return active;
  };
  assert.ok(countActive(speech.subarray(0, n)) >= 20, 'Expected real Ukrainian speech to trigger VAD');

  const thump = new Float32Array(16000);
  for (let i = 3200; i < 6400; i++) thump[i] = 0.08 * Math.sin(2 * Math.PI * 90 * i / 16000);
  assert.equal(countActive(thump), 0, 'Expected 90 Hz desk thump to be rejected');

  const click = new Float32Array(16000);
  for (let i = 4000; i < 4020; i++) click[i] = 0.25 * Math.exp(-(i - 4000) / 5);
  assert.equal(countActive(click), 0, 'Expected sharp keyboard click to be rejected');

  const fan = new Float32Array(32000);
  let seed = 1, lp = 0;
  for (let i = 0; i < fan.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    lp = lp * 0.92 + ((seed / 2 ** 32) - 0.5) * 0.06;
    fan[i] = lp;
  }
  assert.equal(countActive(fan, 16000), 0, 'Expected stationary fan hum to adapt out within 1 s');
});

test('EchoGuard detects nonlinear reverberant room echo while separating double-talk', async () => {
  const load = async file => {
    const b = await readFile(new URL(file, import.meta.url));
    const sr = b.readUInt32LE(24);
    const i16 = new Int16Array(b.buffer, b.byteOffset + 44, (b.length - 44) / 2);
    return { sr, f: Float32Array.from(i16, s => s / 32768) };
  };
  const a = await load('../audio/duplex/uk_M1_gentle_reassurance_01.wav');
  const b = await load('../audio/duplex/uk_F1_soft_understanding_01.wav');
  const N = Math.round(a.sr * 1.8);
  const ref = new Float32Array(N), user = new Float32Array(N), rir = new Float32Array(N);
  for (let i = 0; i < N; i++) { ref[i] = a.f[i % a.f.length]; user[i] = b.f[i % b.f.length]; }
  const delay = Math.round(a.sr * 0.11);
  let hp = 0;
  const alpha = 1 - Math.exp(-2 * Math.PI * 350 / a.sr);
  for (let i = delay + 900; i < N; i++) {
    const raw = -0.55 * ref[i - delay] + 0.25 * ref[i - delay - 240] - 0.14 * ref[i - delay - 600];
    hp += alpha * (raw - hp);
    rir[i] = Math.tanh((raw - hp) * 1.6) * 0.55;
  }
  const egEcho = new EchoGuard(a.sr), egDT = new EchoGuard(a.sr), egUser = new EchoGuard(a.sr);
  let echoHits = 0, dtHits = 0, dtTotal = 0, falseEcho = 0;
  for (let i = 0; i < N; i++) {
    const e1 = egEcho.push(rir[i], ref[i]);
    const e2 = egDT.push(rir[i] + user[i] * 0.85, ref[i]);
    const e3 = egUser.push(user[i] * 0.85, ref[i]);
    if (i > delay + a.sr * 0.2 && e1) {
      if (e1.score >= 0.85 && !e1.doubleTalk) echoHits++;
      dtTotal++;
      if (e2.doubleTalk || e2.score < 0.85) dtHits++;
      if (e3.score >= 0.85) falseEcho++;
    }
  }
  assert.ok(echoHits >= 12, `Expected nonlinear reverberant echo detections, got ${echoHits}`);
  assert.ok(dtHits / dtTotal >= 0.9, `Expected >=90% double-talk separation, got ${dtHits}/${dtTotal}`);
  assert.equal(falseEcho, 0, 'Expected zero false echo triggers on unrelated speech');
});

test('AudioRingView preserves exact FIFO samples across wrap-around and supports random-access readBlockAt', () => {
  const { sab, capacity } = createAudioRing(2048);
  const ring = new AudioRingView(sab, capacity);
  const out = new Float32Array(640);
  for (let block = 0; block < 10; block++) {
    const src = Float32Array.from({ length: 640 }, (_, i) => block * 1000 + i);
    const pos = ring.writeBlock(src, true);
    assert.ok(pos >= 0);
    assert.equal(ring.readBlockAt(pos, out), true);
    assert.deepEqual(out, src);
  }
  assert.equal(ring.availableRead(), 0);
});

test('SAB pcm-ring preserves speech priority on overflow without losing speech PCM', () => {
  const { sab, capacity } = createAudioRing(65536);
  const ring = new AudioRingView(sab, capacity);
  const run = new Duplex({ mode: 'D', duplexProfile: 'F', asrQueueMs: 400 }, { update() {} });
  const received = [];
  const scratch = new Float32Array(640);
  run.worker = {
    postMessage(msg) {
      if (msg.type === 'pcm-ring') {
        assert.equal(ring.readBlockAt(msg.ringPos, scratch), true, `Expected valid ring slot for seq ${msg.sequence}`);
        received.push({ seq: msg.sequence, speech: msg.speech, tag: scratch[0] });
      } else if (msg.type === 'ring-advance') {
        ring.advanceRead(msg.to);
      }
    },
  };
  run.capture = { port: { postMessage() {} } };
  run.context = { currentTime: 1 };

  const emit = (sequence, speech) => {
    const block = new Float32Array(640);
    block.fill(sequence);
    const ringPos = ring.writeBlock(block, speech);
    assert.ok(ringPos >= 0);
    run.captureEvent({ type: 'pcm-ring', ringPos, at: sequence / 25, sequence, speech });
  };

  // Fill queue (10 slots = 400 ms): frames 1-2 in-flight, backlog = [3:speech, 4..10:quiet]
  emit(1, false);
  emit(2, false);
  emit(3, true);
  for (let i = 4; i <= 10; i++) emit(i, false);
  // Overflow with a new quiet frame (11): MUST drop incoming quiet, NEVER evict speech frame 3!
  emit(11, false);
  // Overflow with a new speech frame (12): MUST evict oldest quiet (frame 4), keeping speech frames 3 and 12!
  emit(12, true);

  assert.equal(run.metrics.counts.asr_dropped_vad_speech, undefined, 'Zero speech frames may be evicted');
  assert.equal(run.metrics.counts.asr_dropped_vad_quiet, 2);

  for (let i = 0; i < 12; i++) run.asr({ epoch: run.epoch, ms: 0, events: [] });
  assert.deepEqual(received.map(r => r.seq), [1, 2, 3, 5, 6, 7, 8, 9, 10, 12]);
  assert.deepEqual(received.map(r => r.tag), [1, 2, 3, 5, 6, 7, 8, 9, 10, 12]);
  assert.equal(ring.availableRead(), 0);
});

test('Mute and unmute with SAB ring preserves the very first fresh PCM block', () => {
  const { sab, capacity } = createAudioRing(65536);
  const ring = new AudioRingView(sab, capacity);
  const run = new Duplex({ mode: 'D', duplexProfile: 'F', asrQueueMs: 400 }, { update() {} });
  const freshRead = [];
  const scratch = new Float32Array(640);
  let workerEpoch = run.epoch;
  run.worker = {
    postMessage(msg) {
      if (msg.type === 'reset') {
        if (Number.isInteger(msg.advanceTo)) ring.advanceRead(msg.advanceTo);
        workerEpoch = msg.epoch;
      } else if (msg.type === 'ring-advance') {
        ring.advanceRead(msg.to);
      } else if (msg.type === 'pcm-ring') {
        assert.equal(ring.readBlockAt(msg.ringPos, scratch), true);
        if (msg.epoch === workerEpoch) freshRead.push({ seq: msg.sequence, tag: scratch[0] });
      }
    },
  };
  run.capture = { port: { postMessage() {} } };
  run.media = { getAudioTracks: () => [{ enabled: true }] };
  run.context = { currentTime: 1 };

  const emit = (sequence, tag, speech = true) => {
    const block = new Float32Array(640);
    block.fill(tag);
    const ringPos = ring.writeBlock(block, speech);
    assert.ok(ringPos >= 0);
    run.captureEvent({ type: 'pcm-ring', ringPos, at: sequence / 25, sequence, speech });
  };

  // Pre-mute frames (1-2 sent, 3-4 queued in backlog)
  emit(1, 101);
  emit(2, 102);
  emit(3, 103);
  emit(4, 104);
  // Mute: resets backlog & advances READ to end of frame 4
  run.toggleMute();
  // Late in-flight frame written by worklet just before pause arrives while muted
  emit(5, 105);
  // Unmute & emit the first fresh PCM block (tag = 999)
  run.toggleMute();
  run.pendingFrames = 0;
  emit(6, 999);

  assert.deepEqual(freshRead.at(-1), { seq: 6, tag: 999 }, 'First fresh block after unmute must not be swallowed');
  assert.equal(ring.availableRead(), 0);
});

test('Output.stop() before abort() immediately settles play() waiting on a slow stream', async () => {
  const context = { currentTime: 0, createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() {} }) };
  const output = new Output(context, {});

  // 1. stop() followed by abort() while waiting for first chunk
  const neverYielding = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const abort1 = new AbortController();
  const playing1 = output.play(neverYielding, { signal: abort1.signal });
  await new Promise(resolve => setTimeout(resolve, 10));
  output.stop();
  abort1.abort();
  await assert.rejects(
    Promise.race([playing1, new Promise((_, reject) => setTimeout(() => reject(new Error('Output.play hung!')), 150))]),
    { name: 'AbortError' },
  );

  // 2. stop() alone (without abort()) must also immediately settle play()
  const abort2 = new AbortController();
  const playing2 = output.play(neverYielding, { signal: abort2.signal });
  await new Promise(resolve => setTimeout(resolve, 10));
  output.stop();
  await assert.rejects(
    Promise.race([playing2, new Promise((_, reject) => setTimeout(() => reject(new Error('Output.play hung on stop()!')), 150))]),
    { name: 'AbortError' },
  );
});

test('Output prefetches next phrase while playing and preserves partial played prefix on interruption', async () => {
  assert.equal(playedPrefix('Перше слово друге третє четверте', 0.5), 'Перше слово друге');
  assert.equal(playedPrefix('Коротке речення.', 0.05), '');
  assert.equal(playedPrefix('Коротке речення.', 0.95), 'Коротке речення.');

  let synthStarted = 0;
  let finishChunk0;
  const sdk = {
    async synthesize(text) {
      synthStarted++;
      return { pcm: new Float32Array(1600), sampleRate: 16000, duration: 0.5, synthesisMs: 10, synthesisStartEpochMs: performance.timeOrigin + performance.now() };
    },
  };
  const context = {
    currentTime: 0,
    createBuffer: () => ({ duration: 0.5, getChannelData: () => new Float32Array(1600) }),
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() { finishChunk0 = () => this.onended?.(); }, stop() {} };
    },
  };
  const output = new Output(context, {});
  const abort = new AbortController();
  const stream = labeledPhrases(sdk, ['Перша фраза. ', 'Друга фраза.'], { language: 'uk', voice: 'M1' }, abort.signal, () => {});
  let firstScheduled;
  const scheduled = new Promise(resolve => { firstScheduled = resolve; });
  const playing = output.play(stream, { signal: abort.signal, onScheduled: () => firstScheduled?.() });
  await scheduled;
  // Give prefetch microtask loop a tick to pull phrase 2 while phrase 1 is still active.
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(synthStarted, 2, 'Expected phrase 2 to be synthesized while phrase 1 is still playing');
  context.currentTime = 0.25;
  assert.equal(output.currentProgress().fraction, 0.5);
  abort.abort();
  await assert.rejects(playing, { name: 'AbortError' });
});

test('Punctuation revision does not abort Decisions and prolonged pause re-queries Jev at localPause', async () => {
  const fetchOriginal = globalThis.fetch;
  let decisionCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('v1/chat/completions')) {
      return new Response('data: {"choices":[{"delta":{"content":"Привіт!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    decisionCalls++;
    return Response.json({ answers: {
      turn_complete: { type: 'noul', noul: decisionCalls === 1 ? 0.3 : 0.9 },
      take_turn: { type: 'noul', noul: decisionCalls === 1 ? 0.2 : 0.9 },
      backchannel_appropriate: { type: 'noul', noul: 0.1 },
      backchannel_upcoming: { type: 'noul', noul: 0.1 },
      sensitive_context: { type: 'noul', noul: 0.02 },
      backchannel_type: { type: 'choice', choice: 'neutral_mhm', probabilities: {
        neutral_mhm: 0.4, attentive_uhu: 0.1, acknowledgment: 0.1, soft_understanding: 0.1,
        active_listening: 0.1, invite_continue: 0.1, gentle_reassurance: 0.1,
      } },
    } });
  };
  try {
    const engine = new Duplex({ key: 'test-key', mode: 'D', duplexProfile: 'F', pace: 'responsive', eou: 0.62 }, { update() {} });
    const t0 = performance.now();
    engine.asr({ epoch: engine.epoch, events: [{ type: 'partial', open: [{ text: 'Привіт' }] }] });
    const rev1 = engine.transcript.revision;
    engine.asr({ epoch: engine.epoch, events: [{ type: 'partial', open: [{ text: 'Привіт.' }] }] });
    assert.equal(engine.transcript.revision, rev1, 'Punctuation-only revision must not bump semantic revision');

    engine.speaking = false;
    engine.pauseAt = t0 - 320;
    engine.transcript.changedAt = t0 - 300;
    engine.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(decisionCalls, 1, 'Expected first Jev query at minPause');

    // Simulate silence growing past localPause (780 ms in responsive) and interval (650 ms):
    engine.pauseAt = performance.now() - 820;
    engine.decisionAt = performance.now() - 700;
    engine.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(decisionCalls, 2, 'Expected second Jev query at localPause instead of freezing until maxPause');
  } finally { globalThis.fetch = fetchOriginal; }
});

