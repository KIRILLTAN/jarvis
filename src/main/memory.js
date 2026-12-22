// Small persistent fact store the assistant can read and write.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const file = () => path.join(app.getPath('userData'), 'memory.json');

function list() {
  for (const f of [file(), file() + '.bak']) {
    try {
      const v = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(v)) return v;
    } catch { /* none yet, or damaged: try the previous copy */ }
  }
  return [];
}

function write(items) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  require('./settings').writeJson(file(), items.slice(-200));
}

function add(fact) {
  const items = list();
  fact = String(fact).trim().slice(0, 500);
  if (fact && !items.includes(fact)) items.push(fact);
  write(items);
}

function remove(index) {
  const items = list();
  if (index >= 0 && index < items.length) items.splice(index, 1);
  write(items);
}

function clear() {
  write([]);
  try { fs.rmSync(file() + '.bak', { force: true }); } catch { /* ignore */ } // forgotten means forgotten
}

module.exports = { list, add, remove, clear };
