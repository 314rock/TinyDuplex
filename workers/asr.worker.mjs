const root = new URL('../', import.meta.url);
const decoder = new TextDecoder();
let wasm, model, session, pcmPointer, epoch, language;

async function asset(path, gzip = false) {
  const url = new URL(path, root);
  const cache = await globalThis.caches?.open('tinyduplex-asr-e034289').catch(() => null);
  let response = await cache?.match(url).catch(() => null);
  if (!response) {
    response = await fetch(url);
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    if (cache) await cache.put(url, response.clone()).catch(() => {});
  }
  if (!gzip) return new Uint8Array(await response.arrayBuffer());
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function allocate(bytes) {
  const pointer = wasm.tinyasr_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes);
  return pointer;
}

function read(pointer) {
  if (!pointer) return '';
  const bytes = new Uint8Array(wasm.memory.buffer);
  return decoder.decode(bytes.subarray(pointer, bytes.indexOf(0, pointer)));
}

function reset(nextEpoch, finish = false) {
  if (session) {
    const events = finish ? JSON.parse(read(wasm.tinyasr_session_finish(session)) || '[]') : [];
    if (events.length) postMessage({ type: 'events', epoch, events, final: true });
    wasm.tinyasr_session_free(session);
  }
  epoch = nextEpoch;
  const code = new TextEncoder().encode(`${language}\0`);
  const pointer = allocate(code);
  session = wasm.tinyasr_session_new(model, pointer, pointer, wasm.tinyasr_clock(), 1);
  wasm.tinyasr_dealloc(pointer, code.length);
  if (!session) throw new Error('TinyASR session creation failed');
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      language = data.language;
      const [plain, relaxed, weights, vad] = await Promise.all([
        asset('vendor/tinyasr/tinyasr.wasm'),
        asset('vendor/tinyasr/tinyasr-relaxed.wasm').catch(() => null),
        asset('models/asr/en-ru-uk.tzf.gz', true),
        asset('models/asr/silero_vad.onnx.gz', true),
      ]);
      const variant = relaxed && WebAssembly.validate(relaxed) ? relaxed : plain;
      const { instance } = await WebAssembly.instantiate(variant, { env: { now: () => performance.now() / 1000 } });
      wasm = instance.exports;
      const a = allocate(weights), v = allocate(vad), error = allocate(new Uint8Array(512));
      model = wasm.tinyasr_load(a, weights.length, v, vad.length, error, 512);
      const detail = read(error);
      wasm.tinyasr_dealloc(a, weights.length);
      wasm.tinyasr_dealloc(v, vad.length);
      wasm.tinyasr_dealloc(error, 512);
      if (!model) throw new Error(detail || 'TinyASR model load failed');
      pcmPointer = wasm.tinyasr_alloc(640 * 4);
      reset(data.epoch);
      postMessage({ type: 'ready', bytes: wasm.memory.buffer.byteLength, version: wasm.tinyasr_version() });
    } else if (data.type === 'reset') {
      reset(data.epoch, data.finish);
    } else if (data.type === 'pcm') {
      const started = performance.now();
      let events = [];
      let wasmMs;
      if (data.epoch === epoch) {
        new Float32Array(wasm.memory.buffer, pcmPointer, data.pcm.length).set(data.pcm);
        const beforePush = performance.now();
        const pointer = wasm.tinyasr_session_push(session, pcmPointer, data.pcm.length);
        wasmMs = performance.now() - beforePush;
        events = JSON.parse(read(pointer) || '[]');
      }
      postMessage({ type: 'events', epoch: data.epoch, events, at: data.at, sequence: data.sequence,
        ms: performance.now() - started, queueMs: performance.timeOrigin + started - data.sentAt,
        wasmMs, bytes: wasm.memory.buffer.byteLength });
    }
  } catch (error) {
    postMessage({ type: 'error', detail: error.message });
  }
};
