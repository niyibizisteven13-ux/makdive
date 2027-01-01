import sharp from 'sharp';
import { homography } from '../server/services/documents/perspective.ts';

const SW = 800, SH = 1100;
export { SW, SH };
/** A flat sheet with ruled bars and a block of "writing", photographed at an angle onto a dark desk. */
export async function photo(quad: Array<{ x: number; y: number }>, CW = 1200, CH = 1500) {
  const sheet = Buffer.alloc(SW * SH, 250);
  for (const fy of [0.08, 0.2, 0.35, 0.5, 0.65, 0.8, 0.92]) for (let y = Math.round(fy * SH); y < Math.round(fy * SH) + 10; y++) for (let x = 60; x < SW - 60; x++) sheet[y * SW + x] = 20;
  for (let y = 300; y < 520; y++) for (let x = 100; x < 260; x++) sheet[y * SW + x] = (Math.floor(x / 12) + Math.floor(y / 12)) % 2 ? 30 : 240;
  const Hm = homography(quad, [{ x: 0, y: 0 }, { x: SW - 1, y: 0 }, { x: SW - 1, y: SH - 1 }, { x: 0, y: SH - 1 }])!; const out = Buffer.alloc(CW * CH, 55);
  for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) { const d = Hm[6] * x + Hm[7] * y + 1; const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / d, v = (Hm[3] * x + Hm[4] * y + Hm[5]) / d; if (u >= 0 && v >= 0 && u < SW - 1 && v < SH - 1) out[y * CW + x] = sheet[Math.round(v) * SW + Math.round(u)]; }
  return { image: await sharp(out, { raw: { width: CW, height: CH, channels: 1 } }).jpeg({ quality: 92 }).toBuffer(), sheet: await sharp(sheet, { raw: { width: SW, height: SH, channels: 1 } }).png().toBuffer() };
}
