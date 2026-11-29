import { IncrementalSegmenter, TinyTTS } from '../vendor/tinytts/tinytts.mjs';

export async function loadSpeech(signal, onProgress, { mode = 'w4a8-asym', warmup = false, language = 'uk', voice = 'M1' } = {}) {
  const sdk = new TinyTTS();
  const local = new URL('../models/tts/small.st3', import.meta.url);
  const present = await fetch(local, { method: 'HEAD', signal }).then(response => response.ok &&
    Number(response.headers.get('content-length')) === 74097274).catch(() => false);
  try {
    const model = await sdk.loadProfile('small', { signal, onProgress, mode,
      ...(present && { baseUrl: new URL('.', local) }) });
    if (warmup && !signal?.aborted) {
      // Pre-warm WASM pages, quantized backend session, and vocoder buffers off the Turn-1 critical path.
      await sdk.synthesize('Так.', { language, voice, steps: 5, mode }).catch(() => {});
    }
    return { sdk, model };
  } catch (error) {
    sdk.dispose();
    throw error;
  }
}

export function voiceOptions(settings) {
  return { language: settings.language, voice: settings.voice, steps: 5, mode: 'w4a8-asym', maxQueuedChunks: 2,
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

/**
 * Pipelined phrase synthesis with per-phrase text attribution and full AbortSignal cancellation.
 * Uses TinyTTS.synthesizeStream (lookahead worker queue + tinytts_stream_cancel) so chunk N+1
 * synthesizes while chunk N is playing, eliminating inter-sentence dead air.
 */
export async function* labeledPhrases(sdk, deltas, settings, signal, onPhrase, onFirstAudioStage) {
  if (typeof sdk.synthesizeStream === 'function') {
    const stream = sdk.synthesizeStream(deltas, {
      ...voiceOptions(settings),
      signal,
      onFirstAudioStage,
      onChunkSynthesized: (chunk, readyAt, receivedAt) => onPhrase(chunk, readyAt, receivedAt),
    });
    yield* stream;
    return;
  }
  // Fallback for minimal mocks implementing only synthesize(): bounded 2-slot prefetch queue.
  const segmenter = new IncrementalSegmenter({ language: settings.language });
  const started = performance.now();
  const options = voiceOptions(settings);
  const queue = [];
  let done = false;
  let failure = null;
  let wakeConsumer = null;
  let wakeProducer = null;

  const producer = (async () => {
    try {
      const pushSeg = async (text) => {
        while (!signal.aborted && queue.length >= 2) {
          await new Promise(resolve => { wakeProducer = resolve; });
        }
        if (signal.aborted) return;
        const ready = performance.now();
        const chunk = await sdk.synthesize(text, options);
        const received = performance.now();
        const enriched = { ...chunk, text, ttfaMs: received - started };
        onPhrase(enriched, ready, received);
        if (signal.aborted) return;
        queue.push(enriched);
        wakeConsumer?.(); wakeConsumer = null;
      };
      for await (const delta of deltas) {
        if (signal.aborted) break;
        for (const text of segmenter.push(delta)) await pushSeg(text);
      }
      if (!signal.aborted) {
        for (const text of segmenter.flush()) await pushSeg(text);
      }
    } catch (error) {
      if (!signal.aborted) failure = error;
    } finally {
      done = true;
      wakeConsumer?.(); wakeConsumer = null;
    }
  })();

  try {
    for (;;) {
      while (!queue.length && !done && !failure && !signal.aborted) {
        await new Promise(resolve => { wakeConsumer = resolve; });
      }
      signal.throwIfAborted();
      if (queue.length) {
        const next = queue.shift();
        wakeProducer?.(); wakeProducer = null;
        yield next;
        continue;
      }
      if (failure) throw failure;
      if (done) break;
    }
    await producer;
  } finally {
    wakeProducer?.(); wakeProducer = null;
  }
}

/**
 * Estimate spoken prefix of a chunk interrupted mid-playback using proportional word timing.
 */
export function playedPrefix(text, fraction) {
  const clean = (text ?? '').trim();
  if (!clean || !Number.isFinite(fraction) || fraction < 0.12) return '';
  if (fraction >= 0.90) return clean;
  const words = clean.split(/\s+/u);
  if (words.length <= 1) return fraction >= 0.5 ? clean : '';
  const totalChars = words.reduce((sum, w) => sum + w.length + 1, 0);
  const targetChars = totalChars * fraction;
  let acc = 0;
  const kept = [];
  for (const word of words) {
    acc += word.length + 1;
    kept.push(word);
    if (acc >= targetChars) break;
  }
  return kept.join(' ');
}

// Lookahead hardware-clock Web Audio player with click-free soft fading, eager chunk
// prefetching (so TTS synthesizes chunk N+1 while chunk N plays), and exact offset tracking.
export class Output {
  constructor(context, node) {
    this.context = context;
    this.node = node;
    this.id = 0;
    this.paused = false;
    this.activePlayback = null;
    this.wakePlay = null;
  }

  currentProgress() {
    const active = this.activePlayback;
    if (!active) return null;
    const elapsed = this.paused
      ? active.offset
      : Math.max(0, Math.min(active.duration, active.offset + Math.max(0, this.context.currentTime - active.startedAt)));
    return {
      chunk: active.chunk,
      offset: elapsed,
      duration: active.duration,
      fraction: active.duration > 0 ? Math.max(0, Math.min(1, elapsed / active.duration)) : 0,
    };
  }

  stop() {
    this.id++;
    this.interruptSource?.(true);
    this.resumeWaiter?.();
    this.wakePlay?.();
    this.paused = false;
    this.activePlayback = null;
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.interruptSource?.(false);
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
    let nextStartTime = 0;

    // Background eager prefetch pulls up to 2 chunks ahead while current audio plays.
    const getIter = chunks[Symbol.asyncIterator] ?? chunks[Symbol.iterator];
    const iterator = getIter.call(chunks);
    const readyQueue = [];
    let producerDone = false;
    let producerError = null;
    let wakeConsumer = null;
    let wakeProducer = null;

    const wakeAll = () => {
      wakeConsumer?.(); wakeConsumer = null;
      wakeProducer?.(); wakeProducer = null;
      this.resumeWaiter?.();
    };
    this.wakePlay = wakeAll;

    const abort = () => {
      if (id === this.id) this.stop();
      wakeAll();
    };
    signal.addEventListener('abort', abort, { once: true });

    const prefetch = (async () => {
      try {
        while (id === this.id && !signal.aborted) {
          while (readyQueue.length >= 2 && id === this.id && !signal.aborted) {
            await new Promise(resolve => { wakeProducer = resolve; });
          }
          if (id !== this.id || signal.aborted) break;
          const step = await iterator.next();
          if (id !== this.id || signal.aborted) break;
          if (step.done) break;
          readyQueue.push(step.value);
          wakeConsumer?.(); wakeConsumer = null;
        }
      } catch (error) {
        if (id === this.id && !signal.aborted) producerError = error;
      } finally {
        producerDone = true;
        wakeConsumer?.(); wakeConsumer = null;
      }
    })();

    const nextChunk = async () => {
      while (!readyQueue.length && !producerDone && !producerError && id === this.id && !signal.aborted) {
        await new Promise(resolve => { wakeConsumer = resolve; });
      }
      signal.throwIfAborted();
      if (id !== this.id) throw new DOMException('Playback changed', 'AbortError');
      if (readyQueue.length) {
        const item = readyQueue.shift();
        wakeProducer?.(); wakeProducer = null;
        return { done: false, value: item };
      }
      if (producerError) throw producerError;
      return { done: true };
    };

    try {
      for (;;) {
        const step = await nextChunk();
        if (step.done) break;
        const chunk = step.value;
        await this.wait(signal, id);
        const context = this.context;
        const buffer = chunk.buffer ?? context.createBuffer(1, chunk.pcm.length, chunk.sampleRate);
        if (!chunk.buffer) buffer.getChannelData(0).set(chunk.pcm);
        const gap = previousEnd == null ? null : (context.currentTime - previousEnd) * 1000;
        onChunk(chunk, gap);
        let offset = 0;
        let scheduled = false;
        const hasEnvelope = typeof context.createGain === 'function';

        while (offset < buffer.duration) {
          await this.wait(signal, id);
          offset = await new Promise(resolve => {
            const source = context.createBufferSource();
            source.buffer = buffer;
            let env = null;
            if (hasEnvelope) {
              env = context.createGain();
              source.connect(env);
              env.connect(this.node);
            } else {
              source.connect(this.node);
            }

            const nowCtx = context.currentTime;
            const startAt = hasEnvelope && !scheduled && nextStartTime > nowCtx && nextStartTime - nowCtx <= 0.45
              ? nextStartTime
              : (hasEnvelope ? nowCtx : 0);
            const effectiveStart = hasEnvelope ? startAt : nowCtx;

            if (env) {
              // 6 ms click-free fade-in (especially important on resume after soft-pause).
              const fadeIn = offset > 0 ? 0.012 : 0.005;
              env.gain.setValueAtTime(0.0001, effectiveStart);
              env.gain.linearRampToValueAtTime(1.0, effectiveStart + fadeIn);
            }

            this.activePlayback = { chunk, offset, duration: buffer.duration, startedAt: effectiveStart };
            const cleanup = () => {
              source.onended = null;
              try { source.disconnect(); } catch {}
              try { env?.disconnect(); } catch {}
            };
            let settled = false;
            const settle = (next, deferDisconnect = false) => {
              if (settled) return;
              settled = true;
              if (deferDisconnect) {
                source.onended = cleanup;
                setTimeout(cleanup, 30);
              } else {
                cleanup();
              }
              this.interruptSource = null;
              if (this.activePlayback?.chunk === chunk) {
                this.activePlayback.offset = next;
              }
              resolve(next);
            };

            this.interruptSource = (stopping) => {
              const t = context.currentTime;
              const played = Math.max(0, Math.min(buffer.duration, offset + Math.max(0, t - effectiveStart)));
              const resumeAt = stopping ? played : Math.max(0, played - 0.06);
              let fading = false;
              if (env && t >= effectiveStart) {
                const fadeOut = 0.012;
                try {
                  env.gain.cancelScheduledValues(t);
                  env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), t);
                  env.gain.linearRampToValueAtTime(0.0001, t + fadeOut);
                  source.stop(t + fadeOut + 0.002);
                  fading = true;
                } catch {
                  try { source.stop(); } catch {}
                }
              } else {
                try { source.stop(); } catch {}
              }
              nextStartTime = 0;
              settle(resumeAt, fading);
            };

            source.onended = () => settle(buffer.duration);
            source.start(startAt, offset);
            if (!scheduled) {
              scheduled = true;
              onScheduled(chunk, performance.now());
            }
          });
        }
        await this.wait(signal, id);
        this.activePlayback = null;
        onPlayed(chunk);
        const pauseSec = chunk.pauseMs > 0 ? Math.min(chunk.pauseMs, 400) / 1000 : 0;
        previousEnd = context.currentTime + pauseSec;
        if (hasEnvelope) {
          nextStartTime = previousEnd;
        } else if (pauseSec > 0) {
          await new Promise(resolve => setTimeout(resolve, pauseSec * 1000));
        }
      }
    } finally {
      signal.removeEventListener('abort', abort);
      if (this.wakePlay === wakeAll) this.wakePlay = null;
      wakeAll();
      this.activePlayback = null;
      if (id === this.id) this.stop();
      void iterator.return?.().catch?.(() => {});
      void prefetch.catch(() => {});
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
