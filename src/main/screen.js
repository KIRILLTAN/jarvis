// Lets Jarvis see the window you are working in and press things inside it.
// First Windows UI Automation (names of buttons, menu items, tabs, links, fields), and when an app
// shows little that way (games, some custom UIs), the built-in Windows OCR reads the text on screen.
const { app } = require('electron');
const path = require('path');
const { execFile } = require('child_process');
const { runHelper } = require('./tools');

let last = { items: [], at: 0 }; // what the last look saw, so "@@click 3" works by number

const SELF = /^(jarvis|electron)$/i;

function ocrScript() { return path.join(app.getAppPath(), 'resources', 'bin', 'ocr.ps1'); }

function ocr() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ocrScript()],
      { windowsHide: true, timeout: 20000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null);
        try { resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop())); } catch { resolve(null); }
      });
  });
}

// The island itself may have focus (you typed the question): the window under it is the one meant.
async function userWindow() {
  const a = JSON.parse(await runHelper(['active'], 3000));
  if (!SELF.test(a.process)) return { w: a, front: true };
  const list = JSON.parse(await runHelper(['windows'], 4000));
  const w = list.find((x) => !SELF.test(x.process) && x.title && !/^(Program Manager|Пуск|Start)$/i.test(x.title));
  return w ? { w, front: false } : { w: a, front: true };
}

async function bringUserWindow() {
  try {
    const { w, front } = await userWindow();
    if (front) return w;
    await runHelper(['focus', w.process], 3000);
    await new Promise((r) => setTimeout(r, 350));
    return w;
  } catch { return null; }
}

// Returns a text description for the brain and keeps the element list for clicks by number.
async function look({ withOcr = 'auto' } = {}) {
  await bringUserWindow();
  let ui = { window: {}, items: [] };
  try { ui = JSON.parse(await runHelper(['uia', '120'], 12000)); } catch {}
  const items = (ui.items || []).filter((i) => i.type !== 'Document' || i.name.length < 60).map((i) => ({ ...i, via: 'uia' }));
  const useful = items.filter((i) => i.type !== 'Text').length;
  let lines = [];
  if (withOcr === true || (withOcr === 'auto' && useful < 12)) {
    const o = await ocr();
    if (o && o.lines) lines = o.lines.filter((l) => l.text && l.text.trim().length > 1).slice(0, 120).map((l) => ({ type: 'Text', name: l.text.trim(), x: l.x, y: l.y, via: 'ocr' }));
  }
  const all = [...items, ...lines];
  last = { items: all, at: Date.now() };
  const w = ui.window || {};
  const out = [`Активное окно: ${w.title || '?'} (${w.process || '?'}.exe)`];
  if (items.length) out.push('Элементы (номер, тип, название):', ...items.map((it, n) => `[${n + 1}] ${ruType(it.type)} «${it.name.slice(0, 90)}»`));
  if (lines.length) out.push('Текст на экране (распознан):', ...lines.map((it, n) => `[${items.length + n + 1}] «${it.name.slice(0, 90)}»`));
  if (!all.length) out.push('Ничего не удалось прочитать в этом окне.');
  return { text: out.join('\n').slice(0, 7000), window: w, count: all.length };
}

const TYPES = { Button: 'кнопка', MenuItem: 'пункт меню', Hyperlink: 'ссылка', ListItem: 'элемент списка', TabItem: 'вкладка', TreeItem: 'пункт дерева', CheckBox: 'флажок', RadioButton: 'переключатель', ComboBox: 'список', Edit: 'поле ввода', SplitButton: 'кнопка', DataItem: 'строка', Text: 'текст', Slider: 'ползунок', Document: 'страница' };
const ruType = (t) => TYPES[t] || t;

function score(name, q) {
  const n = name.toLowerCase().trim();
  if (n === q) return 100;
  if (n.startsWith(q)) return 80;
  if (n.includes(q) && (q.length >= 4 || n.split(/[^\p{L}\p{N}]+/u).includes(q))) return 60; // «ок» is not «блок»
  if (q.includes(n) && n.length >= 3 && n.length >= q.length * 0.6) return 40;
  return 0;
}

// Presses an element by its number from the last look, or by (part of) its name.
async function click(target, { settings } = {}) {
  if (settings && settings.get('allowPcControl') === false) throw new Error('Управление ПК выключено в настройках');
  const t = String(target || '').trim().replace(/^[«"']|[»"']$/g, '');
  if (!t) throw new Error('Не сказано, что нажать');
  const num = t.match(/^\[?(\d{1,3})\]?$/);
  if (num) {
    const it = last.items[Number(num[1]) - 1];
    if (!it || Date.now() - last.at > 5 * 60 * 1000) throw new Error('Сначала посмотри на экран через @@screen');
    await bringUserWindow();
    // Several «Открыть» on screen: by name the wrong one could be pressed, so go by position.
    if (it.via === 'uia' && last.items.filter((x) => x.name === it.name).length === 1) {
      try { const r = JSON.parse(await runHelper(['uiaclick', it.name], 12000)); return `Нажал «${r.pressed}»`; } catch {}
    }
    await runHelper(['click', String(it.x), String(it.y)], 5000);
    return `Нажал «${it.name}»`;
  }
  await bringUserWindow();
  try {
    const r = JSON.parse(await runHelper(['uiaclick', t], 12000));
    return `Нажал «${r.pressed}» (${ruType(r.type)})`;
  } catch {}
  // Not an accessible control: find the text on screen and click it.
  const o = await ocr();
  const q = t.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const l of (o && o.lines) || []) {
    const s = score(l.text, q);
    if (s > bestScore) { bestScore = s; best = l; }
  }
  if (!best || bestScore < 40) throw new Error(`Не нашёл на экране «${t}»`);
  await runHelper(['click', String(best.x), String(best.y)], 5000);
  return `Нажал на «${best.text}»`;
}

module.exports = { look, click, ocr, userWindow, bringUserWindow };
