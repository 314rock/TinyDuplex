import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cleanCue, wav } from '../src/audio.mjs';
import { REACTIONS } from '../src/reactions.mjs';
import { Runtime } from '../vendor/tinytts/runtime.mjs';

const root = new URL('../', import.meta.url);
const output = new URL('audio/duplex/', root);
const wasm = new URL('vendor/tinytts/assets/tinytts-simd128.wasm', root);
const requested = process.argv.slice(2);
const voices = requested.length ? [...new Set(requested)] : ['M1'];
if (voices.some(voice => !/^[MF][1-5]$/.test(voice))) throw new Error('Choose voices M1–M5 or F1–F5.');
const fetchNetwork = globalThis.fetch;
globalThis.fetch = async (url, options) => String(url) === wasm.href
  ? new Response(await readFile(wasm), { headers: { 'Content-Type': 'application/wasm' } })
  : fetchNetwork(url, options);
const runtime = new Runtime();
await runtime.load(new Blob([await readFile(new URL('models/tts/small.st3', root))]),
  { simd: 'simd128', urls: { simd128: wasm.href } }, () => {});
await mkdir(output, { recursive: true });
const catalog = new URL('manifest.json', output);
const previous = await readFile(catalog, 'utf8').then(JSON.parse).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return [];
});
const entries = previous.filter(entry => !voices.includes(entry.voice));
const speeds = [1.07, 1.17, 1.27, 1.01, 1.20];
for (const voice of voices) {
  for (const [category, reaction] of Object.entries(REACTIONS)) {
    for (let i = 0; i < reaction.count; i++) {
      const id = `uk_${voice}_${category}_${String(i + 1).padStart(2, '0')}`;
      const file = `duplex/${id}.wav`;
      let clean, rate, duration;
      for (let attempt = 0; attempt < 5; attempt++) {
        const { pcm, sampleRate } = runtime.synthesize(reaction.text, { language: 'uk', voice, steps: 5,
          mode: 'w4a8-asym', speed: speeds[i], seed: 52 + i * 23 + attempt * 17 });
        rate = sampleRate;
        clean = cleanCue(pcm, rate);
        duration = Math.round(clean.length / rate * 1000);
        if (duration >= 90 && duration <= 2200) break;
      }
      if (duration < 90 || duration > 2200) throw new Error(`Unexpected duration for ${id}: ${duration}`);
      await writeFile(new URL(`audio/${file}`, root), Buffer.from(await wav(clean, rate).arrayBuffer()));
      entries.push({ id, file, language: 'uk', voice, category, text: reaction.text, duration_ms: duration,
        approved: false, allowsOverlap: !!reaction.overlap });
    }
  }
  console.log(`${voice}: ${entries.filter(entry => entry.voice === voice).length} clips for listening review`);
}
await writeFile(catalog, JSON.stringify(entries, null, 2) + '\n');
