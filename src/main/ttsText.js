// Prepares text for the Russian neural voice: numbers, units, abbreviations and English words
// are spelled out the way a person would say them, so Piper doesn't stumble or switch accents.

const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

// Picks the noun form for a count: 1 рубль, 2 рубля, 5 рублей.
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

function triad(n, fem) {
  const out = [];
  const h = Math.floor(n / 100);
  const t = Math.floor((n % 100) / 10);
  const o = n % 10;
  if (h) out.push(HUNDREDS[h]);
  if (t === 1) out.push(TEENS[o]);
  else {
    if (t) out.push(TENS[t]);
    if (o) out.push((fem ? ONES_F : ONES_M)[o]);
  }
  return out.join(' ');
}

function numberToWords(n, fem = false) {
  n = Math.floor(Math.abs(n));
  if (n === 0) return 'ноль';
  if (n >= 1e12) return String(n).split('').map((d) => (d === '0' ? 'ноль' : ONES_M[+d])).join(' ');
  const parts = [];
  const scales = [
    [1e9, ['миллиард', 'миллиарда', 'миллиардов'], false],
    [1e6, ['миллион', 'миллиона', 'миллионов'], false],
    [1e3, ['тысяча', 'тысячи', 'тысяч'], true],
  ];
  for (const [size, forms, f] of scales) {
    const k = Math.floor(n / size);
    if (k) { parts.push(k === 1 && size >= 1e3 ? '' : triad(k, f), plural(k, ...forms)); n %= size; } // «тысяча», not «одна тысяча»
  }
  if (n) parts.push(triad(n, fem));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// "13,8" -> "тринадцать и восемь", "0,5" -> "ноль и пять".
function decimalToWords(int, frac, fem, sep = ',') {
  return `${numberToWords(+int, fem)} ${sep === '.' ? 'точка' : 'и'} ${frac.length > 1 && frac[0] === '0' ? 'ноль ' + numberToWords(+frac) : numberToWords(+frac)}`;
}

const UNITS = [
  [/^(%|процент\w*)$/i, ['процент', 'процента', 'процентов']],
  [/^(гб|gb|гигабайт\w*)$/i, ['гигабайт', 'гигабайта', 'гигабайт']],
  [/^(мб|mb|мегабайт\w*)$/i, ['мегабайт', 'мегабайта', 'мегабайт']],
  [/^(тб|tb)$/i, ['терабайт', 'терабайта', 'терабайт']],
  [/^(кб|kb)$/i, ['килобайт', 'килобайта', 'килобайт']],
  [/^(°c?|°с|градус\w*)$/i, ['градус', 'градуса', 'градусов']],
  [/^(мм)$/i, ['миллиметр', 'миллиметра', 'миллиметров']],
  [/^(см)$/i, ['сантиметр', 'сантиметра', 'сантиметров']],
  [/^(км)$/i, ['километр', 'километра', 'километров']],
  [/^(км\/ч)$/i, ['километр в час', 'километра в час', 'километров в час']],
  [/^(мин|минут\w*)$/i, ['минута', 'минуты', 'минут'], true],
  [/^(сек|с|секунд\w*)$/i, ['секунда', 'секунды', 'секунд'], true],
  [/^(ч|час\w*)$/i, ['час', 'часа', 'часов']],
  [/^(фпс|fps)$/i, ['кадр в секунду', 'кадра в секунду', 'кадров в секунду']],
  [/^(вт|w)$/i, ['ватт', 'ватта', 'ватт']],
  [/^(мгц|mhz)$/i, ['мегагерц', 'мегагерца', 'мегагерц']],
  [/^(ггц|ghz)$/i, ['гигагерц', 'гигагерца', 'гигагерц']],
  [/^(руб|р|₽)$/i, ['рубль', 'рубля', 'рублей']],
  [/^(\$)$/i, ['доллар', 'доллара', 'долларов']],
];

// Words the voice should say "the Russian way".
const DICT = {
  steam: 'стим', discord: 'дискорд', claude: 'клод', windows: 'виндоус', chrome: 'хром', google: 'гугл', youtube: 'ютуб',
  telegram: 'телеграм', arc: 'арк', raiders: 'рейдерс', ok: 'окей', okay: 'окей', wifi: 'вай-фай', 'wi-fi': 'вай-фай',
  bluetooth: 'блютуз', jarvis: 'джарвис', iron: 'айрон', man: 'мэн', minecraft: 'майнкрафт', counter: 'контр', strike: 'страйк',
  dota: 'дота', nvidia: 'энвидиа', intel: 'интел', xbox: 'иксбокс', playstation: 'плейстейшн', epic: 'эпик', games: 'геймс',
  game: 'гейм', battle: 'батл', pass: 'пасс', loadout: 'лоадаут', build: 'билд', meta: 'мета', patch: 'патч', update: 'апдейт',
  bambu: 'бамбу', lab: 'лаб', klipper: 'клиппер', octoprint: 'октопринт', prusa: 'пруса', creality: 'криэлити', pla: 'пэ-эл-а',
  petg: 'пэ-е-тэ-гэ', abs: 'а-бэ-эс', tpu: 'тэ-пэ-у', gcode: 'джи-код', ams: 'эй-эм-эс', alice: 'алиса', yandex: 'яндекс',
  spotify: 'спотифай', twitch: 'твич', obs: 'о-бэ-эс', microsoft: 'майкрософт', office: 'офис', word: 'ворд', excel: 'эксель',
  vs: 'вэ-эс', code: 'код', github: 'гитхаб', python: 'пайтон', javascript: 'джаваскрипт', ai: 'эй-ай', api: 'эй-пи-ай',
  pc: 'пэ-ка', gpu: 'джи-пи-ю', cpu: 'си-пи-ю', ram: 'рам', ssd: 'эс-эс-дэ', hdd: 'аш-дэ-дэ', usb: 'ю-эс-би', rtx: 'эр-тэ-икс',
  gtx: 'джи-ти-икс', amd: 'эй-эм-ди', ryzen: 'райзен', fps: 'эф-пэ-эс', dlss: 'ди-эл-эс-эс', pvp: 'пи-ви-пи', pve: 'пи-ви-и',
  mmorpg: 'эм-эм-о-эр-пэ-гэ', rpg: 'эр-пэ-гэ', dps: 'ди-пи-эс', hp: 'эйч-пи', xp: 'экспа', dlc: 'ди-эл-си', beta: 'бета',
  online: 'онлайн', offline: 'офлайн', stream: 'стрим', streamer: 'стример', email: 'имейл', apple: 'эппл', iphone: 'айфон',
  android: 'андроид', samsung: 'самсунг', mac: 'мак', linux: 'линукс', zip: 'зип', pdf: 'пэ-дэ-эф', mp3: 'эм-пэ-три',
};
const RU_LETTERS = { а: 'а', б: 'бэ', в: 'вэ', г: 'гэ', д: 'дэ', е: 'е', ж: 'жэ', з: 'зэ', и: 'и', к: 'ка', л: 'эль', м: 'эм', н: 'эн', о: 'о', п: 'пэ', р: 'эр', с: 'эс', т: 'тэ', у: 'у', ф: 'эф', х: 'ха', ц: 'цэ', ч: 'че', ш: 'ша', э: 'э', ю: 'ю', я: 'я' };
const RU_ABBR_KEEP = new Set(['ООН', 'НАТО', 'ВУЗ', 'ГОСТ', 'МИД', 'ЗАГС', 'СИЗО', 'ТАСС', 'МХАТ']);
const EN_LETTERS = { a: 'эй', b: 'би', c: 'си', d: 'ди', e: 'и', f: 'эф', g: 'джи', h: 'эйч', i: 'ай', j: 'джей', k: 'кей', l: 'эл', m: 'эм', n: 'эн', o: 'оу', p: 'пи', q: 'кью', r: 'ар', s: 'эс', t: 'ти', u: 'ю', v: 'ви', w: 'дабл-ю', x: 'икс', y: 'уай', z: 'зед' };

// Rough English -> Russian reading for words not in the dictionary.
function translit(w) {
  let s = w.toLowerCase();
  if (s.length > 3) s = s.replace(/e$/, '');
  const rules = [
    [/tion/g, 'шн'], [/sh/g, 'ш'], [/ch/g, 'ч'], [/th/g, 'т'], [/ph/g, 'ф'], [/ck/g, 'к'], [/qu/g, 'кв'], [/oo/g, 'у'], [/ee/g, 'и'],
    [/ea/g, 'и'], [/ai|ay/g, 'эй'], [/ou/g, 'ау'], [/ow/g, 'оу'], [/oi|oy/g, 'ой'], [/igh/g, 'ай'], [/x/g, 'кс'], [/w/g, 'в'],
    [/c(?=[eiy])/g, 'с'], [/c/g, 'к'], [/j/g, 'дж'], [/y$/g, 'и'], [/^y/g, 'й'], [/y/g, 'и'], [/a/g, 'а'], [/b/g, 'б'], [/d/g, 'д'],
    [/e/g, 'е'], [/f/g, 'ф'], [/g/g, 'г'], [/h/g, 'х'], [/i/g, 'и'], [/k/g, 'к'], [/l/g, 'л'], [/m/g, 'м'], [/n/g, 'н'], [/o/g, 'о'],
    [/p/g, 'п'], [/q/g, 'к'], [/r/g, 'р'], [/s/g, 'с'], [/t/g, 'т'], [/u/g, 'у'], [/v/g, 'в'], [/z/g, 'з'],
  ];
  for (const [re, to] of rules) s = s.replace(re, to);
  return s;
}

function prepare(text) {
  let t = ` ${String(text)} `;
  // Symbols and punctuation that read badly.
  t = t
    .replace(/[«»"“”„]/g, '')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/&/g, ' и ')
    .replace(/№\s*/g, 'номер ')
    .replace(/(\d)\s*[x×]\s*(\d)/gi, '$1 на $2')
    .replace(/\+/g, ' плюс ')
    .replace(/(\S)\/(\S)/g, '$1 $2')
    .replace(/\.{3}|…/g, '.');
  // Model codes: 3D -> три-дэ, P1S -> пи-один-эс, RTX4070 -> эр-тэ-икс четыре тысячи семьдесят.
  t = t.replace(/(^|[^A-Za-z\d])([23])[DdДд](?=[^A-Za-zА-Яа-я]|$)/g, (_m, pre, d) => `${pre}${d === '3' ? 'три' : 'два'}-дэ`);
  t = t.replace(/(^|[^A-Za-z\d])((?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z\d]{2,10})(?=[^A-Za-z\d]|$)/g, (_m, pre, code) => {
    const runs = code.match(/[A-Za-z]+|\d+/g);
    return pre + runs.map((r) => {
      if (/\d/.test(r)) return numberToWords(+r);
      const k = r.toLowerCase();
      if (DICT[k]) return DICT[k];
      return r.length <= 3 ? k.split('').map((c) => EN_LETTERS[c] || c).join('-') : translit(r);
    }).join('-');
  });
  // 1 000 000 -> 1000000, -5 -> минус 5.
  t = t.replace(/(\d{1,3})((?:[ \u00a0\u202f]\d{3})+)(?!\d)/g, (_m, a, b) => a + b.replace(/[ \u00a0\u202f]/g, ''));
  t = t.replace(/(^|[\s(])[-−](\d)/g, '$1минус $2');
  // Time: 19:30 -> девятнадцать тридцать, 9:05 -> девять ноль пять.
  t = t.replace(/\b(\d{1,2}):(\d{2})\b/g, (_m, h, m) => `${numberToWords(+h)} ${m === '00' ? 'ноль-ноль' : m[0] === '0' ? 'ноль ' + numberToWords(+m[1]) : numberToWords(+m)}`);
  // Number + unit (with the right noun form), decimals, then plain numbers.
  t = t.replace(/(\d+)(?:([.,])(\d+))?\s?(%|°[cс]?|[a-zа-яё₽$\/]+)?(?=[\s.,!?;:)]|$)/gi, (m, int, sep, frac, unit, offset, all) => {
    // «3 с половиной», «5 с друзьями»: here «с» is a preposition, not seconds.
    if (unit && /^с$/i.test(unit) && /^\s+[а-яё]/i.test(all.slice(offset + m.length))) return `${frac ? decimalToWords(int, frac, false, sep) : numberToWords(+int)} с`;
    let forms = null;
    let fem = false;
    if (unit) for (const [re, f, female] of UNITS) if (re.test(unit)) { forms = f; fem = !!female; break; }
    const spoken = frac ? decimalToWords(int, frac, fem, sep) : numberToWords(+int, fem);
    if (!forms) return unit ? `${spoken} ${unit}` : spoken;
    const noun = frac ? forms[1] : plural(+int, ...forms);
    return `${spoken} ${noun}`;
  });
  t = t.replace(/\d+/g, (d) => numberToWords(+d));
  // Abbreviations: ПК -> пэ-ка, GPU -> джи-пи-ю.
  t = t.replace(/[A-Za-z][A-Za-z'-]*/g, (w) => {
    const k = w.toLowerCase();
    if (DICT[k]) return DICT[k];
    if (/^[A-Z]{2,5}$/.test(w)) return w.toLowerCase().split('').map((c) => EN_LETTERS[c] || c).join('-');
    return translit(w);
  });
  t = t.replace(/(^|[^А-ЯЁа-яё])([А-ЯЁ]{2,5})(?=[^А-ЯЁа-яё]|$)/g, (m, pre, w) => {
    if (RU_ABBR_KEEP.has(w)) return pre + w.toLowerCase();
    return pre + w.toLowerCase().split('').map((c) => RU_LETTERS[c] || c).join('-');
  });
  return t.replace(/\s+/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim();
}

// Splits into sentences so the first one can start playing while the rest is synthesized.
function sentences(text, max = 220) {
  const raw = String(text).match(/[^.!?…]+[.!?…]*\s*/g) || [String(text)];
  const out = [];
  let cur = '';
  for (const s of raw) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ''; }
    cur += s;
    if (cur.length > (out.length ? 40 : 12)) { out.push(cur.trim()); cur = ''; } // a short first chunk starts the voice sooner
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

module.exports = { prepare, sentences, numberToWords, plural };
