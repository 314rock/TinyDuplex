// Compare a short microphone window against aligned, recent output. This is
// evidence for the controller, never a filter on microphone samples.
export class EchoGuard {
  constructor(sampleRate) {
    this.stride = Math.max(1, Math.round(sampleRate / 2000));
    const rate = sampleRate / this.stride;
    this.window = Math.round(rate * 0.04);
    this.maxDelay = Math.round(rate * 0.25);
    this.history = new Float32Array(this.window + this.maxDelay + 1);
    this.microphone = new Float32Array(this.window);
    this.cursor = this.used = this.phase = this.micSum = this.outputSum = 0;
    this.lastOutput = -Infinity;
  }

  push(mic, output) {
    this.micSum += mic;
    this.outputSum += output;
    if (++this.phase < this.stride) return null;
    mic = this.micSum / this.stride;
    output = this.outputSum / this.stride;
    this.micSum = this.outputSum = 0;
    this.phase = 0;
    this.history[this.cursor % this.history.length] = output;
    if (Math.abs(output) > .008) this.lastOutput = this.cursor;
    this.microphone[this.used++] = mic;
    this.cursor++;
    if (this.used < this.window) return null;
    this.used = 0;
    if (this.cursor - this.lastOutput > this.history.length) return { score: 0, residual: 1 };
    let micEnergy = 0;
    for (const value of this.microphone) micEnergy += value * value;
    if (micEnergy < this.window * 0.000025) return { score: 0, residual: 1 };
    let score = 0;
    const start = this.cursor - this.window;
    const length = this.history.length;
    for (let lag = 0; lag <= Math.min(start, this.maxDelay); lag++) {
      let cross = 0, energy = 0;
      for (let i = 0; i < this.window; i++) {
        const ref = this.history[(start - lag + i) % length];
        cross += this.microphone[i] * ref;
        energy += ref * ref;
      }
      if (energy > this.window * 0.000025) score = Math.max(score, Math.abs(cross) / Math.sqrt(micEnergy * energy));
    }
    return { score, residual: Math.max(0, 1 - score * score) };
  }
}
