import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Runtime } from '../vendor/tinytts/runtime.mjs';
import { wav } from '../src/audio.mjs';

const root = new URL('../', import.meta.url);
const path = (file) => fileURLToPath(new URL(file, root));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const baseFetch = globalThis.fetch;
const wasm = new URL('../vendor/tinytts/assets/tinytts-simd128.wasm', import.meta.url);
const browser = process.argv[2] ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const fixtureGap = Number(process.argv[3] ?? 3.4);
const pace = process.argv[4] ?? 'responsive';
assert.ok(['balanced', 'responsive'].includes(pace));
const temporary = `.deps/browser-${Date.now()}/`;
await mkdir(path(temporary), { recursive: true });

globalThis.fetch = async (url, options) => String(url) === wasm.href
  ? new Response(await readFile(wasm), { headers: { 'Content-Type': 'application/wasm' } }) : baseFetch(url, options);
const tts = new Runtime();
await tts.load(new Blob([await readFile(path('models/tts/small.st3'))]), { simd: 'simd128', urls: { simd128: wasm.href } }, () => {});
const first = tts.synthesize('Привіт. Сьогодні я хочу розповісти тобі про свою подорож до Києва.', { language: 'uk', voice: 'F1', steps: 5, mode: 'w4a8-asym' });
const second = tts.synthesize('Стоп! Додам одну важливу деталь про поїзд.', { language: 'uk', voice: 'F1', steps: 5, mode: 'w4a8-asym' });
const rate = first.sampleRate;
const pause = Math.round(rate * fixtureGap);
const signal = new Float32Array(rate + first.pcm.length + pause + second.pcm.length + rate * 14);
signal.set(first.pcm, rate);
signal.set(second.pcm, rate + first.pcm.length + pause);
const mic = path(`${temporary}fake-microphone.wav`);
await writeFile(mic, Buffer.from(await wav(signal, rate).arrayBuffer()));
console.log(JSON.stringify({ fixtureGap, firstSeconds: first.duration, secondSeconds: second.duration }));

async function until(fn, timeout = 18000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await fn().catch(() => null);
    if (result) return result;
    await sleep(150);
  }
  throw new Error('Timed out waiting for a browser assertion');
}

const server = spawn(process.execPath, [path('tools/serve.mjs'), '0'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
let chrome, ws;
try {
  const base = await new Promise((resolve, reject) => {
    server.stdout.once('data', data => resolve(String(data).trim().split(' ').at(-1) + '/'));
    server.once('exit', code => reject(new Error(`Static server exited: ${code}`)));
    server.once('error', reject);
  });
  const readiness = await baseFetch(base);
  assert.equal(readiness.status, 200);
  chrome = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${path(temporary)}`,
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}%noloop`,
    '--window-size=1320,1060', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const port = await until(async () => (await readFile(path(`${temporary}DevToolsActivePort`), 'utf8')).split('\n')[0], 9500);
  const targets = await baseFetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
  ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map(), errors = [];
  ws.onmessage = ({ data }) => {
    const event = JSON.parse(data), handler = pending.get(event.id);
    if (handler) {
      pending.delete(event.id);
      if (event.error) handler.reject(event.error);
      else handler.resolve(event.result);
    }
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const observed = () => evaluate(`({alert: document.querySelector('#action').textContent,
    mic: document.querySelector('#mic-badge').textContent, log: document.querySelector('#history').innerText,
    partial: document.querySelector('#partial').textContent, timeline: [...document.querySelectorAll('#timeline li')].map(li => li.textContent).join(String.fromCharCode(10)),
    signals: document.querySelector('#signals').innerText, metrics: document.querySelector('#metrics').innerText})`);
  await send('Runtime.enable');
  await send('Page.navigate', { url: base });
  await until(() => evaluate(`!!document.querySelector('#start') && document.querySelectorAll('#wave i').length === 53`));
  const screenshot = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path('reports/desktop.local.png'), Buffer.from(screenshot.data, 'base64'));
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.ok(await evaluate('document.documentElement.scrollWidth <= 390'));
  const mobile = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path('reports/mobile.local.png'), Buffer.from(mobile.data, 'base64'));
  await send('Emulation.clearDeviceMetricsOverride');
  await evaluate(`document.querySelector('#bench-local').click()`);
  assert.ok(await until(() => evaluate(`document.querySelector('#bench-result').textContent.includes('108/108')`)));
  await evaluate(`document.querySelector('#mode').value = 'B'; document.querySelector('#pace').value = ${JSON.stringify(pace)}; document.querySelector('#start').click()`);
  await sleep(22000);
  const outcome = await observed();
  console.log(JSON.stringify({ pace, outcome, errors }, null, 2));
  await writeFile(path(`reports/browser-${pace}.local.json`), JSON.stringify({ fixtureGap, pace, outcome, errors }, null, 2));
  assert.deepEqual(errors, []);
  assert.ok(outcome.log.match(/Києва|подорож/i), 'Expected real Ukrainian ASR transcript');
  assert.ok(outcome.timeline.includes('playback · first schedule'), 'Expected actual TinyTTS playback scheduling');
  assert.ok(outcome.timeline.includes('interruption · interruption'), 'Expected local overlap confirmation');
  assert.ok(outcome.log.match(/деталь|поїзд/i), 'Expected recognition of the overlapping Ukrainian utterance');
  await evaluate(`document.querySelector('#mute').click()`);
  assert.equal(await evaluate(`document.querySelector('#mute').getAttribute('aria-pressed')`), 'true');
  await evaluate(`document.querySelector('#stop').click()`);
  assert.equal(await evaluate(`document.querySelector('#start').disabled`), false);
} finally {
  ws?.close();
  chrome?.kill();
  server.kill();
}
