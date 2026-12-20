// Offline speech recognition (Vosk, runs locally) with a wake word, plus Windows TTS.
(function () {
  // Common mis-hearings and speech-defect variants (lisp, burr "р", swallowed sounds).
  const WAKE_VARIANTS = {
    'джарвис': [
      'джарвис', 'джарвиз', 'джарвес', 'джервис', 'джарвиc', 'жарвис', 'жарвиз', 'дарвис', 'джавис', 'жавис',
      'джарис', 'джарвиш', 'джарвись', 'чарвис', 'гарвис', 'харвис', 'ярвис', 'зарвис', 'зярвис', 'дзарвис', 'дзярвис',
      'джалвис', 'джагвис', 'джаввис', 'джайвис', 'джавис', 'жалвис', 'жагвис', 'дялвис', 'джаоис', 'джарви', 'жарви',
      'джарвиса', 'джарвису', 'джарвисик', 'jarvis', 'jervis', 'jarvi', 'service',
    ],
    claude: ['клод', 'клауд', 'клоуд', 'клот', 'клоди', 'клади', 'claude', 'cloud', 'clod', 'clode', 'claud'],
    'алиса': ['алиса', 'алис', 'алися', 'алиска', 'элиса', 'олиса', 'лиса', 'алиса', 'алича', 'аииса'],
  };

  const norm = (t) => t.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]/gu, '');

  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 3) return 9;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return d[a.length][b.length];
  }

  // Sounds that people with speech defects (or the recogniser) swap: compare on a "sound skeleton".
  const skeleton = (t) => t
    .replace(/дж|дз|ж|з|ч|ш|щ|г|х|j/g, 'ж')
    .replace(/[рлгв]/g, 'р')
    .replace(/[аоэыеяи]/g, 'а')
    .replace(/с$|ц$|з$/, 'с');

  class Voice extends EventTarget {
    constructor() {
      super();
      this.state = 'off'; // off | loading | sleep | awake | busy
      this.model = null;
      this.modelLang = null;
      this.recognizer = null;
      this.stream = null;
      this.ctx = null;
      this.level = 0;
      this.awakeTimer = null;
      this.cfg = {};
      this.paused = false;
      this.pushToTalk = false;
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

    wakeWords() {
      const w = norm(this.cfg.wakeWord || 'Джарвис');
      const base = WAKE_VARIANTS[w] || [];
      return [...new Set([w, ...base].map(norm))].filter(Boolean);
    }

    isWake(t) {
      if (t.length < 3) return false;
      const words = this.wakeWords();
      for (const [k, w] of words.entries()) {
        if (t === w) return true;
        if (w.length >= 4 && t.startsWith(w) && t.length - w.length <= 2) return true;
        if (w.length < 4 || Math.abs(t.length - w.length) > 1) continue;
        const sameStart = skeleton(t)[0] === skeleton(w)[0];
        const max = k === 0 && w.length >= 6 && sameStart ? 2 : 1;
        if (lev(t, w) <= max) return true;
      }
      const sk = skeleton(this.wakeWords()[0]);
      const st = skeleton(t);
      return sk.length >= 4 && st[0] === sk[0] && Math.abs(st.length - sk.length) <= 1 && lev(st, sk) <= 1;
    }

    // Returns {hit, rest} where rest is what was said after the wake word.
    // Also tries two neighbouring words glued together ("джар вис").
    matchWake(text) {
      const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const t = norm(tokens[i]);
        if (this.isWake(t)) return { hit: true, rest: tokens.slice(i + 1).join(' ') };
        if (i + 1 < tokens.length && this.isWake(t + norm(tokens[i + 1]))) return { hit: true, rest: tokens.slice(i + 2).join(' ') };
      }
      return { hit: false, rest: '' };
    }

    async configure(cfg) {
      const prev = this.cfg;
      this.cfg = { ...cfg };
      const needRestart =
        prev.micDeviceId !== cfg.micDeviceId || prev.language !== cfg.language || prev.wakeEnabled !== cfg.wakeEnabled;
      if (needRestart || this.state === 'off') {
        await this.stop();
        if (cfg.wakeEnabled) await this.start().catch((e) => this.emit('error', e.message || String(e)));
      }
    }

    async ensureModel() {
      const lang = this.cfg.language === 'en' ? 'en' : 'ru';
      if (this.model && this.modelLang === lang) return this.model;
      if (this.model) { try { this.model.terminate(); } catch { /* ignore */ } this.model = null; }
      this.setState('loading');
      const ready = await window.island.voiceModelReady(lang);
      if (!ready) this.emit('model-download', { lang });
      const url = await window.island.voiceModel(lang);
      this.model = await Vosk.createModel(url);
      this.modelLang = lang;
      return this.model;
    }

    async start() {
      if (this.stream) return;
      const model = await this.ensureModel();
      const deviceId = this.cfg.micDeviceId && this.cfg.micDeviceId !== 'default' ? { exact: this.cfg.micDeviceId } : undefined;
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: { deviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      } catch (e) {
        if (deviceId) { // saved mic vanished: fall back to the default one
          this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        } else throw e;
      }
      this.ctx = new AudioContext();
      const source = this.ctx.createMediaStreamSource(this.stream);
      this.recognizer = new model.KaldiRecognizer(this.ctx.sampleRate);
      this.recognizer.on('partialresult', (m) => this.onPartial(m.result.partial || ''));
      this.recognizer.on('result', (m) => this.onResult(m.result.text || ''));

      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const tick = () => {
        if (!this.ctx) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        this.level = Math.min(1, rms * 9);
        this.emit('level', this.level);
        requestAnimationFrame(tick);
      };
      tick();

      const node = this.ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => {
        if (this.paused) return;
        try { this.recognizer.acceptWaveform(ev.inputBuffer); } catch (err) { console.error('acceptWaveform', err); }
      };
      source.connect(node);
      node.connect(this.ctx.destination);
      this.node = node;
      this.setState('sleep');
    }

    async stop() {
      clearTimeout(this.awakeTimer);
      if (this.node) { this.node.onaudioprocess = null; this.node.disconnect(); this.node = null; }
      if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
      if (this.ctx) { await this.ctx.close().catch(() => {}); this.ctx = null; }
      if (this.recognizer) { try { this.recognizer.remove(); } catch { /* ignore */ } this.recognizer = null; }
      this.setState('off');
    }

    setState(s) {
      if (this.state === s) return;
      this.state = s;
      this.emit('state', s);
    }

    // Start listening for a command right away (mic button / hotkey), wake word not needed.
    async listenNow() {
      if (!this.stream) await this.start();
      this.wake(true);
    }

    wake(manual) {
      this.setState('awake');
      this.pushToTalk = !!manual;
      this.emit('wake', { manual });
      clearTimeout(this.awakeTimer);
      this.awakeTimer = setTimeout(() => {
        if (this.state === 'awake') { this.idle(); this.emit('timeout'); }
      }, 9000);
    }

    onPartial(text) {
      if (!text) return;
      if (this.state === 'sleep') {
        const m = this.matchWake(text);
        if (m.hit) { this.wake(false); this.emit('partial', m.rest); }
      } else if (this.state === 'awake') {
        const m = this.matchWake(text);
        this.emit('partial', m.hit ? m.rest : text);
        clearTimeout(this.awakeTimer);
        this.awakeTimer = setTimeout(() => {
          if (this.state === 'awake') { this.idle(); this.emit('timeout'); }
        }, 6000);
      } else if (this.state === 'busy') {
        // Saying the wake word while Claude talks interrupts it.
        if (this.matchWake(text).hit) this.emit('interrupt');
      }
    }

    onResult(text) {
      text = text.trim();
      if (!text) return;
      if (this.state === 'sleep') {
        const m = this.matchWake(text);
        if (!m.hit) return;
        if (m.rest.split(' ').filter(Boolean).length >= 1 && m.rest.length > 2) this.command(m.rest);
        else this.wake(false);
      } else if (this.state === 'awake') {
        const m = this.matchWake(text);
        const cmd = m.hit ? m.rest : text;
        if (cmd.length > 1) this.command(cmd);
      } else if (this.state === 'busy') {
        const m = this.matchWake(text);
        if (m.hit) {
          this.emit('interrupt');
          if (m.rest.length > 2) this.command(m.rest);
          else this.wake(false);
        }
      }
    }

    command(text) {
      clearTimeout(this.awakeTimer);
      this.setState('busy');
      this.emit('command', text);
    }

    // Called when Claude finished (and stopped speaking): back to wake-word mode.
    idle() {
      clearTimeout(this.awakeTimer);
      if (this.stream && !this.cfg.wakeEnabled) { this.stop(); return; }
      if (this.stream) this.setState('sleep');
      else this.setState('off');
    }
  }

  // ── Text to speech via Windows voices ──
  const TTS = {
    speaking: false,
    voices: [],
    load() {
      return new Promise((resolve) => {
        const v = speechSynthesis.getVoices();
        if (v.length) { this.voices = v; return resolve(v); }
        speechSynthesis.onvoiceschanged = () => { this.voices = speechSynthesis.getVoices(); resolve(this.voices); };
        setTimeout(() => resolve(this.voices), 1500);
      });
    },
    pick(name, lang) {
      return this.voices.find((v) => v.name === name)
        || this.voices.find((v) => v.lang.toLowerCase().startsWith(lang) && /natural|online/i.test(v.name) && /dmitry|pavel|male|guy/i.test(v.name))
        || this.voices.find((v) => v.lang.toLowerCase().startsWith(lang) && /dmitry|pavel/i.test(v.name))
        || this.voices.find((v) => v.lang.toLowerCase().startsWith(lang) && /natural|online/i.test(v.name))
        || this.voices.find((v) => v.lang.toLowerCase().startsWith(lang))
        || this.voices[0];
    },
    clean(text) {
      return text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/[*_#`>|~]/g, '')
        .replace(/\[(.*?)\]\(.*?\)/g, '$1')
        // no emoji, stickers, pictographs or decorative symbols in speech
        .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}]/gu, ' ')
        .replace(/[•→←↑↓★☆✓✔✗✘▶◀►◄]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    },
    // Empty voice setting = the neural Jarvis voice (Piper «Руслан»), falling back to Windows voices.
    async speak(text, { voice, lang = 'ru', rate = 1, pitch = 0.9 } = {}) {
      this.stop();
      const clean = this.clean(text);
      if (!clean) return;
      const token = (this.token = (this.token || 0) + 1);
      if (!voice && lang === 'ru' && window.island && window.island.ttsSynth) {
        this.speaking = true;
        let wav = null;
        try { wav = await window.island.ttsSynth(clean, rate); } catch { wav = null; }
        if (token !== this.token) return; // stopped or replaced while synthesizing
        if (wav) return this.play(wav, token);
        this.speaking = false;
      }
      return this.speakSystem(clean, { voice, lang, rate, pitch });
    },
    play(wav, token) {
      return new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
        const a = new Audio(url);
        // A slightly lower, calmer delivery: play a touch slower without preserving pitch.
        a.preservesPitch = false;
        a.playbackRate = 0.96;
        this.audio = a;
        this.speaking = true;
        const end = () => { URL.revokeObjectURL(url); if (this.audio === a) { this.audio = null; this.speaking = false; } resolve(); };
        a.onended = a.onerror = end;
        a.onpause = () => { if (a.currentTime < a.duration) end(); };
        a.play().catch(end);
        if (token !== this.token) a.pause();
      });
    },
    speakSystem(clean, { voice, lang = 'ru', rate = 1, pitch = 0.9 } = {}) {
      return new Promise((resolve) => {
        const u = new SpeechSynthesisUtterance(clean);
        const v = this.pick(voice, lang);
        if (v) { u.voice = v; u.lang = v.lang; }
        u.rate = rate;
        u.pitch = pitch;
        u.onend = u.onerror = () => { this.speaking = false; resolve(); };
        this.speaking = true;
        speechSynthesis.speak(u);
      });
    },
    stop() {
      this.token = (this.token || 0) + 1;
      if (this.audio) { const a = this.audio; this.audio = null; a.pause(); }
      speechSynthesis.cancel();
      this.speaking = false;
    },
  };

  window.Voice = new Voice();
  window.TTS = TTS;
})();
