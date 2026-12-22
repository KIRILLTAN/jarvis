// Jarvis — main process.
const {
  app, BrowserWindow, Menu, Tray, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme,
  net, powerMonitor, protocol, screen, session, shell, systemPreferences,
} = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const { Settings } = require('./settings');
const { Agent } = require('./agent');
const { WebAgent, log: logLine } = require('./webAgent');
const { LocalAgent } = require('./localAgent');
const localLLM = require('./localLLM');

// Memory: no spare renderer process kept warm "just in case", and no unused media features.
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,MediaSessionService,HardwareMediaKeyHandling,WebRtcHideLocalIpsWithMdns');
const apps = require('./apps');
const sysinfo = require('./sysinfo');
const understand = require('./understand');
const skills = require('./skills');
const { PrinterMonitor } = require('./printer');
const { ToolRunner, runHelper } = require('./tools');
const voiceModel = require('./voiceModel');
const whisper = require('./whisper');
const neuralVoice = require('./neuralVoice');
const updater = require('./updater');
const memory = require('./memory');
const { Timers } = require('./timers');

app.setAppUserModelId('com.kirilltan.jarvis');
// Tests can run next to the installed Jarvis with their own profile.
if (process.env.ISLAND_USERDATA) app.setPath('userData', process.env.ISLAND_USERDATA);
// v2 renamed the app (Claude Island -> Jarvis): carry settings, memory, voice models and the Alice login over.
(function migrateUserData() {
  try {
    const fs = require('fs');
    const dst = app.getPath('userData');
    const src = path.join(app.getPath('appData'), 'Claude Island');
    if (fs.existsSync(path.join(dst, 'settings.json')) || !fs.existsSync(src)) return;
    fs.mkdirSync(dst, { recursive: true });
    for (const name of ['settings.json', 'memory.json', 'models', 'IndexedDB', 'Partitions', 'Local Storage']) {
      const from = path.join(src, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dst, name), { recursive: true, force: false, errorOnExist: false });
    }
  } catch (e) { console.error('migrate', e); }
})();

// A stray error (a dropped connection, a helper killed by an antivirus) must not close Jarvis: log it and go on.
process.on('uncaughtException', (e) => { console.error('uncaught', e); logLine(`uncaught: ${(e && e.stack) || e}`); });
process.on('unhandledRejection', (e) => { console.error('unhandled', e); logLine(`unhandled: ${(e && e.stack) || e}`); });

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const ROOT = app.getAppPath();
const ICON = path.join(ROOT, 'resources', 'icon.png');
const ISLAND_W = 780;

let settings;
let island;
let settingsWin;
let tray;
let claudeAgent;
let webAgent;
let localAgent;
const llm = new localLLM.LocalLLM();
let tools;
let printer;
let pendingConfirms = new Map();
let confirmSeq = 0;
let askSeq = 0; // the latest question; answers to older ones are not shown
const timers = new Timers();

// Nobody will answer these any more (stop pressed, a new question): the waiting command must not hang.
function dropConfirms() {
  for (const resolve of pendingConfirms.values()) resolve(false);
  pendingConfirms.clear();
  send('agent:event', { type: 'confirm-drop' });
}

function cancelAll() {
  askSeq++;
  for (const a of [claudeAgent, webAgent, localAgent]) if (a.busy) a.cancel();
  dropConfirms();
}

// Our own windows only ever show our own pages.
function lockNavigation(win) {
  win.webContents.on('will-navigate', (e, url) => { if (!String(url || e.url).startsWith('app://bundle/')) e.preventDefault(); });
}

function targetDisplay() {
  const id = settings.get('displayId');
  return screen.getAllDisplays().find((d) => d.id === id) || screen.getPrimaryDisplay();
}

function islandBounds() {
  const d = targetDisplay();
  const height = Math.min(980, d.workArea.height);
  return { x: Math.round(d.bounds.x + (d.bounds.width - ISLAND_W) / 2), y: d.bounds.y, width: ISLAND_W, height };
}

function themePayload() {
  let accent = '0a84ff';
  try { accent = systemPreferences.getAccentColor().slice(0, 6); } catch { /* not on all systems */ }
  return {
    dark: nativeTheme.shouldUseDarkColors,
    accent: '#' + accent,
    style: settings.get('islandStyle'),
    useAccent: settings.get('useAccent'),
  };
}

function send(channel, payload) {
  if (island && !island.isDestroyed()) island.webContents.send(channel, payload);
}

function createIsland() {
  island = new BrowserWindow({
    ...islandBounds(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    alwaysOnTop: true,
    show: false,
    title: 'Джарвис',
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  island.setAlwaysOnTop(true, 'screen-saver');
  island.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  island.setIgnoreMouseEvents(true, { forward: true });
  lockNavigation(island);
  // If the page crashes (graphics driver reset, no memory), bring it back instead of leaving a dead island.
  let crashes = 0;
  island.webContents.on('render-process-gone', (_e, d) => {
    logLine(`island gone: ${d.reason}`);
    if (app.isQuitting || d.reason === 'clean-exit' || ++crashes > 5) return;
    dropConfirms();
    setTimeout(() => { if (!island.isDestroyed()) island.webContents.reload(); }, 1000);
  });
  let timersLoaded = false;
  island.webContents.on('did-finish-load', () => {
    if (!timersLoaded) { timersLoaded = true; setTimeout(() => { for (const t of timers.load()) showTimer(t); }, 1500); } else for (const t of timers.items) showTimer(t);
  });
  island.loadURL('app://bundle/src/renderer/island.html');
  island.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  island.once('ready-to-show', () => island.showInactive());
  // Some fullscreen apps push us down the z-order; reassert periodically.
  setInterval(() => {
    if (island && !island.isDestroyed()) island.setAlwaysOnTop(true, 'screen-saver');
  }, 5000);
}

function openSettings(section) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    if (section) settingsWin.webContents.send('settings:section', section);
    return;
  }
  settingsWin = new BrowserWindow({
    width: 880,
    height: 680,
    minWidth: 720,
    minHeight: 520,
    title: 'Джарвис — Настройки',
    icon: ICON,
    show: false,
    autoHideMenuBar: true,
    backgroundMaterial: 'mica',
    backgroundColor: '#00000000',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#000000', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  lockNavigation(settingsWin);
  settingsWin.loadURL('app://bundle/src/renderer/settings.html' + (section ? `#${section}` : ''));
  settingsWin.once('ready-to-show', () => settingsWin.show());
  settingsWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

let hotkeysNow = '';
const hotkeyId = () => `${settings.get('hotkey')}|${settings.get('hideHotkey')}`;
const showTimer = (t) => send('island:notify', { kind: 'timer-set', silent: true, end: t.end, text: t.text });

function registerHotkey() {
  globalShortcut.unregisterAll();
  hotkeysNow = hotkeyId();
  const key = settings.get('hotkey');
  const hideKey = settings.get('hideHotkey');
  const failed = [];
  if (key) {
    try { if (!globalShortcut.register(key, () => send('island:command', { type: 'toggle-input' }))) failed.push(key); } catch { failed.push(key); }
  }
  if (hideKey && hideKey !== key) {
    try { if (!globalShortcut.register(hideKey, () => send('island:command', { type: 'toggle-hidden' }))) failed.push(hideKey); } catch { failed.push(hideKey); }
  }
  // Another program may already own the key: tell the user instead of silently doing nothing.
  if (failed.length) setTimeout(() => send('island:notify', { kind: 'error', text: `Клавиша ${failed.join(', ')} занята другой программой` }), 2500);
}

function createTray() {
  const img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('Джарвис');
  const menu = Menu.buildFromTemplate([
    { label: 'Спросить Джарвиса…', click: () => send('island:command', { type: 'open-input' }) },
    { label: 'Скрыть / показать островок', click: () => send('island:command', { type: 'toggle-hidden' }) },
    { label: 'Новый диалог', click: () => agent().reset() },
    { label: 'Окно нейросети (Алиса)', click: () => webAgent.show() },
    { label: 'Закрыть все панели', click: () => send('panel:close', { id: null }) },
    { type: 'separator' },
    { label: 'Настройки', click: () => openSettings() },
    { label: 'Проверить обновления', click: () => checkUpdates(true) },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => send('island:command', { type: 'toggle-input' }));
}

async function checkUpdates(manual) {
  try {
    const info = await updater.check();
    if (info.available) send('island:notify', { kind: 'update', text: `Доступна версия ${info.latest}`, latest: info.latest });
    else if (manual) send('island:notify', { kind: 'info', text: `У тебя последняя версия ${info.current}` });
    return info;
  } catch (e) {
    if (manual) send('island:notify', { kind: 'error', text: 'Не удалось проверить обновления' });
    return { error: e.message };
  }
}

function setupAgent() {
  tools = new ToolRunner({
    settings,
    ui: {
      status: (text, icon) => send('agent:event', { type: 'status', text, icon }),
      showPanel: (panel) => send('panel:show', panel),
      closePanel: (id) => send('panel:close', { id: id || null }),
      getDisplay: () => targetDisplay(),
      setHidden: async (hidden) => {
        if (!island) return;
        island.setOpacity(hidden ? 0 : 1);
        await new Promise((r) => setTimeout(r, hidden ? 160 : 10));
      },
      confirm: ({ title, detail }) => new Promise((resolve) => {
        const id = ++confirmSeq;
        pendingConfirms.set(id, resolve);
        send('agent:event', { type: 'confirm', id, title, detail });
      }),
      timer: (seconds, message) => {
        const t = timers.add(seconds, message);
        send('island:notify', { kind: 'timer-set', text: `Таймер: ${formatDuration(Math.round((t.end - Date.now()) / 1000))}`, end: t.end });
      },
      listTimers: () => timers.items.slice().sort((a, b) => a.end - b.end),
      clearTimers: () => { const n = timers.clear(); send('island:notify', { kind: 'timers-clear', silent: true }); return n; },
    },
  });
  const getContext = async () => {
    try {
      const w = JSON.parse(await runHelper(['active'], 3000));
      return { activeWindow: `${w.title} (${w.process}.exe)` };
    } catch {
      return {};
    }
  };
  claudeAgent = new Agent({ settings, tools, getContext });
  webAgent = new WebAgent({ tools, getContext, skill: (text) => skills.handle(text, { ui: tools.ui, printer, settings }) });
  webAgent.isLite = () => settings.publicView().liteActive;
  webAgent.settingsRef = settings;
  localAgent = new LocalAgent({ tools, getContext, settings, llm, skill: (text) => skills.handle(text, { ui: tools.ui, printer, settings }) });
  localAgent.settingsRef = settings;
  for (const a of [claudeAgent, webAgent, localAgent]) {
    for (const ev of ['status', 'delta', 'text', 'done', 'error', 'cancelled', 'new-step', 'reset']) {
      a.on(ev, (data) => {
        // After stop or a new question the old run may still say something: the island has moved on already.
        if (a.cancelled && ev !== 'reset') return;
        send('agent:event', { type: ev, ...(typeof data === 'string' ? { text: data } : data || {}) });
      });
    }
  }
}

// "open steam" -> "открой steam", "volume up" -> "громче"… Anything else stays as said (the brain understands English).
function englishToLocal(text) {
  const t = String(text).trim().toLowerCase().replace(/^(please |hey |ok |okay )+/, '').replace(/ please$/, '');
  if (!/^[a-z0-9 ,.'?!-]+$/.test(t)) return text;
  const map = [
    [/^(open|launch|start|run) (?!(a|an|the|my) (timer|alarm|countdown|reminder))(?:the |my |up )?(.+)$/, 'открой $4'],
    [/^(close|quit|exit|kill) (?:the |my )?(.+)$/, 'закрой $2'],
    [/^(volume up|louder|turn (it )?up( the volume)?)$/, 'громче'],
    [/^(volume down|quieter|turn (it )?down( the volume)?)$/, 'тише'],
    [/^(mute|silence)$/, 'выключи звук'],
    [/^(pause|stop the music|resume|play)$/, 'пауза'],
    [/^(next|next (song|track))$/, 'следующий трек'],
    [/^(take a )?screenshot$/, 'скриншот'],
    [/^what time is it$|^what's the time$/, 'который час'],
    [/^(what's|what is) the date( today)?$/, 'какое сегодня число'],
    [/^(battery|battery level|how much battery)/, 'заряд батареи'],
    [/^(lock|lock the (pc|computer|screen))$/, 'заблокируй компьютер'],
    [/^(show|minimize) (the )?desktop$|^minimize all( windows)?$/, 'сверни все окна'],
    [/^(what's|what is) on (the|my) screen$/, 'что на экране'],
    [/^(click|press|tap) (on )?(.+)$/, 'нажми $3'],
  ];
  for (const [re, to] of map) if (re.test(t)) return t.replace(re, to);
  return text;
}

// A sensible first pick among found .gguf files: the biggest one that still fits in memory easily.
function pickDefault(list) {
  const ram = require('os').totalmem();
  const fits = list.filter((m) => m.kind !== 'gguf' || m.size < ram * 0.45);
  return (fits[0] || list[list.length - 1]).id;
}

// The active brain: free Alice web chat by default, Claude API when chosen in settings.
function agent() {
  const p = settings.get('provider');
  return p === 'claude' ? claudeAgent : p === 'local' ? localAgent : webAgent;
}

// Finished / paused / failed prints: ring, show and say it, even if the island is hidden.
function onPrinterEvent({ kind, status }) {
  const name = printer.name();
  const file = status.file ? `: ${status.file}` : '';
  const say = {
    finished: `Печать завершена${file}. Можно снимать модель, сэр.`,
    paused: 'Печать на паузе, сэр.',
    error: `Сэр, на принтере проблема${status.error ? `: ${status.error}` : ''}.`,
    started: `${name} начал печать${file}.`,
  }[kind];
  if (!say) return;
  if (kind === 'started') { send('island:notify', { kind: 'info', text: say }); return; }
  send('island:notify', { kind: 'printer', text: say, say, speak: true, bad: kind !== 'finished' });
}

// Laptop battery: warn at 20 % and 10 % while unplugged. Only reads the battery when on battery power.
let batteryWarned = 100;
async function watchBattery() {
  setTimeout(watchBattery, 120000);
  try {
    if (!powerMonitor.isOnBatteryPower()) { batteryWarned = 100; return; }
    const b = await skills.battery();
    if (!b || b.charging) { batteryWarned = 100; return; }
    for (const level of [10, 20]) {
      if (b.percent <= level && batteryWarned > level) {
        batteryWarned = level;
        const say = level === 10 ? `Сэр, заряд всего ${b.percent} %. Срочно подключите зарядку.` : `Заряд батареи ${b.percent} %, сэр. Пора подключить зарядку.`;
        send('island:notify', { kind: 'battery', text: say, say, speak: true, bad: true });
        break;
      }
    }
  } catch (e) { console.error('battery', e.message); }
}

function formatDuration(s) {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 1440) return `${Math.floor(m / 1440)} дн ${Math.floor((m % 1440) / 60)} ч`;
  if (m >= 60) return `${Math.floor(m / 60)} ч ${m % 60} мин`;
  if (m) return sec ? `${m} мин ${sec} с` : `${m} мин`;
  return `${sec} с`;
}

function setupIpc() {
  ipcMain.on('island:interactive', (_e, on) => {
    if (island) island.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.on('island:focus', (_e, on) => {
    if (!island) return;
    island.setFocusable(on);
    // Windows re-adds a window to the taskbar when it becomes focusable: hide it again.
    island.setSkipTaskbar(true);
    if (on) { island.focus(); island.webContents.focus(); } else island.blur();
  });
  ipcMain.handle('voice:recent', () => recentHeard.slice());
  const appOpts = () => ({ apps, loose: !!settings.get('speechDefect') });
  // One command answered on this PC: a skill or an installed app. Null: it is for the brain.
  async function runLocal(cmd) {
    try {
      const r = await skills.handle(cmd, { ui: tools.ui, printer, settings });
      if (r) return r;
    } catch (e) { console.error('skills', e); }
    try {
      const name = await apps.openFromCommand(/\w\.[a-z]{2,}/i.test(cmd) ? cmd : skills.clean(cmd), appOpts());
      if (name) return { say: `Открываю ${name}, сэр.`, skill: 'app' };
    } catch (e) { console.error('apps', e); }
    return null;
  }
  // The renderer asks before the exact recognition: may this phrase run right away?
  ipcMain.handle('voice:quick', async (_e, text) => {
    try {
      const t = englishToLocal(applySpeechFixes(String(text)));
      return (await skills.quick(t, appOpts())) || !!(await skills.split(t, appOpts()));
    } catch (e) { console.error('quick', e); return false; }
  });
  ipcMain.handle('voice:in-call', () => require('./calls').active());
  let lastSaid = '';
  ipcMain.on('agent:ask', async (_e, { text, source, info, alt }) => {
    const t0 = Date.now();
    if (source === 'voice') {
      recentHeard.unshift(text);
      recentHeard.splice(15);
      text = applySpeechFixes(text);
    }
    cancelAll(); // the previous question is no longer wanted
    const my = askSeq;
    const old = () => my !== askSeq; // stopped, or replaced by a newer question meanwhile
    // How long each command took and who answered it, to find slow or missed ones later (kept on this PC only).
    const note = (who) => logLine(`${source} «${String(text).slice(0, 80)}» -> ${who}, ${Date.now() - t0} ms${info ? ` (recognition ${info})` : ''}${alt && alt !== text ? ` (first heard «${String(alt).slice(0, 80)}»)` : ''}`);
    // Spoken in English: the quick commands understand the Russian verbs, so map the common ones.
    const local = englishToLocal(text);
    if (/^(повтори|что ты сказал|повтори (последнее|ещ[её] раз|ответ))$/.test(skills.clean(local)) && lastSaid) {
      send('agent:event', { type: 'done', text: lastSaid, source });
      return;
    }
    // Time, volume, music, timers, files, programs, the 3D printer…: answered right here, no brain needed.
    const parts = (await skills.split(local, appOpts()).catch(() => null)) || [local];
    const got = [];
    for (const p of parts) {
      if (old()) return;
      const r = await runLocal(p);
      if (r) got.push(r);
    }
    if (old()) return;
    let fixed = '';
    if (!got.length && !sysinfo.isQuestion(text)) {
      // Heard badly? What the other recogniser heard, then the closest known command by sound.
      const other = alt && alt !== text ? englishToLocal(applySpeechFixes(String(alt))) : '';
      fixed = other && await skills.quick(other, appOpts()) ? other : await understand.repair([local, other]).catch((e) => { console.error('repair', e); return null; });
      if (old()) return;
      const r = fixed && await runLocal(fixed);
      if (old()) return;
      if (r) got.push(r); else fixed = '';
    }
    if (got.length) {
      for (const r of got) {
        if (r.panel) send('panel:show', { id: `skill-${r.skill}`, icon: '✨', size: 'normal', ...r.panel });
        if (r.openSettings) setTimeout(() => openSettings(r.openSettings), 900);
      }
      const say = got.map((r) => r.say).filter(Boolean).join(' ');
      if (say) lastSaid = say;
      note(got.map((r) => r.skill).join('+') + (fixed ? ` (understood as «${fixed}»)` : ''));
      send('agent:event', say ? { type: 'done', text: say, source } : { type: 'done', text: '', quiet: true, source });
      return;
    }
    // "сколько памяти занято": read it right here, no need to ask the brain how to check.
    if (sysinfo.isQuestion(text)) {
      try {
        send('agent:event', { type: 'status', text: 'Смотрю загрузку ПК…', icon: 'tool' });
        const { text: say, markdown } = sysinfo.describe(await sysinfo.read());
        if (old()) return;
        send('panel:show', { id: 'sysinfo', icon: '📊', title: 'Загрузка ПК', size: 'normal', markdown });
        send('agent:event', { type: 'done', text: say, source });
        return;
      } catch (e) { console.error('sysinfo', e); }
    }
    if (old()) return;
    agent().ask(text, { source }).then((a) => { if (a) lastSaid = a; note(`brain ${settings.get('provider')}`); }).catch((e) => { logLine(`ask: ${e.stack || e}`); send('agent:event', { type: 'error', text: e.message }); });
  });
  ipcMain.on('agent:cancel', cancelAll);
  ipcMain.on('alice:show', () => webAgent.show());
  ipcMain.on('agent:warmup', () => { const a = agent(); if (a === webAgent || a === localAgent) a.preload(); });
  // Local models: search the PC, pick a file, test.
  let scanCtrl = null;
  ipcMain.handle('local:scan', async (e) => {
    if (scanCtrl) scanCtrl.abort();
    const ctrl = new AbortController();
    scanCtrl = ctrl;
    const list = await localLLM.scanAll({ signal: ctrl.signal, onProgress: (p) => { if (!e.sender.isDestroyed()) e.sender.send('local:progress', p); } });
    if (scanCtrl === ctrl) scanCtrl = null;
    settings.update({ localModels: list.map(({ id, name, size, source }) => ({ id, name, size, source })) });
    if (!settings.get('localModel') && list.length) settings.update({ localModel: list[0].kind === 'gguf' ? pickDefault(list) : list[0].id });
    return settings.publicView();
  });
  ipcMain.on('local:scan-stop', () => { if (scanCtrl) scanCtrl.abort(); });
  ipcMain.handle('local:pick', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(win, { title: 'Файл локальной модели', filters: [{ name: 'Модель GGUF', extensions: ['gguf'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return settings.publicView();
    const info = await localLLM.ggufInfo(r.filePaths[0]);
    const list = (settings.get('localModels') || []).filter((m) => m.id !== info.id);
    settings.update({ localModels: [{ id: info.id, name: info.name, size: info.size, source: info.source }, ...list], localModel: info.id });
    return settings.publicView();
  });
  ipcMain.handle('local:test', async (e) => {
    const status = (t) => { if (!e.sender.isDestroyed()) e.sender.send('local:progress', { status: t }); };
    try {
      const target = await llm.ensure(settings.get('localModel'), status);
      status('Модель загружена, спрашиваю…');
      const t0 = Date.now();
      const text = await llm.chat(target, [{ role: 'user', content: 'Ответь одним коротким предложением по-русски: ты готов к работе?' }]);
      return { ok: true, text: text.slice(0, 200), ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // While the settings page records a new key, global shortcuts would swallow it: pause them.
  ipcMain.on('hotkeys:suspend', (_e, on) => { if (on) globalShortcut.unregisterAll(); else registerHotkey(); });
  ipcMain.on('agent:reset', () => agent().reset());
  ipcMain.on('confirm:reply', (_e, { id, ok }) => {
    const r = pendingConfirms.get(id);
    if (r) { pendingConfirms.delete(id); r(!!ok); }
  });
  ipcMain.handle('settings:get', () => settings.publicView());
  ipcMain.handle('settings:set', (_e, patch) => { settings.update(patch); return settings.publicView(); });
  ipcMain.on('settings:open', (_e, section) => openSettings(section));
  ipcMain.handle('theme:get', () => themePayload());
  ipcMain.handle('voice:model', async (e, lang) => {
    const file = await voiceModel.ensure(lang, (p) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('voice:model-progress', { lang, progress: p });
    });
    return `app://bundle/__models/${encodeURIComponent(path.basename(file))}`;
  });
  ipcMain.handle('voice:model-ready', (_e, lang) => voiceModel.isReady(lang));
  // Whisper: accurate command recognition (mixed Russian / English).
  const whisperOpts = () => ({ model: settings.get('whisperModel'), lite: !!settings.publicView().liteActive });
  ipcMain.handle('voice:transcribe', async (_e, wav) => {
    const t0 = Date.now();
    try {
      const text = await whisper.transcribe(Buffer.from(wav), whisperOpts());
      console.log(`whisper ${Date.now() - t0} ms: ${text}`);
      return { text };
    } catch (e) {
      console.error('whisper', e.message);
      return { text: '', error: e.message };
    }
  });
  ipcMain.on('voice:whisper-warm', () => { whisper.warm(whisper.pickModel(settings.get('whisperModel'), !!settings.publicView().liteActive), !!settings.publicView().liteActive).catch(() => {}); });
  ipcMain.handle('voice:whisper-status', () => whisper.status());
  // Neural "Jarvis" voice (Piper). Returns WAV bytes, or null so the caller falls back to the system voice.
  ipcMain.handle('tts:synth', async (_e, { text, rate }) => {
    if (!neuralVoice.isReady()) { downloadNeuralVoice(false); return null; }
    try { return await neuralVoice.synth(text, rate || 1); } catch (e) { console.error('tts', e.message); return null; }
  });
  ipcMain.handle('tts:status', () => neuralVoice.status());
  ipcMain.on('tts:say', (_e, text) => send('island:command', { type: 'say', text: String(text).slice(0, 300) }));
  ipcMain.handle('tts:download', () => downloadNeuralVoice(true));
  ipcMain.handle('printer:status', () => (printer ? printer.status : null));
  // Bambu Lab account: sign in (password used once, never saved), then pick a printer.
  const bambuCloud = require('./bambuCloud');
  let bambuPending = null; // { email, region, tfaKey } between the steps
  const bambuFinish = async (token, region, email) => {
    const acc = await bambuCloud.account({ token, region });
    const current = settings.get('printerSerial');
    const pick = acc.devices.find((d) => d.id === current) || acc.devices.find((d) => /p2s/i.test(d.model)) || acc.devices[0];
    settings.update({
      printerType: 'bambucloud', bambuEmail: email, bambuRegion: region, bambuUser: `u_${acc.uid}`, bambuDevices: acc.devices,
      bambuToken: token, bambuTokenAt: Date.now(), printerSerial: pick ? pick.id : '', printerName: settings.get('printerName') || (pick ? pick.name : ''),
    });
    bambuPending = null;
    return { ok: true, devices: acc.devices, picked: pick ? pick.id : '' };
  };
  ipcMain.handle('bambu:login', async (_e, { email, password, region }) => {
    try {
      region = region === 'china' ? 'china' : 'global';
      const r = await bambuCloud.login({ email, password, region });
      if (r.token) return await bambuFinish(r.token, region, email);
      bambuPending = { email, region, tfaKey: r.tfaKey || null };
      return { ok: false, need: r.need };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('bambu:code', async (_e, code) => {
    try {
      if (!bambuPending) throw new Error('Сначала введи почту и пароль');
      const { email, region, tfaKey } = bambuPending;
      const r = tfaKey ? await bambuCloud.loginTfa({ tfaKey, code, region }) : await bambuCloud.loginCode({ email, code, region });
      return await bambuFinish(r.token, region, email);
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('bambu:refresh', async () => {
    try { return await bambuFinish(settings.getBambuToken(), settings.get('bambuRegion'), settings.get('bambuEmail')); } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('bambu:logout', () => {
    settings.update({ bambuToken: '', bambuUser: '', bambuDevices: [], bambuTokenAt: 0, printerType: 'none' });
    return { ok: true };
  });
  ipcMain.handle('printer:test', async () => {
    try { const s = await printer.test(); return { ok: true, status: s, text: require('./printer').phrase(s, printer.name()) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('memory:list', () => memory.list());
  ipcMain.handle('memory:remove', (_e, i) => { memory.remove(i); return memory.list(); });
  ipcMain.handle('memory:clear', () => { memory.clear(); return []; });
  ipcMain.handle('update:check', () => checkUpdates(false));
  ipcMain.handle('update:install', () => updater.install());
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    canSelfUpdate: updater.canSelfUpdate(),
    repo: updater.REPO,
    displays: screen.getAllDisplays().map((d, i) => ({ id: d.id, label: `Экран ${i + 1} — ${d.size.width}×${d.size.height}${d.id === screen.getPrimaryDisplay().id ? ' (основной)' : ''}` })),
  }));
  ipcMain.on('app:quit', () => app.quit());
  ipcMain.handle('test:key', async (_e, key) => {
    const Anthropic = require('@anthropic-ai/sdk');
    try {
      const client = key ? new Anthropic({ apiKey: key }) : claudeAgent.client();
      await client.models.list({ limit: 1 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.status === 401 ? 'Ключ не принят (401)' : err.message };
    }
  });
}

function setupProtocol() {
  protocol.handle('app', (req) => {
    const url = new URL(req.url);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if (url.host !== 'bundle') return new Response('not found', { status: 404 });
    // Speech models live in userData but are served same-origin so the Vosk worker can fetch them.
    const isModel = rel.startsWith('__models/');
    const base = isModel ? path.join(app.getPath('userData'), 'models') : ROOT;
    const file = path.normalize(path.join(base, isModel ? rel.slice('__models/'.length) : rel));
    if (!file.startsWith(path.normalize(base) + path.sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

// Voice commands as recognised, newest first (shown in settings so the user can add corrections).
const recentHeard = [];
function applySpeechFixes(text) {
  let out = ` ${text} `;
  for (const f of settings.get('speechFixes') || []) {
    if (!f || !f.heard || !f.meant) continue;
    const re = new RegExp(`(^|[\\s,.!?])${f.heard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s,.!?]|$)`, 'gi');
    out = out.replace(re, (_m, pre) => pre + f.meant);
  }
  return out.trim();
}

// Fetches the Jarvis voice once (~63 MB) in the background; the system voice speaks meanwhile.
let voiceDownloadFailed = false;
async function downloadNeuralVoice(manual) {
  if (neuralVoice.isReady()) return neuralVoice.status();
  if (voiceDownloadFailed && !manual) return neuralVoice.status();
  try {
    let last = -1;
    await neuralVoice.ensure((p) => {
      const pct = Math.floor(p * 100);
      if (pct === last) return;
      last = pct;
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('tts:progress', p);
    });
    send('island:notify', { kind: 'info', text: 'Голос Джарвиса загружен, сэр' });
  } catch (e) {
    voiceDownloadFailed = true;
    console.error('voice download', e);
    if (manual) send('island:notify', { kind: 'error', text: 'Не удалось скачать голос Джарвиса' });
  }
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('tts:progress', null);
  return neuralVoice.status();
}

function applySideEffects() {
  if (hotkeysNow !== hotkeyId()) registerHotkey();
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!settings.get('autostart') });
  if (island) island.setBounds(islandBounds());
  send('theme', themePayload());
}

app.whenReady().then(() => {
  settings = new Settings();
  setupProtocol();
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'audioCapture', 'microphone', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler(() => true);
  setupAgent();
  printer = new PrinterMonitor(settings);
  printer.on('status', (s) => send('printer:status', s));
  printer.on('event', onPrinterEvent);
  setupIpc();
  createIsland();
  createTray();
  applySideEffects();

  settings.on('changed', (view) => {
    applySideEffects();
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('settings:changed', view);
  });
  nativeTheme.on('updated', () => {
    send('theme', themePayload());
    if (settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.setTitleBarOverlay({ symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#000000' }); } catch { /* ignore */ }
    }
  });
  systemPreferences.on?.('accent-color-changed', () => send('theme', themePayload()));
  timers.on('ring', (t) => {
    const at = new Date(t.end).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    send('island:notify', { kind: 'timer', text: t.late ? `Пропущено в ${at}. ${t.text}` : t.text, speak: true });
  });
  // After sleep the microphone stream is often dead and timers may be due.
  powerMonitor.on('resume', () => { timers.check(); setTimeout(() => send('island:command', { type: 'voice-restart' }), 2500); });
  screen.on('display-metrics-changed', () => island && island.setBounds(islandBounds()));
  screen.on('display-added', () => island && island.setBounds(islandBounds()));
  screen.on('display-removed', () => island && island.setBounds(islandBounds()));

  if (process.env.ISLAND_SELFTEST) { selfTest(process.env.ISLAND_SELFTEST); return; }
  setTimeout(() => apps.list().catch(() => {}), 4000);
  setTimeout(() => printer.start(), 3000);
  setTimeout(watchBattery, 20000);
  // Accurate recognition needs its model (60–180 MB): fetch it quietly in the background.
  setTimeout(() => {
    if (settings.get('speechEngine') === 'vosk') return;
    whisper.install(whisper.pickModel(settings.get('whisperModel'), !!settings.publicView().liteActive)).catch((e) => console.error('whisper install', e.message));
  }, 15000);
  setTimeout(() => { if (settings.get('voiceReplies') && !settings.get('ttsVoice')) downloadNeuralVoice(false); }, 8000); // warm the app list so «открой стим» is instant
  if (process.env.ISLAND_QUIT_TEST) { // checks that quitting with the Alice window open really ends the process
    setTimeout(() => { webAgent.window(); setTimeout(() => app.quit(), 2000); }, 2000);
  }
  if (process.env.ISLAND_ALICE_TEST) {
    const fs = require('fs');
    const log = (l) => fs.appendFileSync(process.env.ISLAND_ALICE_LOG, `${new Date().toISOString()} ${l}\n`);
    for (const ev of ['status', 'text', 'done', 'error', 'new-step']) webAgent.on(ev, (d) => log(`${ev}: ${JSON.stringify(d ?? null).slice(0, 400)}`));
    const origRun = webAgent.runAction.bind(webAgent);
    webAgent.runAction = async (a) => { log(`action: ${JSON.stringify(a).slice(0, 1500)}`); return a.cmd === 'windows' ? origRun(a) : ''; };
    webAgent.ask(process.env.ISLAND_ALICE_TEST).then(() => setTimeout(() => app.exit(0), 500));
    return;
  }
  if (settings.get('provider') === 'claude' && !settings.getApiKey()) setTimeout(() => openSettings('account'), 1200);
  if (settings.get('provider') === 'local' && !settings.get('localModel')) setTimeout(() => openSettings('account'), 1200);
  if (settings.get('checkUpdates')) setTimeout(() => checkUpdates(false), 8000);
});

// Developer self-test: walks the island through its states and saves screenshots to `dir`.
async function selfTest(dir) {
  const fsp = require('fs/promises');
  await fsp.mkdir(dir, { recursive: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (win, name) => {
    const img = await win.webContents.capturePage();
    await fsp.writeFile(path.join(dir, name + '.png'), img.toPNG());
  };
  const js = (code) => island.webContents.executeJavaScript(code);
  const log = [];
  island.webContents.on('console-message', (_e, level, message) => log.push(`[${level}] ${message}`));
  await wait(3000);
  await shot(island, '1-idle');
  send('island:notify', { kind: 'info', text: 'Скажи «Джарвис» или нажми на островок' });
  await wait(900);
  await shot(island, '2-notify');
  send('island:command', { type: 'open-input' });
  await wait(900);
  await js("document.getElementById('prompt').value='Собери лучший сет для Arc Raiders'");
  await shot(island, '3-input');
  await js("document.getElementById('prompt').value=''");
  send('island:command', { type: 'toggle-input' });
  await js("document.querySelector('#island').dataset.view='listening'; document.querySelector('.transcript .text').textContent='клод собери лучший сет'; document.querySelector('.transcript').classList.add('has-text')");
  await wait(900);
  await shot(island, '4-listening');
  await js("(() => { const i=document.querySelector('#island'); i.dataset.view='thinking'; i.style.setProperty('--w','420px'); i.style.setProperty('--h','60px'); i.style.setProperty('--r','30px'); document.querySelector('.question').textContent='Собери лучший сет для Arc Raiders'; document.querySelector('.status').textContent='Ищу: arc raiders best loadout'; })()");
  await wait(900);
  await shot(island, '5-thinking');
  send('agent:event', { type: 'confirm', id: 999, title: 'Проверить свободное место на дисках', detail: 'Get-PSDrive -PSProvider FileSystem | Select Name,Used,Free' });
  await wait(900);
  await shot(island, '6-confirm');
  send('panel:show', {
    id: 'demo', icon: '🎯', title: 'Arc Raiders — пример панели', size: 'normal',
    markdown: '## Основное оружие\n| Слот | Предмет | Зачем |\n|---|---|---|\n| Основное | Пример A | Дальний бой |\n| Вторичное | Пример B | Ближний бой |\n\n### Советы\n- Пункт **один**\n- Пункт два с `кодом`\n\n> Демонстрация вёрстки панели.',
  });
  await js("(() => { const i=document.querySelector('#island'); i.dataset.view='answer'; document.querySelector('.answer-text').textContent='Собрал сбалансированный сет под рейды в соло, он на экране. Если играешь в отряде, скажи, подберу вариант под команду.'; i.style.setProperty('--w','500px'); i.style.setProperty('--h','124px'); i.style.setProperty('--r','34px'); })()");
  await wait(1600);
  await shot(island, '7-answer-panel');
  // F2 hide: capture mid-animation and the end state, then the drop-in.
  send('island:command', { type: 'toggle-hidden' });
  await wait(250); log.push('island ' + await js("(() => { const c = getComputedStyle(document.getElementById('island')); return c.transform + ' op=' + c.opacity + ' ' + c.filter; })()")); await shot(island, '7a-hide-mid');
  await wait(700); await shot(island, '7b-hidden');
  send('island:command', { type: 'toggle-hidden' });
  await wait(200); log.push('island ' + await js("(() => { const c = getComputedStyle(document.getElementById('island')); return c.transform + ' op=' + c.opacity + ' ' + c.filter; })()")); await shot(island, '7c-show-mid');
  await wait(900); await shot(island, '7d-shown');
  // 3D printer live activity
  send('panel:close', { id: null });
  send('agent:event', { type: 'cancelled' });
  await wait(900);
  const ps = { state: 'printing', percent: 47, remainingMin: 72, file: 'Шлем Железного человека', layer: 120, totalLayers: 300, nozzle: 220.1, nozzleTarget: 220, bed: 65, bedTarget: 65, error: '' };
  send('printer:status', ps);
  await wait(1400); await shot(island, '7e-printer');
  await js("document.getElementById('island').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))");
  await wait(1100); await shot(island, '7f-printer-hover');
  await js("document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))");
  send('printer:status', { ...ps, state: 'paused' });
  await wait(1100); await shot(island, '7g-printer-paused');
  send('printer:status', { ...ps, state: 'printing', percent: 100, remainingMin: 0 });
  await wait(300);
  send('printer:status', { ...ps, state: 'finished', percent: 100, remainingMin: 0 });
  send('island:notify', { kind: 'printer', text: 'Печать завершена: Шлем Железного человека', say: '', speak: true });
  await wait(1200); await shot(island, '7h-printer-done-notify');
  await wait(4500); await shot(island, '7i-printer-done');
  log.push('skill time -> ' + JSON.stringify(await skills.handle('Джарвис, который час?', { ui: tools.ui, printer, settings })));
  log.push('skill help -> ' + JSON.stringify(await skills.handle('что ты умеешь', { ui: tools.ui, printer, settings })).slice(0, 80));
  log.push('skill calc -> ' + JSON.stringify(await skills.handle('сколько будет пятнадцать процентов от двух тысяч', { ui: tools.ui, printer, settings })));
  log.push('files resolve -> ' + require('./files').resolve('Документы/Учёба/план.txt'));
  log.push('tts text -> ' + require('./ttsText').prepare('Занято 13,8 из 15,8 ГБ, это 87 %. Открываю Steam.'));
  const ask = await new Promise((resolve) => {
    const apps = require('./apps');
    apps.find('стим').then((b) => resolve(b ? b.app.Name : 'none')).catch((e) => resolve('err ' + e.message));
  });
  log.push('find стим -> ' + ask);
  openSettings('control');
  await wait(2500);
  await shot(settingsWin, '8a-settings-pc');
  settingsWin.webContents.send('settings:section', 'voice');
  await wait(800);
  await shot(settingsWin, '8-settings-voice');
  settingsWin.webContents.send('settings:section', 'account');
  await wait(800);
  await shot(settingsWin, '9-settings-account');
  settingsWin.webContents.send('settings:section', 'printer');
  await wait(800);
  await shot(settingsWin, '9b-settings-printer');
  await fsp.writeFile(path.join(dir, 'console.txt'), log.join('\n'));
  app.exit(0);
}

app.on('before-quit', () => { app.isQuitting = true; });
// Launching Jarvis again while it runs: bring the island forward instead of silently doing nothing.
app.on('second-instance', () => {
  if (island && !island.isDestroyed()) {
    island.showInactive();
    island.moveTop();
    send('island:notify', { kind: 'info', text: 'Джарвис уже работает, сэр' });
    setTimeout(() => send('island:command', { type: 'open-input' }), 900);
  }
});
app.on('will-quit', () => { globalShortcut.unregisterAll(); llm.stop(); whisper.stop(); neuralVoice.stop(); });
app.on('window-all-closed', (e) => e.preventDefault());
