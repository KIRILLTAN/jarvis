// Finds installed Windows apps by spoken name ("стим", "клод", "дискорд") and launches them.
// Source of truth: the Start menu (Get-StartApps), so it covers classic, Store and Steam-game entries.
const { app, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPowerShell, launchRaised } = require('./tools');

const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, apps: [] };

// Spoken Russian names that don't transliterate to the English app name.
const ALIASES = {
  'стим': 'steam', 'стима': 'steam', 'стиме': 'steam',
  'клод': 'claude', 'клода': 'claude', 'клауд': 'claude', 'клоуд': 'claude',
  'дискорд': 'discord', 'дс': 'discord',
  'телеграм': 'telegram', 'телеграмм': 'telegram', 'телега': 'telegram', 'тг': 'telegram',
  'хром': 'google chrome', 'гугл хром': 'google chrome', 'гугл': 'google chrome', 'браузер': 'google chrome',
  'эдж': 'microsoft edge', 'едж': 'microsoft edge',
  'проводник': 'проводник', 'диспетчер задач': 'диспетчер задач', 'диспетчер': 'диспетчер задач',
  'обс': 'obs studio', 'вс код': 'visual studio code', 'вскод': 'visual studio code', 'код': 'visual studio code',
  'эпик': 'epic games launcher', 'эпик геймс': 'epic games launcher',
  'майнкрафт': 'minecraft launcher', 'роблокс': 'roblox', 'блендер': 'blender',
  'арк рейдерс': 'arc raiders', 'арк': 'arc raiders', 'кс': 'counter-strike', 'кс2': 'counter-strike 2',
  'музыку': 'яндекс музыка', 'музыка': 'яндекс музыка', 'яндекс музыку': 'яндекс музыка',
  'гаррис мод': 'garry s mod', 'гарис мод': 'garry s mod', 'гмод': 'garry s mod', 'сайберпанк': 'cyberpunk 2077', 'раст': 'rust',
  'юнити': 'unity hub', 'фотошоп': 'photoshop', 'ворд': 'word', 'эксель': 'excel',
  // How the offline recogniser tends to mishear app names (its dictionary has no «дискорд», rarely picks «стим»).
  'стрим': 'steam', 'стин': 'steam', 'стил': 'steam', 'стиль': 'steam', 'стимп': 'steam', 'стоим': 'steam', 'стиме': 'steam', 'стимов': 'steam',
  'колод': 'claude', 'клоду': 'claude', 'клаут': 'claude', 'клот': 'claude', 'кло': 'claude',
  'диско корд': 'discord', 'диск орд': 'discord', 'диско': 'discord', 'дискорт': 'discord', 'дискот': 'discord', 'диско рд': 'discord', 'дискорда': 'discord', 'дискорде': 'discord', 'диск корд': 'discord',
  'телеграма': 'telegram', 'телеграме': 'telegram', 'кром': 'google chrome', 'хрома': 'google chrome',
  'арк рейдер': 'arc raiders', 'арк рейдеры': 'arc raiders', 'арк рейтерс': 'arc raiders', 'арк рейдерз': 'arc raiders',
  'настройки': 'настройки', 'параметры': 'параметры', 'калькулятор': 'калькулятор', 'блокнот': 'блокнот',
};

const TR = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'u', я: 'ia' };

// Rough sound-alike key so "стим" ~ "steam", "клод" ~ "claude", "хром" ~ "chrome".
function phonetic(s) {
  return String(s).toLowerCase()
    .replace(/[а-яё]/g, (c) => TR[c] ?? c)
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/).filter(Boolean)
    .map((w) => w
      .replace(/ch/g, 'h').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/[cq]/g, 'k').replace(/w/g, 'v').replace(/x/g, 'ks')
      .replace(/au|ou|ow/g, 'o').replace(/ea|ee|ie|y/g, 'i').replace(/oo/g, 'u')
      .replace(/(.)\1+/g, '$1')
      .replace(/(?<=..)e$/, ''))
    .join(' ');
}

const plain = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

let loading = null;
// The last list is kept on disk: right after a start reading it anew can take over 10 seconds.
const saved = () => path.join(app.getPath('userData'), 'apps.json');
function restore() {
  if (cache.apps.length) return;
  try { const v = JSON.parse(fs.readFileSync(saved(), 'utf8')); if (Array.isArray(v)) cache = { at: 0, apps: v.filter((a) => a && a.Name && a.AppID) }; } catch { /* first run */ }
}
// The list takes 1–3 s to read, so an old one is used at once and refreshed behind the scenes.
function list(force = false) {
  restore();
  if (!force && cache.apps.length && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.apps);
  if (!loading) loading = read().finally(() => { loading = null; });
  if (!force && cache.apps.length) { loading.catch(() => {}); return Promise.resolve(cache.apps); }
  return loading;
}

async function read() {
  // Written to a file: the list is ~25 KB and console output gets clipped.
  const file = path.join(os.tmpdir(), `jarvis-apps-${process.pid}.json`);
  await runPowerShell(`Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress | Set-Content -LiteralPath '${file.replace(/'/g, "''")}' -Encoding UTF8`);
  let apps = [];
  try { apps = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') || '[]'); } catch { apps = []; }
  try { fs.unlinkSync(file); } catch { /* ignore */ }
  if (!Array.isArray(apps)) apps = [apps];
  apps = apps.filter((a) => a && a.Name && a.AppID && !/uninstall|(^|\s)удал(ить|ение)|деинстал|readme|help|справка|documentation|release notes|support center/i.test(a.Name));
  // Steam games without a Start menu entry can be started by name too.
  try {
    const have = new Set(apps.map((a) => plain(a.Name)));
    for (const g of await require('./steam').games()) if (!have.has(plain(g.name))) apps.push({ Name: g.name, AppID: `steam://rungameid/${g.id}` });
  } catch (e) { console.error('steam games', e.message); }
  if (apps.length) {
    cache = { at: Date.now(), apps };
    try { fs.writeFileSync(saved(), JSON.stringify(apps)); } catch { /* not critical */ }
  }
  return apps;
}

function score(query, name) {
  const q = plain(query), n = plain(name);
  if (!q || !n) return 0;
  if (q === n) return 100;
  const qp = phonetic(q), np = phonetic(n);
  if (qp && qp === np) return 96;
  const nWords = n.split(' '), npWords = np.split(' ');
  const extra = Math.max(0, nWords.length - q.split(' ').length);
  if (n.startsWith(q + ' ') || np.startsWith(qp + ' ')) return 88 - extra * 3;
  if (nWords.includes(q) || npWords.includes(qp)) return 80 - extra * 3;
  if (qp.length >= 4 && npWords.some((w) => w.startsWith(qp))) return 70 - extra * 2; // «окно» must not hit «Блокнот»
  const first = npWords[0] || '';
  if (qp.length >= 4 && lev(qp, first) <= (qp.length >= 6 ? 2 : 1)) return 66 - extra * 3;
  return 0;
}

// Coarse sound skeleton for speech-defect mode: lisp, burr and voicing slips collapse together.
function coarse(s) {
  return phonetic(s).replace(/\s+/g, '')
    .replace(/(zh|sh|ch|ts|[szc])/g, 's').replace(/[rlvgh]/g, 'r').replace(/[bp]/g, 'p').replace(/[dt]/g, 't').replace(/[kg]/g, 'k')
    .replace(/[aeiouy]+/g, 'a').replace(/(.)\1+/g, '$1');
}

// «браузер» -> "google chrome", «телегу» -> "telegram"; anything unknown stays as said.
function alias(q) {
  const get = (k) => (Object.hasOwn(ALIASES, k) ? ALIASES[k] : null);
  // Russian case endings: «телегу», «стима», «дискорде» -> try the base form too.
  const stem = q.length > 3 ? q.replace(/(у|ю|а|я|е|ом|ем|ы)$/, '') : q;
  return get(q) || get(stem) || get(stem + 'а') || get(stem + 'я') || q;
}

// Returns { app, score } for the best match, or null.
async function find(query, { loose = false } = {}) {
  const q = plain(query).replace(/^(приложение|программу|программа|игру|игра|прогу)\s+/, '');
  if (!q) return null;
  const target = alias(q);
  const apps = await list();
  const glued = q.replace(/\s+/g, ''); // «диско корд» heard as two words
  let best = null;
  for (const a of apps) {
    let s = Math.max(score(target, a.Name), target !== q ? score(q, a.Name) - 5 : 0);
    if (glued !== q) s = Math.max(s, score(glued, a.Name) - 4);
    if (loose && s < 66) {
      const cq = coarse(target), first = coarse(String(a.Name).split(/\s+/)[0]), whole = coarse(a.Name);
      const d = Math.min(lev(cq, first), lev(cq, whole));
      const max = cq.length >= 7 ? 2 : cq.length >= 5 ? 1 : 0;
      if (cq.length >= 4 && cq[0] === (d === lev(cq, first) ? first : whole)[0] && d <= max) s = Math.max(s, 64 - d * 2);
    }
    if (s > 0 && (!best || s > best.score || (s === best.score && a.Name.length < best.app.Name.length))) best = { app: a, score: s };
  }
  return best;
}

function launch(app) {
  const id = app.AppID;
  // Fallback match for an already-running app: its first word ("Steam", "Discord", "Telegram").
  const query = String(app.Name).split(/\s+/)[0];
  return launchRaised(() => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(id)) return shell.openExternal(id);
    spawn('explorer.exe', [`shell:AppsFolder\\${id}`], { detached: true, stdio: 'ignore' }).unref();
  }, query);
}

// "открой стим", "запусти, пожалуйста, дискорд" -> launches it locally. Returns the app name, or null.
// Verbs as the recogniser hears them: «открой», «открою», «откроешь», «отрой», «запусти», «запустишь», «включи»…
const OPEN_RE = /^(?:(?:эй|ну|слушай|а)\s+)?(?:пожалуйста\s+)?(?:(?:от?кр[оы][а-яё]*|о?ткрой|отр[оы][а-яё]*|запуст[а-яё]*|включ[а-яё]*|зайди в|зайди|перейди в|open|launch|start|run)(?:\s+(?:мне|ка|нам|пожалуйста|приложение|программу|игру|прогу))*)\s+(.+?)(?:\s+пожалуйста)?[.!?]*$/i;

// The app meant by an "open …" command: { app, score }, or null. Launches nothing.
async function match(text, { loose = false } = {}) {
  const s = String(text).replace(/^\s*(джарвис|jarvis)[\s,]*/i, '').replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(OPEN_RE);
  if (!m) return null;
  const what = m[1].trim();
  if (/(^|\s)(сайт|страниц|ссылк|видео|папк|файл|вкладк|http|www)|\.(ru|com|net|org)(\s|$)/i.test(what) || what.split(/\s+/).length > 4) return null;
  let best = await find(what, { loose });
  // Not found in an old list: it may have been installed just now.
  if ((!best || best.score < 60) && loading) { await loading.catch(() => {}); best = await find(what, { loose }); }
  return best && best.score >= (loose ? 60 : 66) ? best : null;
}

async function openFromCommand(text, opts = {}) {
  const best = await match(text, opts);
  if (!best) return null;
  await launch(best.app);
  return best.app.Name;
}

module.exports = { ALIASES, list, find, launch, match, openFromCommand, phonetic, score, alias };
