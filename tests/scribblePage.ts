import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

/** MADE-UP "handwriting": rows of scribble on a ruled page, so tests have real ink at known positions. */
export async function scribbleJpeg(rows: Array<{ y: number; x0: number; x1: number; h?: number }>, W = 1000, H = 1400, salt = 0) {
  const g = Buffer.alloc(W * H, 245);
  const px = (x: number, y: number, v = 25) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y * W + x] = v; };
  for (let y = 120; y < H - 60; y += 70) for (let x = 40; x < W - 40; x++) px(x, y, 150); for (let y = 0; y < H; y++) px(120, y, 120);
  for (const r of rows) { const h = r.h ?? 30; for (let x = r.x0; x < r.x1; x += 9) { const top = r.y + ((x * 7) % 5); for (let k = 0; k < h - 6; k++) { px(x + (k % 3), top + k + (x % 4)); px(x + 4 + ((k + 1) % 3), Math.round(top + k / 1.4 + 2)); } } }
  px(5 + (salt % 50), H - 5 - (salt % 7), 60);
  return sharp(g, { raw: { width: W, height: H, channels: 1 } }).jpeg({ quality: 93 }).toBuffer();
}
export async function scribblePdf(rows: Array<{ y: number; x0: number; x1: number; h?: number }>, salt = 0) {
  const doc = await PDFDocument.create(); const page = doc.addPage([595, 842]); page.drawImage(await doc.embedJpg(await scribbleJpeg(rows, 1000, 1400, salt)), { x: 0, y: 0, width: 595, height: 842 }); return Buffer.from(await doc.save());
}
