// Generates .claude-plugin/icon.png (512x512): a petrol-blue rounded square with an emerald "pulse" line.
// Pure Node (zlib + hand-rolled PNG), no dependencies. Run: node scripts/make-icon.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const N = 512;
const BG = [0x24, 0x3b, 0x53];   // structural petrol blue (--nav)
const FG = [0x10, 0xb9, 0x81];   // emerald accent
const RADIUS = 104;
const STROKE = 30;               // line width

// Pulse line, in a 512 grid: flat, one spike up, one dip, a small bump, flat.
const PTS = [[72, 280], [170, 280], [214, 166], [272, 388], [326, 238], [356, 280], [440, 280]];

/** Signed distance to a rounded square centred in the canvas (negative inside). */
function sdRoundRect(x, y) {
  const h = N / 2 - 2 - RADIUS;
  const qx = Math.abs(x - N / 2) - h, qy = Math.abs(y - N / 2) - h;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - RADIUS;
}
function distSeg(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
const cover = d => Math.max(0, Math.min(1, 0.5 - d)); // 1px anti-aliasing ramp

const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0; // filter: none
  for (let x = 0; x < N; x++) {
    const px = x + 0.5, py = y + 0.5;
    const shape = cover(sdRoundRect(px, py));
    let line = 0;
    for (let i = 0; i < PTS.length - 1; i++) line = Math.max(line, cover(distSeg(px, py, PTS[i], PTS[i + 1]) - STROKE / 2));
    const o = y * (N * 4 + 1) + 1 + x * 4;
    for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] * (1 - line) + FG[c] * line);
    raw[o + 3] = Math.round(255 * shape);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);

const out = join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'icon.png');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes, ${N}x${N})`);
