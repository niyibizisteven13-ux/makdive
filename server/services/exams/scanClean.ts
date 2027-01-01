import sharp from 'sharp';

/**
 * Makes a phone photo of an exam paper look like a proper scan, for the MARKED copy only (the stored original is never touched).
 *
 *  1. Uneven light: the paper's own brightness is estimated with ink removed (a grey "max filter" on a tiny copy), then every pixel is divided by it,
 *     so shadows, a darker corner or a lamp's glow disappear and the paper turns an even white. Colours are kept, so red pen and blue ink stay what they are.
 *  2. Contrast: the page's black and white points are stretched a little so faint pencil and thin pen become readable.
 *  3. Small photos: enlarged smoothly to a standard size, then sharpened in proportion to how much they were enlarged, so the page does not look soft.
 *  4. Every page ends at the same width, so a low-resolution photo and a high-resolution one look like the same product.
 *
 * Shape is never changed: no crop, no rotation, no warp. The marks are placed in the photo's own coordinates, so they must line up exactly.
 * Nothing the student wrote is redrawn or reinterpreted; the pixels are only made clearer.
 */
export interface CleanScan { jpeg: Buffer; width: number; height: number; changes: string[]; sourceWidth: number; sourceHeight: number }

const TARGET_WIDTH = 1700; const MAX_SIDE = 3200; const PAPER_WHITE = 240;

/** Rough brightness of the paper across the page, with the writing removed. */
async function paperLight(work: Buffer, w: number, h: number): Promise<{ data: Uint8Array; sw: number; sh: number }> {
  const sw = 64, sh = Math.max(8, Math.round((64 * h) / w));
  const small = await sharp(work, { raw: { width: w, height: h, channels: 3 } }).greyscale().resize(sw, sh, { kernel: 'cubic', fit: 'fill' }).raw().toBuffer();
  // A maximum over a neighbourhood ignores thin dark strokes and keeps the paper.
  const r = 3; const tmp = new Uint8Array(sw * sh), out = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { let m = 0; for (let k = Math.max(0, x - r); k <= Math.min(sw - 1, x + r); k++) if (small[y * sw + k] > m) m = small[y * sw + k]; tmp[y * sw + x] = m; }
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { let m = 0; for (let k = Math.max(0, y - r); k <= Math.min(sh - 1, y + r); k++) if (tmp[k * sw + x] > m) m = tmp[k * sw + x]; out[y * sw + x] = m; }
  return { data: out, sw, sh };
}

export type CleanLevel = 'off' | 'standard' | 'strong';

export async function cleanScan(input: Buffer, level: CleanLevel = 'standard'): Promise<CleanScan> {
  const changes: string[] = [];
  const base = sharp(input, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' });
  const meta = await base.clone().metadata(); const sw0 = meta.width ?? 0, sh0 = meta.height ?? 0;
  const orient = (meta.orientation ?? 1) >= 5 ? { w: sh0, h: sw0 } : { w: sw0, h: sh0 };
  let { w, h } = orient; if (!w || !h) throw new Error('unreadable image');
  const long = Math.max(w, h); let scale = 1;
  if (long > MAX_SIDE) { scale = MAX_SIDE / long; changes.push(`reduced from ${w}\u00d7${h}`); }
  w = Math.round(w * scale); h = Math.round(h * scale);
  const raw = await base.clone().resize(w, h, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  w = raw.info.width; h = raw.info.height; const px = raw.data;

  // 1. even the light
  const light = await paperLight(px, w, h);
  const bgr = await sharp(Buffer.from(light.data), { raw: { width: light.sw, height: light.sh, channels: 1 } }).resize(w, h, { kernel: 'cubic', fit: 'fill' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  const bg = bgr.data; const bc = bgr.info.channels; const pixels = w * h;
  let lo = 255, hi = 0, shade = 0;
  for (let i = 0; i < pixels; i++) { const v = bg[i * bc]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const uneven = hi > 0 ? (hi - lo) / hi : 0;
  const out = Buffer.allocUnsafe(px.length);
  for (let i = 0, j = 0; i < pixels; i++, j += 3) {
    const b = Math.max(60, bg[i * bc]); const gain = PAPER_WHITE / b;
    for (let c = 0; c < 3; c++) { const v = px[j + c] * gain; out[j + c] = v > 255 ? 255 : v; }
    shade += gain;
  }
  if (uneven > 0.08) changes.push(`removed uneven light and shadows (${Math.round(uneven * 100)}% variation)`); else changes.push('evened the paper tone');

  // 2-3. contrast, size, sharpness
  let img = sharp(out, { raw: { width: w, height: h, channels: 3 } });
  img = level === 'strong' ? img.normalise({ lower: 2, upper: 98 }).linear(1.06, -10) : img.normalise({ lower: 0.5, upper: 99.5 });
  changes.push('raised contrast so faint writing is readable');
  let tw = w, th = h; const factor = TARGET_WIDTH / w;
  if (w < TARGET_WIDTH) { tw = TARGET_WIDTH; th = Math.round(h * factor); img = img.resize(tw, th, { kernel: 'lanczos3', fit: 'fill' }); changes.push(`enlarged smoothly from ${w} to ${tw} px wide`); }
  const sigma = (factor > 1.6 ? 1.2 : factor > 1.15 ? 0.9 : 0.6) * (level === 'strong' ? 1.3 : 1);
  img = img.sharpen({ sigma, m1: 0.5, m2: factor > 1.3 ? 2.2 : 1.4 });
  const jpeg = await img.jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
  return { jpeg, width: tw, height: th, changes, sourceWidth: sw0, sourceHeight: sh0 };
}
