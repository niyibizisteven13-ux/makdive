import sharp from 'sharp';
import { inkMask } from '../scan/enhance.js';

/**
 * Finds where the writing is on a page, without any AI: the rows of ink. Printed rules, margin lines and scanner borders are not writing, so they are removed first.
 * Used when an AI app reads the page (it can read the words, but its own idea of where they are is only approximate): Makdive supplies exact boxes from the ink,
 * the AI supplies the words. The detection is deterministic, so the same page always gives the same line numbers.
 */
export interface InkLine { id: string; box: { x0: number; y0: number; x1: number; y1: number } }
export interface InkLines { width: number; height: number; lines: InkLine[]; notes: string[] }

const WORK = 900;

export async function detectInkLines(image: Buffer): Promise<InkLines> {
  const meta = await sharp(image, { limitInputPixels: 120_000_000 }).rotate().metadata(); const ow = meta.width ?? 0, oh = meta.height ?? 0; if (!ow || !oh) return { width: 0, height: 0, lines: [], notes: ['The page image could not be opened.'] };
  const w = Math.min(WORK, ow), h = Math.max(1, Math.round((oh * w) / ow));
  const raw = await sharp(image, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).greyscale().resize(w, h, { fit: 'fill' }).raw().toBuffer();
  const gray = new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
  // Ink is whatever is clearly darker than the paper around it (so faint pencil counts, and a shadow across the page does not).
  const rel = inkMask(gray, w, h, 0.8); const ink = new Uint8Array(w * h); for (let i = 0; i < ink.length; i++) ink[i] = rel[i];
  const notes: string[] = [];
  // Scanner borders and page edges.
  const edge = Math.round(Math.min(w, h) * 0.012); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < edge || y < edge || x >= w - edge || y >= h - edge) ink[y * w + x] = 0;
  // Printed rules: a row whose ink forms a very long unbroken run is a ruled line, not writing. Same for long vertical margin lines.
  // Both kinds are found on the untouched mask first (clearing one would break the runs of the other), then cleared.
  // A printed rule is a very long unbroken run of ink. Only those runs are erased (a few rows thick, to take the soft edge of the line with them), so handwriting that
  // crosses or sits on a ruled line keeps its ink everywhere else on that row.
  const runsR: Array<[number, number, number]> = [], runsC: Array<[number, number, number]> = [];
  for (let x = 0; x < w; x++) { let y = 0; while (y < h) { if (!ink[y * w + x]) { y++; continue; } let e = y; while (e < h && ink[e * w + x]) e++; if (e - y > h * 0.35) runsC.push([x, y, e]); y = e; } }
  // A margin line crossing a ruled line must not cut the ruled line into pieces too short to be recognised: measure the horizontal runs with the margin columns counted as ink.
  const bridged = new Uint8Array(ink); for (const [x, y0, y1] of runsC) for (let y = y0; y < y1; y++) { bridged[y * w + x] = 1; if (x + 1 < w) bridged[y * w + x + 1] = 1; if (x > 0) bridged[y * w + x - 1] = 1; }
  for (let y = 0; y < h; y++) { let x = 0; while (x < w) { if (!bridged[y * w + x]) { x++; continue; } let e = x; while (e < w && bridged[y * w + e]) e++; if (e - x > w * 0.3) runsR.push([y, x, e]); x = e; } }
  for (const [y, x0, x1] of runsR) for (let dy = -5; dy <= 5; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let x = Math.max(0, x0 - 2); x < Math.min(w, x1 + 2); x++) ink[yy * w + x] = 0; }
  for (const [x, y0, y1] of runsC) for (let dx = -6; dx <= 6; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; for (let y = Math.max(0, y0 - 2); y < Math.min(h, y1 + 2); y++) ink[y * w + xx] = 0; }
  const ruleBand = new Uint8Array(h); for (const [y] of runsR) for (let dy = -5; dy <= 5; dy++) if (y + dy >= 0 && y + dy < h) ruleBand[y + dy] = 1;
  const rules = new Set(runsR.map((r) => r[0])).size, vrules = new Set(runsC.map((r) => r[0])).size;
  if (rules) notes.push(`Ignored ${rules} row(s) of printed rules.`); if (vrules) notes.push(`Ignored ${vrules} column(s) of printed margin lines.`);
  // Rows of ink, lightly smoothed, then grouped into lines.
  const rowInk = new Float32Array(h); for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x++) n += ink[y * w + x]; rowInk[y] = n; }
  const sm = new Float32Array(h); for (let y = 0; y < h; y++) { let s = 0, c = 0; for (let d = -1; d <= 1; d++) { const yy = y + d; if (yy >= 0 && yy < h) { s += rowInk[yy]; c++; } } sm[y] = s / c; }
  const on = Math.max(2, w * 0.004); const bands: Array<{ y0: number; y1: number }> = []; let start = -1, gap = 0;
  for (let y = 0; y <= h; y++) { const hit = y < h && sm[y] >= on; if (hit) { if (start < 0) start = y; gap = 0; } else if (start >= 0) { gap++; if (gap > 2 || y === h) { bands.push({ y0: start, y1: y - gap }); start = -1; gap = 0; } } }
  // Tall symbols (fractions, brackets) split a line in two: join bands that sit closer together than half a typical line.
  const heights = bands.map((b) => b.y1 - b.y0 + 1).sort((a, b) => a - b); const typical = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
  const merged: typeof bands = []; for (const b of bands) { const last = merged[merged.length - 1]; const sliver = !!last && Math.min(last.y1 - last.y0, b.y1 - b.y0) < 0.6 * Math.max(last.y1 - last.y0, b.y1 - b.y0);
    const gapIsRule = !!last && sliver && b.y0 - last.y1 <= 13 && Array.from({ length: Math.max(0, b.y0 - last.y1 - 1) }, (_, k) => ruleBand[last.y1 + 1 + k]).every(Boolean); // writing crossed by a printed line is still one row
    if (last && (gapIsRule || b.y0 - last.y1 <= Math.max(2, typical * 0.15)) && b.y1 - last.y0 <= typical * 2.2) last.y1 = b.y1; else merged.push({ ...b }); }
  const lines: InkLine[] = [];
  for (const b of merged) {
    if (b.y1 - b.y0 + 1 < Math.max(6, h * 0.0045)) continue;
    const cols = new Uint32Array(w); let total = 0; for (let y = b.y0; y <= b.y1; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) { cols[x]++; total++; }
    if (total < 30) continue; let acc = 0, x0 = 0, x1 = w - 1; const cut = total * 0.004; for (let x = 0; x < w; x++) { acc += cols[x]; if (acc > cut) { x0 = x; break; } } acc = 0; for (let x = w - 1; x >= 0; x--) { acc += cols[x]; if (acc > cut) { x1 = x; break; } }
    if (x1 - x0 < 6) continue; const pad = 0.002;
    lines.push({ id: '', box: { x0: Math.max(0, x0 / w - pad), y0: Math.max(0, b.y0 / h - pad), x1: Math.min(1, (x1 + 1) / w + pad), y1: Math.min(1, (b.y1 + 1) / h + pad) } });
  }
  if (lines.length > 150) notes.push(`Only the first 150 of ${lines.length} rows of writing are listed.`);
  const out = lines.slice(0, 150).map((l, i) => ({ ...l, id: `L${i + 1}` }));
  if (!out.length) notes.push('No writing was found on this page (it may be blank).');
  return { width: ow, height: oh, lines: out, notes };
}

/** A 3x5 pixel font for the digits, so the numbered picture needs no installed font. */
const DIGITS: Record<string, string[]> = { '0': ['111', '101', '101', '101', '111'], '1': ['010', '110', '010', '010', '111'], '2': ['111', '001', '111', '100', '111'], '3': ['111', '001', '111', '001', '111'], '4': ['101', '101', '111', '001', '001'], '5': ['111', '100', '111', '001', '111'], '6': ['111', '100', '111', '101', '111'], '7': ['111', '001', '010', '010', '010'], '8': ['111', '101', '111', '101', '111'], '9': ['111', '101', '111', '001', '111'], L: ['100', '100', '100', '100', '111'] };

/** The page with each detected row outlined and numbered at its left edge, so an AI app can say "L7 is question 2". The writing itself is not covered. */
export async function numberedPage(image: Buffer, d: InkLines, maxSide = 1800): Promise<Buffer> {
  const base = sharp(image, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });
  const { data, info } = await base.removeAlpha().raw().toBuffer({ resolveWithObject: true }); const W = info.width, H = info.height; const px = Buffer.from(data);
  const set = (x: number, y: number, c: [number, number, number]) => { if (x < 0 || y < 0 || x >= W || y >= H) return; const o = (y * W + x) * 3; px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; };
  const scale = Math.max(2, Math.round(W / 420)); const orange: [number, number, number] = [255, 110, 0]; const white: [number, number, number] = [255, 255, 255];
  for (const l of d.lines) {
    const x0 = Math.round(l.box.x0 * W), x1 = Math.round(l.box.x1 * W), y0 = Math.round(l.box.y0 * H), y1 = Math.round(l.box.y1 * H);
    for (let x = x0; x <= x1; x++) { set(x, y0, orange); set(x, y0 - 1, orange); set(x, y1, orange); set(x, y1 + 1, orange); } for (let y = y0; y <= y1; y++) { set(x0, y, orange); set(x0 - 1, y, orange); set(x1, y, orange); set(x1 + 1, y, orange); }
    const label = l.id; const tw = label.length * 4 * scale + scale, th = 6 * scale; const tx = Math.max(0, x0 - tw - 2), ty = Math.max(0, Math.min(H - th, Math.round((y0 + y1) / 2 - th / 2)));
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) set(tx + x, ty + y, orange);
    label.split('').forEach((ch, i) => { const g = DIGITS[ch]; if (!g) return; for (let gy = 0; gy < 5; gy++) for (let gx = 0; gx < 3; gx++) if (g[gy][gx] === '1') for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) set(tx + scale + i * 4 * scale + gx * scale + sx, ty + scale / 2 + gy * scale + sy, white); });
  }
  return sharp(px, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
}
