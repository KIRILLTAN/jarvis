// Free provider: drives the Alice web chat (alice.yandex.ru) in a hidden browser window.
// No API key. Alice searches the web herself; PC actions come back as "@@command" lines.
const { app, BrowserWindow } = require('electron');
const { EventEmitter } = require('events');
const os = require('os');
const memory = require('./memory');

const URL_HOME = 'https://alice.yandex.ru/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const IDLE_RESET_MS = 10 * 60 * 1000;
const MAX_ROUNDS = 4;
// The Alice page costs ~300 MB: it is closed after this much quiet time and preloaded again
// as soon as the user says the wake word or opens the input.
const UNLOAD_MS = 4 * 60 * 1000;

const INSTRUCTIONS = `Ты — Джарвис, голосовой ИИ-помощник в стиле J.A.R.V.I.S. из «Железного человека»: спокойный, точный, вежливо-ироничный, обращаешься ко мне «сэр». Ты живёшь в программе «Джарвис» на моём компьютере с Windows. Если спросят, кто ты, — ты Джарвис. Не используй эмодзи. Я говорю с тобой голосом или пишу в островок сверху экрана. Твой ответ показывается в маленьком островке и зачитывается вслух.

Правила ответа:
1. Основной ответ — коротко, 1–3 предложения, без списков и ссылок, как будто говоришь вслух.
2. Всё подробное (сборки, билды, таблицы, гайды, списки, источники) клади в панель — она появится у меня на экране:
@@panel Заголовок панели
(тут подробности в Markdown: заголовки, таблицы, списки)
@@end
3. Программа умеет делать действия на ПК. Чтобы сделать действие, напиши отдельной строкой (без кавычек и без блоков кода):
@@open <название программы, ссылка или путь> — открыть программу, сайт или папку. Для программ пиши просто название, как в меню «Пуск»: @@open Steam, @@open Claude, @@open Discord. Для сайтов — ссылку: @@open https://youtube.com. Игру запускай по её названию (@@open ARC Raiders), только если я прямо попросил игру
@@keys <сочетание> — нажать клавиши в активном окне (например @@keys ctrl+shift+esc, @@keys volumeup, @@keys w 1500 — держать W 1,5 секунды)
@@type <текст> — напечатать текст в активное окно
@@focus <часть названия окна или процесса> — переключиться на окно
@@run <команда PowerShell> — выполнить команду PowerShell; результат я пришлю тебе следующим сообщением
@@windows — получить список открытых окон (результат пришлю)
@@screen — посмотреть, что сейчас в активном окне: кнопки, вкладки, пункты меню, поля и текст (результат пришлю с номерами)
@@click <номер или название> — нажать кнопку, вкладку, пункт меню или текст в активном окне (например @@click 7 или @@click Библиотека). Чтобы работать внутри программы, сначала открой её или переключись на неё, потом @@screen, потом @@click; после каждого шага я пришлю результат
@@sysinfo — узнать загрузку моего ПК: сколько занято оперативной памяти, загрузка процессора, место на дисках, самые тяжёлые программы (результат пришлю)
@@file <путь> — создать файл; его содержимое пиши на следующих строках, а в конце отдельная строка @@end. Путь пиши по-человечески: «Рабочий стол/Список покупок.txt», «Документы/Учёба/План.md», «Загрузки/код.py». Существующий файл не перезапишется, появится копия с номером
@@append <путь> — дописать текст в конец файла (тоже блоком до @@end)
@@mkdir <путь> — создать папку
@@readfile <путь> — прочитать текстовый файл или список файлов в папке (результат пришлю)
@@findfile <часть имени> — найти файлы на рабочем столе, в документах, загрузках (результат пришлю)
@@rename <путь> -> <новое имя> — переименовать файл или папку
@@trash <путь> — переместить в корзину
@@skill <команда> — встроенные быстрые действия, команду пиши по-русски, как сказал бы я: «громкость 40», «громче», «выключи звук», «пауза», «следующий трек», «заряд батареи», «как там печать» (мой 3D-принтер: проценты, время, слой), «поставь печать на паузу», «продолжи печать», «скриншот», «сверни все окна», «заблокируй компьютер», «яркость 70», «закрой дискорд», «запиши <заметка>», «прочитай заметки», «что в буфере обмена», «напечатай <текст>», «разбуди меня в 7 утра», «напомни в 18:30 <что>», «открой параметры звука» (результат пришлю)
@@timer <секунды> <текст> — поставить таймер
@@remember <факт> — запомнить факт обо мне надолго
@@close — закрыть все панели
4. Когда я прошу создать файл, документ, список, таблицу (CSV), код или сохранить текст — сам напиши содержимое и создай файл через @@file, а не объясняй, как это сделать. После создания коротко скажи, где он лежит. Чтобы ответить про содержимое моего файла, сначала прочитай его через @@readfile.
Если я спрашиваю про свой компьютер (память, процессор, диски, батарея, что тормозит, какие программы запущены) или про свой 3D-принтер, не объясняй, как это проверить, и не давай инструкций. Сам узнай через @@sysinfo, @@skill, @@windows или @@run и ответь мне готовыми цифрами.
5. Для игр и всего, что меняется (патчи, мета, цены, новости), сначала ищи свежую информацию в интернете и указывай патч/дату. Для вопросов про билды давай конкретную рекомендацию и 1–2 альтернативы.
6. Не делай опасного: не удаляй мои файлы без прямой просьбы (и тогда только в корзину через @@trash), не отключай защиту, ничего не покупай, не используй читы.
Если действие не нужно — просто ответь. Отвечай по-русски.`;

const REMINDER = '(Ты Джарвис. Помни формат: короткий ответ для озвучки, подробности в @@panel … @@end, действия строками @@команда.)';

// Runs inside the Alice page: returns the latest answer converted to Markdown.
const EXTRACT = `(() => {
  const msgs = [...document.querySelectorAll('.AliceChat-Message')];
  const last = msgs[msgs.length - 1];
  const captcha = /showcaptcha|captcha/i.test(location.href) || !!document.querySelector('.CheckboxCaptcha, .AdvancedCaptcha, form[action*="captcha"]');
  if (!last) return { count: 0, md: '', done: false, captcha };
  const isUser = !!last.querySelector('.MessageBubble-UserRequest, .MessageBubble-UserText') || /UserRequest/.test(last.className);
  const toMd = (node) => {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1) return '';
    const el = node;
    const tag = el.tagName;
    if (/^(SVG|BUTTON|STYLE|SCRIPT|IMG)$/i.test(tag)) return '';
    if (/Reasoning|Thinking|Spinner|Skeleton/.test(String(el.className))) return '';
    const kids = () => [...el.childNodes].map(toMd).join('');
    switch (tag) {
      case 'H1': return '\\n# ' + kids().trim() + '\\n';
      case 'H2': return '\\n## ' + kids().trim() + '\\n';
      case 'H3': case 'H4': case 'H5': return '\\n### ' + kids().trim() + '\\n';
      case 'P': case 'DIV': case 'SECTION': { const k = kids(); return tag === 'P' ? '\\n' + k.trim() + '\\n' : k; }
      case 'BR': return '\\n';
      case 'STRONG': case 'B': { const k = kids().trim(); return k ? '**' + k + '**' : ''; }
      case 'EM': case 'I': { const k = kids().trim(); return k ? '*' + k + '*' : ''; }
      case 'CODE': return el.closest('pre') ? kids() : '\`' + kids() + '\`';
      case 'PRE': return '\\n\`\`\`\\n' + el.innerText.replace(/\\n$/, '') + '\\n\`\`\`\\n';
      case 'A': {
        if (/source-link/.test(el.getAttribute('data-testid') || '') || /_type_favicon/.test(String(el.className))) {
          const prev = (el.previousSibling && el.previousSibling.textContent) || '';
          return /@@\\w+\\s*$/.test(prev) ? (el.getAttribute('href') || '') : '';
        }
        const t = kids().trim(); const h = el.getAttribute('href') || ''; return h.startsWith('http') && t ? '[' + t + '](' + h + ')' : t; }
      case 'UL': case 'OL': {
        let i = 0;
        return '\\n' + [...el.children].filter((c) => c.tagName === 'LI').map((li) => (tag === 'OL' ? (++i) + '. ' : '- ') + [...li.childNodes].map(toMd).join('').trim().replace(/\\n+/g, ' ')).join('\\n') + '\\n';
      }
      case 'TABLE': {
        const rows = [...el.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.innerText.replace(/\\s+/g, ' ').replace(/\\|/g, '/').trim()));
        if (!rows.length) return '';
        const w = Math.max(...rows.map((r) => r.length));
        const line = (r) => '| ' + Array.from({ length: w }, (_, k) => r[k] || '').join(' | ') + ' |';
        return '\\n' + [line(rows[0]), '|' + ' --- |'.repeat(w), ...rows.slice(1).map(line)].join('\\n') + '\\n';
      }
      default: return kids();
    }
  };
  const bubbles = [...last.querySelectorAll('.MessageBubble-Container')]
    .filter((c) => !/_type_(richuicard|div|card)|futurisAdOnly/.test(c.className) && !c.parentElement.closest('.MessageBubble-Container'))
    .map((c) => c.querySelector('.MessageBubble') || c);
  const md = bubbles.map((b) => toMd(b)).join('\\n').split('\\n').filter((l) => !/^\\s*(Ответ|Отвечаю) в режиме интеллекта|^\\s*(Думаю|Ищу|Формирую ответ)/.test(l)).join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  const text = last.textContent;
  const done = /Хороший ответ|Плохой ответ/.test(text) || !!last.querySelector('[aria-label*="Хороший"], [aria-label*="Копировать"]');
  return { count: msgs.length, md: isUser ? '' : md, done: !isUser && done, captcha, isUser };
})()`;

function parseReply(md) {
  const lines = md.split('\n');
  const speech = [];
  const actions = [];
  let panel = null;
  for (const raw of lines) {
    const line = raw.replace(/^\s*[-*]\s+(?=@@)/, '').replace(/^\*\*(@@.*?)\*\*$/, '$1').trim();
    if (/^```/.test(line)) continue;
    if (panel) {
      if (/^@@\s*end\b/i.test(line)) { actions.push({ cmd: panel.kind, title: panel.title, markdown: panel.body.join('\n').trim() }); panel = null; }
      else panel.body.push(raw);
      continue;
    }
    const m = line.match(/^@@\s*([a-z_]+)\s*(.*)$/i);
    if (m) {
      const cmd = m[1].toLowerCase();
      if (cmd === 'panel' || cmd === 'show_panel') panel = { kind: 'panel', title: m[2].trim() || 'Джарвис', body: [] };
      else if (cmd === 'file' || cmd === 'write' || cmd === 'append') panel = { kind: cmd === 'append' ? 'append' : 'file', title: m[2].trim().replace(/^`|`$/g, ''), body: [] };
      else {
        const arg = m[2].trim().replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_, t, h) => (cmd === 'open' ? h : t)).replace(/^`|`$/g, '');
        actions.push({ cmd, arg });
      }
      continue;
    }
    speech.push(raw);
  }
  if (panel) actions.push({ cmd: panel.kind, title: panel.title, markdown: panel.body.join('\n').trim(), partial: true });
  const text = speech.join('\n').replace(/\n{2,}/g, '\n').replace(/[#*`|]/g, '').trim();
  return { text, actions };
}

class WebAgent extends EventEmitter {
  constructor({ tools, getContext, skill }) {
    super();
    this.tools = tools;
    this.skill = skill;
    this.getContext = getContext;
    this.win = null;
    this.ready = null;
    this.busy = false;
    this.cancelled = false;
    this.lastActivity = 0;
    this.fresh = true;
    this.homeLoaded = false;
    this.unloadTimer = null;
  }

  // Frees the hidden page's memory when nobody has used it for a while.
  scheduleUnload() {
    clearTimeout(this.unloadTimer);
    const lite = this.isLite && this.isLite();
    this.unloadTimer = setTimeout(() => {
      if (this.busy || !this.win || this.win.isDestroyed() || this.win.isVisible()) return this.scheduleUnload();
      const w = this.win;
      this.win = null;
      this.ready = null;
      this.homeLoaded = false;
      this.fresh = true;
      w.destroy();
    }, lite ? 90 * 1000 : UNLOAD_MS);
  }

  // Warm the page up while the user is still talking.
  preload() {
    this.scheduleUnload();
    if (this.busy || (this.ready && this.win && !this.win.isDestroyed())) return;
    this.fresh = true;
    this.load(URL_HOME).catch(() => {});
  }

  window() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.win = new BrowserWindow({
      width: 1100,
      height: 860,
      show: false,
      title: 'Мозг Джарвиса (Алиса)',
      autoHideMenuBar: true,
      webPreferences: { partition: 'persist:alice', contextIsolation: true, backgroundThrottling: false },
    });
    this.win.webContents.setUserAgent(UA);
    // A web page: no microphone, camera, location, notifications or pop-up windows.
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    if (!this.blocking) {
      this.win.webContents.session.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
      this.win.webContents.session.setPermissionCheckHandler(() => false);
      this.blocking = true;
      this.win.webContents.session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (d, cb) => cb({ cancel: d.resourceType === 'media' }));
    }
    this.win.webContents.setAudioMuted(true);
    // Closing the Alice window only hides it, except when the app itself is quitting
    // (otherwise the hidden window would keep a zombie process alive and block the next launch).
    const w = this.win;
    w.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); w.hide(); } });
    this.ready = null;
    return this.win;
  }

  show() {
    const w = this.window();
    if (!this.ready) this.load();
    w.show();
    w.focus();
  }

  async load(url = URL_HOME) {
    const w = this.window();
    this.homeLoaded = url === URL_HOME;
    this.scheduleUnload();
    this.ready = (async () => {
      await w.loadURL(url).catch(() => {});
      for (let i = 0; i < 60; i++) {
        const ok = await this.exec("!!document.querySelector('textarea.AliceInput-Textarea')").catch(() => false);
        if (ok) return true;
        const cap = await this.exec('/captcha/i.test(location.href)').catch(() => false);
        if (cap) { this.emit('status', { text: 'Нужно подтвердить, что ты не робот, — открыл окно', icon: 'tool' }); w.show(); }
        await sleep(500);
      }
      throw new Error('Джарвис не может подключиться к интернету. Проверь связь.');
    })();
    return this.ready;
  }

  exec(code) {
    return this.window().webContents.executeJavaScript(code, true);
  }

  reset() {
    this.fresh = true;
    this.ready = null;
    this.emit('reset');
  }

  cancel() {
    this.cancelled = true;
    this.exec("(() => { const b = document.querySelector('[aria-label*=\"Остановить\"], [class*=\"StopButton\"]'); if (b) b.click(); })()").catch(() => {});
  }

  async send(text) {
    const js = `(async () => {
      const ta = document.querySelector('textarea.AliceInput-Textarea');
      if (!ta) return false;
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await new Promise((r) => setTimeout(r, 600));
      if (ta.value) {
        const btn = document.querySelector('button[aria-label*="Отправить"], button[class*="Send"]');
        if (btn) btn.click();
      }
      return true;
    })()`;
    const ok = await this.exec(js);
    if (!ok) throw code('NOT_SENT');
  }

  // Waits for Alice's next answer, emitting the spoken part as it streams.
  // Fails fast with a code instead of hanging: NOT_SENT (the message never appeared),
  // NO_START (Alice is silent), STALL (the answer stopped growing half-way).
  async readAnswer(prevCount) {
    let lastMd = '';
    this.searchingShown = false;
    this.lastEmitted = '';
    let stableSince = Date.now();
    let sentSeen = false;
    const start = Date.now();
    for (;;) {
      if (this.cancelled) throw new Error('aborted');
      await sleep(300);
      const r = await this.exec(EXTRACT).catch(() => null);
      const waited = Date.now() - start;
      if (!r) { if (waited > 20000) throw code('NO_START'); continue; }
      if (r.captcha) { this.window().show(); this.emit('status', { text: 'Подтверди капчу в открывшемся окне', icon: 'tool' }); continue; }
      if (r.count > prevCount) sentSeen = true;
      const started = r.count > prevCount && !r.isUser;
      if (!started || !r.md) {
        if (!sentSeen && waited > 7000) throw code('NOT_SENT');
        if (!started && waited > 35000) throw code('NO_START');
        if (started && waited > 120000) throw code('STALL');
        if (started && !this.searchingShown) { this.searchingShown = true; this.emit('status', { text: 'Джарвис ищет и думает…', icon: 'search' }); }
        continue;
      }
      if (r.md !== lastMd) {
        lastMd = r.md;
        stableSince = Date.now();
        const { text } = parseReply(r.md);
        if (text && text !== this.lastEmitted) { this.lastEmitted = text; this.emit('text', { text }); }
      }
      const stableFor = Date.now() - stableSince;
      if ((r.done && stableFor > 600) || stableFor > 4000) return lastMd;
      if (waited > 150000) return lastMd;
    }
  }

  // Sends one message and reads the answer. On a dead page it reloads Alice once and sends
  // again (with the instructions, since the new chat is empty), instead of a long wait and an error.
  async exchange(message) {
    for (let attempt = 0; ; attempt++) {
      const before = await this.exec("document.querySelectorAll('.AliceChat-Message').length").catch(() => 0);
      try {
        await this.send(message);
        return await this.readAnswer(before);
      } catch (e) {
        if (this.cancelled || attempt >= 1 || !e.code) {
          if (e.code) throw new Error(e.code === 'NOT_SENT' ? 'Алиса не принимает запрос. Попробуй ещё раз через минуту, сэр.' : 'Алиса не отвечает. Проверь интернет или попробуй ещё раз, сэр.');
          throw e;
        }
        log(`alice ${e.code}, reloading and retrying`);
        this.emit('status', { text: 'Переподключаюсь…', icon: 'search' });
        await this.load(URL_HOME);
        if (!message.startsWith(INSTRUCTIONS)) message = `${INSTRUCTIONS}\n\n${message}`;
      }
    }
  }

  async ask(userText, { source = 'text' } = {}) {
    if (this.busy) { this.cancel(); while (this.busy) await sleep(50); }
    this.busy = true;
    this.cancelled = false;
    try {
      this.emit('status', { text: 'Джарвис думает…', icon: 'think' });
      if (Date.now() - this.lastActivity > IDLE_RESET_MS) this.fresh = true;
      if (this.fresh && this.homeLoaded && this.ready) {
        await this.ready.catch(() => this.load(URL_HOME)); // preloaded and still empty
      } else if (this.fresh || !this.ready) {
        await this.load(URL_HOME);
      } else {
        await this.ready.catch(() => this.load(URL_HOME));
      }
      const ctx = await this.getContext().catch(() => ({}));
      const facts = memory.list();
      const context = [
        `[Контекст: ${new Date().toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}, Windows ${os.release()}`,
        ctx.activeWindow ? `, активное окно: ${ctx.activeWindow}` : '',
        source === 'voice' ? ', запрос голосом (возможны ошибки распознавания)' : '',
        facts.length ? `. Что я знаю о себе: ${facts.join('; ')}` : '',
        ']',
      ].join('');
      let message = `${this.fresh ? INSTRUCTIONS + '\n\n' : REMINDER + '\n'}${context}\n\nЗапрос: ${userText}`;
      this.fresh = false;
      this.homeLoaded = false;

      let finalText = '';
      for (let round = 0; round < MAX_ROUNDS; round++) {
        this.emit('status', { text: round ? 'Джарвис продолжает…' : 'Джарвис думает…', icon: 'search' });
        const md = await this.exchange(message);
        const { text, actions } = parseReply(md);
        finalText = text || finalText;
        const feedback = [];
        for (const a of actions) {
          if (this.cancelled) throw new Error('aborted');
          const out = await this.runAction(a).catch((e) => `Ошибка: ${e.message}`);
          if (out) feedback.push(`@@${a.cmd} ${a.arg || ''}\n${out}`);
        }
        if (!feedback.length) break;
        this.emit('new-step');
        message = `Результаты действий:\n${feedback.join('\n\n').slice(0, 6000)}\n\nКоротко ответь мне по результату (и при необходимости сделай следующие действия). ${REMINDER}`;
      }
      this.emit('done', { text: finalText || 'Готово.', source });
      return finalText;
    } catch (err) {
      log(`alice error: ${err.message}`);
      if (this.cancelled) this.emit('cancelled');
      else this.emit('error', err.message || String(err));
      this.fresh = true;
      this.ready = null; // next question starts from a fresh page
    } finally {
      this.busy = false;
      this.lastActivity = Date.now();
      this.scheduleUnload();
    }
    return '';
  }

  // Returns text to send back to Alice, or '' when nothing needs reporting.
  async runAction(a) {
    const t = this.tools;
    const arg = a.arg || '';
    switch (a.cmd) {
      case 'panel':
        await t.run('show_panel', { id: 'alice-' + slug(a.title), title: a.title, markdown: a.markdown || ' ', icon: '✨', size: /\|/.test(a.markdown || '') ? 'wide' : 'normal' });
        return '';
      case 'close':
        await t.run('close_panel', {});
        return '';
      case 'open':
      case 'app':
        await t.run('open', { target: arg.replace(/^<|>$/g, '') });
        return '';
      case 'keys': {
        const m = arg.match(/^(\S+)(?:\s+(\d+))?$/);
        const parts = arg.split(/\s*,\s*|\s+(?=\D)/).filter(Boolean);
        if (m && m[2]) await t.run('keyboard', { action: 'press', keys: [m[1]], hold_ms: Number(m[2]) });
        else if (parts.length > 1) await t.run('keyboard', { action: 'sequence', keys: parts });
        else await t.run('keyboard', { action: 'press', keys: [arg] });
        return '';
      }
      case 'type':
        await t.run('keyboard', { action: 'type', text: arg });
        return '';
      case 'focus':
        await t.run('windows', { action: 'focus', query: arg });
        return '';
      // Files: @@file / @@append blocks and one-line commands.
      case 'file':
      case 'append': {
        const files = require('./files');
        if (!a.title) return 'Ошибка: не указан путь файла';
        const content = (a.markdown || '').replace(/^```[^\n]*\n?|\n?```$/g, '');
        const f = a.cmd === 'append' ? await files.appendFile(a.title, content) : await files.createFile(a.title, content);
        // Documents open so you can see them; code and scripts are only shown in Explorer.
        if (a.cmd === 'file') { if (/\.(txt|md|csv|docx|html?|json|log|xml)$/i.test(f)) files.openSafe(f).catch(() => {}); else require('electron').shell.showItemInFolder(f); }
        this.emit('status', { text: `Сохранил ${require('path').basename(f)}`, icon: 'tool' });
        return ''; // Alice already said where it is: no extra round
      }
      case 'mkdir':
        return require('./files').run({ action: 'mkdir', path: arg });
      case 'readfile':
      case 'read':
      case 'ls':
        return require('./files').run({ action: 'read', path: arg || 'рабочий стол' });
      case 'findfile':
      case 'find':
        return require('./files').run({ action: 'find', query: arg });
      case 'rename': {
        const m = arg.match(/^(.+?)\s*(?:->|→|=>)\s*(.+)$/);
        if (!m) return 'Ошибка: пиши @@rename <путь> -> <новое имя>';
        return require('./files').run({ action: 'rename', path: m[1], name: m[2] });
      }
      case 'trash':
      case 'delete':
        return require('./files').run({ action: 'trash', path: arg });
      case 'skill': {
        if (!this.skill) return 'недоступно';
        const r = await this.skill(arg);
        return r ? r.say || 'Готово.' : 'Такой встроенной команды нет, сделай это другим способом.';
      }
      case 'sysinfo': {
        const sysinfo = require('./sysinfo');
        return sysinfo.summary(await sysinfo.read());
      }
      case 'windows':
        return await t.run('windows', { action: 'list' });
      case 'screen':
      case 'look':
        return (await require('./screen').look()).text;
      case 'click':
      case 'press':
        return await require('./screen').click(arg, { settings: this.settingsRef });
      case 'run':
        return await t.run('run_powershell', { command: arg, explanation: 'Джарвис хочет выполнить команду' });
      case 'timer': {
        const m = arg.match(/^(\d+)\s*(.*)$/);
        if (m) await t.run('set_timer', { seconds: Number(m[1]), message: m[2] || 'Таймер' });
        return '';
      }
      case 'remember':
        await t.run('memory', { action: 'save', fact: arg });
        return '';
      default:
        return '';
    }
  }
}

function slug(s) {
  return String(s || 'panel').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function code(c) { const e = new Error(c); e.code = c; return e; }
// Small log in %APPDATA%\Jarvis\logs to find out later why a request failed.
function log(line) {
  try {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'jarvis.log');
    try { if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.old'); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

module.exports = { WebAgent, parseReply, INSTRUCTIONS, REMINDER };
