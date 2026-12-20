// Compiles native/WinInput.cs -> resources/bin/wininput.exe
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { findCsc } = require('./csc');

const root = path.join(__dirname, '..');
const out = path.join(root, 'resources', 'bin', 'wininput.exe');
fs.mkdirSync(path.dirname(out), { recursive: true });
execFileSync(findCsc(), [
  '/nologo', '/optimize+', '/target:exe', '/platform:anycpu',
  `/out:${out}`, path.join(root, 'native', 'WinInput.cs'),
], { stdio: 'inherit' });
console.log('built', out);
