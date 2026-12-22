// Island UI state machine.
(function () {
  const api = window.island;
  const $ = (s, r = document) => r.querySelector(s);
  const el = $('#island');
  const promptEl = $('#prompt');
  const answerEl = $('.answer-text');
  const statusEl = $('.view[data-name="thinking"] .status');
  const questionEl = $('.view[data-name="thinking"] .question');
  const transcriptEl = $('.transcript');
  const bars = [...document.querySelectorAll('.wave b')];
  const orbs = [...document.querySelectorAll('.orb')];

  let settings = {};
  let view = 'idle';
  let busy = false;
  let lastSource = 'text';
  let lastAnswer = '';
  let streamText = '';
  let collapseTimer = null;
  let hovering = false;
  let pinned = false;
  let confirmId = null;
  let speakToken = 0;
  let notifyQueue = [];
  let notifyTimer = null;
  const timers = []; // {end, text}

  // ── sizing ───────────────────────────────────────────────
  const SIZES = {
    idle: [126, 36, 18],
    listening: [400, 58, 29],
    thinking: [420, 60, 30],
    input: [500, 54, 27],
    notify: [360, 50, 25],
  };

  function setSize(w, h, r) {
    el.style.setProperty('--w', `${w}px`);
    el.style.setProperty('--h', `${h}px`);
    el.style.setProperty('--r', `${r}px`);
  }

  function idleSize() {
    const t = nextTimer();
    if (printerShown()) {
      if (hovering) return [360, 100, 30];
      return [t ? 260 : 196, 36, 18];
    }
    if (t) return [176, 36, 18];
    return SIZES.idle;
  }

  // ── 3D printer live activity ─────────────────────────────
  let printer = null;
  let finishedAt = 0;
  const fmtLeft = (m) => (m == null ? '' : m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}` : `${m} мин`);
  function printerShown() {
    if (!printer) return false;
    if (['printing', 'paused', 'preparing', 'error'].includes(printer.state)) return true;
    return printer.state === 'finished' && Date.now() - finishedAt < 15 * 60000; // keep "Готово" for 15 minutes
  }
  function renderPrinter(s) {
    const prev = printer;
    printer = s;
    if (s.state === 'finished' && (!prev || prev.state !== 'finished')) finishedAt = prev && prev.state !== 'offline' ? Date.now() : 0;
    const shown = printerShown();
    el.classList.toggle('has-printer', shown);
    for (const st of ['printing', 'paused', 'preparing', 'finished', 'error']) el.classList.toggle(`printer-${st}`, shown && s.state === st);
    if (shown) {
      const pct = s.state === 'finished' ? 100 : Math.max(0, Math.min(100, s.percent || 0));
      el.style.setProperty('--pp', pct);
      $('.ppct').textContent = s.state === 'finished' ? 'Готово' : s.state === 'error' ? 'Ошибка' : s.state === 'preparing' ? 'Подготовка' : `${pct}%`;
      $('.pleft').textContent = s.state === 'paused' ? 'пауза' : s.state === 'printing' ? fmtLeft(s.remainingMin) : '';
      $('.pd-file').textContent = s.file || '3D-печать';
      $('.pd-pct').textContent = `${pct}%`;
      $('.pd-bar').style.setProperty('--pw', `${pct}%`);
      const info = [];
      if (s.state === 'printing' && s.remainingMin != null) info.push(`осталось ${s.remainingMin >= 60 ? `${Math.floor(s.remainingMin / 60)} ч ${s.remainingMin % 60} мин` : `${s.remainingMin} мин`}`);
      if (s.state === 'paused') info.push('на паузе');
      if (s.state === 'error' && s.error) info.push(s.error);
      if (s.layer && s.totalLayers) info.push(`слой ${s.layer}/${s.totalLayers}`);
      if (s.nozzle != null) info.push(`сопло ${Math.round(s.nozzle)}°`);
      if (s.bed != null) info.push(`стол ${Math.round(s.bed)}°`);
      $('.pd-info').textContent = info.join(' · ');
    }
    if (view === 'idle') setSize(...idleSize());
  }
  api.onPrinter(renderPrinter);
  api.printerStatus().then((s) => s && renderPrinter(s)).catch(() => {});

  function setView(name) {
    view = name;
    el.dataset.view = name;
    el.classList.toggle('expanded', name !== 'idle');
    el.classList.remove('hover-idle');
    if (name === 'idle') setSize(...idleSize());
    else if (name === 'answer') sizeAnswer();
    else if (name === 'confirm') sizeConfirm();
    else setSize(...SIZES[name]);
    if (name !== 'input') api.setFocus(false);
    if (name === 'idle') flushNotify();
  }

  function sizeAnswer() {
    const maxText = 260;
    answerEl.style.maxHeight = `${maxText}px`;
    const textH = Math.min(maxText, answerEl.scrollHeight);
    const h = Math.max(92, 12 + 26 + 8 + textH + 16);
    setSize(500, h, Math.min(34, h / 2));
  }

  function sizeConfirm() {
    const box = $('.view[data-name="confirm"]');
    const h = Math.min(300, Math.max(150, box.scrollHeight + 4));
    setSize(500, h, 32);
  }

  // ── hit testing so clicks pass through everywhere except our UI ──
  let interactive = false;
  document.addEventListener('mousemove', (e) => {
    if (document.body.classList.contains('stowed')) return;
    const inside = !!e.target.closest('#island, .panel');
    if (inside !== interactive) {
      interactive = inside;
      api.setInteractive(inside);
    }
    const overIsland = !!e.target.closest('#island');
    if (overIsland !== hovering) {
      hovering = overIsland;
      if (view === 'idle') { el.classList.toggle('hover-idle', hovering); if (printerShown()) setSize(...idleSize()); }
      if (!hovering && view === 'answer' && !pinned && !busy) scheduleCollapse(4000);
    }
  });
  document.addEventListener('mouseleave', () => {
    if (interactive) { interactive = false; api.setInteractive(false); }
    hovering = false;
    el.classList.remove('hover-idle');
    if (view === 'idle') setSize(...idleSize());
  });

  // ── input ────────────────────────────────────────────────
  function openInput(prefill = '') {
    clearTimeout(collapseTimer);
    api.warmup();
    setView('input');
    api.setFocus(true);
    promptEl.value = prefill;
    setTimeout(() => promptEl.focus(), 60);
  }

  function closeInput() {
    promptEl.blur();
    api.setFocus(false);
    if (view === 'input') setView(busy ? 'thinking' : 'idle');
  }

  function submit(text, source = 'text') {
    text = (text || '').trim();
    if (!text) return;
    stopSpeaking();
    // Typed while he was listening or thinking: that voice request is over.
    if (source === 'text' && (Voice.state === 'awake' || Voice.state === 'busy')) Voice.idle();
    lastSource = source;
    busy = true;
    pinned = false;
    streamText = '';
    questionEl.textContent = text;
    statusEl.textContent = 'Думаю…';
    window.Sounds.play('send');
    setView('thinking');
    api.ask(text, source, source === 'voice' ? Voice.lastInfo || '' : '', source === 'voice' ? Voice.lastAlt || '' : '');
  }

  promptEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(promptEl.value); promptEl.value = ''; }
    if (e.key === 'Escape') closeInput();
  });
  window.addEventListener('blur', () => {
    if (view === 'input' && !promptEl.value.trim()) closeInput();
  });
  $('.view[data-name="input"] .send').onclick = () => { submit(promptEl.value); promptEl.value = ''; };
  $('.view[data-name="input"] .settings').onclick = () => { closeInput(); api.openSettings(); };
  $('.view[data-name="input"] .mic').onclick = async () => {
    closeInput();
    try { await Voice.listenNow(); } catch (e) { notify({ kind: 'error', text: 'Микрофон недоступен: ' + e.message }); }
  };

  el.addEventListener('click', (e) => {
    // Tap the island while Jarvis talks: he stops.
    if (TTS.speaking && !e.target.closest('button')) {
      stopSpeaking();
      if (!busy) Voice.idle();
      window.Sounds.play('pop');
      return;
    }
    if (view === 'idle') {
      el.classList.add('squish');
      setTimeout(() => el.classList.remove('squish'), 140);
      openInput();
    } else if (view === 'answer' && e.target.closest('.answer-text')) {
      pinned = true;
      clearTimeout(collapseTimer);
    } else if (view === 'notify' && !e.target.closest('button')) {
      hideNotify();
    }
  });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); api.openSettings(); });

  $('.view[data-name="thinking"] .stop').onclick = (e) => {
    e.stopPropagation();
    api.cancel();
    busy = false;
    confirmId = null;
    stopSpeaking();
    Voice.idle();
    setView('idle');
  };
  $('.view[data-name="answer"] .close').onclick = (e) => {
    e.stopPropagation();
    stopSpeaking();
    if (busy) { api.cancel(); busy = false; } // closed while still being written: no more of it
    Voice.idle();
    setView('idle');
  };
  $('.view[data-name="answer"] .reply').onclick = (e) => { e.stopPropagation(); stopSpeaking(); openInput(); };
  $('.view[data-name="answer"] .speak').onclick = (e) => {
    e.stopPropagation();
    if (TTS.speaking) { stopSpeaking(); if (!busy) Voice.idle(); return; }
    speak(lastAnswer);
  };

  // ── confirm ──────────────────────────────────────────────
  function askConfirm({ id, title, detail }) {
    confirmId = id;
    $('.confirm-title').textContent = title;
    $('.confirm-detail').textContent = detail;
    clearTimeout(collapseTimer);
    if (view === 'input') promptEl.blur();
    clearTimeout(notifyTimer);
    setView('confirm');
    window.Sounds.play('pop');
    if (window.__setStowed) window.__setStowed(false); // hidden with F2, the question would never be seen
  }
  function replyConfirm(ok) {
    if (confirmId == null) return;
    api.confirmReply(confirmId, ok);
    confirmId = null;
    statusEl.textContent = ok ? 'Выполняю…' : 'Отменено';
    setView(busy ? 'thinking' : 'idle');
  }
  $('.pill-btn.allow').onclick = (e) => { e.stopPropagation(); replyConfirm(true); };
  $('.pill-btn.deny').onclick = (e) => { e.stopPropagation(); replyConfirm(false); };

  // ── answer streaming ────────────────────────────────────
  function showAnswer(text, { streaming = false, error = false } = {}) {
    answerEl.classList.toggle('error', error);
    answerEl.textContent = text;
    if (streaming) {
      const c = document.createElement('span');
      c.className = 'cursor';
      answerEl.appendChild(c);
    }
    if (view !== 'answer' && view !== 'confirm' && view !== 'input') setView('answer');
    else if (view === 'answer') sizeAnswer();
    answerEl.scrollTop = answerEl.scrollHeight;
  }

  function scheduleCollapse(ms) {
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
      if (hovering || pinned || busy || TTS.speaking) return scheduleCollapse(3000);
      if (view === 'answer') setView('idle');
    }, ms);
  }

  function stopSpeaking() {
    speakToken++;
    TTS.stop();
    Voice.speakingText = '';
    $('.icon-btn.speak').classList.remove('on');
  }

  async function speak(text) {
    const my = ++speakToken; // a newer phrase or a stop makes the end of this one meaningless
    $('.icon-btn.speak').classList.add('on');
    Voice.setState('busy');
    Voice.speakingText = text;
    await TTS.speak(text, { voice: settings.ttsVoice, lang: settings.language === 'en' ? 'en' : 'ru', rate: settings.ttsRate || 1 });
    if (my !== speakToken) return;
    Voice.speakingText = '';
    $('.icon-btn.speak').classList.remove('on');
    if (Voice.state === 'busy' && !busy) Voice.idle();
  }

  api.onAgent(async (ev) => {
    switch (ev.type) {
      case 'status':
        if (!busy) return;
        statusEl.textContent = ev.text;
        if (view === 'answer' && !streamText.trim()) setView('thinking');
        break;
      case 'delta':
        if (!busy) return;
        streamText += ev.text;
        if (streamText.trim()) showAnswer(streamText, { streaming: true });
        break;
      case 'text':
        if (!busy) return;
        streamText = ev.text || '';
        if (streamText.trim()) showAnswer(streamText, { streaming: true });
        break;
      case 'new-step':
        if (!busy) return;
        streamText = '';
        if (view === 'answer') setView('thinking');
        break;
      case 'confirm':
        askConfirm(ev);
        break;
      case 'confirm-drop': // answered by «stop» or a new question
        confirmId = null;
        if (view === 'confirm') setView(busy ? 'thinking' : 'idle');
        break;
      case 'done': {
        if (ev.quiet) { // a local action like "пауза" or "следующий трек": no answer card, just a soft tick
          busy = false;
          window.Sounds.play('done');
          Voice.idle();
          if (view !== 'input') setView('idle');
          break;
        }
        busy = false;
        lastAnswer = (ev.text || streamText || '').trim() || 'Готово.';
        showAnswer(lastAnswer);
        window.Sounds.play('done');
        const wantVoice = settings.voiceReplies && (ev.source === 'voice' || lastSource === 'voice');
        if (wantVoice) {
          await speak(lastAnswer);
          if (!busy) scheduleCollapse(5000);
        } else {
          Voice.idle();
          scheduleCollapse(Math.min(25000, Math.max(7000, lastAnswer.length * 70)));
        }
        break;
      }
      case 'error':
        busy = false;
        lastAnswer = ev.text;
        showAnswer(ev.text, { error: true });
        el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
        window.Sounds.play('error');
        Voice.idle();
        scheduleCollapse(12000);
        break;
      case 'cancelled':
        busy = false;
        Voice.idle();
        if (view !== 'input') setView('idle');
        break;
      case 'reset':
        notify({ kind: 'info', text: 'Новый диалог' });
        break;
    }
  });

  // ── notifications & timers ──────────────────────────────
  const NOTIFY_ICONS = { info: 'ℹ️', error: '⚠️', update: '⬆️', timer: '⏰', 'timer-set': '⏱️', model: '🎙️', printer: '🖨️', battery: '🔋' };

  function notify(n) {
    if (n.kind === 'timers-clear') { timers.length = 0; if (view === 'idle') setSize(...idleSize()); return; }
    if (window.__setStowed && (n.kind === 'timer' || n.kind === 'update')) window.__setStowed(false);
    if (n.kind === 'timer-set' && n.end) {
      if (!timers.some((t) => t.end === n.end)) timers.push({ end: n.end, text: n.text });
      if (view === 'idle') setSize(...idleSize());
      if (n.silent) return;
    }
    if ((n.kind === 'printer' || n.kind === 'battery') && n.speak) {
      if (window.__setStowed) window.__setStowed(false);
      window.Sounds.play(n.kind === 'printer' && !n.bad ? 'timer' : 'error');
      if (n.kind === 'printer') { el.classList.remove('squish'); void el.offsetWidth; el.classList.add('squish'); setTimeout(() => el.classList.remove('squish'), 260); }
      announce(n.say || n.text, 900);
      return showNotify(n, view === 'idle' || view === 'notify');
    }
    if (n.kind === 'timer') {
      timers.splice(0, timers.length, ...timers.filter((t) => t.end > Date.now() + 500));
      window.Sounds.play('timer');
      announce(n.text, 1300);
      return showNotify(n, view !== 'confirm' && view !== 'input' && view !== 'listening');
    }
    if (view === 'idle') showNotify(n);
    else notifyQueue.push(n);
  }

  // Says a notice, but never talks over a command being spoken or a question being worked on.
  function announce(text, delay) {
    if (!settings.voiceReplies) return;
    setTimeout(() => { if (Voice.state !== 'awake' && !busy && !TTS.speaking) speak(text); }, delay);
  }

  function showNotify(n, force) {
    if (!force && view !== 'idle') return notifyQueue.push(n);
    clearTimeout(notifyTimer);
    $('.notify-icon').textContent = NOTIFY_ICONS[n.kind] || '✨';
    $('.notify-text').textContent = n.text;
    const btn = $('.notify-action');
    btn.classList.add('hidden');
    if (n.kind === 'update') {
      btn.textContent = 'Обновить';
      btn.classList.remove('hidden');
      btn.onclick = async (e) => {
        e.stopPropagation();
        const ok = await api.installUpdate().catch(() => false);
        if (!ok) $('.notify-text').textContent = 'Запусти JarvisSetup.exe для обновления';
      };
    }
    setView('notify');
    if (n.kind === 'error') window.Sounds.play('error');
    notifyTimer = setTimeout(hideNotify, n.kind === 'update' ? 12000 : n.kind === 'timer' ? 15000 : 4200);
  }

  function hideNotify() {
    clearTimeout(notifyTimer);
    if (view === 'notify') setView(busy ? 'thinking' : 'idle');
  }

  function flushNotify() {
    if (notifyQueue.length) {
      const n = notifyQueue.shift();
      setTimeout(() => { if (view === 'idle') showNotify(n); else notifyQueue.unshift(n); }, 700);
    }
  }

  function nextTimer() {
    const now = Date.now();
    const active = timers.filter((t) => t.end > now);
    return active.sort((a, b) => a.end - b.end)[0];
  }

  setInterval(() => {
    const badge = $('.idle-badge');
    const t = nextTimer();
    if (t) {
      const s = Math.max(0, Math.round((t.end - Date.now()) / 1000));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const ss = String(s % 60).padStart(2, '0');
      badge.textContent = `⏱ ${h ? h + ':' + String(m).padStart(2, '0') : m}:${ss}`;
    } else badge.textContent = '';
    if (printer && el.classList.contains('has-printer') !== printerShown()) renderPrinter(printer); // "Готово" expires
    if (view === 'idle' && !hovering) setSize(...idleSize());
  }, 1000);

  api.onNotify(notify);
  api.onPanelShow((p) => window.Panels.show(p));
  api.onPanelClose(({ id }) => window.Panels.close(id));
  // ── hide / show (F2 by default) ───────────────────────────
  let stowed = false;
  function setStowed(on) {
    if (on === stowed) return;
    stowed = on;
    const b = document.body;
    b.classList.remove('stow-in', 'stow-out');
    void b.offsetWidth; // restart the animation
    b.classList.add(on ? 'stow-out' : 'stow-in');
    b.classList.toggle('stowed', on);
    window.Sounds.play(on ? 'stow' : 'unstow');
    if (on) {
      if (view === 'input') closeInput();
      if (interactive) { interactive = false; api.setInteractive(false); }
      el.classList.remove('hover-idle');
    }
  }
  window.__setStowed = setStowed;
  // Once the drop-in finishes, release the animation so squish/shake transforms work again.
  el.addEventListener('animationend', (e) => {
    if (e.animationName === 'stowIn') document.body.classList.remove('stow-in');
  });

  api.onCommand((c) => {
    if (c.type === 'toggle-hidden') { setStowed(!stowed); return; }
    if (c.type === 'show') { setStowed(false); return; }
    if (c.type === 'say') { speak(c.text); return; }
    if (c.type === 'voice-restart') { if (Voice.state === 'sleep' || Voice.state === 'off') Voice.restart(); return; }
    if (c.type === 'toggle-input' && TTS.speaking) { stopSpeaking(); if (!busy) Voice.idle(); return; } // the hotkey also shuts him up
    if (c.type === 'toggle-input') { setStowed(false); view === 'input' ? closeInput() : openInput(); }
    if (c.type === 'open-input') { setStowed(false); openInput(); }
  });

  // Something is already typed: a voice command must not throw it away.
  const typing = () => view === 'input' && !!promptEl.value.trim();

  // ── voice wiring ─────────────────────────────────────────
  const micDot = $('.mic-dot');
  Voice.addEventListener('state', (e) => {
    micDot.className = 'dot mic-dot ' + ({ sleep: 'on', awake: 'on', busy: 'on', loading: 'loading', off: '' }[e.detail] || '');
  });
  Voice.addEventListener('wake', () => {
    if (window.__setStowed) window.__setStowed(false);
    if (view === 'confirm' || typing()) { setTimeout(() => { if (Voice.state === 'awake') Voice.idle(); }, 0); return; }
    stopSpeaking();
    if (busy) api.cancel();
    busy = false;
    transcriptEl.classList.remove('has-text');
    $('.transcript .text').textContent = '';
    window.Sounds.play('wake');
    clearTimeout(collapseTimer);
    setView('listening');
    api.warmup();
  });
  Voice.addEventListener('partial', (e) => {
    if (view !== 'listening') return;
    $('.transcript .text').textContent = e.detail;
    transcriptEl.classList.toggle('has-text', !!e.detail);
  });
  Voice.addEventListener('command', (e) => {
    if (view === 'confirm' || typing()) { Voice.idle(); return; }
    $('.transcript .text').textContent = e.detail;
    submit(e.detail, 'voice');
  });
  Voice.addEventListener('timeout', () => { if (view === 'listening') { window.Sounds.play('stow'); setView('idle'); } });
  // "Стоп" / "Джарвис, хватит" / the wake word while he talks or thinks.
  Voice.addEventListener('transcribing', () => { if (view === 'listening') { $('.transcript .text').textContent = 'Распознаю…'; transcriptEl.classList.add('has-text'); } });
  Voice.addEventListener('interrupt', (e) => {
    stopSpeaking();
    if (e.detail && e.detail.stop) {
      if (busy) { api.cancel(); busy = false; }
      window.Sounds.play('pop');
      Voice.idle();
      if (view === 'thinking' || view === 'listening') setView('idle');
      else if (view === 'answer') scheduleCollapse(2500);
    } else if (!busy) Voice.idle(); // the wake word is still being said: the next words wake him
  });
  Voice.addEventListener('model-download', () => notify({ kind: 'model', text: 'Скачиваю голосовую модель (~45 МБ)…' }));
  Voice.addEventListener('error', (e) => notify({ kind: 'error', text: 'Голос: ' + e.detail }));
  Voice.addEventListener('level', (e) => {
    const lv = e.detail;
    for (const o of orbs) o.style.setProperty('--level', view === 'listening' ? lv.toFixed(3) : 0);
    if (view !== 'listening') return;
    const t = performance.now() / 160;
    bars.forEach((b, i) => {
      const wobble = 0.55 + 0.45 * Math.sin(t + i * 1.3);
      b.style.height = `${Math.max(5, Math.min(26, 5 + lv * 34 * wobble))}px`;
    });
  });
  api.onModelProgress(({ progress }) => {
    if (view === 'notify' && $('.notify-icon').textContent === NOTIFY_ICONS.model) {
      $('.notify-text').textContent = progress >= 1 ? 'Голосовая модель готова' : `Скачиваю голосовую модель… ${Math.round(progress * 100)}%`;
      clearTimeout(notifyTimer);
      notifyTimer = setTimeout(hideNotify, progress >= 1 ? 2500 : 60000);
    }
  });

  // ── theme & settings ─────────────────────────────────────
  function applyTheme(t) {
    const html = document.documentElement;
    html.dataset.theme = t.dark ? 'dark' : 'light';
    const style = settings.islandStyle || t.style || 'auto';
    html.dataset.island = style === 'auto' ? (t.dark ? 'dark' : 'light') : style;
    html.style.setProperty('--accent', settings.useAccent === false ? '#0a84ff' : t.accent);
  }

  async function applySettings(s) {
    settings = s;
    window.Sounds.setEnabled(s.sounds !== false);
    document.documentElement.classList.toggle('lite', !!s.liteActive);
    applyTheme(await api.getTheme());
    Voice.configure({ micDeviceId: s.micDeviceId, language: s.language, wakeEnabled: s.wakeEnabled, wakeWord: s.wakeWord, speechDefect: !!s.speechDefect, listenWait: Number(s.listenWait) || 4, ignoreInTalk: !!s.ignoreInTalk, english: s.understandEnglish !== false && s.speechEngine === 'vosk', whisper: s.speechEngine !== 'vosk' });
    if (!s.wakeEnabled) micDot.className = 'dot mic-dot';
  }

  api.onTheme(applyTheme);
  api.onSettings(applySettings);

  (async () => {
    await TTS.load();
    await applySettings(await api.getSettings());
    setView('idle');
    // Little hello animation on launch.
    setTimeout(() => notify({ kind: 'info', text: settings.provider !== 'claude' || settings.hasApiKey ? `Скажи «${settings.wakeWord || 'Джарвис'}» или нажми на островок` : 'Добавь API-ключ в настройках' }), 600);
  })();
})();
