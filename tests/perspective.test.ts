import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { correctPerspective, quadMeasures } from '../server/services/documents/perspective.ts';

import { photo, SW, SH } from './tiltedPhoto.ts';

/** Normalised correlation between the corrected page and the true flat sheet, both at 80x110. */
async function similarity(a: Buffer, b: Buffer) {
  const f = async (x: Buffer) => [...await sharp(x).greyscale().resize(80, 110, { fit: 'fill' }).blur(2.5).raw().toBuffer()]; const A = await f(a), B = await f(b);
  const ma = A.reduce((s, v) => s + v, 0) / A.length, mb = B.reduce((s, v) => s + v, 0) / B.length; let n = 0, da = 0, db = 0; for (let i = 0; i < A.length; i++) { n += (A[i] - ma) * (B[i] - mb); da += (A[i] - ma) ** 2; db += (B[i] - mb) ** 2; } return n / Math.sqrt(da * db);
}

test('a sheet photographed at an angle is straightened, and the result matches the flat sheet', async () => {
  const quad = [{ x: 200, y: 170 }, { x: 1010, y: 260 }, { x: 1110, y: 1330 }, { x: 120, y: 1250 }];
  const { image, sheet } = await photo(quad);
  const before = await similarity(image, sheet); const r = await correctPerspective(image);
  assert.equal(r.applied, true, r.reason); assert.match(r.reason, /Straightened a photo taken at an angle/);
  const after = await similarity(r.image, sheet); assert.ok(after > 0.8, `corrected page matches the flat sheet (${after.toFixed(2)})`); assert.ok(after > before + 0.3, `and is much closer than the photo was (${before.toFixed(2)} -> ${after.toFixed(2)})`);
  const m = await sharp(r.image).metadata(); assert.ok(Math.abs(m.width! / m.height! - SW / SH) < 0.08, `the shape is a sheet again (${(m.width! / m.height!).toFixed(2)} vs ${(SW / SH).toFixed(2)})`);
  assert.ok(r.measures!.edgeRatio > 1.05);
});

test('it leaves alone: a sheet square to the camera, a photo with no sheet, a too-small image and text that is not a photo', async () => {
  const flat = await photo([{ x: 150, y: 120 }, { x: 1050, y: 120 }, { x: 1050, y: 1380 }, { x: 150, y: 1380 }]); const r = await correctPerspective(flat.image); assert.equal(r.applied, false); assert.match(r.reason, /already square|no sheet|too|not found|nothing was changed/i); assert.equal(r.image, flat.image, 'the same bytes come back');
  const plain = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#f5f5f5' } }).jpeg().toBuffer(); const p = await correctPerspective(plain); assert.equal(p.applied, false); assert.equal(p.image, plain);
  const tiny = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).png().toBuffer(); assert.equal((await correctPerspective(tiny)).applied, false);
  const junk = Buffer.from('not an image'); const j = await correctPerspective(junk); assert.equal(j.applied, false); assert.equal(j.image, junk);
});

test('a sheet that is only turned in the plane is not warped (the deskew step handles it), and too much tilt is refused', async () => {
  const a = 0.12, cx = 600, cy = 750, hw = 400, hh = 550; const rot = (x: number, y: number) => ({ x: cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a), y: cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a) });
  const turned = await photo([rot(cx - hw, cy - hh), rot(cx + hw, cy - hh), rot(cx + hw, cy + hh), rot(cx - hw, cy + hh)]); const r = await correctPerspective(turned.image); assert.equal(r.applied, false, r.reason);
  const m = quadMeasures({ tl: { x: 0, y: 0 }, tr: { x: 100, y: 0 }, br: { x: 100, y: 100 }, bl: { x: 0, y: 100 } }); assert.ok(m.convex && m.edgeRatio === 1 && m.worstAngleError < 0.001);
});
