#!/usr/bin/env node
/*
 * Regenerates extension/icons/icon{16,32,48,128}.png with zero dependencies
 * (Node's built-in zlib writes the PNG). Works the same on macOS and Windows:
 *
 *   node scripts/make-icons.js
 *
 * Design: an indigo rounded square with a white "focus target" (ring + dot).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'extension', 'icons');
const BG = [79, 70, 229]; // #4f46e5
const FG = [255, 255, 255];
const SS = 4; // supersampling factor for anti-aliasing

function coverage(size, x, y) {
  // Returns [bgAlpha, fgAlpha] in 0..1 for pixel (x, y), averaged over SS*SS samples.
  let bg = 0, fg = 0;
  const r = size * 0.22; // corner radius
  const c = size / 2;
  for (let sy = 0; sy < SS; sy++) {
    for (let sx = 0; sx < SS; sx++) {
      const px = x + (sx + 0.5) / SS;
      const py = y + (sy + 0.5) / SS;
      // Rounded-rect test
      const dx = Math.max(r - px, px - (size - r), 0);
      const dy = Math.max(r - py, py - (size - r), 0);
      if (dx * dx + dy * dy > r * r) continue;
      bg++;
      const d = Math.hypot(px - c, py - c);
      const ringOuter = size * 0.34, ringInner = size * 0.24, dot = size * 0.11;
      if ((d <= ringOuter && d >= ringInner) || d <= dot) fg++;
    }
  }
  const n = SS * SS;
  return [bg / n, fg / n];
}

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const [a, f] = coverage(size, x, y);
      const mix = a ? f / a : 0;
      for (let i = 0; i < 3; i++) raw[o++] = Math.round(BG[i] * (1 - mix) + FG[i] * mix);
      raw[o++] = Math.round(a * 255);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return c ^ 0xffffffff;
}

fs.mkdirSync(OUT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(OUT, `icon${size}.png`), png(size));
  console.log(`wrote icons/icon${size}.png`);
}
