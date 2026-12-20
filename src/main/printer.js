// 3D printer status for the island's live activity.
// Bambu Lab (local MQTT over TLS), Klipper (Moonraker), OctoPrint and PrusaLink, all on the local network.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const tls = require('tls');

// Normalised status every driver returns.
// state: offline | idle | preparing | printing | paused | finished | cancelled | error
const blank = () => ({ state: 'offline', percent: 0, remainingMin: null, file: '', layer: null, totalLayers: null, nozzle: null, nozzleTarget: null, bed: null, bedTarget: null, error: '' });

// ── HTTP with optional API key or digest auth ─────────────────────────────
function request(url, { method = 'GET', headers = {}, body = null, timeout = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = lib.request(u, {
      method,
      headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers },
      timeout,
      rejectUnauthorized: false, // printers on the LAN use self-signed certificates
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

// Answers an HTTP Digest challenge (PrusaLink uses MD5 digest with the "maker" user).
function digestHeader(challenge, method, uri, user, pass) {
  const p = {};
  challenge.replace(/(\w+)="?([^",]+)"?/g, (_m, k, v) => { p[k] = v; });
  const ha1 = md5(`${user}:${p.realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const qop = p.qop ? p.qop.split(',')[0].trim() : '';
  const response = qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  return `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"` +
    (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '') + (p.opaque ? `, opaque="${p.opaque}"` : '');
}

function baseUrl(host, defPort) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('Не указан адрес принтера');
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  const u = new URL(h);
  if (!u.port && defPort) u.port = String(defPort);
  return u.toString().replace(/\/+$/, '');
}

// ── Klipper / Moonraker ───────────────────────────────────────────────────
class Moonraker {
  constructor(cfg) { this.base = baseUrl(cfg.host, 7125); this.key = cfg.key; }
  headers() { return this.key ? { 'X-Api-Key': this.key } : {}; }
  async status() {
    const r = await request(`${this.base}/printer/objects/query?print_stats&display_status&virtual_sdcard&extruder&heater_bed`, { headers: this.headers() });
    if (r.status === 401 || r.status === 403) throw new Error('Moonraker не пустил: проверь API-ключ');
    if (!r.json || !r.json.result) throw new Error(`Moonraker ответил ${r.status}`);
    const st = r.json.result.status;
    const ps = st.print_stats || {};
    const s = blank();
    s.state = { printing: 'printing', paused: 'paused', complete: 'finished', cancelled: 'cancelled', error: 'error', standby: 'idle' }[ps.state] || 'idle';
    const prog = (st.display_status && st.display_status.progress) || (st.virtual_sdcard && st.virtual_sdcard.progress) || 0;
    s.percent = Math.round(prog * 100);
    if (prog > 0.01 && ps.print_duration) s.remainingMin = Math.max(0, Math.round((ps.print_duration / prog - ps.print_duration) / 60));
    s.file = ps.filename || '';
    if (ps.info) { s.layer = ps.info.current_layer ?? null; s.totalLayers = ps.info.total_layer ?? null; }
    if (st.extruder) { s.nozzle = st.extruder.temperature; s.nozzleTarget = st.extruder.target; }
    if (st.heater_bed) { s.bed = st.heater_bed.temperature; s.bedTarget = st.heater_bed.target; }
    s.error = ps.state === 'error' ? ps.message || '' : '';
    return s;
  }
  async control(cmd) {
    const path = { pause: 'pause', resume: 'resume', stop: 'cancel' }[cmd];
    const r = await request(`${this.base}/printer/print/${path}`, { method: 'POST', headers: this.headers() });
    if (r.status >= 300) throw new Error(`Moonraker ответил ${r.status}`);
  }
}

// ── OctoPrint ─────────────────────────────────────────────────────────────
class OctoPrint {
  constructor(cfg) { this.base = baseUrl(cfg.host); this.key = cfg.key; }
  headers() { return { 'X-Api-Key': this.key || '' }; }
  async status() {
    const job = await request(`${this.base}/api/job`, { headers: this.headers() });
    if (job.status === 401 || job.status === 403) throw new Error('OctoPrint не пустил: проверь API-ключ');
    if (!job.json) throw new Error(`OctoPrint ответил ${job.status}`);
    const s = blank();
    const st = String(job.json.state || '');
    s.state = /printing|finishing/i.test(st) ? 'printing' : /paus/i.test(st) ? 'paused' : /error/i.test(st) ? 'error'
      : /offline|closed/i.test(st) ? 'offline' : /cancel/i.test(st) ? 'cancelled' : 'idle';
    const p = job.json.progress || {};
    s.percent = Math.round(p.completion || 0);
    if (p.printTimeLeft != null) s.remainingMin = Math.round(p.printTimeLeft / 60);
    s.file = (job.json.job && job.json.job.file && (job.json.job.file.display || job.json.job.file.name)) || '';
    if (s.state === 'error') s.error = job.json.error || st;
    const pr = await request(`${this.base}/api/printer?exclude=sd,state`, { headers: this.headers() }).catch(() => null);
    const t = pr && pr.json && pr.json.temperature;
    if (t) {
      if (t.tool0) { s.nozzle = t.tool0.actual; s.nozzleTarget = t.tool0.target; }
      if (t.bed) { s.bed = t.bed.actual; s.bedTarget = t.bed.target; }
    }
    return s;
  }
  async control(cmd) {
    const body = cmd === 'stop' ? { command: 'cancel' } : { command: 'pause', action: cmd };
    const r = await request(`${this.base}/api/job`, { method: 'POST', headers: this.headers(), body });
    if (r.status >= 300) throw new Error(`OctoPrint ответил ${r.status}`);
  }
}

// ── PrusaLink (MK4, MINI, XL, Core One) ───────────────────────────────────
class PrusaLink {
  constructor(cfg) { this.base = baseUrl(cfg.host); this.user = cfg.user || 'maker'; this.key = cfg.key; this.auth = null; }
  async call(path, method = 'GET') {
    const url = `${this.base}${path}`;
    let r = await request(url, { method, headers: this.auth ? { Authorization: this.auth(method, path) } : { 'X-Api-Key': this.key || '' } });
    const challenge = r.headers['www-authenticate'];
    if (r.status === 401 && challenge && /digest/i.test(challenge)) {
      const ch = challenge;
      this.auth = (m, p) => digestHeader(ch, m, p, this.user, this.key || '');
      r = await request(url, { method, headers: { Authorization: this.auth(method, path) } });
      if (r.status === 401 && r.headers['www-authenticate']) { // stale nonce: take the fresh one
        const fresh = r.headers['www-authenticate'];
        this.auth = (m, p) => digestHeader(fresh, m, p, this.user, this.key || '');
        r = await request(url, { method, headers: { Authorization: this.auth(method, path) } });
      }
    }
    if (r.status === 401) { this.auth = null; throw new Error('PrusaLink не пустил: проверь логин и пароль (на экране принтера: Настройки → Сеть → PrusaLink)'); }
    return r;
  }
  async status() {
    const r = await this.call('/api/v1/status');
    if (!r.json) throw new Error(`PrusaLink ответил ${r.status}`);
    const pr = r.json.printer || {};
    const job = r.json.job || {};
    const s = blank();
    const st = String(pr.state || '').toUpperCase();
    s.state = { PRINTING: 'printing', PAUSED: 'paused', FINISHED: 'finished', STOPPED: 'cancelled', ERROR: 'error', ATTENTION: 'error', BUSY: 'preparing' }[st] || 'idle';
    s.percent = Math.round(job.progress || 0);
    if (job.time_remaining != null) s.remainingMin = Math.round(job.time_remaining / 60);
    s.nozzle = pr.temp_nozzle ?? null; s.nozzleTarget = pr.target_nozzle ?? null;
    s.bed = pr.temp_bed ?? null; s.bedTarget = pr.target_bed ?? null;
    this.jobId = job.id || null;
    if (this.jobId && this.lastJob !== this.jobId) {
      const j = await this.call('/api/v1/job').catch(() => null);
      this.fileName = (j && j.json && j.json.file && (j.json.file.display_name || j.json.file.name)) || '';
      this.lastJob = this.jobId;
    }
    s.file = this.jobId ? this.fileName || '' : '';
    if (s.state === 'error') s.error = st === 'ATTENTION' ? 'принтер ждёт тебя' : 'ошибка';
    return s;
  }
  async control(cmd) {
    if (!this.jobId) await this.status();
    if (!this.jobId) throw new Error('Сейчас нет печати');
    const r = cmd === 'stop' ? await this.call(`/api/v1/job/${this.jobId}`, 'DELETE') : await this.call(`/api/v1/job/${this.jobId}/${cmd}`, 'PUT');
    if (r.status >= 300) throw new Error(`PrusaLink ответил ${r.status}`);
  }
}

// ── Bambu Lab: tiny MQTT 3.1.1 client over TLS ────────────────────────────
function mqttString(s) {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}
function mqttPacket(type, flags, body) {
  const len = [];
  let n = body.length;
  do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; len.push(b); } while (n);
  return Buffer.concat([Buffer.from([(type << 4) | flags, ...len]), body]);
}

class Bambu extends EventEmitter {
  constructor(cfg) {
    super();
    this.host = String(cfg.host || '').replace(/^https?:\/\//, '').replace(/[:/].*$/, '');
    this.serial = String(cfg.serial || '').trim().toUpperCase();
    this.code = String(cfg.key || '').trim();
    this.data = {};
    this.lastMsg = 0;
    this.sock = null;
  }
  connect() {
    if (this.sock) return;
    if (!this.host || !this.serial || !this.code) { this.lastError = 'Для Bambu Lab нужны IP, серийный номер и код доступа'; return; }
    const sock = tls.connect({ host: this.host, port: 8883, rejectUnauthorized: false, servername: this.serial, timeout: 10000 });
    this.sock = sock;
    let buf = Buffer.alloc(0);
    sock.on('secureConnect', () => {
      const flags = 0xC2; // user name, password, clean session
      const body = Buffer.concat([mqttString('MQTT'), Buffer.from([4, flags, 0, 60]), mqttString(`jarvis-${process.pid}`), mqttString('bblp'), mqttString(this.code)]);
      sock.write(mqttPacket(1, 0, body));
    });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) break;
        let len = 0; let mul = 1; let i = 1; let b;
        do { if (i >= buf.length) return; b = buf[i++]; len += (b & 127) * mul; mul *= 128; } while (b & 128);
        if (buf.length < i + len) break;
        const type = buf[0] >> 4;
        const body = buf.subarray(i, i + len);
        buf = buf.subarray(i + len);
        this.packet(type, body);
      }
    });
    sock.setTimeout(0);
    const drop = (why) => {
      if (this.sock !== sock) return;
      this.sock = null;
      clearInterval(this.ping);
      if (why) this.lastError = why;
      try { sock.destroy(); } catch { /* gone */ }
    };
    sock.on('error', (e) => drop(/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH/.test(e.code || '') ? 'Принтер Bambu Lab не отвечает по сети' : e.message));
    sock.on('close', () => drop());
  }
  packet(type, body) {
    if (type === 2) { // CONNACK
      if (body[1] !== 0) { this.lastError = body[1] === 5 || body[1] === 4 ? 'Bambu Lab: неверный код доступа' : `Bambu Lab отказал (${body[1]})`; this.close(); return; }
      this.lastError = '';
      const topic = `device/${this.serial}/report`;
      this.sock.write(mqttPacket(8, 2, Buffer.concat([Buffer.from([0, 1]), mqttString(topic), Buffer.from([0])])));
      this.publish({ pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } });
      this.ping = setInterval(() => { if (this.sock) this.sock.write(Buffer.from([0xC0, 0])); }, 30000);
    } else if (type === 3) { // PUBLISH (QoS 0)
      const tl = body.readUInt16BE(0);
      const payload = body.subarray(2 + tl).toString('utf8');
      try {
        const msg = JSON.parse(payload);
        if (msg.print) { Object.assign(this.data, msg.print); this.lastMsg = Date.now(); this.emit('update'); }
      } catch { /* not JSON */ }
    }
  }
  publish(obj) {
    if (!this.sock) throw new Error('Принтер не подключён');
    this.sock.write(mqttPacket(3, 0, Buffer.concat([mqttString(`device/${this.serial}/request`), Buffer.from(JSON.stringify(obj))])));
  }
  close() { const s = this.sock; this.sock = null; clearInterval(this.ping); if (s) try { s.destroy(); } catch { /* gone */ } }
  async status() {
    this.connect();
    if (!this.lastMsg) {
      await new Promise((r) => {
        const done = () => { clearTimeout(t); this.off('update', done); r(); };
        const t = setTimeout(done, 6000);
        this.on('update', done);
      });
    }
    if (!this.lastMsg || Date.now() - this.lastMsg > 5 * 60000) {
      if (this.lastMsg) this.close(); // stale connection: reconnect next time
      throw new Error(this.lastError || 'Принтер Bambu Lab не отвечает');
    }
    // P1/A1 only send what changed every few seconds; ask for a full report now and then.
    if (Date.now() - (this.lastPushall || 0) > 5 * 60000) { this.lastPushall = Date.now(); try { this.publish({ pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } }); } catch { /* reconnects */ } }
    const d = this.data;
    const s = blank();
    s.state = { RUNNING: 'printing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'error', PREPARE: 'preparing', SLICING: 'preparing', IDLE: 'idle' }[d.gcode_state] || 'idle';
    s.percent = Math.round(d.mc_percent || 0);
    if (d.mc_remaining_time != null) s.remainingMin = Number(d.mc_remaining_time);
    s.file = String(d.subtask_name || d.gcode_file || '').replace(/\.(gcode|3mf)$/i, '');
    s.layer = d.layer_num ?? null; s.totalLayers = d.total_layer_num ?? null;
    s.nozzle = d.nozzle_temper ?? null; s.nozzleTarget = d.nozzle_target_temper ?? null;
    s.bed = d.bed_temper ?? null; s.bedTarget = d.bed_target_temper ?? null;
    if (s.state === 'error') s.error = d.print_error ? `код ${Number(d.print_error).toString(16).toUpperCase()}` : 'печать прервалась';
    return s;
  }
  async control(cmd) {
    this.publish({ print: { sequence_id: '0', command: cmd } }); // pause | resume | stop
  }
}

const DRIVERS = { moonraker: Moonraker, octoprint: OctoPrint, prusalink: PrusaLink, bambu: Bambu };
const NAMES = { moonraker: 'Klipper', octoprint: 'OctoPrint', prusalink: 'Prusa', bambu: 'Bambu Lab' };

// ── the monitor: polls, emits status and events (finished, paused, error) ──
class PrinterMonitor extends EventEmitter {
  constructor(settings) {
    super();
    this.settings = settings;
    this.status = blank();
    this.driver = null;
    this.timer = null;
    this.configKey = '';
    settings.on('changed', () => this.reconfigure());
  }
  config() {
    const s = this.settings;
    return { type: s.get('printerType'), host: s.get('printerHost'), serial: s.get('printerSerial'), user: s.get('printerUser'), key: s.getPrinterKey(), name: s.get('printerName') };
  }
  enabled() { return !!DRIVERS[this.settings.get('printerType')]; }
  name() { return this.settings.get('printerName') || NAMES[this.settings.get('printerType')] || 'принтер'; }
  reconfigure() {
    const cfg = this.config();
    const key = JSON.stringify(cfg);
    if (key === this.configKey) return;
    this.configKey = key;
    if (this.driver && this.driver.close) this.driver.close();
    this.driver = DRIVERS[cfg.type] ? new DRIVERS[cfg.type](cfg) : null;
    this.status = blank();
    clearTimeout(this.timer);
    this.emit('status', this.status);
    if (this.driver) this.tick();
  }
  start() { this.reconfigure(); }
  async poll() {
    if (!this.driver) throw new Error('3D-принтер не настроен');
    return this.driver.status();
  }
  async tick() {
    clearTimeout(this.timer);
    const prev = this.status;
    let next;
    try { next = await this.poll(); this.lastError = ''; } catch (e) { next = { ...blank(), error: e.message }; this.lastError = e.message; }
    if (!this.driver) return;
    this.status = next;
    this.emit('status', next);
    if (prev.state !== next.state) {
      if (next.state === 'finished' && (prev.state === 'printing' || prev.state === 'paused')) this.emit('event', { kind: 'finished', status: next });
      if (next.state === 'paused' && prev.state === 'printing') this.emit('event', { kind: 'paused', status: next });
      if (next.state === 'error' && prev.state !== 'offline') this.emit('event', { kind: 'error', status: next });
      if (next.state === 'printing' && (prev.state === 'idle' || prev.state === 'preparing' || prev.state === 'finished')) this.emit('event', { kind: 'started', status: next });
    }
    const active = ['printing', 'paused', 'preparing'].includes(next.state);
    this.timer = setTimeout(() => this.tick(), active ? 5000 : next.state === 'offline' ? 60000 : 20000);
  }
  async control(cmd) {
    if (!this.driver) throw new Error('3D-принтер не настроен');
    await this.driver.control(cmd);
    setTimeout(() => this.tick(), 1500);
  }
  async test() {
    const cfg = this.config();
    if (!DRIVERS[cfg.type]) throw new Error('Выбери тип принтера');
    const d = new DRIVERS[cfg.type](cfg);
    try { return await d.status(); } finally { if (d.close) d.close(); }
  }

  // Spoken answers for "как там печать", "сколько осталось", "поставь на паузу".
  async answer(text) {
    const t = String(text);
    // General questions about 3D printing go to the neural network; only status and control are local.
    if (GENERAL_RE.test(t) && !/как там/.test(t)) return null;
    if (!STATUS_RE.test(t) && t.split(' ').length > 3) return null;
    if (!this.enabled()) return { say: 'Принтер ещё не подключён, сэр. Открываю настройки: укажи там его модель и адрес.', openSettings: 'printer' };
    try {
      if (/точно (останови|отмени|прерви)/.test(t)) { await this.control('stop'); return { say: 'Печать остановлена.' }; }
      if (/(останови|отмени|прерви|стоп) (печать|принтер)/.test(t)) {
        return { say: 'Остановить печать совсем? Это нельзя отменить, поэтому скажи: «Джарвис, точно останови печать».' };
      }
      if (/(продолж|сними с паузы|возобнов)/.test(t)) { await this.control('resume'); return { say: 'Продолжаю печать.' }; }
      if (/(пауз|приостанов)/.test(t)) { await this.control('pause'); return { say: 'Ставлю печать на паузу, сэр.' }; }
      const s = await this.poll();
      this.status = s;
      this.emit('status', s);
      return { say: phrase(s, this.name()) };
    } catch (e) {
      return { say: `Не могу связаться с принтером: ${e.message}.` };
    }
  }
}

const STATUS_RE = /(как там|как ид[её]т|сколько (осталось|ещ[её]|процент)|статус|состояни|процент|готов|печатает|допечат|напечатал|пауз|приостанов|продолж|возобнов|останови|отмени|прерви|температур|сопл|стол)/;
const GENERAL_RE = /(расскажи|что такое|посоветуй|какой (лучше|купить|выбрать)|как (настроить|откалибровать|починить|выбрать)|почему|сравни)/;

function minutesPhrase(m) {
  if (m == null) return '';
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h && mm) return `${h} ч ${mm} мин`;
  if (h) return `${h} ч`;
  return `${mm} мин`;
}

function phrase(s, name) {
  switch (s.state) {
    case 'printing': {
      let r = `Печать идёт, ${s.percent} %`;
      if (s.remainingMin != null) r += s.remainingMin < 1 ? ', почти готово' : `, осталось ${minutesPhrase(s.remainingMin)}`;
      if (s.layer && s.totalLayers) r += `, слой ${s.layer} из ${s.totalLayers}`;
      return `${r}, сэр.`;
    }
    case 'paused': return `Печать на паузе на ${s.percent} %. Сказать «продолжи печать»?`;
    case 'preparing': return `${name} готовится к печати: греет стол и сопло.`;
    case 'finished': return `Печать завершена${s.file ? `: ${s.file}` : ''}. Можно снимать модель, сэр.`;
    case 'cancelled': return 'Последняя печать была отменена. Сейчас принтер свободен.';
    case 'error': return `На принтере проблема${s.error ? `: ${s.error}` : ''}. Стоит проверить, сэр.`;
    case 'idle': return `${name} свободен и ничего не печатает${s.nozzle != null ? `, сопло ${Math.round(s.nozzle)} °` : ''}.`;
    default: return `${name} сейчас не на связи${s.error ? `: ${s.error}` : ''}.`;
  }
}

module.exports = { PrinterMonitor, phrase, minutesPhrase, digestHeader, mqttPacket, NAMES };
