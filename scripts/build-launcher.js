// Compiles native/Launcher.cs -> dist/ClaudeIslandSetup.exe (the single exe users run).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { findCsc } = require('./csc');

const root = path.join(__dirname, '..');
const out = path.join(root, 'dist', 'ClaudeIslandSetup.exe');
fs.mkdirSync(path.dirname(out), { recursive: true });
execFileSync(findCsc(), [
  '/nologo', '/optimize+', '/target:winexe', '/platform:anycpu',
  `/win32icon:${path.join(root, 'resources', 'icon.ico')}`,
  '/reference:System.Web.Extensions.dll',
  '/reference:System.IO.Compression.dll',
  '/reference:System.IO.Compression.FileSystem.dll',
  '/reference:System.Windows.Forms.dll',
  '/reference:System.Drawing.dll',
  `/out:${out}`, path.join(root, 'native', 'Launcher.cs'),
], { stdio: 'inherit' });
console.log('built', out);
