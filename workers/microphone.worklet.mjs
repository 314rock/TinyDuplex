import { EchoGuard } from '../src/echo-guard.mjs';

class DuplexMicrophone extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.threshold = processorOptions.threshold;
    this.frames = 0;
    this.energy = 0;
    this.noise = 0.002;
    this.active = false;
    this.loud = 0;
    this.quiet = 0;
    this.since = 0;
    this.enabled = true;
    this.credit = 8;
    this.dropped = 0;
    this.droppedSpeech = 0;
    this.blockSpeech = false;
    this.sequence = 0;
    if (processorOptions.echoGuard) this.echo = new EchoGuard(sampleRate);
    this.phase = 0;
    this.sum = 0;
    this.block = new Float32Array(640);
    this.offset = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'credit') this.credit++;
      if (typeof data === 'boolean') {
        this.enabled = data;
        this.offset = this.frames = this.phase = this.sum = this.energy = this.loud = this.quiet = 0;
        this.active = false;
        this.blockSpeech = false;
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const reference = inputs[1]?.[0];
    if (!input || !this.enabled) return true;
    for (let i = 0; i < input.length; i++) {
      const value = input[i];
      const at = (currentFrame + i + 1) / sampleRate;
      const evidence = this.echo?.push(value, reference?.[i] ?? 0);
      if (evidence) {
        this.echoAtGate = evidence.score >= .88;
        this.port.postMessage({ type: 'echo', at, ...evidence });
      }
      this.energy += value * value;
      if (++this.frames >= Math.round(sampleRate * 0.02)) this.measure(at);
      this.blockSpeech ||= this.active || this.loud > 0;

      // Integrate fractional input samples across 16 kHz output boundaries.
      const step = 16000 / sampleRate;
      let remaining = step;
      while (this.phase + remaining >= 1) {
        const weight = 1 - this.phase;
        this.block[this.offset++] = this.sum + value * weight;
        remaining -= weight;
        this.phase = this.sum = 0;
        if (this.offset === this.block.length) {
          this.sequence++;
          if (this.credit > 0) {
            this.credit--;
            this.port.postMessage({ type: 'pcm', pcm: this.block, at, sequence: this.sequence, speech: this.blockSpeech,
              dropped: this.dropped, droppedSpeech: this.droppedSpeech }, [this.block.buffer]);
            this.dropped = this.droppedSpeech = 0;
            this.block = new Float32Array(640);
          } else {
            this.dropped++;
            if (this.blockSpeech) this.droppedSpeech++;
          }
          this.offset = 0;
          this.blockSpeech = false;
        }
      }
      this.phase += remaining;
      this.sum += value * remaining;
    }
    // Only the VAD gate reaches this output. The microphone never reaches the destination.
    outputs[0][0]?.fill(this.active && !this.echoAtGate ? 1 : 0);
    return true;
  }

  measure(at) {
    const rms = Math.sqrt(this.energy / this.frames);
    const startThreshold = Math.max(this.threshold, this.noise * 3.3);
    const threshold = startThreshold * (this.active ? 0.65 : 1);
    if (!this.active && rms < startThreshold) this.noise = this.noise * 0.97 + rms * 0.03;
    if (rms >= threshold) {
      if (!this.loud) this.since = at - this.frames / sampleRate;
      this.loud++;
      this.quiet = 0;
    } else {
      this.quiet++;
      this.loud = 0;
    }
    const next = this.active ? this.quiet < 7 : this.loud >= 2;
    if (next !== this.active) {
      this.active = next;
      this.port.postMessage({ type: 'vad', active: next, at,
        edge: next ? this.since : at - this.quiet * this.frames / sampleRate });
    }
    this.port.postMessage({ type: 'level', rms, quiet_ms: this.quiet * 20 });
    this.frames = this.energy = 0;
  }
}

class DuplexOutput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gain = 1;
    this.enabled = true;
    this.port.onmessage = ({ data }) => {
      if (typeof data === 'boolean') this.enabled = data;
      else this.cueOverlap = data.cueOverlap;
    };
  }

  process(inputs, outputs) {
    const signal = inputs[0][0], gate = inputs[1][0], cue = inputs[2]?.[0], out = outputs[0][0];
    if (!out) return true;
    for (let i = 0; i < out.length; i++) {
      const target = this.enabled && gate?.[i] > 0 ? 0.07 : 1;
      this.gain += (target - this.gain) / (sampleRate * 0.003);
      out[i] = (signal?.[i] ?? 0) * this.gain + (cue?.[i] ?? 0) * (this.cueOverlap ? 0.65 : this.gain);
    }
    return true;
  }
}

registerProcessor('duplex-microphone', DuplexMicrophone);
registerProcessor('duplex-output', DuplexOutput);
