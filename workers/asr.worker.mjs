import { AudioRingView } from '../src/dsp.mjs';

const root = new URL('../', import.meta.url);
const decoder = new TextDecoder();
const FRAME_SAMPLES = 640; // 40 ms @ 16 kHz
const PREROLL_FRAMES = 8;  // 320 ms pre-roll buffer
const IDLE_SLEEP_FRAMES = 30; // 1.2 s clean quiet before gating idle ASR

let wasm, model, session, pcmPointer, epoch, language;
let ring = null;
const ringScratch = new Float32Array(FRAME_SAMPLES);

// Pre-allocated 320 ms circular pre-roll ring so waking from VAD sleep never clips the first syllable.
const preRoll = Array.from({ length: PREROLL_FRAMES }, () => new Float32Array(FRAME_SAMPLES));
let preRollHead = 0;
let preRollCount = 0;
let idleQuietFrames = 0;
let hasOpenText = false;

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

function clearPreRoll() {
  preRollHead = 0;
  preRollCount = 0;
  idleQuietFrames = 0;
  hasOpenText = false;
}

function reset(nextEpoch, finish = false) {
  if (session) {
    const events = finish ? JSON.parse(read(wasm.tinyasr_session_finish(session)) || '[]') : [];
    if (events.length) postMessage({ type: 'events', epoch, events, final: true });
    wasm.tinyasr_session_free(session);
  }
  epoch = nextEpoch;
  clearPreRoll();
  const code = new TextEncoder().encode(`${language}\0`);
  const pointer = allocate(code);
  session = wasm.tinyasr_session_new(model, pointer, pointer, wasm.tinyasr_clock(), 1);
  wasm.tinyasr_dealloc(pointer, code.length);
  if (!session) throw new Error('TinyASR session creation failed');
}

function frameRms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

function pushWasm(samples) {
  new Float32Array(wasm.memory.buffer, pcmPointer, samples.length).set(samples);
  const beforePush = performance.now();
  const pointer = wasm.tinyasr_session_push(session, pcmPointer, samples.length);
  const wasmMs = performance.now() - beforePush;
  const events = JSON.parse(read(pointer) || '[]');
  for (const event of events) {
    if (event.type === 'partial') {
      hasOpenText = (event.open?.length ?? 0) > 0 || (event.tail?.length ?? 0) > 0;
    } else if (event.type === 'commit') {
      hasOpenText = false;
    }
  }
  return { events, wasmMs };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      language = data.language;
      ring = data.ringSab ? new AudioRingView(data.ringSab, data.ringCapacity) : null;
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
      pcmPointer = wasm.tinyasr_alloc(FRAME_SAMPLES * 4);
      reset(data.epoch);
      postMessage({ type: 'ready', bytes: wasm.memory.buffer.byteLength, version: wasm.tinyasr_version() });
    } else if (data.type === 'reset') {
      if (ring && Number.isInteger(data.advanceTo)) ring.advanceRead(data.advanceTo);
      reset(data.epoch, data.finish);
    } else if (data.type === 'ring-advance') {
      if (ring && Number.isInteger(data.to)) ring.advanceRead(data.to);
    } else if (data.type === 'pcm' || data.type === 'pcm-ring') {
      const started = performance.now();
      let pcm = data.pcm;
      if (data.type === 'pcm-ring') {
        const ok = ring && (Number.isInteger(data.ringPos)
          ? ring.readBlockAt(data.ringPos, ringScratch)
          : ring.readBlock(ringScratch));
        if (!ok) {
          postMessage({ type: 'events', epoch: data.epoch, events: [], at: data.at, sequence: data.sequence,
            ms: performance.now() - started, queueMs: performance.timeOrigin + started - data.sentAt,
            wasmMs: 0, bytes: wasm.memory.buffer.byteLength });
          return;
        }
        pcm = ringScratch;
      }

      let events = [];
      let wasmMs = 0;
      if (data.epoch === epoch) {
        const hasAudio = data.speech === true || frameRms(pcm) >= 0.008;
        if (!hasAudio && !hasOpenText && data.allowIdleSleep !== false) {
          idleQuietFrames++;
        } else {
          idleQuietFrames = 0;
        }

        if (idleQuietFrames > IDLE_SLEEP_FRAMES) {
          // VAD-gated idle sleep: keep rolling 320 ms pre-roll at ~0% CPU instead of stalling TTS.
          preRoll[preRollHead].set(pcm);
          preRollHead = (preRollHead + 1) % PREROLL_FRAMES;
          if (preRollCount < PREROLL_FRAMES) preRollCount++;
        } else {
          // Flush chronological pre-roll seamlessly on wake before pushing current frame.
          if (preRollCount > 0) {
            const firstIdx = (preRollHead - preRollCount + PREROLL_FRAMES) % PREROLL_FRAMES;
            for (let i = 0; i < preRollCount; i++) {
              const res = pushWasm(preRoll[(firstIdx + i) % PREROLL_FRAMES]);
              wasmMs += res.wasmMs;
              if (res.events.length) events.push(...res.events);
            }
            preRollCount = 0;
            preRollHead = 0;
          }
          const res = pushWasm(pcm);
          wasmMs += res.wasmMs;
          if (res.events.length) events.push(...res.events);
        }
      }

      const recycle = data.type === 'pcm' && data.pcm?.buffer instanceof ArrayBuffer ? data.pcm.buffer : null;
      const message = {
        type: 'events', epoch: data.epoch, events, at: data.at, sequence: data.sequence,
        ms: performance.now() - started, queueMs: performance.timeOrigin + started - data.sentAt,
        wasmMs, bytes: wasm.memory.buffer.byteLength, ...(recycle && { recycle }),
      };
      if (recycle) postMessage(message, [recycle]);
      else postMessage(message);
    }
  } catch (error) {
    postMessage({ type: 'error', detail: error.message });
  }
};
