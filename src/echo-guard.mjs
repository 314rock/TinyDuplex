// Dual-path Delay-Tracked Double-Talk & Echo Detector.
// Evidence for the duplex controller — never mutates microphone samples.
//
// Path A (Real-room / speaker HPF / phase-shifted / reverb / post-AEC3 residual echo):
//   120 ms sliding Pearson-centered 4-band speech modulation envelope correlation
//   @ 250 Hz (4 ms hop) up to 450 ms acoustic lag, paired with per-band excess-energy
//   residual to catch simultaneous double-talk.
// Path B (Linear / direct loopback echo):
//   Anti-aliased 2 kHz fine waveform correlation focused around the delay tracker's
//   candidate lags (~10-20x fewer MACs than brute-force full-lag search).

const TWO_PI = Math.PI * 2;
const BANDS = 4;

export class EchoGuard {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.multiBand = sampleRate >= 4000;

    // Fine linear path @ ~2000 Hz with 1-pole anti-aliasing prefilter.
    this.stride = Math.max(1, Math.round(sampleRate / 2000));
    this.fineRate = sampleRate / this.stride;
    this.window = Math.round(this.fineRate * 0.04); // 40 ms analysis stride
    this.maxDelay = Math.round(this.fineRate * 0.45); // 450 ms max delay (covers BT/WASAPI)
    this.history = new Float32Array(this.window + this.maxDelay + 1);
    this.microphone = new Float32Array(this.window);
    this.cursor = 0;
    this.used = 0;
    this.phase = 0;
    this.micLp = 0;
    this.outLp = 0;
    this.lpAlpha = this.stride > 1 ? 1 - Math.exp(-TWO_PI * 850 / sampleRate) : 1;
    this.lastOutput = -Infinity;

    // Coarse multi-band envelope path @ 250 Hz (4 ms hop), 120 ms sliding correlation window (30 frames).
    this.envHop = Math.max(1, Math.round(sampleRate * 0.004));
    this.envWin = 30; // 30 * 4 ms = 120 ms modulation window (evaluated every 40 ms)
    this.envMaxDelay = 113; // 113 * 4 ms = 452 ms
    this.envHistLen = this.envWin + this.envMaxDelay + 1;
    this.envRef = new Float32Array(this.envHistLen * BANDS);
    this.envMic = new Float32Array(this.envHistLen * BANDS);
    this.envCursor = 0;
    this.envCount = 0;

    // 4-band splitters for mic and reference (350 Hz, 1000 Hz, 2400 Hz).
    this.a0 = 1 - Math.exp(-TWO_PI * Math.min(350, sampleRate * 0.2) / sampleRate);
    this.a1 = 1 - Math.exp(-TWO_PI * Math.min(1000, sampleRate * 0.35) / sampleRate);
    this.a2 = 1 - Math.exp(-TWO_PI * Math.min(2400, sampleRate * 0.45) / sampleRate);
    this.mLp0 = this.mLp1 = this.mLp2 = 0;
    this.rLp0 = this.rLp1 = this.rLp2 = 0;
    this.mAcc = new Float32Array(BANDS);
    this.rAcc = new Float32Array(BANDS);

    // Scratch arrays (zero heap allocations in push()).
    this.mMean = new Float32Array(BANDS);
    this.mVar = new Float32Array(BANDS);
    this.mEnergy = new Float32Array(BANDS);

    // Delay lock state & adaptive echo path transfer gain per band.
    this.lockedEnvLag = -1;
    this.lockConfidence = 0;
    this.windowsSinceFullScan = 0;
    this.bandGain = new Float32Array(BANDS).fill(0.5);
    this.gainInitialized = false;
  }

  push(mic, output) {
    // 1. Update 4-band RMS envelopes every 4 ms when sampleRate >= 4 kHz.
    if (this.multiBand) {
      this.mLp0 += this.a0 * (mic - this.mLp0);
      this.mLp1 += this.a1 * (mic - this.mLp1);
      this.mLp2 += this.a2 * (mic - this.mLp2);
      const mb0 = this.mLp0;
      const mb1 = this.mLp1 - this.mLp0;
      const mb2 = this.mLp2 - this.mLp1;
      const mb3 = mic - this.mLp2;
      this.mAcc[0] += mb0 * mb0;
      this.mAcc[1] += mb1 * mb1;
      this.mAcc[2] += mb2 * mb2;
      this.mAcc[3] += mb3 * mb3;

      this.rLp0 += this.a0 * (output - this.rLp0);
      this.rLp1 += this.a1 * (output - this.rLp1);
      this.rLp2 += this.a2 * (output - this.rLp2);
      const rb0 = this.rLp0;
      const rb1 = this.rLp1 - this.rLp0;
      const rb2 = this.rLp2 - this.rLp1;
      const rb3 = output - this.rLp2;
      this.rAcc[0] += rb0 * rb0;
      this.rAcc[1] += rb1 * rb1;
      this.rAcc[2] += rb2 * rb2;
      this.rAcc[3] += rb3 * rb3;

      if (++this.envCount >= this.envHop) {
        const inv = 1 / this.envCount;
        const slot = (this.envCursor % this.envHistLen) * BANDS;
        for (let b = 0; b < BANDS; b++) {
          this.envRef[slot + b] = Math.sqrt(this.rAcc[b] * inv);
          this.envMic[slot + b] = Math.sqrt(this.mAcc[b] * inv);
          this.rAcc[b] = this.mAcc[b] = 0;
        }
        this.envCursor++;
        this.envCount = 0;
      }
    }

    // 2. Anti-aliased decimation to ~2 kHz for fine linear path.
    if (this.stride > 1) {
      this.micLp += this.lpAlpha * (mic - this.micLp);
      this.outLp += this.lpAlpha * (output - this.outLp);
      if (++this.phase < this.stride) return null;
      mic = this.micLp;
      output = this.outLp;
      this.phase = 0;
    }

    this.history[this.cursor % this.history.length] = output;
    if (Math.abs(output) > 0.008) this.lastOutput = this.cursor;
    this.microphone[this.used++] = mic;
    this.cursor++;

    if (this.used < this.window) return null;
    this.used = 0;

    // No recent playback output -> guaranteed not echo.
    if (this.cursor - this.lastOutput > this.history.length) {
      this.lockConfidence = Math.max(0, this.lockConfidence - 1);
      return { score: 0, residual: 1, linearScore: 0, envelopeScore: 0, delayMs: 0, doubleTalk: false };
    }

    let micEnergy = 0;
    for (let i = 0; i < this.window; i++) micEnergy += this.microphone[i] * this.microphone[i];
    const quietFloor = this.window * 0.000025;
    if (micEnergy < quietFloor) {
      return { score: 0, residual: 1, linearScore: 0, envelopeScore: 0, delayMs: 0, doubleTalk: false };
    }

    // 3. Multi-band Pearson modulation envelope search (phase- & reverb-invariant).
    let envelopeScore = 0;
    let bestEnvLag = -1;
    let excessResidual = 1;
    if (this.multiBand && this.envCursor >= this.envWin) {
      const envResult = this.evaluateEnvelope();
      envelopeScore = envResult.score;
      bestEnvLag = envResult.lag;
      excessResidual = envResult.excessResidual;
    }

    // 4. Fine linear waveform correlation around top candidate delay(s).
    const start = this.cursor - this.window;
    const maxSearchLag = Math.min(start, this.maxDelay);
    let linearScore = 0;
    let bestFineLag = 0;

    if (!this.multiBand || bestEnvLag < 0) {
      const fineMax = this.multiBand ? Math.min(maxSearchLag, Math.round(this.fineRate * 0.25)) : maxSearchLag;
      ({ score: linearScore, lag: bestFineLag } = this.scanLinear(start, 0, fineMax, micEnergy, quietFloor));
    } else {
      const finePerEnv = this.fineRate * 0.004;
      const center = Math.round(bestEnvLag * finePerEnv);
      const radius = Math.max(10, Math.round(this.fineRate * 0.024));
      const lo = Math.max(0, center - radius);
      const hi = Math.min(maxSearchLag, center + radius);
      ({ score: linearScore, lag: bestFineLag } = this.scanLinear(start, lo, hi, micEnergy, quietFloor));
      if (this.lockedEnvLag >= 0 && Math.abs(this.lockedEnvLag - bestEnvLag) > 4) {
        const lCenter = Math.round(this.lockedEnvLag * finePerEnv);
        const lLo = Math.max(0, lCenter - 10);
        const lHi = Math.min(maxSearchLag, lCenter + 10);
        const alt = this.scanLinear(start, lLo, lHi, micEnergy, quietFloor);
        if (alt.score > linearScore) {
          linearScore = alt.score;
          bestFineLag = alt.lag;
        }
      }
    }

    // 5. Fuse linear + Pearson spectral-envelope evidence.
    // Envelope path requires strong positive modulation match AND low excess speech energy.
    const adjustedEnv = this.multiBand ? Math.max(0, envelopeScore) * (1 - excessResidual * 0.75) : 0;
    const score = Math.max(linearScore, adjustedEnv);
    const linearResidual = Math.max(0, 1 - linearScore * linearScore);
    const envResidual = this.multiBand ? Math.max(0, 1 - adjustedEnv * adjustedEnv) : 1;
    const residual = Math.min(linearResidual, envResidual);
    const delayMs = linearScore >= adjustedEnv
      ? (bestFineLag * 1000) / this.fineRate
      : Math.max(0, bestEnvLag * 4);
    const doubleTalk = residual >= 0.42 && score < 0.85;

    return { score, residual, linearScore, envelopeScore, delayMs, doubleTalk };
  }

  scanLinear(start, lo, hi, micEnergy, quietFloor) {
    const length = this.history.length;
    const win = this.window;
    const mic = this.microphone;
    const hist = this.history;
    let bestScore = 0;
    let bestLag = lo;
    for (let lag = lo; lag <= hi; lag++) {
      let cross = 0, energy = 0;
      let idx = (start - lag) % length;
      if (idx < 0) idx += length;
      for (let i = 0; i < win; i++) {
        const ref = hist[idx];
        cross += mic[i] * ref;
        energy += ref * ref;
        if (++idx === length) idx = 0;
      }
      if (energy > quietFloor) {
        const c = Math.abs(cross) / Math.sqrt(micEnergy * energy);
        if (c > bestScore) {
          bestScore = c;
          bestLag = lag;
        }
      }
    }
    return { score: bestScore, lag: bestLag };
  }

  evaluateEnvelope() {
    const win = this.envWin;
    const histLen = this.envHistLen;
    const maxLag = Math.min(this.envCursor - win, this.envMaxDelay);
    const start = this.envCursor - win;
    const mic = this.envMic;
    const ref = this.envRef;
    const mMean = this.mMean;
    const mVar = this.mVar;
    const mEnergy = this.mEnergy;

    // Precompute per-band mean, centered variance, and total energy of the 120 ms mic envelope.
    mMean.fill(0);
    mVar.fill(0);
    mEnergy.fill(0);
    for (let t = 0; t < win; t++) {
      const slot = ((start + t) % histLen) * BANDS;
      for (let b = 0; b < BANDS; b++) {
        const v = mic[slot + b];
        mMean[b] += v;
        mEnergy[b] += v * v;
      }
    }
    const invWin = 1 / win;
    for (let b = 0; b < BANDS; b++) mMean[b] *= invWin;
    for (let t = 0; t < win; t++) {
      const slot = ((start + t) % histLen) * BANDS;
      for (let b = 0; b < BANDS; b++) {
        const dm = mic[slot + b] - mMean[b];
        mVar[b] += dm * dm;
      }
    }
    const totalMicE = mEnergy[0] + mEnergy[1] + mEnergy[2] + mEnergy[3];
    if (totalMicE < 1e-6) return { score: 0, lag: -1, excessResidual: 1 };

    // Narrow search around locked acoustic delay most windows; full 0..452 ms refresh periodically.
    const fullScan = this.lockedEnvLag < 0 || this.lockConfidence < 3 || ++this.windowsSinceFullScan >= 8;
    let lo = 0;
    let hi = maxLag;
    if (!fullScan) {
      lo = Math.max(0, this.lockedEnvLag - 6);
      hi = Math.min(maxLag, this.lockedEnvLag + 6);
    } else {
      this.windowsSinceFullScan = 0;
    }

    let bestScore = 0;
    let bestLag = -1;
    let bestExcess = 1;

    for (let lag = lo; lag <= hi; lag++) {
      let weightedCorr = 0;
      let weightSum = 0;
      let excessEnergy = 0;

      for (let b = 0; b < BANDS; b++) {
        const mE = mEnergy[b];
        if (mE < 1e-7) continue;

        let rSum = 0;
        let rE = 0;
        for (let t = 0; t < win; t++) {
          let rSlot = (start - lag + t) % histLen;
          if (rSlot < 0) rSlot += histLen;
          const rv = ref[rSlot * BANDS + b];
          rSum += rv;
          rE += rv * rv;
        }
        const rMean = rSum * invWin;

        let cov = 0;
        let rVar = 0;
        for (let t = 0; t < win; t++) {
          const mSlot = ((start + t) % histLen) * BANDS + b;
          let rSlot = (start - lag + t) % histLen;
          if (rSlot < 0) rSlot += histLen;
          const dm = mic[mSlot] - mMean[b];
          const dr = ref[rSlot * BANDS + b] - rMean;
          cov += dm * dr;
          rVar += dr * dr;
        }

        // Prioritize speech formant bands (350-2400 Hz).
        const bandWeight = (b === 1 || b === 2) ? 1.6 : 0.6;
        const w = bandWeight * mE;
        weightSum += w;

        const denom = Math.sqrt(mVar[b] * rVar);
        if (denom > 1e-8 && rE > 1e-7) {
          // Only positive Pearson modulation correlation counts as echo.
          const pearson = Math.max(0, cov / denom);
          weightedCorr += w * pearson;
          if (this.gainInitialized) {
            const predictedE = rE * this.bandGain[b] * this.bandGain[b];
            const excess = mE - predictedE * 1.5;
            if (excess > 0) excessEnergy += excess;
          }
        } else {
          excessEnergy += mE;
        }
      }

      if (weightSum > 0) {
        const s = weightedCorr / weightSum;
        if (s > bestScore) {
          bestScore = s;
          bestLag = lag;
          bestExcess = Math.min(1, excessEnergy / totalMicE);
        }
      }
    }

    // Lock delay and adapt echo path gain only on clean single-talk echo windows.
    if (bestLag >= 0 && bestScore >= 0.80) {
      if (this.lockedEnvLag < 0 || Math.abs(bestLag - this.lockedEnvLag) <= 4) {
        this.lockedEnvLag = bestLag;
        this.lockConfidence = Math.min(12, this.lockConfidence + 1);
      } else if (bestScore >= 0.88) {
        this.lockedEnvLag = bestLag;
        this.lockConfidence = 2;
      }
      for (let b = 0; b < BANDS; b++) {
        const mE = mEnergy[b];
        if (mE < 1e-7) continue;
        let rE = 0;
        for (let t = 0; t < win; t++) {
          let rSlot = (start - bestLag + t) % histLen;
          if (rSlot < 0) rSlot += histLen;
          const rv = ref[rSlot * BANDS + b];
          rE += rv * rv;
        }
        if (rE > 1e-7) {
          const g = Math.min(1.5, Math.sqrt(mE / rE));
          this.bandGain[b] = this.gainInitialized ? (this.bandGain[b] * 0.85 + g * 0.15) : g;
        }
      }
      this.gainInitialized = true;
    } else {
      this.lockConfidence = Math.max(0, this.lockConfidence - 1);
    }

    return { score: bestScore, lag: bestLag, excessResidual: bestExcess };
  }
}
