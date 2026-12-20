// Persistent settings. The API key is encrypted with Windows DPAPI via Electron safeStorage.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DEFAULTS = {
  provider: 'alice', // alice (free, web chat) | claude (API key)
  apiKeyEnc: '',
  model: 'claude-opus-5-5',
  effort: 'medium',
  language: 'ru',
  wakeEnabled: true,
  wakeWord: 'Джарвис',
  micDeviceId: 'default',
  voiceReplies: true,
  ttsVoice: '',
  ttsRate: 1.05,
  hotkey: 'Control+Shift+Space',
  hideHotkey: 'F2',
  confirmCommands: true,
  allowPcControl: true,
  autostart: false,
  islandStyle: 'auto', // auto | dark | light
  useAccent: true,
  sounds: true,
  displayId: 0,
  checkUpdates: true,
};

class Settings extends EventEmitter {
  constructor() {
    super();
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = { ...DEFAULTS };
    try {
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch { /* first run */ }
    if (!this.data.wakeWord || /^claude$/i.test(this.data.wakeWord)) this.data.wakeWord = 'Джарвис';
    this.data.wakeWord = this.data.wakeWord.charAt(0).toUpperCase() + this.data.wakeWord.slice(1);
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  get(key) { return this.data[key]; }

  // Public view for the renderer: never exposes the key itself.
  publicView() {
    const { apiKeyEnc, ...rest } = this.data;
    const key = this.getApiKey();
    return { ...rest, hasApiKey: !!key, apiKeyHint: key ? `${key.slice(0, 10)}…${key.slice(-4)}` : '' };
  }

  update(patch) {
    const p = { ...patch };
    if ('apiKey' in p) {
      this.setApiKey(p.apiKey);
      delete p.apiKey;
    }
    for (const k of Object.keys(p)) if (k in DEFAULTS && k !== 'apiKeyEnc') this.data[k] = p[k];
    this.save();
    this.emit('changed', this.publicView());
  }

  setApiKey(key) {
    key = (key || '').trim();
    if (!key) { this.data.apiKeyEnc = ''; return; }
    if (safeStorage.isEncryptionAvailable()) {
      this.data.apiKeyEnc = 'dpapi:' + safeStorage.encryptString(key).toString('base64');
    } else {
      this.data.apiKeyEnc = 'plain:' + Buffer.from(key).toString('base64');
    }
  }

  getApiKey() {
    const v = this.data.apiKeyEnc || '';
    try {
      if (v.startsWith('dpapi:')) return safeStorage.decryptString(Buffer.from(v.slice(6), 'base64'));
      if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString();
    } catch { /* fallthrough */ }
    return process.env.ANTHROPIC_API_KEY || '';
  }
}

module.exports = { Settings, DEFAULTS };
