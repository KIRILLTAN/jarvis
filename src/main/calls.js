// Is there a call on this PC right now? Windows keeps a list of programs that use the microphone
// (the same one its privacy page shows); no sound is read here.
const { execFile } = require('child_process');
const os = require('os');

const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';
// Programs people talk through. Games, recorders and the like keep the microphone open without a conversation.
const TALK = /discord|telegram|whatsapp|skype|zoom|teams|viber|slack|signal|vk|max|webex|facetime|phonelink|yourphone|chrome|msedge|firefox|browser|opera|brave|vivaldi/i;

// In use: the last stop is 0. A start before this Windows session is a leftover of a crash.
function parse(out, bootMs) {
  const apps = [];
  for (const block of String(out).split(/\r?\n(?=HKEY_)/)) {
    const name = (block.match(/^\s*HKEY_[^\r\n]*\\([^\\\r\n]+)/) || [])[1];
    const start = block.match(/LastUsedTimeStart\s+REG_QWORD\s+(0x[0-9a-f]+)/i);
    const stop = block.match(/LastUsedTimeStop\s+REG_QWORD\s+(0x[0-9a-f]+)/i);
    if (!name || !start || !stop || BigInt(stop[1]) !== 0n) continue;
    const startMs = Number(BigInt(start[1]) / 10000n) - 11644473600000; // FILETIME -> epoch
    const exe = name.split('#').pop();
    if (startMs >= bootMs - 60000 && TALK.test(exe)) apps.push(exe);
  }
  return apps;
}

function active() {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', KEY, '/s'], { windowsHide: true, timeout: 4000, maxBuffer: 4 << 20 }, (e, out) => resolve(e ? false : parse(out, Date.now() - os.uptime() * 1000).length > 0));
  });
}

module.exports = { active, parse };
