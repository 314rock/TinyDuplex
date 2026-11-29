import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const root = new URL('../', import.meta.url);
const assets = JSON.parse(await readFile(new URL('models/assets.json', root)));
const hash = async path => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
};
const localWeights = 'models/tts/small.st3';
if (process.argv.includes('--download-tts')) {
  const target = new URL(localWeights, root);
  if (await hash(target).catch(() => null) !== assets.tinytts.files[localWeights]) {
    await mkdir(new URL('.', target), { recursive: true });
    const temporary = new URL(`${localWeights}.${process.pid}.part`, root);
    try {
      const response = await fetch(assets.tinytts.weightsUrl, { signal: AbortSignal.timeout(180000) });
      if (!response.ok || !response.body) throw new Error(`Hugging Face HTTP ${response.status}`);
      await pipeline(response.body, createWriteStream(temporary, { flags: 'wx' }));
      assert.equal(await hash(temporary), assets.tinytts.files[localWeights], 'TinyTTS model hash');
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }
}

for (const [name, expected] of Object.entries({ ...assets.tinyasr.files, ...assets.tinytts.files })) {
  const actual = await hash(new URL(name, root)).catch(error => {
    if (name === localWeights && error.code === 'ENOENT') return null;
    throw error;
  });
  if (actual === null) console.log(`${name} will load on demand, or run with --download-tts`);
  else { assert.equal(actual, expected, name); console.log(`OK ${name}`); }
}
