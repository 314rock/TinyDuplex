import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cleanCue, wav } from '../src/audio.mjs';
import { Runtime } from '../vendor/tinytts/runtime.mjs';

const root = new URL('../', import.meta.url);
const output = new URL('.deps/replay/', root);
const wasm = new URL('vendor/tinytts/assets/tinytts-simd128.wasm', root);
const fetchNetwork = globalThis.fetch;
globalThis.fetch = async (url, options) => String(url) === wasm.href
  ? new Response(await readFile(wasm), { headers: { 'Content-Type': 'application/wasm' } })
  : fetchNetwork(url, options);

const runtime = new Runtime();
await runtime.load(new Blob([await readFile(new URL('models/tts/small.st3', root))]),
  { simd: 'simd128', urls: { simd128: wasm.href } }, () => {});

const destinations = [
  'Київ', 'Львів', 'Одеса', 'Харків', 'Чернігів', 'Полтава', 'Вінниця', 'Черкаси', 'Ужгород', 'Тернопіль',
  'Чернівці', 'Луцьк', 'Рівне', 'Житомир', 'Кропивницький', 'Суми', 'Миколаїв', 'Херсон', 'Дніпро', 'Запоріжжя',
];
const initials = ['чай', 'воду', 'каву', 'сік'];
const voices = ['F1', 'M2', 'M1'];
const cases = [];
const cache = new Map();
let sampleRate;

function speech(text, voice) {
  const key = `${voice}:${text}`;
  if (cache.has(key)) return cache.get(key);
  const result = runtime.synthesize(text, { language: 'uk', voice, steps: 5, mode: 'w4a8-asym', speed: 1.08, seed: 42 });
  sampleRate ??= result.sampleRate;
  const samples = cleanCue(result.pcm, sampleRate);
  if (samples.length < sampleRate / 5 || result.sampleRate !== sampleRate) throw new Error(`Invalid audio: ${text}`);
  cache.set(key, samples);
  return samples;
}

async function add(kind, index, parts, { checkpoints, required, forbidden, interrupt }) {
  const voice = voices[index % voices.length];
  const file = `${kind}-${String(index + 1).padStart(2, '0')}.wav`;
  const silence = ms => new Float32Array(Math.round(ms * sampleRate / 1000));
  const chunks = parts.map(part => typeof part === 'string' ? speech(part, voice) : part);
  const pcm = new Float32Array(chunks.reduce((length, chunk) => length + (typeof chunk === 'number' ? silence(chunk).length : chunk.length), 0));
  const spans = [];
  let offset = 0;
  for (const [i, chunk] of chunks.entries()) {
    const samples = typeof chunk === 'number' ? silence(chunk) : chunk;
    if (typeof parts[i] === 'string') spans.push({ text: parts[i], start_ms: offset / sampleRate * 1000, end_ms: (offset + samples.length) / sampleRate * 1000 });
    if (typeof chunk !== 'number') pcm.set(samples, offset);
    offset += samples.length;
  }
  await writeFile(new URL(file, output), Buffer.from(await wav(pcm, sampleRate).arrayBuffer()));
  cases.push({ id: file.slice(0, -4), kind, file, voice, duration_ms: pcm.length / sampleRate * 1000, speech: spans,
    checkpoints: checkpoints.map(index => ({ end_ms: spans[index].end_ms })), required, forbidden,
    ...(interrupt !== undefined && { interruption_ms: spans[interrupt].start_ms }) });
}

await mkdir(output, { recursive: true });
for (const [i, city] of destinations.entries()) {
  const wrong = destinations[(i + 7) % destinations.length];
  const drinks = initials[i % initials.length];
  const prefix = 'Повтори назву міста одним словом.';
  await add('clean', i, [240, `${prefix} ${city}.`, 4700], { checkpoints: [0], required: city });
  await add('pause', i, [240, prefix, 530 + i % 5 * 95, `${city}.`, 4700], { checkpoints: [1], required: city });
  await add('correction', i, [240, `${prefix} Я спочатку сказала ${wrong}.`, 490 + i % 5 * 105,
    `Виправлення: правильне місто — ${city}.`, 4700], { checkpoints: [1], required: city, forbidden: wrong });
  await add('unfinished', i, [240, `Я сьогодні хотіла замовити ${drinks}, але перед цим мені треба…`, 460 + i % 5 * 170,
    `${prefix} ${city}.`, 4700], { checkpoints: [1], required: city });
  await add('interruption', i, [240, `Розкажи довгу історію про місто ${wrong}, щонайменше десять речень.`, 3600 + i % 5 * 330,
    `Стоп, я передумала. ${prefix} ${city}.`, 4700], { checkpoints: [0, 1], required: city, forbidden: wrong, interrupt: 1 });
  if ((i + 1) % 5 === 0) console.log(`Prepared ${cases.length} / 100 WAV files`);
}

await writeFile(new URL('manifest.json', output), JSON.stringify({ version: 1, source: 'TinyTTS synthetic Ukrainian', sample_rate: sampleRate, cases }, null, 2));
console.log('Prepared .deps/replay/manifest.json');
