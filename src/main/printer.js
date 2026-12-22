// 3D printer status for the island's live activity.
// Bambu Lab (through the Bambu cloud with the user's account, or local MQTT in LAN mode),
// Klipper (Moonraker), OctoPrint and PrusaLink on the local network.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const tls = require('tls');

// Normalised status every driver returns.
// state: offline | idle | preparing | printing | paused | finished | cancelled | error
// Bambu also fills: chamber, light ('on'|'off'), speed (1..4), ams [{unit, slot, type, color, remain, active}], hms [codes], wifi.
const blank = () => ({ state: 'offline', percent: 0, remainingMin: null, file: '', layer: null, totalLayers: null, nozzle: null, nozzleTarget: null, bed: null, bedTarget: null, error: '' });
const SPEEDS = { 1: 'тихий', 2: 'стандартный', 3: 'спортивный', 4: 'безумный' };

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
    // OctoPrint has no "finished" state: the job just goes back to Operational at 100 %.
    if (s.state === 'idle' && s.file && s.percent >= 100) s.state = 'finished';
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
    this.cloud = !!cfg.cloud;
    this.host = this.cloud
      ? require('./bambuCloud').hosts(cfg.host).mqtt
      : String(cfg.host || '').replace(/^https?:\/\//, '').replace(/[:/].*$/, '');
    this.serial = String(cfg.serial || '').trim().toUpperCase();
    this.code = String(cfg.key || '').trim();
    this.user = this.cloud ? String(cfg.user || '') : 'bblp';
    this.seq = 1;
    this.waiters = new Map();
    this.data = {};
    this.lastMsg = 0;
    this.sock = null;
    this.online = false; // signed in to the broker: only then may anything be published
    this.setMaxListeners(50);
  }
  // Connects if needed and waits until the broker has let us in.
  ready() {
    if (this.sock && this.online) return Promise.resolve();
    // A rejected password or token won't get better by itself: don't knock every minute.
    if (this.authFailed && Date.now() - this.authFailed < 30 * 60000) return Promise.reject(new Error(this.lastError));
    this.connect();
    if (!this.sock) return Promise.reject(new Error(this.lastError || 'Принтер не подключён'));
    return new Promise((resolve, reject) => {
      const end = (fn, v) => { clearTimeout(t); this.off('online', ok); this.off('down', no); fn(v); };
      const ok = () => end(resolve);
      const no = () => end(reject, new Error(this.lastError || 'Принтер Bambu Lab не отвечает'));
      const t = setTimeout(() => { this.lastError = this.lastError || 'Принтер Bambu Lab не отвечает'; this.close(); }, 12000);
      this.on('online', ok);
      this.on('down', no);
    });
  }
  connect() {
    if (this.sock) return;
    if (this.cloud && (!this.user || !this.code || !this.serial)) { this.lastError = 'Войди в аккаунт Bambu Lab в настройках и выбери принтер'; return; }
    if (!this.cloud && (!this.host || !this.serial || !this.code)) { this.lastError = 'Для Bambu Lab нужны IP, серийный номер и код доступа'; return; }
    // The cloud broker has a real certificate; a printer on the LAN signs its own.
    const sock = this.cloud
      ? tls.connect({ host: this.host, port: 8883, servername: this.host, timeout: 15000 })
      : tls.connect({ host: this.host, port: 8883, rejectUnauthorized: false, servername: this.serial, timeout: 10000 });
    this.sock = sock;
    let buf = Buffer.alloc(0);
    sock.on('secureConnect', () => {
      const flags = 0xC2; // user name, password, clean session
      const body = Buffer.concat([mqttString('MQTT'), Buffer.from([4, flags, 0, 60]), mqttString(`jarvis-${process.pid}-${crypto.randomBytes(3).toString('hex')}`), mqttString(this.user), mqttString(this.code)]);
      sock.write(mqttPacket(1, 0, body));
    });
    sock.on('data', (d) => {
      this.lastIn = Date.now();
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
    const drop = (why) => {
      if (this.sock !== sock) return;
      if (why) this.lastError = why;
      this.close();
    };
    sock.on('timeout', () => { if (!this.online) drop(this.cloud ? 'нет связи с облаком Bambu Lab' : 'Принтер Bambu Lab не отвечает по сети'); });
    sock.on('error', (e) => drop(/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH|ENOTFOUND|EAI_AGAIN/.test(e.code || '')
      ? (this.cloud ? 'нет связи с облаком Bambu Lab' : 'Принтер Bambu Lab не отвечает по сети') : e.message));
    sock.on('close', () => drop());
  }
  packet(type, body) {
    if (type === 2) { // CONNACK
      if (body[1] !== 0) {
        this.lastError = body[1] === 5 || body[1] === 4
          ? (this.cloud ? 'вход в Bambu Lab устарел: войди заново в настройках принтера' : 'Bambu Lab: неверный код доступа')
          : `Bambu Lab отказал (${body[1]})`;
        if (body[1] === 5 || body[1] === 4) this.authFailed = Date.now();
        this.close();
        return;
      }
      this.lastError = '';
      this.authFailed = 0;
      this.online = true;
      this.sock.setTimeout(0);
      const topic = `device/${this.serial}/report`;
      this.sock.write(mqttPacket(8, 2, Buffer.concat([Buffer.from([0, 1]), mqttString(topic), Buffer.from([0])])));
      this.publish({ pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } });
      this.lastPushall = Date.now();
      clearInterval(this.ping);
      this.ping = setInterval(() => {
        if (!this.sock) return;
        if (Date.now() - this.lastIn > 95000) { this.close(); return; } // no answers to pings: the connection is dead
        this.sock.write(Buffer.from([0xC0, 0]));
      }, 30000);
      this.emit('online');
    } else if (type === 3) { // PUBLISH (QoS 0)
      const tl = body.readUInt16BE(0);
      const payload = body.subarray(2 + tl).toString('utf8');
      try {
        const msg = JSON.parse(payload);
        for (const part of [msg.print, msg.system]) {
          if (!part || !part.command || part.command === 'push_status') continue;
          const w = this.waiters.get(String(part.sequence_id));
          if (w) { this.waiters.delete(String(part.sequence_id)); w(part); }
        }
        if (msg.print && (!msg.print.command || msg.print.command === 'push_status')) {
          const { ams, ...rest } = msg.print;
          Object.assign(this.data, rest);
          if (ams) this.data.ams = { ...(this.data.ams || {}), ...ams }; // P1/P2 send only what changed
          this.lastMsg = Date.now();
          this.emit('update');
        }
      } catch { /* not JSON */ }
    }
  }
  // Sends a command and waits for the printer's answer (a few seconds at most).
  async command(obj, what) {
    await this.ready();
    const seq = String(++this.seq);
    const key = Object.keys(obj)[0];
    obj[key].sequence_id = seq;
    const reply = new Promise((resolve) => {
      const t = setTimeout(() => { this.waiters.delete(seq); resolve(null); }, 6000);
      this.waiters.set(seq, (r) => { clearTimeout(t); resolve(r); });
    });
    this.publish(obj);
    const r = await reply;
    if (r && r.result && !/success/i.test(r.result)) {
      const why = String(r.reason || r.result);
      throw new Error(/auth|permission|verify|sign/i.test(why)
        ? `${what}: Bambu не разрешает это сторонним программам через облако (${why})` : `${what}: принтер ответил «${why}»`);
    }
  }
  publish(obj) {
    if (!this.sock || !this.online) throw new Error(this.lastError || 'Принтер не подключён');
    this.sock.write(mqttPacket(3, 0, Buffer.concat([mqttString(`device/${this.serial}/request`), Buffer.from(JSON.stringify(obj))])));
  }
  close() {
    const s = this.sock;
    this.sock = null;
    this.online = false;
    clearInterval(this.ping);
    if (s) try { s.destroy(); } catch { /* gone */ }
    this.emit('down');
  }
  async status() {
    try { await this.ready(); } catch (e) {
      if (!this.lastMsg || Date.now() - this.lastMsg > 60000) throw e; // a short network blip: keep the last known state
    }
    if (!this.lastMsg) {
      await new Promise((r) => {
        const done = () => { clearTimeout(t); this.off('update', done); r(); };
        const t = setTimeout(done, 6000);
        this.on('update', done);
      });
    }
    // An idle printer may stay quiet between full reports (every 5 minutes), so allow two of them.
    if (!this.lastMsg || Date.now() - this.lastMsg > 11 * 60000) {
      if (this.lastMsg) { this.lastMsg = 0; this.close(); } // stale connection: reconnect next time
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
    // Bambu reports a print stopped by the user as FAILED with one of these codes.
    if (s.state === 'error' && ([0x0300400C, 0x0500400E].includes(Number(d.print_error)) || Date.now() - (this.stoppedAt || 0) < 5 * 60000)) s.state = 'cancelled';
    if (s.state === 'error') s.error = d.print_error ? `код ${Number(d.print_error).toString(16).toUpperCase()}` : 'печать прервалась';
    s.chamber = d.chamber_temper ?? null;
    s.speed = d.spd_lvl ?? null;
    s.wifi = d.wifi_signal || null;
    const light = (d.lights_report || []).find((l) => l.node === 'chamber_light');
    s.light = light ? light.mode : null;
    s.hms = (d.hms || []).map(hmsCode);
    s.ams = amsTrays(d);
    s.model = this.model || '';
    return s;
  }
  async control(cmd, arg) {
    if (cmd === 'pause' || cmd === 'resume' || cmd === 'stop') {
      await this.command({ print: { command: cmd, param: '' } }, 'Команда печати');
      if (cmd === 'stop') this.stoppedAt = Date.now();
      return undefined;
    }
    if (cmd === 'light') {
      return this.command({ system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: arg ? 'on' : 'off', led_on_time: 500, led_off_time: 500, loop_times: 1, interval_time: 1000 } }, 'Свет');
    }
    if (cmd === 'speed') return this.command({ print: { command: 'print_speed', param: String(arg) } }, 'Скорость');
    throw new Error('Эту команду принтер не понимает');
  }
}

// HMS codes as Bambu shows them: 0300_0100_0001_0007 (search it in the Bambu wiki).
function hmsCode(h) {
  const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(4, '0');
  const a = Number(h.attr) >>> 0; const c = Number(h.code) >>> 0;
  return `${hex(a >>> 16)}_${hex(a & 0xffff)}_${hex(c >>> 16)}_${hex(c & 0xffff)}`;
}

// AMS slots and the external spool.
function amsTrays(d) {
  const out = [];
  const a = d.ams || {};
  const now = a.tray_now != null ? String(a.tray_now) : null;
  for (const unit of a.ams || []) {
    for (const t of unit.tray || []) {
      if (!t.tray_type) continue;
      // AMS HT units (one spool each) are numbered from 128 and are addressed by that number.
      const ht = Number(unit.id) >= 128;
      const global = String(ht ? Number(unit.id) : Number(unit.id) * 4 + Number(t.id));
      out.push({ unit: ht ? `HT ${Number(unit.id) - 127}` : Number(unit.id) + 1, slot: Number(t.id) + 1, type: t.tray_type, color: colorName(t.tray_color), hex: String(t.tray_color || '').slice(0, 6), remain: t.remain != null && t.remain >= 0 ? Number(t.remain) : null, active: now === global, humidity: unit.humidity ?? null });
    }
  }
  const v = d.vt_tray || (Array.isArray(d.vir_slot) ? d.vir_slot[0] : null);
  if (v && v.tray_type) out.push({ unit: 0, slot: 0, type: v.tray_type, color: colorName(v.tray_color), hex: String(v.tray_color || '').slice(0, 6), remain: null, active: now === '254', external: true });
  return out;
}

// "FF6A13FF" -> "оранжевый" (nearest of a few names a person would say).
const COLORS = [['чёрный', 0, 0, 0], ['белый', 255, 255, 255], ['серый', 128, 128, 128], ['красный', 220, 30, 40], ['оранжевый', 255, 120, 20], ['жёлтый', 245, 215, 30], ['зелёный', 40, 170, 60], ['голубой', 80, 180, 240], ['синий', 30, 60, 200], ['фиолетовый', 130, 60, 180], ['розовый', 245, 130, 180], ['коричневый', 120, 75, 40], ['бежевый', 225, 205, 165], ['серебристый', 190, 195, 200]];
function colorName(hex) {
  const m = /^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(String(hex || ''));
  if (!m) return '';
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16));
  let best = ''; let dist = Infinity;
  for (const [n, R, G, B] of COLORS) { const dd = (r - R) ** 2 + (g - G) ** 2 + (b - B) ** 2; if (dd < dist) { dist = dd; best = n; } }
  return best;
}

// Same driver, but through the account and the Bambu cloud.
class BambuCloud extends Bambu { constructor(cfg) { super({ ...cfg, cloud: true }); } }

const DRIVERS = { moonraker: Moonraker, octoprint: OctoPrint, prusalink: PrusaLink, bambu: Bambu, bambucloud: BambuCloud };
const NAMES = { moonraker: 'Klipper', octoprint: 'OctoPrint', prusalink: 'Prusa', bambu: 'Bambu Lab', bambucloud: 'Bambu Lab' };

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
    if (s.get('printerType') === 'bambucloud') {
      return { type: 'bambucloud', host: s.get('bambuRegion'), serial: s.get('printerSerial'), user: s.get('bambuUser'), key: s.getBambuToken(), name: s.get('printerName') };
    }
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
    this.driver = null;
    this.status = blank();
    this.known = null;
    // A half-filled form (type chosen, no address yet) must not break saving the settings.
    try { if (DRIVERS[cfg.type]) this.driver = new DRIVERS[cfg.type](cfg); } catch (e) { this.lastError = e.message; this.status.error = e.message; }
    clearTimeout(this.timer);
    this.emit('status', this.status);
    if (this.driver) this.tick();
  }
  start() { this.reconfigure(); }
  async poll() {
    if (!this.driver) throw new Error(this.enabled() && this.lastError ? this.lastError : '3D-принтер не настроен');
    return this.driver.status();
  }
  async tick() {
    clearTimeout(this.timer);
    const driver = this.driver;
    const run = (this.run = (this.run || 0) + 1);
    let next;
    try { next = await this.poll(); this.lastError = ''; } catch (e) { next = { ...blank(), error: e.message }; this.lastError = e.message; }
    // Another printer was chosen, or a newer poll started meanwhile: this result is stale.
    if (!this.driver || driver !== this.driver || run !== this.run) return;
    this.setStatus(next);
    const active = ['printing', 'paused', 'preparing'].includes(next.state);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), active ? 5000 : next.state === 'offline' ? 60000 : 20000);
  }
  // Publishes a new status and its events. Compares with the last state seen while online, so a print
  // that ends during a short connection loss is still announced.
  setStatus(next) {
    const prev = this.known;
    this.status = next;
    this.emit('status', next);
    if (next.state === 'offline') return;
    this.known = next.state;
    if (!prev || prev === next.state) return;
    if (next.state === 'finished' && ['printing', 'paused', 'preparing'].includes(prev)) this.emit('event', { kind: 'finished', status: next });
    if (next.state === 'paused' && prev === 'printing') this.emit('event', { kind: 'paused', status: next });
    if (next.state === 'error') this.emit('event', { kind: 'error', status: next });
    if (next.state === 'printing' && prev !== 'paused') this.emit('event', { kind: 'started', status: next });
  }
  async control(cmd, arg) {
    if (!this.driver) throw new Error(this.enabled() && this.lastError ? this.lastError : '3D-принтер не настроен');
    if ((cmd === 'light' || cmd === 'speed') && !(this.driver instanceof Bambu)) throw new Error('Свет и скорость я умею менять только у Bambu Lab');
    await this.driver.control(cmd, arg);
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
      if (/(продолжи(ть|те)?(\s|$)|сними с паузы|возобнови)/.test(t)) { await this.control('resume'); return { say: 'Продолжаю печать.' }; }
      if (/(на паузу|приостанови|сделай паузу|^пауза)/.test(t)) { await this.control('pause'); return { say: 'Ставлю печать на паузу, сэр.' }; }
      const asksLight = /(свет|подсветк|ламп)/.test(t) && /(горит|включен ли|включена ли|светится)/.test(t);
      if (/(свет|подсветк|ламп)/.test(t) && !asksLight) {
        const on = !/(выключ|погаси|убери|отключ)/.test(t);
        await this.control('light', on);
        return { say: on ? 'Включил свет в принтере.' : 'Выключил свет в принтере.' };
      }
      const sp = /(тих|бесшум)/.test(t) ? 1 : /(стандарт|обычн|нормальн)/.test(t) ? 2 : /(спорт|быстр)/.test(t) ? 3 : /(безум|максимал|турбо|ludicrous)/.test(t) ? 4 : 0;
      if (sp && /(скорост|режим|печатай|ускор|замедл)/.test(t)) {
        await this.control('speed', sp);
        return { say: `Скорость печати: ${SPEEDS[sp]} режим.` };
      }
      const s = await this.poll();
      this.setStatus(s);
      if (asksLight) return { say: s.light ? `Свет в принтере ${s.light === 'off' ? 'выключен' : 'включён'}, сэр.` : 'Принтер не сообщил про свет.' };
      if (/(филамент|пластик|катушк|ams|амс|цвет|материал)/i.test(t)) return { say: amsPhrase(s), panel: amsPanel(s, this.name()) };
      if (/(ошибк|hms|проблем|предупрежд)/i.test(t)) return { say: hmsPhrase(s) };
      if (/(камер|температур|сопл|стол)/.test(t) && s.state !== 'offline') return { say: tempPhrase(s) };
      return { say: phrase(s, this.name()) };
    } catch (e) {
      return { say: `Не могу связаться с принтером: ${e.message}.` };
    }
  }
}

const STATUS_RE = /(как там|как ид[её]т|сколько (осталось|ещ[её]|процент)|статус|состояни|процент|готов|печатает|допечат|напечатал|пауз|приостанов|продолж|возобнов|останови|отмени|прерви|температур|сопл|стол|свет|подсветк|скорост|режим|филамент|пластик|катушк|ams|амс|ошибк|hms)/i;

function tempPhrase(s) {
  const p = [];
  if (s.nozzle != null) p.push(`сопло ${Math.round(s.nozzle)}°${s.nozzleTarget ? ` из ${Math.round(s.nozzleTarget)}` : ''}`);
  if (s.bed != null) p.push(`стол ${Math.round(s.bed)}°${s.bedTarget ? ` из ${Math.round(s.bedTarget)}` : ''}`);
  if (s.chamber != null && s.chamber > 0) p.push(`в камере ${Math.round(s.chamber)}°`);
  return p.length ? `Температуры: ${p.join(', ')}.` : 'Принтер не сообщил температуры.';
}

function amsPhrase(s) {
  const t = s.ams || [];
  if (!t.length) return 'Принтер не сообщил, какой пластик заправлен.';
  const parts = t.map((x) => `${x.external ? 'внешняя катушка' : `слот ${x.slot}`}: ${x.color ? x.color + ' ' : ''}${x.type}${x.remain != null ? `, ${x.remain} %` : ''}${x.active ? ' (сейчас печатает)' : ''}`);
  return `Заправлено: ${parts.join('; ')}.`;
}
function amsPanel(s, name) {
  const t = s.ams || [];
  if (!t.length) return null;
  const rows = t.map((x) => `| ${x.external ? 'Внешняя' : `AMS ${x.unit} · ${x.slot}`} | ${x.type} | ${x.color || '#' + x.hex} | ${x.remain != null ? x.remain + ' %' : '—'} |${x.active ? ' ◀' : ''}`);
  return { title: `${name}: пластик`, markdown: `| Слот | Тип | Цвет | Осталось |\n|---|---|---|---|\n${rows.join('\n')}` };
}
function hmsPhrase(s) {
  const h = s.hms || [];
  if (!h.length) return s.state === 'error' ? `Есть ошибка: ${s.error}.` : 'Ошибок нет, сэр.';
  return `На принтере ${h.length === 1 ? 'предупреждение' : `${h.length} предупреждения`}: ${h.join(', ')}. Коды можно найти на вики Bambu Lab.`;
}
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

module.exports = { PrinterMonitor, phrase, minutesPhrase, digestHeader, mqttPacket, NAMES, hmsCode, amsTrays, colorName, SPEEDS };
