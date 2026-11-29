import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { EchoGuard } from '../src/echo-guard.mjs';
import { BackchannelController } from '../src/backchannels.mjs';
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
  assert.equal(controller.local({ ...state, current_utterance: 'о у гу' }, {}, '', 1150), 'noise');
  assert.equal(controller.local({ ...state, current_utterance: 'Сьогодні гарна погода' }, { echo: true }, 'Сьогодні гарна погода', 500), 'echo');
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
