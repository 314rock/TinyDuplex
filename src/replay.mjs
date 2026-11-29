import { Duplex } from './duplex.mjs';
import { percentile } from './metrics.mjs';
import { normalized } from './conversation.mjs';

function waitForAudio(context, until, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearInterval(timer); reject(signal.reason); };
    const timer = setInterval(() => {
      if (context.currentTime < until) return;
      clearInterval(timer);
      signal.removeEventListener('abort', stop);
      resolve();
    }, 50);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

export function scoreReplay(fixture, traces, origin) {
  const scheduling = traces.filter(trace => Number.isFinite(trace.marks.audio_scheduled)).map(trace => ({
    id: trace.id, at_ms: trace.marks.audio_scheduled - origin,
    recognized_text: trace.recognized_text, generated_text: trace.generated_text, speculative: trace.speculative,
    estimated_played_text: trace.estimated_played_text,
  }));
  const checkpoints = fixture.checkpoints.map(({ end_ms }, i) => {
    const cutoff = fixture.speech[i + 1]?.start_ms;
    // Only the first checkpoint in an interruption has a later independent turn.
    const reply = scheduling.find(entry => entry.at_ms >= end_ms &&
      (i === fixture.checkpoints.length - 1 || entry.at_ms < cutoff));
    return { end_ms, reply_id: reply?.id ?? null, latency_ms: reply ? reply.at_ms - end_ms : null };
  });
  const final = scheduling.find(entry => entry.id === checkpoints.at(-1).reply_id);
  const premature = scheduling.filter(entry => entry.at_ms < fixture.checkpoints[0].end_ms ||
    (fixture.interruption_ms !== undefined && entry.at_ms >= fixture.interruption_ms && entry.at_ms < fixture.checkpoints.at(-1).end_ms));
  const words = text => new Set(normalized(text).match(/[\p{L}\p{N}’']+/gu) ?? []);
  const generatedWords = words(final?.generated_text ?? '');
  const playedWords = typeof final?.estimated_played_text === 'string' ? words(final.estimated_played_text) : null;
  const required = normalized(fixture.required);
  const forbidden = normalized(fixture.forbidden ?? '');
  const incoming = fixture.interruption_ms;
  const overlap = incoming !== undefined && traces.some(trace => trace.marks.audio_scheduled - origin < incoming &&
    (trace.steps.find(step => step.stage === 'completed' || step.stage === 'cancelled')?.ms ?? Infinity) - origin >= incoming);
  return { checkpoints, scheduling, premature_response_ids: premature.map(entry => entry.id),
    ...(incoming !== undefined && { output_active_at_interruption: overlap }),
    final_answer: { observed: !!final, contains_required: !!final && generatedWords.has(required),
      contains_forbidden: !!final && generatedWords.has(forbidden),
      played_words_match: playedWords ? playedWords.has(required) && !playedWords.has(forbidden) : null, review: 'pending' } };
}

function compareWithBaseline(rows, baseline) {
  const byId = new Map(baseline.map(row => [row.id, row]));
  const saved = [];
  for (const row of rows) for (const [i, point] of row.checkpoints.entries()) {
    const reference = byId.get(row.id)?.checkpoints[i]?.latency_ms;
    if (Number.isFinite(reference) && Number.isFinite(point.latency_ms)) saved.push(reference - point.latency_ms);
  }
  return { paired_replies: saved.length, p50_ms_saved: percentile(saved, 0.5), p95_ms_saved: percentile(saved, 0.95) };
}

export async function replay(context, config, { signal, modes, comparison = 'speculation', limit, prepareCues, getCue, progress, report }) {
  const assetRoot = new URL('../replay/', import.meta.url);
  const get = async url => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('Не вдалося завантажити записи. Запустіть node tools/prepare-replay.mjs та оновіть локальний сервер.');
    return response;
  };
  const manifest = await (await get(new URL('manifest.json', assetRoot))).json();
  if (manifest.version !== 1 || manifest.cases.length !== 100) throw new Error('Потрібен набір зі 100 аудіозаписів версії 1.');
  const fixtures = manifest.cases.slice(0, limit);
  const result = { corpus: manifest.source, version: manifest.version, selected_per_mode: fixtures.length, modes, comparison,
    timing: 'fixture speech boundary to first Web Audio schedule', answer_check: 'literal required/forbidden words, human review pending',
    conditions: { language: config.language, llm: config.llm, decisions: config.decision, voice: config.voice,
      pace: config.pace, decision_schema: config.decisionSchema, asr_queue_ms: config.asrQueueMs, eou: config.eou,
      vad: config.vad, cue_cooldown_ms: config.cooldown, naturalness: config.naturalness,
      backchannel_policy: config.backchannelPolicy }, runs: [] };
  report(result);
  for (const mode of modes) {
    signal.throwIfAborted();
    const rows = [];
    const run = { mode, rows };
    result.runs.push(run);
    const errors = [];
    const routing = comparison === 'duplex' ? { duplexProfile: mode, experiment: 'A' } : { duplexProfile: 'A', experiment: mode };
    const engine = new Duplex({ ...config, mode: 'D', ...routing },
      { update() {}, error: message => errors.push(message), cue: getCue });
    const stop = () => engine.stop();
    signal.addEventListener('abort', stop, { once: true });
    try {
      progress(mode, 0, fixtures.length);
      await engine.start({ replayContext: context, prepareCues: audio => prepareCues(audio, config) });
      for (const [i, fixture] of fixtures.entries()) {
        signal.throwIfAborted();
        if (!engine.active) throw new Error(errors.at(-1) ?? 'Аудіорушій зупинився.');
        const audio = await context.decodeAudioData(await (await get(new URL(fixture.file, assetRoot))).arrayBuffer());
        engine.clear();
        const firstId = engine.sequence;
        const traceStart = performance.now() - engine.metrics.startedAt;
        const before = { ...engine.metrics.counts };
        errors.length = 0;
        const start = context.currentTime + 0.12;
        const origin = performance.now() - engine.metrics.startedAt + (start - context.currentTime) * 1000;
        const input = context.createBufferSource();
        input.buffer = audio;
        input.connect(engine.capture);
        input.start(start);
        try { await waitForAudio(context, start + audio.duration + 0.8, signal); }
        finally { input.stop(); input.disconnect(); }
        engine.interrupt('REPLAY_CASE_ENDED');
        const record = engine.metrics.report();
        const responses = record.traces.responses.filter(trace => trace.id > firstId);
        const score = scoreReplay(fixture, responses, origin);
        const counts = Object.fromEntries(Object.entries(record.counts).map(([key, value]) => [key, value - (before[key] ?? 0)]));
        const overlap = record.timeline.filter(event => event.stage === 'interruption' && event.ms >= traceStart);
        rows.push({ id: fixture.id, kind: fixture.kind, fixture, ...score, counts, errors: errors.slice(),
          responses: structuredClone(responses),
          speculation: structuredClone(record.traces.speculation.filter(trace => trace.id > firstId)),
          backchannels: structuredClone(record.traces.backchannels.filter(trace => trace.steps[0]?.ms >= traceStart)),
          overlap });
        progress(mode, i + 1, fixtures.length);
        const accessError = errors.find(message => /HTTP (?:401|402|403)|\(401\)/.test(message));
        if (accessError) throw new Error(accessError);
      }
    } finally {
      signal.removeEventListener('abort', stop);
      if (engine.active) engine.stop();
      const latencies = rows.flatMap(row => row.checkpoints.map(point => point.latency_ms).filter(Number.isFinite));
      const { counts, charges, known_cost_usd, latency } = engine.metrics.report();
      const started = counts.speculative_started ?? 0;
      const promoted = counts.speculative_promoted ?? 0;
      const opportunities = rows.filter(row => row.output_active_at_interruption);
      const audioSeconds = rows.reduce((total, row) => total + row.fixture.duration_ms / 1000, 0);
      const stageKeys = ['decisions_ms', 'pause_to_turn_ms', 'llm_ttft_ms', 'first_wasm_ms', 'barge_in_main_estimate_ms',
        'barge_in_confirmation_ms', 'backchannel_to_schedule_ms', 'pause_to_preface_ms', 'tts_worker_wait_ms', 'tts_obsolete_worker_ms',
        'overlap_interruption_confirmation_ms', 'overlap_acknowledgment_confirmation_ms', 'overlap_echo_confirmation_ms',
        'speculation_validation_ms', 'discarded_speculation_wasm_ms', 'tts_stream_cancel_settled_ms'];
      run.summary = { completed: rows.length, scheduled: latencies.length, p50_ms: percentile(latencies, 0.5), p95_ms: percentile(latencies, 0.95),
        premature_cases: rows.filter(row => row.premature_response_ids.length > 0).length,
        missing_final_replies: rows.filter(row => !row.final_answer.observed).length,
        matching_final_answers: rows.filter(row => row.final_answer.contains_required && !row.final_answer.contains_forbidden).length,
        played_answer_checks: rows.filter(row => row.final_answer.played_words_match !== null).length,
        matching_played_answers: rows.filter(row => row.final_answer.played_words_match === true).length,
        interruption_opportunities: opportunities.length,
        confirmed_interruptions: opportunities.filter(row => row.overlap.some(event => event.action === 'interruption')).length,
        ...(mode !== 'A' && { paired_with_a: compareWithBaseline(rows, result.runs[0].rows) }),
        speculative_hit_rate: started ? promoted / started : null,
        stages: Object.fromEntries(stageKeys.filter(key => latency[key]).map(key => [key, latency[key]])),
        counts, charges, known_cost_usd, audio_seconds: audioSeconds,
        known_cost_usd_per_audio_hour: audioSeconds > 0 && known_cost_usd !== null ? known_cost_usd * 3600 / audioSeconds : null };
    }
  }
  return result;
}
