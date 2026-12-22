// Packages the app into dist/Jarvis-vX.Y.Z-win-x64.zip without electron-builder:
// Electron runtime + our code + production node_modules, exe renamed and re-iconed.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const build = path.join(root, 'build', 'Jarvis-win-x64');
const dist = path.join(root, 'dist');
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const tools = path.join(root, 'build', 'tools');

function rm(p) { fs.rmSync(p, { recursive: true, force: true }); }
function cp(src, dst) { fs.cpSync(src, dst, { recursive: true, dereference: true }); }

async function ensureRcedit() {
  const exe = path.join(tools, 'rcedit-x64.exe');
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(tools, { recursive: true });
  const url = 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe';
  console.log('downloading rcedit…');
  const res = await fetch(url);
  if (!res.ok) throw new Error('rcedit download failed: ' + res.status);
  fs.writeFileSync(exe, Buffer.from(await res.arrayBuffer()));
  return exe;
}

// Piper TTS engine for the offline "Jarvis" voice (the voice model itself is downloaded by the app).
const PIPER_URL = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip';
async function ensurePiper() {
  const dst = path.join(root, 'resources', 'piper');
  if (fs.existsSync(path.join(dst, 'piper.exe'))) return;
  console.log('downloading piper…');
  fs.mkdirSync(tools, { recursive: true });
  const zip = path.join(tools, 'piper.zip');
  const res = await fetch(PIPER_URL);
  if (!res.ok) throw new Error('piper download failed: ' + res.status);
  fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  const tmp = path.join(tools, 'piper-x');
  rm(tmp);
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', (fs.mkdirSync(tmp, { recursive: true }), tmp)]);
  cp(path.join(tmp, 'piper'), dst);
  rm(path.join(dst, 'libtashkeel_model.ort')); // Arabic diacritics only
  rm(tmp);
}

function prodModules() {
  const out = execFileSync('npm', ['ls', '--omit=dev', '--parseable', '--all'], { cwd: root, encoding: 'utf8', shell: true });
  return out.split(/\r?\n/).filter((p) => p && path.resolve(p) !== path.resolve(root));
}

(async () => {
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    // npm may skip install scripts (e.g. on CI): download the Electron runtime explicitly.
    console.log('electron/dist missing, running electron/install.js');
    execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')], { stdio: 'inherit' });
  }
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) throw new Error('electron/dist missing after install');
  await ensurePiper();
  rm(build);
  fs.mkdirSync(build, { recursive: true });

  console.log('copying electron runtime…');
  cp(electronDist, build);
  fs.renameSync(path.join(build, 'electron.exe'), path.join(build, 'Jarvis.exe'));
  rm(path.join(build, 'resources', 'default_app.asar'));
  rm(path.join(build, 'LICENSES.chromium.html'));

  console.log('copying app…');
  const app = path.join(build, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  const slim = { ...pkg };
  delete slim.devDependencies;
  delete slim.scripts;
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(slim, null, 2));
  cp(path.join(root, 'src'), path.join(app, 'src'));
  cp(path.join(root, 'resources'), path.join(app, 'resources'));
  rm(path.join(app, 'resources', 'icon.ico'));

  console.log('copying production node_modules…');
  for (const mod of prodModules()) {
    const rel = path.relative(root, mod);
    if (!rel.startsWith('node_modules')) continue;
    const dst = path.join(app, rel);
    if (fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(mod, dst, {
      recursive: true,
      dereference: true,
      // nested node_modules are copied by their own entries
      filter: (src) => !path.relative(mod, src).split(path.sep).includes('node_modules'),
    });
  }

  console.log('setting icon and version info…');
  const rcedit = await ensureRcedit();
  execFileSync(rcedit, [
    path.join(build, 'Jarvis.exe'),
    '--set-icon', path.join(root, 'resources', 'icon.ico'),
    '--set-version-string', 'ProductName', 'Jarvis',
    '--set-version-string', 'FileDescription', 'Джарвис — ИИ-ассистент',
    '--set-version-string', 'CompanyName', 'KIRILLTAN',
    '--set-version-string', 'OriginalFilename', 'Jarvis.exe',
    '--set-version-string', 'InternalName', 'Jarvis',
    '--set-file-version', pkg.version,
    '--set-product-version', pkg.version,
  ]);

  fs.writeFileSync(path.join(build, 'version.txt'), 'v' + pkg.version);

  console.log('zipping…');
  fs.mkdirSync(dist, { recursive: true });
  const zip = path.join(dist, `Jarvis-v${pkg.version}-win-x64.zip`);
  rm(zip);
  // Windows 10+ ships bsdtar, which writes zip archives quickly.
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', zip, '-C', build, ...fs.readdirSync(build)], { stdio: 'inherit' });
  console.log('done:', zip, (fs.statSync(zip).size / 1048576).toFixed(1) + ' MB');
})().catch((e) => { console.error(e); process.exit(1); });
