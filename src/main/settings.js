// Persistent settings. The API key is encrypted with Windows DPAPI via Electron safeStorage.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// A weak PC: little memory or few cores. Auto mode switches to the light look there.
function weakPc() {
  const os = require('os');
  return os.totalmem() < 8.5 * 1024 ** 3 || os.cpus().length <= 4;
}
function liteActive(mode) {
  return mode === 'lite' || (mode !== 'full' && weakPc());
}

// Writes to a temporary file first and keeps the previous version as .bak.
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  try { JSON.parse(fs.readFileSync(file, 'utf8')); fs.copyFileSync(file, file + '.bak'); } catch { /* no good previous version */ }
  try { fs.renameSync(tmp, file); } catch { fs.copyFileSync(tmp, file); fs.rmSync(tmp, { force: true }); } // an antivirus may hold the file
}

const DEFAULTS = {
  provider: 'alice', // alice (free, web chat) | claude (API key) | local (model on this PC)
  localModel: '', // ollama:<name> | lmstudio:<id> | gguf:<path>
  localModels: [], // last search result
  apiKeyEnc: '',
  model: 'claude-opus-5-5',
  effort: 'medium',
  language: 'ru',
  wakeEnabled: true,
  wakeWord: 'Джарвис',
  micDeviceId: 'default',
  ignoreInTalk: false, // do not wake on «Джарвис» said in a conversation or a call
  listenWait: 4, // seconds to wait for a command after «Джарвис» before closing
  speechDefect: false, // looser matching for lisp / burr / swallowed sounds
  understandEnglish: true, // a second small recogniser for English commands (only without Whisper)
  speechEngine: 'whisper', // whisper (accurate, mixed languages) | vosk (fast, light)
  whisperModel: 'auto', // auto | base | small
  speechFixes: [], // [{ heard, meant }] user corrections of what the recogniser hears
  voiceReplies: true,
  ttsVoice: '',
  ttsRate: 1.05,
  hotkey: 'Control+Shift+Space',
  hideHotkey: 'F2',
  confirmCommands: true,
  allowPcControl: true,
  autostart: false,
  islandStyle: 'auto', // auto | dark | light
  perfMode: 'auto', // auto | lite | full: lite turns off blur and endless animations, frees memory sooner
  useAccent: true,
  sounds: true,
  displayId: 0,
  checkUpdates: true,
  // 3D printer: none | bambu | moonraker (Klipper) | octoprint | prusalink
  printerType: 'none',
  printerHost: '',
  printerSerial: '', // Bambu Lab only
  printerUser: 'maker', // PrusaLink digest login
  printerKeyEnc: '', // access code / API key / password, DPAPI-encrypted
  printerName: '',
  // Bambu Lab through the cloud (printerType 'bambucloud'): the account, never its password.
  bambuEmail: '',
  bambuRegion: 'global', // global | china
  bambuUser: '', // u_<uid>, the MQTT user
  bambuDevices: [], // [{id, name, model, online}] from the account
  bambuTokenEnc: '', // access token (~3 months), DPAPI-encrypted
  bambuTokenAt: 0,
};

class Settings extends EventEmitter {
  constructor() {
    super();
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = { ...DEFAULTS };
    // A file damaged by a power cut must not lose everything: fall back to the previous copy.
    for (const f of [this.file, this.file + '.bak']) {
      try {
        const v = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        Object.assign(this.data, v);
        break;
      } catch { /* first run or a broken file */ }
    }
    if (!this.data.wakeWord || /^claude$/i.test(this.data.wakeWord)) this.data.wakeWord = 'Джарвис';
    this.data.wakeWord = this.data.wakeWord.charAt(0).toUpperCase() + this.data.wakeWord.slice(1);
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeJson(this.file, this.data);
  }

  get(key) { return this.data[key]; }

  // Public view for the renderer: never exposes the key itself.
  publicView() {
    const { apiKeyEnc, printerKeyEnc, bambuTokenEnc, ...rest } = this.data;
    const key = this.getApiKey();
    return { ...rest, liteActive: liteActive(this.data.perfMode), hasApiKey: !!key, apiKeyHint: key ? `${key.slice(0, 10)}…${key.slice(-4)}` : '', hasPrinterKey: !!printerKeyEnc, hasBambuToken: !!bambuTokenEnc };
  }

  update(patch) {
    const p = { ...patch };
    if ('apiKey' in p) {
      this.setApiKey(p.apiKey);
      delete p.apiKey;
    }
    if ('printerKey' in p) {
      this.data.printerKeyEnc = this.encrypt(p.printerKey);
      delete p.printerKey;
    }
    if ('bambuToken' in p) {
      this.data.bambuTokenEnc = this.encrypt(p.bambuToken);
      delete p.bambuToken;
    }
    // Encrypted values are set only through the fields above, never directly.
    for (const k of Object.keys(p)) if (k in DEFAULTS && !k.endsWith('Enc')) this.data[k] = p[k];
    this.save();
    this.emit('changed', this.publicView());
  }

  encrypt(value) {
    value = (value || '').trim();
    if (!value) return '';
    if (safeStorage.isEncryptionAvailable()) return 'dpapi:' + safeStorage.encryptString(value).toString('base64');
    return 'plain:' + Buffer.from(value).toString('base64');
  }

  decrypt(v) {
    v = v || '';
    try {
      if (v.startsWith('dpapi:')) return safeStorage.decryptString(Buffer.from(v.slice(6), 'base64'));
      if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString();
    } catch { /* unreadable */ }
    return '';
  }

  getPrinterKey() { return this.decrypt(this.data.printerKeyEnc); }
  getBambuToken() { return this.decrypt(this.data.bambuTokenEnc); }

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

module.exports = { Settings, DEFAULTS, liteActive, weakPc, writeJson };
