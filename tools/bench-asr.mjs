import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile, mkdir } from 'node:fs/promises';
import { ASR_FRAME_MS, ASR_QUEUE_MS, Duplex } from '../src/duplex.mjs';

const workerUrl = new URL('./wasm-bench.worker.mjs', import.meta.url);
const tts = new Worker(workerUrl, { workerData: 'tts' });
const profile = process.argv.includes('--priority') ? 'F' : 'A';
const wall = () => performance.timeOrigin + performance.now();
let sequence = 0;

async function synthesize(text) {
  const id = ++sequence;
  const result = new Promise((resolve) => {
    const receive = (data) => {
      if (data.id !== id) return;
      tts.off('message', receive);
      resolve(data);
    };
    tts.on('message', receive);
  });
  tts.postMessage({ id, text });
  return result;
}

function mono16k({ pcm, sampleRate }) {
  const length = Math.floor(pcm.length * 16000 / sampleRate);
  return Float32Array.from({ length }, (_, i) => {
    const pos = i * sampleRate / 16000;
    const index = Math.floor(pos);
    return pcm[index] + (pcm[Math.min(index + 1, pcm.length - 1)] - pcm[index]) * (pos - index);
  });
}

function labeledBlocks(audio) {
  const blocks = [];
  for (const pcm of audio) for (let i = 0; i < pcm.length; i += 640) {
    const block = new Float32Array(640);
    block.set(pcm.subarray(i, i + 640));
    const rms = Math.sqrt(block.reduce((energy, value) => energy + value * value, 0) / block.length);
    blocks.push({ block, speech: rms >= 0.012 });
  }
  return blocks;
}

async function run(blocks, limit, withTts) {
  const asr = new Worker(workerUrl, { workerData: 'asr' });
  try {
    const ready = once(asr, 'message');
    asr.postMessage({ type: 'init', language: 'uk', epoch: 1 });
    const [message] = await ready;
    if (message.type !== 'ready') throw new Error(message.detail ?? 'ASR initialization failed');
    const engine = new Duplex({ mode: 'B', language: 'uk', asrQueueMs: limit, duplexProfile: profile }, { update() {} });
    engine.worker = asr;
    engine.capture = { port: { postMessage() {} } };
    let workerError;
    asr.on('message', data => {
      if (data.type === 'error') workerError = data.detail;
      if (data.type === 'events') engine.asr(data);
    });
    const start = performance.now();
    engine.context = { get currentTime() { return (performance.now() - start) / 1000; } };
    const drops = [], synthesis = [];
    for (const [i, { block, speech }] of blocks.entries()) {
      const delivery = (i + 1) * ASR_FRAME_MS;
      await sleep(Math.max(0, start + delivery - performance.now()));
      if (workerError) throw new Error(workerError);
      if (withTts && [20, 55, 95, 135].includes(i)) {
        synthesis.push(synthesize('Почнімо з простого кроку. Спершу перевіримо час, а потім спокійно продовжимо розмову.'));
      }
      const before = engine.metrics.counts.asr_dropped_frames ?? 0;
      engine.captureEvent({ type: 'pcm', at: delivery / 1000, sequence: i + 1, pcm: block.slice(), speech });
      if ((engine.metrics.counts.asr_dropped_frames ?? 0) > before) drops.push(wall());
    }
    const deadline = performance.now() + 5000;
    while ((engine.pendingFrames || engine.asrBacklog.length) && performance.now() < deadline) await sleep(10);
    if (workerError || engine.pendingFrames || engine.asrBacklog.length) throw new Error(workerError ?? 'ASR queue did not drain');
    const windows = (await Promise.all(synthesis)).map(({ startedAt, endedAt }) => ({ startedAt, endedAt }));
    const report = engine.metrics.report();
    return { profile, limit_ms: limit, parallel_tts: withTts, input_frames: blocks.length,
      omitted_speech_frames: report.counts.asr_dropped_vad_speech ?? 0,
      omitted_quiet_frames: report.counts.asr_dropped_vad_quiet ?? 0,
      omitted_during_tts_wasm: drops.filter(at => windows.some(({ startedAt, endedAt }) => at >= startedAt && at <= endedAt)).length,
      largest_input_gap_ms: report.peaks.asr_largest_input_gap_ms ?? 0,
      peak_pending_ms: report.peaks.asr_queue_audio_ms, queue: report.latency.asr_worker_queue_ms,
      wasm: report.latency.asr_wasm_push_ms, with_eou_or_commit: report.latency.asr_push_with_eou_or_commit_ms ?? null,
      tts_jobs: windows.length };
  } finally { await asr.terminate(); }
}

try {
  await once(tts, 'message');
  const first = mono16k(await synthesize('Привіт. Підкажи, будь ласка, як швидко дістатися до Львова сьогодні ввечері?'));
  const second = mono16k(await synthesize('Зачекай, я помилилася. Насправді мені потрібен поїзд на завтра зранку.'));
  const blocks = labeledBlocks([first, new Float32Array(11200), second, new Float32Array(19200)]);
  const rows = [];
  for (const limit of ASR_QUEUE_MS) for (const parallel of [false, true]) {
    const result = await run(blocks, limit, parallel);
    rows.push(result);
    console.log(JSON.stringify(result));
  }
  const output = new URL('../reports/', import.meta.url);
  await mkdir(output, { recursive: true });
  const name = profile === 'F' ? 'asr-priority-matrix.local.json' : 'asr-matrix.local.json';
  await writeFile(new URL(name, output), JSON.stringify({ environment: 'Node Worker threads, real-time feed of synthetic audio', rows }, null, 2));
} finally { await tts.terminate(); }
