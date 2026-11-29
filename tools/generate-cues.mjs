import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { Runtime } from '../vendor/tinytts/runtime.mjs';
import { cleanCue, wav } from '../src/audio.mjs';

const root = new URL('../', import.meta.url);
const wasm = new URL('vendor/tinytts/assets/tinytts-simd128.wasm', root);
const existingFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => String(url) === wasm.href
  ? new Response(await readFile(wasm), { headers: { 'Content-Type': 'application/wasm' } })
  : existingFetch(url, options);

const phrases = {
  uk: { neutral_mhm: ['М-м.', 'Угу.'], attentive_ack: ['Я слухаю.'], invite_continue: ['Продовжуй.'] },
  en: { neutral_mhm: ['Mm-hm.', 'Mhm.'], attentive_ack: ["I'm listening."], invite_continue: ['Go on.'] },
  ru: { neutral_mhm: ['М-м.', 'Угу.'], attentive_ack: ['Я слушаю.'], invite_continue: ['Продолжай.'] },
};
const voice = 'M1';
const runtime = new Runtime();
await runtime.load(new Blob([await readFile(new URL('models/tts/small.st3', root))]),
  { simd: 'simd128', urls: { simd128: wasm.href } }, () => {});
const manifest = [];
for (const [language, categories] of Object.entries(phrases)) {
  await mkdir(new URL(`audio/${language}/`, root), { recursive: true });
  for (const [category, texts] of Object.entries(categories)) {
    for (const [index, text] of texts.entries()) {
      for (const variant of [0, 1, 2]) {
        const id = `${language}_${category}_${index + 1}_${variant + 1}`;
        const file = `${language}/${id}.wav`;
        let clean, sampleRate;
        for (let attempt = 0; attempt < 4; attempt++) {
          const result = runtime.synthesize(text, { language, voice, steps: 5, mode: 'w4a8-asym',
            speed: [1.03, 1.13, 1.23][variant], seed: 42 + variant + attempt * 17 });
          sampleRate = result.sampleRate;
          clean = cleanCue(result.pcm, sampleRate);
          if (clean.length >= sampleRate * 0.08) break;
        }
        const duration_ms = Math.round(clean.length / sampleRate * 1000);
        if (duration_ms < 80 || duration_ms > 2500) throw new Error(`Unexpected cue duration for ${id}: ${duration_ms}`);
        await writeFile(new URL(`audio/${file}`, root), Buffer.from(await wav(clean, sampleRate).arrayBuffer()));
        manifest.push({ id, file, language, voice, category, text, duration_ms,
          approved: category === 'neutral_mhm' && index === 1 && variant === 0 });
      }
    }
  }
}
await writeFile(new URL('audio/manifest.json', root), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Wrote ${manifest.length} TinyTTS WAV cues.`);
