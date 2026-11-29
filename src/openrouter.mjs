const api = 'https://openrouter.ai/api/';
const probability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

export function normalizeApiKey(value) {
  const key = value.trim();
  if (key && !/^[A-Za-z0-9._~+/-]+=*$/.test(key)) {
    throw new Error('Вставте повний ключ OpenRouter без пробілів, лапок, «Bearer» і сторонніх символів.');
  }
  return key;
}

export function validateAnswers(answers, questions) {
  for (const [name, question] of Object.entries(questions)) {
    const answer = answers?.[name];
    if (answer?.type === 'noul' && question.type === 'noul' && probability(answer.noul)) continue;
    if (answer?.type === 'choice' && question.type === 'choice' && Object.hasOwn(question.criteria, answer.choice)) {
      const scores = Object.keys(question.criteria).map(key => answer.probabilities?.[key]);
      if (scores.every(probability) && Math.abs(scores.reduce((a, b) => a + b, 0) - 1) <= 0.035) continue;
    }
    throw new Error(`Некоректна відповідь Decisions (${name})`);
  }
  return answers;
}

async function post(path, key, body, signal) {
  const token = normalizeApiKey(key ?? '');
  if (!token) throw new Error('Введіть ключ OpenRouter у налаштуваннях.');
  const response = await fetch(api + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  if (response.status === 401) {
    const service = path === 'alpha/decisions' ? 'Decisions' : 'розмовної моделі';
    throw new Error(`OpenRouter відхилив авторизацію для ${service} (401). Перевірте чинність і повноту ключа.`);
  }
  if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}`);
  return response;
}

export async function decide({ key, model, state, questions, signal, deadline = 900 }) {
  const abort = new AbortController();
  const forward = () => abort.abort(signal.reason);
  signal?.addEventListener('abort', forward, { once: true });
  if (signal?.aborted) forward();
  const timer = setTimeout(() => abort.abort(new DOMException('Decisions: час очікування вичерпано', 'TimeoutError')), deadline);
  const start = performance.now();
  try {
    const response = await post('alpha/decisions', key, { model, state, questions }, abort.signal);
    const body = await response.json();
    return { answers: validateAnswers(body.answers, questions), usage: body.usage, ms: performance.now() - start };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
}

export async function* sse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lines = [];
  let dataSize = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += '\n\n';
      let boundary;
      while ((boundary = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, boundary).replace(/\r$/, '');
        buffer = buffer.slice(boundary + 1);
        if (!line && lines.length) {
          const message = lines.join('\n');
          lines = [];
          dataSize = 0;
          yield message;
        }
        if (line.startsWith('data:')) {
          const data = line.slice(5).replace(/^ /, '');
          dataSize += data.length;
          if (dataSize > 262144) throw new Error('Завелика подія SSE');
          lines.push(data);
        }
      }
      if (buffer.length > 262144) throw new Error('Завеликий рядок SSE');
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export async function* streamReply({ key, model, messages, signal, onUsage }) {
  const response = await post('v1/chat/completions', key,
    { model, messages, stream: true, max_tokens: 220, stream_options: { include_usage: true } }, signal);
  if (!response.body) throw new Error('Потік відповіді LLM недоступний');
  let completed = false;
  for await (const line of sse(response.body)) {
    if (line === '[DONE]') return;
    const event = JSON.parse(line);
    if (event.error || event.choices?.[0]?.finish_reason === 'error') throw new Error('OpenRouter перервав потік LLM');
    if (event.usage) onUsage(event.usage);
    const choice = event.choices?.[0];
    if (choice?.finish_reason) completed = true;
    if (typeof choice?.delta?.content === 'string') yield choice.delta.content;
  }
  if (!completed) throw new Error('Потік LLM завершився достроково');
}
