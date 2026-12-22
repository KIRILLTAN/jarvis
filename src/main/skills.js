// Quick local skills: answered instantly on this PC, no network and no neural network needed.
// Each skill gets the cleaned command text and returns { say, panel? } or null if it doesn't apply.
const { app, clipboard, desktopCapturer, screen, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { runPowerShell, runHelper, launchRaised, typeTimeout = () => 60000 } = require('./tools');
const files = require('./files');

// ── Russian number words, as the recogniser writes them ("громкость пятьдесят") ──
const NUM = {
  ноль: 0, один: 1, одну: 1, одна: 1, одной: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
  десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17,
  восемнадцать: 18, девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70,
  восемьдесят: 80, девяносто: 90, сто: 100, двести: 200, триста: 300, четыреста: 400, пятьсот: 500,
  шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900,
  // other cases: "пятнадцать процентов от двух тысяч", "корень из восьмидесяти одного"
  одного: 1, одному: 1, двух: 2, двум: 2, двумя: 2, трех: 3, трем: 3, тремя: 3, четырех: 4, четырем: 4, пяти: 5, шести: 6, семи: 7,
  восьми: 8, девяти: 9, десяти: 10, одиннадцати: 11, двенадцати: 12, тринадцати: 13, четырнадцати: 14, пятнадцати: 15,
  шестнадцати: 16, семнадцати: 17, восемнадцати: 18, девятнадцати: 19, двадцати: 20, тридцати: 30, сорока: 40, пятидесяти: 50,
  шестидесяти: 60, семидесяти: 70, восьмидесяти: 80, девяноста: 90, ста: 100, двухсот: 200, трехсот: 300, четырехсот: 400,
  пятисот: 500, шестисот: 600, семисот: 700, восьмисот: 800, девятисот: 900,
};

const MULT = { тысяча: 1e3, тысячи: 1e3, тысяч: 1e3, тысячу: 1e3, миллион: 1e6, миллиона: 1e6, миллионов: 1e6, миллиард: 1e9, миллиарда: 1e9, миллиардов: 1e9 };
const EXTRA = { полтора: 1.5, полторы: 1.5, ноля: 0, нуля: 0, нуль: 0 };

// "две тысячи пятьсот двадцать" -> "2520" inside any phrase.
function wordsToDigits(text) {
  const out = [];
  let total = 0;
  let part = 0;
  let inNum = false;
  const flush = () => { if (inNum) out.push(String(total + part)); total = 0; part = 0; inNum = false; };
  const words = String(text).split(/\s+/);
  for (const [i, w] of words.entries()) {
    // Whisper writes digits itself: «2 тысячи», «3 тысячи 500».
    if (/^\d+([.,]\d+)?$/.test(w)) {
      const next = (words[i + 1] || '').toLowerCase();
      if (Object.hasOwn(MULT, next)) { flush(); part = parseFloat(w.replace(',', '.')); inNum = true; continue; }
      if (inNum && total && !part && /^\d{1,3}$/.test(w)) { part = +w; continue; }
    }
    const k = w.toLowerCase().replace(/ё/g, 'е');
    if (Object.hasOwn(NUM, k) || Object.hasOwn(EXTRA, k)) {
      const v = Object.hasOwn(NUM, k) ? NUM[k] : EXTRA[k];
      // "два три" are two numbers; "двадцать три" is one.
      if (inNum && part && !(part % 10 === 0 && v < 10 && part % 100 !== 0) && !(part % 100 === 0 && v < 100)) flush();
      part += v;
      inNum = true;
    } else if (Object.hasOwn(MULT, k)) {
      total += (part || 1) * MULT[k];
      part = 0;
      inNum = true;
    } else {
      flush();
      out.push(w);
    }
  }
  flush();
  return out.join(' ');
}

// Turns "двадцать пять" / "25" / "максимум" into a number; returns null if none found.
function parseNumber(s) {
  const t = wordsToDigits(String(s).toLowerCase());
  const d = t.match(/\d+(?:[.,]\d+)?/);
  if (d) return parseFloat(d[0].replace(',', '.'));
  if (/(максимум|полную|на всю|до упора)/.test(t)) return 100;
  if (/(минимум|ноль)/.test(t)) return 0;
  if (/половин/.test(t)) return 50;
  return null;
}

// ── calculator: "сколько будет двадцать пять умножить на четыре" ──
function calc(text) {
  let t = wordsToDigits(String(text).toLowerCase().replace(/ё/g, 'е'));
  t = t
    .replace(/(\d+(?:[.,]\d+)?)\s*(процент\S*|%)\s*от\s*(\d+(?:[.,]\d+)?)/g, '($1/100*$3)')
    .replace(/(квадратн\S* )?корень( квадратный)? из/g, ' sqrt ')
    .replace(/в квадрате/g, '^2').replace(/в кубе/g, '^3').replace(/в степени/g, '^')
    .replace(/(умножить|умножь|помножить|умноженное|умножено|помножь) на|умножить|умножь|×|\bx\b/g, '*')
    .replace(/(разделить|делить|поделить|деленное|поделенное|раздели|подели) на|разделить|÷|:/g, '/')
    .replace(/плюс|прибавить/g, '+').replace(/минус|отнять|вычесть/g, '-')
    .replace(/открой скобку|скобка открывается/g, '(').replace(/закрой скобку|скобка закрывается/g, ')')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/^(сколько будет|посчитай|вычисли|реши|подсчитай|сколько)\s*/, '')
    .replace(/[=?]/g, '')
    .trim();
  if (!/^[\d.\s+\-*/^()]*(sqrt[\d.\s+\-*/^()]*)*$/.test(t) || !/\d/.test(t) || !/[+\-*/^]|sqrt/.test(t)) return null;
  const tokens = t.match(/\d+(?:\.\d+)?|sqrt|[+\-*/^()]/g);
  let i = 0;
  const peek = () => tokens[i];
  const eat = () => tokens[i++];
  const primary = () => {
    const tk = eat();
    if (tk === '(') { const v = expr(); if (eat() !== ')') throw new Error('скобка'); return v; }
    if (tk === '-') return -primary();
    if (tk === 'sqrt') return Math.sqrt(power());
    if (tk === undefined || !/^\d/.test(tk)) throw new Error('число');
    return parseFloat(tk);
  };
  const power = () => { const b = primary(); if (peek() === '^') { eat(); return b ** power(); } return b; };
  const term = () => { let v = power(); while (peek() === '*' || peek() === '/') { const op = eat(); const r = power(); v = op === '*' ? v * r : v / r; } return v; };
  const expr = () => { let v = term(); while (peek() === '+' || peek() === '-') { const op = eat(); const r = term(); v = op === '+' ? v + r : v - r; } return v; };
  try {
    const v = expr();
    if (i !== tokens.length || !Number.isFinite(v)) return null;
    return Math.round(v * 10000) / 10000;
  } catch { return null; }
}
const fmtNum = (v) => String(v).replace('.', ',');

const pad = (n) => String(n).padStart(2, '0');
const DAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const ORD = ['', 'первое', 'второе', 'третье', 'четвёртое', 'пятое', 'шестое', 'седьмое', 'восьмое', 'девятое', 'десятое', 'одиннадцатое',
  'двенадцатое', 'тринадцатое', 'четырнадцатое', 'пятнадцатое', 'шестнадцатое', 'семнадцатое', 'восемнадцатое', 'девятнадцатое',
  'двадцатое', 'двадцать первое', 'двадцать второе', 'двадцать третье', 'двадцать четвёртое', 'двадцать пятое', 'двадцать шестое',
  'двадцать седьмое', 'двадцать восьмое', 'двадцать девятое', 'тридцатое', 'тридцать первое'];

// ── battery ──
async function battery() {
  const r = await runPowerShell(`Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.SystemInformation]::PowerStatus; [pscustomobject]@{ pct=[math]::Round($p.BatteryLifePercent*100); online=[string]$p.PowerLineStatus; status=[int]$p.BatteryChargeStatus; left=$p.BatteryLifeRemaining } | ConvertTo-Json -Compress`, 20000);
  const b = JSON.parse(r.stdout);
  if (b.status & 128) return null; // NoSystemBattery: a desktop PC
  return { percent: b.pct, charging: b.online === 'Online', minutesLeft: b.left > 0 ? Math.round(b.left / 60) : null };
}

function batteryPhrase(b) {
  if (!b) return 'У этого компьютера нет батареи, сэр, он работает от сети.';
  let s = `Заряд ${b.percent} %`;
  if (b.charging) s += b.percent >= 99 ? ', батарея полная, ноутбук на зарядке' : ', заряжается';
  else if (b.minutesLeft) {
    const h = Math.floor(b.minutesLeft / 60);
    const m = b.minutesLeft % 60;
    s += `, хватит примерно на ${h ? `${h} ч ` : ''}${m} мин`;
  }
  s += ', сэр.';
  if (!b.charging && b.percent <= 20) s += ' Советую подключить зарядку.';
  return s;
}

// ── volume ──
async function volume(op, value) {
  const out = await runHelper(op === 'get' ? ['volume', 'get'] : op === 'mute' ? ['volume', 'mute', value] : ['volume', op, String(value)]);
  return JSON.parse(out);
}

// ── screenshot to Pictures\Screenshots ──
async function screenshot() {
  const d = screen.getPrimaryDisplay();
  const sz = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: sz });
  const dir = path.join(app.getPath('pictures'), 'Screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  const file = path.join(dir, `Джарвис ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.png`);
  fs.writeFileSync(file, src.thumbnail.toPNG());
  return file;
}

// ── closing an app by spoken name ──
async function closeApp(name) {
  const apps = require('./apps');
  const names = [...new Set([name, apps.alias(name)])]; // «браузер» is Chrome here too
  const list = JSON.parse(await runHelper(['windows']));
  let best = null;
  for (const w of list) {
    if (/^(jarvis|electron|explorer|textinputhost|applicationframehost|shellexperiencehost)$/i.test(w.process)) continue;
    const s = Math.max(...names.map((n) => Math.max(apps.score(n, w.process), apps.score(n, w.title) - 6)));
    if (s >= 66 && (!best || s > best.s)) best = { w, s };
  }
  if (!best) return null;
  await runPowerShell(`$p = Get-Process -Id ${Number(best.w.pid)} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`, 10000);
  return best.w.title && best.w.title.length <= 30 ? best.w.title : best.w.process;
}


// ── helpers for the skills below ──
const SITES = [
  [/^(ютуб|youtube|ютюб|you tube)$/, 'https://www.youtube.com'], [/^(вк|вконтакте|в контакте|vk)$/, 'https://vk.com'],
  [/^(гугл|google)$/, 'https://www.google.com'], [/^(яндекс|yandex)$/, 'https://ya.ru'], [/^(почту|почта|gmail|джимейл|гмейл)$/, 'https://mail.google.com'],
  [/^(яндекс почту|яндекс почта)$/, 'https://mail.yandex.ru'], [/^(твич|twitch)$/, 'https://www.twitch.tv'], [/^(гитхаб|github)$/, 'https://github.com'],
  [/^(википедию|википедия|вики)$/, 'https://ru.wikipedia.org'], [/^(карты|яндекс карты|карту)$/, 'https://yandex.ru/maps'],
  [/^(переводчик|гугл переводчик|яндекс переводчик)$/, 'https://translate.yandex.ru'], [/^(чат ?gpt|чат джипити|чатгпт|чат гпт)$/, 'https://chatgpt.com'],
  [/^(озон|ozon)$/, 'https://www.ozon.ru'], [/^(вайлдберриз|wildberries|вб)$/, 'https://www.wildberries.ru'], [/^(авито|avito)$/, 'https://www.avito.ru'],
  [/^(кинопоиск)$/, 'https://www.kinopoisk.ru'], [/^(погоду|погода)$/, 'https://yandex.ru/pogoda'],
];
const SETTINGS_PAGES = [
  [/звук|громкост|аудио/, 'ms-settings:sound'], [/экран|диспле|разрешени/, 'ms-settings:display'], [/блют|bluetooth|устройств/, 'ms-settings:bluetooth'],
  [/вай ?фай|wi-?fi|вайфай/, 'ms-settings:network-wifi'], [/сет[ьи]|интернет/, 'ms-settings:network-status'], [/батаре|питани|энерги|экономи/, 'ms-settings:powersleep'],
  [/мыш|тачпад/, 'ms-settings:mousetouchpad'], [/клавиатур|ввод/, 'ms-settings:typing'], [/приложени|программ/, 'ms-settings:appsfeatures'],
  [/обновлени|апдейт/, 'ms-settings:windowsupdate'], [/фон|обои|персонализац/, 'ms-settings:personalization-background'], [/тем[аыу]/, 'ms-settings:themes'],
  [/уведомлени/, 'ms-settings:notifications'], [/микрофон/, 'ms-settings:privacy-microphone'], [/камер/, 'ms-settings:privacy-webcam'],
  [/конфиденциальн|приватн/, 'ms-settings:privacy'], [/игр|игровой/, 'ms-settings:gaming-gamemode'], [/хранилищ|диск|место/, 'ms-settings:storagesense'],
  [/дат[аы]|врем/, 'ms-settings:dateandtime'], [/язык|раскладк/, 'ms-settings:regionlanguage'], [/принтер|сканер/, 'ms-settings:printers'],
  [/учетн|аккаунт|пароль|вход/, 'ms-settings:signinoptions'], [/автозагрузк|автозапуск/, 'ms-settings:startupapps'],
  [/режим (полета|в самолете)|самолет/, 'ms-settings:network-airplanemode'], [/ночн/, 'ms-settings:nightlight'], [/цвет/, 'ms-settings:colors'],
  [/систем|о компьютере|характеристик/, 'ms-settings:about'],
];
const SYSTEM_APPS = [
  [/^диспетчер задач$/, 'taskmgr'], [/^панель управления$/, 'control'], [/^(проводник|мой компьютер|этот компьютер)$/, 'explorer'],
  [/^корзин[уа]$/, 'shell:RecycleBinFolder'], [/^калькулятор$/, 'calc'], [/^блокнот$/, 'notepad'], [/^(командн\S* строк\S*|консоль|cmd)$/, 'cmd'],
  [/^(терминал|powershell|пауэршелл|повершел)$/, 'wt'], [/^(редактор реестра|реестр)$/, 'regedit'], [/^диспетчер устройств$/, 'devmgmt.msc'],
  [/^(ножницы|snipping tool)$/, 'snippingtool'], [/^(paint|паинт|пэйнт|пейнт)$/, 'mspaint'], [/^управление дисками$/, 'diskmgmt.msc'],
  [/^сведения о системе$/, 'msinfo32'], [/^(экранн\S* клавиатур\S*)$/, 'osk'], [/^(лупу|лупа)$/, 'magnify'],
];
const FOLDER_RE = /^(рабочий стол|документы|загрузки|изображения|картинки|фото|музыку|музыка|видео|скриншоты|снимки экрана|заметки|домашнюю папку)$/;

// Starts a program, URI (ms-settings:) or shell folder and brings its window to the front.
function start(target) {
  return launchRaised(() => {
    spawn('cmd.exe', ['/c', 'start', '""', target], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  });
}

// "покупки" / "файл покупки на рабочем столе" -> { dir, name }
function nameAndPlace(text) {
  const place = files.placeIn(text);
  let name = (place ? place.rest : text)
    .replace(/^(с |под )?(названием|именем|имя|название)\s+/, '')
    .replace(/^(который|которая|которое) (называется|будет называться)\s+/, '')
    .replace(/^(новый|новую|новое)\s+/, '')
    .replace(/[«»"]/g, '')
    .trim();
  return { dir: place ? place.dir : app.getPath('desktop'), name, where: place ? files.pretty(place.dir) : 'Рабочий стол' };
}
const placeWord = (where) => ({ 'Рабочий стол': 'на рабочем столе', Документы: 'в документах', Загрузки: 'в загрузках', Изображения: 'в изображениях' }[where] || `в папке ${where}`);

async function bestFile(query) {
  const found = await files.find(query, { limit: 8 });
  return { found, best: found[0] || null, exact: found.filter((o) => o.match === 100) }; // exact: the full name, with or without the extension
}

// Next time for "в семь утра" / "в 18 30".
// day: 0 any nearest, 1 tomorrow, 2 the day after. morning: «разбуди в 7» never means 19:00.
function nextClock(h, m, period, day = 0, morning = false) {
  const now = new Date();
  if (period === 'утра' && h === 12) h = 0;
  if ((period === 'вечера' || period === 'дня') && h < 12) h += 12;
  if (period === 'ночи') h = h === 12 ? 0 : h >= 9 && h < 12 ? h + 12 : h; // «11 ночи» is 23:00
  if (day) { const d = new Date(now); d.setDate(d.getDate() + day); d.setHours(h, m, 0, 0); return d; }
  const cands = [];
  for (const add of [0, 1]) {
    const d = new Date(now); d.setDate(d.getDate() + add); d.setHours(h, m, 0, 0); cands.push(d);
    if (!period && h < 12 && !(morning && h >= 4)) { const e = new Date(d); e.setHours(h + 12); cands.push(e); }
  }
  return cands.filter((d) => d > now).sort((a, b) => a - b)[0];
}

// «1 час 30 минут», «2 с половиной часа», «полчаса» (numbers already as digits) -> seconds, or null.
const UNIT_RE = /(?:(\d+(?:[.,]\d+)?)\s*)?(секунд[а-я]*|минут[а-я]*|час(?:а|ов|ик|ика)?(?![а-я])|полчаса|полминуты)/g;
function duration(t) {
  const s = t.replace(/(\d+) с половиной/g, '$1.5').replace(/(^|\s)час с половиной/g, '$11.5 часа').replace(/минуту с половиной/g, '1.5 минуты')
    .replace(/четверть часа/g, '15 минут').replace(/(^|\s)пар[уа] /g, '$12 ');
  let sec = 0;
  let found = false;
  const rest = s.replace(UNIT_RE, (_m, n, unit) => {
    found = true;
    if (unit === 'полчаса') sec += 1800;
    else if (unit === 'полминуты') sec += 30;
    else sec += (n ? parseFloat(n.replace(',', '.')) : 1) * (/^сек/.test(unit) ? 1 : /^мин/.test(unit) ? 60 : 3600);
    return ' ';
  });
  return found && sec > 0 ? { sec: Math.round(sec), rest } : null;
}
function sayDuration(sec) {
  const d = Math.floor(sec / 86400); const h = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60); const s = sec % 60;
  return [d && `${d} дн`, h && `${h} ч`, m && `${m} мин`, s && `${s} с`].filter(Boolean).join(' ');
}

// The words after the command exactly as said or typed: with capitals, commas and «ё».
function asSaid(ctx, re, fallback) {
  const raw = String((ctx && ctx.raw) || '')
    .replace(/^\s*(джарвис|jarvis)[\s,]*/i, '')
    .replace(/^\s*(а|ну|эй|слушай|скажи|подскажи|пожалуйста)[\s,]+/i, '');
  const m = raw.match(new RegExp(re.source, 'i'));
  const tail = m ? raw.slice(m[0].length).replace(/^[\s:,—-]+/, '').trim() : '';
  return tail || fallback;
}

// ── the skills ──
// ctx: { ui: { timer(seconds, text), status(text) }, settings, printer }
const SKILLS = [
  {
    name: 'help',
    re: /^(что ты умеешь|что умеешь|твои (возможности|команды)|помощь|список команд|какие (есть )?команды)/,
    run: () => ({
      say: 'Вот что я умею, сэр. Подробности на экране.',
      panel: {
        title: 'Что умеет Джарвис',
        markdown: [
          '### Сразу, без интернета',
          '- «Открой стим / дискорд / клод», «закрой браузер», «открой ютуб», «открой параметры звука»',
          '- «Создай папку проекты», «создай файл покупки», «создай вордовский документ доклад в документах»',
          '- «Найди файл реферат», «открой файл отчёт», «удали файл покупки» (в корзину), «переименуй файл X в Y»',
          '- «Запиши купить хлеб» (заметки), «прочитай заметки», «что в буфере обмена», «напечатай …» (в любое окно)',
          '- «Сколько будет 25 умножить на 4», «15 процентов от 2000»',
          '- «Разбуди меня в 7 утра», «напомни в 18:30 позвонить маме»',
          '- «Загугли …», «найди на ютубе …»',
          '- «Сколько памяти занято?», «какой заряд?»',
          '- «Громкость 40», «громче», «тише», «выключи звук»',
          '- «Пауза», «следующий трек», «предыдущий трек»',
          '- «Который час?», «какое сегодня число?»',
          '- «Таймер на 1 час 30 минут», «напомни через полчаса …», «отмени таймер»',
          '- «Сделай скриншот», «сверни все окна», «заблокируй компьютер»',
          '- «Яркость 70» (на ноутбуке), «выключи компьютер», «отмени выключение»',
          '- «Как там печать?», «поставь печать на паузу» (3D-принтер)',
          '### Через нейросеть',
          '- Любые вопросы, поиск в интернете, сборки и билды для игр',
          '- «Создай файл с рецептом плова», «сохрани этот список в документы»: напишет и сохранит сам',
          '- Таблицы и подробности в панелях на экране',
          '- Действия на ПК: окна, клавиши, команды',
          '### Голосом',
          '- «Джарвис, …» в любой момент, «стоп» или «хватит», чтобы перебить',
          '- Сработал случайно? Просто молчи или скажи «отмена»',
          '- Нажатие на островок тоже останавливает речь, F2 прячет островок',
        ].join('\n'),
      },
    }),
  },
  {
    name: 'calc',
    digits: true,
    re: /^(сколько будет|посчитай|вычисли|подсчитай|реши пример|сколько) .*\d|^(сколько будет|посчитай|вычисли|подсчитай) /,
    run: (t) => {
      const v = calc(t);
      return v === null ? null : { say: `Будет ${fmtNum(v)}.` };
    },
  },
  {
    name: 'timer-cancel',
    re: /^(отмени|убери|выключи|останови|сбрось|удали) (все |мой |мои )?(таймер|будильник|напоминани)[а-я]*$/,
    run: (_t, ctx) => {
      if (!ctx.ui.clearTimers) return null;
      const n = ctx.ui.clearTimers();
      return { say: n ? (n === 1 ? 'Отменил, сэр.' : `Отменил все, их было ${n}, сэр.`) : 'Сейчас ничего не запущено, сэр.' };
    },
  },
  {
    name: 'alarm',
    digits: true,
    re: /(будильник|разбуди|напомни|напоминание)( [^ ]+)*? (в|на) \d{1,2}([: .]\d{1,2})?( (утра|вечера|дня|ночи|часов|часа|час))?/,
    run: async (t, ctx) => {
      if (/через/.test(t)) return null; // "через 10 минут" is a timer
      const m = t.match(/ (?:в|на) (\d{1,2})(?:[: .](\d{1,2}))?(?: (?:часов|часа|час))?(?: (утра|вечера|дня|ночи))?(?= |$)/);
      if (!m) return null;
      if (/^\s*(минут|секунд|процент)/.test(t.slice(m.index + m[0].length))) return null; // «на 10 минут» is a timer
      if (/(понедельник|вторник|сред[ау]|четверг|пятниц|суббот|воскресен|каждый|каждое|по будням|числа|январ|феврал|март|апрел| ма[яй]( |$)|июн|июл|август|сентябр|октябр|ноябр|декабр)/.test(t)) return null; // other days: for the brain
      const h = +m[1];
      const min = m[2] ? +m[2] : 0;
      if (h > 23 || min > 59) return null;
      if (/^(будильник|поставь будильник)/.test(t) === false && !/(будильник|разбуди|напомни)/.test(t)) return null;
      const wake = /(будильник|разбуди)/.test(t);
      const when = nextClock(h, min, m[3], /послезавтра/.test(t) ? 2 : /завтра/.test(t) ? 1 : 0, wake);
      if (!when) return null;
      const seconds = Math.round((when - Date.now()) / 1000);
      const about = t.replace(m[0], ' ').replace(/(^|\s)(на )?(послезавтра|завтра|сегодня)(?=\s|$)/g, ' ').trim()
        .replace(/^\s*(поставь|заведи|включи|установи)?\s*(будильник|напоминание|разбуди|напомни)\s*(меня|мне)?/, '')
        .replace(/^\s*(чтобы|что|про|о том что)\s+/, '')
        .replace(/(часов|часа|час)(?=\s|$)/, '')
        .replace(/\s+/g, ' ').trim();
      const text = wake ? (when.getHours() >= 4 && when.getHours() < 12 ? 'Доброе утро, сэр. Пора вставать.' : 'Сэр, пора вставать.') : about ? `Напоминаю: ${about}` : 'Вы просили напомнить, сэр.';
      ctx.ui.timer(seconds, text);
      const hh = when.getHours();
      const mid = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const tomorrow = ['', ' завтра', ' послезавтра'][Math.round((mid(when) - mid(new Date())) / 86400000)] || '';
      return { say: `${wake ? 'Разбужу' : 'Напомню'}${tomorrow} в ${hh}:${pad(when.getMinutes())}, сэр.` };
    },
  },
  {
    // Steam pages straight through steam:// links: instant and needs no clicking.
    name: 'steam',
    re: /(стим|steam|стиме|стима)/,
    run: async (t) => {
      const pages = [
        [/библиотек|мои игры|игры в (стим|стиме)/, 'steam://nav/games', 'библиотеку'],
        [/загрузк|скачивани/, 'steam://nav/downloads', 'загрузки'],
        [/друз|друг|чат/, 'steam://open/friends', 'друзей'],
        [/магазин|стор|store/, 'steam://store', 'магазин'],
        [/настройк|параметр/, 'steam://open/settings', 'настройки'],
        [/профил/, 'steam://url/SteamIDMyProfile', 'профиль'],
        [/сообществ|community/, 'steam://url/CommunityHome', 'сообщество'],
        [/инвентар/, 'steam://url/SteamIDMyProfile/inventory', 'инвентарь'],
        [/скриншот|скрины/, 'steam://open/screenshots', 'скриншоты'],
        [/консол/, 'steam://open/console', 'консоль'],
      ];
      if (!/^(открой|покажи|зайди в|перейди в|запусти|включи)\s/.test(t)) return null;
      const p = pages.find(([re]) => re.test(t));
      if (!p) return null;
      await start(p[1]);
      return { say: `Открываю ${p[2]} Steam, сэр.` };
    },
  },
  {
    name: 'screen-look',
    re: /^(что (у меня )?(на|сейчас на) экране|что ты видишь|посмотри на экран|прочитай (что на )?экран|что в (этом|активном) окне)/,
    run: async () => {
      const r = await require('./screen').look({ withOcr: true });
      return { say: r.count ? `Вижу окно ${r.window.title || r.window.process || ''}. Подробности на экране.` : 'Не получилось ничего прочитать в этом окне, сэр.', panel: { title: 'Что на экране', markdown: '```\n' + r.text + '\n```' } };
    },
  },
  {
    name: 'screen-click',
    re: /^(нажми|кликни|щёлкни|щелкни|ткни)( на| по)? (кнопку |пункт |вкладку |ссылку )?(.+)$/,
    run: async (t, ctx) => {
      const what = t.replace(/^(нажми|кликни|щёлкни|щелкни|ткни)( на| по)? (кнопку |пункт |вкладку |ссылку )?/, '');
      if (/^(клавиш|enter|энтер|пробел|escape|эскейп|ctrl|контрол|alt|альт|f\d)/.test(what)) return null; // keys: the brain sends them
      const r = await require('./screen').click(what, { settings: ctx.settings });
      return { say: r + ', сэр.' };
    },
  },
  {
    name: 'open-folder',
    re: /^(открой|покажи|зайди в|перейди в) (папку )?(рабочий стол|документы|загрузки|изображения|картинки|фото|музыку|музыка|видео|скриншоты|снимки экрана|заметки|мои заметки|домашнюю папку)$/,
    run: async (t) => {
      if (t === 'покажи рабочий стол') return null; // that means: minimise the windows
      const name = t.replace(/^(открой|покажи|зайди в|перейди в) (папку )?/, '').replace(/^мои /, '');
      if (name === 'заметки') {
        const f = path.join(files.notesDir(), 'Заметки.txt');
        if (!fs.existsSync(f)) return { say: 'Заметок пока нет, сэр. Скажите «запиши…», и я начну.' };
        shell.openPath(f);
        return { say: 'Открываю заметки.' };
      }
      const dir = files.resolve(name);
      fs.mkdirSync(dir, { recursive: true });
      await start(dir);
      return { say: '' };
    },
  },
  {
    name: 'open-site',
    re: /^(открой|зайди на|зайди в|перейди на|открой сайт) (.+)$/,
    run: async (t) => {
      const what = t.replace(/^(открой сайт|открой|зайди на|зайди в|перейди на)\s+/, '');
      const site = SITES.find(([re]) => re.test(what));
      if (!site) return null;
      await shell.openExternal(site[1]);
      return { say: '' };
    },
  },
  {
    name: 'open-system',
    re: /^(открой|запусти|покажи|зайди в) (.+)$/,
    run: async (t, ctx) => {
      const what = t.replace(/^(открой|запусти|покажи|зайди в)\s+/, '');
      if (/^(свои|твои|настройки джарвиса|настройки островка)/.test(what) || /^настройки (джарвиса|островка|программы)$/.test(what)) return { say: 'Открываю мои настройки.', openSettings: 'account' };
      const settingsM = what.match(/^(параметры|настройки)( windows| виндоус| винды| системы)?( (.+))?$/);
      if (settingsM) {
        const page = settingsM[4] ? (SETTINGS_PAGES.find(([re]) => re.test(settingsM[4])) || [])[1] : 'ms-settings:';
        if (!page) return null;
        await start(page);
        return { say: '' };
      }
      const sys = SYSTEM_APPS.find(([re]) => re.test(what));
      if (!sys) return null;
      let target = sys[1];
      if (target === 'wt' && !fs.existsSync(path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe'))) target = 'powershell';
      await start(target);
      return { say: '' };
    },
  },
  {
    name: 'web-search',
    re: /^(загугли|погугли|найди в (интернете|гугле|яндексе|сети)|поищи в (интернете|гугле|яндексе|сети)|поиск в (интернете|гугле|яндексе)|найди на ютубе|поищи на ютубе|включи на ютубе) (.+)$/,
    run: async (t) => {
      const m = t.match(/^(загугли|погугли|найди в (интернете|гугле|яндексе|сети)|поищи в (интернете|гугле|яндексе|сети)|поиск в (интернете|гугле|яндексе)|найди на ютубе|поищи на ютубе|включи на ютубе) (.+)$/);
      const q = m[5];
      const url = /ютуб/.test(m[1]) ? `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`
        : /яндекс/.test(m[1]) ? `https://ya.ru/search/?text=${encodeURIComponent(q)}`
          : `https://www.google.com/search?q=${encodeURIComponent(q)}`;
      await shell.openExternal(url);
      return { say: `Ищу «${q}».` };
    },
  },
  {
    name: 'mkdir',
    re: /^(создай|сделай|создать|сделать|заведи) (новую )?папку( .+)?$/,
    run: async (t) => {
      const { dir, name: raw, where } = nameAndPlace(t.replace(/^(создай|сделай|создать|сделать|заведи) (новую )?папку\s*/, ''));
      const name = raw.replace(/^для\s+/, '');
      const full = await files.makeDir(path.join(dir, name || 'Новая папка'));
      return { say: `Создал папку «${path.basename(full)}» ${placeWord(where)}, сэр.` };
    },
  },
  {
    name: 'mkfile',
    re: /^(создай|сделай|создать|сделать|заведи) (новый |новую |новое )?(пустой )?(текстов[а-я]* |вордовск[а-я]* |word )?(файл|документ|таблиц[уа]|текстовик)( .+)?$/,
    run: async (t, ctx) => {
      let rest = t.replace(/^(создай|сделай|создать|сделать|заведи) (новый |новую |новое )?(пустой )?(текстов[а-я]* |вордовск[а-я]* |word )?(файл|документ|таблиц[уа]|текстовик)\s*/, '');
      const ext = /(вордовск|word|ворд)/.test(t) ? '.docx' : /таблиц|эксель|excel/.test(t) ? '.csv' : '.txt';
      let content = '';
      const cm = rest.match(/(^|\s)(с текстом|со словами|с надписью)\s+(.+)$/);
      if (cm) { content = asSaid(ctx, /^.*?\s(с текстом|со словами|с надписью)(?=[\s:,])/, cm[3]); rest = rest.slice(0, cm.index); }
      const { dir, name, where } = nameAndPlace(rest);
      // "файл с рецептом плова", "документ про космос": the text has to be written, that's for the brain.
      if (/^(с|со|про|о|об|для|где|в котором|на тему|и)(\s|$)/.test(name) || name.split(' ').length > 4) return null;
      const full = await files.createFile(path.join(dir, (name || (ext === '.txt' ? 'Новый текстовый документ' : 'Новый документ')) + ext), content, { open: true });
      return { say: `Создал ${path.basename(full)} ${placeWord(where)} и открыл его.` };
    },
  },
  {
    name: 'note',
    re: /^(запиши|запиши в заметки|создай заметку|сделай заметку|добавь заметку|добавь в заметки|заметка|новая заметка|запиши себе)( что)?\s+(.+)$/,
    run: async (t, ctx) => {
      let text = t.replace(/^(запиши в заметки|запиши себе|запиши|создай заметку|сделай заметку|добавь заметку|добавь в заметки|новая заметка|заметка)( что)?\s+/, '');
      if (text.length < 2 || /(буфер|скопированное|скопировал).* в файл/.test(text) || /^в (файл|документ|таблицу)/.test(text)) return null;
      text = asSaid(ctx, /^(запиши в заметки|запиши себе|запиши|создай заметку|сделай заметку|добавь заметку|добавь в заметки|новая заметка|заметка)[\s:,]+(что\s+)?/, text);
      const d = new Date();
      const stamp = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      await files.appendFile(path.join(files.notesDir(), 'Заметки.txt'), `${stamp} — ${text.charAt(0).toUpperCase() + text.slice(1)}`);
      return { say: 'Записал, сэр.' };
    },
  },
  {
    name: 'notes-read',
    re: /^(прочитай|покажи|что в|какие у меня|мои|последние) (мои )?заметк[а-я]*$/,
    run: async () => {
      const f = path.join(files.notesDir(), 'Заметки.txt');
      if (!fs.existsSync(f)) return { say: 'Заметок пока нет, сэр.' };
      const lines = (await files.readFile(f, 200000)).text.split(/\r?\n/).filter(Boolean);
      const last = lines.slice(-3).map((l) => l.replace(/^[\d.]+ [\d:]+ — /, ''));
      return {
        say: `Последние заметки: ${last.join('. ')}.`,
        panel: { title: 'Заметки', markdown: lines.slice(-40).reverse().map((l) => `- ${l}`).join('\n') + `\n\n_Файл: Документы › Джарвис › Заметки.txt_` },
      };
    },
  },
  {
    name: 'file-find',
    re: /^(найди|поищи|где|где лежит|где находится|покажи где) (мой |мою |моё |мое )?(файл|документ|папк[уа]|фотк[уа]|картинк[уа]) (.+)$/,
    run: async (t) => {
      const q = t.replace(/^(найди|поищи|где|где лежит|где находится|покажи где) (мой |мою |моё |мое )?(файл|документ|папк[уа]|фотк[уа]|картинк[уа])\s+/, '');
      const { found, best } = await bestFile(q);
      if (!found.length) return { say: `Не нашёл «${q}» на рабочем столе, в документах и загрузках.` };
      if (best) shell.showItemInFolder(best.path);
      return {
        say: found.length === 1 ? `Нашёл: ${best.name}, ${files.pretty(path.dirname(best.path))}.` : `Нашёл ${found.length}. Самый подходящий: ${found[0].name}.`,
        panel: { title: `Поиск: ${q}`, markdown: found.map((o) => `- ${o.dir ? '📁' : '📄'} **${o.name}** — ${files.pretty(path.dirname(o.path))}`).join('\n') },
      };
    },
  },
  {
    name: 'file-open',
    re: /^(открой|запусти|покажи) (мой |мою |моё |мое )?(файл|документ|фотк[уа]|картинк[уа]|видео|презентаци[юя]|таблиц[уа]) (.+)$/,
    run: async (t) => {
      const q = t.replace(/^(открой|запусти|покажи) (мой |мою |моё |мое )?(файл|документ|фотк[уа]|картинк[уа]|видео|презентаци[юя]|таблиц[уа])\s+/, '');
      const { best } = await bestFile(q);
      if (!best) return { say: `Не нашёл файл «${q}», сэр.` };
      const how = await files.openSafe(best.path);
      return { say: how === 'shown' ? `${best.name} — это программа, показал её в папке.` : `Открываю ${best.name}.` };
    },
  },
  {
    name: 'file-trash',
    re: /^(удали|удалить|убери в корзину|выкинь|отправь в корзину) (файл|папку|документ) (.+)$/,
    run: async (t) => {
      const q = t.replace(/^(удали|удалить|убери в корзину|выкинь|отправь в корзину) (файл|папку|документ)\s+/, '');
      const { found, exact } = await bestFile(q);
      if (!exact.length) {
        if (!found.length) return { say: `Не нашёл «${q}», сэр.` };
        return { say: 'Файла точно с таким именем нет, поэтому ничего не удалил. Похожие на экране, скажите полное имя.', panel: { title: `Удалить: ${q}`, markdown: found.map((o) => `- ${o.name} — ${files.pretty(path.dirname(o.path))}`).join('\n') } };
      }
      if (exact.length > 1) {
        return { say: 'Нашёл несколько похожих, уточните какой.', panel: { title: `Удалить: ${q}`, markdown: exact.map((o) => `- ${o.name} — ${files.pretty(path.dirname(o.path))}`).join('\n') } };
      }
      await files.trash(exact[0].path);
      return { say: `${exact[0].name} в корзине, сэр. Его можно оттуда вернуть.` };
    },
  },
  {
    name: 'file-rename',
    re: /^переименуй (файл|папку|документ) (.+) в (.+)$/,
    run: async (t) => {
      const m = t.match(/^переименуй (файл|папку|документ) (.+) в (.+)$/);
      const { exact } = await bestFile(m[2]);
      if (!exact.length) return { say: `Не нашёл «${m[2]}». Скажите полное имя, сэр.` };
      if (exact.length > 1) return { say: 'Нашёл несколько файлов с таким именем, уточните какой.', panel: { title: `Переименовать: ${m[2]}`, markdown: exact.map((o) => `- ${o.name} — ${files.pretty(path.dirname(o.path))}`).join('\n') } };
      const full = await files.rename(exact[0].path, m[3]);
      return { say: `Готово, теперь он называется ${path.basename(full)}.` };
    },
  },
  {
    name: 'clipboard-read',
    re: /^(что (у меня )?в буфере( обмена)?|прочитай (мне )?буфер( обмена)?|что я скопировал|прочитай что я скопировал)$/,
    run: () => {
      const txt = clipboard.readText().trim();
      if (!txt) return { say: 'Буфер обмена пуст, сэр, или там картинка.' };
      return { say: txt.length > 300 ? `${txt.slice(0, 300)}… и дальше ещё.` : txt };
    },
  },
  {
    name: 'clipboard-save',
    re: /^(сохрани|запиши) (то что в буфере|буфер( обмена)?|скопированное|что я скопировал) в файл( .+)?$/,
    run: async (t) => {
      const txt = clipboard.readText();
      if (!txt.trim()) return { say: 'В буфере нет текста, сэр.' };
      const rest = t.replace(/^.*? в файл\s*/, '');
      const { dir, name, where } = nameAndPlace(rest);
      const d = new Date();
      const full = await files.createFile(path.join(dir, name || `Из буфера ${pad(d.getHours())}-${pad(d.getMinutes())}`), txt, { open: true });
      return { say: `Сохранил в ${path.basename(full)} ${placeWord(where)}.` };
    },
  },
  {
    name: 'clipboard-write',
    re: /^(скопируй|скопировать) (текст |в буфер )?(.+)$/,
    run: (t, ctx) => {
      let txt = t.replace(/^(скопируй|скопировать) (текст |в буфер )?/, '');
      if (txt.length < 2 || /^(файл|папку|это|выделенное)/.test(txt)) return null;
      txt = asSaid(ctx, /^(скопируй|скопировать)[\s:,]+(текст[\s:,]+|в буфер[\s:,]+)?/, txt);
      clipboard.writeText(txt);
      return { say: 'Скопировал.' };
    },
  },
  {
    name: 'dictate',
    re: /^(напечатай|введи|набери|впиши|вставь текст) (.+)$/,
    run: async (t, ctx) => {
      if (ctx.settings && !ctx.settings.get('allowPcControl')) return { say: 'Управление ПК выключено в настройках, сэр.' };
      const txt = asSaid(ctx, /^(напечатай|введи|набери|впиши|вставь текст)(?=[\s:,])/, t.replace(/^(напечатай|введи|набери|впиши|вставь текст)\s+/, ''));
      await runHelper(['type', txt], typeTimeout(txt));
      return { say: '' };
    },
  },
  {
    name: 'time',
    re: /^((который|какой) (сейчас )?час|сколько (сейчас )?(времени|время)|(какое |точное )?(сейчас )?время|time)( сейчас)?$/, // «сколько времени займёт…» is a question for the brain
    run: () => {
      const d = new Date();
      return { say: `Сейчас ${d.getHours()}:${pad(d.getMinutes())}, сэр.` };
    },
  },
  {
    name: 'date',
    re: /^(сегодня )?(какое (сегодня |сейчас )?число|какой (сегодня |сейчас )?день( недели)?|какая (сегодня |сейчас )?дата|какое сегодня|число|дата)( сегодня| сейчас)?$/,
    run: () => {
      const d = new Date();
      return { say: `Сегодня ${DAYS[d.getDay()]}, ${ORD[d.getDate()]} ${MONTHS[d.getMonth()]}, сэр.` };
    },
  },
  {
    name: 'battery',
    re: /(заряд|батаре|аккумулятор|сколько (осталось )?(зарядки|работать от батареи))/,
    not: /(заряди|устройств|купи|цен[аыу]|стоит|телефон|айфон|iphone|наушник|мыш|клавиатур|машин|самокат|часов|колонк|электрическ|элементарн|почему|зачем|как (продлить|заменить|сберечь|сэкономить|увеличить|работает)|какую|лучше|кабел|порядк)/,
    run: async (t) => (t.split(' ').length > 8 ? null : { say: batteryPhrase(await battery()) }),
  },
  {
    name: 'volume-set',
    re: /(громкость|звук)\s+(на\s+)?(\d+|[а-я]+(\s+[а-я]+)?)\s*(процент[а-яё]*)?$/,
    run: async (t) => {
      const n = parseNumber(t.replace(/^.*?(громкость|звук)\s+(на\s+)?/, ''));
      if (n === null) return null;
      const v = await volume('set', Math.max(0, Math.min(100, Math.round(n))));
      return { say: `Громкость ${v.volume} %.` };
    },
  },
  {
    name: 'volume-get',
    re: /^(какая|сколько) (сейчас )?громкост/,
    run: async () => { const v = await volume('get'); return { say: v.muted ? `Звук выключен, громкость ${v.volume} %.` : `Громкость ${v.volume} %, сэр.` }; },
  },
  {
    name: 'volume-up',
    re: /^(сделай )?(по)?громче|^прибавь (звук|громкость)|^увеличь (звук|громкость)/,
    run: async () => { const v = await volume('add', 10); return { say: `Громкость ${v.volume} %.` }; },
  },
  {
    name: 'volume-down',
    re: /^(сделай )?(по)?тише$|^(сделай )?(по)?тише (звук|музыку)|^убавь (звук|громкость)|^уменьши (звук|громкость)/,
    run: async () => { const v = await volume('add', -10); return { say: `Громкость ${v.volume} %.` }; },
  },
  {
    name: 'mute',
    re: /^(выключи|отключи|убери|выруби|вырубай) звук|^без звука|^замьють|^(сделай )?беззвучн/,
    run: async () => { await volume('mute', 'on'); return { say: 'Звук выключен.' }; },
  },
  {
    name: 'unmute',
    re: /^(включи|верни|вруби) звук/,
    run: async () => { await volume('mute', 'off'); return { say: 'Звук включён, сэр.' }; },
  },
  {
    name: 'media-pause',
    re: /^(пауза|поставь на паузу|останови (музыку|видео|трек|песню)|сними с паузы|продолжи (музыку|воспроизведение|видео))$/,
    run: async () => { await runHelper(['key', 'playpause']); return { say: '' }; },
  },
  {
    name: 'media-next',
    re: /^(следующ[а-яё]+( трек| песн[а-яё]+)?|переключи (трек|песню)|дальше|скип|пропусти (трек|песню))$/,
    run: async () => { await runHelper(['key', 'nexttrack']); return { say: '' }; },
  },
  {
    name: 'media-prev',
    re: /^(предыдущ[а-яё]+( трек| песн[а-яё]+)?|прошл[а-яё]+ (трек|песн[а-яё]+)|верни (трек|песню))$/,
    run: async () => { await runHelper(['key', 'prevtrack']); return { say: '' }; },
  },
  {
    name: 'timer',
    digits: true,
    re: /(таймер|напомни|засеки|разбуди).*(секунд|минут|час|полчаса|полминуты)/,
    run: async (t, ctx) => {
      if (/(напомни|разбуди)/.test(t) && !/через/.test(t)) return null; // «напомни в час дня»: not a duration
      if (/(сколько|когда|осталось)/.test(t)) return null;
      const d = duration(t);
      if (!d) return null;
      // Whatever is left after the command and the time is what to remind about.
      const rest = d.rest
        .replace(/^\s*(поставь|заведи|включи|запусти|установи)?\s*(таймер|напомни|засеки|разбуди)\s*(мне|меня)?/, '')
        .replace(/(^|\s)(через|на)(?=\s|$)/g, ' ')
        .replace(/^\s*и(?=\s|$)/, ' ')
        .replace(/^\s*(чтобы|что|про|о том что)\s+/, '')
        .replace(/\s+/g, ' ').trim();
      ctx.ui.timer(d.sec, /разбуди/.test(t) ? 'Сэр, пора вставать.' : rest ? `Напоминаю: ${rest}` : 'Время вышло, сэр.');
      const time = sayDuration(d.sec);
      return { say: /напомни/.test(t) ? `Напомню через ${time}, сэр.` : /разбуди/.test(t) ? `Разбужу через ${time}, сэр.` : `Таймер на ${time}.` };
    },
  },
  {
    name: 'lock',
    re: /^(заблокируй|заблокировать|блокируй) (мой )?(комп[а-я]*|пк|экран|систему|ноут[а-я]*)$/,
    run: async () => { setTimeout(() => runPowerShell('rundll32.exe user32.dll,LockWorkStation'), 1200); return { say: 'Блокирую.' }; },
  },
  {
    name: 'desktop',
    re: /(сверни все( окна)?|покажи рабочий стол|сверни всё)/,
    run: async () => { await runHelper(['key', 'win+d']); return { say: '' }; },
  },
  {
    name: 'screenshot',
    re: /^(сделай |сними |сохрани )?(мне )?(скриншот|скрин|снимок экрана)( экрана| всего экрана)?$/, // «как сделать скриншот» is a question
    run: async () => {
      const file = await screenshot();
      setTimeout(() => shell.showItemInFolder(file), 300);
      return { say: 'Скриншот сохранён в папку «Снимки экрана», сэр.' };
    },
  },
  {
    name: 'brightness',
    re: /^(яркость|сделай ярче|сделай темнее|ярче|темнее|прибавь яркость|убавь яркость)/,
    run: async (t) => {
      const cur = await runPowerShell('(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop).CurrentBrightness', 15000);
      if (cur.code !== 0 || !cur.stdout) return { say: 'На этом мониторе яркость меняется только кнопками на нём самом, сэр.' };
      let n = parseNumber(t.replace(/^яркость\s*(на\s*)?/, ''));
      const now = parseInt(cur.stdout, 10) || 50;
      if (n === null) n = /ярче|прибавь/.test(t) ? now + 20 : /темнее|убавь/.test(t) ? now - 20 : null;
      if (n === null) return { say: `Яркость ${now} %.` };
      n = Math.max(0, Math.min(100, Math.round(n)));
      await runPowerShell(`Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{Timeout=1;Brightness=${n}} | Out-Null`, 15000);
      return { say: `Яркость ${n} %.` };
    },
  },
  {
    name: 'shutdown',
    re: /^(выключи|выруби|отключи|заверши работу) (комп|пк|компьютер|систему)|^(перезагрузи|перезапусти) (комп|пк|компьютер|систему)/,
    run: async (t) => {
      const restart = /перезагру|перезапус/.test(t);
      await runPowerShell(`shutdown.exe ${restart ? '/r' : '/s'} /t 60`);
      return { say: `${restart ? 'Перезагружу' : 'Выключу'} компьютер через минуту, сэр. Скажите «отмени выключение», если передумали.` };
    },
  },
  {
    name: 'shutdown-cancel',
    re: /(отмени|отмена|не надо) (выключени|перезагрузк|выключать|перезагружать)/,
    run: async () => { await runPowerShell('shutdown.exe /a'); return { say: 'Отменил, сэр.' }; },
  },
  {
    name: 'sleep',
    re: /^(включи |перейди в |уйди в )?спящий режим$|^включи режим сна$|^(отправь|переведи|погрузи) (комп[а-я]*|пк|ноут[а-я]*) в (спящий режим|сон|режим сна)$|^усыпи (комп[а-я]*|пк|ноут[а-я]*)$/,
    run: async () => { setTimeout(() => runPowerShell('rundll32.exe powrprof.dll,SetSuspendState 0,1,0'), 3500); return { say: 'Спокойной ночи, сэр.' }; },
  },
  {
    name: 'close-app',
    not: /(принтер|печат)/,
    re: /^(закрой|выключи|заверши|выйди из) (?!комп|пк|звук|систему|все окна|панел|окно джарвиса)(.+)$/,
    run: async (t) => {
      const name = t.replace(/^(закрой|выключи|заверши|выйди из)\s+(приложение|программу|игру)?\s*/, '');
      const closed = await closeApp(name);
      return closed ? { say: `Закрываю ${closed}.` } : null;
    },
  },
  {
    name: 'printer',
    // «поставь скорость спорт» without the word «печать» counts too, once a printer is connected.
    re: /(принтер|печат|допечат)|(скорость|режим) (на )?(тих|стандартн|спорт|безумн)|(тих|стандартн|спортивн|безумн)[а-я]* (скорость|режим)/,
    not: /(документ|бумаг|лист|страниц|pdf)/,
    run: async (t, ctx) => {
      if (!ctx.printer || (!/(принтер|печат)/.test(t) && !(ctx.printer.enabled && ctx.printer.enabled()))) return null;
      return ctx.printer.answer(t);
    },
  },
];

function clean(text) {
  return String(text).toLowerCase().replace(/ё/g, 'е')
    .replace(/^\s*(джарвис|jarvis)[\s,]*/i, '')
    .replace(/[!?«»"“”;]/g, ' ')
    .replace(/[.,:](?!\d)|(?<!\d)[.,:]/g, ' ') // keep "2.5", "13,8" and "18:30"
    .replace(/(^|\s)(пожалуйста|плиз|сэр)(?=\s|$)/g, ' ')
    .replace(/^\s*(а|ну|эй|слушай|скажи|подскажи)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Returns { say, panel? } if a local skill handled it, else null.
async function handle(text, ctx) {
  const t = clean(text);
  if (!t || t.length > 300) return null;
  ctx = { ...ctx, raw: text };
  const td = wordsToDigits(t); // "в семь тридцать" -> "в 7 30" for the skills that need numbers
  for (const s of SKILLS) {
    const x = s.digits ? td : t;
    if (!s.re.test(x) || (s.not && s.not.test(x))) continue;
    try {
      const r = await s.run(x, ctx);
      if (r) return { ...r, skill: s.name };
    } catch (e) {
      console.error('skill', s.name, e);
      // Our own errors are in Russian and worth saying ("Такого файла нет"); anything else goes to the brain.
      if (/[а-яё]/i.test(e.message)) return { say: `Не получилось, сэр: ${e.message.replace(/\.$/, '')}.`, skill: s.name };
      return null;
    }
  }
  return null;
}

module.exports = { handle, battery, batteryPhrase, parseNumber, clean, calc, wordsToDigits };
