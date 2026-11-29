import { benchmark } from './benchmark.mjs';
import { drawDiagnostics } from './diagnostics-view.mjs';
import { Duplex } from './duplex.mjs';
import { AUDIO_INTERVALS, csv, download } from './metrics.mjs';
import { normalizeApiKey } from './openrouter.mjs';
import { REACTIONS } from './reactions.mjs';
import { replay } from './replay.mjs';
import { studio } from './studio.mjs';

const $ = id => document.getElementById(id);
const channels = { hold: 'Слухати', neutral_mhm: 'Нейтральне «угу»', attentive_ack: 'Уважне слухання', invite_continue: 'Запросити далі', take_turn: 'Відповісти' };
for (const [name, reaction] of Object.entries(REACTIONS)) channels[name] = reaction.label;
const languageNames = { uk: 'українською', en: 'англійською', ru: 'російською' };
const initialPrompt = lang => `Веди природний голосовий діалог. Відповідай ${languageNames[lang]}, розмовно, короткими реченнями. Починай з короткої змістовної фрази. Пиши лише те, що має звучати вголос, без Markdown, списків та емодзі.`;
$('prompt').value = initialPrompt('uk');
$('language').onchange = event => {
  if (Object.keys(languageNames).some(lang => $('prompt').value === initialPrompt(lang))) $('prompt').value = initialPrompt(event.target.value);
};

const library = studio();
let engine, lastReport, bench, benchmarkReport, replayControl, replayReport, displayError = '', renderAt = 0, waveAt = 0, renderScheduled = false;
let historyVersion = -1, decisionKey, timelineVersion = -1, waveIndex = 0;
const bars = Array.from({ length: 53 }, () => document.createElement('i'));
$('wave').append(...bars);
const text = (tag, content) => Object.assign(document.createElement(tag), { textContent: content });
const set = (id, content) => { if ($(id).textContent !== content) $(id).textContent = content; };
const number = (id, fallback) => {
  const field = $(id);
  const value = field.valueAsNumber;
  return Number.isFinite(value) ? Math.max(Number(field.min), Math.min(Number(field.max), value)) : fallback;
};

function readApiKey() {
  const field = $('key');
  try {
    const key = normalizeApiKey(field.value);
    field.setCustomValidity('');
    return key;
  } catch (error) {
    field.setCustomValidity(error.message);
    field.reportValidity();
    throw error;
  }
}

function settings(key = '') {
  const profile = $('mode').value === 'A' ? 'A' : $('duplex-profile').value;
  const interval = Number($('cooldown').value);
  const minPause = number('cue-min-ms', 100);
  const overlap = $('cue-overlap').value;
  const backchannelPolicy = {
    minimumSpeechMs: number('cue-speech-ms', 1800), ttlMs: number('cue-ttl-ms', 1500), minimumPauseMs: minPause,
    maximumPauseMs: Math.max(minPause, number('cue-max-ms', 700)), upcoming: number('cue-upcoming', .55),
    ...(interval > 0 && { cooldown: interval }),
    ...($('cue-threshold').value !== '' && { threshold: number('cue-threshold', .50) }),
    ...($('cue-limit').value !== '' && { limit: number('cue-limit', 3) }),
    ...(overlap !== 'auto' && { overlap: overlap === 'on' }),
  };
  return { language: $('language').value, voice: $('voice').value, key,
    mode: $('mode').value, decision: $('decision').value, llm: $('llm').value.trim() || 'google/gemini-3.1-flash-lite',
    eou: number('eou', 0.62), vad: number('vad', 0.012), pace: $('pace').value,
    cooldown: interval < 0 ? (profile === 'A' ? 5000 : 3500) : interval, experiment: $('speculate').value,
    decisionSchema: $('decision-schema').value, asrQueueMs: Number($('asr-queue').value),
    duplexProfile: profile, naturalness: $('naturalness').value, backchannelPolicy,
    prompt: $('prompt').value.trim() || initialPrompt($('language').value),
  };
}

function status() {
  const busy = engine?.active;
  const disabled = !!busy || !!bench || !!replayControl;
  $('start').disabled = disabled;
  $('stop').disabled = !busy;
  for (const id of ['mute', 'interrupt', 'clear']) $(id).disabled = !engine?.ready;
  $('session-settings').disabled = disabled;
  $('studio-fields').disabled = disabled;
  $('bench-local').disabled = $('bench-cloud').disabled = disabled;
  $('bench-stop').disabled = !bench;
  $('replay-start').disabled = $('replay-modes').disabled = $('replay-limit').disabled = disabled;
  $('replay-stop').disabled = !replayControl;
  $('mute').setAttribute('aria-pressed', String(!!engine?.muted));
  set('mute', engine?.muted ? 'Увімкнути мікрофон' : 'Вимкнути мікрофон');
  set('mic-badge', !engine?.ready || engine.muted ? 'Мікрофон вимкнено' : engine.speaking ? 'Ви говорите' : 'Слухаємо');
  $('mic-badge').dataset.active = String(!!engine?.ready && !engine.muted);
  set('action', displayError || engine?.latestAction || 'Готово до запуску');
  $('action').dataset.error = String(!!displayError);
}

function showRouting(session) {
  $('session-routing').hidden = !session;
  if (!session) return;
  const active = !!engine?.active;
  const pending = active && !!engine.decisionAbort;
  const missingKey = !session.cloud && ['C', 'D'].includes(session.mode);
  const decisions = session.decisions ?? (missingKey ? 'Потрібен ключ OpenRouter' : 'Вимкнено в цьому режимі');
  set('session-mode', session.mode);
  set('session-llm', session.cloud ? session.llm : 'Локальне повторення');
  set('session-decisions', decisions);
  set('session-speculation', session.speculation ? session.experiment : 'Вимкнено');
  set('decision-state', !active ? 'Сесію завершено' : pending ? 'Запит Decisions триває' : session.decisions ? 'Decisions увімкнено' :
    missingKey ? 'Decisions потребує ключа' : 'Локальні правила');
  $('decision-state').dataset.active = String(pending);
}

function showDiagnostics(report) {
  const session = report.session;
  if (!session) return;
  let backchannels;
  if (session.mode !== 'D') backchannels = `У режимі ${session.mode} короткі реакції вимкнено.`;
  else if (!session.cloud) backchannels = 'У режимі D короткі реакції потребують ключа OpenRouter, введеного перед запуском.';
  else if (!session.backchannels) backchannels = 'Короткі реакції вимкнено в параметрах цього сеансу.';
  else backchannels = engine?.active ? 'Очікуємо перший запит до Decisions.' : 'У цьому сеансі запитів до Decisions не було.';
  drawDiagnostics(report.traces, {
    backchannels,
    speculation: session.speculation ? 'Поки немає спроб попередньої генерації.' : 'Попередню генерацію вимкнено для цього сеансу.',
  });
}

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  const run = () => { renderScheduled = false; render(); };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else queueMicrotask(run);
}

function render() {
  status();
  showRouting(engine?.metrics.session ?? lastReport?.session);
  const now = performance.now();
  if (now - waveAt >= 60) {
    waveAt = now;
    const level = Math.min(1, (engine?.ready ? engine.level ?? 0 : 0) * 12);
    for (let i = 0; i < bars.length; i++) {
      const envelope = Math.pow(Math.sin(Math.PI * (i + 0.5) / bars.length), 1.4);
      const variation = 0.32 + 0.67 * Math.abs(Math.sin(i * 0.74 + waveIndex * 0.58));
      bars[i].style.setProperty('--height', (0.025 + level * envelope * variation).toFixed(3));
      bars[i].style.setProperty('--alpha', engine?.speaking ? '.96' : '.58');
    }
    waveIndex++;
  }
  if (!engine) {
    if (lastReport) showDiagnostics(lastReport);
    return;
  }
  set('committed', engine.transcript.committed);
  set('partial', engine.transcript.draft);
  set('reply', engine.reply?.approved ? engine.reply.text : '');
  if (historyVersion !== engine.historyVersion) {
    historyVersion = engine.historyVersion;
    const container = $('history');
    container.replaceChildren(...engine.history.map(turn => {
      const row = text('p', '');
      row.className = 'line';
      row.append(text('span', turn.role === 'user' ? 'Ви' : 'Асистент'), text('span', turn.content));
      return row;
    }));
    container.scrollTop = container.scrollHeight;
  }
  if (now - renderAt < 250) return;
  renderAt = now;
  const state = engine.state(now), decision = engine.lastDecision, report = engine.metrics.report(now);
  const output = { silent: 'Тиша', speaking: 'Асистент говорить', ducked: 'Приглушено', interrupted: 'Перебито', backchannel: 'Коротка реакція' };
  const generation = { idle: 'Очікування', generating: 'Генерація відповіді', cancelled: 'Скасовано', speculating: 'Попередня генерація' };
  const ms = value => value === null || value === undefined ? '—' : `${Math.round(value)} мс`;
  const prob = value => value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
  const applied = value => value === undefined ? '—' : value ? 'Увімкнено' : 'Вимкнено';
  const pairs = {
    'VAD': state.speech_active ? 'Мовлення' : 'Тиша', 'Пауза': ms(state.pause_ms), 'Кінець висловлювання (EOU)': prob(state.eou_probability),
    'Відтворення': output[engine.outputState], 'Потік відповіді': generation[engine.generationState],
    'AEC браузера': applied(engine.trackSettings?.echoCancellation), 'Шумозаглушення': applied(engine.trackSettings?.noiseSuppression),
    'Автопідсилення': applied(engine.trackSettings?.autoGainControl), 'Затримка Decisions': ms(decision?.ms),
    'Вік рішення': ms(decision ? now - decision.at : null), 'Завершення ходу': prob(decision?.answers.turn_complete?.noul),
    'Доречність реакції': prob(decision?.answers.backchannel_appropriate?.noul),
    'Запитів / застарілих': `${report.counts.decision_requests ?? 0} / ${report.counts.decision_stale ?? 0}`,
    'Вартість Decisions': report.charges.decisions?.cost_usd == null ? '—' : `$${report.charges.decisions.cost_usd.toFixed(6)}`,
  };
  if (engine.extended) {
    const live = engine.duplexState();
    pairs['Профіль дуплексу'] = `${engine.profile} · ${$('naturalness').selectedOptions[0].text}`;
    pairs['ASR під час відтворення'] = live.input.asrActive && (live.output.assistantSpeaking || live.output.backchannelPlaying) ? 'Працює' : '—';
    pairs['Підозра на ехо'] = live.input.echoSuspected ? 'Так' : '—';
  }
  $('signals').replaceChildren(...Object.entries(pairs).flatMap(([name, value]) => [text('dt', name), text('dd', value)]));
  if (decisionKey !== decision) {
    decisionKey = decision;
    const probabilities = decision?.answers.backchannel_type?.probabilities ?? decision?.answers.next_action?.probabilities ??
      decision?.answers.interruption_type?.probabilities ?? {};
    $('probabilities').replaceChildren(...Object.entries(probabilities).map(([action, value]) => {
      const row = text('div', ''); row.className = 'bar';
      const progress = Object.assign(document.createElement('progress'), { max: 1, value });
      progress.setAttribute('aria-label', channels[action] ?? action);
      row.append(text('span', channels[action] ?? action), progress, text('span', prob(value)));
      return row;
    }));
  }
  if (timelineVersion !== engine.metrics.timelineVersion) {
    timelineVersion = engine.metrics.timelineVersion;
    const timeline = report.timeline.slice(-40).reverse();
    $('timeline').replaceChildren(...timeline.map(item => text('li', `${item.ms} мс · ${item.stage} · ${item.action}`)));
  }
  drawMetrics(report);
  showDiagnostics(report);
}

const metricNames = {
  capture_worklet_to_main_ms: 'Захоплення → JS, мс', vad_start_estimate_ms: 'Детекція VAD, мс', asr_partial_from_vad_ms: 'Перша транскрипція, мс',
  eou_from_vad_ms: 'EOU від паузи, мс', decisions_ms: 'Decisions, мс', llm_ttft_ms: 'LLM TTFT, мс', tts_ttfa_ms: 'TinyTTS TTFA, мс',
  vad_end_to_playback_schedule_ms: 'Пауза → планування звуку, мс', barge_in_main_estimate_ms: 'Barge-in до JS, мс',
  turn_to_playback_schedule_ms: 'Дозвіл відповіді → планування звуку, мс',
  playback_stop_command_ms: 'Команда зупинки, мс', tts_stream_cancel_settled_ms: 'Скасування потоку TTS, мс',
  barge_in_confirmation_ms: 'Приглушення → класифікація перебивання, мс',
  overlap_interruption_confirmation_ms: 'Підтверджене перебивання, мс',
  overlap_acknowledgment_confirmation_ms: 'Підтвердження користувача, мс', overlap_echo_confirmation_ms: 'Розпізнавання еха, мс',
  asr_worker_queue_ms: 'Очікування ASR Worker, мс', asr_wasm_push_ms: 'Виклик ASR WASM, мс',
  asr_push_with_eou_or_commit_ms: 'ASR WASM із EOU або підтвердженням тексту, мс',
  speculation_validation_ms: 'Перевірка заготовки в Jev, мс',
  discarded_speculation_wasm_ms: 'Синтез відкинутої першої фрази, мс',
  tts_worker_wait_ms: 'Фраза → початок роботи TinyTTS, мс', tts_obsolete_worker_ms: 'Залишок скасованої роботи TinyTTS, мс',
  pause_to_preface_ms: 'Пауза → коротка реакція перед відповіддю, мс',
  backchannel_to_schedule_ms: 'Планування реакції, мс', asr_rtf: 'ASR RTF', tts_rtf: 'TTS RTF',
  ...Object.fromEntries(AUDIO_INTERVALS.map(([key, , , label]) => [key, `${label}, мс`])),
};

function drawMetrics(report) {
  if (!Object.keys(report.latency).length) return;
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const name of ['Показник', 'p50', 'p95', 'p99', 'N']) header.append(text('th', name));
  const body = table.createTBody();
  for (const [metric, row] of Object.entries(report.latency)) {
    const tr = body.insertRow();
    tr.append(text('td', metricNames[metric] ?? metric), ...[row.p50, row.p95, row.p99, row.n].map(value =>
      text('td', Number(value.toFixed(value >= 1000 ? 0 : 2)))));
  }
  const peak = Object.entries(report.peaks).filter(([key]) => key.endsWith('_wasm_bytes'))
    .map(([key, value]) => `${key.startsWith('asr') ? 'ASR' : 'TTS'} ${(value / 1048576).toFixed(0)} MiB`);
  const counts = report.counts;
  $('metrics').replaceChildren(table, text('p', `Піки WASM · ${peak.join(' · ')}`),
    text('p', `Черга ASR · ${report.peaks.asr_queue_audio_ms ?? 0} / ${report.session?.asr_queue_ms ?? 400} мс`),
    text('p', `Пропущені блоки ASR за VAD · мовлення ${counts.asr_dropped_vad_speech ?? 0} · тиша ${counts.asr_dropped_vad_quiet ?? 0}`),
    text('p', `Пропущені блоки до головного потоку · мовлення ${counts.capture_dropped_vad_speech ?? 0} · тиша ${(counts.capture_dropped_frames ?? 0) - (counts.capture_dropped_vad_speech ?? 0)}`),
    text('p', `Пропущені блоки при відкритому потоці TTS · ${counts.asr_dropped_while_tts_stream_open ?? 0}`),
    text('p', `Відомі витрати · ${report.known_cost_usd == null ? '—' : `$${report.known_cost_usd.toFixed(6)}`}`));
}

function stop() {
  engine?.stop();
  if (engine) lastReport = engine.metrics.report();
  engine = null;
  historyVersion = -1;
  timelineVersion = -1;
  library.release();
  $('key').value = '';
  for (const id of ['history', 'committed', 'partial', 'reply']) $(id).textContent = '';
  render();
}

$('start').onclick = async () => {
  displayError = '';
  let key;
  try { key = readApiKey(); }
  catch (error) { displayError = error.message; render(); return; }
  library.stopPreview();
  const config = settings(key);
  const run = new Duplex(config, { update: scheduleRender, error: message => {
    if (engine === run) { displayError = message; render(); }
  },
    cue: category => library.get(category) });
  engine = run;
  run.latestAction = 'Запуск локальних моделей…';
  render();
  try {
    await run.start({ prepareCues: context => library.prepare(context, config) });
  } catch (error) {
    if (engine !== run) return;
    stop();
    displayError = error.message;
    render();
  }
};
$('key').oninput = () => {
  const field = $('key');
  if (!field.validity.customError) return;
  if (displayError === field.validationMessage) displayError = '';
  field.setCustomValidity('');
  render();
};
$('stop').onclick = () => { displayError = ''; stop(); };
$('mute').onclick = () => engine?.toggleMute();
$('interrupt').onclick = () => engine?.interrupt();
$('clear').onclick = () => engine?.clear();
addEventListener('pagehide', stop);
addEventListener('pagehide', () => { replayControl?.abort(); bench?.abort(); });

function report() { return { live: engine?.metrics.report() ?? lastReport ?? null, comparison: benchmarkReport ?? null,
  speech_replay: replayReport ?? null }; }
$('export-json').onclick = () => download('tinyduplex-report.json', JSON.stringify(report(), null, 2), 'application/json');
$('export-csv').onclick = () => {
  const { live, comparison, speech_replay } = report();
  const rows = [['group', 'metric', 'statistic', 'value', 'session_time_ms', 'turn', 'revision']];
  for (const [metric, stats] of Object.entries(live?.latency ?? {})) {
    for (const [key, value] of Object.entries(stats)) rows.push(['live', metric, key, value]);
  }
  for (const group of ['counts', 'peaks', 'extrapolated_cost_usd']) {
    for (const [metric, value] of Object.entries(live?.[group] ?? {})) rows.push(['live', group, metric, value]);
  }
  for (const [kind, values] of Object.entries(live?.charges ?? {})) {
    for (const [metric, value] of Object.entries(values)) rows.push(['live', kind, metric, value]);
  }
  for (const [group, entries] of Object.entries(live?.traces ?? {})) {
    for (const trace of entries) {
      for (const [stage, at] of Object.entries(trace.marks ?? {})) rows.push([group, trace.id, stage, '', at, trace.turn, trace.revision]);
      for (const { stage, reason, ms } of trace.steps) rows.push([group, trace.id, stage, reason ?? '', ms, trace.turn, trace.revision]);
    }
  }
  for (const run of comparison?.runs ?? []) {
    for (const [metric, value] of Object.entries(run.summary)) rows.push([run.model, metric, '', typeof value === 'object' ? JSON.stringify(value) : value]);
    for (const row of run.rows) rows.push([run.model, row.id, row.expected, row.actual ?? row.error]);
  }
  for (const { mode, rows: fixtures, summary } of speech_replay?.runs ?? []) {
    for (const [metric, value] of Object.entries(summary ?? {})) rows.push([`replay_${mode}`, metric, '', typeof value === 'object' ? JSON.stringify(value) : value]);
    for (const fixture of fixtures) {
      for (const point of fixture.checkpoints) rows.push([`replay_${mode}`, fixture.id, 'latency_ms', point.latency_ms, point.end_ms]);
      rows.push([`replay_${mode}`, fixture.id, 'final_answer', JSON.stringify(fixture.final_answer)]);
    }
  }
  download('tinyduplex-report.csv', '\ufeff' + csv(rows.map(row => Array.from({ length: 7 }, (_, i) => row[i] ?? ''))), 'text/csv');
};

async function runBench(cloud) {
  let key;
  try { key = cloud ? readApiKey() : ''; }
  catch (error) { set('bench-result', error.message); return; }
  const config = settings(key);
  if (cloud && !config.key) { set('bench-result', 'Введіть ключ OpenRouter у налаштуваннях.'); return; }
  bench = new AbortController();
  const models = cloud ? [...$('decision').options].map(option => option.value).concat(null) : [null];
  status();
  try {
    benchmarkReport = await benchmark(models, { settings: config, signal: bench.signal,
      progress: (done, total, model) => set('bench-result', `${done} / ${total} · ${model ?? 'Локальні правила'}`) });
    const percent = value => value == null ? '—' : (value * 100).toFixed(1) + '%';
    set('bench-result', benchmarkReport.runs.map(({ model, summary: row }) =>
      `${model}\n${row.answered}/${row.cases} · accuracy ${percent(row.accuracy)} · F1 ${percent(row.macro_f1)}${row.latency_ms.p95 == null ? '' : ` · p95 ${row.latency_ms.p95.toFixed(0)} мс`}`).join('\n\n'));
  } catch (error) { set('bench-result', error.message); }
  finally { config.key = ''; bench = null; status(); }
}
$('bench-local').onclick = () => void runBench(false);
$('bench-cloud').onclick = () => void runBench(true);
$('bench-stop').onclick = () => bench?.abort();

$('replay-start').onclick = async () => {
  let context, config;
  try {
    const key = readApiKey();
    if (!key) throw new Error('Введіть ключ OpenRouter у налаштуваннях.');
    config = { ...settings(key), language: 'uk' };
    if ($('language').value !== 'uk') config.prompt = initialPrompt('uk');
    if (config.decisionSchema === 'legacy') throw new Error('Для порівняння A–E виберіть «Окремі оцінки» у параметрах розмови.');
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) throw new Error('Для прогону потрібна підтримка Web Audio.');
    context = new Context({ latencyHint: 'interactive' });
    replayControl = new AbortController();
    status();
    library.stopPreview();
    set('replay-result', 'Завантажуємо набір записів…');
    await context.resume();
    const selection = $('replay-modes').value;
    const [comparison, modes] = selection.includes(':') ? selection.split(':') : ['speculation', selection];
    const results = await replay(context, config, { signal: replayControl.signal, modes: [...modes], comparison,
      limit: Number($('replay-limit').value), prepareCues: (audio, options) => library.prepare(audio, options),
      getCue: category => library.get(category), report: value => { replayReport = value; },
      progress: (mode, done, total) => set('replay-result', `${mode} · ${done} / ${total}`) });
    set('replay-result', results.runs.map(({ mode, summary }) => {
      const ms = value => value == null ? '—' : `${Math.round(value)} мс`;
      return `${mode} · ${summary.completed} записів · p50 ${ms(summary.p50_ms)} · p95 ${ms(summary.p95_ms)}\n` +
        `Передчасні ${summary.premature_cases} · без фінальної відповіді ${summary.missing_final_replies} · збіг назви ${summary.matching_final_answers}`;
    }).join('\n\n'));
  } catch (error) {
    set('replay-result', replayControl?.signal.aborted ? 'Прогін зупинено. Часткові результати доступні у JSON.' : error.message);
  } finally {
    if (context) { library.release(); await context.close().catch(() => {}); }
    if (config) config.key = '';
    replayControl = null;
    status();
  }
};
$('replay-stop').onclick = () => replayControl?.abort();
render();
