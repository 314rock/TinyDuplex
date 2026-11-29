import { cleanCue, loadSpeech, voiceOptions, wav } from './audio.mjs';
import { download } from './metrics.mjs';
import { REACTIONS } from './reactions.mjs';

const $ = id => document.getElementById(id);
const origin = new URL('../audio/', import.meta.url);
const path = id => new URL(`local/${id}.wav`, origin);
const catalog = new URL('local/manifest.json', origin);
const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;

export function studio() {
  let entries = [], ready = [], preview, previewUrl;
  const blobs = new Map();
  const presets = new Map();
  const suppressed = new Set();
  const cursor = new Map();
  const cache = Promise.resolve(globalThis.caches?.open('tinyduplex-cues-v1')).catch(() => null);
  const status = text => { $('cue-status').textContent = text; };
  const selection = () => ({ language: $('cue-language').value, voice: $('cue-voice').value, category: $('cue-category').value });
  const metadata = ({ buffer, ...entry }) => entry;
  const voices = [...$('voice').options].map(option => new Option(option.text, option.value));
  $('cue-voice').replaceChildren(...voices);
  const categorySelect = $('cue-category');
  for (const [category, reaction] of Object.entries(REACTIONS)) {
    if (![...categorySelect.options].some(option => option.value === category)) categorySelect.add(new Option(reaction.label, category));
  }

  async function getBlob(entry) {
    if (blobs.has(entry.id)) return blobs.get(entry.id);
    const response = entry.file ? await fetch(new URL(entry.file, origin)) : await (await cache)?.match(path(entry.id));
    if (!response?.ok) throw new Error('Файл реакції недоступний');
    return response.blob();
  }

  function stopPreview() {
    preview?.pause();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    preview = previewUrl = null;
  }

  function render() {
    const { language, voice } = selection();
    const list = entries.filter(entry => entry.language === language && entry.voice === voice);
    $('cue-list').replaceChildren(...list.map(entry => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = entry.text;
      const duration = document.createElement('small');
      duration.textContent = `${entry.duration_ms} мс`;
      label.append(duration);
      const controls = document.createElement('div');
      controls.className = 'controls';
      const add = (label, action) => {
        const button = document.createElement('button');
        button.textContent = label;
        button.type = 'button';
        button.onclick = () => Promise.resolve(action()).catch(error => status(error.message));
        controls.append(button);
      };
      add('Слухати', async () => {
        stopPreview();
        previewUrl = URL.createObjectURL(await getBlob(entry));
        preview = new Audio(previewUrl);
        preview.onended = stopPreview;
        await preview.play();
      });
      add(entry.approved ? 'Вимкнути' : 'Схвалити', async () => { entry.approved = !entry.approved; render(); await persist(); });
      add('WAV', async () => download(`${entry.id}.wav`, await getBlob(entry), 'audio/wav'));
      add('Видалити', async () => {
        stopPreview();
        if (presets.has(entry.id)) suppressed.add(entry.id);
        blobs.delete(entry.id);
        entries = entries.filter(item => item !== entry);
        await (await cache)?.delete(path(entry.id));
        render();
        await persist();
      });
      li.append(label, controls);
      return li;
    }));
    if (!list.length) status('Для цього голосу можна згенерувати або імпортувати реакції.');
  }

  async function persist() {
    const store = await cache;
    if (!store) { status('Реакції доступні в цій вкладці. Сховище браузера недоступне.'); return; }
    await store.put(catalog, new Response(JSON.stringify({ entries, suppressed: [...suppressed] })));
  }

  async function add(blob, text, duration_ms, settings) {
    if (entries.filter(entry => !entry.file).length >= 150) throw new Error('Бібліотека вміщує до 150 власних реакцій');
    const id = `cue_${crypto.randomUUID()}`;
    const store = await cache;
    if (store) await store.put(path(id), new Response(blob, { headers: { 'Content-Type': 'audio/wav' } }));
    else blobs.set(id, blob);
    entries.push({ id, text, duration_ms, approved: false, allowsOverlap: REACTIONS[settings.category]?.overlap === true && duration_ms <= 650, ...settings });
    await persist();
    render();
  }

  const initialized = Promise.all([
    Promise.all(['manifest.json', 'duplex/manifest.json'].map(file => fetch(new URL(file, origin))
      .then(response => response.ok ? response.json() : []).catch(() => []))).then(groups => groups.flat()),
    cache.then(store => store?.match(catalog)).then(response => response?.json()).catch(() => null),
  ]).then(([bundled, local]) => {
    for (const entry of bundled) presets.set(entry.id, entry);
    for (const id of local?.suppressed ?? []) suppressed.add(id);
    const custom = new Map((local?.entries ?? []).map(entry => [entry.id, entry]));
    entries = [...bundled.filter(item => !suppressed.has(item.id)).map(item => ({ ...item, approved: custom.get(item.id)?.approved ?? item.approved })),
      ...[...custom.values()].filter(item => !item.file)];
    render();
  }).catch(error => status(error.message));

  $('cue-language').onchange = $('cue-voice').onchange = () => { status(''); render(); };
  categorySelect.onchange = () => {
    const reaction = REACTIONS[categorySelect.value];
    if (reaction && $('cue-language').value === 'uk') $('cue-text').value = reaction.text;
  };
  $('cue-export').onclick = () => download('tinyduplex-cues.json', JSON.stringify(entries.map(metadata), null, 2), 'application/json');
  $('cue-generate').onclick = async () => {
    const controls = $('studio-fields');
    const settings = selection(), text = $('cue-text').value.trim();
    if (!text) { status('Введіть коротку фразу.'); return; }
    controls.disabled = $('start').disabled = true;
    stopPreview();
    status('Завантаження TinyTTS…');
    let sdk;
    try {
      ({ sdk } = await loadSpeech(undefined, ({ loadedBytes, totalBytes }) => status(`Модель · ${Math.round(100 * loadedBytes / totalBytes)}%`)));
      for (let i = 0; i < 3; i++) {
        status(`Синтез варіанта ${i + 1} з 3…`);
        const { pcm, sampleRate } = await sdk.synthesize(text, { ...voiceOptions(settings), speed: 1.02 + i * 0.08, seed: 42 + i });
        const clean = cleanCue(pcm, sampleRate);
        const duration = clean.length / sampleRate;
        if (!duration || duration > 3) throw new Error('Скоротіть фразу до трьох секунд');
        await add(wav(clean, sampleRate), text, Math.round(1000 * duration), settings);
      }
      status('Варіанти готові до прослуховування.');
    } catch (error) { status(error.message); }
    finally { sdk?.dispose(); controls.disabled = $('start').disabled = false; }
  };
  $('cue-import').onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;
    const settings = selection();
    let context;
    try {
      if (file.size > 2_000_000 || !/\.wav$/i.test(file.name)) throw new Error('Виберіть короткий WAV до 2 МБ');
      context = new Context();
      const buffer = await context.decodeAudioData(await file.arrayBuffer());
      if (buffer.duration > 3) throw new Error('Реакція має тривати до трьох секунд');
      const pcm = new Float32Array(buffer.length);
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let i = 0; i < pcm.length; i++) pcm[i] += samples[i] / buffer.numberOfChannels;
      }
      const clean = cleanCue(pcm, buffer.sampleRate);
      if (!clean.length) throw new Error('У файлі немає чутного звуку');
      await add(wav(clean, buffer.sampleRate), file.name, Math.round(clean.length / buffer.sampleRate * 1000), settings);
      status('Імпортовано для прослуховування.');
    } catch (error) { status(error.message); }
    finally { event.target.value = ''; await context?.close().catch(() => {}); }
  };

  return {
    stopPreview,
    async prepare(context, settings) {
      await initialized;
      cursor.clear();
      ready = (await Promise.all(entries.filter(entry => entry.approved && entry.language === settings.language &&
        entry.voice === settings.voice).slice(0, 40).map(async entry => {
        try { return { ...entry, buffer: await context.decodeAudioData(await (await getBlob(entry)).arrayBuffer()) }; }
        catch { return null; }
      }))).filter(Boolean);
    },
    get(category) {
      const matching = ready.filter(entry => entry.category === category);
      if (!matching.length) return null;
      const index = cursor.get(category) ?? 0;
      cursor.set(category, index + 1);
      return matching[index % matching.length];
    },
    release() { ready = []; },
  };
}
