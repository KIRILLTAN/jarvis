// Client-side tools that Claude can call. Each runs on this PC.
const { app, clipboard, desktopCapturer, screen, shell } = require('electron');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const memory = require('./memory');

const helperPath = () => path.join(app.getAppPath(), 'resources', 'bin', 'wininput.exe');

// Runs launch() and then brings the window it opens to the front (apps started from a
// background process otherwise open behind the current window). query: fallback match
// for an app that was already running and opened no new window.
function launchRaised(launch, query = '') {
  return new Promise((resolve, reject) => {
    let started = false;
    let child;
    const go = () => {
      if (started) return;
      started = true;
      Promise.resolve().then(launch).then(resolve, reject);
    };
    try {
      child = spawn(helperPath(), ['raise', '9000', ...(query ? [query] : [])], { windowsHide: true });
      child.stdout.on('data', (d) => { if (/ready/.test(String(d))) go(); });
      child.on('error', go);
      child.on('exit', go);
      setTimeout(go, 1500); // never hold the launch back for long
    } catch { go(); }
  });
}

// Typing goes letter by letter: long texts need more than the usual 30 s.
const typeTimeout = (text) => Math.min(300000, 30000 + String(text).length * 40);

function runHelper(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(helperPath(), args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      resolve(stdout.trim().split(/\r?\n/)[0]);
    });
  });
}

function runPowerShell(command, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const prefix = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference="SilentlyContinue"; ';
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', prefix + command,
    ], { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); err += '\n[timeout]'; }, timeoutMs);
    // Decoded as a stream: a Cyrillic letter may be split between two chunks.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: '', stderr: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const clip = (s) => (s.length > 12000 ? s.slice(0, 12000) + '\n…[обрезано]' : s);
      resolve({ code, stdout: clip(out.trim()), stderr: clip(err.trim()) });
    });
  });
}

const TOOL_DEFS = [
  {
    name: 'take_screenshot',
    description:
      'Capture the user\'s screen (the monitor with the island) to see what is going on: the game, an open app, an error. ' +
      'Returns an image. Coordinates you later pass to the mouse tool are in this image\'s pixel space.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'show_panel',
    description:
      'Show a rich panel on the user\'s screen under the island. Use it for anything worth reading rather than hearing: ' +
      'builds/loadouts, tables, step-by-step guides, comparisons, lists, code, links. Content is GitHub-flavoured Markdown ' +
      '(headings, **bold**, tables, lists, `code`, links). Reusing an id replaces that panel. Keep the spoken reply short ' +
      'and put the details here.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Stable id, e.g. "arc-raiders-build". Same id updates the panel.' },
        title: { type: 'string' },
        markdown: { type: 'string' },
        icon: { type: 'string', description: 'One emoji for the panel header.' },
        size: { type: 'string', enum: ['normal', 'wide'], description: 'wide for big tables.' },
      },
      required: ['title', 'markdown'],
      additionalProperties: false,
    },
  },
  {
    name: 'close_panel',
    description: 'Close a panel by id, or all panels when id is omitted.',
    input_schema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'run_powershell',
    description:
      'Run a PowerShell command on the user\'s Windows PC and get stdout/stderr. Use for system info, files, processes, ' +
      'settings, launching programs, volume, power, network, etc. The user may be asked to approve it. Never run destructive ' +
      'commands (deleting user data, formatting, disabling security) unless the user explicitly asked for exactly that.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        explanation: { type: 'string', description: 'One short sentence in the user\'s language: what this does.' },
      },
      required: ['command', 'explanation'],
      additionalProperties: false,
    },
  },
  {
    name: 'open',
    description: 'Open an installed app by its name as in the Start menu (e.g. "Steam", "Claude", "Discord"), or a URL, file, folder or protocol link (https://…, ms-settings:…). Launch a game only when the user asked for that game.',
    input_schema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
  },
  {
    name: 'keyboard',
    description:
      'Send keyboard input to the focused window (works in most games: uses hardware scan codes). ' +
      'action "press": one combo like "ctrl+shift+esc", "w", "f5", "volumeup", with optional hold_ms to hold it (e.g. walk forward). ' +
      'action "sequence": several combos in order. action "type": type text. Focus the right window first (windows tool).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['press', 'sequence', 'type'] },
        keys: { type: 'array', items: { type: 'string' }, description: 'For press: [combo]. For sequence: list of combos.' },
        text: { type: 'string' },
        hold_ms: { type: 'integer', minimum: 0, maximum: 10000 },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'mouse',
    description: 'Mouse control. x/y are pixel coordinates in the most recent take_screenshot image. Take a screenshot first.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'move', 'scroll'] },
        x: { type: 'number' },
        y: { type: 'number' },
        amount: { type: 'integer', description: 'Scroll clicks, positive = up.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'windows',
    description: 'Window management: "active" = foreground window (which game/app is running), "list" = all visible windows, "focus" = bring a window to front by title or process name substring.',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['active', 'list', 'focus'] }, query: { type: 'string' } },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'clipboard',
    description: 'Read or write the clipboard text.',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['read', 'write'] }, text: { type: 'string' } },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'ui_look',
    description: 'Read what is in the foreground window right now: buttons, tabs, menu items, fields and on-screen text, numbered. Use it before ui_click to work inside an app (Steam, Discord, settings dialogs...).',
    input_schema: { type: 'object', properties: { ocr: { type: 'boolean', description: 'Also read the screen text with OCR (slower, for games and custom UIs)' } }, additionalProperties: false },
  },
  {
    name: 'ui_click',
    description: 'Press an element in the foreground window by its number from the last ui_look or by (part of) its visible name.',
    input_schema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
  },
  {
    name: 'files',
    description: 'Work with files and folders on this PC. Paths may be absolute or human ("Рабочий стол/план.txt", "Документы/Учёба", "Загрузки/x.py"); relative paths go to the desktop. create never overwrites (adds " (2)"), trash moves to the Recycle Bin. Use it when the user asks to create, save, read, find, rename or delete files.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'append', 'read', 'list', 'find', 'mkdir', 'rename', 'move', 'trash', 'open', 'reveal'] },
        path: { type: 'string', description: 'File or folder path' },
        content: { type: 'string', description: 'Text for create / append' },
        name: { type: 'string', description: 'New name for rename' },
        to: { type: 'string', description: 'Destination folder for move' },
        query: { type: 'string', description: 'Part of a file name for find' },
        open: { type: 'boolean', description: 'Open the created file' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_timer',
    description: 'Start a timer; when it ends the island rings and says the message. Good for in-game cooldowns, cooking, breaks.',
    input_schema: {
      type: 'object',
      properties: { seconds: { type: 'integer', minimum: 1, maximum: 86400 }, message: { type: 'string' } },
      required: ['seconds', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory',
    description:
      'Long-term memory about the user that persists between conversations (preferences, games they play, their PC, names). ' +
      '"save" a short fact, "delete" by index, "list" all. Save things that will help later without being asked twice.',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['save', 'delete', 'list'] }, fact: { type: 'string' }, index: { type: 'integer' } },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description: 'Pause for a few seconds (e.g. let a game or app load before the next screenshot).',
    input_schema: { type: 'object', properties: { seconds: { type: 'number', minimum: 0.1, maximum: 30 } }, required: ['seconds'], additionalProperties: false },
  },
];

class ToolRunner {
  constructor({ settings, ui }) {
    this.settings = settings;
    this.ui = ui; // { showPanel, closePanel, confirm, status, setHidden, timer, getDisplay }
    this.lastShot = null;
  }

  defs() {
    if (this.settings.get('allowPcControl')) return TOOL_DEFS;
    const off = new Set(['run_powershell', 'keyboard', 'mouse', 'ui_click']);
    return TOOL_DEFS.filter((t) => !off.has(t.name));
  }

  async run(name, input) {
    const fn = this['t_' + name];
    if (!fn) throw new Error(`Unknown tool ${name}`);
    return fn.call(this, input || {});
  }

  async t_take_screenshot() {
    this.ui.status('Смотрю на экран…', 'eye');
    const display = this.ui.getDisplay();
    const sf = display.scaleFactor;
    const physW = Math.round(display.size.width * sf);
    const physH = Math.round(display.size.height * sf);
    const scale = Math.min(1, 1568 / Math.max(physW, physH));
    const w = Math.round(physW * scale);
    const h = Math.round(physH * scale);
    await this.ui.setHidden(true);
    let sources;
    try {
      sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: w, height: h } });
    } finally {
      await this.ui.setHidden(false);
    }
    const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    if (!src) throw new Error('Screen capture is not available');
    const img = src.thumbnail;
    const size = img.getSize();
    this.lastShot = { display, imgW: size.width, imgH: size.height };
    const jpeg = img.toJPEG(80).toString('base64');
    return [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg } },
      { type: 'text', text: `Screenshot ${size.width}x${size.height} px of display ${display.id}.` },
    ];
  }

  async t_show_panel({ id, title, markdown, icon, size }) {
    const pid = id || 'panel-' + Date.now();
    this.ui.showPanel({ id: pid, title, markdown, icon: icon || '✨', size: size || 'normal' });
    return `Panel "${pid}" is shown on screen.`;
  }

  async t_close_panel({ id }) {
    this.ui.closePanel(id);
    return 'closed';
  }

  async t_run_powershell({ command, explanation }) {
    if (!this.settings.get('allowPcControl')) return 'PC control is disabled in settings.';
    if (this.settings.get('confirmCommands')) {
      const ok = await this.ui.confirm({ title: explanation || 'Выполнить команду?', detail: command });
      if (!ok) return 'The user declined this command.';
    }
    this.ui.status(explanation || 'Выполняю команду…', 'terminal');
    const r = await runPowerShell(command);
    return `exit code: ${r.code}\nstdout:\n${r.stdout || '(empty)'}\nstderr:\n${r.stderr || '(empty)'}`;
  }

  async t_open({ target }) {
    this.ui.status('Открываю…', 'open');
    target = String(target || '').trim().replace(/^["'«]|["'»]$/g, '');
    if (!target) throw new Error('Не указано, что открыть');
    const files = require('./files');
    const isPath = /^[a-z]:[\\/]/i.test(target);
    // «youtube.com/feed» without https:// is a site, unless such a file exists.
    if (!isPath && /^(www\.)?([a-z0-9-]+\.)+(com|ru|org|net|io|gg|tv|me|app|dev|info|su|ua|by|kz|ai|co|edu|gov|uk|de|fr|eu|xyz|site|online|store|shop|wiki)(:\d+)?([/?#]\S*)?$/i.test(target)) target = 'https://' + target;
    // The brain's text can be steered by web pages it read: links that run things need the user's OK.
    const scheme = isPath ? '' : (/^([a-z][a-z0-9+.-]*):/i.exec(target) || [])[1];
    if (scheme) {
      if (/^(file|ms-msdt|search-ms|search|ms-officecmd|ms-word|ms-excel|ms-powerpoint|vbscript|javascript|data|ms-cxh|ms-cxh-full|ms-appinstaller|ms-installer|res|its|mk|hcp|shell)$/i.test(scheme)) {
        return `Refused: links of type "${scheme}:" are not opened.`;
      }
      if (!/^(https?|mailto|ms-settings|ms-windows-store|steam|discord|spotify|tg|yandexmusic|com\.epicgames\.launcher|vscode)$/i.test(scheme)) {
        const ok = await this.ui.confirm({ title: 'Открыть ссылку в программе?', detail: target });
        if (!ok) return 'The user declined to open this link.';
      }
    } else {
      // A plain name ("Steam", "стим", "Claude") is an installed app: look it up in the Start menu.
      if (!/[\\/]/.test(target) && !/\.[a-z0-9]{2,4}$/i.test(target) && !files.isKnown(target)) {
        const apps = require('./apps');
        const best = await apps.find(target);
        if (best && best.score >= 60) { await apps.launch(best.app); return `opened app "${best.app.Name}"`; }
      }
      // «Документы/план.txt», «Загрузки»: the same human paths as for the file commands. Network paths are refused there.
      const full = files.resolve(target);
      if (isPath || fs.existsSync(full)) target = full;
      if (files.isRunnable(target) && /[\\/]/.test(target)) {
        const ok = await this.ui.confirm({ title: 'Запустить программу?', detail: target });
        if (!ok) return 'The user declined to run this program.';
      }
    }
    await launchRaised(async () => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:\\/i.test(target)) {
        await shell.openExternal(target);
      } else {
        const err = await shell.openPath(target);
        if (err) {
          const r = await runPowerShell(`Start-Process -FilePath '${target.replace(/'/g, "''")}'`);
          if (r.code !== 0) throw new Error(err + ' / ' + r.stderr);
        }
      }
    }, /^https?:/i.test(target) ? '"process":"chrome|"process":"msedge|"process":"firefox|"process":"browser|"process":"opera|"process":"brave|"process":"vivaldi' : path.basename(target).replace(/\.[a-z0-9]+$/i, ''));
    return `opened ${target}`;
  }

  async t_keyboard({ action, keys, text, hold_ms }) {
    if (!this.settings.get('allowPcControl')) return 'PC control is disabled in settings.';
    this.ui.status('Нажимаю клавиши…', 'keyboard');
    if (action === 'type') {
      if (!text) throw new Error('text is required');
      await runHelper(['type', text], typeTimeout(text));
      return 'typed';
    }
    if (!keys || !keys.length) throw new Error('keys is required');
    if (action === 'press') {
      await runHelper(['key', keys[0], String(Math.max(0, Math.min(10000, Number(hold_ms) || 40)))], 20000);
      return `pressed ${keys[0]}`;
    }
    await runHelper(['seq', ...keys]);
    return `pressed ${keys.join(', ')}`;
  }

  toPhysical(x, y) {
    if (!this.lastShot) throw new Error('Take a screenshot first, coordinates come from it.');
    const { display, imgW, imgH } = this.lastShot;
    const dip = {
      x: display.bounds.x + (x / imgW) * display.bounds.width,
      y: display.bounds.y + (y / imgH) * display.bounds.height,
    };
    const p = screen.dipToScreenPoint(dip);
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }

  async t_mouse({ action, x, y, amount }) {
    if (!this.settings.get('allowPcControl')) return 'PC control is disabled in settings.';
    this.ui.status('Управляю мышью…', 'mouse');
    if (action === 'scroll') {
      await runHelper(['scroll', String(amount || -3)]);
      return 'scrolled';
    }
    if (typeof x !== 'number' || typeof y !== 'number') throw new Error('x and y are required');
    const p = this.toPhysical(x, y);
    if (action === 'move') await runHelper(['move', String(p.x), String(p.y)]);
    else if (action === 'double_click') await runHelper(['click', String(p.x), String(p.y), 'left', 'double']);
    else if (action === 'right_click') await runHelper(['click', String(p.x), String(p.y), 'right']);
    else await runHelper(['click', String(p.x), String(p.y), 'left']);
    return `${action} at (${x}, ${y})`;
  }

  async t_windows({ action, query }) {
    if (action === 'focus') {
      if (!query) throw new Error('query is required');
      return await runHelper(['focus', query]);
    }
    if (action === 'list') {
      const list = JSON.parse(await runHelper(['windows']));
      return JSON.stringify(list.filter((w) => !/^(Program Manager|Джарвис|Jarvis)$/.test(w.title)));
    }
    return await runHelper(['active']);
  }

  async t_clipboard({ action, text }) {
    if (action === 'write') {
      clipboard.writeText(text || '');
      return 'copied';
    }
    return clipboard.readText() || '(clipboard is empty)';
  }

  async t_ui_look({ ocr } = {}) {
    this.ui.status('Смотрю на экран…', 'tool');
    return (await require('./screen').look({ withOcr: ocr ? true : 'auto' })).text;
  }

  async t_ui_click({ target }) {
    this.ui.status(`Нажимаю «${target}»…`, 'tool');
    return require('./screen').click(target, { settings: this.settings });
  }

  async t_files(input) {
    this.ui.status('Работаю с файлами…', 'tool');
    return require('./files').run(input);
  }

  async t_set_timer({ seconds, message }) {
    this.ui.timer(seconds, message);
    return `Timer set for ${seconds}s.`;
  }

  async t_memory({ action, fact, index }) {
    if (action === 'save') {
      if (!fact) throw new Error('fact is required');
      memory.add(fact);
      return 'saved';
    }
    if (action === 'delete') {
      memory.remove(index);
      return 'deleted';
    }
    const all = memory.list();
    return all.length ? all.map((f, i) => `${i}. ${f}`).join('\n') : '(memory is empty)';
  }

  async t_wait({ seconds }) {
    await new Promise((r) => setTimeout(r, Math.min(30, seconds) * 1000));
    return 'done';
  }
}

module.exports = { ToolRunner, runPowerShell, runHelper, launchRaised, typeTimeout };
