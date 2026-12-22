// Second chance for a command that was heard badly: «открой бельдилете к Steam» -> «открой библиотеку steam».
// Compares by sound with the commands Jarvis knows. Only harmless ones are ever guessed: nothing here
// closes, deletes, types or shuts down. Returns a corrected phrase, or null when it is not sure.
const apps = require('./apps');
const skills = require('./skills');

const VOWEL = /[aeiouy]/;
const NEAR = ['bp', 'dt', 'gk', 'vf', 'zs', 'mn', 'rl', 'hk', 'hg'];
function swap(a, b) {
  if (a === b) return 0;
  if (VOWEL.test(a) && VOWEL.test(b)) return 0.4;
  return NEAR.some((p) => p.includes(a) && p.includes(b)) ? 0.4 : 1;
}
const gap = (c) => (VOWEL.test(c) ? 0.5 : 1);

const sound = (s) => apps.phonetic(s).replace(/\s+/g, '');
// 0: sounds the same, 1: nothing in common.
function distance(x, y) {
  const a = sound(x); const b = sound(y);
  if (!a || !b) return 1;
  let prev = [0];
  for (let j = 1; j <= b.length; j++) prev[j] = prev[j - 1] + gap(b[j - 1]);
  for (let i = 1; i <= a.length; i++) {
    const cur = [prev[0] + gap(a[i - 1])];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + gap(a[i - 1]), cur[j - 1] + gap(b[j - 1]), prev[j - 1] + swap(a[i - 1], b[j - 1]));
    prev = cur;
  }
  return prev[b.length] / Math.max(a.length, b.length);
}

// The closest option, if it is close enough and clearly closer than any other meaning.
function closest(said, options, max, margin = 0.08) {
  const ranked = options.map((o) => ({ ...o, d: distance(said, o.text) })).sort((a, b) => a.d - b.d);
  const best = ranked[0];
  if (!best || best.d > max) return null;
  const rival = ranked.find((o) => o.key !== best.key);
  return !rival || rival.d - best.d >= margin ? best : null;
}

const OPEN = /^(открой|запусти|включи|покажи|зайди в|зайди на|перейди в|перейди на)\s+(.+)$/;
const OPEN_VERBS = ['открой', 'запусти', 'включи', 'покажи'];
// Other real first words: never "corrected" into an opening verb («закрой» sounds close to «открой»).
const OTHER_VERB = /^(закр|выкл|выруб|удал|убер|убав|отключ|останов|отмен|сверн|заверш|перезагр|перезап|скопир|встав|вырез|напеч|запиш|напиш|напомн|найд|поищ|созда|сдела|сохран|нажм|скаж|расскаж|объясн|перевед|посчит|постав|пришл|отправ|почему|зачем|как|что|кто|где|когда|сколько)/;
const QUESTION = /(^|\s)(почему|зачем|как|какой|какая|какое|кто|что|где|когда|сколько|чем|если|расскажи|объясни|посоветуй|лучше)(\s|$)/;

const STEAM_WORDS = ['библиотеку', 'загрузки', 'друзей', 'магазин', 'настройки', 'профиль', 'сообщество', 'инвентарь', 'скриншоты', 'консоль'];
const PLACES = ['ютуб', 'вконтакте', 'гугл', 'яндекс', 'почту', 'твич', 'гитхаб', 'википедию', 'карты', 'переводчик', 'озон', 'вайлдберриз', 'авито', 'кинопоиск',
  'диспетчер задач', 'панель управления', 'проводник', 'корзину', 'калькулятор', 'блокнот', 'терминал', 'ножницы', 'параметры',
  'рабочий стол', 'документы', 'загрузки', 'изображения'];
const PHRASES = [
  ...STEAM_WORDS.map((w) => `${w} стим`), 'библиотека стим', 'какие игры установлены', 'мои игры', 'во что поиграть',
  'громче', 'сделай громче', 'тише', 'сделай тише', 'прибавь звук', 'убавь звук', 'выключи звук', 'включи звук',
  'пауза', 'поставь на паузу', 'следующий трек', 'следующая песня', 'предыдущий трек', 'предыдущая песня',
  'который час', 'сколько времени', 'какое сегодня число', 'заряд батареи',
  'сверни окно', 'разверни окно', 'окно влево', 'окно вправо', 'переключи окно', 'сверни все окна', 'покажи рабочий стол',
  'новая вкладка', 'следующая вкладка', 'предыдущая вкладка', 'обнови страницу', 'прокрути вниз', 'прокрути вверх',
  'сделай скриншот', 'сделай ярче', 'сделай темнее', 'полный экран', 'смени язык', 'подбрось монетку', 'сколько осталось на таймере',
];

// Does the corrected phrase really lead to a command on this PC?
async function works(phrase) {
  if (await skills.quick(phrase)) return true;
  const m = await apps.match(phrase).catch(() => null);
  return !!m;
}

async function repairOne(text) {
  const t = skills.clean(text);
  const words = t.split(' ').filter(Boolean);
  if (!t || words.length > 6 || t.length > 60 || /\d{3,}|[a-zа-я]\.[a-z]{2,}/i.test(text)) return null;

  // A whole phrase that sounds almost like a known one. The words after a shared first word must match on their own:
  // «выключи п к» is not «выключи звук».
  if (t.length >= 5) {
    const best = closest(t, PHRASES.map((p) => ({ text: p, key: p.replace('библиотека', 'библиотеку') })), 0.2);
    if (best) {
      const bw = best.text.split(' ');
      const rest = words.length > 1 && bw.length > 1 && words[0] === bw[0] ? distance(words.slice(1).join(' '), bw.slice(1).join(' ')) : 0;
      if (rest <= 0.3 && await works(best.text)) return best.text;
    }
  }
  if (QUESTION.test(t)) return null;

  // «открай стим», «запуссти …»: the verb itself.
  let m = t.match(OPEN);
  if (!m && words.length > 1 && !OTHER_VERB.test(t)) {
    const v = closest(words[0], OPEN_VERBS.map((x) => ({ text: x, key: x })), 0.3);
    if (v) m = [t, v.text, words.slice(1).join(' ')];
  }
  if (!m) return null;
  const what = m[2].replace(/^(приложение|программу|игру|сайт|мне)\s+/, '');

  // Something of Steam's: there are only ten pages, so a rougher likeness is enough.
  if (skills.STEAM_RE.test(what)) {
    const rest = what.replace(skills.STEAM_RE, ' ').replace(/(^|\s)(в|из|на|у)(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rest) return t === `${m[1]} ${m[2]}` ? null : `открой стим`; // only the verb was wrong
    if (sound(rest).length < 4) return null;
    const game = await apps.find(rest).catch(() => null); // «открой террарию в стиме»
    if (game && game.score >= 66) return `запусти ${rest}`;
    const page = closest(rest, STEAM_WORDS.map((w) => ({ text: w, key: w })), sound(rest).length >= 7 ? 0.5 : 0.35, 0.1);
    return page ? `открой ${page.text} стим` : null;
  }

  const n = sound(what).length;
  if (n < 4) return null;
  const list = await apps.list().catch(() => []);
  const options = [
    ...PLACES.map((p) => ({ text: p, key: p })),
    ...Object.entries(apps.ALIASES).filter(([k]) => k.length >= 4).map(([k, v]) => ({ text: k, key: v })),
    ...list.map((a) => ({ text: a.Name, key: String(a.Name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() })),
  ];
  const best = closest(what, options, n >= 7 ? 0.28 : n >= 5 ? 0.22 : 0.13);
  if (!best) return null;
  const phrase = `открой ${best.text.toLowerCase()}`;
  return await works(phrase) ? phrase : null;
}

// texts: what each recogniser heard, the more exact one first.
async function repair(texts) {
  for (const t of new Set(texts.filter(Boolean))) {
    const r = await repairOne(t);
    if (r) return r;
  }
  return null;
}

module.exports = { repair, distance, PHRASES };
