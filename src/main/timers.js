// Timers, alarms and reminders. Kept by wall-clock time in %APPDATA%\Jarvis\timers.json, so they survive
// a restart or an update of Jarvis and still ring on time after the PC has been asleep.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { writeJson } = require('./settings');

const LATE_MS = 60 * 1000; // later than this: say that the time has already passed

class Timers extends EventEmitter {
  constructor() {
    super();
    this.items = []; // [{ id, end, text }]
    this.seq = 0;
    this.handle = null;
  }
  file() { return path.join(app.getPath('userData'), 'timers.json'); }
  // Call once the island can show them.
  load() {
    try {
      const v = JSON.parse(fs.readFileSync(this.file(), 'utf8'));
      if (Array.isArray(v)) for (const t of v) if (t && Number.isFinite(t.end)) this.items.push({ id: ++this.seq, end: t.end, text: String(t.text || 'Время вышло, сэр.') });
    } catch { /* none saved */ }
    this.arm();
    return this.items.slice();
  }
  save() { try { writeJson(this.file(), this.items.map(({ end, text }) => ({ end, text }))); } catch (e) { console.error('timers', e.message); } }
  add(seconds, text) {
    const s = Math.max(1, Math.min(366 * 86400, Math.round(Number(seconds) || 0)));
    const t = { id: ++this.seq, end: Date.now() + s * 1000, text: String(text) };
    this.items.push(t);
    this.save();
    this.arm();
    return t;
  }
  clear() {
    const n = this.items.length;
    this.items = [];
    this.save();
    this.arm();
    return n;
  }
  next() { return this.items.slice().sort((a, b) => a.end - b.end)[0] || null; }
  // setTimeout stops while the PC sleeps and overflows after 24 days: look at the clock at least twice a minute.
  arm() {
    clearTimeout(this.handle);
    const n = this.next();
    if (n) this.handle = setTimeout(() => this.check(), Math.max(0, Math.min(30000, n.end - Date.now())));
  }
  check() {
    const now = Date.now();
    const due = this.items.filter((t) => t.end <= now);
    if (due.length) {
      this.items = this.items.filter((t) => t.end > now);
      this.save();
      for (const t of due) this.emit('ring', { ...t, late: now - t.end > LATE_MS });
    }
    this.arm();
  }
}

module.exports = { Timers };
