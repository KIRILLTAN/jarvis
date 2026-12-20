// Generates resources/icon.png and resources/icon.ico without any image libraries.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const STOPS = ['#0a84ff', '#bf5af2', '#ff375f', '#ff9f0a', '#0a84ff'].map(hex);
function conic(angle) {
  const t = ((angle / (Math.PI * 2)) % 1 + 1) % 1 * (STOPS.length - 1);
  const i = Math.floor(t), f = t - i;
  return STOPS[i].map((v, k) => v + (STOPS[i + 1][k] - v) * f);
}

// signed distance to rounded rect centered at (cx,cy)
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r, qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sample(u, v) {
  // u,v in [0,1]
  let col = [0, 0, 0, 0];
  const over = (c, a) => {
    const oa = col[3];
    const na = a + oa * (1 - a);
    if (na <= 0) return;
    col = [0, 1, 2].map((k) => (c[k] * a + col[k] * oa * (1 - a)) / na).concat([na]);
  };
  // background squircle
  if (sdRoundRect(u, v, 0.5, 0.5, 0.46, 0.46, 0.2) < 0) {
    const g = 18 + 14 * (1 - v);
    over([g, g, g + 6], 1);
  }
  // dynamic island pill
  if (sdRoundRect(u, v, 0.5, 0.27, 0.27, 0.075, 0.075) < 0) over([0, 0, 0], 1);
  // pill rim
  const rim = sdRoundRect(u, v, 0.5, 0.27, 0.27, 0.075, 0.075);
  if (rim >= 0 && rim < 0.008) over([80, 80, 90], 0.6);
  // orb
  const dx = u - 0.5, dy = v - 0.6, d = Math.hypot(dx, dy);
  const R = 0.2;
  if (d < R) {
    const c = conic(Math.atan2(dy, dx) + Math.PI / 2);
    // soft highlight
    const h = Math.max(0, 1 - Math.hypot(u - 0.44, v - 0.53) / 0.12);
    over(c.map((x) => Math.min(255, x + h * 120)), 1);
  } else if (d < R + 0.06) {
    const c = conic(Math.atan2(dy, dx) + Math.PI / 2);
    over(c, 0.35 * (1 - (d - R) / 0.06) ** 2);
  }
  // tiny dot in pill (camera)
  if (Math.hypot(u - 0.67, v - 0.27) < 0.022) over([30, 30, 60], 1);
  return col;
}

function render(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const c = sample((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
        r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
      }
      const o = (y * size + x) * 4;
      const n = ss * ss;
      buf[o] = a ? Math.round(r / a) : 0;
      buf[o + 1] = a ? Math.round(g / a) : 0;
      buf[o + 2] = a ? Math.round(b / a) : 0;
      buf[o + 3] = Math.round((a / n) * 255);
    }
  }
  return png(size, buf);
}

function ico(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  let offset = 6 + 16 * pngs.length;
  const entries = [];
  for (const { size, data } of pngs) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size; e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

const out = path.join(__dirname, '..', 'resources');
fs.mkdirSync(out, { recursive: true });
const big = render(512);
fs.writeFileSync(path.join(out, 'icon.png'), big);
const sizes = [256, 64, 48, 32, 24, 16].map((size) => ({ size, data: render(size) }));
fs.writeFileSync(path.join(out, 'icon.ico'), ico(sizes));
console.log('icons written to', out);
