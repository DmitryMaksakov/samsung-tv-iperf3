#!/usr/bin/env node
/*
 * Generates app/icon.png (512x512) with no image-library dependency, so the
 * icon is reproducible from source rather than being an opaque binary blob.
 *
 * Motif: four rising bars — reads as "speed test" at launcher size.
 */
'use strict';

const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const SIZE = 512;
const BG = [12, 17, 22];
const ACCENT = [79, 209, 165];
const DIM = [43, 53, 64];
const RADIUS = 96;

const px = Buffer.alloc(SIZE * SIZE * 4);

function set(x, y, [r, g, b], a = 255) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  // Source-over blend so anti-aliased edges sit on the background properly.
  const src = a / 255;
  px[i] = Math.round(r * src + px[i] * (1 - src));
  px[i + 1] = Math.round(g * src + px[i + 1] * (1 - src));
  px[i + 2] = Math.round(b * src + px[i + 2] * (1 - src));
  px[i + 3] = Math.max(px[i + 3], a);
}

// Rounded-square background with anti-aliased corners.
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const cx = Math.min(x, SIZE - 1 - x);
    const cy = Math.min(y, SIZE - 1 - y);
    let a = 255;
    if (cx < RADIUS && cy < RADIUS) {
      const d = Math.hypot(RADIUS - cx, RADIUS - cy);
      a = d <= RADIUS - 1 ? 255 : d >= RADIUS + 1 ? 0 : Math.round((RADIUS + 1 - d) * 127.5);
    }
    if (a > 0) set(x, y, BG, a);
  }
}

// Four bars of increasing height; the tallest carries the accent colour.
const bars = 4;
const gap = 26;
const marginX = 96;
const barW = Math.floor((SIZE - marginX * 2 - gap * (bars - 1)) / bars);
const baseY = SIZE - 128;
const heights = [86, 150, 214, 278];
const br = 10; // bar corner radius

for (let b = 0; b < bars; b++) {
  const x0 = marginX + b * (barW + gap);
  const h = heights[b];
  const y0 = baseY - h;
  const colour = b === bars - 1 ? ACCENT : DIM;
  // Fade the dim bars up toward the accent one.
  const alpha = b === bars - 1 ? 255 : 150 + b * 30;
  for (let y = y0; y < baseY; y++) {
    for (let x = x0; x < x0 + barW; x++) {
      const dx = Math.min(x - x0, x0 + barW - 1 - x);
      const dy = Math.min(y - y0, baseY - 1 - y);
      let a = alpha;
      if (dx < br && dy < br) {
        const d = Math.hypot(br - dx, br - dy);
        if (d > br) a = 0;
      }
      if (a > 0) set(x, y, colour, a);
    }
  }
}

// ---- PNG encoding -------------------------------------------------------

const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // truecolour with alpha
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

// Each scanline is prefixed with its filter type (0 = none).
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0))
]);

const out = path.join(__dirname, '..', 'app', 'icon.png');
fs.writeFileSync(out, png);
console.log(`wrote ${out}  (${SIZE}x${SIZE}, ${(png.length / 1024).toFixed(1)} KB)`);
