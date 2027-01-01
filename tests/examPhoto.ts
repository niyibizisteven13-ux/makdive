import sharp from 'sharp';
import { homography } from '../server/services/documents/perspective.ts';

/** MADE-UP exam page with known strokes, so tests can measure what enhancement keeps. Colour, with pencil, ink, coloured ink, a tiny mark near the edge and a crossed-out line. */
export interface Stroke { name: string; x0: number; y0: number; x1: number; y1: number; rgb: [number, number, number] }
export const PW = 900, PH = 1270;
export const STROKES: Stroke[] = [
  { name: 'ink', x0: 120, y0: 200, x1: 700, y1: 214, rgb: [25, 25, 35] },
  { name: 'pencil', x0: 120, y0: 300, x1: 650, y1: 312, rgb: [170, 170, 172] },
  { name: 'faint-pencil', x0: 120, y0: 400, x1: 600, y1: 410, rgb: [188, 188, 190] },
  { name: 'blue', x0: 120, y0: 500, x1: 640, y1: 513, rgb: [30, 55, 175] },
  { name: 'red', x0: 120, y0: 600, x1: 560, y1: 612, rgb: [195, 35, 35] },
  { name: 'edge-mark', x0: 10, y0: 700, x1: 24, y1: 712, rgb: [40, 40, 50] },
  { name: 'fraction-bar', x0: 300, y0: 800, x1: 420, y1: 805, rgb: [30, 30, 40] },
  { name: 'crossed-out', x0: 120, y0: 900, x1: 520, y1: 912, rgb: [50, 50, 60] },
];
export async function examPage(opts: { shadow?: boolean; paper?: [number, number, number] } = {}) {
  const paper = opts.paper ?? [238, 236, 228]; const buf = Buffer.alloc(PW * PH * 3); for (let i = 0; i < PW * PH; i++) { buf[i * 3] = paper[0]; buf[i * 3 + 1] = paper[1]; buf[i * 3 + 2] = paper[2]; }
  const set = (x: number, y: number, c: [number, number, number]) => { if (x >= 0 && y >= 0 && x < PW && y < PH) { const o = (y * PW + x) * 3; buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; } };
  for (const s of STROKES) for (let y = s.y0; y < s.y1; y++) for (let x = s.x0; x < s.x1; x++) { if ((s.name === 'crossed-out' && x % 19 > 15) || (s.name !== 'edge-mark' && s.name !== 'fraction-bar' && x % 31 > 26)) continue; set(x, y, s.rgb); }
  // a cross-out line through the crossed-out writing
  for (let x = 120; x < 520; x++) { const y = 900 + Math.round((x - 120) * 0.02); set(x, y, [20, 20, 30]); set(x, y + 1, [20, 20, 30]); }
  if (opts.shadow) for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) { const f = 1 - 0.42 * Math.max(0, 1 - x / (PW * 0.75)) ; const o = (y * PW + x) * 3; buf[o] *= f; buf[o + 1] *= f; buf[o + 2] *= f; }
  return { raw: buf, jpeg: await sharp(buf, { raw: { width: PW, height: PH, channels: 3 } }).jpeg({ quality: 94 }).toBuffer() };
}
/** Photographs that page at an angle onto a desk. */
export async function photographed(page: Buffer, quad: Array<{ x: number; y: number }>, CW = 1400, CH = 1800, desk: [number, number, number] = [50, 45, 40]) {
  const src = await sharp(page).removeAlpha().raw().toBuffer(); const Hm = homography(quad, [{ x: 0, y: 0 }, { x: PW - 1, y: 0 }, { x: PW - 1, y: PH - 1 }, { x: 0, y: PH - 1 }])!; const out = Buffer.alloc(CW * CH * 3); for (let i = 0; i < CW * CH; i++) { out[i * 3] = desk[0]; out[i * 3 + 1] = desk[1]; out[i * 3 + 2] = desk[2]; }
  for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) { const d = Hm[6] * x + Hm[7] * y + 1; const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / d, v = (Hm[3] * x + Hm[4] * y + Hm[5]) / d; if (u >= 0 && v >= 0 && u < PW - 1 && v < PH - 1) { const si = (Math.round(v) * PW + Math.round(u)) * 3, o = (y * CW + x) * 3; out[o] = src[si]; out[o + 1] = src[si + 1]; out[o + 2] = src[si + 2]; } }
  return sharp(out, { raw: { width: CW, height: CH, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}
/** Darkness of each pixel relative to the paper around it (0 = paper, 1 = black), so tests can ask "is this still ink?" whatever the lighting. */
export async function relativeInk(image: Buffer, w = PW, h = PH) {
  const g = await sharp(image).resize(w, h, { fit: 'fill' }).greyscale().raw().toBuffer(); const out = new Float32Array(w * h); const R = 25;
  // paper level = 90th percentile of a coarse window around the pixel
  const cell = 25, gw = Math.ceil(w / cell), gh = Math.ceil(h / cell); const paper = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) { const v: number[] = []; for (let y = Math.max(0, gy * cell - R); y < Math.min(h, (gy + 1) * cell + R); y += 3) for (let x = Math.max(0, gx * cell - R); x < Math.min(w, (gx + 1) * cell + R); x += 3) v.push(g[y * w + x]); v.sort((a, b) => a - b); paper[gy * gw + gx] = v[Math.floor(v.length * 0.9)]; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = paper[Math.floor(y / cell) * gw + Math.floor(x / cell)]; out[y * w + x] = Math.max(0, (p - g[y * w + x]) / Math.max(30, p)); }
  return out;
}
