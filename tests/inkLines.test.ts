import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { detectInkLines, numberedPage } from '../server/services/documents/inkLines.ts';

const W = 1000, H = 1400;
/** A page with printed rules every 70px, a margin line, and "handwriting" (scribble blocks) on chosen rows. */
async function page(rows: Array<{ y: number; x0: number; x1: number; h?: number }>, rules = true) {
  const g = Buffer.alloc(W * H, 245);
  const px = (x: number, y: number, v = 25) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y * W + x] = v; };
  if (rules) { for (let y = 120; y < H - 60; y += 70) for (let x = 40; x < W - 40; x++) px(x, y, 150); for (let y = 0; y < H; y++) px(120, y, 120); }
  for (const r of rows) { const h = r.h ?? 30; for (let x = r.x0; x < r.x1; x += 9) { const top = r.y + ((x * 7) % 5); for (let k = 0; k < h - 6; k++) { px(x + (k % 3), top + k + (x % 4)); px(x + 4 + ((k + 1) % 3), top + k / 1.4 + 2); } } }
  return sharp(g, { raw: { width: W, height: H, channels: 1 } }).jpeg({ quality: 93 }).toBuffer();
}
const rows = [{ y: 150, x0: 200, x1: 700 }, { y: 225, x0: 200, x1: 820 }, { y: 370, x0: 210, x1: 600, h: 44 }, { y: 640, x0: 200, x1: 760 }];

test('rows of writing are found; printed rules and margin lines are not', async () => {
  const d = await detectInkLines(await page(rows)); assert.equal(d.width, W); assert.equal(d.height, H);
  assert.equal(d.lines.length, rows.length, JSON.stringify(d.lines.map((l) => l.box)));
  d.lines.forEach((l, i) => { const r = rows[i]; assert.equal(l.id, `L${i + 1}`); assert.ok(l.box.y0 * H <= r.y + 8 && l.box.y1 * H >= r.y + (r.h ?? 30) - 12, `line ${i + 1} covers the writing (${(l.box.y0 * H).toFixed(0)}-${(l.box.y1 * H).toFixed(0)} vs ${r.y})`); assert.ok(Math.abs(l.box.x0 * W - r.x0) < 25 && Math.abs(l.box.x1 * W - r.x1) < 40, `line ${i + 1} spans the writing horizontally`); });
  assert.ok(d.notes.some((n) => /printed rules/.test(n)) && d.notes.some((n) => /margin lines/.test(n)));
});

test('detection is deterministic, handles blank and ruled-only pages, and works on a rotated photo', async () => {
  const img = await page(rows); assert.deepEqual((await detectInkLines(img)).lines, (await detectInkLines(img)).lines);
  const blank = await detectInkLines(await page([])); assert.equal(blank.lines.length, 0); assert.ok(blank.notes.some((n) => /No writing/.test(n)));
  const turned = await sharp(img).rotate(90).jpeg().toBuffer(); const t = await detectInkLines(turned); assert.equal(t.width, H, 'the page is taken as displayed'); assert.ok(t.lines.length >= 1);
});

test('the numbered picture marks every row and leaves the writing itself untouched', async () => {
  const img = await page(rows); const d = await detectInkLines(img); const n = await numberedPage(img, d, 1400); const m = await sharp(n).metadata(); assert.equal(m.width, 1000); assert.equal(m.height, 1400);
  const before = await sharp(img).resize(1000, 1400, { fit: 'fill' }).greyscale().raw().toBuffer(); const after = await sharp(n).greyscale().raw().toBuffer();
  // orange outlines are drawn, but the inside of each row (where the ink is) is unchanged
  let same = 0, total = 0; for (const l of d.lines) for (let y = Math.round(l.box.y0 * 1400) + 4; y < Math.round(l.box.y1 * 1400) - 4; y += 3) for (let x = Math.round(l.box.x0 * 1000) + 4; x < Math.round(l.box.x1 * 1000) - 4; x += 3) { total++; if (Math.abs(before[y * 1000 + x] - after[y * 1000 + x]) < 40) same++; }
  assert.ok(same / total > 0.97, `the writing is not covered (${(same / total).toFixed(3)})`);
  const rgb = await sharp(n).removeAlpha().raw().toBuffer(); let orange = 0; for (let i = 0; i < rgb.length; i += 3) if (rgb[i] > 200 && rgb[i + 1] > 60 && rgb[i + 1] < 170 && rgb[i + 2] < 100) orange++; assert.ok(orange > 500, 'outlines and number tags are drawn');
});
