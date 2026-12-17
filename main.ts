// Night Shift Operator — retro-futuristic mission patch.
// Pure programmatic rasterizer: every shape below is drawn from geometric
// primitives into a supersampled framebuffer, box-downsampled to 1024x1024,
// and encoded as PNG with a hand-written encoder (CRC32 + zlib deflate).
// No embedded artwork, no external assets, fully deterministic.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SIZE = 1024; // final image edge, px
const SS = 3; // supersampling factor (render at 3072, downsample)
const W = SIZE * SS;

// ---- palette: limited mid-century screen-print set -------------------------
const NAVY_BG = [10, 15, 38]; // deep space ground
const NAVY = [16, 24, 64]; // patch field
const NAVY_DARK = [11, 17, 46]; // face mask / chest
const CREAM = [250, 238, 210];
const ORANGE = [232, 98, 36]; // burnt orange band
const ORANGE_DK = [205, 76, 26];
const AMBER = [247, 178, 44];
const TEAL = [24, 178, 170];
const TEAL_DK = [16, 140, 140];
const WHITE = [255, 252, 244];

// ---- framebuffer ------------------------------------------------------------
const buf = new Uint8Array(W * W * 3);
// Optional circular clip (in final-image coordinates); null = no clip.
let clip = null;

function setPx(x, y, c) {
  if (x < 0 || y < 0 || x >= W || y >= W) return;
  if (clip) {
    const dx = x / SS - clip[0];
    const dy = y / SS - clip[1];
    if (dx * dx + dy * dy > clip[2] * clip[2]) return;
  }
  const i = (y * W + x) * 3;
  buf[i] = c[0];
  buf[i + 1] = c[1];
  buf[i + 2] = c[2];
}

// Scan a bounding box (final-image coords) and paint pixels passing test(x, y),
// where x, y are final-image coordinates of the supersampled pixel centre.
function paint(x0, y0, x1, y1, c, test) {
  const sx0 = Math.max(0, Math.floor(x0 * SS));
  const sy0 = Math.max(0, Math.floor(y0 * SS));
  const sx1 = Math.min(W - 1, Math.ceil(x1 * SS));
  const sy1 = Math.min(W - 1, Math.ceil(y1 * SS));
  for (let y = sy0; y <= sy1; y++) {
    const fy = (y + 0.5) / SS;
    for (let x = sx0; x <= sx1; x++) {
      if (test((x + 0.5) / SS, fy)) setPx(x, y, c);
    }
  }
}

function fillAll(c) {
  for (let i = 0; i < W * W; i++) {
    buf[i * 3] = c[0];
    buf[i * 3 + 1] = c[1];
    buf[i * 3 + 2] = c[2];
  }
}

function circle(cx, cy, r, c) {
  paint(cx - r, cy - r, cx + r, cy + r, c, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  });
}

function ring(cx, cy, rOut, rIn, c) {
  paint(cx - rOut, cy - rOut, cx + rOut, cy + rOut, c, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const d2 = dx * dx + dy * dy;
    return d2 <= rOut * rOut && d2 >= rIn * rIn;
  });
}

// Annular sector between angles a0..a1 (degrees, 0 = east, +90 = south).
function sector(cx, cy, rOut, rIn, a0, a1, c) {
  paint(cx - rOut, cy - rOut, cx + rOut, cy + rOut, c, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 > rOut * rOut || d2 < rIn * rIn) return false;
    let a = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (a < a0) a += 360;
    return a >= a0 && a <= a1;
  });
}

function ellipse(cx, cy, rx, ry, c) {
  paint(cx - rx, cy - ry, cx + rx, cy + ry, c, (x, y) => {
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    return dx * dx + dy * dy <= 1;
  });
}

function rect(x0, y0, x1, y1, c) {
  paint(x0, y0, x1, y1, c, () => true);
}

function roundRect(x0, y0, x1, y1, r, c) {
  paint(x0, y0, x1, y1, c, (x, y) => {
    const qx = Math.max(x0 + r, Math.min(x1 - r, x));
    const qy = Math.max(y0 + r, Math.min(y1 - r, y));
    const dx = x - qx;
    const dy = y - qy;
    return dx * dx + dy * dy <= r * r;
  });
}

// Filled polygon, even-odd rule.
function poly(pts, c) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of pts) {
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
  }
  paint(x0, y0, x1, y1, c, (x, y) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1];
      const xj = pts[j][0], yj = pts[j][1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  });
}

function distSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : ((px - ax) * vx + (py - ay) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

// Thick line with round caps.
function line(ax, ay, bx, by, w, c) {
  const r = w / 2;
  paint(
    Math.min(ax, bx) - r, Math.min(ay, by) - r,
    Math.max(ax, bx) + r, Math.max(ay, by) + r, c,
    (x, y) => distSeg(x, y, ax, ay, bx, by) <= r,
  );
}

// Stroke along a polyline (round joints via overlapping segment caps).
function stroke(pts, w, c) {
  for (let i = 0; i + 1 < pts.length; i++) {
    line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], w, c);
  }
}

// Elliptical arc stroke. Angles in degrees over the ellipse parameter;
// rot rotates the whole ellipse (degrees). t0..t1 may exceed one turn.
function ellipseArc(cx, cy, rx, ry, rot, t0, t1, w, c) {
  const steps = Math.max(24, Math.ceil(Math.abs(t1 - t0) / 2));
  const cr = Math.cos((rot * Math.PI) / 180);
  const sr = Math.sin((rot * Math.PI) / 180);
  let prev = null;
  for (let i = 0; i <= steps; i++) {
    const t = ((t0 + ((t1 - t0) * i) / steps) * Math.PI) / 180;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    const p = [cx + ex * cr - ey * sr, cy + ex * sr + ey * cr];
    if (prev) line(prev[0], prev[1], p[0], p[1], w, c);
    prev = p;
  }
}

// Crescent: disc with an offset disc cut out (painted in the ground colour
// is wrong over other art, so test both discs in one pass).
function crescent(cx, cy, r, cutDx, cutDy, cutR, c) {
  paint(cx - r, cy - r, cx + r, cy + r, c, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    if (dx * dx + dy * dy > r * r) return false;
    const ex = x - (cx + cutDx);
    const ey = y - (cy + cutDy);
    return ex * ex + ey * ey >= cutR * cutR;
  });
}

// Four-point sparkle star.
function sparkle(cx, cy, r, c) {
  const k = r * 0.22;
  poly(
    [
      [cx, cy - r], [cx + k, cy - k], [cx + r, cy], [cx + k, cy + k],
      [cx, cy + r], [cx - k, cy + k], [cx - r, cy], [cx - k, cy - k],
    ],
    c,
  );
}

// Deterministic PRNG (mulberry32) for the starfield.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- hand-built stroke lettering -------------------------------------------
// Each glyph is a set of polylines in a unit box (x: 0..1 left->right,
// y: 0..1 top->bottom), drawn with a thick round-capped stroke so the
// lettering stays bold and crisp at patch size. Only the glyphs the patch
// needs are defined: NIGHT SHIFT / AUTONOMOUS OPERATOR / 03:00.
function arcPts(cx, cy, rx, ry, a0, a1, n) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

const GLYPHS = {
  A: [[[0, 1], [0.5, 0], [1, 1]], [[0.24, 0.64], [0.76, 0.64]]],
  E: [[[0.92, 0.02], [0.08, 0.02], [0.08, 0.98], [0.92, 0.98]], [[0.08, 0.5], [0.74, 0.5]]],
  F: [[[0.92, 0.02], [0.08, 0.02], [0.08, 1]], [[0.08, 0.48], [0.72, 0.48]]],
  G: [arcPts(0.52, 0.5, 0.46, 0.48, -48, -318, 30), [[0.96, 0.54], [0.6, 0.54]], [[0.96, 0.54], [0.96, 0.8]]],
  H: [[[0.06, 0], [0.06, 1]], [[0.94, 0], [0.94, 1]], [[0.06, 0.5], [0.94, 0.5]]],
  I: [[[0.5, 0.02], [0.5, 0.98]], [[0.16, 0.02], [0.84, 0.02]], [[0.16, 0.98], [0.84, 0.98]]],
  M: [[[0.04, 1], [0.04, 0], [0.5, 0.58], [0.96, 0], [0.96, 1]]],
  N: [[[0.06, 1], [0.06, 0], [0.94, 1], [0.94, 0]]],
  O: [arcPts(0.5, 0.5, 0.44, 0.48, 0, 360, 36)],
  P: [[[0.1, 1], [0.1, 0.02], [0.58, 0.02]], arcPts(0.58, 0.27, 0.34, 0.25, -90, 90, 18), [[0.58, 0.52], [0.1, 0.52]]],
  R: [[[0.1, 1], [0.1, 0.02], [0.58, 0.02]], arcPts(0.58, 0.27, 0.34, 0.25, -90, 90, 18), [[0.58, 0.52], [0.1, 0.52]], [[0.52, 0.52], [0.96, 1]]],
  S: [[
    [0.86, 0.16], [0.66, 0.03], [0.38, 0.02], [0.16, 0.14], [0.12, 0.32],
    [0.26, 0.46], [0.62, 0.56], [0.86, 0.66], [0.9, 0.84], [0.72, 0.98],
    [0.4, 1], [0.14, 0.86],
  ]],
  T: [[[0.02, 0.02], [0.98, 0.02]], [[0.5, 0.02], [0.5, 1]]],
  U: [[[0.06, 0], [0.06, 0.62]], arcPts(0.5, 0.62, 0.44, 0.38, 180, 0, 20), [[0.94, 0.62], [0.94, 0]]],
  "0": [arcPts(0.5, 0.5, 0.4, 0.48, 0, 360, 36)],
  "3": [arcPts(0.46, 0.26, 0.36, 0.24, -110, 95, 20), arcPts(0.46, 0.74, 0.4, 0.26, -95, 125, 20)],
  ":": [],
  " ": [],
};

// Draw one glyph centred at (cx, cy), cap-height h, rotated rotDeg.
// Glyph width is 0.78 * h; stroke weight scales with h.
function glyph(ch, cx, cy, h, rotDeg, c) {
  const wdt = h * 0.78;
  const weight = h * 0.21;
  const cr = Math.cos((rotDeg * Math.PI) / 180);
  const sr = Math.sin((rotDeg * Math.PI) / 180);
  const map = (p) => {
    const lx = (p[0] - 0.5) * wdt;
    const ly = (p[1] - 0.5) * h;
    return [cx + lx * cr - ly * sr, cy + lx * sr + ly * cr];
  };
  if (ch === ":") {
    for (const yy of [0.3, 0.72]) {
      const p = map([0.5, yy]);
      circle(p[0], p[1], weight * 0.62, c);
    }
    return;
  }
  for (const path of GLYPHS[ch] || []) {
    stroke(path.map(map), weight, c);
  }
}

// Straight centred text.
function text(str, cx, cy, h, tracking, c) {
  const adv = h * 0.78 + tracking;
  const total = adv * str.length - tracking;
  let x = cx - total / 2 + (h * 0.78) / 2;
  for (const ch of str) {
    glyph(ch, x, cy, h, 0, c);
    x += adv;
  }
}

// Curved text on a circle. Letters are placed evenly from a0 to a1 degrees
// (screen angles: 0 = east, +90 = south). flip=false: letter tops point
// outward (top band, read left->right as angle increases through -90).
// flip=true: letter tops point inward (bottom band, read left->right as
// angle decreases through +90).
function arcText(str, cx, cy, radius, a0, a1, h, flip, c) {
  const n = str.length;
  for (let i = 0; i < n; i++) {
    const a = n === 1 ? (a0 + a1) / 2 : a0 + ((a1 - a0) * i) / (n - 1);
    const rad = (a * Math.PI) / 180;
    const x = cx + radius * Math.cos(rad);
    const y = cy + radius * Math.sin(rad);
    glyph(str[i], x, y, h, flip ? a - 90 : a + 90, c);
  }
}

// ---- PNG encoder -------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let v = n;
    for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    table[n] = v;
  }
  return table;
})();

function crc32(data) {
  let v = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    v = CRC_TABLE[(v ^ data[i]) & 0xff] ^ (v >>> 8);
  }
  return (v ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// Box-downsample the supersampled buffer to SIZE x SIZE and encode as PNG.
function encodePng() {
  const raw = Buffer.alloc(SIZE * (1 + SIZE * 3));
  const area = SS * SS;
  for (let y = 0; y < SIZE; y++) {
    const rowOff = y * (1 + SIZE * 3);
    raw[rowOff] = 0; // filter: none
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy++) {
        let i = ((y * SS + dy) * W + x * SS) * 3;
        for (let dx = 0; dx < SS; dx++, i += 3) {
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
        }
      }
      const o = rowOff + 1 + x * 3;
      raw[o] = Math.round(r / area);
      raw[o + 1] = Math.round(g / area);
      raw[o + 2] = Math.round(b / area);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- the patch ---------------------------------------------------------------
const CX = 512;
const CY = 512;

function starfield(rand, count, rMax, colours) {
  for (let i = 0; i < count; i++) {
    const x = rand() * SIZE;
    const y = rand() * SIZE;
    const r = 0.8 + rand() * rMax;
    circle(x, y, r, colours[Math.floor(rand() * colours.length)]);
  }
}

function draw() {
  const rand = rng(0x03_00_17); // fixed seed: identical output every run

  // Space ground + faint stars (the patch covers the middle).
  fillAll(NAVY_BG);
  starfield(rand, 260, 1.7, [[120, 132, 178], [168, 178, 214], [226, 230, 244]]);

  // Patch shell: orange rim, cream stitch ring, dashed stitching.
  circle(CX, CY, 476, ORANGE_DK);
  circle(CX, CY, 465, CREAM);
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    const mx = CX + 448 * Math.cos(a);
    const my = CY + 448 * Math.sin(a);
    const tx = -Math.sin(a);
    const ty = Math.cos(a);
    line(mx - tx * 9, my - ty * 9, mx + tx * 9, my + ty * 9, 5, NAVY);
  }
  ring(CX, CY, 436, 431, AMBER);
  circle(CX, CY, 431, NAVY);

  // Lettering bands: burnt orange on top, cream below.
  sector(CX, CY, 431, 352, -172, -8, ORANGE);
  sector(CX, CY, 431, 352, 8, 172, CREAM);
  circle(CX, CY, 352, NAVY);
  ring(CX, CY, 356, 352, AMBER);

  // Sky inside the inner field, clipped to it.
  clip = [CX, CY, 350];
  for (let i = 0; i < 90; i++) {
    const a = rand() * Math.PI * 2;
    const rr = Math.sqrt(rand()) * 338;
    circle(CX + rr * Math.cos(a), CY + rr * Math.sin(a), 0.9 + rand() * 1.8,
      rand() < 0.3 ? [190, 200, 228] : [110, 124, 172]);
  }
  // Crescent moon, left.
  crescent(242, 528, 72, 40, -18, 63, AMBER);
  sparkle(150, 528, 17, ORANGE);
  sparkle(300, 300, 15, AMBER);
  sparkle(724, 292, 15, AMBER);
  sparkle(762, 540, 16, AMBER);
  sparkle(806, 512, 13, ORANGE);
  // Halftone dot rows low on both sides.
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 7; col++) {
      const y = 664 + row * 26;
      const off = row % 2 === 0 ? 0 : 13;
      circle(196 + off + col * 26, y, 4.2, TEAL_DK);
      circle(828 - off - col * 26, y, 4.2, TEAL_DK);
    }
  }
  // Orbit ring behind the owl.
  ellipseArc(CX, 545, 360, 110, -16, 0, 360, 11, TEAL);
  clip = null;

  // Ear tufts with sparkle tips.
  poly([[356, 398], [340, 262], [456, 334]], ORANGE);
  poly([[668, 398], [684, 262], [568, 334]], ORANGE);
  sparkle(340, 254, 17, AMBER);
  sparkle(684, 254, 17, AMBER);

  // Head: cream dome tapering to a chin.
  ellipse(CX, 512, 178, 205, CREAM);
  poly([[362, 540], [662, 540], [612, 716], [412, 716]], CREAM);

  // Headset band over the dome.
  ellipseArc(CX, 505, 196, 216, 0, 182, 358, 26, TEAL);

  // Forehead marker light.
  sparkle(CX, 350, 15, TEAL);
  circle(CX - 44, 350, 5, ORANGE);
  circle(CX + 44, 350, 5, ORANGE);

  // Face mask + orange brow chevron.
  poly([[406, 440], [512, 394], [618, 440], [624, 562], [512, 640], [400, 562]], NAVY_DARK);
  poly([[400, 466], [512, 400], [624, 466], [624, 512], [512, 452], [400, 512]], ORANGE);

  // Amber lens eyes.
  for (const ex of [452, 572]) {
    circle(ex, 532, 51, CREAM);
    circle(ex, 532, 41, AMBER);
    circle(ex, 532, 23, NAVY_DARK);
    circle(ex - 13, 517, 9, WHITE);
  }
  // Beak.
  poly([[512, 574], [541, 603], [512, 638], [483, 603]], ORANGE);
  // Cheek vents.
  for (let i = 0; i < 3; i++) {
    line(374, 588 + i * 20, 406, 588 + i * 20, 7, TEAL);
    line(618, 588 + i * 20, 650, 588 + i * 20, 7, TEAL);
  }
  // Headset ear cups.
  roundRect(298, 476, 352, 564, 25, ORANGE_DK);
  roundRect(672, 476, 726, 564, 25, ORANGE_DK);
  ellipse(325, 520, 11, 21, CREAM);
  ellipse(699, 520, 11, 21, CREAM);

  // Chest console panel with moon dial.
  poly([[408, 686], [616, 686], [642, 840], [382, 840]], ORANGE);
  poly([[430, 706], [594, 706], [614, 822], [410, 822]], NAVY_DARK);
  crescent(512, 756, 43, 21, -9, 37, CREAM);
  sparkle(512, 814, 12, TEAL);

  // Teal wings with navy slashes.
  poly([[410, 668], [354, 704], [370, 844], [426, 854], [422, 728]], TEAL);
  poly([[614, 668], [670, 704], [654, 844], [598, 854], [602, 728]], TEAL);
  line(386, 756, 414, 726, 9, NAVY_DARK);
  line(392, 800, 420, 770, 9, NAVY_DARK);
  line(638, 756, 610, 726, 9, NAVY_DARK);
  line(632, 800, 604, 770, 9, NAVY_DARK);

  // Orbit ring passing in front of the owl, plus its planet.
  ellipseArc(CX, 545, 360, 110, -16, 22, 158, 11, TEAL);
  circle(832, 418, 25, AMBER);
  line(798, 430, 866, 406, 6, CREAM);
  circle(832, 418, 10, ORANGE_DK);

  // Console bar with the shift clock.
  roundRect(402, 816, 622, 858, 21, AMBER);
  circle(430, 837, 10, ORANGE_DK);
  circle(594, 837, 10, TEAL);
  text("03:00", CX, 838, 31, 2, NAVY_DARK);

  // Curved lettering on the bands.
  arcText("NIGHT SHIFT", CX, CY, 391, -157, -23, 70, false, CREAM);
  arcText("AUTONOMOUS OPERATOR", CX, CY, 391, 158, 22, 52, true, NAVY);
}

draw();
const png = encodePng();
const out = process.env.ENTRY_OUT || "/output/entry.png";
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);
