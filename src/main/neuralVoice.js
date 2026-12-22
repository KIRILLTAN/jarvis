// Offline neural voice: Piper (resources/piper) + the Russian male voice "Ruslan" (downloaded once, ~63 MB).
// One Piper process stays alive and turns each line of text into a WAV, so replies start almost instantly.
const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepare } = require('./ttsText');

const VOICE = 'ru_RU-ruslan-medium';
// Hugging Face is blocked in some countries (Russia): try mirrors one after another.
const SOURCES = [
  'https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/',
  'https://hf-mirror.com/rhasspy/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/',
  'https://github.com/KIRILLTAN/jarvis/releases/download/voices/',
];
// Electron's fetch goes through the system proxy / VPN settings, Node's does not.
const netFetch = (url, opts) => (require('electron').net && require('electron').net.fetch ? require('electron').net.fetch(url, opts) : fetch(url, opts));

// fetch with a time limit for the first byte; a stalled body is caught in download().
async function get(url, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await netFetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { res, ctrl };
  } finally { clearTimeout(t); }
}
const SIZE_MB = 63;

const dir = () => path.join(app.getPath('userData'), 'voices');
const modelPath = () => path.join(dir(), VOICE + '.onnx');
const piperExe = () => path.join(app.getAppPath(), 'resources', 'piper', 'piper.exe');

let progress = null; // 0..1 while downloading
let downloading = null;
let proc = null;
let procRate = null;
let queue = [];
let outDir = null;
let idleTimer = null;
const IDLE_MS = 90 * 1000; // Piper holds ~150 MB: stop it when Jarvis has been quiet for a while

const isReady = () => fs.existsSync(modelPath()) && fs.existsSync(modelPath() + '.json') && fs.existsSync(piperExe());
const status = () => ({ ready: isReady(), progress, sizeMb: SIZE_MB });

async function download(url, dest, onProgress) {
  const { res, ctrl } = await get(url);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  const broken = new Promise((_r, j) => out.on('error', j)); // disk full, no access
  broken.catch(() => {});
  let done = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const stall = setTimeout(() => ctrl.abort(), 30000); // no data for 30 s: try the next mirror
      let chunk;
      try { chunk = await reader.read(); } finally { clearTimeout(stall); }
      const { done: end, value } = chunk;
      if (end) break;
      done += value.length;
      if (!out.write(Buffer.from(value))) await Promise.race([new Promise((r) => out.once('drain', r)), broken]);
      if (total) onProgress(done / total);
    }
    await Promise.race([new Promise((r) => out.end(r)), broken]);
  } catch (e) {
    ctrl.abort();
    await new Promise((r) => { out.once('close', r); out.destroy(); setTimeout(r, 1000); }); // release the file for the next mirror
    throw e;
  }
  if (total && fs.statSync(dest).size !== total) throw new Error('Голос скачался не полностью');
}

// Downloads the voice once. The published config lists a few multi-letter English diphthongs
// that this Piper build can't read; Russian never uses them, so they are dropped.
function ensure(onProgress = () => {}) {
  if (isReady()) return Promise.resolve(true);
  if (downloading) return downloading;
  downloading = (async () => {
    fs.mkdirSync(dir(), { recursive: true });
    const part = modelPath() + '.part';
    let cfg = null;
    const errors = [];
    for (const base of SOURCES) {
      try {
        cfg = await (await get(base + VOICE + '.onnx.json')).res.json();
        progress = 0;
        await download(base + VOICE + '.onnx', part, (p) => { progress = p; onProgress(p); });
        break;
      } catch (e) {
        errors.push(`${new URL(base).host}: ${e.message}`);
        cfg = null;
        try { fs.rmSync(part, { force: true }); } catch { /* ignore */ }
      }
    }
    if (!cfg) throw new Error('Не удалось скачать голос (' + errors.join('; ') + ')');
    for (const k of Object.keys(cfg.phoneme_id_map || {})) if ([...k].length !== 1) delete cfg.phoneme_id_map[k];
    fs.writeFileSync(modelPath() + '.json', JSON.stringify(cfg));
    fs.renameSync(part, modelPath());
    progress = null;
    return true;
  })().catch((e) => { progress = null; throw e; }).finally(() => { downloading = null; });
  return downloading;
}

function stop() {
  if (proc) { try { proc.kill(); } catch { /* gone */ } }
  proc = null;
  for (const q of queue) q.reject(new Error('stopped'));
  queue = [];
  if (outDir) { const d = outDir; outDir = null; setTimeout(() => fs.rm(d, { recursive: true, force: true }, () => {}), 1500).unref(); }
}

// rate 1 = normal speed; Jarvis talks a touch slower and more measured than the raw voice.
function start(rate) {
  stop();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tts-'));
  const lengthScale = (1.06 / Math.max(0.5, Math.min(2, rate || 1))).toFixed(3);
  // Lower noise_scale / noise_w than Piper's defaults (0.667 / 0.8): steadier, cleaner delivery without wobbles.
  const p = proc = spawn(piperExe(), ['--model', modelPath(), '--output_dir', outDir, '--length_scale', lengthScale,
    '--noise_scale', '0.45', '--noise_w', '0.55', '--sentence_silence', '0.18', '--quiet'], {
    cwd: path.dirname(piperExe()),
    windowsHide: true,
  });
  procRate = rate;
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    if (proc !== p) return;
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!/\.wav$/i.test(line)) continue;
      const job = queue.shift();
      if (!job) continue;
      try {
        const wav = fs.readFileSync(line);
        fs.unlink(line, () => {});
        job.resolve(wav);
      } catch (e) { job.reject(e); }
    }
  });
  p.stderr.on('data', () => {});
  // Only the current process may touch the queue: an old one, stopped for a new speed, ends a moment later.
  const gone = (why) => {
    if (proc !== p) return;
    proc = null;
    for (const q of queue) q.reject(new Error(why));
    queue = [];
  };
  p.on('exit', () => gone('piper exited'));
  p.on('error', (e) => gone(e.message)); // e.g. removed by an antivirus
  p.stdin.on('error', () => {});
}

// Returns WAV bytes for the text.
function synth(text, rate = 1) {
  const line = prepare(String(text).replace(/[\r\n]+/g, ' ')).trim();
  if (!line) return Promise.resolve(null);
  if (!isReady()) return Promise.reject(new Error('voice not ready'));
  if (!proc || procRate !== rate) start(rate);
  const idle = () => { if (!queue.length) stop(); else idleTimer = setTimeout(idle, IDLE_MS); };
  clearTimeout(idleTimer);
  idleTimer = setTimeout(idle, IDLE_MS);
  return new Promise((resolve, reject) => {
    const job = { resolve, reject };
    queue.push(job);
    // A stuck job would shift every later reply by one: restart Piper instead.
    setTimeout(() => { if (queue.includes(job)) stop(); }, 30000);
    proc.stdin.write(line + '\n', 'utf8');
  });
}

app.on('will-quit', stop);

module.exports = { ensure, isReady, status, synth, stop, SIZE_MB };
