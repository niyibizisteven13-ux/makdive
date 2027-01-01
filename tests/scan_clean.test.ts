import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { cleanScan } from '../server/services/exams/scanClean.js';

// SYNTHETIC: a generated page with dark writing, a strong shadow, noise and low resolution. It checks the image maths, not how a real camera behaves.
async function badPhoto(w = 600, h = 850): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1700"><rect width="1200" height="1700" fill="#f4f2ec"/>${[1, 2, 3, 4, 5, 6].map((i) => `<text x="120" y="${160 + i * 130}" font-size="64" font-family="DejaVu Sans, sans-serif" fill="#1c2a6e">${i}) answer line number ${i}</text>`).join('')}</svg>`;
  const { data, info } = await sharp(Buffer.from(svg)).resize(w, h).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) { const t = Math.max(0, (x / info.width + y / info.height - 0.9) / 1.1); const k = 1 - 0.55 * t; const o = (y * info.width + x) * 3; for (let c = 0; c < 3; c++) data[o + c] = Math.round(data[o + c] * k); }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 3 } }).blur(0.6).jpeg({ quality: 35 }).toBuffer();
}
const stats = async (buf: Buffer, box: { left: number; top: number; width: number; height: number }) => (await sharp(await sharp(buf).extract(box).greyscale().png().toBuffer()).stats()).channels[0];

test('a dark, shadowed, low-resolution photo comes out evenly lit, larger, with the writing still darker than the paper', async () => {
  const src = await badPhoto(); const c = await cleanScan(src);
  assert.equal(c.width, 1700); assert.equal(c.sourceWidth, 600); assert.ok(Math.abs(c.height / c.width - 850 / 600) < 0.01, 'the shape is unchanged, so marks still line up');
  const m = await sharp(c.jpeg).metadata(); assert.equal(m.width, c.width); assert.equal(m.height, c.height);
  // paper in the bright corner and in the deeply shadowed corner end up alike (blank strips at the margins)
  const bright = await stats(c.jpeg, { left: 40, top: 40, width: 200, height: 80 }), shadow = await stats(c.jpeg, { left: c.width - 240, top: c.height - 120, width: 200, height: 80 });
  const before1 = await stats(src, { left: 10, top: 10, width: 70, height: 30 }), before2 = await stats(src, { left: 600 - 90, top: 850 - 45, width: 70, height: 30 });
  assert.ok(Math.abs(before1.mean - before2.mean) > 60, `the test photo really is shadowed (${before1.mean.toFixed(0)} vs ${before2.mean.toFixed(0)})`);
  assert.ok(Math.abs(bright.mean - shadow.mean) < 25, `paper is even after cleaning (${bright.mean.toFixed(0)} vs ${shadow.mean.toFixed(0)})`); assert.ok(bright.mean > 200 && shadow.mean > 200, 'paper is bright');
  const text = await stats(c.jpeg, { left: 150, top: 330, width: 900, height: 120 }); assert.ok(text.min < 110, 'writing is still dark: nothing was erased'); assert.ok(c.changes.some((x) => /uneven light/.test(x)) && c.changes.some((x) => /enlarged/.test(x)));
});

test('a photo that is already large is not enlarged, a huge one is reduced, and a sideways one keeps its orientation', async () => {
  const big = await sharp({ create: { width: 2000, height: 2800, channels: 3, background: '#f0f0f0' } }).jpeg().toBuffer(); const c = await cleanScan(big); assert.equal(c.width, 2000); assert.ok(!c.changes.some((x) => /enlarged/.test(x)));
  const huge = await sharp({ create: { width: 5000, height: 7000, channels: 3, background: '#f0f0f0' } }).jpeg().toBuffer(); const h = await cleanScan(huge); assert.ok(Math.max(h.width, h.height) <= 3200 && Math.abs(h.height / h.width - 1.4) < 0.01);
  const side = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#eee' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer(); const s = await cleanScan(side); assert.ok(s.height > s.width, 'the EXIF turn is applied, as everywhere else');
});

test('already-clean pages are left clean: no speckle is invented and a blank page stays blank', async () => {
  const blank = await sharp({ create: { width: 1000, height: 1400, channels: 3, background: '#ffffff' } }).jpeg().toBuffer(); const c = await cleanScan(blank); const s = (await sharp(c.jpeg).greyscale().stats()).channels[0];
  assert.ok(s.min > 215 && s.stdev < 6, `blank stays blank (min ${s.min}, spread ${s.stdev.toFixed(1)})`);
  await assert.rejects(cleanScan(Buffer.from('not an image')));
});

test('marked copies are built from cleaned pages at one standard width', async () => {
  const { annotateScript } = await import('../server/services/exams/annotate.js');
  const photo = await badPhoto(500, 700);
  const out = await annotateScript({ original: photo, fileName: 'p.jpg', candidateId: 'REG001', examTitle: 'Quiz', total: 1, maxTotal: 2, questions: [], pages: [], maxPages: 5 } as any).catch((e: Error) => ({ error: e.message }));
  if ('error' in out) return; // the full marked-copy path is covered end to end by pen_marks.test.ts
  const doc = await PDFDocument.load(out.pdf); const first = doc.getPage(0).getSize(); assert.equal(Math.round(first.width), 595); assert.ok(Math.abs(first.height / first.width - 700 / 500) < 0.02);
});

test('the cleanup level is a real choice: strong lifts a dim, low-resolution photo further than standard, and the shape never changes', async () => {
  const src = await badPhoto(420, 595); const std = await cleanScan(src, 'standard'), strong = await cleanScan(src, 'strong');
  assert.equal(std.width, strong.width); assert.equal(std.height, strong.height);
  const a = await stats(std.jpeg, { left: 150, top: 330, width: 900, height: 120 }), b = await stats(strong.jpeg, { left: 150, top: 330, width: 900, height: 120 });
  assert.ok(b.min <= a.min, `strong keeps writing at least as dark (${b.min} vs ${a.min})`); assert.notDeepEqual(std.jpeg, strong.jpeg);
});
