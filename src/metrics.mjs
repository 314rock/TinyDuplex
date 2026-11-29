export function percentile(values, fraction) {
  if (!values?.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

export const AUDIO_INTERVALS = [
  ['speech_to_asr_ms', 'speech_start', 'asr_first', 'Початок мовлення → перший текст ASR'],
  ['pause_to_vad_ms', 'speech_end', 'vad_pause', 'Кінець мовлення → пауза VAD'],
  ['pause_to_eou_ms', 'speech_end', 'eou', 'Кінець мовлення → EOU'],
  ['decision_request_ms', 'decision_request', 'decision_received', 'Запит → результат Decisions'],
  ['pause_to_turn_ms', 'speech_end', 'turn_allowed', 'Кінець мовлення → дозвіл відповіді'],
  ['generation_to_text_ms', 'generation_start', 'first_text', 'Запуск генерації → перший текст'],
  ['text_to_phrase_ms', 'first_text', 'phrase_ready', 'Перший текст → перша фраза'],
  ['phrase_to_wasm_ms', 'phrase_ready', 'wasm_start', 'Фраза → початок WASM'],
  ['first_wasm_ms', 'wasm_start', 'wasm_end', 'Синтез першої фрази у WASM'],
  ['wasm_to_pcm_ms', 'wasm_end', 'first_pcm', 'Кінець WASM → PCM на головному потоці'],
  ['pcm_to_schedule_ms', 'first_pcm', 'audio_scheduled', 'Перший PCM → планування звуку'],
];

export class Metrics {
  startedAt = performance.now();
  samples = {};
  counts = {};
  peaks = {};
  timeline = [];
  timelineVersion = 0;
  charges = {};
  traces = { responses: [], backchannels: [], speculation: [] };

  record(name, value) {
    if (!Number.isFinite(value)) return;
    const series = this.samples[name] ??= [];
    series.push(Math.max(0, value));
    if (series.length > 1500) series.splice(0, 300);
  }

  count(name, value = 1) { this.counts[name] = (this.counts[name] ?? 0) + value; }

  peak(name, value) { if (Number.isFinite(value)) this.peaks[name] = Math.max(this.peaks[name] ?? 0, value); }

  event(stage, action = '') {
    this.timeline.push({ ms: Math.round(performance.now() - this.startedAt), stage, action });
    if (this.timeline.length > 160) this.timeline.shift();
    this.timelineVersion++;
  }

  trace(group, metadata) {
    const entries = this.traces[group];
    const trace = { ...metadata, steps: [] };
    entries.push(trace);
    if (entries.length > 24) entries.shift();
    return trace;
  }

  mark(trace, stage, at = performance.now()) {
    if (Number.isFinite(at)) trace.marks[stage] = Math.round((at - this.startedAt) * 10) / 10;
  }

  step(trace, stage, reason, at = performance.now()) {
    if (!trace) return;
    const previous = trace.steps.at(-1);
    if (previous?.stage === stage && previous.reason === (reason ?? undefined)) return;
    if (trace.steps.length >= 16) trace.steps.splice(7, 1);
    trace.steps.push({ stage, ms: Math.round((at - this.startedAt) * 10) / 10, ...(reason && { reason }) });
  }

  firstAudio(trace, at) {
    this.mark(trace, 'audio_scheduled', at);
    for (const [name, from, to] of AUDIO_INTERVALS) {
      this.record(name, trace.marks[to] - trace.marks[from]);
    }
  }

  usage(kind, usage) {
    if (!usage) { this.count(`${kind}_usage_missing`); return; }
    const total = this.charges[kind] ??= { input_tokens: 0, output_tokens: 0, cost_usd: null };
    total.input_tokens += usage.input_tokens ?? usage.prompt_tokens ?? 0;
    total.output_tokens += usage.output_tokens ?? usage.completion_tokens ?? 0;
    if (Number.isFinite(usage.cost)) total.cost_usd = (total.cost_usd ?? 0) + usage.cost;
    else this.count(`${kind}_cost_missing`);
  }

  report(now = performance.now()) {
    const elapsed = (now - this.startedAt) / 1000;
    const values = Object.entries(this.charges).filter(([key]) => key !== 'discarded_speculation')
      .map(([, row]) => row.cost_usd).filter(value => value !== null);
    const cost = values.length ? values.reduce((a, b) => a + b, 0) : null;
    const perMinute = cost !== null && elapsed > 0 ? cost * 60 / elapsed : null;
    const latency = Object.fromEntries(Object.entries(this.samples).map(([key, series]) => [key, {
      n: series.length, p50: percentile(series, 0.5), p95: percentile(series, 0.95), p99: percentile(series, 0.99),
    }]));
    return { session: this.session, elapsed_s: elapsed, counts: this.counts, peaks: this.peaks, latency, charges: this.charges, known_cost_usd: cost,
      extrapolated_cost_usd: { minute: perMinute, minutes_15: perMinute === null ? null : perMinute * 15,
        minutes_30: perMinute === null ? null : perMinute * 30 }, timeline: this.timeline, traces: this.traces };
  }
}

export function csv(rows) {
  return rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return `"${text.replaceAll('"', '""')}"`;
  }).join(',')).join('\r\n');
}

export function download(name, body, type) {
  const url = URL.createObjectURL(body instanceof Blob ? body : new Blob([body], { type }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
