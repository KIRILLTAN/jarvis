// Quick local skills: answered instantly on this PC, no network and no neural network needed.
// Each skill gets the cleaned command text and returns { say, panel? } or null if it doesn't apply.
const { app, desktopCapturer, screen, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { runPowerShell, runHelper } = require('./tools');

// ── Russian number words, as the recogniser writes them ("громкость пятьдесят") ──
const NUM = {
  ноль: 0, один: 1, одну: 1, одна: 1, одной: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
  десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17,
  восемнадцать: 18, девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70,
  восемьдесят: 80, девяносто: 90, сто: 100, двести: 200, триста: 300, четыреста: 400, пятьсот: 500,
};

// Turns "двадцать пять" / "25" / "полчаса" into a number; returns null if none found.
function parseNumber(s) {
  const d = String(s).match(/\d+(?:[.,]\d+)?/);
  if (d) return parseFloat(d[0].replace(',', '.'));
  let total = 0;
  let found = false;
  for (const w of String(s).toLowerCase().split(/[\s-]+/)) {
    if (w in NUM) { total += NUM[w]; found = true; } else if (found) break;
  }
  return found ? total : null;
}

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
  const list = JSON.parse(await runHelper(['windows']));
  let best = null;
  for (const w of list) {
    if (/^(jarvis|electron|explorer|textinputhost|applicationframehost|shellexperiencehost)$/i.test(w.process)) continue;
    const s = Math.max(apps.score(name, w.process), apps.score(name, w.title) - 6);
    if (s >= 66 && (!best || s > best.s)) best = { w, s };
  }
  if (!best) return null;
  await runPowerShell(`$p = Get-Process -Id ${Number(best.w.pid)} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`, 10000);
  return best.w.title && best.w.title.length <= 30 ? best.w.title : best.w.process;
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
          '- «Открой стим / дискорд / клод», «закрой браузер»',
          '- «Сколько памяти занято?», «какой заряд?»',
          '- «Громкость 40», «громче», «тише», «выключи звук»',
          '- «Пауза», «следующий трек», «предыдущий трек»',
          '- «Который час?», «какое сегодня число?»',
          '- «Таймер на 10 минут», «напомни через полчаса»',
          '- «Сделай скриншот», «сверни все окна», «заблокируй компьютер»',
          '- «Яркость 70» (на ноутбуке), «выключи компьютер», «отмени выключение»',
          '- «Как там печать?», «поставь печать на паузу» (3D-принтер)',
          '### Через нейросеть',
          '- Любые вопросы, поиск в интернете, сборки и билды для игр',
          '- Таблицы и подробности в панелях на экране',
          '- Действия на ПК: окна, клавиши, команды',
          '### Голосом',
          '- «Джарвис, …» в любой момент, «стоп» или «хватит», чтобы перебить',
          '- Нажатие на островок тоже останавливает речь, F2 прячет островок',
        ].join('\n'),
      },
    }),
  },
  {
    name: 'time',
    re: /(который (сейчас )?час|сколько (сейчас )?(времени|время)|время сейчас|скажи время|подскажи время)/,
    run: () => {
      const d = new Date();
      return { say: `Сейчас ${d.getHours()}:${pad(d.getMinutes())}, сэр.` };
    },
  },
  {
    name: 'date',
    re: /(какое (сегодня |сейчас )?число|какой (сегодня |сейчас )?день( недели)?|какая (сегодня |сейчас )?дата|какое сегодня)/,
    run: () => {
      const d = new Date();
      return { say: `Сегодня ${DAYS[d.getDay()]}, ${ORD[d.getDate()]} ${MONTHS[d.getMonth()]}, сэр.` };
    },
  },
  {
    name: 'battery',
    re: /(заряд|батаре|аккумулятор|сколько (осталось )?(зарядки|работать от батареи))/,
    not: /(заряди|зарядн[а-яё]+ устройств|купи|цена|стоит)/,
    run: async () => ({ say: batteryPhrase(await battery()) }),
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
    re: /^(выключи|отключи|убери) звук|^без звука|^замьють/,
    run: async () => { await volume('mute', 'on'); return { say: 'Звук выключен.' }; },
  },
  {
    name: 'unmute',
    re: /^(включи|верни) звук/,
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
    re: /(таймер|напомни|засеки|разбуди).*?(через|на)?\s*(\d+|[а-я]+(\s+[а-я]+)?)?\s*(секунд[а-яё]*|минут[а-яё]*|час[а-яё]*|полчаса|полминуты)/,
    run: async (t, ctx) => {
      const m = t.match(/(\d+(?:[.,]\d+)?|(?:[а-я]+\s+)?[а-я]+)?\s*(секунд[а-яё]*|минут[а-яё]*|час[а-яё]*|полчаса|полминуты)/);
      if (!m) return null;
      let n = m[1] ? parseNumber(m[1]) : null;
      const unit = m[2];
      if (unit === 'полчаса') n = 30 * 60;
      else if (unit === 'полминуты') n = 30;
      else {
        if (n === null) n = 1; // «таймер на минуту»
        n *= /^сек/.test(unit) ? 1 : /^мин/.test(unit) ? 60 : 3600;
      }
      // Whatever is left after the command and the time is what to remind about.
      const rest = t.replace(m[0], ' ')
        .replace(/^\s*(поставь|заведи|включи)?\s*(таймер|напомни|засеки|разбуди)\s*(мне)?/, '')
        .replace(/(^|\s)(через|на)(?=\s|$)/g, ' ')
        .replace(/^\s*(чтобы|что|про|о том что)\s+/, '')
        .replace(/\s+/g, ' ').trim();
      const text = rest ? `Напоминаю: ${rest}` : 'Время вышло, сэр.';
      ctx.ui.timer(Math.round(n), text);
      const mins = Math.round(n / 60);
      return { say: n < 60 ? `Таймер на ${Math.round(n)} с.` : n % 3600 === 0 ? `Таймер на ${n / 3600} ч.` : `Таймер на ${mins} мин.` };
    },
  },
  {
    name: 'lock',
    re: /(заблокируй|заблокировать|блокируй) (комп|пк|экран|компьютер|систему)/,
    run: async () => { setTimeout(() => runPowerShell('rundll32.exe user32.dll,LockWorkStation'), 1200); return { say: 'Блокирую.' }; },
  },
  {
    name: 'desktop',
    re: /(сверни все( окна)?|покажи рабочий стол|сверни всё)/,
    run: async () => { await runHelper(['key', 'win+d']); return { say: '' }; },
  },
  {
    name: 'screenshot',
    re: /(сделай |сними )?(скриншот|скрин|снимок экрана)/,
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
    re: /(спящий режим|в сон|усыпи (комп|пк|компьютер))/,
    run: async () => { setTimeout(() => runPowerShell('rundll32.exe powrprof.dll,SetSuspendState 0,1,0'), 3500); return { say: 'Спокойной ночи, сэр.' }; },
  },
  {
    name: 'close-app',
    re: /^(закрой|выключи|заверши|выйди из) (?!комп|пк|звук|систему|все окна|панел|окно джарвиса)(.+)$/,
    run: async (t) => {
      const name = t.replace(/^(закрой|выключи|заверши|выйди из)\s+(приложение|программу|игру)?\s*/, '');
      const closed = await closeApp(name);
      return closed ? { say: `Закрываю ${closed}.` } : null;
    },
  },
  {
    name: 'printer',
    re: /(принтер|печат|допечат)/,
    not: /(документ|бумаг|лист|страниц|pdf)/,
    run: async (t, ctx) => (ctx.printer ? ctx.printer.answer(t) : null),
  },
];

function clean(text) {
  return String(text).toLowerCase().replace(/ё/g, 'е')
    .replace(/^\s*(джарвис|jarvis)[\s,]*/i, '')
    .replace(/[,!?.«»"“”:;]/g, ' ')
    .replace(/(^|\s)(пожалуйста|плиз|сэр)(?=\s|$)/g, ' ')
    .replace(/^\s*(а|ну|эй|слушай|скажи|подскажи)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Returns { say, panel? } if a local skill handled it, else null.
async function handle(text, ctx) {
  const t = clean(text);
  if (!t || t.length > 120) return null;
  for (const s of SKILLS) {
    if (!s.re.test(t) || (s.not && s.not.test(t))) continue;
    try {
      const r = await s.run(t, ctx);
      if (r) return { ...r, skill: s.name };
    } catch (e) {
      console.error('skill', s.name, e);
      return null;
    }
  }
  return null;
}

module.exports = { handle, battery, batteryPhrase, parseNumber, clean };
