// Safe bridge between the renderer pages and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const fn = (_e, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('island', {
  setInteractive: (on) => ipcRenderer.send('island:interactive', !!on),
  setFocus: (on) => ipcRenderer.send('island:focus', !!on),
  ask: (text, source = 'text') => ipcRenderer.send('agent:ask', { text, source }),
  cancel: () => ipcRenderer.send('agent:cancel'),
  reset: () => ipcRenderer.send('agent:reset'),
  confirmReply: (id, ok) => ipcRenderer.send('confirm:reply', { id, ok }),
  openSettings: (section) => ipcRenderer.send('settings:open', section),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  getTheme: () => ipcRenderer.invoke('theme:get'),
  voiceModel: (lang) => ipcRenderer.invoke('voice:model', lang),
  voiceModelReady: (lang) => ipcRenderer.invoke('voice:model-ready', lang),
  ttsSynth: (text, rate) => ipcRenderer.invoke('tts:synth', { text, rate }),
  ttsStatus: () => ipcRenderer.invoke('tts:status'),
  ttsDownload: () => ipcRenderer.invoke('tts:download'),
  onTtsProgress: (cb) => ipcRenderer.on('tts:progress', (_e, p) => cb(p)),
  memoryList: () => ipcRenderer.invoke('memory:list'),
  memoryRemove: (i) => ipcRenderer.invoke('memory:remove', i),
  memoryClear: () => ipcRenderer.invoke('memory:clear'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  testKey: (key) => ipcRenderer.invoke('test:key', key),
  quit: () => ipcRenderer.send('app:quit'),
  showAlice: () => ipcRenderer.send('alice:show'),
  localScan: () => ipcRenderer.invoke('local:scan'),
  localScanStop: () => ipcRenderer.send('local:scan-stop'),
  localPick: () => ipcRenderer.invoke('local:pick'),
  localTest: () => ipcRenderer.invoke('local:test'),
  onLocalProgress: on('local:progress'),
  warmup: () => ipcRenderer.send('agent:warmup'),
  voiceRecent: () => ipcRenderer.invoke('voice:recent'),
  sayTest: (text) => ipcRenderer.send('tts:say', text),
  suspendHotkeys: (on) => ipcRenderer.send('hotkeys:suspend', !!on),
  onAgent: on('agent:event'),
  onPanelShow: on('panel:show'),
  onPanelClose: on('panel:close'),
  onCommand: on('island:command'),
  onNotify: on('island:notify'),
  onPrinter: on('printer:status'),
  printerStatus: () => ipcRenderer.invoke('printer:status'),
  printerTest: () => ipcRenderer.invoke('printer:test'),
  onTheme: on('theme'),
  onSettings: on('settings:changed'),
  onSettingsSection: on('settings:section'),
  onModelProgress: on('voice:model-progress'),
});
