// Accurate speech recognition for commands: whisper.cpp (multilingual, so a phrase may mix
// Russian and English: «открой Counter-Strike», «запусти Discord»). Vosk still listens for the
// wake word all the time; after «Джарвис» the recorded command is given to Whisper.
// The engine (whisper-server, CPU build, ~8 MB) and the model are downloaded once into %APPDATA%\Jarvis\whisper.
const { app } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFile } = require('child_process');

const PORT = 18766;
const MODELS = {
  base: { file: 'ggml-base-q5_1.bin', mb: 57 },
  small: { file: 'ggml-small-q5_1.bin', mb: 182 },
};
// Hugging Face is blocked in some countries: mirrors in order.
const MODEL_SOURCES = [
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/',
  'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/',
];
const PROMPT = 'Джарвис, открой Steam. Запусти Discord и Telegram. Включи YouTube. Открой Counter-Strike 2, Arc Raiders, Minecraft. Открой библиотеку Steam, магазин Steam. Сделай громче. Сверни окно, закрой вкладку.';
// Things Whisper "hears" in silence (it was trained on subtitles).
const HALLUCINATION = /субтитр|продолжение следует|dimatorzok|редактор субтитров|корректор [а-яё]\.|спасибо за просмотр|подписывайтесь на канал|thank you for watching|amara\.org|^[\s.,!?…-]*$/i;

let proc = null;
let procModel = null;
let starting = null;
let idleTimer = null;
let installing = null;
let state = { status: 'idle', progress: null, error: null };

const dir = () => path.join(app.getPath('userData'), 'whisper');

function pickModel(pref, lite) {
  if (MODELS[pref]) return pref;
  return !lite && os.cpus().length >= 8 && os.totalmem() >= 8 * 1024 ** 3 ? 'small' : 'base';
}

function findExe(d = path.join(dir(), 'bin')) {
  try {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isFile() && /^whisper-server\.exe$/i.test(e.name)) return full;
      if (e.isDirectory()) { const f = findExe(full); if (f) return f; }
    }
  } catch {}
  return null;
}

const modelPath = (name) => path.join(dir(), MODELS[name].file);
const isReady = (name) => !!findExe() && fs.existsSync(modelPath(name));

function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Jarvis', ...headers } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); resolve(httpsGet(new URL(res.headers.location, url).toString(), headers)); }
      else if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); }
      else resolve(res);
    });
    req.setTimeout(30000, () => req.destroy(new Error('нет ответа')));
    req.on('error', reject);
  });
}

async function save(res, dest, onProgress) {
  const total = Number(res.headers['content-length']) || 0;
  let got = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    let stall = setTimeout(() => res.destroy(new Error('загрузка остановилась')), 30000);
    res.on('data', (c) => {
      got += c.length;
      clearTimeout(stall);
      stall = setTimeout(() => res.destroy(new Error('загрузка остановилась')), 30000);
      if (total) onProgress(got / total);
    });
    res.pipe(out);
    out.on('finish', () => { clearTimeout(stall); resolve(); });
    res.on('error', (e) => { clearTimeout(stall); reject(e); });
    out.on('error', reject);
  });
  if (total && got < total) throw new Error('файл скачался не полностью');
}

async function installEngine(onProgress) {
  if (findExe()) return;
  const res = await httpsGet('https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=10', { Accept: 'application/vnd.github+json' });
  let body = '';
  for await (const c of res) body += c;
  let asset = null;
  for (const r of JSON.parse(body)) {
    asset = (r.assets || []).find((a) => a.name === 'whisper-bin-x64.zip');
    if (asset) break;
  }
  if (!asset) throw new Error('не нашёл сборку whisper.cpp для Windows');
  const zip = path.join(os.tmpdir(), `jarvis-whisper-${Date.now()}.zip`);
  await save(await httpsGet(asset.browser_download_url), zip, onProgress);
  // Unpacked aside and moved into place whole: an interrupted unpacking must not look installed.
  const final = path.join(dir(), 'bin');
  const bin = path.join(dir(), 'bin.new');
  await fsp.rm(bin, { recursive: true, force: true });
  await fsp.mkdir(bin, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  await new Promise((resolve, reject) => execFile(tar, ['-xf', zip, '-C', bin], { windowsHide: true }, (e) => (e ? reject(e) : resolve())));
  fs.rm(zip, { force: true }, () => {});
  if (!findExe(bin)) throw new Error('в архиве нет whisper-server.exe');
  await fsp.rm(final, { recursive: true, force: true });
  await fsp.rename(bin, final);
}

async function installModel(name, onProgress) {
  const dest = modelPath(name);
  if (fs.existsSync(dest)) return;
  const part = dest + '.part';
  const errors = [];
  for (const base of MODEL_SOURCES) {
    try {
      await save(await httpsGet(base + MODELS[name].file), part, onProgress);
      fs.renameSync(part, dest);
      return;
    } catch (e) {
      errors.push(`${new URL(base).host}: ${e.message}`);
      fs.rm(part, { force: true }, () => {});
    }
  }
  throw new Error('не удалось скачать модель распознавания (' + errors.join('; ') + ')');
}

// Downloads what is missing. Safe to call many times.
function install(name) {
  if (isReady(name)) return Promise.resolve(true);
  if (installing) return installing;
  installing = (async () => {
    await fsp.mkdir(dir(), { recursive: true });
    state = { status: 'downloading', progress: 0, error: null };
    await installEngine((p) => { state.progress = p * 0.05; });
    await installModel(name, (p) => { state.progress = 0.05 + p * 0.95; });
    state = { status: 'ready', progress: null, error: null };
    return true;
  })().catch((e) => { state = { status: 'error', progress: null, error: e.message }; throw e; }).finally(() => { installing = null; });
  return installing;
}

function stop() {
  clearTimeout(idleTimer);
  if (proc) { try { proc.kill(); } catch {} }
  proc = null;
  procModel = null;
  starting = null;
}

function touch(lite) {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(stop, lite ? 2 * 60 * 1000 : 20 * 60 * 1000);
}

// Starts whisper-server with the model loaded (kept warm for a few minutes).
async function warm(name, lite) {
  touch(lite);
  if (proc && procModel === name) { if (starting) await starting; return; }
  if (!isReady(name)) { install(name).catch(() => {}); throw new Error('модель распознавания ещё скачивается'); }
  stop();
  procModel = name;
  const exe = findExe();
  const threads = Math.max(2, Math.min(8, os.cpus().length - 1));
  starting = new Promise((resolve, reject) => {
    const p = spawn(exe, ['-m', modelPath(name), '--host', '127.0.0.1', '--port', String(PORT), '-t', String(threads), '-l', 'ru'],
      { cwd: path.dirname(exe), windowsHide: true, stdio: 'ignore' });
    proc = p;
    let done = false;
    p.on('exit', (code) => { if (proc === p) { proc = null; procModel = null; } if (!done) { done = true; reject(new Error(`распознавание завершилось (код ${code})`)); } });
    p.on('error', (e) => { if (!done) { done = true; reject(e); } });
    (async () => {
      const until = Date.now() + 60000;
      while (!done && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 250));
        try { const r = await fetch(`http://127.0.0.1:${PORT}/`); if (r.status < 500) { done = true; resolve(); return; } } catch {}
      }
      if (!done) { done = true; try { p.kill(); } catch {} reject(new Error('распознавание долго запускается')); }
    })();
  }).finally(() => { starting = null; });
  await starting;
}

// wav: 16 kHz mono PCM16 WAV bytes. Returns the text or '' when Whisper heard nothing useful.
async function transcribe(wav, { model = 'auto', lite = false, prompt = '' } = {}) {
  const name = pickModel(model, lite);
  await warm(name, lite);
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'command.wav');
  form.append('temperature', '0');
  form.append('response_format', 'json');
  form.append('language', 'ru');
  form.append('prompt', (prompt ? prompt + ' ' : '') + PROMPT);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/inference`, { method: 'POST', body: form, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    touch(lite);
    const text = String(j.text || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    return HALLUCINATION.test(text) ? '' : text;
  } finally { clearTimeout(t); }
}

module.exports = { transcribe, warm, install, stop, status: () => ({ ...state }), pickModel, isReady, HALLUCINATION };
