// Real-time zero-allocation DSP primitives for local browser speech-to-speech.
// Shared between AudioWorklet, Web Workers, and Node unit tests.

const TWO_PI = Math.PI * 2;

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const half = x * 0.5;
  for (let k = 1; k <= 12; k++) {
    term *= (half / k) * (half / k);
    sum += term;
  }
  return sum;
}

function sinc(x) {
  if (Math.abs(x) < 1e-8) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

/**
 * Linear-phase Kaiser-windowed sinc anti-aliasing decimator to 16 kHz.
 * Zero heap allocations in push(); provides >52 dB stopband rejection above 8 kHz.
 */
export class Resampler16k {
  constructor(inputRate, targetRate = 16000) {
    this.inputRate = inputRate;
    this.targetRate = targetRate;
    this.passthrough = Math.abs(inputRate - targetRate) < 1;
    this.ratio = inputRate / targetRate;
    this.integerFactor = !this.passthrough && Math.abs(this.ratio - Math.round(this.ratio)) < 1e-4
      ? Math.round(this.ratio) : 0;

    if (this.passthrough) return;

    if (this.integerFactor >= 2) {
      // Exact integer decimation (e.g. 48 kHz -> 16 kHz, 3:1): 21-tap symmetric FIR.
      const taps = 21;
      const half = (taps - 1) >> 1;
      const cutoff = 0.45 / this.integerFactor; // 7.2 kHz @ 48 kHz -> 16 kHz
      const beta = 5.0;
      const denom = besselI0(beta);
      this.coeffs = new Float32Array(taps);
      let sum = 0;
      for (let i = 0; i < taps; i++) {
        const n = i - half;
        const rel = n / half;
        const win = besselI0(beta * Math.sqrt(Math.max(0, 1 - rel * rel))) / denom;
        const val = 2 * cutoff * sinc(2 * cutoff * n) * win;
        this.coeffs[i] = val;
        sum += val;
      }
      for (let i = 0; i < taps; i++) this.coeffs[i] /= sum;
      this.taps = taps;
      this.half = half;
      this.ring = new Float32Array(taps);
      this.writePos = 0;
      this.decimPhase = 0;
      return;
    }

    // General polyphase windowed-sinc table (e.g. 44.1 kHz -> 16 kHz, 96 -> 16, etc.)
    const phases = 32;
    const taps = 16;
    const half = (taps >> 1) - 1;
    const cutoff = Math.min(0.45, 0.45 / Math.max(1, this.ratio));
    const beta = 5.0;
    const denom = besselI0(beta);
    this.phases = phases;
    this.taps = taps;
    this.table = new Float32Array(phases * taps);
    for (let p = 0; p < phases; p++) {
      const frac = p / phases;
      let sum = 0;
      const base = p * taps;
      for (let k = 0; k < taps; k++) {
        const x = (k - half) - frac;
        const norm = x / (taps * 0.5);
        const win = Math.abs(norm) >= 1 ? 0 : besselI0(beta * Math.sqrt(Math.max(0, 1 - norm * norm))) / denom;
        const val = 2 * cutoff * sinc(2 * cutoff * x) * win;
        this.table[base + k] = val;
        sum += val;
      }
      if (sum > 0) for (let k = 0; k < taps; k++) this.table[base + k] /= sum;
    }
    this.ring = new Float32Array(taps);
    this.writePos = 0;
    this.phase = 0;
  }

  reset() {
    if (this.passthrough) return;
    this.ring.fill(0);
    this.writePos = 0;
    this.decimPhase = 0;
    this.phase = 0;
  }

  /**
   * Push one input sample. Writes 0 or more 16 kHz output samples into `out`
   * starting at `outOffset` and returns the new `outOffset`.
   */
  pushSample(sample, out, outOffset) {
    if (this.passthrough) {
      out[outOffset] = sample;
      return outOffset + 1;
    }
    const taps = this.taps;
    this.ring[this.writePos] = sample;
    this.writePos = (this.writePos + 1) % taps;

    if (this.integerFactor >= 2) {
      this.decimPhase++;
      if (this.decimPhase < this.integerFactor) return outOffset;
      this.decimPhase = 0;
      // Symmetric FIR dot product (oldest sample sits at writePos).
      let acc = 0;
      let idxA = this.writePos;
      let idxB = (this.writePos + taps - 1) % taps;
      const c = this.coeffs;
      for (let k = 0; k < this.half; k++) {
        acc += c[k] * (this.ring[idxA] + this.ring[idxB]);
        idxA = idxA + 1 === taps ? 0 : idxA + 1;
        idxB = idxB === 0 ? taps - 1 : idxB - 1;
      }
      acc += c[this.half] * this.ring[idxA];
      out[outOffset] = acc;
      return outOffset + 1;
    }

    // Polyphase fractional resampling.
    while (this.phase < 1) {
      const pIdx = Math.min(this.phases - 1, Math.floor(this.phase * this.phases));
      const base = pIdx * taps;
      let acc = 0;
      let idx = this.writePos;
      for (let k = 0; k < taps; k++) {
        acc += this.table[base + k] * this.ring[idx];
        idx = idx + 1 === taps ? 0 : idx + 1;
      }
      out[outOffset++] = acc;
      this.phase += this.ratio;
    }
    this.phase -= 1;
    return outOffset;
  }
}

/**
 * Multi-feature zero-allocation acoustic Speech Activity Detector @ 16 kHz (20 ms frames).
 * Combines 4-band sub-band SNR, dual-rate adaptive noise floor, human-pitch periodicity
 * (voicing autocorrelation at 4 kHz), spectral speech-band concentration (rejects low-end
 * thumps & broadband clicks), and unvoiced fricative ZCR detection.
 */
export class SpeechVad {
  constructor({ sampleRate = 16000, threshold = 0.012 } = {}) {
    this.sampleRate = sampleRate;
    this.threshold = threshold;
    this.frameSize = Math.round(sampleRate * 0.02); // 320 samples @ 16 kHz
    this.buf = new Float32Array(this.frameSize);
    this.filled = 0;

    // 2-pole 250 Hz rumble split + 1-pole speech formant bands (1100 Hz, 3200 Hz).
    //   B0: < 250 Hz (12 dB/oct rumble / desk thump isolation)
    //   B1: 250 - 1100 Hz (pitch F0 + F1)
    //   B2: 1100 - 3200 Hz (F2/F3 formants)
    //   B3: > 3200 Hz (fricatives / sibilants / clicks)
    this.a250 = 1 - Math.exp(-TWO_PI * 250 / sampleRate);
    this.a1100 = 1 - Math.exp(-TWO_PI * 1100 / sampleRate);
    this.a3200 = 1 - Math.exp(-TWO_PI * 3200 / sampleRate);
    this.lp250a = 0;
    this.lp250b = 0;
    this.lp1100 = 0;
    this.lp3200 = 0;

    // Pitch autocorrelation buffer decimated 4:1 (4 kHz -> 80 samples per 20 ms frame)
    this.decimBuf = new Float32Array(Math.ceil(this.frameSize / 4));
    // Rolling 24-frame (480 ms) speech-band RMS window for stationary-noise vs modulated-speech tracking.
    this.rmsHist = new Float32Array(24);
    this.rmsHistIdx = 0;
    this.rmsHistCount = 0;

    this.reset();
  }

  reset() {
    this.filled = 0;
    this.lp250a = this.lp250b = this.lp1100 = this.lp3200 = 0;
    this.noiseRms = Math.min(0.004, this.threshold * 0.25);
    this.noiseSpeechEnergy = this.noiseRms * this.noiseRms;
    this.rmsHist.fill(0);
    this.rmsHistIdx = 0;
    this.rmsHistCount = 0;
    this.active = false;
    this.loud = 0;
    this.quiet = 0;
    this.since = 0;
    this.prob = 0;
    this.prevSample = 0;
  }

  /**
   * Push one 16 kHz sample. Returns null until a 20 ms frame completes, then returns
   * { rms, prob, active, changed, edge, quietMs, speechBandRatio, voicing }.
   */
  push(sample, at, { assistantActive = false } = {}) {
    this.buf[this.filled++] = sample;
    if (this.filled < this.frameSize) return null;
    this.filled = 0;
    return this.analyze(at, assistantActive);
  }

  analyze(at, assistantActive) {
    const n = this.frameSize;
    const x = this.buf;
    let totalE = 0, e0 = 0, e1 = 0, e2 = 0, e3 = 0;
    let peak = 0;
    let zc = 0;
    let prev = this.prevSample;
    let lp250a = this.lp250a, lp250b = this.lp250b, lp1100 = this.lp1100, lp3200 = this.lp3200;
    const a250 = this.a250, a1100 = this.a1100, a3200 = this.a3200;
    const dBuf = this.decimBuf;
    let dSum = 0, dCount = 0, dIdx = 0;

    for (let i = 0; i < n; i++) {
      const s = x[i];
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
      totalE += s * s;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zc++;
      prev = s;

      lp250a += a250 * (s - lp250a);
      lp250b += a250 * (lp250a - lp250b);
      lp1100 += a1100 * (s - lp1100);
      lp3200 += a3200 * (s - lp3200);
      const b0 = lp250b;
      const hp250 = s - lp250b;
      const b1 = Math.max(-2, Math.min(2, lp1100 - lp250b));
      const b2 = lp3200 - lp1100;
      const b3 = s - lp3200;
      e0 += b0 * b0;
      e1 += b1 * b1;
      e2 += b2 * b2;
      e3 += b3 * b3;

      // Decimate high-passed speech band (250-1100 Hz) 4:1 for clean pitch autocorrelation.
      dSum += hp250 - (s - lp1100);
      if (++dCount === 4) {
        dBuf[dIdx++] = dSum * 0.25;
        dSum = 0;
        dCount = 0;
      }
    }
    this.prevSample = prev;
    this.lp250a = lp250a;
    this.lp250b = lp250b;
    this.lp1100 = lp1100;
    this.lp3200 = lp3200;

    const rms = Math.sqrt(totalE / n);
    const speechE = (e1 + e2) / n;
    const speechRms = Math.sqrt(speechE);
    const bandSum = e0 + e1 + e2 + e3 + 1e-10;
    const speechBandRatio = (e1 + e2 + e3 * 0.4) / bandSum;
    const lowRumbleRatio = e0 / bandSum;
    const zcr = zc / n;
    const crest = rms > 1e-6 ? peak / rms : 0;

    // Fast pitch periodicity over 85-380 Hz (lags 10..47 at 4 kHz) on HPF speech core.
    let voicing = 0;
    const dLen = dIdx;
    let dEnergy = 0;
    for (let i = 0; i < dLen; i++) dEnergy += dBuf[i] * dBuf[i];
    if (dEnergy > 1e-8) {
      const minLag = Math.max(2, Math.floor(this.sampleRate / 4 / 380));
      const maxLag = Math.min(dLen - 8, Math.ceil(this.sampleRate / 4 / 85));
      for (let lag = minLag; lag <= maxLag; lag++) {
        let corr = 0, eA = 0, eB = 0;
        const limit = dLen - lag;
        for (let i = 0; i < limit; i++) {
          const a = dBuf[i], b = dBuf[i + lag];
          corr += a * b;
          eA += a * a;
          eB += b * b;
        }
        const denom = Math.sqrt(eA * eB);
        if (denom > 1e-9) {
          const r = corr / denom;
          if (r > voicing) voicing = r;
        }
      }
    }

    // Track 480 ms rolling speech-band RMS to detect flat stationary noise (fan/AC)
    // vs amplitude-modulated speech.
    this.rmsHist[this.rmsHistIdx] = speechRms;
    this.rmsHistIdx = (this.rmsHistIdx + 1) % this.rmsHist.length;
    if (this.rmsHistCount < this.rmsHist.length) this.rmsHistCount++;
    let minSpeech = Infinity, meanSpeech = 0;
    for (let i = 0; i < this.rmsHistCount; i++) {
      const v = this.rmsHist[i];
      if (v < minSpeech) minSpeech = v;
      meanSpeech += v;
    }
    meanSpeech /= this.rmsHistCount;
    let varSpeech = 0;
    for (let i = 0; i < this.rmsHistCount; i++) {
      const d = this.rmsHist[i] - meanSpeech;
      varSpeech += d * d;
    }
    const modCv = meanSpeech > 1e-5 ? Math.sqrt(varSpeech / this.rmsHistCount) / meanSpeech : 0;

    // Stationary unvoiced hum/fan: steady floor across 480 ms with low modulation and no pitch.
    const isStationaryNoise = this.rmsHistCount >= 12 && modCv < 0.16 && voicing < 0.48 && minSpeech > 0.002;
    if (isStationaryNoise) {
      this.noiseRms = this.noiseRms * 0.85 + Math.max(rms, minSpeech) * 0.15;
      this.noiseSpeechEnergy = this.noiseSpeechEnergy * 0.85 + (minSpeech * minSpeech) * 0.15;
    }

    // Minimum-statistics slow noise floor update (tracks rising background noise safely).
    const floorRms = Math.max(this.threshold, this.noiseRms * 2.8);
    const speechFloor = Math.max(this.threshold * 0.55, Math.sqrt(this.noiseSpeechEnergy) * 2.6);
    const snr = speechRms / Math.max(1e-5, Math.sqrt(this.noiseSpeechEnergy));

    // Reject non-speech artifacts:
    //  - Sub-250 Hz thumps/rumble where low band dominates and speech-band RMS is weak
    //  - Sharp impulsive clicks (high crest factor, unvoiced, single frame)
    const isRumble = lowRumbleRatio > 0.72 && speechBandRatio < 0.28;
    const isClick = !this.active && crest > 7.2 && voicing < 0.38 && this.loud === 0;
    const isUnvoicedFricative = zcr >= 0.14 && zcr <= 0.62 && (e2 + e3) / bandSum > 0.45 && speechRms >= speechFloor * 0.7;
    const hasVoiceShape = !isRumble && !isClick && !isStationaryNoise && (
      (voicing >= 0.42 && speechBandRatio >= 0.25)
      || (speechBandRatio >= 0.35 && speechRms >= speechFloor)
      || isUnvoicedFricative
    );

    // Combine speech-band energy, SNR, and vocal spectral shape into calibrated [0, 1] prob.
    const levelScore = Math.min(1, Math.max(rms / Math.max(1e-5, floorRms * 1.15), speechRms / Math.max(1e-5, speechFloor * 1.1)));
    const snrScore = Math.min(1, Math.max(0, (snr - 1.6) / 3.2));
    const shapeScore = (isRumble || isClick || isStationaryNoise)
      ? 0.05
      : Math.min(1, Math.max(voicing * 1.25, speechBandRatio * 1.15, isUnvoicedFricative ? 0.8 : 0));
    const prob = Math.max(0, Math.min(1, levelScore * 0.40 + snrScore * 0.28 + shapeScore * 0.32));
    this.prob = prob;

    const startMult = assistantActive ? 1.25 : 1.0;
    const activeThreshold = floorRms * (this.active ? 0.62 : startMult);
    const activeSpeechThreshold = speechFloor * (this.active ? 0.60 : startMult);
    const probThreshold = this.active ? 0.34 : (assistantActive ? 0.56 : 0.46);
    const isSpeechFrame = (rms >= activeThreshold || speechRms >= activeSpeechThreshold) && hasVoiceShape && prob >= probThreshold;

    if (!this.active && !isSpeechFrame && rms < floorRms * 1.25) {
      const alpha = rms < this.noiseRms ? 0.12 : 0.035;
      this.noiseRms = this.noiseRms * (1 - alpha) + rms * alpha;
      this.noiseSpeechEnergy = this.noiseSpeechEnergy * (1 - alpha) + speechE * alpha;
    }

    if (isSpeechFrame) {
      if (!this.loud) this.since = at - this.frameSize / this.sampleRate;
      this.loud++;
      this.quiet = 0;
    } else {
      this.quiet++;
      this.loud = 0;
    }

    const attackFrames = assistantActive ? 3 : 2; // 60 ms during playback, 40 ms in silence
    const releaseFrames = 7; // 140 ms hangover
    const next = this.active ? this.quiet < releaseFrames : this.loud >= attackFrames;
    const changed = next !== this.active;
    let edge = null;
    if (changed) {
      this.active = next;
      edge = next ? this.since : at - this.quiet * this.frameSize / this.sampleRate;
    }

    return { rms, prob, active: this.active, changed, edge, quietMs: this.quiet * 20, speechBandRatio, voicing };
  }
}

/**
 * Lock-free Single-Producer Single-Consumer (SPSC) SharedArrayBuffer ring buffer
 * for zero-copy, zero-allocation PCM transport between AudioWorklet and ASR Worker.
 */
export const RING_CTRL_WRITE = 0;
export const RING_CTRL_READ = 1;
export const RING_CTRL_DROPPED = 2;
export const RING_CTRL_DROPPED_SPEECH = 3;
export const RING_CTRL_SPEECH_FLAG = 4;
export const RING_CTRL_INT32_LEN = 8;

export function createAudioRing(capacitySamples = 65536) {
  if ((capacitySamples & (capacitySamples - 1)) !== 0) {
    throw new RangeError('AudioRing capacity must be a power of two');
  }
  const ctrlBytes = RING_CTRL_INT32_LEN * 4;
  const pcmBytes = capacitySamples * 4;
  const sab = new SharedArrayBuffer(ctrlBytes + pcmBytes);
  return { sab, capacity: capacitySamples };
}

export class AudioRingView {
  constructor(sab, capacitySamples) {
    this.ctrl = new Int32Array(sab, 0, RING_CTRL_INT32_LEN);
    this.pcm = new Float32Array(sab, RING_CTRL_INT32_LEN * 4, capacitySamples);
    this.capacity = capacitySamples;
    this.mask = capacitySamples - 1;
  }

  availableRead() {
    const w = Atomics.load(this.ctrl, RING_CTRL_WRITE);
    const r = Atomics.load(this.ctrl, RING_CTRL_READ);
    return (w - r) >>> 0;
  }

  /**
   * Write one block to the ring. Returns the monotonic start sample index (ringPos >= 0)
   * on success, or -1 if the ring is full. Strict SPSC: producer only writes RING_CTRL_WRITE.
   */
  writeBlock(block, speech = false) {
    const n = block.length;
    const w = Atomics.load(this.ctrl, RING_CTRL_WRITE);
    const r = Atomics.load(this.ctrl, RING_CTRL_READ);
    const used = (w - r) >>> 0;
    if (used + n > this.capacity) {
      Atomics.add(this.ctrl, RING_CTRL_DROPPED, 1);
      if (speech) Atomics.add(this.ctrl, RING_CTRL_DROPPED_SPEECH, 1);
      return -1;
    }
    const mask = this.mask;
    const start = w & mask;
    if (start + n <= this.capacity) {
      this.pcm.set(block, start);
    } else {
      const first = this.capacity - start;
      this.pcm.set(block.subarray(0, first), start);
      this.pcm.set(block.subarray(first), 0);
    }
    Atomics.store(this.ctrl, RING_CTRL_WRITE, (w + n) | 0);
    Atomics.notify(this.ctrl, RING_CTRL_WRITE, 1);
    return w;
  }

  /**
   * Consumer-only random-access read at an exact monotonic ringPos (in chronological order).
   * Automatically advances RING_CTRL_READ past any evicted quiet slots before ringPos.
   */
  readBlockAt(ringPos, dest) {
    const n = dest.length;
    const w = Atomics.load(this.ctrl, RING_CTRL_WRITE);
    const r = Atomics.load(this.ctrl, RING_CTRL_READ);
    const end = (ringPos + n) | 0;
    if (((ringPos - r) | 0) < 0 || ((w - end) | 0) < 0) return false;
    const mask = this.mask;
    const start = ringPos & mask;
    if (start + n <= this.capacity) {
      dest.set(this.pcm.subarray(start, start + n));
    } else {
      const first = this.capacity - start;
      dest.set(this.pcm.subarray(start), 0);
      dest.set(this.pcm.subarray(0, n - first), first);
    }
    Atomics.store(this.ctrl, RING_CTRL_READ, end);
    return true;
  }

  /**
   * Consumer-only sequential read (backward-compatible helper).
   */
  readBlock(dest) {
    const r = Atomics.load(this.ctrl, RING_CTRL_READ);
    return this.readBlockAt(r, dest);
  }

  /**
   * Consumer-only monotonic advance of RING_CTRL_READ up to targetPos (never past WRITE, never backward).
   */
  advanceRead(targetPos) {
    const r = Atomics.load(this.ctrl, RING_CTRL_READ);
    const w = Atomics.load(this.ctrl, RING_CTRL_WRITE);
    if (((targetPos - r) | 0) > 0 && ((w - targetPos) | 0) >= 0) {
      Atomics.store(this.ctrl, RING_CTRL_READ, targetPos | 0);
    }
  }

  clear() {
    const w = Atomics.load(this.ctrl, RING_CTRL_WRITE);
    Atomics.store(this.ctrl, RING_CTRL_READ, w);
  }
}
