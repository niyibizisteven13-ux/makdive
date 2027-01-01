import sharp from 'sharp';

/**
 * Enhancement for photographed exam pages. The rule: make what is there easier to see, never add or take away writing.
 * Every mode works on the whole page with smooth, position-independent corrections (lighting, contrast, sharpness); nothing is redrawn, filled in or thresholded
 * away, except Black and white, which is a threshold by design and is tuned low so faint pencil stays. The untouched photo is always kept elsewhere.
 */
export type EnhanceMode = 'original' | 'document' | 'handwriting' | 'bw' | 'colour';
export const ENHANCE_MODES: EnhanceMode[] = ['original', 'document', 'handwriting', 'bw', 'colour'];
export interface EnhanceResult { jpeg: Buffer; width: number; height: number; applied: string[]; stats: { paperLevel: number; shadowSpread: number; glarePercent: number; contrast: number } }

const MAX_SIDE = 3000;

/** Paper brightness at every point: the local brightest level (ink is removed by a max filter), smoothed, so shadows are followed and writing is not. */
function paperField(lum: Uint8Array, w: number, h: number): { grid: Float32Array; gw: number; gh: number; cell: number } {
  const cell = Math.max(8, Math.round(Math.max(w, h) / 90)); const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell); const g = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) { // a high percentile of each cell: the paper, not the ink
    const vals: number[] = []; for (let y = gy * cell; y < Math.min(h, (gy + 1) * cell); y += 2) for (let x = gx * cell; x < Math.min(w, (gx + 1) * cell); x += 2) vals.push(lum[y * w + x]); vals.sort((a, b) => a - b); g[gy * gw + gx] = vals[Math.floor(vals.length * 0.85)] ?? 200; }
  // a cell that is all writing (a dense block) is darker than its paper: take the brightest of its 5x5 neighbourhood, then smooth
  const d = new Float32Array(g.length); for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let m = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) m = Math.max(m, g[yy * gw + xx]); } d[y * gw + x] = m; }
  const s = new Float32Array(g.length); for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let t = 0, n = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) { t += d[yy * gw + xx]; n++; } } s[y * gw + x] = t / n; }
  return { grid: s, gw, gh, cell };
}
const at = (f: ReturnType<typeof paperField>, x: number, y: number) => { // bilinear
  const fx = Math.min(f.gw - 1.001, Math.max(0, x / f.cell - 0.5)), fy = Math.min(f.gh - 1.001, Math.max(0, y / f.cell - 0.5)); const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const v = (xx: number, yy: number) => f.grid[yy * f.gw + xx]; return (v(x0, y0) * (1 - tx) + v(x0 + 1, y0) * tx) * (1 - ty) + (v(x0, y0 + 1) * (1 - tx) + v(x0 + 1, y0 + 1) * tx) * ty;
};

/** Which pixels are writing: clearly darker than the paper around them, so a shadow across the page is not mistaken for ink. */
export function inkMask(lum: Uint8Array, w: number, h: number, ratio = 0.8): Uint8Array {
  const f = paperField(lum, w, h); const m = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m[y * w + x] = lum[y * w + x] < at(f, x, y) * ratio ? 1 : 0; return m;
}

export async function enhancePage(input: Buffer, mode: EnhanceMode): Promise<EnhanceResult> {
  const base = sharp(input, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
  const { data, info } = await base.removeAlpha().raw().toBuffer({ resolveWithObject: true }); const w = info.width, h = info.height; const px = new Uint8Array(data.buffer, data.byteOffset, data.length);
  const lum = new Uint8Array(w * h); for (let i = 0; i < lum.length; i++) lum[i] = (px[i * 3] * 77 + px[i * 3 + 1] * 150 + px[i * 3 + 2] * 29) >> 8;
  const field = paperField(lum, w, h); let lo = 255, hi = 0; for (const v of field.grid) { if (v < lo) lo = v; if (v > hi) hi = v; }
  let glare = 0; for (let i = 0; i < lum.length; i += 7) if (lum[i] >= 252) glare++; const sorted = Array.from(lum.filter((_, i) => i % 11 === 0)).sort((a, b) => a - b); const p = (q: number) => sorted[Math.floor(sorted.length * q)] ?? 0;
  const stats = { paperLevel: Math.round(hi), shadowSpread: Math.round(((hi - lo) / Math.max(1, hi)) * 100) / 100, glarePercent: Math.round((glare * 7 * 1000) / lum.length) / 10, contrast: Math.round(((hi - p(0.002)) / Math.max(1, hi)) * 100) / 100 };
  if (mode === 'original') return { jpeg: await sharp(Buffer.from(px), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toBuffer(), width: w, height: h, applied: ['No change (only resized if very large).'], stats };
  const applied: string[] = []; const target = 247;
  // 1. Even out the lighting: every pixel is scaled by how much darker its paper is than the brightest paper. Ink keeps its ratio to paper, so it is not lightened away.
  const out = Buffer.alloc(px.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 3; const gain = Math.min(3, Math.max(1, target / Math.max(40, at(field, x, y)))); out[i] = Math.min(255, px[i] * gain); out[i + 1] = Math.min(255, px[i + 1] * gain); out[i + 2] = Math.min(255, px[i + 2] * gain); }
  applied.push(stats.shadowSpread > 0.08 ? `Evened out the lighting (shadow spread ${Math.round(stats.shadowSpread * 100)}%).` : 'Lighting was already even.');
  let img = sharp(out, { raw: { width: w, height: h, channels: 3 } });
  if (mode === 'document') { img = img.linear(1.08, -10).sharpen({ sigma: 0.8, m1: 0.5, m2: 1.2 }); applied.push('Gentle contrast and sharpening.'); }
  else if (mode === 'handwriting') { img = img.clahe({ width: Math.max(8, Math.round(w / 64)), height: Math.max(8, Math.round(h / 64)), maxSlope: 3 }).linear(1.12, -14).sharpen({ sigma: 1.0, m1: 0.6, m2: 1.6 }); applied.push('Local contrast lifted so faint pencil and light ink stand out; sharpened.'); }
  else if (mode === 'colour') { img = img.modulate({ saturation: 1.08 }).linear(1.06, -8).sharpen({ sigma: 0.7, m1: 0.4, m2: 1.0 }); applied.push('Colours kept (slightly richer); gentle contrast and sharpening.'); }
  else if (mode === 'bw') {
    // Black and white: a pixel is ink when it is clearly darker than the paper around it. The bar is low (8% darker) so faint pencil is kept rather than lost.
    const lum2 = await img.clone().greyscale().raw().toBuffer(); const f2 = paperField(new Uint8Array(lum2.buffer, lum2.byteOffset, lum2.length), w, h); const bw = Buffer.alloc(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = lum2[y * w + x]; bw[y * w + x] = v < at(f2, x, y) * 0.92 ? 0 : 255; }
    applied.push('Converted to black and white: anything at least 8% darker than the paper around it is kept as ink.');
    return { jpeg: await sharp(bw, { raw: { width: w, height: h, channels: 1 } }).jpeg({ quality: 90 }).toBuffer(), width: w, height: h, applied, stats };
  }
  return { jpeg: await img.jpeg({ quality: 90, mozjpeg: true }).toBuffer(), width: w, height: h, applied, stats };
}
