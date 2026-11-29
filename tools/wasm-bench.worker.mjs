import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';

globalThis.fetch = async (url) => {
  const file = new URL(url);
  if (file.protocol !== 'file:') throw new Error('Benchmark workers only fetch local model assets');
  return new Response(await readFile(file), { headers: { 'Content-Type': file.pathname.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' } });
};

if (workerData === 'asr') {
  globalThis.self = globalThis;
  globalThis.postMessage = (value, transfers) => parentPort.postMessage(value, transfers);
  await import('../workers/asr.worker.mjs');
  parentPort.on('message', data => self.onmessage({ data }));
} else {
  const { Runtime } = await import('../vendor/tinytts/runtime.mjs');
  const runtime = new Runtime();
  const model = await readFile(new URL('../models/tts/small.st3', import.meta.url));
  const wasm = variant => new URL(`../vendor/tinytts/assets/tinytts-${variant}.wasm`, import.meta.url).href;
  await runtime.load(new Blob([model]), { simd: 'auto', urls: { simd128: wasm('simd128'), 'relaxed-simd': wasm('relaxed-simd') } }, () => {});
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', ({ id, text }) => {
    const startedAt = performance.timeOrigin + performance.now();
    const { pcm, sampleRate } = runtime.synthesize(text, { language: 'uk', voice: 'M1', steps: 5, mode: 'w4a8-asym', seed: 42 });
    parentPort.postMessage({ type: 'audio', id, startedAt, endedAt: performance.timeOrigin + performance.now(), pcm, sampleRate }, [pcm.buffer]);
  });
}
