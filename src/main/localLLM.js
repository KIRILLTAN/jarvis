// Local brain: a language model that runs on this PC, without internet or keys.
// Sources: Ollama, LM Studio (their local servers), or any .gguf file, which is run
// with llama.cpp's llama-server (downloaded once from GitHub into %APPDATA%\Jarvis\llama).
const { app } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const OLLAMA = 'http://127.0.0.1:11434';
const LMSTUDIO = 'http://127.0.0.1:1234';
const PORT = 18765;
const CTX = 8192;
const IDLE_STOP_MS = 10 * 60 * 1000; // a loaded model holds GBs of memory: free it when quiet
const MIN_SIZE = 40 * 1024 * 1024;

// Folders never worth walking into.
const SKIP_DIR = /^(windows|\$recycle\.bin|\$windows\.~bt|\$windows\.~ws|\$winreagent|system volume information|recovery|perflogs|msocache|config\.msi|windowsapps|winsxs|node_modules|\.git|\.svn|__pycache__|site-packages|temp|tmp|cache|caches|inetcache|crashdumps|packages|\.nuget|\.gradle|\.m2|\.cargo|\.rustup|steamapps|blobs)$/i;
const NOT_CHAT = /mmproj|vocab|embed|clip|whisper|tokenizer|draft|lora|adapter|imatrix|mtp/i;

// ---------- discovery ----------

function getJSON(url, ms = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .finally(() => clearTimeout(t));
}

function ollamaExe() {
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Ollama', 'ollama.exe'),
  ];
  return cands.find((p) => fs.existsSync(p)) || null;
}

// Starts Ollama's server if it is installed but not running.
async function startOllama() {
  try { await getJSON(OLLAMA + '/api/version'); return true; } catch {}
  const exe = ollamaExe();
  if (!exe) return false;
  spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    try { await getJSON(OLLAMA + '/api/version'); return true; } catch {}
  }
  return false;
}

// Models served by Ollama and LM Studio right now.
async function serverModels({ wakeOllama = false } = {}) {
  const out = [];
  if (wakeOllama) await startOllama();
  try {
    const j = await getJSON(OLLAMA + '/api/tags');
    for (const m of j.models || []) {
      if (/embed/i.test(m.name)) continue;
      out.push({ id: 'ollama:' + m.name, kind: 'ollama', name: m.name, size: m.size || 0, source: 'Ollama' });
    }
  } catch {}
  try {
    const j = await getJSON(LMSTUDIO + '/v1/models');
    for (const m of j.data || []) {
      if (/embed/i.test(m.id)) continue;
      out.push({ id: 'lmstudio:' + m.id, kind: 'lmstudio', name: m.id, size: 0, source: 'LM Studio' });
    }
  } catch {}
  return out;
}

function prettyName(file) {
  return path.basename(file).replace(/\.gguf$/i, '').replace(/-0*1-of-\d+$/i, '');
}

async function ggufInfo(file) {
  const st = await fsp.stat(file);
  return { id: 'gguf:' + file, kind: 'gguf', name: prettyName(file), path: file, size: st.size, source: path.dirname(file) };
}

function isModelFile(name) {
  if (!/\.gguf$/i.test(name)) return false;
  if (NOT_CHAT.test(name)) return false;
  if (/-0*(?:[2-9]|[1-9]\d+)-of-\d+\.gguf$/i.test(name)) return false; // later parts of a split model
  return true;
}

function drives() {
  const out = [];
  for (let c = 67; c <= 90; c++) { // C..Z
    const d = String.fromCharCode(c) + ':\\';
    try { fs.accessSync(d); out.push(d); } catch {}
  }
  return out;
}

// Well-known model folders first (fast), then every drive.
function knownDirs() {
  const h = os.homedir();
  const la = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
  const ra = process.env.APPDATA || path.join(h, 'AppData', 'Roaming');
  return [
    path.join(h, '.lmstudio', 'models'), path.join(h, '.cache', 'lm-studio', 'models'),
    path.join(la, 'nomic.ai', 'GPT4All'), path.join(ra, 'Jan', 'data', 'models'), path.join(h, 'jan', 'models'),
    path.join(h, '.cache', 'huggingface', 'hub'), path.join(h, '.cache', 'llama.cpp'),
    path.join(h, 'Downloads'), path.join(h, 'Documents'), path.join(h, 'Desktop'),
  ].filter((d) => fs.existsSync(d));
}

// Walks the disks for .gguf models with several folders read at once.
// onProgress({ dir, found }) is called now and then.
async function scanDisks({ onProgress = () => {}, deadlineMs = 240000, signal, workers = 24 } = {}) {
  const found = new Map();
  const seen = new Set();
  const until = Date.now() + deadlineMs;
  let lastTick = 0;
  const stop = () => Date.now() > until || (signal && signal.aborted);
  async function walk(roots, maxDepth) {
    const queue = roots.map((r) => [r, 0]);
    let active = 0;
    await new Promise((resolve) => {
      const pump = () => {
        if (stop()) queue.length = 0;
        if (!queue.length && !active) { resolve(); return; }
        while (active < workers && queue.length) {
          const [dir, depth] = queue.pop(); // depth-first keeps the queue small
          const key = dir.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          active++;
          visit(dir, depth).finally(() => { active--; pump(); });
        }
        if (!queue.length && !active) resolve();
      };
      const visit = async (dir, depth) => {
        if (Date.now() - lastTick > 250) { lastTick = Date.now(); onProgress({ dir, found: found.size }); }
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (depth < maxDepth && !SKIP_DIR.test(e.name) && !e.name.startsWith('$') && !e.name.startsWith('.') || (e.isDirectory() && depth < maxDepth && /^\.(lmstudio|cache|ollama)$/i.test(e.name))) queue.push([full, depth + 1]);
          } else if ((e.isFile() || e.isSymbolicLink()) && isModelFile(e.name) && !found.has(full.toLowerCase())) {
            try {
              const info = await ggufInfo(full);
              if (info.size >= MIN_SIZE) found.set(full.toLowerCase(), info);
            } catch {}
          }
        }
      };
      pump();
    });
  }
  await walk(knownDirs(), 8);
  await walk(drives(), 12);
  onProgress({ dir: '', found: found.size, done: true });
  return [...found.values()].sort((a, b) => b.size - a.size);
}

// Everything usable: running servers plus .gguf files.
async function scanAll(opts = {}) {
  const [servers, files] = await Promise.all([serverModels({ wakeOllama: true }), scanDisks(opts)]);
  return [...servers, ...files];
}

// ---------- llama-server (for .gguf files) ----------

function binDir() { return path.join(app.getPath('userData'), 'llama'); }

function findServerExe(dir = binDir()) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isFile() && /^llama-server\.exe$/i.test(e.name)) return full;
      if (e.isDirectory()) { const f = findServerExe(full); if (f) return f; }
    }
  } catch {}
  return null;
}

function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Jarvis', ...headers } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(httpsGet(new URL(res.headers.location, url).toString(), headers));
      } else if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`GitHub ответил ${res.statusCode}`));
      } else resolve(res);
    });
    req.setTimeout(60000, () => req.destroy(new Error('Нет ответа от GitHub')));
    req.on('error', reject);
  });
}

// The newest llama.cpp build for Windows with Vulkan (works on NVIDIA, AMD and Intel GPUs, falls back to CPU).
async function latestLlamaAsset() {
  const res = await httpsGet('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15', { Accept: 'application/vnd.github+json' });
  let body = '';
  for await (const c of res) body += c;
  const rels = JSON.parse(body);
  const want = process.arch === 'arm64' ? /^llama-b\d+-bin-win-vulkan-arm64\.zip$/ : /^llama-b\d+-bin-win-vulkan-x64\.zip$/;
  for (const r of rels) {
    const a = (r.assets || []).find((x) => want.test(x.name));
    if (a) return { url: a.browser_download_url, size: a.size, tag: r.tag_name };
  }
  throw new Error('Не нашёл сборку llama.cpp для Windows');
}

async function installLlama(onStatus = () => {}) {
  const existing = findServerExe();
  if (existing) return existing;
  onStatus('Скачиваю движок для локальной модели…');
  const asset = await latestLlamaAsset();
  // Unpacked aside and moved into place whole: an interrupted unpacking must not look installed.
  const dir = binDir() + '.new';
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const zip = path.join(os.tmpdir(), `jarvis-llama-${asset.tag}.zip`);
  const res = await httpsGet(asset.url);
  const total = Number(res.headers['content-length']) || asset.size;
  let got = 0;
  let last = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zip);
    res.on('data', (c) => {
      got += c.length;
      if (Date.now() - last > 500) { last = Date.now(); onStatus(`Скачиваю движок: ${Math.round((got / total) * 100)} %`); }
    });
    res.pipe(out);
    out.on('finish', resolve);
    res.on('error', reject);
    out.on('error', reject);
  });
  if (total && got < total) throw new Error('Движок скачался не полностью, попробуй ещё раз');
  onStatus('Распаковываю движок…');
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  await new Promise((resolve, reject) => execFile(tar, ['-xf', zip, '-C', dir], { windowsHide: true }, (err) => (err ? reject(err) : resolve())));
  fs.rm(zip, { force: true }, () => {});
  if (!findServerExe(dir)) throw new Error('В архиве движка нет llama-server.exe');
  await fsp.rm(binDir(), { recursive: true, force: true });
  await fsp.rename(dir, binDir());
  return findServerExe();
}

// ---------- the engine ----------

class LocalLLM extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.procModel = null;
    this.starting = null;
    this.idleTimer = null;
  }

  // Parses a model id from settings into what to talk to.
  parse(spec) {
    const s = String(spec || '');
    if (s.startsWith('ollama:')) return { kind: 'ollama', model: s.slice(7), url: OLLAMA };
    if (s.startsWith('lmstudio:')) return { kind: 'openai', model: s.slice(9), url: LMSTUDIO };
    if (s.startsWith('gguf:')) return { kind: 'gguf', file: s.slice(5) };
    return null;
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
  }

  stop() {
    clearTimeout(this.idleTimer);
    this.gen = (this.gen || 0) + 1;
    if (this.proc) { try { this.proc.kill(); } catch {} }
    this.proc = null;
    this.procModel = null;
    this.starting = null;
  }

  // Makes sure the chosen model can answer. Returns { kind: 'ollama'|'openai', url, model }.
  async ensure(spec, onStatus = () => {}) {
    const p = this.parse(spec);
    if (!p) throw new Error('Локальная модель не выбрана. Открой настройки → Нейросеть и выбери модель.');
    this.touch();
    if (p.kind === 'ollama') {
      if (!(await startOllama())) throw new Error('Ollama не запущена и не найдена на компьютере.');
      return p;
    }
    if (p.kind === 'openai') {
      try { await getJSON(p.url + '/v1/models'); } catch { throw new Error('Сервер LM Studio не запущен. Включи его в LM Studio (вкладка Developer → Start server).'); }
      return p;
    }
    if (!fs.existsSync(p.file)) throw new Error('Файл модели не найден: ' + p.file);
    const ready = { kind: 'openai', url: `http://127.0.0.1:${PORT}`, model: 'local' };
    // Still loading (or falling back from the graphics card to the processor): wait for that one.
    if (this.starting && this.startingFile === p.file) { await this.starting; return ready; }
    if (this.proc && this.procModel === p.file) return ready;
    this.stop();
    this.startingFile = p.file;
    const mine = this.startServer(p.file, onStatus).finally(() => { if (this.starting === mine) this.starting = null; });
    this.starting = mine;
    await mine;
    return ready;
  }

  async startServer(file, onStatus) {
    const gen = (this.gen = (this.gen || 0) + 1);
    const exe = await installLlama(onStatus);
    if (gen !== this.gen) throw new Error('Запуск модели отменён');
    const run = (gpu) => new Promise((resolve, reject) => {
      onStatus(gpu ? 'Загружаю модель в видеокарту…' : 'Загружаю модель…');
      const args = ['-m', file, '--host', '127.0.0.1', '--port', String(PORT), '-c', String(CTX), '-ngl', gpu ? '999' : '0', '--no-webui'];
      const proc = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let log = '';
      proc.stderr.on('data', (d) => { log = (log + d).slice(-4000); });
      let settled = false;
      proc.on('exit', (code) => {
        if (this.proc === proc) { this.proc = null; this.procModel = null; }
        if (!settled) { settled = true; reject(new Error(lastError(log) || `движок завершился (код ${code})`)); }
      });
      proc.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
      this.proc = proc;
      (async () => {
        const until = Date.now() + 180000;
        while (!settled && Date.now() < until) {
          await sleep(500);
          try {
            const r = await fetch(`http://127.0.0.1:${PORT}/health`);
            if (r.ok) { settled = true; resolve(); return; }
          } catch {}
        }
        if (!settled) { settled = true; try { proc.kill(); } catch {} reject(new Error('Модель слишком долго загружается')); }
      })();
    });
    try {
      await run(true);
    } catch (e) {
      if (/--no-webui|unknown argument|invalid argument/i.test(e.message)) throw new Error('Старая версия движка: удали папку ' + binDir());
      if (gen !== this.gen) throw e; // stopped or replaced by another model meanwhile
      await run(false); // no GPU or not enough video memory: run on the processor
    }
    this.procModel = file;
  }

  // Streams a chat answer. onDelta(text) gets each new piece; returns the whole text.
  async chat(target, messages, { onDelta = () => {}, signal } = {}) {
    this.touch();
    const ollama = target.kind === 'ollama';
    const res = await fetch(ollama ? `${target.url}/api/chat` : `${target.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify(ollama
        ? { model: target.model, messages, stream: true, options: { num_ctx: CTX, temperature: 0.6 } }
        : { model: target.model, messages, stream: true, temperature: 0.6, max_tokens: 2000 }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`Локальная модель ответила ошибкой ${res.status}${t ? ': ' + t.slice(0, 200) : ''}`);
    }
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (!ollama) {
          if (!line.startsWith('data:')) continue;
          line = line.slice(5).trim();
          if (line === '[DONE]') continue;
        }
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.error) throw new Error(typeof j.error === 'string' ? j.error : j.error.message || 'ошибка модели');
        const piece = ollama ? (j.message && j.message.content) || '' : (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content) || '';
        if (piece) { text += piece; onDelta(stripThink(text)); }
      }
    }
    this.touch();
    return stripThink(text);
  }
}

// Reasoning models write <think>…</think> first: that part is not the answer.
function stripThink(t) {
  return String(t).replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').replace(/^[\s\S]*?<\/think>/i, '').trim();
}

function lastError(log) {
  const lines = String(log).split(/\r?\n/).filter((l) => /error|failed|unable|out of memory/i.test(l));
  return lines.length ? lines[lines.length - 1].trim().slice(0, 200) : '';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = { LocalLLM, scanAll, scanDisks, serverModels, ggufInfo, isModelFile, stripThink, binDir };
