// Settings window logic.
(function () {
  const api = window.island;
  const $ = (s) => document.querySelector(s);
  let s = {};

  // navigation
  function go(section) {
    if (!document.getElementById(section)) return;
    document.querySelectorAll('.sidebar a').forEach((a) => a.classList.toggle('active', a.dataset.section === section));
    document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === section));
    if (section === 'memory') loadMemory();
    if (section === 'printer') applyPrinterType();
    if (section === 'voice') { startMeter(); loadHeard(); } else stopMeter();
  }
  document.querySelectorAll('.sidebar a').forEach((a) => (a.onclick = () => go(a.dataset.section)));
  api.onSettingsSection(go);

  async function save(patch) {
    s = await api.setSettings(patch);
    renderKeyState();
  }

  // bind generic controls
  function applyProvider(p) {
    document.querySelectorAll('.claude-only').forEach((el) => { el.style.display = p === 'claude' ? '' : 'none'; });
    document.querySelectorAll('.local-only').forEach((el) => { el.style.display = p === 'local' ? '' : 'none'; });
    document.querySelectorAll('.alice-only').forEach((el) => { el.style.display = p === 'alice' || !p ? '' : 'none'; });
    renderLocal();
  }

  // ---- local model ----
  const gb = (n) => (n ? `${(n / 1073741824).toFixed(1)} ГБ` : '');
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let scanning = false;
  function renderLocal() {
    const sel = document.querySelector('#localModel');
    if (!sel) return;
    const list = (s.localModels || []).slice();
    if (s.localModel && !list.some((m) => m.id === s.localModel)) {
      list.unshift({ id: s.localModel, name: s.localModel.replace(/^(gguf|ollama|lmstudio):/, '').split(/[\\/]/).pop(), source: '' });
    }
    if (!list.length) {
      sel.innerHTML = '<option value="">Модель не выбрана: нажми «Найти на компьютере»</option>';
    } else {
      sel.innerHTML = list.map((m) => {
        const where = /^ollama:/.test(m.id) ? 'Ollama' : /^lmstudio:/.test(m.id) ? 'LM Studio' : m.source || '';
        const label = [m.name, gb(m.size), where].filter(Boolean).join(' · ');
        return `<option value="${esc(m.id)}" title="${esc(m.id.replace(/^gguf:/, ''))}">${esc(label)}</option>`;
      }).join('');
      sel.value = s.localModel || '';
    }
    if (scanning) return;
    const st = document.querySelector('#localState');
    if (!s.localModel) { st.className = 'hint bad'; st.textContent = list.length ? 'Выбери модель в списке.' : 'Модель не выбрана.'; }
    else { st.className = 'hint'; st.textContent = /^gguf:/.test(s.localModel) ? 'Файл: ' + s.localModel.slice(5) : ''; }
  }
  // Records a key combination into an Electron accelerator ("Control+Shift+Space", "F2").
  const KEYNAMES = { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Esc', '+': 'Plus' };
  function accelerator(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
    let key = KEYNAMES[e.key] || e.key;
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (/^Numpad\d$/.test(e.code)) key = 'num' + e.code.slice(6);
    else if (key.length === 1) key = key.toUpperCase();
    const fkey = /^F\d{1,2}$/.test(key);
    if (!mods.length && !fkey && !['Insert', 'Pause', 'ScrollLock', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return null;
    return [...mods, key].join('+');
  }
  function bindHotkey(el, key) {
    el.value = s[key] || '';
    el.onfocus = () => { el.dataset.prev = el.value; el.value = 'Нажми клавиши…'; el.classList.add('recording'); api.suspendHotkeys(true); };
    el.onblur = () => { if (el.classList.contains('recording')) el.value = el.dataset.prev || ''; el.classList.remove('recording'); api.suspendHotkeys(false); };
    el.onkeydown = (e) => {
      e.preventDefault();
      if (e.key === 'Escape') { el.blur(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { el.classList.remove('recording'); el.value = ''; save({ [key]: '' }); el.blur(); return; }
      const acc = accelerator(e);
      if (!acc) return;
      el.classList.remove('recording');
      el.value = acc;
      save({ [key]: acc });
      el.blur();
    };
  }

  function bind() {
    document.querySelectorAll('[data-key]').forEach((el) => {
      const key = el.dataset.key;
      if (el.classList.contains('segmented')) {
        el.querySelectorAll('button').forEach((b) => {
          b.classList.toggle('on', b.value === String(s[key]));
          b.onclick = () => {
            el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
            save({ [key]: /^\d+$/.test(b.value) ? Number(b.value) : b.value });
          };
        });
        return;
      }
      if (el.classList.contains('hotkey')) { bindHotkey(el, key); return; }
      if (el.type === 'checkbox') {
        el.checked = !!s[key];
        el.onchange = () => save({ [key]: el.checked });
      } else if (el.type === 'range') {
        el.value = s[key];
        el.onchange = () => save({ [key]: Number(el.value) });
      } else if (el.tagName === 'SELECT') {
        if (s[key] !== undefined) el.value = String(s[key]);
        el.onchange = () => save({ [key]: key === 'displayId' ? Number(el.value) : el.value });
      } else {
        el.value = s[key] ?? '';
        el.onchange = () => save({ [key]: el.value.trim() });
      }
    });
  }

  function renderKeyState() {
    const st = $('#keyState');
    st.className = 'hint ' + (s.hasApiKey ? 'ok' : 'bad');
    st.textContent = s.hasApiKey ? `Ключ сохранён: ${s.apiKeyHint}` : 'Ключ не задан';
  }

  $('#saveKey').onclick = async () => {
    const v = $('#apiKey').value.trim();
    if (!v) return;
    await save({ apiKey: v });
    $('#apiKey').value = '';
    $('#testKey').click();
  };
  $('#testKey').onclick = async () => {
    const st = $('#keyState');
    st.className = 'hint';
    st.textContent = 'Проверяю…';
    const r = await api.testKey($('#apiKey').value.trim() || null);
    st.className = 'hint ' + (r.ok ? 'ok' : 'bad');
    st.textContent = r.ok ? 'Ключ работает ✓' : `Ошибка: ${r.error}`;
  };

  // 3D printer
  const PRINTER_KEY = {
    bambu: ['Код доступа', 'Восемь символов на экране принтера: Настройки → Сеть (LAN).'],
    moonraker: ['API-ключ', 'Обычно не нужен. Оставь пустым, если Mainsail или Fluidd открываются без пароля.'],
    octoprint: ['API-ключ', 'OctoPrint → Настройки → Application Keys или API.'],
    prusalink: ['Пароль PrusaLink', 'На экране принтера: Настройки → Сеть → PrusaLink.'],
  };
  function applyPrinterType() {
    const t = $('#printerType').value;
    document.querySelectorAll('.printer-field').forEach((el) => {
      const only = [...el.classList].find((c) => c.startsWith('p-'));
      if (el.id === 'bambuCodeRow') { if (t !== 'bambucloud') el.style.display = 'none'; return; } // shown only when Bambu asks for a code
      el.style.display = t === 'none' || (only && only !== `p-${t}`) || (t === 'bambucloud' && el.classList.contains('not-cloud')) ? 'none' : '';
    });
    $('.p-bambu-note').style.display = t === 'bambu' ? '' : 'none';
    $('.p-bambucloud-note').style.display = t === 'bambucloud' ? '' : 'none';
    $('#printerTypeHint').textContent = t === 'bambucloud' ? 'Через интернет, как Bambu Handy. Принтер может быть где угодно.' : 'Принтер и компьютер должны быть в одной сети.';
    if (t === 'bambucloud') renderBambu();
    const [label, hint] = PRINTER_KEY[t] || ['Ключ', ''];
    $('#printerKeyLabel').textContent = label;
    $('#printerKeyHint').textContent = (s.hasPrinterKey ? 'Сохранён. ' : '') + hint;
  }
  $('#printerType').addEventListener('change', () => setTimeout(applyPrinterType, 50));

  // Bambu Lab account
  function renderBambu(msg, bad) {
    const signed = !!s.hasBambuToken && !!s.bambuUser;
    if (!$('#bambuEmail').value) $('#bambuEmail').value = s.bambuEmail || '';
    $('#bambuRegion').value = s.bambuRegion || 'global';
    $('#bambuLoginBtn').textContent = signed ? 'Войти заново' : 'Войти';
    const days = s.bambuTokenAt ? Math.floor((Date.now() - s.bambuTokenAt) / 86400000) : 0;
    $('#bambuAccHint').textContent = signed
      ? `Вход выполнен: ${s.bambuEmail}${days > 75 ? ` (уже ${days} дн., скоро понадобится войти заново)` : ''}`
      : 'Почта и пароль, как в Bambu Handy. Пароль нужен один раз и не сохраняется.';
    const sel = $('#bambuDevice');
    sel.innerHTML = '';
    for (const d of s.bambuDevices || []) {
      const o = document.createElement('option');
      o.value = d.id;
      o.textContent = `${d.name}${d.model ? ` (${d.model})` : ''}${d.online ? '' : ' — не в сети'}`;
      sel.appendChild(o);
    }
    sel.value = s.printerSerial || '';
    $('#bambuDevRow').style.display = signed ? '' : 'none';
    const st = $('#bambuState');
    st.className = 'hint' + (bad ? ' bad' : msg ? ' ok' : '');
    st.textContent = msg || (signed && !(s.bambuDevices || []).length ? 'К аккаунту не привязано ни одного принтера.' : '');
  }
  async function bambuDone(r) {
    $('#bambuPassword').value = '';
    if (r.ok) {
      $('#bambuCodeRow').style.display = 'none';
      s = await api.getSettings();
      renderBambu(`Готово ✓ Принтеров в аккаунте: ${r.devices.length}`);
      setTimeout(() => $('#testPrinter').click(), 400);
    } else if (r.need) {
      $('#bambuCodeRow').style.display = '';
      $('#bambuCodeHint').textContent = r.need === 'tfa' ? 'Код из приложения двухфакторной защиты.' : 'Bambu прислал код на почту. Введи его здесь.';
      $('#bambuCode').focus();
    } else {
      const st = $('#bambuAccHint');
      st.className = 'hint bad';
      st.textContent = r.error;
    }
  }
  $('#bambuLoginBtn').onclick = async () => {
    const st = $('#bambuAccHint');
    st.className = 'hint';
    st.textContent = 'Вхожу…';
    bambuDone(await api.bambuLogin({ email: $('#bambuEmail').value.trim(), password: $('#bambuPassword').value, region: $('#bambuRegion').value }));
  };
  $('#bambuPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#bambuLoginBtn').click(); });
  $('#bambuCodeBtn').onclick = async () => {
    $('#bambuCodeHint').textContent = 'Проверяю…';
    bambuDone(await api.bambuCode($('#bambuCode').value.trim()));
  };
  $('#bambuCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#bambuCodeBtn').click(); });
  $('#bambuDevice').onchange = async () => {
    const d = (s.bambuDevices || []).find((x) => x.id === $('#bambuDevice').value);
    await save({ printerSerial: $('#bambuDevice').value, printerName: d ? d.name : '' });
    $('#testPrinter').click();
  };
  $('#bambuLogout').onclick = async () => {
    await api.bambuLogout();
    s = await api.getSettings();
    $('#printerType').value = 'none';
    applyPrinterType();
  };
  $('#savePrinterKey').onclick = async () => {
    await save({ printerKey: $('#printerKey').value.trim() });
    $('#printerKey').value = '';
    applyPrinterType();
    $('#testPrinter').click();
  };
  $('#testPrinter').onclick = async () => {
    const st = $('#printerState');
    st.className = 'hint';
    st.textContent = 'Подключаюсь…';
    const r = await api.printerTest();
    st.className = 'hint ' + (r.ok ? 'ok' : 'bad');
    st.textContent = r.ok ? `Есть связь ✓ ${r.text}` : `Не получилось: ${r.error}`;
  };

  // microphones
  async function loadMics() {
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach((t) => t.stop());
    } catch { /* permission denied */ }
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const sel = $('#mic');
    sel.innerHTML = '';
    for (const d of devs) {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.deviceId === 'default' ? `По умолчанию (${d.label.replace(/^По умолчанию - |^Default - /, '')})` : d.label || 'Микрофон';
      sel.appendChild(o);
    }
    sel.value = s.micDeviceId || 'default';
    if (!sel.value && sel.options.length) sel.value = sel.options[0].value;
  }
  navigator.mediaDevices.addEventListener('devicechange', loadMics);

  let meterStream = null;
  let meterCtx = null;
  async function startMeter() {
    stopMeter();
    try {
      const id = $('#mic').value;
      meterStream = await navigator.mediaDevices.getUserMedia({ audio: id && id !== 'default' ? { deviceId: { exact: id } } : true });
      meterCtx = new AudioContext();
      const an = meterCtx.createAnalyser();
      an.fftSize = 512;
      meterCtx.createMediaStreamSource(meterStream).connect(an);
      const buf = new Float32Array(an.fftSize);
      const loop = () => {
        if (!meterCtx) return;
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        $('#meter').style.width = `${Math.min(100, Math.sqrt(sum / buf.length) * 900)}%`;
        requestAnimationFrame(loop);
      };
      loop();
    } catch { /* no mic */ }
  }
  function stopMeter() {
    if (meterStream) meterStream.getTracks().forEach((t) => t.stop());
    if (meterCtx) meterCtx.close();
    meterStream = null;
    meterCtx = null;
    $('#meter').style.width = '0';
  }
  $('#mic').addEventListener('change', () => setTimeout(startMeter, 100));

  // voices
  function loadVoices() {
    const voices = speechSynthesis.getVoices();
    const sel = $('#ttsVoice');
    sel.innerHTML = '<option value="">Джарвис (нейросеть, офлайн)</option>';
    voices
      .slice()
      .sort((a, b) => (b.lang.startsWith('ru') - a.lang.startsWith('ru')) || a.name.localeCompare(b.name))
      .forEach((v) => {
        const o = document.createElement('option');
        o.value = v.name;
        o.textContent = `${v.name} (${v.lang})`;
        sel.appendChild(o);
      });
    sel.value = s.ttsVoice || '';
  }
  speechSynthesis.onvoiceschanged = loadVoices;
  // Neural voice status: downloaded / downloading / offer to download.
  async function neuralStatus(p) {
    const st = await api.ttsStatus();
    const el = $('#neuralStatus');
    const btn = $('#neuralDownload');
    const progress = p !== undefined ? p : st.progress;
    if (st.ready) { el.textContent = 'Голос Джарвиса: нейросеть «Руслан», скачан и работает без интернета.'; btn.hidden = true; }
    else if (progress !== null && progress !== undefined) { el.textContent = `Скачиваю голос Джарвиса… ${Math.round(progress * 100)} %`; btn.hidden = true; }
    else { el.textContent = `Голос Джарвиса ещё не скачан (${st.sizeMb} МБ). Пока говорит голос Windows.`; btn.hidden = false; }
  }
  $('#neuralDownload').onclick = () => { $('#neuralDownload').hidden = true; api.ttsDownload().then(() => neuralStatus()); };
  api.onTtsProgress((p) => neuralStatus(p === null ? undefined : p));
  neuralStatus();
  let testAudio = null;

  $('#testVoice').onclick = async () => {
    const phrase = 'Добрый вечер, сэр. Джарвис к вашим услугам.';
    if (testAudio) { testAudio.pause(); testAudio = null; }
    speechSynthesis.cancel();
    // The island speaks it, through the same voice chain as real replies.
    if (!s.ttsVoice && s.language !== 'en') { api.sayTest('Добрый вечер, сэр. Все системы в норме. Джарвис к вашим услугам.'); return; }
    const u = new SpeechSynthesisUtterance(s.language === 'en' ? 'Good evening, sir. Jarvis at your service.' : 'Добрый вечер, сэр. Джарвис к вашим услугам.');
    const v = speechSynthesis.getVoices().find((x) => x.name === s.ttsVoice)
      || speechSynthesis.getVoices().find((x) => x.lang.startsWith(s.language === 'en' ? 'en' : 'ru'));
    if (v) u.voice = v;
    u.rate = s.ttsRate || 1;
    speechSynthesis.speak(u);
  };

  // What the recogniser heard + user corrections ("стрим" -> "стим").
  async function loadHeard() {
    const heard = await api.voiceRecent();
    const box = $('#heardList');
    box.innerHTML = heard.length ? '<div class="title">Недавно услышал</div>' : '';
    for (const h of heard.slice(0, 8)) {
      const it = document.createElement('div');
      it.className = 'item';
      it.innerHTML = `<span>«${esc(h)}»</span><button class="btn">Исправить</button>`;
      it.querySelector('button').onclick = () => { $('#fixHeard').value = h; $('#fixMeant').value = h; $('#fixMeant').focus(); };
      box.appendChild(it);
    }
    const fixes = s.speechFixes || [];
    const fb = $('#fixList');
    fb.innerHTML = fixes.length ? '<div class="title">Поправки</div>' : '';
    fixes.forEach((f, i) => {
      const it = document.createElement('div');
      it.className = 'item';
      it.innerHTML = `<span>«${esc(f.heard)}» → «${esc(f.meant)}»</span><button class="btn">Удалить</button>`;
      it.querySelector('button').onclick = async () => { await save({ speechFixes: fixes.filter((_, j) => j !== i) }); loadHeard(); };
      fb.appendChild(it);
    });
  }
  $('#fixAdd').onclick = async () => {
    const heard = $('#fixHeard').value.trim().toLowerCase();
    const meant = $('#fixMeant').value.trim();
    if (!heard || !meant || heard === meant.toLowerCase()) return;
    const fixes = (s.speechFixes || []).filter((f) => f.heard !== heard);
    fixes.unshift({ heard, meant });
    await save({ speechFixes: fixes.slice(0, 100) });
    $('#fixHeard').value = ''; $('#fixMeant').value = '';
    loadHeard();
  };
  loadHeard();

  // memory
  async function loadMemory() {
    const items = await api.memoryList();
    const box = $('#memoryList');
    box.innerHTML = '';
    if (!items.length) {
      box.innerHTML = '<div class="mem"><span class="hint">Пока пусто. Джарвис запоминает важное сам, или скажи «запомни, что…».</span></div>';
      return;
    }
    items.forEach((f, i) => {
      const row = document.createElement('div');
      row.className = 'mem';
      const span = document.createElement('span');
      span.textContent = f;
      const b = document.createElement('button');
      b.textContent = '✕';
      b.title = 'Удалить';
      b.onclick = async () => { await api.memoryRemove(i); loadMemory(); };
      row.append(span, b);
      box.appendChild(row);
    });
  }
  $('#memoryClear').onclick = async () => {
    if (confirm('Удалить всё, что Джарвис запомнил?')) { await api.memoryClear(); loadMemory(); }
  };

  // about
  $('#checkUpdate').onclick = async () => {
    const b = $('#checkUpdate');
    b.textContent = 'Проверяю…';
    const r = await api.checkUpdate();
    if (r.error) b.textContent = 'Ошибка проверки';
    else if (r.available) {
      b.textContent = `Обновить до ${r.latest}`;
      b.classList.add('primary');
      b.onclick = async () => {
        b.textContent = 'Обновляю…';
        const ok = await api.installUpdate().catch(() => false);
        if (!ok) b.textContent = 'Не вышло. Скачай JarvisSetup.exe с GitHub';
      };
    } else b.textContent = 'Последняя версия ✓';
  };
  $('#quit').onclick = () => api.quit();

  // Whisper download / readiness line under «Распознавание команд».
  async function whisperLine() {
    const el = document.querySelector('#whisperState');
    if (!el) return;
    if (s.speechEngine === 'vosk') { el.textContent = ''; return; }
    const st = await api.whisperStatus();
    el.className = 'hint';
    if (st.status === 'downloading') el.textContent = `Скачиваю модель распознавания: ${Math.round((st.progress || 0) * 100)} %`;
    else if (st.status === 'error') { el.className = 'hint bad'; el.textContent = 'Не удалось скачать модель: ' + st.error; }
    else el.textContent = '';
  }
  whisperLine();
  setInterval(whisperLine, 2000);

  // local model buttons
  $('#localModel').onchange = () => save({ localModel: $('#localModel').value });
  $('#localScan').onclick = async () => {
    const b = $('#localScan');
    if (scanning) { api.localScanStop(); return; }
    scanning = true;
    b.textContent = 'Остановить поиск';
    const st = $('#localState');
    st.className = 'hint';
    st.textContent = 'Ищу модели…';
    let msg = '';
    let ok = false;
    try {
      s = await api.localScan();
      const n = (s.localModels || []).length;
      ok = n > 0;
      msg = ok ? `Нашёл моделей: ${n}. Выбери нужную и нажми «Проверить».` : 'Моделей не нашлось. Скачай файл .gguf или установи Ollama, потом нажми «Выбрать файл…» или поищи ещё раз.';
    } catch (e) {
      msg = 'Поиск не удался: ' + e.message;
    } finally {
      scanning = false;
      b.textContent = 'Найти на компьютере';
      renderLocal();
      st.className = 'hint ' + (ok ? 'ok' : 'bad');
      st.textContent = msg;
    }
  };
  $('#localPick').onclick = async () => { s = await api.localPick(); renderLocal(); };
  $('#localTest').onclick = async () => {
    const st = $('#localState');
    const b = $('#localTest');
    b.disabled = true;
    st.className = 'hint';
    st.textContent = 'Запускаю модель…';
    const r = await api.localTest();
    b.disabled = false;
    st.className = 'hint ' + (r.ok ? 'ok' : 'bad');
    st.textContent = r.ok ? `Работает (${(r.ms / 1000).toFixed(1)} с): «${r.text}»` : `Не получилось: ${r.error}`;
  };
  api.onLocalProgress((p) => {
    const st = $('#localState');
    if (p.status) { st.className = 'hint'; st.textContent = p.status; return; }
    if (!scanning) return;
    st.textContent = p.done ? 'Почти готово…' : `Ищу… найдено: ${p.found}${p.dir ? '. Сейчас: ' + p.dir.slice(-70) : ''}`;
  });

  (async () => {
    s = await api.getSettings();
    const applyTheme = (t) => document.documentElement.style.setProperty('--accent', s.useAccent === false ? '#0a84ff' : t.accent);
    applyTheme(await api.getTheme());
    api.onTheme && api.onTheme(applyTheme);
    const info = await api.appInfo();
    $('#version').textContent = `v${info.version}`;
    $('#repo').textContent = `github.com/${info.repo}`;
    $('#openRepo').onclick = () => window.open(`https://github.com/${info.repo}`, '_blank');
    const disp = $('#display');
    disp.innerHTML = '<option value="0">Основной экран</option>' + info.displays.map((d) => `<option value="${d.id}">${d.label}</option>`).join('');
    await loadMics();
    loadVoices();
    bind();
    renderKeyState();
    applyProvider(s.provider);
    $('#showAlice').onclick = () => api.showAlice();
    go(location.hash.slice(1) || 'account');
    api.onSettings((v) => { s = v; renderKeyState(); applyProvider(s.provider); });
  })();
})();
