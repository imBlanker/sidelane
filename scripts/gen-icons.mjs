// Generates extension/icons/icon{16,32,48,128}.png without any image dependency:
// a purple rounded square with two white "lanes" (a wide main lane and a narrow side lane).
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Supersampled shape test in unit coordinates (0..1).
function inside(u, v) {
  const r = 0.2; // corner radius
  const cx = Math.min(Math.max(u, r), 1 - r);
  const cy = Math.min(Math.max(v, r), 1 - r);
  if ((u - cx) ** 2 + (v - cy) ** 2 > r * r) return 0; // outside rounded square
  const lane = (x0, x1) => u >= x0 && u <= x1 && v >= 0.2 && v <= 0.8;
  if (lane(0.22, 0.5) || lane(0.62, 0.76)) return 2; // white lanes
  return 1; // purple background
}

function pixel(x, y, size) {
  const S = 4;
  let bg = 0, fg = 0;
  for (let i = 0; i < S; i++) for (let j = 0; j < S; j++) {
    const k = inside((x + (i + 0.5) / S) / size, (y + (j + 0.5) / S) / size);
    if (k === 1) bg++;
    else if (k === 2) fg++;
  }
  const n = S * S;
  const a = (bg + fg) / n;
  if (a === 0) return [0, 0, 0, 0];
  const f = fg / (bg + fg);
  const mix = (p, w) => Math.round(p * (1 - f) + w * f);
  return [mix(0x6d, 255), mix(0x28, 255), mix(0xd9, 255), Math.round(a * 255)];
}

const out = new URL('../extension/icons/', import.meta.url);
mkdirSync(out, { recursive: true });
for (const size of [16, 32, 48, 128]) writeFileSync(new URL(`icon${size}.png`, out), png(size, pixel));
console.log('icons written to extension/icons/');
