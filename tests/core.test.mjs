import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { benchmark, scenarios } from '../src/benchmark.mjs';
import { fuse, LEGACY_TURN_QUESTIONS, overlapType, PREDICTION_QUESTIONS, Transcript, TURN_QUESTIONS } from '../src/conversation.mjs';
import { Output, prefetchedChunks, shortOpening } from '../src/audio.mjs';
import { decide, normalizeApiKey, sse, streamReply, validateAnswers } from '../src/openrouter.mjs';
import { Metrics } from '../src/metrics.mjs';
import { Duplex } from '../src/duplex.mjs';
import { scoreReplay } from '../src/replay.mjs';

test('TinyASR partials replace previous words and commits preserve the turn', () => {
  const transcript = new Transcript();
  transcript.apply([{ type: 'partial', open: [{ text: 'Добрий' }], tail: [{ text: 'в' }] }], 10);
  transcript.apply([{ type: 'partial', open: [{ text: 'Добрий' }], tail: [{ text: 'вечір' }] }], 20);
  transcript.apply([{ type: 'commit', words: [{ text: 'Добрий' }, { text: 'вечір.' }] }], 30);
  assert.equal(transcript.text, 'Добрий вечір.');
  assert.equal(transcript.turn, 1);
  transcript.next();
  assert.equal(transcript.turn, 2);
  assert.equal(transcript.text, '');
});

const answers = {
  next_action: { type: 'choice', choice: 'neutral_mhm', probabilities: { hold: 0.1, neutral_mhm: 0.8, attentive_ack: 0.05, invite_continue: 0.02, take_turn: 0.03 } },
  turn_complete: { type: 'noul', noul: 0.2 },
  backchannel_appropriate: { type: 'noul', noul: 0.91 },
  sensitive_context: { type: 'noul', noul: 0.04 },
};
const separated = { turn_complete: answers.turn_complete, sensitive_context: answers.sensitive_context,
  backchannel_appropriate: answers.backchannel_appropriate,
  backchannel_type: { type: 'choice', choice: 'neutral_mhm', probabilities: { neutral_mhm: .8, attentive_ack: .1, invite_continue: .1 } },
};

test('Speculation prediction and semantic reuse are requested separately', async () => {
  assert.equal(TURN_QUESTIONS.speculation_ready, undefined);
  assert.equal(PREDICTION_QUESTIONS.response_still_valid, undefined);
  const duplex = new Duplex({ key: 'test-key', mode: 'D', experiment: 'E', decision: 'test' }, { update() {} });
  const metrics = duplex.metrics;
  const input = words => ({ epoch: duplex.epoch, events: [{ type: 'partial', open: words.split(' ').map(text => ({ text })) }] });
  duplex.asr(input('Мені важко'));
  const reply = { done: true, inputText: 'Мені важко', text: 'Я слухаю.', match: 'мені важко', abort: new AbortController(),
    trace: metrics.trace('responses', { marks: {} }), specTrace: metrics.trace('speculation', {}), speculative: true };
  duplex.reply = reply;
  const fetchOriginal = globalThis.fetch;
  let finish;
  globalThis.fetch = (_url, options) => {
    const { state, questions } = JSON.parse(options.body);
    assert.deepEqual(Object.keys(questions), ['response_still_valid']);
    assert.equal(state.updated_transcript, 'Мені дуже важко');
    return new Promise(resolve => { finish = () => resolve(Response.json({ answers: { response_still_valid: { type: 'noul', noul: .96 } } })); });
  };
  try {
    duplex.asr(input('Мені дуже важко'));
    assert.equal(reply.validation, undefined);
    const validation = duplex.verifySpeculation(reply);
    duplex.asr(input('Мені дуже важко.'));
    finish();
    await validation;
    assert.equal(reply.validation.valid, true);
    assert.equal(reply.validation.revision, duplex.transcript.revision);
    assert.equal(metrics.counts.speculation_validation_requests, 1);
    duplex.asr(input('Мені не важко.'));
    assert.equal(duplex.reply, null);
  } finally { globalThis.fetch = fetchOriginal; }
});

test('Replay timestamps distinguish early replies from eligible interruptions and use the final checkpoint', () => {
  const fixture = { speech: [{ start_ms: 0 }, { start_ms: 2000 }], checkpoints: [{ end_ms: 1000 }, { end_ms: 3200 }],
    required: 'Одеса', forbidden: 'Київ', interruption_ms: 2000 };
  const responses = [
    { id: 1, marks: { audio_scheduled: 1800 }, steps: [{ stage: 'cancelled', ms: 2800 }] },
    { id: 2, marks: { audio_scheduled: 3300 }, steps: [] },
    { id: 3, marks: { audio_scheduled: 4300 }, steps: [], generated_text: 'Одеса!' },
  ];
  const row = scoreReplay(fixture, responses, 400);
  assert.deepEqual(row.checkpoints.map(point => point.latency_ms), [400, 700]);
  assert.deepEqual(row.premature_response_ids, [2]);
  assert.equal(row.output_active_at_interruption, true);
  assert.equal(row.final_answer.contains_required, true);
  assert.equal(row.final_answer.contains_forbidden, false);
});

test('OpenRouter keys reject invalid header characters before either request is sent', async () => {
  assert.equal(normalizeApiKey('\n sk-or-v1-example_123 \t'), 'sk-or-v1-example_123');
  assert.equal(normalizeApiKey('   '), '');
  for (const invalid of ['sk-or-v1-…', 'sk-or-v1-\u200bexample', 'Bearer sk-or-v1-example', '«sk-or-v1-example»', 'sk-or-v1-ключ']) {
    assert.throws(() => normalizeApiKey(invalid), /Вставте повний ключ OpenRouter/u);
  }
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('Unexpected request'); };
  try {
    const input = { key: 'sk-or-v1-…' };
    await assert.rejects(decide(input), /Вставте повний ключ OpenRouter/u);
    await assert.rejects(streamReply(input).next(), /Вставте повний ключ OpenRouter/u);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('401 distinguishes Decisions from the conversational model without exposing the key', async () => {
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 401 });
  try {
    const config = { key: 'test-key' };
    await assert.rejects(decide(config), { message: /для Decisions \(401\)/u });
    await assert.rejects(streamReply(config).next(), { message: /для розмовної моделі \(401\)/u });
  } finally { globalThis.fetch = fetchOriginal; }
});

test('Session metadata preserves mode D and the two configured routes after clearing the key', () => {
  const settings = { mode: 'D', pace: 'responsive', key: 'secret-test-key', llm: 'gemini-test', decision: 'jev-test', cooldown: 5000 };
  const engine = new Duplex(settings, { update() {} });
  assert.equal(engine.semantic, true);
  engine.stop();
  assert.equal(settings.key, '');
  const report = engine.metrics.report();
  assert.deepEqual(report.session, { mode: 'D', llm: 'gemini-test', decisions: 'jev-test', backchannels: true, speculation: false, cloud: true,
    experiment: 'A', decision_schema: 'independent', asr_queue_ms: 400, duplex_profile: 'A', naturalness: 'natural' });
  assert.ok(!JSON.stringify(report).includes('secret-test-key'));
  const local = new Duplex({ ...settings }, { update() {} });
  assert.deepEqual(local.metrics.report().session, { mode: 'D', llm: null, decisions: null, backchannels: false, speculation: true, cloud: false,
    experiment: 'Локальна', decision_schema: 'independent', asr_queue_ms: 400, duplex_profile: 'A', naturalness: 'natural' });
});

test('Decisions validates distributions and does not substitute confidence', () => {
  assert.equal(validateAnswers(answers, LEGACY_TURN_QUESTIONS), answers);
  assert.equal(validateAnswers(separated, TURN_QUESTIONS), separated);
  assert.throws(() => validateAnswers({ ...answers, next_action: { type: 'choice', choice: 'hold', confidence: 0.8 } }, LEGACY_TURN_QUESTIONS));
  assert.throws(() => validateAnswers({ ...separated, sensitive_context: { type: 'noul', noul: 1.1 } }, TURN_QUESTIONS));
});

test('A delayed decision cannot activate a newer transcript', async () => {
  const originalFetch = globalThis.fetch;
  let respond;
  globalThis.fetch = () => new Promise(resolve => { respond = resolve; });
  try {
    const engine = new Duplex({ language: 'uk', key: 'test', decision: 'typesafe/jev-1.14' }, { update() {} });
    const request = engine.request(engine.state(), TURN_QUESTIONS);
    engine.transcript.apply([{ type: 'partial', open: [{ text: 'Нова' }] }], performance.now());
    engine.dropDecision();
    respond(new Response(JSON.stringify({ answers: separated })));
    await request;
    assert.equal(engine.lastDecision, undefined);
    assert.equal(engine.metrics.counts.decision_stale, 1);
    const [trace] = engine.metrics.traces.backchannels;
    assert.deepEqual(trace.steps.map(step => step.stage), ['requested', 'received', 'rejected']);
    assert.equal(trace.steps.at(-1).reason, 'STALE_DECISION');
  } finally { globalThis.fetch = originalFetch; }
});

test('Fusion requires a local window and suppresses sensitive backchannels', () => {
  const state = { current_utterance: 'Так от, коли я прийшла…', speech_active: false, pause_ms: 650,
    transcript_stable_ms: 200, eou_probability: 0.14, eou_age_ms: 60, speech_duration_ms: 2100 };
  const config = { pace: 'balanced', eou: 0.62 }, options = { mode: 'D', canCue: true };
  assert.equal(fuse(state, answers, config, options).action, 'neutral_mhm');
  assert.equal(fuse({ ...state, speech_active: true }, answers, config, options).action, 'hold');
  assert.equal(fuse(state, { ...answers, sensitive_context: { noul: 0.8 } }, config, options).action, 'hold');
  assert.equal(fuse({ ...state, pause_ms: 2200 }, null, config, { mode: 'C', fallback: true }).action, 'take_turn');
  assert.equal(fuse(state, answers, config, { mode: 'D', canCue: false, cueBlock: 'COOLDOWN' }).reactionBlock, 'COOLDOWN');
  assert.equal(fuse(state, { ...answers, sensitive_context: { noul: 0.8 } }, config, options).reactionBlock, 'SENSITIVE_CONTEXT');
  assert.equal(fuse({ ...state, pause_ms: 1200 }, answers, config, options).reactionBlock, 'PAUSE_EXPIRED');
  assert.equal(fuse({ ...state, pause_ms: 650 }, { ...separated, turn_complete: { noul: .5 } }, config, options).action, 'neutral_mhm');
});

test('Semantic hold has a bounded pause while users can keep speaking or revising their turn', () => {
  const settings = { pace: 'responsive', eou: 0.62 };
  const state = { current_utterance: 'Привіт! Ти як? Як', speech_active: false,
    transcript_stable_ms: 200, pause_ms: 800, eou_probability: 0.8, eou_age_ms: 40 };
  const hold = { ...answers, next_action: { type: 'choice', choice: 'hold', probabilities: {
    hold: .8, take_turn: .05, neutral_mhm: .05, attentive_ack: .05, invite_continue: .05,
  } } };
  for (const mode of ['C', 'D']) {
    assert.equal(fuse(state, hold, settings, { mode }).action, 'hold');
    assert.equal(fuse({ ...state, pause_ms: 1600 }, hold, settings, { mode }).action, 'take_turn');
    assert.equal(fuse({ ...state, pause_ms: 1600, eou_age_ms: 2100 }, null, settings, { mode }).action, 'hold');
    assert.equal(fuse({ ...state, pause_ms: 2250, eou_age_ms: 2100 }, null, settings, { mode }).action, 'take_turn');
    assert.equal(fuse({ ...state, pause_ms: 3500, speech_active: true }, hold, settings, { mode }).action, 'hold');
    assert.equal(fuse({ ...state, pause_ms: 3500, transcript_stable_ms: 20 }, hold, settings, { mode }).action, 'hold');
  }
});

test('Backchannel diagnostics keep the missing clip reason and track completed playback', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ answers: separated }));
  try {
    for (const clip of [null, { id: 'uk-neutral-test' }]) {
      const engine = new Duplex({ key: 'test', language: 'uk', decision: 'typesafe/jev-1.14', mode: 'D',
        cooldown: 5000, pace: 'balanced', eou: 0.62 }, { update() {}, error: assert.fail, cue: () => clip });
      engine.transcript.apply([{ type: 'partial', open: [{ text: 'Я ще хочу продовжити' }] }], performance.now() - 300);
      engine.pauseAt = performance.now() - 600;
      engine.utteranceStart = engine.pauseAt - 2000;
      engine.output = { async play([cue], { onScheduled, onPlayed }) { onScheduled(cue, performance.now()); onPlayed(cue); } };
      const state = engine.state();
      engine.checkedRevision = state.transcript_revision;
      await engine.request(state, TURN_QUESTIONS);
      engine.tick();
      await Promise.resolve();
      const [trace] = engine.metrics.traces.backchannels;
      assert.equal(trace.category, 'neutral_mhm');
      engine.closeReaction('DECISION_EXPIRED');
      if (clip) {
        assert.deepEqual(trace.steps.map(step => step.stage), ['requested', 'received', 'recommended', 'permitted', 'scheduled', 'played']);
        assert.equal(trace.clip_id, clip.id);
      } else {
        assert.deepEqual(trace.steps.map(step => step.stage), ['requested', 'received', 'recommended', 'blocked', 'rejected']);
        assert.equal(trace.steps.at(-1).reason, 'NO_AUDIO_CLIP');
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Speculation diagnostics distinguish punctuation from changed words and resumed speech', async () => {
  const engine = new Duplex({ language: 'uk', mode: 'D' }, { update() {} });
  const revise = text => engine.asr({ epoch: engine.epoch, events: [{ type: 'partial', open: [{ text }] }] });
  revise('Мені важко');
  const reply = engine.makeReply(engine.transcript.text, true);
  revise('Мені важко.');
  assert.equal(engine.reply, reply);
  revise('Мені дуже важко.');
  assert.equal(engine.reply, null);
  assert.equal(reply.specTrace.steps.at(-1).reason, 'TRANSCRIPT_CHANGED');
  const other = engine.makeReply(engine.transcript.text, true);
  engine.context = { currentTime: 2 };
  engine.vad({ active: true, at: 2, edge: 1.96 });
  assert.equal(other.specTrace.steps.at(-1).reason, 'SPEECH_RESUMED');
  assert.ok(other.specTrace.cancelled_at_revision >= other.specTrace.revision);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(other.specTrace.steps.at(-1).stage, 'cancelled');
});

test('First-audio measurements preserve stages before the end of speech', () => {
  const metrics = new Metrics();
  const trace = metrics.trace('responses', { id: 1, marks: {} });
  const base = metrics.startedAt;
  for (const [stage, delta] of Object.entries({ first_text: 20, phrase_ready: 30, wasm_start: 35, wasm_end: 105,
    first_pcm: 110, speech_end: 120, decision_request: 125, decision_received: 190, turn_allowed: 200 })) {
    metrics.mark(trace, stage, base + delta);
  }
  metrics.firstAudio(trace, base + 201);
  const report = metrics.report();
  assert.ok(trace.marks.first_pcm < trace.marks.speech_end);
  for (const [name, ms] of Object.entries({ first_wasm_ms: 70, pcm_to_schedule_ms: 91, phrase_to_wasm_ms: 5, decision_request_ms: 65 })) {
    assert.equal(report.latency[name].p50, ms);
  }
});

test('Acknowledgment, stop command and transcript echo are distinguished', () => {
  assert.equal(overlapType('Угу.', 280, ''), 'acknowledgment');
  assert.equal(overlapType('Стоп, зачекай!', 130, ''), 'interruption');
  assert.equal(overlapType('сьогодні тепло', 600, 'Надворі сьогодні тепло.'), 'noise_or_echo');
  assert.equal(overlapType('', 140, ''), 'uncertain');
});

test('SSE handles split UTF-8, comments, multiple events and CRLF', async () => {
  const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: Привіт\r\ndata: друже\r\n\r\ndata: [DONE]\n\n');
  const stream = new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
    controller.close();
  } });
  const result = [];
  for await (const event of sse(stream)) result.push(event);
  assert.deepEqual(result, ['Привіт\nдруже', '[DONE]']);
});

test('Responsive synthesis releases a short opening and preserves response text', async () => {
  const text = ['Сьогодні на вулиці тепло, ', 'тож можемо піти на прогулянку.'];
  const deltas = shortOpening(text);
  assert.equal((await deltas.next()).value, 'Сьогодні на вулиці тепло,\n ');
  assert.equal((await deltas.next()).value, text[1]);
  assert.equal((await deltas.next()).done, true);
  const completeSentence = shortOpening(['Котра година?', ' Вже майже дев’ята.']);
  assert.equal((await completeSentence.next()).value, 'Котра година? Вже майже дев’ята.');
});

test('Prefetched audio is yielded once, and cancellation discards all prepared chunks', async () => {
  async function* produce() { yield 'first'; yield 'second'; }
  const controller = new AbortController();
  const stream = produce();
  const chunks = [];
  for await (const chunk of prefetchedChunks(stream, stream.next(), controller.signal)) chunks.push(chunk);
  assert.deepEqual(chunks, ['first', 'second']);
  const cancelled = produce();
  const first = cancelled.next();
  controller.abort();
  await assert.rejects(prefetchedChunks(cancelled, first, controller.signal).next(), { name: 'AbortError' });
  assert.equal((await cancelled.next()).done, true);
});

test('Playback resumes at the previous position and cancellation blocks stale chunks', async () => {
  const sources = [];
  let notify;
  const next = () => new Promise(resolve => { notify = resolve; });
  const context = { currentTime: 0, createBufferSource() {
    return { connect() {}, disconnect() {}, start(_, offset) { this.offset = offset; sources.push(this); notify(this); }, stop() { this.stopped = true; } };
  } };
  const output = new Output(context, {});
  const abort = new AbortController();
  const first = next();
  const chunk = { buffer: { duration: 1 } };
  const playing = output.play([chunk, chunk], { signal: abort.signal });
  await first;
  context.currentTime = 0.5;
  output.pause();
  assert.equal(sources[0].stopped, true);
  const second = next();
  output.resume();
  assert.ok((await second).offset > 0.4);
  abort.abort();
  await assert.rejects(playing, { name: 'AbortError' });
  assert.equal(sources.length, 2);
});

test('Synthetic benchmark contains 108 labeled cases and scores locally', async () => {
  assert.equal(new Set(scenarios.map(row => row.id)).size, 108);
  const result = await benchmark([null], { settings: { pace: 'balanced', eou: 0.62 },
    signal: new AbortController().signal, progress() {} });
  assert.equal(result.runs[0].summary.answered, 108);
  assert.equal(result.runs[0].summary.by_language.uk.n, 36);
});

test('Bundled WAVs match the manifest, are bounded and do not clip', async () => {
  const base = new URL('../audio/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', base)));
  assert.equal(manifest.length, 36);
  for (const entry of manifest) {
    const wav = await readFile(new URL(entry.file, base));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(Math.round(wav.readUInt32LE(40) / 2 / wav.readUInt32LE(24) * 1000), entry.duration_ms);
    assert.ok(entry.duration_ms > 80 && entry.duration_ms < 2500);
    for (let i = 44; i < wav.length; i += 2) assert.ok(Math.abs(wav.readInt16LE(i)) <= 17100);
  }
});

test('Ignored speculation is tracked without charging it twice', () => {
  const metrics = new Metrics();
  const usage = { cost: 0.01, completion_tokens: 36 };
  metrics.usage('llm', usage);
  metrics.usage('discarded_speculation', usage);
  assert.equal(metrics.report().known_cost_usd, 0.01);
});
