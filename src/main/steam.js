// Installed Steam games, read from Steam's own files (no network, no login).
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const NOT_A_GAME = /redistributable|steamworks|proton|linux runtime|dedicated server|\bsdk\b|soundtrack/i;
let cache = { at: 0, games: [] };
let root = null;

function steamDir() {
  if (root !== null) return Promise.resolve(root);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { windowsHide: true, timeout: 5000 }, (e, out) => {
      const m = !e && String(out).match(/SteamPath\s+REG_SZ\s+(.+)/);
      root = m ? path.normalize(m[1].trim()) : '';
      resolve(root);
    });
  });
}

// Values of one key in Valve's text format.
const values = (text, key) => [...text.matchAll(new RegExp(`"${key}"\\s+"([^"]*)"`, 'gi'))].map((m) => m[1].replace(/\\\\/g, '\\'));

async function games() {
  if (cache.at && Date.now() - cache.at < 10 * 60000) return cache.games;
  const dir = await steamDir();
  const out = [];
  if (dir) {
    let libs = [dir];
    try { libs = libs.concat(values(fs.readFileSync(path.join(dir, 'steamapps', 'libraryfolders.vdf'), 'utf8'), 'path')); } catch { /* one library */ }
    const seen = new Set();
    for (const lib of libs) {
      let names = [];
      try { names = fs.readdirSync(path.join(lib, 'steamapps')); } catch { continue; }
      for (const n of names) {
        if (!/^appmanifest_\d+\.acf$/i.test(n)) continue;
        try {
          const t = fs.readFileSync(path.join(lib, 'steamapps', n), 'utf8');
          const id = values(t, 'appid')[0];
          const name = values(t, 'name')[0];
          if (!id || !name || seen.has(id) || NOT_A_GAME.test(name)) continue;
          seen.add(id);
          out.push({ id, name, size: Number(values(t, 'SizeOnDisk')[0]) || 0 });
        } catch { /* being written by Steam */ }
      }
    }
  }
  cache = { at: Date.now(), games: out.sort((a, b) => a.name.localeCompare(b.name)) };
  return cache.games;
}

module.exports = { games };
