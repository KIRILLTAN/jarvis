// Downloads the offline Vosk speech model on first use and repacks it as .tar.gz for vosk-browser.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const AdmZip = require('adm-zip');

// Minimal ustar writer (directories + regular files), enough for vosk-browser's extractor.
function tarHeader(name, size, isDir) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  h.write(name, 0, 100);
  h.write(isDir ? '0000755\0' : '0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148);
  h.write(isDir ? '5' : '0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

function writeTarGz(srcDir, entries, outFile) {
  const parts = [];
  const walk = (rel) => {
    const abs = path.join(srcDir, rel);
    const st = fs.statSync(abs);
    const name = rel.split(path.sep).join('/');
    if (st.isDirectory()) {
      parts.push(tarHeader(name + '/', 0, true));
      for (const c of fs.readdirSync(abs)) walk(path.join(rel, c));
    } else {
      const data = fs.readFileSync(abs);
      parts.push(tarHeader(name, data.length, false), data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  };
  for (const e of entries) walk(e);
  parts.push(Buffer.alloc(1024));
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.concat(parts), { level: 6 }));
}

const MODELS = {
  ru: { name: 'vosk-model-small-ru-0.22', url: 'https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip', sizeMb: 45 },
  en: { name: 'vosk-model-small-en-us-0.15', url: 'https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip', sizeMb: 40 },
};

const dir = () => path.join(app.getPath('userData'), 'models');
const archivePath = (lang) => path.join(dir(), `${MODELS[lang].name}.tar.gz`);

const inflight = new Map();

function isReady(lang) {
  return fs.existsSync(archivePath(lang));
}

async function download(url, dest, onProgress) {
  const ctrl = new AbortController();
  let stall = setTimeout(() => ctrl.abort(), 30000); // a dead connection must not hang forever
  const res = await fetch(url, { signal: ctrl.signal }).catch((e) => { clearTimeout(stall); throw new Error('не удалось скачать модель распознавания, проверь интернет', { cause: e }); });
  clearTimeout(stall);
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке модели`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  const broken = new Promise((_r, j) => out.on('error', j));
  broken.catch(() => {});
  let done = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      stall = setTimeout(() => ctrl.abort(), 30000);
      let chunk;
      try { chunk = await reader.read(); } finally { clearTimeout(stall); }
      if (chunk.done) break;
      done += chunk.value.length;
      if (!out.write(Buffer.from(chunk.value))) await Promise.race([new Promise((r) => out.once('drain', r)), broken]);
      if (total) onProgress(done / total);
    }
    await Promise.race([new Promise((r) => out.end(r)), broken]);
  } catch (e) {
    ctrl.abort();
    out.destroy();
    throw e.name === 'AbortError' ? new Error('загрузка модели остановилась, проверь интернет') : e;
  }
  if (total && done !== total) throw new Error('модель скачалась не полностью');
}

async function ensure(lang, onProgress = () => {}) {
  if (!MODELS[lang]) lang = 'ru';
  if (isReady(lang)) return archivePath(lang);
  if (inflight.has(lang)) return inflight.get(lang);
  const job = (async () => {
    const m = MODELS[lang];
    fs.mkdirSync(dir(), { recursive: true });
    const zip = path.join(dir(), `${m.name}.zip`);
    const tmp = path.join(dir(), `${m.name}.tmp`);
    await download(m.url, zip, (p) => onProgress(p * 0.9));
    fs.rmSync(tmp, { recursive: true, force: true });
    new AdmZip(zip).extractAllTo(tmp, true);
    onProgress(0.95);
    const top = fs.readdirSync(tmp);
    writeTarGz(tmp, top, archivePath(lang) + '.part');
    fs.renameSync(archivePath(lang) + '.part', archivePath(lang));
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(zip, { force: true });
    onProgress(1);
    return archivePath(lang);
  })();
  inflight.set(lang, job);
  try {
    return await job;
  } finally {
    inflight.delete(lang);
  }
}

module.exports = { ensure, isReady, MODELS, archivePath };
