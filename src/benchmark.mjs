import { ACTIONS, fuse, LEGACY_TURN_QUESTIONS, TURN_QUESTIONS } from './conversation.mjs';
import { percentile } from './metrics.mjs';
import { decide } from './openrouter.mjs';

const examples = {
  uk: {
    take_turn: ['Скільки хвилин варити яйця?', 'Допоможи скласти список покупок.', 'Що означає це слово?', 'Коли найкраще посадити м’яту?', 'Чим можна замінити лимон?', 'Розкажи коротку історію про кішку.', 'Чому небо блакитне?', 'Я маю план. Як ти його оцінюєш?', 'Точніше, мені потрібен квиток на суботу. Де шукати?', 'Я розглядаю два варіанти. Який обрати?', 'На цьому все. Що порадиш?', 'Як би ти це сказав англійською?'],
    hold: ['Я спочатку хотіла…', 'Так от, коли ми прийшли…', 'Не в п’ятницю, а…', 'Хвилинку, я підбираю слово…', 'Мені треба подумати…', 'Там були двоє, один із них…', 'Якщо в мене вийде…', 'Я бачу, що…', 'Дай мені секунду подумати.', 'Поки я відкрию нотатки…', 'Ні, переформулюю…', 'У мене є одне питання, зараз…'],
    neutral_mhm: ['Ми сіли в потяг, і далі було цікавіше…', 'Я почала з плану, і тут…', 'На той момент я вже чекала годину…'],
    attentive_ack: ['Тож перший етап уже позаду. Тепер розповім про другий.', 'Зрештою ми знайшли місце. Але попереду найцікавіше.', 'Результат тоді мене здивував. Є ще одна деталь.'],
    invite_continue: ['Я трохи ніяковію. Можна я розповім далі?', 'Я не певна, чи варто продовжувати, хоча є ще дещо.', 'Мені зручніше, якщо ти просто слухатимеш. Я ще не закінчила.'],
    active: ['І по дорозі ми ще планували', 'Коли я раптом побачила', 'Ми повернули ліворуч'],
  },
  en: {
    take_turn: ['How long should I boil eggs?', 'Help me make a shopping list.', 'What does that word mean?', 'When should I plant mint?', 'What can I use instead of lemon?', 'Tell me a short story about a cat.', 'Why is the sky blue?', 'I have a plan. What do you think?', 'I meant a ticket for Saturday. Where should I look?', 'Which of the two options should I choose?', 'That is everything. What do you suggest?', 'How would you say that in Ukrainian?'],
    hold: ['First I wanted to…', 'So when we got there…', 'Not Friday, actually…', 'One second, I’m looking for the word…', 'Let me think for a moment…', 'There were two people and one of them…', 'If I manage to…', 'I can see that…', 'Give me a second to think.', 'While I open my notes…', 'No, let me rephrase that…', 'I have a question, just a second…'],
    neutral_mhm: ['We got on the train and things got more interesting…', 'I started with the plan and then…', 'At that point I had been waiting for an hour…'],
    attentive_ack: ['So the first stage is over. Now I’ll tell you about the second.', 'We finally found the spot. The best part is coming.', 'The result surprised me. There is another detail.'],
    invite_continue: ['I feel a bit awkward. Is it okay if I keep going?', 'I’m not sure I should continue, but there is more.', 'It’s easier if you just listen. I haven’t finished yet.'],
    active: ['And on the way we were planning', 'When I suddenly saw', 'We turned left'],
  },
  ru: {
    take_turn: ['Сколько минут варить яйца?', 'Помоги составить список покупок.', 'Что означает это слово?', 'Когда лучше посадить мяту?', 'Чем можно заменить лимон?', 'Расскажи короткую историю про кошку.', 'Почему небо голубое?', 'Я составила план. Что ты думаешь?', 'Точнее, мне нужен билет на субботу. Где искать?', 'Какой из двух вариантов выбрать?', 'На этом всё. Что посоветуешь?', 'Как бы ты сказал это по-украински?'],
    hold: ['Я сначала хотела…', 'Когда мы туда пришли…', 'Не в пятницу, а…', 'Минуту, подбираю слово…', 'Мне надо подумать…', 'Там было двое, один из них…', 'Если у меня получится…', 'Я вижу, что…', 'Дай мне секунду подумать.', 'Пока я открою записи…', 'Нет, я переформулирую…', 'У меня есть один вопрос, сейчас…'],
    neutral_mhm: ['Мы сели в поезд, и дальше стало интереснее…', 'Я начала с плана, и тут…', 'К тому моменту я ждала уже час…'],
    attentive_ack: ['Так закончился первый этап. Теперь расскажу про второй.', 'Наконец мы нашли место. Но самое интересное впереди.', 'Результат меня удивил. Есть ещё одна деталь.'],
    invite_continue: ['Мне немного неловко. Можно я продолжу?', 'Я не уверена, стоит ли продолжать, хотя есть ещё кое-что.', 'Мне проще, если ты просто послушаешь. Я ещё не закончила.'],
    active: ['По дороге мы ещё планировали', 'Когда я вдруг увидела', 'Мы повернули налево'],
  },
};

export const scenarios = Object.entries(examples).flatMap(([language, groups]) => Object.entries(groups).flatMap(([action, texts]) =>
  texts.map((current_utterance, i) => {
    const speech_active = action === 'active';
    const complete = action === 'take_turn';
    const pause_ms = speech_active ? null : (complete ? 1000 : 490) + (i % 4) * 105;
    return { id: `${language}_${action}_${i + 1}`, expected: speech_active ? 'hold' : action, state: {
      language, current_utterance, speech_active, pause_ms, eou_probability: speech_active ? null : complete ? 0.81 : 0.21,
      eou_age_ms: speech_active ? null : 150, assistant_speaking: false, speech_duration_ms: 1800 + i * 260,
      transcript_stable_ms: speech_active ? 35 : 230, recent_context: [],
    } };
  })));

function summarize(rows) {
  const ok = rows.filter(row => row.actual);
  const divide = (a, b) => b ? a / b : 0;
  const actions = Object.keys(ACTIONS);
  const per_action = Object.fromEntries(actions.map(action => {
    const tp = ok.filter(row => row.actual === action && row.expected === action).length;
    const precision = divide(tp, ok.filter(row => row.actual === action).length);
    const recall = divide(tp, ok.filter(row => row.expected === action).length);
    return [action, { precision, recall, f1: divide(2 * precision * recall, precision + recall) }];
  }));
  const scores = ok.filter(row => row.probabilities);
  const brier = scores.reduce((sum, row) => sum + actions.reduce((s, key) =>
    s + (row.probabilities[key] - Number(key === row.expected)) ** 2, 0), 0);
  const buckets = Array.from({ length: 10 }, () => ({ count: 0, correct: 0, confident: 0 }));
  for (const row of scores) {
    const confidence = row.probabilities[row.actual];
    const bin = buckets[Math.min(9, Math.floor(confidence * 10))];
    bin.count++;
    bin.correct += Number(row.actual === row.expected);
    bin.confident += confidence;
  }
  const cost = ok.filter(row => Number.isFinite(row.cost));
  const times = ok.map(row => row.ms);
  const by_language = Object.fromEntries(Object.keys(examples).map(language => {
    const subset = ok.filter(row => row.language === language);
    return [language, { n: subset.length, accuracy: subset.length ? divide(subset.filter(row => row.actual === row.expected).length, subset.length) : null }];
  }));
  return { cases: rows.length, answered: ok.length, accuracy: ok.length ? divide(ok.filter(row => row.actual === row.expected).length, ok.length) : null,
    macro_f1: ok.length ? divide(Object.values(per_action).reduce((sum, row) => sum + row.f1, 0), actions.length) : null,
    per_action, by_language, brier: scores.length ? brier / scores.length : null,
    calibration_error: scores.length ? buckets.reduce((sum, bin) => sum + Math.abs(bin.correct - bin.confident), 0) / scores.length : null,
    latency_ms: { p50: percentile(times, 0.5), p95: percentile(times, 0.95) },
    timeout_rate: divide(rows.filter(row => row.error === 'TimeoutError').length, rows.length),
    invalid_rate: divide(rows.filter(row => row.error === 'invalid').length, rows.length),
    api_error_rate: divide(rows.filter(row => row.error === 'network_or_http').length, rows.length),
    cost_for_1000_usd: cost.length ? cost.reduce((sum, row) => sum + row.cost, 0) * 1000 / cost.length : null,
    cost_observations: cost.length };
}

export async function benchmark(models, { settings, signal, progress }) {
  const runs = [];
  const total = models.length * scenarios.length;
  let done = 0;
  const questions = settings.decisionSchema === 'legacy' ? LEGACY_TURN_QUESTIONS : TURN_QUESTIONS;
  for (const model of models) {
    const rows = [];
    for (const { id, state, expected } of scenarios) {
      if (signal.aborted) break;
      const row = { id, language: state.language, expected };
      try {
        if (model) {
          const { answers, ms, usage } = await decide({ key: settings.key, model, state, questions, signal });
          const fused = fuse(state, answers, settings, { mode: 'D', canCue: true }).action;
          Object.assign(row, { actual: answers.next_action?.choice ?? fused, probabilities: answers.next_action?.probabilities ?? null,
            ms, cost: usage?.cost ?? null, fused });
        } else {
          const at = performance.now();
          const { action } = fuse(state, null, settings);
          Object.assign(row, { actual: action, ms: performance.now() - at });
        }
      } catch (error) {
        if (signal.aborted) break;
        row.error = error.name === 'TimeoutError' ? 'TimeoutError' : error.message.startsWith('Некоректна відповідь') ? 'invalid' : 'network_or_http';
      }
      rows.push(row);
      progress(++done, total, model);
    }
    runs.push({ model: model ?? 'local', summary: summarize(rows), rows });
    if (signal.aborted) break;
  }
  return { synthetic: true, interrupted: signal.aborted, decision_schema: questions === TURN_QUESTIONS ? 'independent' : 'legacy', runs };
}
