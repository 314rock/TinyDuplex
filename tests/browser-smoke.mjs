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
const checkDuplexReplay = process.argv.includes('--duplex-replay');
const checkReplay = process.argv.includes('--replay') || checkDuplexReplay;
const checkDuplex = process.argv.includes('--duplex');
const duplexOnly = process.argv.includes('--duplex-only');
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
  if (!duplexOnly) {
  const screenshot = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path('reports/desktop.local.png'), Buffer.from(screenshot.data, 'base64'));
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.ok(await evaluate('document.documentElement.scrollWidth <= 390'));
  const mobile = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path('reports/mobile.local.png'), Buffer.from(mobile.data, 'base64'));
  await send('Emulation.clearDeviceMetricsOverride');
  await evaluate(`document.querySelector('#key').value = 'sk-or-v1-…'; document.querySelector('#start').click()`);
  assert.ok(await evaluate(`document.querySelector('#action').textContent.includes('Вставте повний ключ OpenRouter') &&
    document.querySelector('#key').validity.customError && document.querySelector('#stop').disabled`));
  await evaluate(`document.querySelector('#bench-cloud').click()`);
  assert.ok(await evaluate(`document.querySelector('#bench-result').textContent.includes('Вставте повний ключ OpenRouter')`));
  await evaluate(`document.querySelector('#key').value = ''; document.querySelector('#key').dispatchEvent(new Event('input'))`);
  await evaluate(`document.querySelector('#bench-local').click()`);
  assert.ok(await until(() => evaluate(`document.querySelector('#bench-result').textContent.includes('108/108')`)));
  await evaluate(`document.querySelector('#mode').value = 'B'; document.querySelector('#duplex-profile').value = 'A'; document.querySelector('#pace').value = ${JSON.stringify(pace)}; document.querySelector('#start').click()`);
  await sleep(22000);
  const outcome = await observed();
  console.log(JSON.stringify({ pace, outcome, errors }, null, 2));
  await writeFile(path(`reports/browser-${pace}.local.json`), JSON.stringify({ fixtureGap, pace, outcome, errors }, null, 2));
  assert.deepEqual(errors, []);
  assert.ok(outcome.log.match(/Києва|подорож/i), 'Expected real Ukrainian ASR transcript');
  assert.ok(outcome.timeline.includes('playback · first schedule'), 'Expected actual TinyTTS playback scheduling');
  assert.ok(outcome.timeline.includes('interruption · interruption'), 'Expected local overlap confirmation');
  assert.ok(outcome.log.match(/деталь|поїзд/i), 'Expected recognition of the overlapping Ukrainian utterance');
  assert.ok(await evaluate(`document.querySelector('#trace-responses').textContent.includes('Початок синтезу WASM')`));
  const captureExport = (format) => evaluate(`(async () => {
    const originalCreate = URL.createObjectURL;
    let saved;
    URL.createObjectURL = blob => { saved = blob.text(); return originalCreate.call(URL, blob); };
    try { document.querySelector('#export-${format}').click(); return await saved; }
    finally { URL.createObjectURL = originalCreate; }
  })()`);
  const exported = JSON.parse(await captureExport('json'));
  const responses = exported.live.traces.responses.filter(trace => trace.marks.audio_scheduled !== undefined);
  assert.equal(responses.length, 2);
  for (const { marks } of responses) {
    const ordered = ['generation_start', 'first_text', 'phrase_ready', 'wasm_start', 'wasm_end', 'first_pcm', 'audio_scheduled'];
    assert.ok(ordered.every((stage, i) => Number.isFinite(marks[stage]) && (!i || marks[stage] >= marks[ordered[i - 1]])));
    assert.ok(marks.audio_scheduled >= marks.turn_allowed);
  }
  await evaluate(`document.querySelector('#mute').click()`);
  assert.equal(await evaluate(`document.querySelector('#mute').getAttribute('aria-pressed')`), 'true');
  await evaluate(`document.querySelector('#stop').click()`);
  assert.equal(await evaluate(`document.querySelector('#start').disabled`), false);
  assert.ok(await evaluate(`document.querySelector('#trace-responses').textContent.includes('Web Audio: заплановано')`));
  const csv = await captureExport('csv');
  assert.ok(csv.includes('"session_time_ms","turn","revision"'));
  assert.ok(csv.includes('"wasm_start"') && csv.includes('"audio_scheduled"'));
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.ok(await evaluate(`(() => { const metrics = document.querySelector('#metrics'); return metrics.scrollWidth <= metrics.clientWidth; })()`));
  await send('Emulation.clearDeviceMetricsOverride');

  await evaluate(`document.querySelector('#mode').value = 'D'; document.querySelector('#start').click()`);
  assert.equal(await evaluate(`document.querySelector('#session-mode').textContent`), 'D');
  assert.equal(await evaluate(`document.querySelector('#session-decisions').textContent`), 'Потрібен ключ OpenRouter');
  await evaluate(`document.querySelector('#stop').click()`);
  await send('Page.reload');
  await until(() => evaluate(`document.querySelectorAll('#wave i').length === 53`));
  await evaluate(`(() => {
    const localFetch = window.fetch;
    window.fetch = (url, options) => {
      if (String(url) === 'https://openrouter.ai/api/alpha/decisions') {
        const request = JSON.parse(options.body);
        const labels = Object.keys(request.questions.backchannel_type?.criteria ?? {});
        const answers = {
          backchannel_type: { type: 'choice', choice: 'neutral_mhm', probabilities: {
            ...Object.fromEntries(labels.map(label => [label, label === 'neutral_mhm' ? .8 : .2 / (labels.length - 1)])) } },
          turn_complete: { type: 'noul', noul: .2 }, backchannel_appropriate: { type: 'noul', noul: window.mockReactionTiming ?? .2 },
          sensitive_context: { type: 'noul', noul: .2 },
          take_turn: { type: 'noul', noul: .2 }, backchannel_upcoming: { type: 'noul', noul: .2 },
          user_backchannel: { type: 'noul', noul: .1 }, interruption_intent: { type: 'noul', noul: .9 },
          speculation_ready: { type: 'noul', noul: .95 }, response_still_valid: { type: 'noul', noul: .95 },
          interruption_type: { type: 'choice', choice: 'interruption', probabilities: {
            interruption: .9, acknowledgment: .03, noise_or_echo: .03, uncertain: .04 } },
        };
        return Promise.resolve(Response.json({ answers: Object.fromEntries(Object.keys(request.questions).map(name => [name, answers[name]])) }));
      }
      if (String(url) === 'https://openrouter.ai/api/v1/chat/completions') {
        const request = JSON.parse(options.body);
        if (request.model !== 'google/gemini-3.1-flash-lite' || !request.messages.at(-1)?.content) {
          throw new Error('The Gemini request must include the model and final ASR turn');
        }
        const events = [
          { choices: [{ delta: { content: 'Усе добре. Дякую, що запитав.' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ];
        const newline = String.fromCharCode(10);
        const body = events.map(event => 'data: ' + JSON.stringify(event) + newline + newline)
          .concat('data: [DONE]' + newline + newline).join('');
        return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
      }
      if (String(url).startsWith('https://openrouter.ai/')) throw new Error('Unexpected cloud request in diagnostics test');
      return localFetch(url, options);
    };
    document.querySelector('#mode').value = 'D';
    document.querySelector('#duplex-profile').value = 'A';
    document.querySelector('#key').value = 'sk-or-v1-synthetic-test';
    document.querySelector('#start').click();
  })()`);
  assert.equal(await evaluate(`document.querySelector('#session-decisions').textContent`), 'typesafe/jev-1.14');
  await until(() => evaluate(`document.querySelector('#trace-backchannels').textContent.includes('Модель не рекомендує реакцію')`));
  await until(() => evaluate(`document.querySelector('#trace-responses').textContent.includes('Заплановано у Web Audio')`));
  const cloudExport = JSON.parse(await captureExport('json'));
  assert.ok(cloudExport.live.traces.responses.some(trace => trace.source === 'llm' &&
    trace.turn_reason === 'Локальний дозвіл після тривалої паузи' && Number.isFinite(trace.marks.audio_scheduled)));
  await evaluate(`document.querySelector('#stop').click()`);
  assert.equal(await evaluate(`document.querySelector('#session-mode').textContent`), 'D');
  assert.equal(await evaluate(`document.querySelector('#session-decisions').textContent`), 'typesafe/jev-1.14');
  assert.equal(await evaluate(`document.querySelector('#key').value.length`), 0);
  if (checkReplay) {
    await evaluate(`(() => {
      document.querySelector('#key').value = 'sk-or-v1-synthetic-test';
      document.querySelector('#eou').value = '0.99';
      document.querySelector('#replay-modes').value = ${JSON.stringify(checkDuplexReplay ? 'duplex:ABCDEF' : 'ABCDE')};
      window.mockReactionTiming = .95;
      const limit = document.querySelector('#replay-limit');
      limit.add(new Option('1', '1'));
      limit.value = '1';
      document.querySelector('#replay-start').click();
    })()`);
    await until(() => evaluate(`document.querySelector('#replay-stop').disabled`), 100000);
    const report = JSON.parse(await captureExport('json')).speech_replay;
    assert.deepEqual(report.runs.map(run => run.mode), [...(checkDuplexReplay ? 'ABCDEF' : 'ABCDE')]);
    for (const run of report.runs) {
      assert.equal(run.rows[0].id, 'clean-01');
      assert.ok(run.summary.scheduled, `Expected response audio in strategy ${run.mode}`);
      assert.equal(run.rows[0].errors.length, 0);
    }
    assert.equal(report.runs[0].summary.counts.speculative_started, undefined);
    assert.ok(report.runs[checkDuplexReplay ? 3 : 1].summary.counts.speculative_started > 0);
    assert.ok(report.runs[checkDuplexReplay ? 4 : 3].rows[0].speculation.some(trace => trace.steps.some(step => step.stage === 'prefetch_started')));
    assert.ok(report.runs.some(run => run.rows[0].backchannels.some(trace =>
      trace.steps.some(step => step.reason === 'SENSITIVE_CONTEXT'))));
    await writeFile(path(checkDuplexReplay ? 'reports/duplex-replay-smoke.local.json' : 'reports/replay-smoke.local.json'), JSON.stringify(report, null, 2));
    console.log(`Replayed clean-01.wav through ${checkDuplexReplay ? 'A–F' : 'A–E'} using mocked OpenRouter responses`);
    const cueSteps = await evaluate(`(async () => {
      const { Duplex } = await import('./src/duplex.mjs');
      const context = new AudioContext();
      const asset = await fetch('./audio/uk/uk_neutral_mhm_2_1.wav');
      const buffer = await context.decodeAudioData(await asset.arrayBuffer());
      const duplex = new Duplex({ language: 'uk', mode: 'D', pace: 'responsive', eou: .99, vad: .012, cooldown: 5000, key: 'fixture' },
        { update() {}, error: message => { throw new Error(message); }, cue: () => ({ id: 'uk_neutral_mhm_2_1', buffer }) });
      try {
        await duplex.start({ replayContext: context });
        const now = performance.now();
        const trace = duplex.metrics.trace('backchannels', { recommended: true });
        duplex.utteranceStart = now - 2700;
        duplex.pauseAt = now - 390;
        duplex.decisionAt = now;
        duplex.transcript.draft = 'І тут я ще хотіла додати одну деталь';
        duplex.transcript.changedAt = now - 170;
        duplex.lastDecision = { at: now, trace, answers: {
          turn_complete: { noul: .2 }, backchannel_appropriate: { noul: .95 }, sensitive_context: { noul: .01 },
          backchannel_type: { choice: 'neutral_mhm', probabilities: { neutral_mhm: .9, attentive_ack: .05, invite_continue: .05 } },
        } };
        duplex.tick();
        await new Promise(resolve => setTimeout(resolve, 500));
        return trace.steps.map(step => step.stage);
      } finally { duplex.stop(); await context.close(); }
    })()`);
    assert.deepEqual(cueSteps, ['permitted', 'scheduled', 'played']);
    console.log('Played the bundled Ukrainian «угу» through Web Audio with a mock permission signal');
  }
  }
  if (checkDuplex || duplexOnly) {
    const stopWav = Buffer.from(await wav(second.pcm, second.sampleRate).arrayBuffer()).toString('base64');
    const result = await evaluate(`(async () => {
      const { Duplex } = await import('./src/duplex.mjs');
      const context = new AudioContext();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const issues = [];
      const data = await fetch('./audio/uk/uk_neutral_mhm_2_1.wav').then(response => response.arrayBuffer());
      const buffer = await context.decodeAudioData(data);
      const command = await context.decodeAudioData(Uint8Array.from(atob(${JSON.stringify(stopWav)}), char => char.charCodeAt(0)).buffer);
      const duplex = new Duplex({ language: 'uk', mode: 'D', duplexProfile: 'F', voice: 'M1', pace: 'responsive',
        eou: .62, vad: .012, asrQueueMs: 1600, cooldown: 3500 }, { update() {}, error: message => issues.push(message),
        cue: () => ({ id: 'uk_neutral_mhm_2_1', buffer, allowsOverlap: true }) });
      try {
        await duplex.start({ replayContext: context });
        const delay = context.createDelay(.3);
        delay.delayTime.value = .058;
        const reflection = context.createGain();
        reflection.gain.value = .55;
        duplex.mix.connect(delay).connect(reflection).connect(duplex.capture);
        duplex.transcript.draft = 'Сьогодні гарна погода. Можемо спокійно завершити цю розмову.';
        duplex.commit('Echo fixture');
        const clipDeadline = performance.now() + 8000;
        while (!duplex.reply?.started && performance.now() < clipDeadline) await sleep(50);
        const simultaneous = duplex.duplexState();
        await sleep(2800);
        const report = structuredClone(duplex.metrics.report());
        const echoHistory = duplex.history.slice();
        reflection.disconnect();
        duplex.clear();
        const silence = context.createConstantSource();
        silence.offset.value = 0;
        silence.connect(duplex.capture);
        silence.start();
        await sleep(250);
        duplex.clear();
        const now = performance.now();
        const trace = duplex.metrics.trace('backchannels', {});
        duplex.utteranceStart = now - 2700;
        duplex.pauseAt = now - 390;
        duplex.transcript.draft = 'І тут я ще хотіла додати одну деталь';
        duplex.transcript.changedAt = now - 170;
        duplex.backchannels.offer(duplex.state(now), {
          backchannel_appropriate: { noul: .95 }, backchannel_upcoming: { noul: .88 }, sensitive_context: { noul: .01 },
          backchannel_type: { choice: 'neutral_mhm', probabilities: { neutral_mhm: .9 } },
        }, trace, now);
        const before = duplex.metrics.counts.asr_input_frames;
        duplex.tick();
        await sleep(520);
        const reaction = { steps: trace.steps, inputFramesDuringReaction: duplex.metrics.counts.asr_input_frames - before,
          schedule: duplex.metrics.report().latency.backchannel_to_schedule_ms };
        const feed = audio => {
          const source = context.createBufferSource();
          source.buffer = audio;
          source.connect(duplex.capture);
          source.onended = () => source.disconnect();
          source.start(context.currentTime + .05);
        };
        duplex.clear();
        duplex.transcript.draft = 'Сьогодні гарна погода. Можемо спокійно завершити цю розмову. Є ще кілька важливих речей, які я хотіла розповісти.';
        duplex.commit('Overlap fixture');
        const until = performance.now() + 8000;
        while (!duplex.reply?.started && performance.now() < until) await sleep(50);
        const activeReply = duplex.reply;
        await sleep(180);
        feed(buffer);
        await sleep(1050);
        const continued = !!activeReply?.started && duplex.reply === activeReply && !activeReply.cancelledAt;
        feed(command);
        const stopDeadline = performance.now() + 3200;
        while (!(duplex.metrics.counts.overlap_interruption > 0) && performance.now() < stopDeadline) await sleep(50);
        return { simultaneous, issues, report, echoHistory, reaction, overlap: {
          continued, interruption: duplex.metrics.counts.overlap_interruption ?? 0,
          endedReply: !!activeReply?.cancelledAt,
          report: structuredClone(duplex.metrics.report()),
        } };
      } finally { duplex.stop(); await context.close(); }
    })()`);
    await writeFile(path('reports/duplex-echo.local.json'), JSON.stringify(result, null, 2));
    assert.deepEqual(result.issues, []);
    assert.equal(result.simultaneous.input.asrActive, true);
    assert.equal(result.simultaneous.output.assistantSpeaking, true);
    assert.ok(result.report.counts.echo_candidate_windows > 0);
    assert.equal(result.report.counts.overlap_interruption ?? 0, 0);
    assert.equal(result.echoHistory.filter(turn => turn.role === 'user').length, 1);
    assert.ok(result.reaction.steps.some(step => step.stage === 'played'));
    assert.ok(result.reaction.inputFramesDuringReaction > 5);
    assert.equal(result.overlap.continued, true, 'Expected the actual WAV «угу» to leave substantive playback active');
    assert.ok(result.overlap.interruption > 0 && result.overlap.endedReply, 'Expected the spoken stop fixture to cancel the active reply');
    console.log('Profile F kept ASR active during playback and detected delayed digital echo');
  }
  assert.deepEqual(errors, []);
} finally {
  ws?.close();
  chrome?.kill();
  server.kill();
}
