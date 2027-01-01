import sharp from 'sharp';
import { edgeSharpness } from '../documents/preprocess.js';
import { inkMask } from './enhance.js';
import type { PhotoState } from '../documents/perspective.js';

/** What is wrong with a scanned page, in words a lecturer can act on. Warnings only: the lecturer decides whether to retake. Difficult handwriting is never a reason to reject a page. */
export type QualityCode = 'blurry' | 'low_resolution' | 'cropped_edges' | 'missing_corners' | 'shadow' | 'glare' | 'poor_light' | 'steep_perspective' | 'duplicate' | 'blank';
export interface QualityIssue { code: QualityCode; severity: 'warn' | 'info'; message: string }
export interface QualityInput { state: PhotoState; measures?: { edgeRatio: number; worstAngleError: number }; stats: { paperLevel: number; shadowSpread: number; glarePercent: number; contrast: number }; note?: string }

export async function assessPage(page: Buffer, q: QualityInput): Promise<{ issues: QualityIssue[]; facts: { width: number; height: number; approxDpi: number; sharpness: number; inkPercent: number } }> {
  const issues: QualityIssue[] = []; const meta = await sharp(page).metadata(); const w = meta.width ?? 0, h = meta.height ?? 0; const long = Math.max(w, h);
  const sharpness = await edgeSharpness(page).catch(() => 1); const approxDpi = Math.round(long / 11.7);
  // Ink share and ink near the edge, on a small copy.
  const sm = await sharp(page).greyscale().resize({ width: 400, height: 400, fit: 'inside' }).raw().toBuffer({ resolveWithObject: true }); const sw = sm.info.width, sh = sm.info.height; const g = new Uint8Array(sm.data.buffer, sm.data.byteOffset, sm.data.length);
  const mask = inkMask(g, sw, sh, 0.8); let ink = 0, band = 0, bandInk = 0; const e = Math.max(2, Math.round(Math.min(sw, sh) * 0.012));
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { const isInk = mask[y * sw + x] === 1; if (isInk) ink++; if (x < e || y < e || x >= sw - e || y >= sh - e) { band++; if (isInk) bandInk++; } }
  const inkPercent = Math.round((ink * 1000) / (sw * sh)) / 10;
  if (q.state === 'unsure') issues.push({ code: 'missing_corners', severity: 'warn', message: q.note ?? 'The edges of the sheet could not be found with confidence. Retake the photo or adjust the corners.' });
  if (sharpness < 0.45) issues.push({ code: 'blurry', severity: 'warn', message: 'The writing looks blurred. Hold the phone steady and retake if you cannot read it yourself.' });
  if (approxDpi < 150 || Math.min(w, h) < 900) issues.push({ code: 'low_resolution', severity: 'warn', message: `The page is only about ${approxDpi} dpi (${w} x ${h}). Small writing may not be readable: take the photo closer or at full camera size.` });
  if (band && bandInk / band > 0.03) issues.push({ code: 'cropped_edges', severity: 'warn', message: 'Writing or the page edge runs right to the border, so part of the page may be cut off. Check the corners.' });
  if (q.stats.shadowSpread > 0.25) issues.push({ code: 'shadow', severity: 'warn', message: 'A strong shadow crosses the page. It has been evened out, but faint writing in the dark part may be lost: retake with the light behind you if it matters.' });
  if (q.stats.glarePercent > 2) issues.push({ code: 'glare', severity: 'warn', message: `About ${q.stats.glarePercent}% of the page is glare (pure white). Writing under it cannot be recovered: tilt the page or switch off the flash.` });
  if (q.stats.paperLevel < 110 || (q.stats.contrast < 0.2 && inkPercent >= 0.15)) issues.push({ code: 'poor_light', severity: 'warn', message: 'The photo is dark or flat. Use more light, or turn on the flash.' });
  if (q.measures && (q.measures.edgeRatio > 1.3 || q.measures.worstAngleError > 20)) issues.push({ code: 'steep_perspective', severity: 'info', message: 'The photo was taken at a steep angle. It was straightened, but check that nothing near the edges is stretched.' });
  if (inkPercent < 0.15) issues.push({ code: 'blank', severity: 'info', message: 'The page looks blank.' });
  return { issues, facts: { width: w, height: h, approxDpi, sharpness: Math.round(sharpness * 100) / 100, inkPercent } };
}
