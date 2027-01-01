import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { enhancePage, ENHANCE_MODES } from '../server/services/scan/enhance.ts';
import { processPage } from '../server/services/scan/process.ts';
import { examPage, photographed, relativeInk, STROKES, PW, PH } from './examPhoto.ts';

const inStroke = (s: typeof STROKES[number], x: number, y: number) => x >= s.x0 && x < s.x1 && y >= s.y0 && y < s.y1;
/** How much of each known stroke is still visibly darker than its paper. */
async function recall(img: Buffer) { const ink = await relativeInk(img); const out: Record<string, number> = {}; for (const s of STROKES) { let n = 0, keep = 0; for (let y = s.y0; y < s.y1; y++) for (let x = s.x0; x < s.x1; x++) { n++; if (ink[y * PW + x] > 0.07) keep++; } out[s.name] = keep / n; } return out; }

test('every enhancement mode keeps pencil, faint pencil, ink, colours, fraction bars, crossed-out work and marks at the page edge', async () => {
  const { jpeg } = await examPage({ shadow: true }); const before = await recall(jpeg);
  for (const s of STROKES) assert.ok(before[s.name] > 0.75, `the test page itself shows ${s.name} (${before[s.name].toFixed(2)})`);
  for (const mode of ENHANCE_MODES) {
    const r = await enhancePage(jpeg, mode); const after = await recall(r.jpeg); const need = mode === 'bw' ? 0.85 : 0.93;
    for (const s of STROKES) assert.ok(after[s.name] >= before[s.name] * need, `${mode}: ${s.name} is still visible (${after[s.name].toFixed(2)} of ${before[s.name].toFixed(2)})`);
    const m = await sharp(r.jpeg).metadata(); assert.ok(Math.abs(m.width! / m.height! - PW / PH) < 0.002, `${mode}: the page keeps its shape`);
  }
});

test('enhancement adds no writing: nothing appears where the page was blank', async () => {
  const { jpeg } = await examPage({ shadow: true }); const orig = await relativeInk(jpeg); const mask = new Uint8Array(PW * PH); // where strokes were, widened
  for (const s of STROKES) for (let y = s.y0 - 14; y < s.y1 + 14; y++) for (let x = s.x0 - 14; x < s.x1 + 14; x++) if (x >= 0 && y >= 0 && x < PW && y < PH) mask[y * PW + x] = 1;
  for (const mode of ENHANCE_MODES) { const r = await enhancePage(jpeg, mode); const ink = await relativeInk(r.jpeg); let invented = 0, total = 0; for (let i = 0; i < ink.length; i += 3) { total++; if (!mask[i] && ink[i] > 0.12) invented++; } assert.ok(invented / total < 0.002, `${mode}: ${(100 * invented / total).toFixed(3)}% of blank page became dark`); }
  void orig;
});

test('lighting is evened out, colours survive in colour mode, black and white is black and white, and original leaves the page alone', async () => {
  const { jpeg } = await examPage({ shadow: true }); const lum = async (b: Buffer, x0: number, x1: number) => { const g = await sharp(b).resize(PW, PH, { fit: 'fill' }).greyscale().raw().toBuffer(); let t = 0, n = 0; for (let y = 1000; y < 1200; y += 2) for (let x = x0; x < x1; x += 2) { t += g[y * PW + x]; n++; } return t / n; };
  const spreadBefore = Math.abs((await lum(jpeg, 20, 120)) - (await lum(jpeg, 760, 880))); const doc = await enhancePage(jpeg, 'document'); const spreadAfter = Math.abs((await lum(doc.jpeg, 20, 120)) - (await lum(doc.jpeg, 760, 880)));
  assert.ok(spreadBefore > 40 && spreadAfter < spreadBefore * 0.35, `shadow ${spreadBefore.toFixed(0)} -> ${spreadAfter.toFixed(0)}`);
  const col = await enhancePage(jpeg, 'colour'); const { data, info } = await sharp(col.jpeg).resize(PW, PH, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true }); const px = (x: number, y: number) => [data[(y * PW + x) * 3], data[(y * PW + x) * 3 + 1], data[(y * PW + x) * 3 + 2]]; void info;
  const blue = px(300, 506), red = px(300, 606); assert.ok(blue[2] - blue[0] > 50, `blue ink stays blue ${blue}`); assert.ok(red[0] - red[2] > 80, `red ink stays red ${red}`);
  const bw = await enhancePage(jpeg, 'bw'); const g = await sharp(bw.jpeg).greyscale().raw().toBuffer(); let mid = 0; for (let i = 0; i < g.length; i += 5) if (g[i] > 60 && g[i] < 195) mid++; assert.ok(mid / (g.length / 5) < 0.04, 'black and white has almost no grey');
  const orig = await enhancePage(jpeg, 'original'); const a = await sharp(orig.jpeg).resize(PW, PH, { fit: 'fill' }).greyscale().raw().toBuffer(); const b = await sharp(jpeg).greyscale().raw().toBuffer(); let diff = 0; for (let i = 0; i < a.length; i += 7) diff += Math.abs(a[i] - b[i]); assert.ok(diff / (a.length / 7) < 2.5, 'original mode changes nothing');
});

const QUAD = [{ x: 200, y: 190 }, { x: 1190, y: 280 }, { x: 1290, y: 1650 }, { x: 110, y: 1560 }];
const K = 1.75; const BIG = QUAD.map((p) => ({ x: p.x * K, y: p.y * K })); const CWB = Math.round(1400 * K), CHB = Math.round(1800 * K);
test('a page photographed at an angle is cropped, straightened and enhanced, keeping every stroke; the page comes out upright and portrait', async () => {
  const { jpeg } = await examPage({ shadow: true }); const photo = await photographed(jpeg, QUAD);
  const r = await processPage(photo, { mode: 'handwriting' }); assert.equal(r.state, 'straightened', r.note); const m = await sharp(r.enhanced).metadata(); assert.ok(m.height! > m.width!, 'portrait');
  const ink = await relativeInk(r.enhanced); // compare with the original flat page by ink pattern correlation
  const flat = await relativeInk(jpeg); let num = 0, da = 0, db = 0; const blur = (a: Float32Array) => a; void blur; for (let i = 0; i < ink.length; i += 3) { num += ink[i] * flat[i]; da += ink[i] * ink[i]; db += flat[i] * flat[i]; } const ncc = num / Math.sqrt(da * db); assert.ok(ncc > 0.35, `the straightened page lines up with the flat page (${ncc.toFixed(2)})`);
  assert.ok(r.quality.facts.width > 800); assert.ok(r.applied.length >= 2);
});

test('quality warnings: blur, low resolution, darkness, glare, missing corners, cropped edges. Clean pages get none of them.', async () => {
  const { jpeg } = await examPage({}); const codes = (r: any) => r.quality.issues.map((i: any) => i.code);
  const big = async (q = BIG, desk?: [number, number, number]) => photographed(jpeg, q, CWB, CHB, desk); const clean = await processPage(await big(), { mode: 'document' }); assert.deepEqual(codes(clean).filter((c: string) => c !== 'steep_perspective'), [], JSON.stringify(clean.quality.issues));
  const blurred = await sharp(await big()).blur(9).jpeg().toBuffer(); assert.ok(codes(await processPage(blurred, { mode: 'document' })).includes('blurry'));
  const small = await sharp(jpeg).resize(560).jpeg().toBuffer(); const lowres = await processPage(await sharp(small).extend({ top: 20, bottom: 20, left: 20, right: 20, background: '#000' }).jpeg().toBuffer(), { mode: 'document' }); assert.ok(codes(lowres).includes('low_resolution'), codes(lowres).join());
  const dark = await sharp(await big()).linear(0.35, 0).jpeg().toBuffer(); assert.ok(codes(await processPage(dark, { mode: 'document' })).includes('poor_light'));
  const glareImg = await sharp(await big()).composite([{ input: await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 740, top: 1200 }]).jpeg().toBuffer(); assert.ok(codes(await processPage(glareImg, { mode: 'document' })).includes('glare'));
  // white paper on a white desk: the sheet cannot be found, and the page says so instead of pretending
  const whiteDesk = await big(BIG, [246, 244, 238]); const lost = await processPage(whiteDesk, { mode: 'document' }); assert.ok(['unsure', 'unchanged'].includes(lost.state)); if (lost.state === 'unsure') assert.ok(codes(lost).includes('missing_corners'));
  const edgeInk = await sharp(jpeg).composite([{ input: await sharp({ create: { width: 900, height: 60, channels: 3, background: '#111' } }).png().toBuffer(), left: 0, top: 0 }]).jpeg().toBuffer(); assert.ok(codes(await processPage(edgeInk, { mode: 'document', autoCrop: false })).includes('cropped_edges'));
});

test('manual corners rescue a photo the detector could not read, and rotate turns a page', async () => {
  const { jpeg } = await examPage({}); const CW = 1400, CH = 1800; const whiteDesk = await photographed(jpeg, QUAD, CW, CH, [246, 244, 238]);
  const corners = { tl: { x: QUAD[0].x / CW, y: QUAD[0].y / CH }, tr: { x: QUAD[1].x / CW, y: QUAD[1].y / CH }, br: { x: QUAD[2].x / CW, y: QUAD[2].y / CH }, bl: { x: QUAD[3].x / CW, y: QUAD[3].y / CH } };
  const fixed = await processPage(whiteDesk, { mode: 'document', corners }); assert.equal(fixed.state, 'manual'); assert.ok(fixed.quality.issues.every((i) => i.code !== 'missing_corners')); const after = await recall(fixed.enhanced); assert.ok(after['ink'] > 0.8 && after['pencil'] > 0.7, JSON.stringify(after));
  const bad = await processPage(whiteDesk, { mode: 'document', corners: { tl: { x: 0.5, y: 0.5 }, tr: { x: 0.4, y: 0.5 }, br: { x: 0.4, y: 0.6 }, bl: { x: 0.5, y: 0.6 } } }); assert.equal(bad.state, 'unsure');
  const turned = await processPage(jpeg, { mode: 'document', rotate: 90, autoCrop: false }); const m = await sharp(turned.enhanced).metadata(); assert.ok(m.height! > m.width!, 'a page turned onto its side is stood upright again'); assert.equal(turned.autoRotated, true);
});
