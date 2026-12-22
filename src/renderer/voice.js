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

  // Said while Jarvis is talking or thinking: stop right away.
  const STOP_WORDS = /^(стоп|хватит|замолчи|помолчи|молчи|тихо|тише тише|достаточно|отмена|отмени|прекрати|заткнись|всё|все хватит|ладно хватит|понял|спасибо хватит|stop)$/;
  // Sounds and filler words that are not a command, and phrases that mean "never mind".
  const FILLER = /^((а|э|ээ|эм|мм|ммм|м|ну|так|угу|ага|хм|о|ой|ох|ах|и|вот|да|ну да|это|слушай|сейчас|щас|короче)\s*)+$/;
  const CANCEL = /^(отмена|отмени|ничего|не надо|забудь|ошибся|ошибка|случайно|показалось|никак|нет|нет ничего|ничего не надо|всё нормально|все нормально|проехали|не тебе|я не тебе|извини)$/;
  const isNothing = (t) => !t || t.replace(/[^а-яёa-z0-9]/gi, '').length < 2 || FILLER.test(t.toLowerCase().replace(/ё/g, 'е'));
  const isCancel = (t) => CANCEL.test(String(t).toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z ]/g, '').trim());
  const STOP_ANYWHERE = /(^|\s)(стоп|хватит|замолчи|помолчи|прекрати|заткнись)(\s|$)/;

  // Speech-defect mode: hissing sounds (lisp), р/л/в/г/й (burr) and vowel shades collapse,
  // but the first sound class still has to match, so «сервис» or «давид» don't wake him.
  const defectSkeleton = (t) => t
    .replace(/[ьъ]/g, '')
    .replace(/дж|дз|j/g, 'ж')
    .replace(/[жзшщчц]/g, 'ж')
    .replace(/[рлвгй]/g, 'р')
    .replace(/[аяо]/g, 'а')
    .replace(/[еэиыю]/g, 'е')
    .replace(/[сжз]$/, 'с')
    .replace(/(.)\1+/g, '$1');

  // Real words that sound close to «Джарвис» but must not wake him.
  const WAKE_STOPLIST = new Set(['жалеешь', 'жалеет', 'гарри', 'дарвин', 'давид', 'сервис', 'жарко', 'жалко', 'джинсы', 'зависть', 'запись', 'дарить', 'жаркий']);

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
      this.speakingText = ''; // what Jarvis is saying right now, so his own voice never "wakes" him
    }

    // True if the heard words are mostly Jarvis's own speech coming back through the speakers.
    isEcho(text) {
      if (!this.speakingText) return false;
      const said = new Set(this.speakingText.toLowerCase().split(/\s+/).map(norm).filter(Boolean));
      const heard = text.toLowerCase().split(/\s+/).map(norm).filter(Boolean);
      if (heard.length < 2) return false;
      const hits = heard.filter((w) => said.has(w)).length;
      return hits / heard.length >= 0.6;
    }

    isStop(text) {
      const t = text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\s]/gu, '').trim();
      return STOP_WORDS.test(t) || (t.split(/\s+/).length <= 4 && STOP_ANYWHERE.test(t));
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

    wakeWords() {
      const w = norm(this.cfg.wakeWord || 'Джарвис');
      const base = WAKE_VARIANTS[w] || [];
      return [...new Set([w, ...base].map(norm))].filter(Boolean);
    }

    isWake(t) {
      if (t.length < 3 || WAKE_STOPLIST.has(t)) return false;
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
      if (sk.length >= 4 && st[0] === sk[0] && Math.abs(st.length - sk.length) <= 1 && lev(st, sk) <= 1) return true;
      if (this.cfg.speechDefect) {
        // Looser: compare coarse sound skeletons of every variant, allowing two slips.
        const dt = defectSkeleton(t);
        for (const w of words) {
          const dw = defectSkeleton(w);
          if (dw.length >= 5 && dt.length >= 5 && dt[0] === dw[0] && dt.at(-1) === dw.at(-1) && Math.abs(dt.length - dw.length) <= 1 && lev(dt, dw) <= 1) return true;
        }
      }
      return false;
    }

    // Returns {hit, rest} where rest is what was said after the wake word.
    // Also tries two neighbouring words glued together ("джар вис").
    matchWake(text) {
      const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const t = norm(tokens[i]);
        if (this.isWake(t)) return { hit: true, before: tokens.slice(0, i).join(' '), rest: tokens.slice(i + 1).join(' ') };
        if (i + 1 < tokens.length && this.isWake(t + norm(tokens[i + 1]))) return { hit: true, before: tokens.slice(0, i).join(' '), rest: tokens.slice(i + 2).join(' ') };
      }
      return { hit: false, rest: '' };
    }

    // One at a time: two overlapping restarts would leave two microphones open.
    queue(fn) {
      this.chain = (this.chain || Promise.resolve()).then(fn, fn);
      return this.chain;
    }

    configure(cfg) { return this.queue(() => this.applyConfig(cfg)); }

    // The microphone was unplugged, or the PC woke up: open it again.
    restart() {
      return this.queue(async () => {
        if (!this.cfg.wakeEnabled || this.state === 'awake' || this.state === 'busy') return;
        await this.stop();
        await this.start().catch((e) => { this.setState('off'); this.emit('error', e.message || String(e)); });
      });
    }

    micLost() {
      clearTimeout(this.lostTimer);
      this.lostTimer = setTimeout(async () => {
        if (!this.stream || this.stream.getAudioTracks().some((t) => t.readyState === 'live')) return;
        await this.stop();
        this.emit('timeout'); // the island may be waiting for a command
        if (this.cfg.wakeEnabled) this.restart();
      }, 1500);
    }

    async applyConfig(cfg) {
      const prev = this.cfg;
      this.cfg = { ...cfg };
      if (!!prev.ignoreInTalk !== !!cfg.ignoreInTalk) { this.talk = []; this.talkPhrase = false; this.watchCalls(); }
      const needRestart =
        prev.micDeviceId !== cfg.micDeviceId || prev.language !== cfg.language || prev.wakeEnabled !== cfg.wakeEnabled || !!prev.english !== !!cfg.english;
      if (needRestart || this.state === 'off') {
        await this.stop();
        if (cfg.wakeEnabled) await this.start().catch((e) => { this.setState('off'); this.emit('error', e.message || String(e)); });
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

    async ensureEnglish() {
      if (this.enModel) return this.enModel;
      const url = await window.island.voiceModel('en');
      this.enModel = await Vosk.createModel(url);
      return this.enModel;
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
      for (const t of this.stream.getAudioTracks()) t.onended = () => this.micLost();
      if (!this.watching && navigator.mediaDevices.addEventListener) {
        this.watching = true;
        // A headset plugged in after its loss: try again.
        navigator.mediaDevices.addEventListener('devicechange', () => {
          clearTimeout(this.deviceTimer);
          this.deviceTimer = setTimeout(() => { if (!this.stream && this.cfg.wakeEnabled && this.state === 'off') this.restart(); }, 2000);
        });
      }
      this.ctx = new AudioContext();
      const source = this.ctx.createMediaStreamSource(this.stream);
      this.recognizer = new model.KaldiRecognizer(this.ctx.sampleRate);
      try { this.recognizer.setWords(true); } catch { /* old vosk-browser */ }
      this.recognizer.on('partialresult', (m) => this.onPartial(m.result.partial || ''));
      this.recognizer.on('result', (m) => {
        this.lastRu = { conf: avgConf(m.result.result), at: Date.now() };
        this.onResult(m.result.text || '');
      });
      // English: a second small recogniser listens to the same sound. Its result wins only when it is
      // clearly surer than the Russian one (measured: ~1.0 on English speech, ≤0.77 on Russian).
      this.enRec = null;
      if (this.cfg.english && this.modelLang === 'ru') {
        try {
          const en = await this.ensureEnglish();
          this.enRec = new en.KaldiRecognizer(this.ctx.sampleRate);
          try { this.enRec.setWords(true); } catch { /* ignore */ }
          this.enRec.on('result', (m) => {
            const words = m.result.result || [];
            if (words.length) this.lastEn = { text: m.result.text || '', conf: avgConf(words), words: words.length, at: Date.now() };
          });
        } catch (e) { console.error('english model', e); this.enRec = null; }
      }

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

      // The last 12 s of sound at 16 kHz: after «Джарвис» the command is cut from here for Whisper.
      this.ring = new Float32Array(16000 * 12);
      this.ringPos = 0; // total samples written
      this.speechStart = Date.now();
      this.quietSince = Date.now();
      const ratio = this.ctx.sampleRate / 16000;
      const node = this.ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => {
        if (this.paused) return;
        const inp = ev.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < inp.length; i++) sum += inp[i] * inp[i];
        const rms = Math.sqrt(sum / inp.length);
        const now = Date.now();
        if (rms > 0.012) { if (now - this.quietSince > 600) this.speechStart = now - Math.round((inp.length / this.ctx.sampleRate) * 1000); this.quietSince = Infinity; }
        else if (this.quietSince === Infinity) this.quietSince = now;
        for (let pos = 0; pos < inp.length; pos += ratio) {
          this.ring[this.ringPos % this.ring.length] = inp[Math.floor(pos)];
          this.ringPos++;
        }
        try { this.recognizer.acceptWaveform(ev.inputBuffer); } catch (err) { console.error('acceptWaveform', err); }
        if (this.enRec) { try { this.enRec.acceptWaveform(ev.inputBuffer); } catch { /* ignore */ } }
      };
      source.connect(node);
      node.connect(this.ctx.destination);
      this.node = node;
      this.setState('sleep');
    }

    async stop() {
      clearInterval(this.awakeTimer);
      this.cmdSeq = (this.cmdSeq || 0) + 1;
      if (this.node) { this.node.onaudioprocess = null; this.node.disconnect(); this.node = null; }
      if (this.stream) { this.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); }); this.stream = null; }
      if (this.ctx) { await this.ctx.close().catch(() => {}); this.ctx = null; }
      if (this.recognizer) { try { this.recognizer.remove(); } catch { /* ignore */ } this.recognizer = null; }
      if (this.enRec) { try { this.enRec.remove(); } catch { /* ignore */ } this.enRec = null; }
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
      // Where the command's sound starts: the phrase that had «Джарвис» in it.
      this.segStart = Math.max(this.speechStart || Date.now(), Date.now() - 10000) - 300;
      if (this.cfg.whisper) window.island.whisperWarm();
      this.setState('awake');
      this.pushToTalk = !!manual;
      this.emit('wake', { manual });
      this.awakeAt = Date.now();
      this.heard = '';
      this.heardAt = 0;
      clearInterval(this.awakeTimer);
      this.awakeTimer = setInterval(() => this.awakeTick(), 200);
    }

    // While waiting for a command: if nothing is said, close quickly (an accidental «Джарвис»);
    // once he hears words, wait only for a short pause after the last one.
    awakeTick() {
      if (this.state !== 'awake') { clearInterval(this.awakeTimer); return; }
      const now = Date.now();
      const wait = (Number(this.cfg.listenWait) || 4) * 1000 + (this.pushToTalk ? 3000 : 0);
      if (!this.heard) {
        if (now - this.awakeAt > wait) this.giveUp();
        return;
      }
      if (now - this.heardAt > 1500 || now - this.awakeAt > 20000) {
        const t = this.heard;
        if (isNothing(t) || isCancel(t)) this.giveUp();
        else this.command(t);
      }
    }

    // «Не реагировать во время разговора»: the name counts only when it starts a phrase and there was
    // hardly any other speech in the last half a minute, and no call is going on in this PC.
    inTalk(before) {
      if (!this.cfg.ignoreInTalk) return false;
      if (this.inCall) return true;
      if (before && !isNothing(before) && !/^((эй|привет|слушай|окей|ок|hey|ok|okay)\s*)+$/i.test(before)) return true;
      const now = Date.now();
      this.talk = (this.talk || []).filter((x) => now - x.at < 30000);
      return this.talk.reduce((a, x) => a + x.n, 0) >= 5;
    }

    // Speech that was not meant for Jarvis (only the number of words is kept).
    noteTalk(text) {
      if (!this.cfg.ignoreInTalk || Date.now() - (this.idleAt || 0) < 2000) return; // the end of his own answer
      const n = text.split(/\s+/).filter((w) => w.length > 1).length;
      if (n) (this.talk = this.talk || []).push({ at: Date.now(), n });
    }

    // Asks Windows now and then whether a call is going on; only while the setting is on.
    watchCalls() {
      clearInterval(this.callTimer);
      this.callTimer = null;
      this.inCall = false;
      if (!this.cfg.ignoreInTalk || !window.island || !window.island.inCall) return;
      const check = () => window.island.inCall().then((v) => { this.inCall = !!v && !!this.cfg.ignoreInTalk; }).catch(() => {});
      check();
      this.callTimer = setInterval(check, 5000);
    }

    giveUp() {
      this.idle();
      this.emit('timeout');
    }

    onPartial(text) {
      if (!text) return;
      if (this.state === 'sleep') {
        const m = this.matchWake(text);
        if (m.hit && !this.talkPhrase) {
          // Decided once per phrase: it stays ignored to its end.
          if (this.inTalk(m.before)) this.talkPhrase = true;
          else { this.wake(false); this.emit('partial', m.rest); }
        }
      } else if (this.state === 'awake') {
        const m = this.matchWake(text);
        const t = (m.hit ? m.rest : text).trim();
        if (t && t !== this.heard) { this.heard = t; this.heardAt = Date.now(); }
        this.emit('partial', t);
      } else if (this.state === 'busy') {
        // "Стоп" / "хватит" stops him; the wake word interrupts and listens for a new command.
        if (this.isEcho(text)) return;
        if (this.isStop(text)) { this.emit('interrupt', { stop: true }); return; }
        const m = this.matchWake(text);
        if (m.hit && this.isStop(m.rest)) { this.emit('interrupt', { stop: true }); return; }
        if (m.hit) this.emit('interrupt', { stop: false });
      }
    }

    onResult(text) {
      text = text.trim();
      if (!text) return;
      if (this.state === 'sleep') {
        const m = this.matchWake(text);
        const ignored = this.talkPhrase || (m.hit && this.inTalk(m.before));
        this.talkPhrase = false;
        if (!m.hit || ignored) { this.noteTalk(text); return; }
        const rest = m.rest.trim();
        if (isCancel(rest)) return; // «Джарвис… нет, ничего»
        if (isNothing(rest)) this.wake(false);
        else this.command(rest);
      } else if (this.state === 'awake') {
        const m = this.matchWake(text);
        const cmd = (m.hit ? m.rest : text).trim();
        if (isCancel(cmd)) { this.giveUp(); return; } // «отмена», «ничего», «случайно»
        if (isNothing(cmd)) { this.heard = ''; this.emit('partial', ''); return; } // «э», «ну», a cough
        this.command(cmd);
      } else if (this.state === 'busy') {
        if (this.isEcho(text)) return;
        if (this.isStop(text)) { this.emit('interrupt', { stop: true }); return; }
        const m = this.matchWake(text);
        if (m.hit) {
          if (this.isStop(m.rest)) { this.emit('interrupt', { stop: true }); return; }
          this.emit('interrupt', { stop: false });
          if (m.rest.length > 2) this.command(m.rest);
          else this.wake(false);
        }
      }
    }

    // 16 kHz mono PCM16 WAV of the sound since `fromMs` (epoch ms).
    cutWav(fromMs) {
      if (!this.ring) return null;
      const n = Math.min(this.ring.length, this.ringPos, Math.max(0, Math.round((Date.now() - fromMs) * 16)));
      if (n < 16000 * 0.4) return null;
      const buf = new ArrayBuffer(44 + n * 2);
      const v = new DataView(buf);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true);
      v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
      // Gentle normalisation: quiet mics are read much better.
      let peak = 0.0001;
      for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(this.ring[(this.ringPos - n + i) % this.ring.length]));
      const gain = Math.min(8, 0.8 / peak);
      for (let i = 0; i < n; i++) {
        const x = Math.max(-1, Math.min(1, this.ring[(this.ringPos - n + i) % this.ring.length] * gain));
        v.setInt16(44 + i * 2, x * 0x7fff, true);
      }
      return new Uint8Array(buf);
    }

    command(text) {
      clearInterval(this.awakeTimer);
      this.setState('busy');
      if (this.cfg.whisper) { this.whisperCommand(text); return; }
      if (!this.enRec) { this.emit('command', text); return; }
      const ruConf = this.lastRu && Date.now() - this.lastRu.at < 2000 ? this.lastRu.conf : 0.75;
      const decide = () => {
        const en = this.lastEn;
        this.lastEn = null;
        if (en && Date.now() - en.at < 3000 && en.conf >= 0.88 && en.conf > ruConf + 0.06) {
          const t = en.text.replace(/^(hey |ok |okay )?(jarvis|jervis|travis|service)\b[ ,]*/i, '').trim();
          if (t && !/^(the|a|uh|um|huh|yeah|okay)$/i.test(t)) text = t;
        }
        this.emit('command', text);
      };
      // The English recogniser usually ends its phrase a moment after the Russian one.
      if (this.lastEn && Date.now() - this.lastEn.at < 1500) decide();
      else {
        try { this.enRec.retrieveFinalResult(); } catch { /* ignore */ }
        setTimeout(decide, 400);
      }
    }

    // Whisper re-reads the recorded command (mixed Russian/English, names of games and apps).
    // If it is slow, fails or hears nothing, the Vosk text is used.
    async whisperCommand(voskText) {
      const my = (this.cmdSeq = (this.cmdSeq || 0) + 1);
      const t0 = Date.now();
      this.lastInfo = '';
      this.lastAlt = '';
      // «открой магазин стим», «сделай громче»: already clear, so do it now instead of waiting seconds for Whisper.
      if (window.island.quick) {
        const sure = await Promise.race([window.island.quick(stripWake(voskText, this.cfg.wakeWord)).catch(() => false), new Promise((r) => setTimeout(() => r(false), 400))]);
        if (my !== this.cmdSeq) return;
        if (sure) { this.segStart = 0; this.lastInfo = `quick ${Date.now() - t0} ms`; this.emit('command', stripWake(voskText, this.cfg.wakeWord)); return; }
      }
      const from = this.segStart || Math.max(this.speechStart || 0, Date.now() - 10000) - 300;
      this.segStart = 0;
      await new Promise((r) => setTimeout(r, 150)); // the tail of the last word
      if (my !== this.cmdSeq) return; // cancelled meanwhile
      const wav = this.cutWav(from);
      let text = voskText;
      if (wav) {
        this.emit('transcribing');
        try {
          const r = await Promise.race([window.island.transcribe(wav), new Promise((res) => setTimeout(() => res(null), 6500))]);
          const t = stripWake(r && r.text ? r.text : '', this.cfg.wakeWord);
          // Whisper sometimes drops half the phrase or hears junk: then the Vosk text is the safer bet.
          const v = stripWake(voskText, this.cfg.wakeWord);
          if (t && t.length >= 2 && (!v || t.length >= v.length * 0.5)) text = t;
        } catch (e) { console.error('whisper', e); }
      }
      if (my !== this.cmdSeq) return;
      this.lastInfo = `${text === voskText ? 'vosk' : 'whisper'} ${Date.now() - t0} ms`;
      this.lastAlt = stripWake(voskText, this.cfg.wakeWord); // a second opinion if this text makes no command
      if (isCancel(text)) { this.giveUp(); return; } // Whisper heard «отмена» where Vosk heard something else
      this.emit('command', text);
    }

    // Called when Claude finished (and stopped speaking): back to wake-word mode.
    idle() {
      clearInterval(this.awakeTimer);
      this.idleAt = Date.now();
      this.talkPhrase = false;
      this.cmdSeq = (this.cmdSeq || 0) + 1; // a command still being recognised is dropped
      if (this.stream && !this.cfg.wakeEnabled) { this.stop(); return; }
      if (this.stream) this.setState('sleep');
      else this.setState('off');
    }
  }

  // «Джарвис, открой Steam.» -> «открой steam» (the wake word and punctuation are not part of the command).
  function stripWake(text, wakeWord) {
    let t = String(text || '').trim();
    const names = ['джарвис', 'jarvis', 'жарвис', 'джервис', 'jervis', 'дарвис', String(wakeWord || '').toLowerCase()].filter(Boolean);
    const lower = t.toLowerCase();
    let cut = -1;
    for (const n of names) { const i = lower.lastIndexOf(n); if (i >= 0 && i + n.length > cut) cut = i + n.length; }
    if (cut >= 0 && cut < 40 + (names[0].length)) t = t.slice(cut);
    else {
      // Whisper may spell the name its own way: «Джаррис, открой…».
      const m = t.match(/^[\s,.!-]*([а-яёa-z]{5,9})[\s,.!]+(?=\S)/i);
      if (m && lev(norm(m[1]), norm(wakeWord || 'джарвис')) <= 2 && norm(m[1])[0] === norm(wakeWord || 'джарвис')[0]) t = t.slice(m[0].length);
    }
    return t.replace(/^[\s,.:;!?—-]+/, '').replace(/[.!?…]+$/, '').trim();
  }

  function avgConf(words) {
    if (!words || !words.length) return 0;
    return words.reduce((a, w) => a + (w.conf || 0), 0) / words.length;
  }

  // ── Text to speech via Windows voices ──
  // Splits a reply into sentence-sized chunks; the first one is short so speech starts quickly.
  function splitSentences(text, max = 220) {
    const raw = String(text).match(/[^.!?…]+[.!?…]*\s*/g) || [String(text)];
    const out = [];
    let cur = '';
    for (const s of raw) {
      if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ''; }
      cur += s;
      if (cur.length > (out.length ? 40 : 12)) { out.push(cur.trim()); cur = ''; }
    }
    if (cur.trim()) out.push(cur.trim());
    return out.length ? out : [String(text)];
  }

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
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/[*_#`>|~]/g, '')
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
        // Sentence by sentence: the first one plays while the next is being synthesized.
        const parts = splitSentences(clean);
        const synth = (t) => window.island.ttsSynth(t, rate).catch(() => null);
        let next = synth(parts[0]);
        for (let i = 0; i < parts.length; i++) {
          const wav = await next;
          if (token !== this.token) return; // stopped or replaced
          if (!wav) {
            if (i === 0) { this.speaking = false; return this.speakSystem(clean, { voice, lang, rate, pitch }); }
            break;
          }
          next = i + 1 < parts.length ? synth(parts[i + 1]) : null;
          await this.play(wav, token);
          if (token !== this.token) return;
        }
        this.speaking = false;
        return;
      }
      return this.speakSystem(clean, { voice, lang, rate, pitch });
    },
    // Voice chain: clean and close, like a good studio mic. No reverb (it made the voice sound
    // far away, "outdoors"), no pitch change, gentle EQ and a soft limiter so loud parts never clip.
    chain() {
      if (this.fx) return this.fx;
      const ctx = new AudioContext({ latencyHint: 'playback' });
      const hp = Object.assign(ctx.createBiquadFilter(), { type: 'highpass' }); hp.frequency.value = 70; hp.Q.value = 0.7;
      const body = Object.assign(ctx.createBiquadFilter(), { type: 'lowshelf' }); body.frequency.value = 180; body.gain.value = 1.5;
      const box = Object.assign(ctx.createBiquadFilter(), { type: 'peaking' }); box.frequency.value = 500; box.Q.value = 1; box.gain.value = -1;
      const presence = Object.assign(ctx.createBiquadFilter(), { type: 'peaking' }); presence.frequency.value = 2800; presence.Q.value = 0.8; presence.gain.value = 1.5;
      // Piper renders at 22 kHz: everything above ~10 kHz is only resampling hiss.
      const lp = Object.assign(ctx.createBiquadFilter(), { type: 'lowpass' }); lp.frequency.value = 10000; lp.Q.value = 0.5;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18; comp.knee.value = 10; comp.ratio.value = 2.5; comp.attack.value = 0.006; comp.release.value = 0.2;
      const limit = ctx.createDynamicsCompressor();
      limit.threshold.value = -3; limit.knee.value = 0; limit.ratio.value = 20; limit.attack.value = 0.001; limit.release.value = 0.08;
      const out = ctx.createGain(); out.gain.value = 0.95;
      hp.connect(body).connect(box).connect(presence).connect(lp).connect(comp).connect(out).connect(limit).connect(ctx.destination);
      this.fx = { ctx, input: hp };
      return this.fx;
    },
    play(wav, token) {
      return new Promise(async (resolve) => {
        try {
          const { ctx, input } = this.chain();
          if (ctx.state === 'suspended') await ctx.resume();
          const buf = await ctx.decodeAudioData(wav.buffer ? wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) : wav);
          if (token !== this.token) return resolve();
          const src = ctx.createBufferSource();
          src.buffer = buf;
          const g = ctx.createGain();
          g.gain.setValueAtTime(0, ctx.currentTime);
          g.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.012); // no click at the start
          src.connect(g).connect(input);
          this.audio = { pause: () => { try { g.gain.setTargetAtTime(0, ctx.currentTime, 0.015); src.stop(ctx.currentTime + 0.06); } catch { /* done */ } } };
          this.speaking = true;
          src.onended = () => { if (this.audio && this.audio.src === src) this.audio = null; resolve(); };
          this.audio.src = src;
          src.start();
        } catch (e) {
          console.error('tts play', e);
          resolve();
        }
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
