import sharp from 'sharp';
import { findPage, otsuThreshold } from './preprocess.js';

/**
 * Perspective correction for photographed pages. A phone held at an angle makes the sheet a trapezoid: the near edge is longer than the far edge and the corners are
 * not square. This finds the four corners of the sheet, and if they are clearly not a rectangle, stretches the sheet back to one.
 * It is careful: it does nothing unless it is sure it found a sheet, the tilt is real (a sheet merely turned in the plane is left to the deskew step), and the result
 * still looks like a sheet. It runs when a photo is uploaded, so everything afterwards (reading, marking, drawing marks) sees the same straightened page.
 */
export interface Pt { x: number; y: number }
export interface PerspectiveResult { applied: boolean; reason: string; image: Buffer; corners?: { tl: Pt; tr: Pt; br: Pt; bl: Pt }; measures?: { edgeRatio: number; worstAngleError: number }; size?: { width: number; height: number } }

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const angleAt = (p: Pt, a: Pt, b: Pt) => { const v1 = { x: a.x - p.x, y: a.y - p.y }, v2 = { x: b.x - p.x, y: b.y - p.y }; const c = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1); return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI; };

/** Corners of the sheet from its mask: the mask pixels farthest along each diagonal. Good for tilts under about 40 degrees. */
export function quadFromMask(mask: Uint8Array, w: number, h: number): { tl: Pt; tr: Pt; br: Pt; bl: Pt } | null {
  const best = { tl: { v: Infinity, p: { x: 0, y: 0 } }, br: { v: -Infinity, p: { x: 0, y: 0 } }, tr: { v: -Infinity, p: { x: 0, y: 0 } }, bl: { v: Infinity, p: { x: 0, y: 0 } } }; let n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue; n++; const s = x + y, d = x - y;
    if (s < best.tl.v) best.tl = { v: s, p: { x, y } }; if (s > best.br.v) best.br = { v: s, p: { x, y } };
    if (d > best.tr.v) best.tr = { v: d, p: { x, y } }; if (d < best.bl.v) best.bl = { v: d, p: { x, y } };
  }
  if (n < w * h * 0.25) return null; return { tl: best.tl.p, tr: best.tr.p, br: best.br.p, bl: best.bl.p };
}

export function quadMeasures(q: { tl: Pt; tr: Pt; br: Pt; bl: Pt }) {
  const top = dist(q.tl, q.tr), bottom = dist(q.bl, q.br), left = dist(q.tl, q.bl), right = dist(q.tr, q.br);
  const edgeRatio = Math.max(Math.max(top, bottom) / Math.max(1, Math.min(top, bottom)), Math.max(left, right) / Math.max(1, Math.min(left, right)));
  const worstAngleError = Math.max(...[angleAt(q.tl, q.tr, q.bl), angleAt(q.tr, q.tl, q.br), angleAt(q.br, q.tr, q.bl), angleAt(q.bl, q.tl, q.br)].map((a) => Math.abs(a - 90)));
  const cross = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x); const pts = [q.tl, q.tr, q.br, q.bl];
  const convex = pts.every((_, i) => cross(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]) > 0);
  return { top, bottom, left, right, edgeRatio, worstAngleError, convex };
}

/** Solves the 3x3 projective map that takes the unit rectangle corners (0,0) (w,0) (w,h) (0,h) to the quad, by Gaussian elimination. */
export function homography(dst: Pt[], src: Pt[]): number[] | null {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) { const { x, y } = dst[i], { x: u, y: v } = src[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]); A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]); }
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; if (Math.abs(A[p][c]) < 1e-9) return null; [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; }
  }
  return [...Array.from({ length: 8 }, (_, i) => A[i][8] / A[i][i]), 1];
}

export async function correctPerspective(input: Buffer): Promise<PerspectiveResult> {
  const keep = (reason: string, extra: Partial<PerspectiveResult> = {}): PerspectiveResult => ({ applied: false, reason, image: input, ...extra });
  let base: Buffer; try { base = await sharp(input, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).toBuffer(); } catch { return keep('The photo could not be opened.'); }
  const meta = await sharp(base).metadata(); const W = meta.width ?? 0, H = meta.height ?? 0; if (W < 400 || H < 400) return keep('The photo is too small to correct.');
  const side = 240; const sm = await sharp(base).greyscale().resize({ width: side, height: side, fit: 'inside' }).raw().toBuffer({ resolveWithObject: true }); const sw = sm.info.width, sh = sm.info.height;
  const gray = new Uint8Array(sm.data.buffer, sm.data.byteOffset, sm.data.length);
  const found = findPage(gray, sw, sh); if (!found) return keep('No sheet of paper against a different background was found, so nothing was changed.');
  const sq = quadFromMask(found.mask, sw, sh); if (!sq) return keep('The corners of the sheet could not be found.');
  const m = quadMeasures(sq); const measures = { edgeRatio: Math.round(m.edgeRatio * 1000) / 1000, worstAngleError: Math.round(m.worstAngleError * 10) / 10 };
  if (!m.convex) return keep('The corners found do not form a sheet.', { measures });
  if (m.edgeRatio < 1.05 && m.worstAngleError < 4) return keep('The sheet is already square to the camera (or only turned in the plane, which is straightened separately).', { measures });
  if (m.edgeRatio > 1.6 || m.worstAngleError > 35) return keep('The tilt is too strong to correct safely; retake the photo from straight above.', { measures });
  const kx = W / sw, ky = H / sh; const corners = Object.fromEntries(Object.entries(sq).map(([k, p]) => [k, { x: (p.x + 0.5) * kx, y: (p.y + 0.5) * ky }])) as { tl: Pt; tr: Pt; br: Pt; bl: Pt };
  const full = quadMeasures(corners); let outW = Math.round(Math.max(full.top, full.bottom)), outH = Math.round(Math.max(full.left, full.right)); const cap = 3200; if (Math.max(outW, outH) > cap) { const f = cap / Math.max(outW, outH); outW = Math.round(outW * f); outH = Math.round(outH * f); }
  // A photo cannot tell the true height of a sheet (foreshortening hides it), but exam sheets are A4 or Letter: snap to the nearest when the measured shape is close to one.
  if (outW < outH) { const measured = outW / outH; const cand = [1 / Math.SQRT2, 8.5 / 11].reduce((best, c) => (Math.abs(c - measured) < Math.abs(best - measured) ? c : best)); if (Math.abs(cand - measured) / cand < 0.4) outH = Math.round(outW / cand); }
  if (Math.max(outW, outH) > cap) { const f = cap / Math.max(outW, outH); outW = Math.round(outW * f); outH = Math.round(outH * f); }
  const ratio = outW / outH; if (ratio < 0.45 || ratio > 2.2) return keep('The sheet has an unusual shape, so it was left alone.', { measures });
  const Hm = homography([{ x: 0, y: 0 }, { x: outW - 1, y: 0 }, { x: outW - 1, y: outH - 1 }, { x: 0, y: outH - 1 }], [corners.tl, corners.tr, corners.br, corners.bl]); if (!Hm) return keep('The correction could not be computed.', { measures });
  const src = await sharp(base).removeAlpha().raw().toBuffer(); const out = Buffer.alloc(outW * outH * 3);
  for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
    const d = Hm[6] * x + Hm[7] * y + 1; const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / d, v = (Hm[3] * x + Hm[4] * y + Hm[5]) / d; const o = (y * outW + x) * 3;
    const x0 = Math.max(0, Math.min(W - 2, Math.floor(u))), y0 = Math.max(0, Math.min(H - 2, Math.floor(v))); const fx = Math.max(0, Math.min(1, u - x0)), fy = Math.max(0, Math.min(1, v - y0));
    for (let c = 0; c < 3; c++) { const i = (y0 * W + x0) * 3 + c; out[o + c] = (src[i] * (1 - fx) + src[i + 3] * fx) * (1 - fy) + (src[i + W * 3] * (1 - fx) + src[i + W * 3 + 3] * fx) * fy; }
  }
  const jpeg = await sharp(out, { raw: { width: outW, height: outH, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
  // The result must look like a sheet: its border should be paper, not the desk.
  const chk = await sharp(jpeg).greyscale().resize({ width: 120, height: Math.max(8, Math.round(120 / ratio)), fit: 'fill' }).raw().toBuffer({ resolveWithObject: true }); const cw = chk.info.width, ch = chk.info.height; const thr = otsuThreshold(new Uint8Array(chk.data)); let edge = 0, total = 0;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (x < 3 || y < 3 || x >= cw - 3 || y >= ch - 3) { total++; if (chk.data[y * cw + x] > thr) edge++; }
  if (edge / total < 0.8) return keep('After straightening, the edges still showed the background, so the original was kept.', { measures });
  return { applied: true, reason: `Straightened a photo taken at an angle (edges differed by ${Math.round((m.edgeRatio - 1) * 100)}%, corners ${measures.worstAngleError}\u00b0 off square).`, image: jpeg, corners, measures, size: { width: outW, height: outH } };
}
