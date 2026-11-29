import { AudioRingView, Resampler16k, SpeechVad } from '../src/dsp.mjs';
import { EchoGuard } from '../src/echo-guard.mjs';

const BLOCK_SAMPLES = 640; // 40 ms @ 16 kHz

class DuplexMicrophone extends AudioWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super();
    this.resampler = new Resampler16k(sampleRate, 16000);
    this.vad = new SpeechVad({ sampleRate: 16000, threshold: processorOptions.threshold ?? 0.012 });
    this.echo = processorOptions.echoGuard ? new EchoGuard(sampleRate) : null;
    this.echoAtGate = false;
    this.assistantActive = false;
    this.enabled = true;
    this.credit = 12;
    this.dropped = 0;
    this.droppedSpeech = 0;
    this.blockSpeech = false;
    this.sequence = 0;
    this.sampleClock16k = 0;

    // Optional lock-free SharedArrayBuffer ring (zero-copy direct to ASR worker).
    this.ring = processorOptions.ringSab
      ? new AudioRingView(processorOptions.ringSab, processorOptions.ringCapacity)
      : null;

    // Zero-allocation recycled Float32Array(640) pool for MessagePort fallback & staging.
    this.pool = [];
    for (let i = 0; i < 8; i++) this.pool.push(new Float32Array(BLOCK_SAMPLES));
    this.block = this.pool.pop();
    this.offset = 0;
    // Small staging buffer for resampler output (at most 2 samples per input sample).
    this.scratch = new Float32Array(8);

    this.port.onmessage = ({ data }) => {
      if (data === 'credit') {
        this.credit++;
      } else if (typeof data === 'boolean') {
        this.enabled = data;
        this.offset = 0;
        this.blockSpeech = false;
        this.echoAtGate = false;
        this.resampler.reset();
        this.vad.reset();
        // Strict SPSC: producer never mutates RING_CTRL_READ; consumer advances via ringPos.
      } else if (data && typeof data === 'object') {
        if (data.type === 'recycle' && data.buffer instanceof ArrayBuffer && data.buffer.byteLength === BLOCK_SAMPLES * 4) {
          if (this.pool.length < 16) this.pool.push(new Float32Array(data.buffer));
        } else if (data.type === 'assistant') {
          this.assistantActive = !!data.active;
        }
      }
    };
  }

  acquireBlock() {
    return this.pool.length ? this.pool.pop() : new Float32Array(BLOCK_SAMPLES);
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const reference = inputs[1]?.[0];
    if (!input || !this.enabled) return true;

    const scratch = this.scratch;
    for (let i = 0; i < input.length; i++) {
      const value = input[i];
      const at = (currentFrame + i + 1) / sampleRate;

      // 1. Dual-path acoustic echo & double-talk detection (450 ms lag, phase/reverb invariant).
      const evidence = this.echo?.push(value, reference?.[i] ?? 0);
      if (evidence) {
        this.echoAtGate = evidence.score >= 0.85 && !evidence.doubleTalk;
        this.port.postMessage({ type: 'echo', at, ...evidence });
      }

      // 2. Anti-aliased Kaiser-sinc decimation to 16 kHz.
      const emitted = this.resampler.pushSample(value, scratch, 0);
      for (let k = 0; k < emitted; k++) {
        const s16 = scratch[k];
        this.sampleClock16k++;

        // 3. Multi-feature acoustic speech VAD @ 16 kHz (20 ms frame, zero allocs).
        const vadResult = this.vad.push(s16, at, { assistantActive: this.assistantActive });
        if (vadResult) {
          if (vadResult.changed) {
            this.port.postMessage({
              type: 'vad', active: vadResult.active, at, edge: vadResult.edge,
              prob: vadResult.prob, echoAtGate: this.echoAtGate,
            });
          }
          this.port.postMessage({
            type: 'level', rms: vadResult.rms, quiet_ms: vadResult.quietMs, prob: vadResult.prob,
          });
        }

        this.blockSpeech ||= this.vad.active || this.vad.loud > 0;
        this.block[this.offset++] = s16;

        if (this.offset === BLOCK_SAMPLES) {
          this.sequence++;
          if (this.ring) {
            // Zero-copy lock-free SAB write directly for ASR Worker; main thread gets tiny metadata + exact ringPos.
            const ringPos = this.ring.writeBlock(this.block, this.blockSpeech);
            if (ringPos !== -1) {
              this.port.postMessage({
                type: 'pcm-ring', ringPos, at, sequence: this.sequence, speech: this.blockSpeech,
                sampleClock: this.sampleClock16k, dropped: this.dropped, droppedSpeech: this.droppedSpeech,
              });
              this.dropped = this.droppedSpeech = 0;
            } else {
              this.dropped++;
              if (this.blockSpeech) this.droppedSpeech++;
            }
          } else if (this.credit > 0) {
            this.credit--;
            const ready = this.block;
            this.block = this.acquireBlock();
            this.port.postMessage({
              type: 'pcm', pcm: ready, at, sequence: this.sequence, speech: this.blockSpeech,
              sampleClock: this.sampleClock16k, dropped: this.dropped, droppedSpeech: this.droppedSpeech,
            }, [ready.buffer]);
            this.dropped = this.droppedSpeech = 0;
          } else {
            this.dropped++;
            if (this.blockSpeech) this.droppedSpeech++;
          }
          this.offset = 0;
          this.blockSpeech = false;
        }
      }
    }

    // Legacy optional scalar VAD gate output (kept for direct graph compatibility).
    outputs[0]?.[0]?.fill(this.vad.active && !this.echoAtGate ? 1 : 0);
    return true;
  }
}

class DuplexOutput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gain = 1;
    this.targetGain = 1;
    this.rampSeconds = 0.014; // Smooth 14 ms click-free fade
    this.enabled = true;
    this.useGateInput = false;
    this.cueOverlap = false;
    this.port.onmessage = ({ data }) => {
      if (typeof data === 'boolean') {
        this.enabled = data;
      } else if (data && typeof data === 'object') {
        if ('cueOverlap' in data) this.cueOverlap = !!data.cueOverlap;
        if ('targetGain' in data) this.targetGain = Math.max(0, Math.min(1, data.targetGain));
        if ('rampMs' in data) this.rampSeconds = Math.max(0.003, data.rampMs / 1000);
        if ('useGateInput' in data) this.useGateInput = !!data.useGateInput;
      }
    };
  }

  process(inputs, outputs) {
    const signal = inputs[0]?.[0];
    const gate = this.useGateInput ? inputs[1]?.[0] : null;
    const cue = inputs[2]?.[0];
    const out = outputs[0]?.[0];
    if (!out) return true;
    const alpha = 1 / Math.max(1, sampleRate * this.rampSeconds);
    for (let i = 0; i < out.length; i++) {
      const target = this.enabled
        ? (gate && gate[i] > 0 ? Math.min(this.targetGain, 0.07) : this.targetGain)
        : 1;
      this.gain += (target - this.gain) * alpha;
      out[i] = (signal?.[i] ?? 0) * this.gain + (cue?.[i] ?? 0) * (this.cueOverlap ? 0.65 : this.gain);
    }
    return true;
  }
}

registerProcessor('duplex-microphone', DuplexMicrophone);
registerProcessor('duplex-output', DuplexOutput);
