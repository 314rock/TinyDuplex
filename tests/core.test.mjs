import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { benchmark, scenarios } from '../src/benchmark.mjs';
import { fuse, overlapType, Transcript, TURN_QUESTIONS } from '../src/conversation.mjs';
import { Output, prefetchedChunks, shortOpening } from '../src/audio.mjs';
import { sse, validateAnswers } from '../src/openrouter.mjs';
import { Metrics } from '../src/metrics.mjs';
import { Duplex } from '../src/duplex.mjs';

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

test('Decisions validates distributions and does not substitute confidence', () => {
  assert.equal(validateAnswers(answers, TURN_QUESTIONS), answers);
  assert.throws(() => validateAnswers({ ...answers, next_action: { type: 'choice', choice: 'hold', confidence: 0.8 } }, TURN_QUESTIONS));
  assert.throws(() => validateAnswers({ ...answers, sensitive_context: { type: 'noul', noul: 1.1 } }, TURN_QUESTIONS));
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
    respond(new Response(JSON.stringify({ answers })));
    await request;
    assert.equal(engine.lastDecision, undefined);
    assert.equal(engine.metrics.counts.decision_stale, 1);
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
