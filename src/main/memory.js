// Small persistent fact store the assistant can read and write.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const file = () => path.join(app.getPath('userData'), 'memory.json');

function list() {
  try {
    const v = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function write(items) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(items.slice(-200), null, 2));
}

function add(fact) {
  const items = list();
  if (!items.includes(fact)) items.push(String(fact).slice(0, 500));
  write(items);
}

function remove(index) {
  const items = list();
  if (index >= 0 && index < items.length) items.splice(index, 1);
  write(items);
}

function clear() { write([]); }

module.exports = { list, add, remove, clear };
