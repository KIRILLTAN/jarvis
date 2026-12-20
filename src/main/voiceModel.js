// Downloads the offline Vosk speech model on first use and repacks it as .tar.gz for vosk-browser.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const tar = require('tar');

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
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке модели`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let done = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    done += value.length;
    if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
    if (total) onProgress(done / total);
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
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
    await tar.c({ gzip: true, file: archivePath(lang) + '.part', cwd: tmp }, top);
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
