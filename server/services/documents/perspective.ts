import sharp from 'sharp';
import { findPage, otsuThreshold } from './preprocess.js';

/**
 * Perspective correction for photographed pages. A phone held at an angle makes the sheet a trapezoid: the near edge is longer than the far edge and the corners are
 * not square. This finds the four corners of the sheet, and if they are clearly not a rectangle, stretches the sheet back to one.
 * It is careful: it does nothing unless it is sure it found a sheet, the tilt is real (a sheet merely turned in the plane is left to the deskew step), and the result
 * still looks like a sheet. It runs when a photo is uploaded, so everything afterwards (reading, marking, drawing marks) sees the same straightened page.
 */
export interface Pt { x: number; y: number }
export type Corners = { tl: Pt; tr: Pt; br: Pt; bl: Pt };
/** straightened: warped to a flat sheet. square: already flat to the camera. unchanged: no background to remove (a full-frame scan). unsure: the sheet could not be found or corrected with confidence, so the photo should be retaken or its corners adjusted. manual: the lecturer set the corners. */
export type PhotoState = 'straightened' | 'square' | 'unchanged' | 'unsure' | 'manual';
export interface PerspectiveResult { applied: boolean; state: PhotoState; reason: string; image: Buffer; /** Corners in PIXELS of the upright photo. */ corners?: Corners; /** The same corners as fractions of the upright photo (0 to 1, from the top left). */ cornersFrac?: Corners; measures?: { edgeRatio: number; worstAngleError: number }; size?: { width: number; height: number } }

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

/** The sheet as "whatever differs from the desk": the desk colour is read from the photo's frame. Unlike a brightness threshold this still finds a sheet that lies half in shadow. */
export function sheetMaskByDesk(gray: Uint8Array, w: number, h: number): Uint8Array | null {
  const e = Math.max(2, Math.round(Math.min(w, h) * 0.04)); const fr: number[] = []; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < e || y < e || x >= w - e || y >= h - e) fr.push(gray[y * w + x]); fr.sort((a, b) => a - b); const desk = fr[Math.floor(fr.length / 2)];
  const margin = Math.max(26, desk * 0.2); const raw = new Uint8Array(w * h); for (let i = 0; i < raw.length; i++) raw[i] = Math.abs(gray[i] - desk) > margin ? 1 : 0;
  const r = 3; const closed = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let n = 0, t = 0; for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) { t++; n += raw[yy * w + xx]; } } closed[y * w + x] = n / t > 0.5 ? 1 : 0; }
  const seen = new Uint8Array(w * h); let best: number[] = []; const stack: number[] = [];
  for (let i = 0; i < closed.length; i++) { if (!closed[i] || seen[i]) continue; const comp: number[] = []; stack.push(i); seen[i] = 1; while (stack.length) { const c = stack.pop()!; comp.push(c); const x = c % w; if (x > 0 && closed[c - 1] && !seen[c - 1]) { seen[c - 1] = 1; stack.push(c - 1); } if (x < w - 1 && closed[c + 1] && !seen[c + 1]) { seen[c + 1] = 1; stack.push(c + 1); } if (c >= w && closed[c - w] && !seen[c - w]) { seen[c - w] = 1; stack.push(c - w); } if (c < w * (h - 1) && closed[c + w] && !seen[c + w]) { seen[c + w] = 1; stack.push(c + w); } } if (comp.length > best.length) best = comp; }
  if (best.length < w * h * 0.25 || best.length > w * h * 0.93) return null; const m = new Uint8Array(w * h); for (const c of best) m[c] = 1; return m;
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

/** Stretches the quad (pixel corners in the upright photo) back to a flat sheet. Exam sheets are A4 or Letter, so the height is snapped to the nearest when the measured shape is close. */
export async function warpQuad(base: Buffer, corners: Corners, W: number, H: number): Promise<{ jpeg: Buffer; width: number; height: number } | null> {
  const full = quadMeasures(corners); let outW = Math.round(Math.max(full.top, full.bottom)), outH = Math.round(Math.max(full.left, full.right)); const cap = 3200;
  if (Math.max(outW, outH) > cap) { const f = cap / Math.max(outW, outH); outW = Math.round(outW * f); outH = Math.round(outH * f); }
  if (outW < outH) { const measured = outW / outH; const cand = [1 / Math.SQRT2, 8.5 / 11].reduce((best, c) => (Math.abs(c - measured) < Math.abs(best - measured) ? c : best)); if (Math.abs(cand - measured) / cand < 0.4) outH = Math.round(outW / cand); }
  if (Math.max(outW, outH) > cap) { const f = cap / Math.max(outW, outH); outW = Math.round(outW * f); outH = Math.round(outH * f); }
  if (outW < 50 || outH < 50) return null;
  const Hm = homography([{ x: 0, y: 0 }, { x: outW - 1, y: 0 }, { x: outW - 1, y: outH - 1 }, { x: 0, y: outH - 1 }], [corners.tl, corners.tr, corners.br, corners.bl]); if (!Hm) return null;
  const src = await sharp(base).removeAlpha().raw().toBuffer(); const out = Buffer.alloc(outW * outH * 3);
  for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
    const d = Hm[6] * x + Hm[7] * y + 1; const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / d, v = (Hm[3] * x + Hm[4] * y + Hm[5]) / d; const o = (y * outW + x) * 3;
    const x0 = Math.max(0, Math.min(W - 2, Math.floor(u))), y0 = Math.max(0, Math.min(H - 2, Math.floor(v))); const fx = Math.max(0, Math.min(1, u - x0)), fy = Math.max(0, Math.min(1, v - y0));
    for (let c = 0; c < 3; c++) { const i = (y0 * W + x0) * 3 + c; out[o + c] = (src[i] * (1 - fx) + src[i + 3] * fx) * (1 - fy) + (src[i + W * 3] * (1 - fx) + src[i + W * 3 + 3] * fx) * fy; }
  }
  return { jpeg: await sharp(out, { raw: { width: outW, height: outH, channels: 3 } }).jpeg({ quality: 90 }).toBuffer(), width: outW, height: outH };
}

const toFrac = (c: Corners, W: number, H: number): Corners => Object.fromEntries(Object.entries(c).map(([k, p]) => [k, { x: Math.round((p.x / W) * 10000) / 10000, y: Math.round((p.y / H) * 10000) / 10000 }])) as Corners;
const toPx = (c: Corners, W: number, H: number): Corners => Object.fromEntries(Object.entries(c).map(([k, p]) => [k, { x: p.x * W, y: p.y * H }])) as Corners;

/** Checks corners the lecturer (or an AI app) gave: in the photo, in order, a convex shape covering a sensible part of it. Returns the reason if not. */
export function cornerProblem(c: Corners): string | null {
  for (const p of Object.values(c)) if (!(p.x >= -0.001 && p.x <= 1.001 && p.y >= -0.001 && p.y <= 1.001)) return 'A corner is outside the photo.';
  const m = quadMeasures(c); if (!m.convex) return 'The corners must go round the sheet in order: top left, top right, bottom right, bottom left.';
  const area = Math.abs((c.tl.x * c.tr.y - c.tr.x * c.tl.y) + (c.tr.x * c.br.y - c.br.x * c.tr.y) + (c.br.x * c.bl.y - c.bl.x * c.br.y) + (c.bl.x * c.tl.y - c.tl.x * c.bl.y)) / 2;
  if (area < 0.12) return 'The corners cover too little of the photo.'; if (m.edgeRatio > 2.5 || m.worstAngleError > 50) return 'The corners make a shape too far from a sheet of paper.';
  return null;
}

/**
 * Straightens a photographed page. With `corners` (fractions of the upright photo, set by the lecturer) it warps exactly those. Without them it finds the sheet itself,
 * and says plainly when it could not ("unsure") instead of quietly leaving the photo as it was.
 */
export async function correctPerspective(input: Buffer, opts: { corners?: Corners } = {}): Promise<PerspectiveResult> {
  const keep = (state: PhotoState, reason: string, extra: Partial<PerspectiveResult> = {}): PerspectiveResult => ({ applied: false, state, reason, image: input, ...extra });
  let base: Buffer; try { base = await sharp(input, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: '#ffffff' }).toBuffer(); } catch { return keep('unsure', 'The photo could not be opened. Send it again or take a new one.'); }
  const meta = await sharp(base).metadata(); const W = meta.width ?? 0, H = meta.height ?? 0; if (W < 400 || H < 400) return keep('unsure', 'The photo is too small to read reliably. Take it again closer, at full size.');
  if (opts.corners) {
    const bad = cornerProblem(opts.corners); if (bad) return keep('unsure', bad);
    const px = toPx(opts.corners, W, H); const w = await warpQuad(base, px, W, H); if (!w) return keep('unsure', 'The page could not be straightened from those corners.');
    return { applied: true, state: 'manual', reason: 'Straightened using the corners set by the lecturer.', image: w.jpeg, corners: px, cornersFrac: opts.corners, size: { width: w.width, height: w.height } };
  }
  const side = 240; const sm = await sharp(base).greyscale().resize({ width: side, height: side, fit: 'inside' }).raw().toBuffer({ resolveWithObject: true }); const sw = sm.info.width, sh = sm.info.height;
  const gray = new Uint8Array(sm.data.buffer, sm.data.byteOffset, sm.data.length);
  // Is there a background around the page at all? A dark or different frame means a desk is showing; a bright frame means the photo is already just the sheet.
  const frameMean = (() => { let n = 0, t = 0; const e = Math.max(2, Math.round(Math.min(sw, sh) * 0.04)); for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (x < e || y < e || x >= sw - e || y >= sh - e) { t += gray[y * sw + x]; n++; } return t / n; })();
  const centre = Array.from(gray.filter((_, i) => { const x = i % sw, y = Math.floor(i / sw); return x > sw * 0.25 && x < sw * 0.75 && y > sh * 0.25 && y < sh * 0.75; })).sort((a, b) => a - b); const centreMedian = centre[Math.floor(centre.length * 0.7)] ?? 200;
  const backgroundShowing = frameMean < centreMedian * 0.82 || frameMean > centreMedian * 1.18;
  // Two ways to find the sheet: brighter than the rest of the photo, then different from the desk (which also copes with a shadow across the page). The first one whose result passes the checks wins.
  const masks: Uint8Array[] = []; const found = findPage(gray, sw, sh); if (found) masks.push(found.mask); const byDesk = sheetMaskByDesk(gray, sw, sh); if (byDesk) masks.push(byDesk);
  if (!masks.length) return backgroundShowing ? keep('unsure', 'Something other than the sheet is showing around the page, but the sheet\u2019s edges could not be found (for example white paper on a white desk, or a hand over a corner). Retake it on a darker surface, or set the corners by hand.') : keep('unchanged', 'The photo is already just the sheet, so nothing was cropped.');
  let failure: PerspectiveResult | null = null;
  for (const mask of masks) {
    const sq = quadFromMask(mask, sw, sh); if (!sq) { failure ??= keep('unsure', 'The corners of the sheet could not be found. Retake the photo, or set the corners by hand.'); continue; }
    const m = quadMeasures(sq); const measures = { edgeRatio: Math.round(m.edgeRatio * 1000) / 1000, worstAngleError: Math.round(m.worstAngleError * 10) / 10 };
    const kx = W / sw, ky = H / sh; const corners = Object.fromEntries(Object.entries(sq).map(([k, p]) => [k, { x: (p.x + 0.5) * kx, y: (p.y + 0.5) * ky }])) as Corners; const guess = { measures, cornersFrac: toFrac(corners, W, H) }; // where it thinks the sheet is, for the corner editor to start from
    if (!m.convex) { failure ??= keep('unsure', 'The corners found do not form a sheet. Retake the photo, or set the corners by hand.', guess); continue; }
    if (m.edgeRatio < 1.05 && m.worstAngleError < 4) return keep('square', 'The sheet is already square to the camera (or only turned in the plane, which is straightened separately).', guess);
    if (m.edgeRatio > 1.6 || m.worstAngleError > 35) { failure ??= keep('unsure', 'The photo was taken at too steep an angle to correct safely. Retake it from straight above, or set the corners by hand.', guess); continue; }
    const w = await warpQuad(base, corners, W, H); if (!w) { failure ??= keep('unsure', 'The page could not be straightened. Retake the photo, or set the corners by hand.', guess); continue; }
    const ratio = w.width / w.height; if (ratio < 0.45 || ratio > 2.2) { failure ??= keep('unsure', 'The sheet has an unusual shape, so it was left alone. Retake the photo, or set the corners by hand.', guess); continue; }
    // The result must look like a sheet: its border should be paper, not the desk.
    const chk = await sharp(w.jpeg).greyscale().resize({ width: 120, height: Math.max(8, Math.round(120 / ratio)), fit: 'fill' }).raw().toBuffer({ resolveWithObject: true }); const cw = chk.info.width, ch = chk.info.height; const sortedL = Array.from(chk.data).sort((x, y) => x - y); const thr = 0.45 * sortedL[Math.floor(sortedL.length * 0.7)]; let edge = 0, total = 0; // paper, even in shadow, is well above the desk
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (x < 3 || y < 3 || x >= cw - 3 || y >= ch - 3) { total++; if (chk.data[y * cw + x] > thr) edge++; }
    if (edge / total < 0.8) { failure ??= keep('unsure', 'After straightening, the edges still showed the background, so the original was kept. Retake the photo, or set the corners by hand.', guess); continue; }
    return { applied: true, state: 'straightened', reason: `Straightened a photo taken at an angle (edges differed by ${Math.round((m.edgeRatio - 1) * 100)}%, corners ${measures.worstAngleError}\u00b0 off square).`, image: w.jpeg, corners, cornersFrac: toFrac(corners, W, H), measures, size: { width: w.width, height: w.height } };
  }
  return failure!;
}
