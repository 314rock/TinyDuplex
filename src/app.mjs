import { benchmark } from './benchmark.mjs';
import { Duplex } from './duplex.mjs';
import { csv, download } from './metrics.mjs';
import { studio } from './studio.mjs';

const $ = id => document.getElementById(id);
const channels = { hold: 'Слухати', neutral_mhm: 'Нейтральне «угу»', attentive_ack: 'Уважне слухання', invite_continue: 'Запросити далі', take_turn: 'Відповісти' };
const languageNames = { uk: 'українською', en: 'англійською', ru: 'російською' };
const initialPrompt = lang => `Веди природний голосовий діалог. Відповідай ${languageNames[lang]}, розмовно, короткими реченнями. Починай з короткої змістовної фрази. Пиши лише те, що має звучати вголос, без Markdown, списків та емодзі.`;
$('prompt').value = initialPrompt('uk');
$('language').onchange = event => {
  if (Object.keys(languageNames).some(lang => $('prompt').value === initialPrompt(lang))) $('prompt').value = initialPrompt(event.target.value);
};

const library = studio();
let engine, lastReport, bench, benchmarkReport, displayError = '', renderAt = 0;
let historyKey, decisionKey, timelineKey, waveIndex = 0;
const bars = Array.from({ length: 53 }, () => document.createElement('i'));
$('wave').append(...bars);
const text = (tag, content) => Object.assign(document.createElement(tag), { textContent: content });
const set = (id, content) => { if ($(id).textContent !== content) $(id).textContent = content; };
const number = (id, fallback) => {
  const field = $(id);
  const value = field.valueAsNumber;
  return Number.isFinite(value) ? Math.max(Number(field.min), Math.min(Number(field.max), value)) : fallback;
};

function settings() {
  return { language: $('language').value, voice: $('voice').value, key: $('key').value.trim(),
    mode: $('mode').value, decision: $('decision').value, llm: $('llm').value.trim() || 'google/gemini-3.1-flash-lite',
    eou: number('eou', 0.62), vad: number('vad', 0.012), pace: $('pace').value,
    cooldown: Number($('cooldown').value), speculate: $('speculate').checked,
    prompt: $('prompt').value.trim() || initialPrompt($('language').value),
  };
}

function status() {
  const busy = engine?.active;
  $('start').disabled = !!busy || !!bench;
  $('stop').disabled = !busy;
  for (const id of ['mute', 'interrupt', 'clear']) $(id).disabled = !engine?.ready;
  $('session-settings').disabled = !!busy || !!bench;
  $('studio-fields').disabled = !!busy || !!bench;
  $('bench-local').disabled = $('bench-cloud').disabled = !!busy || !!bench;
  $('bench-stop').disabled = !bench;
  $('mute').setAttribute('aria-pressed', String(!!engine?.muted));
  set('mute', engine?.muted ? 'Увімкнути мікрофон' : 'Вимкнути мікрофон');
  set('mic-badge', !engine?.ready || engine.muted ? 'Мікрофон вимкнено' : engine.speaking ? 'Ви говорите' : 'Слухаємо');
  $('mic-badge').dataset.active = String(!!engine?.ready && !engine.muted);
  set('action', displayError || engine?.latestAction || 'Готово до запуску');
  $('action').dataset.error = String(!!displayError);
}

function render() {
  status();
  const now = performance.now();
  if (now - renderAt >= 60) {
    const level = Math.min(1, (engine?.ready ? engine.level ?? 0 : 0) * 12);
    for (let i = 0; i < bars.length; i++) {
      const envelope = Math.pow(Math.sin(Math.PI * (i + 0.5) / bars.length), 1.4);
      const variation = 0.32 + 0.67 * Math.abs(Math.sin(i * 0.74 + waveIndex * 0.58));
      bars[i].style.setProperty('--height', (0.025 + level * envelope * variation).toFixed(3));
      bars[i].style.setProperty('--alpha', engine?.speaking ? '.96' : '.58');
    }
    waveIndex++;
  }
  if (!engine) return;
  set('committed', engine.transcript.committed);
  set('partial', engine.transcript.draft);
  set('reply', engine.reply?.approved ? engine.reply.text : '');
  const history = JSON.stringify(engine.history);
  if (historyKey !== history) {
    historyKey = history;
    const container = $('history');
    container.replaceChildren(...engine.history.map(turn => {
      const row = text('p', '');
      row.className = 'line';
      row.append(text('span', turn.role === 'user' ? 'Ви' : 'Асистент'), text('span', turn.content));
      return row;
    }));
    container.scrollTop = container.scrollHeight;
  }
  if (now - renderAt < 200) return;
  renderAt = now;
  const state = engine.state(now), decision = engine.lastDecision, report = engine.metrics.report(now);
  const output = { silent: 'Тиша', speaking: 'Асистент говорить', ducked: 'Приглушено', interrupted: 'Перебито', backchannel: 'Коротка реакція' };
  const generation = { idle: 'Очікування', generating: 'Генерація відповіді', cancelled: 'Скасовано', speculating: 'Попередня генерація' };
  const ms = value => value === null || value === undefined ? '—' : `${Math.round(value)} мс`;
  const prob = value => value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
  const applied = value => value === undefined ? '—' : value ? 'Увімкнено' : 'Вимкнено';
  set('decision-state', engine.decisionAbort ? 'Запит триває' : engine.semantic ? 'Decisions' : 'Локальні правила');
  $('decision-state').dataset.active = String(!!engine.decisionAbort);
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
  $('signals').replaceChildren(...Object.entries(pairs).flatMap(([name, value]) => [text('dt', name), text('dd', value)]));
  if (decisionKey !== decision) {
    decisionKey = decision;
    const probabilities = decision?.answers.next_action?.probabilities ?? decision?.answers.interruption_type?.probabilities ?? {};
    $('probabilities').replaceChildren(...Object.entries(probabilities).map(([action, value]) => {
      const row = text('div', ''); row.className = 'bar';
      const progress = Object.assign(document.createElement('progress'), { max: 1, value });
      progress.setAttribute('aria-label', channels[action] ?? action);
      row.append(text('span', channels[action] ?? action), progress, text('span', prob(value)));
      return row;
    }));
  }
  const timeline = report.timeline.slice(-40).reverse();
  const key = JSON.stringify(timeline);
  if (timelineKey !== key) {
    timelineKey = key;
    $('timeline').replaceChildren(...timeline.map(item => text('li', `${item.ms} мс · ${item.stage} · ${item.action}`)));
  }
  drawMetrics(report);
}

const metricNames = {
  capture_worklet_to_main_ms: 'Захоплення → JS, мс', vad_start_estimate_ms: 'Детекція VAD, мс', asr_partial_from_vad_ms: 'Перша транскрипція, мс',
  eou_from_vad_ms: 'EOU від паузи, мс', decisions_ms: 'Decisions, мс', llm_ttft_ms: 'LLM TTFT, мс', tts_ttfa_ms: 'TinyTTS TTFA, мс',
  vad_end_to_playback_schedule_ms: 'Пауза → планування звуку, мс', barge_in_main_estimate_ms: 'Barge-in до JS, мс',
  turn_to_playback_schedule_ms: 'Дозвіл відповіді → планування звуку, мс',
  playback_stop_command_ms: 'Команда зупинки, мс', tts_stream_cancel_settled_ms: 'Скасування потоку TTS, мс',
  backchannel_to_schedule_ms: 'Планування реакції, мс', asr_rtf: 'ASR RTF', tts_rtf: 'TTS RTF',
};

function drawMetrics(report) {
  if (!Object.keys(report.latency).length) return;
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const name of ['Показник', 'p50', 'p95', 'p99', 'N']) header.append(text('th', name));
  const body = table.createTBody();
  for (const [metric, row] of Object.entries(report.latency)) {
    const tr = body.insertRow();
    tr.append(text('td', metricNames[metric] ?? metric), ...[row.p50, row.p95, row.p99, row.n].map(value => text('td', Number(value.toFixed(2)))));
  }
  const peak = Object.entries(report.peaks).map(([key, value]) => `${key.startsWith('asr') ? 'ASR' : 'TTS'} ${(value / 1048576).toFixed(0)} MiB`);
  $('metrics').replaceChildren(table, text('p', `Піки WASM · ${peak.join(' · ')}`),
    text('p', `Відомі витрати · ${report.known_cost_usd == null ? '—' : `$${report.known_cost_usd.toFixed(6)}`}`));
}

function stop() {
  engine?.stop();
  if (engine) lastReport = engine.metrics.report();
  engine = null;
  library.release();
  $('key').value = '';
  for (const id of ['history', 'committed', 'partial', 'reply']) $(id).textContent = '';
  render();
}

$('start').onclick = async () => {
  displayError = '';
  library.stopPreview();
  const config = settings();
  const run = new Duplex(config, { update: render, error: message => {
    if (engine === run) { displayError = message; render(); }
  },
    cue: category => library.get(category) });
  engine = run;
  run.latestAction = 'Запуск локальних моделей…';
  render();
  try {
    await run.start();
    if (engine === run) await library.prepare(run.context, config);
  } catch (error) {
    if (engine !== run) return;
    stop();
    displayError = error.message;
    render();
  }
};
$('stop').onclick = () => { displayError = ''; stop(); };
$('mute').onclick = () => engine?.toggleMute();
$('interrupt').onclick = () => engine?.interrupt();
$('clear').onclick = () => engine?.clear();
addEventListener('pagehide', stop);

function report() { return { live: engine?.metrics.report() ?? lastReport ?? null, comparison: benchmarkReport ?? null }; }
$('export-json').onclick = () => download('tinyduplex-report.json', JSON.stringify(report(), null, 2), 'application/json');
$('export-csv').onclick = () => {
  const { live, comparison } = report();
  const rows = [['group', 'metric', 'statistic', 'value']];
  for (const [metric, stats] of Object.entries(live?.latency ?? {})) {
    for (const [key, value] of Object.entries(stats)) rows.push(['live', metric, key, value]);
  }
  for (const group of ['counts', 'peaks', 'extrapolated_cost_usd']) {
    for (const [metric, value] of Object.entries(live?.[group] ?? {})) rows.push(['live', group, metric, value]);
  }
  for (const [kind, values] of Object.entries(live?.charges ?? {})) {
    for (const [metric, value] of Object.entries(values)) rows.push(['live', kind, metric, value]);
  }
  for (const run of comparison?.runs ?? []) {
    for (const [metric, value] of Object.entries(run.summary)) rows.push([run.model, metric, '', typeof value === 'object' ? JSON.stringify(value) : value]);
    for (const row of run.rows) rows.push([run.model, row.id, row.expected, row.actual ?? row.error]);
  }
  download('tinyduplex-report.csv', '\ufeff' + csv(rows), 'text/csv');
};

async function runBench(cloud) {
  const config = settings();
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
render();
