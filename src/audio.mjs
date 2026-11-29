import { IncrementalSegmenter, TinyTTS } from '../vendor/tinytts/tinytts.mjs';

export async function loadSpeech(signal, onProgress) {
  const sdk = new TinyTTS();
  const local = new URL('../models/tts/small.st3', import.meta.url);
  const present = await fetch(local, { method: 'HEAD', signal }).then(response => response.ok &&
    Number(response.headers.get('content-length')) === 74097274).catch(() => false);
  try {
    const model = await sdk.loadProfile('small', { signal, onProgress,
      ...(present && { baseUrl: new URL('.', local) }) });
    return { sdk, model };
  } catch (error) {
    sdk.dispose();
    throw error;
  }
}

export function voiceOptions(settings) {
  return { language: settings.language, voice: settings.voice, steps: 5, mode: 'w4a8-asym', maxQueuedChunks: 1,
    ...(settings.pace === 'responsive' && { speed: 1.13 }) };
}

// TinyTTS recognizes a newline as an explicit phrase boundary.
export async function* shortOpening(deltas) {
  let prefix = '';
  let opened = false;
  for await (const delta of deltas) {
    if (opened) { yield delta; continue; }
    prefix += delta;
    const sentence = prefix.match(/^[^\n]{0,40}?[.!?](?=\s)/u);
    if (sentence || prefix.includes('\n')) {
      yield prefix;
    } else {
      const clause = prefix.match(/^.{14,39}?[,;:—](?=\s)/u);
      const wordBreak = prefix.length > 46 ? prefix.slice(0, 46).search(/\s+\S*$/u) : -1;
      const boundary = clause?.[0].length ?? (wordBreak >= 24 ? wordBreak : -1);
      if (boundary < 0 && prefix.length <= 64) continue;
      yield boundary < 0 ? prefix : `${prefix.slice(0, boundary)}\n${prefix.slice(boundary)}`;
    }
    opened = true;
    prefix = '';
  }
  if (prefix) yield prefix;
}

export async function* prefetchedChunks(stream, firstChunk, signal) {
  try {
    const first = await firstChunk;
    signal.throwIfAborted();
    if (first.error) throw first.error;
    if (first.done) return;
    yield first.value;
    yield* stream;
  } finally { await stream.return?.(); }
}

export async function* labeledPhrases(sdk, deltas, settings, signal, onPhrase) {
  const segmenter = new IncrementalSegmenter({ language: settings.language });
  async function* phrases() {
    for await (const delta of deltas) yield* segmenter.push(delta);
    yield* segmenter.flush();
  }
  const started = performance.now();
  for await (const text of phrases()) {
    signal.throwIfAborted();
    const ready = performance.now();
    const chunk = await sdk.synthesize(text, voiceOptions(settings));
    const received = performance.now();
    onPhrase({ ...chunk, text }, ready, received);
    signal.throwIfAborted();
    yield { ...chunk, text, ttfaMs: received - started };
  }
}

// One active Web Audio source. Pausing preserves its offset without suspending capture.
export class Output {
  constructor(context, node) {
    this.context = context;
    this.node = node;
    this.id = 0;
    this.paused = false;
  }

  stop() {
    this.id++;
    this.interruptSource?.();
    this.resumeWaiter?.();
    this.paused = false;
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.interruptSource?.();
  }

  resume() {
    this.paused = false;
    this.resumeWaiter?.();
  }

  async wait(signal, id) {
    while (this.paused && id === this.id && !signal.aborted) {
      await new Promise(resolve => { this.resumeWaiter = resolve; });
      this.resumeWaiter = null;
    }
    signal.throwIfAborted();
    if (id !== this.id) throw new DOMException('Playback changed', 'AbortError');
  }

  async play(chunks, { signal, onChunk = () => {}, onScheduled = () => {}, onPlayed = () => {} }) {
    this.stop();
    const id = this.id;
    let previousEnd = null;
    const abort = () => { if (id === this.id) this.stop(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      for await (const chunk of chunks) {
        await this.wait(signal, id);
        const context = this.context;
        const buffer = chunk.buffer ?? context.createBuffer(1, chunk.pcm.length, chunk.sampleRate);
        if (!chunk.buffer) buffer.getChannelData(0).set(chunk.pcm);
        const gap = previousEnd == null ? null : (context.currentTime - previousEnd) * 1000;
        onChunk(chunk, gap);
        let offset = 0;
        let scheduled = false;
        while (offset < buffer.duration) {
          await this.wait(signal, id);
          offset = await new Promise(resolve => {
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(this.node);
            const start = context.currentTime;
            const settle = (next) => {
              source.onended = null;
              source.disconnect();
              this.interruptSource = null;
              resolve(next);
            };
            this.interruptSource = () => {
              source.stop();
              settle(Math.max(0, Math.min(buffer.duration, offset + context.currentTime - start) - 0.045));
            };
            source.onended = () => settle(buffer.duration);
            source.start(0, offset);
            if (!scheduled) {
              scheduled = true;
              onScheduled(chunk, performance.now());
            }
          });
        }
        await this.wait(signal, id);
        onPlayed(chunk);
        previousEnd = context.currentTime + (chunk.pauseMs ?? 0) / 1000;
        if (chunk.pauseMs > 0) await new Promise(resolve => setTimeout(resolve, Math.min(chunk.pauseMs, 400)));
      }
    } finally {
      signal.removeEventListener('abort', abort);
      if (id === this.id) this.stop();
    }
  }
}

export function wav(pcm, sampleRate) {
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const label = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  label(0, 'RIFF'); view.setUint32(4, view.byteLength - 8, true); label(8, 'WAVE');
  label(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  label(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), true);
  return new Blob([view.buffer], { type: 'audio/wav' });
}

export function cleanCue(pcm, sampleRate) {
  let first = 0, last = pcm.length, peak = 0;
  while (first < last && Math.abs(pcm[first]) < 0.008) first++;
  while (last > first && Math.abs(pcm[last - 1]) < 0.008) last--;
  pcm = pcm.slice(Math.max(0, first - sampleRate * 0.01), Math.min(pcm.length, last + sampleRate * 0.025));
  for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
  const gain = Math.min(2, 0.52 / (peak || 1)), ramp = sampleRate * 0.012;
  for (let i = 0; i < pcm.length; i++) pcm[i] *= gain * Math.min(1, i / ramp, (pcm.length - 1 - i) / ramp);
  return pcm;
}
