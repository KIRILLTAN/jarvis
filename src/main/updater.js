// Checks GitHub Releases for a newer version and hands off to the launcher to install it.
const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = 'KIRILLTAN/jarvis';

function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

async function check() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { 'User-Agent': 'Jarvis-Updater', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`GitHub: HTTP ${res.status}`);
  const rel = await res.json();
  const latest = rel.tag_name;
  return { current: app.getVersion(), latest, available: newer(latest, app.getVersion()), url: rel.html_url };
}

function launcherPath() {
  return path.join(path.dirname(process.execPath), 'JarvisSetup.exe');
}

function canSelfUpdate() {
  return app.isPackaged && fs.existsSync(launcherPath());
}

function install() {
  if (!canSelfUpdate()) return false;
  spawn(launcherPath(), ['--update', '--wait', String(process.pid)], { detached: true, stdio: 'ignore' }).unref();
  // A normal quit stops the speech and model helpers too; app.exit alone would leave them running.
  setTimeout(() => app.quit(), 300);
  setTimeout(() => app.exit(0), 5000);
  return true;
}

module.exports = { check, install, canSelfUpdate, REPO };
