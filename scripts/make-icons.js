#!/usr/bin/env node
// Draws phone/public/icon-192.png and icon-512.png (the same design as icon.svg)
// with no image library: shapes are measured per pixel and written as PNG.
const fs = require('node:fs');
const zlib = require('node:zlib');
const { join } = require('node:path');

const BG = [0x14, 0x16, 0x1a], BLUE = [0x5b, 0x8c, 0xff], LIGHT = [0xe6, 0xe8, 0xec];

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function insideRoundedRect(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius), cy = Math.min(Math.max(y, radius), size - radius);
  return Math.hypot(x - cx, y - cy) <= radius;
}

// Colour at a point in the 512-unit design, or null when outside the icon.
function sample(x, y, maskable) {
  if (!maskable && !insideRoundedRect(x, y, 512, 96)) return null;
  const half = 22;
  if (segmentDistance(x, y, 136, 176, 224, 256) <= half || segmentDistance(x, y, 224, 256, 136, 336) <= half) return BLUE;
  if (segmentDistance(x, y, 256, 344, 376, 344) <= half) return LIGHT;
  return BG;
}

function render(size, maskable) {
  const scale = 512 / size, grid = 4;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
        const colour = sample((x + (sx + 0.5) / grid) * scale, (y + (sy + 0.5) / grid) * scale, maskable);
        if (colour) { r += colour[0]; g += colour[1]; b += colour[2]; a += 1; }
      }
      const n = grid * grid, offset = 1 + x * 4;
      if (a) { row[offset] = r / a; row[offset + 1] = g / a; row[offset + 2] = b / a; }
      row[offset + 3] = Math.round((a / n) * 255);
    }
    rows.push(row);
  }
  return png(size, Buffer.concat(rows));
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buffer) { let c = -1; for (const byte of buffer) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function png(size, raw) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 6; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = join(__dirname, '..', 'phone', 'public');
fs.writeFileSync(join(out, 'icon-192.png'), render(192, false));
fs.writeFileSync(join(out, 'icon-512.png'), render(512, false));
fs.writeFileSync(join(out, 'icon-maskable-512.png'), render(512, true));
console.log('icons written to', out);
