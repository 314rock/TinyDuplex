import { AUDIO_INTERVALS } from './metrics.mjs';
import { REACTIONS } from './reactions.mjs';

const stages = {
  speech_start: 'Початок мовлення за VAD', asr_first: 'Перший текст ASR', speech_end: 'Кінець мовлення за VAD',
  vad_pause: 'Контролер отримав паузу', eou: 'Оцінка EOU', decision_request: 'Запит Decisions',
  decision_received: 'Результат Decisions', turn_allowed: 'Дозвіл відповіді', generation_start: 'Запуск генерації',
  first_text: 'Перший текст відповіді', phrase_ready: 'Перша фраза готова до синтезу', wasm_start: 'Початок синтезу WASM',
  wasm_end: 'Кінець синтезу WASM', first_pcm: 'Перший PCM на головному потоці', audio_scheduled: 'Web Audio: заплановано',
};

const events = {
  requested: 'Запит надіслано', received: 'Результат отримано', recommended: 'Реакцію рекомендовано',
  not_recommended: 'Модель не рекомендує реакцію', blocked: 'Очікує або заблоковано', rejected: 'Відхилено',
  permitted: 'Кліп готовий, відтворення дозволено', scheduled: 'Заплановано у Web Audio', played: 'Кліп завершено у Web Audio',
  started: 'Почато', approved: 'Дозволено', first_text: 'Перший текст готовий', prefetch_started: 'Почато попередній синтез',
  pcm_ready: 'Перший PCM готовий', promoted: 'Заготовку прийнято', completed: 'Відтворення завершено',
  interrupted: 'Перервано', cancelled: 'Скасовано', failed: 'Помилка', generation_error: 'Помилка генерації',
  prefetch_failed: 'Помилка попереднього синтезу',
  validation_requested: 'Запитано перевірку заготовки', validation_accepted: 'Jev підтвердив заготовку',
  validation_rejected: 'Jev відхилив заготовку',
  permission_granted: 'Семантичний дозвіл на реакцію', waiting_for_boundary: 'Чекаємо межу фрази',
  boundary_detected: 'Межу фрази знайдено', audio_selected: 'Схвалений кліп вибрано',
};

const reasons = {
  MODE_DISABLED: 'Короткі реакції доступні в режимі D', REACTIONS_DISABLED: 'Короткі реакції вимкнено',
  COOLDOWN: 'Між реакціями ще триває мінімальний інтервал', REACTION_LIMIT: 'Досягнуто ліміту реакцій',
  NO_TRANSCRIPT: 'Ще немає тексту репліки', USER_SPEAKING: 'Користувач говорить', OUTPUT_BUSY: 'Вихід зайнятий',
  PAUSE_TOO_SHORT: 'Пауза ще закоротка', PAUSE_EXPIRED: 'Вікно для реакції минуло',
  UNSTABLE_TRANSCRIPT: 'Транскрипція ще нестабільна', SPEECH_TOO_SHORT: 'Репліка закоротка для реакції',
  SENSITIVE_CONTEXT: 'Чутливий контекст', LOW_APPROPRIATENESS: 'Низька оцінка доречності',
  LOW_REACTION_SCORE: 'Низька ймовірність конкретної реакції', TURN_LIKELY_COMPLETE: 'Репліка, імовірно, завершена',
  TURN_ALLOWED: 'Дозволено повну відповідь', MODEL_NO_RECOMMENDATION: 'Перевага іншій дії або тиші',
  NO_AUDIO_CLIP: 'Для категорії, мови й голосу немає готового схваленого кліпу',
  DECISION_EXPIRED: 'Час дії рішення минув', DECISION_REPLACED: 'Надійшло новіше рішення',
  STALE_DECISION: 'Ревізія або хід уже змінилися', DECISION_TIMEOUT: 'Сплив час очікування Decisions',
  DECISION_FAILED: 'Помилка запиту або формату Decisions', PAUSE_STARTED: 'Почалася нова пауза',
  SPEECH_RESUMED: 'Користувач продовжив говорити', TRANSCRIPT_CHANGED: 'Змінився текст транскрипції',
  FINAL_TRANSCRIPT_MISMATCH: 'Підтверджений текст відрізняється', TURN_RESET: 'Хід скинуто',
  GENERATION_FAILED: 'Помилка генерації', GENERATION_TIMEOUT: 'Сплив час очікування генерації',
  TTS_FAILED: 'Помилка TinyTTS', REPLY_FAILED: 'Помилка підготовки або відтворення відповіді',
  VALIDATION_REJECTED: 'Jev не підтвердив доречність заготовки', VALIDATION_FAILED: 'Помилка перевірки заготовки',
  REPLAY_CASE_ENDED: 'Запис завершився',
  PLAYBACK_INTERRUPTED: 'Озвучення перервано', PLAYBACK_FAILED: 'Помилка відтворення',
  MICROPHONE_CHANGED: 'Змінено стан мікрофона', MANUAL_INTERRUPT: 'Натиснуто «Перебити»',
  HISTORY_CLEARED: 'Історію очищено', SESSION_ENDED: 'Сесію завершено',
};

const labels = { neutral_mhm: 'Нейтральне «угу»', attentive_ack: 'Уважне слухання', invite_continue: 'Запрошення продовжити',
  hold: 'Слухати далі', take_turn: 'Відповісти' };
for (const [name, reaction] of Object.entries(REACTIONS)) labels[name] = reaction.label;

const text = (tag, value) => Object.assign(document.createElement(tag), { textContent: value });
const ms = value => `${Math.round(value * 10) / 10} мс`;
const formatReason = code => reasons[code] ?? code;

function responseTable(trace) {
  const container = document.createElement('div');
  container.className = 'trace-table';
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const label of ['Подія', 'Від кінця мовлення', 'Інтервал']) head.append(text('th', label));
  const body = table.createTBody();
  const { marks } = trace;
  for (const [stage, at] of Object.entries(marks).sort((a, b) => a[1] - b[1])) {
    const row = body.insertRow();
    const interval = AUDIO_INTERVALS.find(([, , to]) => to === stage);
    const origin = interval && marks[interval[1]];
    const duration = Number.isFinite(origin) ? ms(Math.max(0, at - origin)) : '—';
    const offset = marks.speech_end === undefined ? '—' : ms(at - marks.speech_end);
    row.append(text('td', stages[stage] ?? stage), text('td', offset), text('td', duration));
    if (interval) row.lastChild.title = interval[3];
  }
  container.append(table);
  return container;
}

function traceDetails(group, trace, open) {
  const detail = document.createElement('details');
  detail.dataset.traceId = trace.id;
  detail.open = open;
  const last = trace.steps.at(-1);
  const marks = trace.marks;
  const total = marks?.audio_scheduled - marks?.speech_end;
  const headline = group === 'backchannels' ? `Decisions #${trace.id}` : `Хід ${trace.turn} · відповідь #${trace.id}`;
  const status = last?.reason ? formatReason(last.reason) : events[last?.stage];
  detail.append(text('summary', [headline, Number.isFinite(total) ? ms(total) : status].filter(Boolean).join(' · ')));
  if (group === 'responses') {
    if (trace.turn_reason) detail.append(text('p', trace.turn_reason));
    detail.append(responseTable(trace));
  }
  if (group === 'backchannels' && trace.category) {
    const category = `${labels[trace.category]} ${Math.round(trace.score * 100)}%`;
    const action = trace.choice ? `Модель · ${labels[trace.choice] ?? trace.choice}` : `Доречність реакції ${Math.round(trace.timing * 100)}%`;
    detail.append(text('p', `${action} · ${category}`));
  }
  if (group === 'speculation' && trace.cancelled_at_revision !== undefined) {
    detail.append(text('p', `Ревізія ${trace.revision} → ${trace.cancelled_at_revision}`));
  }
  const steps = document.createElement('ol');
  steps.className = 'timeline';
  for (const { stage, ms: at, reason } of trace.steps) {
    steps.append(text('li', [ms(at), events[stage] ?? stage, reason && formatReason(reason)].filter(Boolean).join(' · ')));
  }
  detail.append(steps);
  return detail;
}

const keys = new Map();

export function drawDiagnostics(traces, empty = {}) {
  for (const group of ['responses', 'backchannels', 'speculation']) {
    const container = document.getElementById(`trace-${group}`);
    const list = traces[group].slice(-8).reverse();
    const emptyText = empty[group] ?? container.dataset.empty;
    const key = list.length ? JSON.stringify(list) : emptyText;
    if (key === keys.get(group)) continue;
    keys.set(group, key);
    if (!list.length) {
      container.textContent = emptyText;
      continue;
    }
    const open = new Map([...container.querySelectorAll('details')].map(detail => [detail.dataset.traceId, detail.open]));
    container.replaceChildren(...list.map((trace, index) => traceDetails(group, trace, open.get(String(trace.id)) ?? index === 0)));
  }
}
