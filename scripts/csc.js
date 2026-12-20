// Finds the .NET Framework C# compiler that ships with every Windows install.
const fs = require('fs');
const path = require('path');

function findCsc() {
  const win = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('csc.exe (.NET Framework 4) not found');
  return found;
}

module.exports = { findCsc };
