// Files and folders for Jarvis: create, append, read, list, find, rename, move to the Recycle Bin.
// Paths can be spoken: «рабочий стол/покупки.txt», «документы», «загрузки». Nothing is ever overwritten
// or deleted for good: new files get a free name, deleting goes to the Recycle Bin.
const { app, shell } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const KNOWN = [
  [/^(рабоч\S* стол\S*|desktop|стол)$/i, () => app.getPath('desktop')],
  [/^(документ\S*|мои документы|documents)$/i, () => app.getPath('documents')],
  [/^(загрузк\S*|скачанн\S*|downloads)$/i, () => app.getPath('downloads')],
  [/^(изображени\S*|картинк\S*|фото\S*|pictures)$/i, () => app.getPath('pictures')],
  [/^(музык\S*|music)$/i, () => app.getPath('music')],
  [/^(видео\S*|videos)$/i, () => app.getPath('videos')],
  [/^(скриншот\S*|снимки экрана|screenshots)$/i, () => path.join(app.getPath('pictures'), 'Screenshots')],
  [/^(домашн\S* папк\S*|home|пользовател\S*)$/i, () => os.homedir()],
  [/^(заметк\S*|notes)$/i, () => notesDir()],
];

function notesDir() { return path.join(app.getPath('documents'), 'Джарвис'); }

// Words like «на рабочем столе», «в документах» at the start or end of a spoken location.
const PLACE_WORDS = [
  [/(^|\s)(на|в|во)?\s*рабоч\S* стол\S*/i, 'desktop'],
  [/(^|\s)(в|во)?\s*(мои\S* )?документ\S*/i, 'documents'],
  [/(^|\s)(в|во)?\s*загрузк\S*/i, 'downloads'],
  [/(^|\s)(в|во)?\s*(изображени\S*|картинк\S*)/i, 'pictures'],
  [/(^|\s)(в|во)?\s*музык\S*/i, 'music'],
  [/(^|\s)(в|во)?\s*видео\S*/i, 'videos'],
];

// Finds a known folder mentioned in a spoken phrase. Returns { dir, rest } or null.
function placeIn(text) {
  for (const [re, key] of PLACE_WORDS) {
    const m = String(text).match(re);
    if (m) return { dir: app.getPath(key), rest: String(text).replace(re, ' ').replace(/\s+/g, ' ').trim() };
  }
  return null;
}

// Turns "рабочий стол/покупки.txt", "C:\x\y.txt" or "покупки" into an absolute path (desktop by default).
function resolve(p, { defaultDir } = {}) {
  let s = String(p || '').trim().replace(/^["'«]|["'»]$/g, '').replace(/^~(?=[\\/]|$)/, os.homedir());
  s = s.replace(/%([A-Z_]+)%/gi, (m, v) => process.env[v] || m);
  if (!s) throw new Error('Не указан путь');
  if (path.isAbsolute(s)) return path.normalize(s);
  const parts = s.split(/[\\/]+/).filter(Boolean);
  for (const [re, fn] of KNOWN) {
    if (re.test(parts[0])) return path.join(fn(), ...parts.slice(1));
  }
  return path.join(defaultDir || app.getPath('desktop'), ...parts);
}

// Never touch Windows itself, installed programs or other users' profiles.
function guard(p, write) {
  const full = path.resolve(p).toLowerCase();
  const sys = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, 'C:\\$Recycle.Bin']
    .filter(Boolean).map((d) => path.resolve(d).toLowerCase());
  if (write && sys.some((d) => full === d || full.startsWith(d + path.sep))) throw new Error('Системные папки Windows я не трогаю');
  const users = path.resolve(path.dirname(os.homedir())).toLowerCase();
  if (write && full.startsWith(users + path.sep) && !full.startsWith(path.resolve(os.homedir()).toLowerCase())) throw new Error('Это папка другого пользователя');
  if (write && path.parse(full).root === full) throw new Error('Не буду писать в корень диска');
}

// "покупки" -> "покупки.txt"; keeps any extension that is already there.
function withExt(p, ext = '.txt') { return path.extname(p) ? p : p + ext; }

// Files that would run code when opened: never opened silently, only shown in Explorer.
const RUNNABLE = /\.(exe|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|py|pyw|msi|msp|lnk|scr|com|jar|hta|reg|cpl|application|appref-ms)$/i;
const isRunnable = (p) => RUNNABLE.test(p);

// Opens a document, or just shows a program/script in Explorer.
async function openSafe(p) {
  if (isRunnable(p)) { shell.showItemInFolder(p); return 'shown'; }
  const err = await shell.openPath(p);
  if (err) throw new Error(err);
  return 'opened';
}

// A free name: "заметка.txt" -> "заметка (2).txt" if taken.
function freeName(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; i < 1000; i++) {
    const c = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(c)) return c;
  }
  throw new Error('Слишком много файлов с таким именем');
}

const pretty = (p) => {
  const home = os.homedir();
  const map = [[app.getPath('desktop'), 'Рабочий стол'], [app.getPath('documents'), 'Документы'], [app.getPath('downloads'), 'Загрузки'], [app.getPath('pictures'), 'Изображения'], [home, 'Домашняя папка']];
  for (const [d, n] of map) if (p.toLowerCase().startsWith(d.toLowerCase())) return n + p.slice(d.length).replace(/\\/g, ' › ');
  return p;
};

async function createFile(p, content = '', { open = false, ext = '.txt' } = {}) {
  let full = withExt(resolve(p), ext);
  guard(full, true);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  full = freeName(full);
  // Text files get a BOM so Notepad and Excel open Cyrillic correctly.
  const bom = /\.(txt|csv|md|log)$/i.test(full) ? '\ufeff' : '';
  await fsp.writeFile(full, bom + String(content).replace(/\r?\n/g, '\r\n'), 'utf8');
  if (open) await openSafe(full).catch(() => {});
  return full;
}

async function appendFile(p, content, { ext = '.txt' } = {}) {
  const full = withExt(resolve(p), ext);
  guard(full, true);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  const exists = fs.existsSync(full);
  const prefix = !exists && /\.(txt|csv|md|log)$/i.test(full) ? '\ufeff' : '';
  let sep = '';
  if (exists) {
    const st = await fsp.stat(full);
    if (st.size) {
      const fd = await fsp.open(full, 'r');
      const b = Buffer.alloc(1);
      await fd.read(b, 0, 1, st.size - 1);
      await fd.close();
      if (b[0] !== 10) sep = '\r\n';
    }
  }
  await fsp.appendFile(full, prefix + sep + String(content).replace(/\r?\n/g, '\r\n') + '\r\n', 'utf8');
  return full;
}

async function makeDir(p) {
  let full = resolve(p);
  guard(full, true);
  if (fs.existsSync(full) && !(await fsp.stat(full)).isDirectory()) full = freeName(full);
  await fsp.mkdir(full, { recursive: true });
  return full;
}

// What is read goes to the neural network (a web service): never secrets, keys or app data.
const SECRET = /(^|[\\/])(\.ssh|\.aws|\.azure|\.gnupg|\.docker|\.kube|appdata|\.git-credentials|\.npmrc|\.pypirc|\.netrc)([\\/]|$)|\.(env|pem|key|pfx|p12|kdbx|kdb|keystore|jks|ovpn|rdp|wallet)$|(^|[\\/])(id_rsa|id_ed25519|id_ecdsa|credentials|secrets?)(\.[a-z]+)?$|wallet\.dat$|login data|cookies$/i;

async function readFile(p, max = 6000) {
  const full = resolve(p);
  if (SECRET.test(full)) throw new Error('Этот файл может содержать пароли или ключи, его я не читаю');
  const st = await fsp.stat(full);
  if (st.isDirectory()) return { path: full, dir: true, text: (await list(full)).map((e) => (e.dir ? `📁 ${e.name}` : e.name)).join('\n') };
  if (st.size > 20 * 1024 * 1024) throw new Error('Файл слишком большой, чтобы прочитать его вслух');
  const buf = await fsp.readFile(full);
  if (buf.subarray(0, 4000).includes(0)) throw new Error('Это не текстовый файл');
  let text = buf.toString('utf8').replace(/^\ufeff/, '');
  if (text.includes('\ufffd')) text = new TextDecoder('windows-1251').decode(buf); // old Russian text files
  return { path: full, text: text.length > max ? text.slice(0, max) + '\n…[дальше обрезано]' : text, size: st.size };
}

async function list(p) {
  const full = resolve(p);
  const items = await fsp.readdir(full, { withFileTypes: true });
  return items.filter((d) => !/^(desktop\.ini|thumbs\.db|\$)/i.test(d.name)).slice(0, 200).map((d) => ({ name: d.name, dir: d.isDirectory() }));
}

// Searches the usual places (desktop, documents, downloads, pictures, music, videos) a few levels deep.
async function find(query, { limit = 20, dirs } = {}) {
  const q = String(query).toLowerCase().replace(/ё/g, 'е').trim();
  if (!q) return [];
  const words = q.split(/\s+/);
  const roots = dirs || ['desktop', 'documents', 'downloads', 'pictures', 'music', 'videos'].map((k) => app.getPath(k));
  const out = [];
  const seen = new Set();
  const deadline = Date.now() + 4000;
  async function walk(dir, depth) {
    if (out.length >= limit * 3 || depth > 4 || Date.now() > deadline || seen.has(dir.toLowerCase())) return;
    seen.add(dir.toLowerCase());
    let items;
    try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of items) {
      if (/^(node_modules|\.git|\$recycle\.bin|appdata|windowsapps)$/i.test(d.name) || d.name.startsWith('.')) continue;
      const full = path.join(dir, d.name);
      const name = d.name.toLowerCase().replace(/ё/g, 'е');
      if (words.every((w) => name.includes(w))) {
        let score = name === q || path.parse(name).name === q ? 100 : name.startsWith(q) ? 80 : 60;
        score -= depth * 3;
        out.push({ path: full, name: d.name, dir: d.isDirectory(), score });
      }
      if (d.isDirectory()) await walk(full, depth + 1);
    }
  }
  for (const r of roots) await walk(r, 0);
  const withTime = await Promise.all(out.map(async (o) => { try { o.mtime = (await fsp.stat(o.path)).mtimeMs; } catch { o.mtime = 0; } return o; }));
  return withTime.sort((a, b) => b.score - a.score || b.mtime - a.mtime).slice(0, limit);
}

async function rename(p, newName) {
  const full = resolve(p);
  guard(full, true);
  if (!fs.existsSync(full)) throw new Error('Такого файла нет');
  const clean = String(newName).trim().replace(/[<>:"/\\|?*]/g, '');
  if (!clean) throw new Error('Пустое имя');
  const target = freeName(path.join(path.dirname(full), path.extname(clean) || (await fsp.stat(full)).isDirectory() ? clean : clean + path.extname(full)));
  await fsp.rename(full, target);
  return target;
}

async function move(p, toDir) {
  const full = resolve(p);
  const dest = resolve(toDir);
  guard(full, true);
  guard(dest, true);
  await fsp.mkdir(dest, { recursive: true });
  const target = freeName(path.join(dest, path.basename(full)));
  await fsp.rename(full, target).catch(async (e) => {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(full, target, { recursive: true });
    await shell.trashItem(full);
  });
  return target;
}

async function trash(p) {
  const full = resolve(p);
  guard(full, true);
  if (!fs.existsSync(full)) throw new Error('Такого файла нет');
  await shell.trashItem(full); // Recycle Bin, can be restored
  return full;
}

// One entry point for the neural network's tools: { action, path, content, to, name, query }.
async function run({ action, path: p, content, to, name, query, open }) {
  switch (action) {
    case 'create': { const f = await createFile(p, content || '', { open }); return `Создан файл: ${f}`; }
    case 'append': { const f = await appendFile(p, content || ''); return `Дописано в файл: ${f}`; }
    case 'mkdir': { const f = await makeDir(p); return `Папка: ${f}`; }
    case 'read': { const r = await readFile(p); return `${r.path}\n${r.text}`; }
    case 'list': { const items = await list(p || 'рабочий стол'); return items.map((e) => (e.dir ? `[папка] ${e.name}` : e.name)).join('\n') || '(пусто)'; }
    case 'find': { const r = await find(query || p); return r.length ? r.map((o) => o.path).join('\n') : 'Ничего не нашёл'; }
    case 'rename': { const f = await rename(p, name); return `Переименовано: ${f}`; }
    case 'move': { const f = await move(p, to); return `Перемещено: ${f}`; }
    case 'trash': { const f = await trash(p); return `В корзине: ${f}`; }
    case 'open': { const f = resolve(p); const how = await openSafe(f); return how === 'shown' ? `Это программа или скрипт, показал в проводнике: ${f}` : `Открыто: ${f}`; }
    case 'reveal': { const f = resolve(p); shell.showItemInFolder(f); return `Показано в проводнике: ${f}`; }
    default: throw new Error(`Неизвестное действие с файлами: ${action}`);
  }
}

module.exports = { openSafe, isRunnable, resolve, placeIn, createFile, appendFile, makeDir, readFile, list, find, rename, move, trash, run, pretty, notesDir, freeName };
