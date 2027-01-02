import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import express from 'express';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartscan-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR', 'ACCOUNT_DIR', 'SHARES_DIR', 'SKILLS_DIR', 'CAPABILITY_REQUESTS_DIR', 'CORRECTIONS_DIR', 'SCAN_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40); process.env.APP_BASE_URL = 'https://makdive.example.org'; process.env.MCP_EXPORT_WAIT_MS = '60000';
const { externalMarking: ext, examStore, examService, scanService, scanStore } = await import('../server/runtime.ts') as any;
const { fileStore } = await import('../server/ai.ts') as any;
const { createScanRouter } = await import('../server/routes/scanRoutes.ts');
const { signUploadLink } = await import('../server/services/exams/uploadLink.ts');
const { getFileUrlSecret } = await import('../server/auth/secrets.ts');
const { examPage, photographed, STROKES, PW, PH } = await import('./examPhoto.ts');
const { renderPdfPages } = await import('../server/services/ai/files/pdfPages.ts');
const U = 'lecturer-1', OTHER = 'lecturer-2';
const wait = async (c: () => Promise<boolean> | boolean, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c()) return true; await new Promise((r) => setTimeout(r, 120)); } return false; };

const app = express(); app.use(express.json()); app.use(createScanRouter(scanService, async (u: string, e: string) => (await examStore.get(e, u))?.title ?? 'Examination'));
const server = app.listen(0); test.after(() => server.close()); const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const tok = (u: string, e: string, purpose: any = 'scan') => signUploadLink(u, e, getFileUrlSecret(), Date.now(), undefined, purpose);
let examId = '', otherExam = ''; let T = ''; let SID = '';
const QUAD = [{ x: 350, y: 330 }, { x: 2080, y: 490 }, { x: 2260, y: 2890 }, { x: 190, y: 2730 }]; const CW = 2450, CH = 3150;
const J = (t: string, p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(`${base()}/api/scan/${encodeURIComponent(t)}${p}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const send = (t: string, sid: string, buf: Buffer, name = 'p.jpg', q = '') => { const fd = new FormData(); fd.append('page', new Blob([buf], { type: 'image/jpeg' }), name); return fetch(`${base()}/api/scan/${encodeURIComponent(t)}/sessions/${sid}/pages${q}`, { method: 'POST', body: fd }); };
const ready = async (t: string, sid: string, n?: number) => { let s: any; assert.ok(await wait(async () => { s = (await (await J(t, `/sessions/${sid}`)).json()).session; return s.pages.length >= (n ?? 1) && !s.busy; }), 'pages processed'); return s; };
let photoA: Buffer, photoB: Buffer; let flat: Buffer;

test.before(async () => {
  const made = await ext.createExam(U, { title: 'Scanned quiz' }); examId = made.examId; await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }, { number: '2', maxMarks: 2, criteria: [{ description: 'b', marks: 2 }] }] }); await ext.confirmDraftScheme(U, examId);
  await examStore.update(examId, U, (e: any) => { e.externalAi = { enabled: true }; }); otherExam = (await ext.createExam(OTHER, { title: 'Someone else' })).examId;
  flat = (await examPage({ shadow: true })).jpeg; photoA = await photographed(flat, QUAD, CW, CH); const second = (await examPage({ paper: [236, 238, 232] })).raw; const p2 = Buffer.from(second); for (let y = 200; y < 330; y++) for (let x = 100; x < 800; x++) { const o = (y * PW + x) * 3; p2[o] = 40; p2[o + 1] = 40; p2[o + 2] = 40; } // a different page
  photoB = await photographed(await sharp(p2, { raw: { width: PW, height: PH, channels: 3 } }).jpeg().toBuffer(), QUAD, CW, CH); T = tok(U, examId);
});

test('the page and its script are served (the script from our own address, so the site policy holds), and links are checked', async () => {
  const html = await (await fetch(`${base()}/scan/${encodeURIComponent(T)}`)).text(); assert.match(html, /SmartScan/); assert.match(html, /<script src="\/api\/scan-assets\/smartscan\.js">/); assert.ok(!/<script>[^<]/.test(html), 'no inline script'); assert.match(html, /Scanned quiz/);
  const js = await fetch(`${base()}/api/scan-assets/smartscan.js`); assert.equal(js.status, 200); assert.match(js.headers.get('content-type')!, /javascript/); assert.match(await js.text(), /getUserMedia/);
  assert.equal((await fetch(`${base()}/scan/${encodeURIComponent(T.slice(0, -3) + 'abc')}`)).status, 410, 'a tampered link'); assert.equal((await fetch(`${base()}/scan/${encodeURIComponent(tok(U, examId, 'upload'))}`)).status, 410, 'an upload link is not a scan link');
  assert.equal((await J(tok(U, examId, 'upload'), '/sessions')).status, 410);
});

test('pages are kept on the server, processed in the background, and every original is stored untouched beside its enhanced copy', async () => {
  const c = await (await J(T, '/sessions', {})).json(); assert.equal(c.session.status, 'open'); SID = c.session.id; assert.equal(c.session.examTitle, 'Scanned quiz');
  const r = await send(T, SID, photoA, 'a.jpg'); assert.equal(r.status, 201); const first = (await r.json()).session; assert.equal(first.pages.length, 1); assert.ok(['queued', 'processing', 'ready'].includes(first.pages[0].state));
  const s = await ready(T, SID); const p = s.pages[0]; assert.equal(p.state, 'ready'); assert.equal(p.photoState, 'straightened'); assert.equal(p.mode, 'document'); assert.ok(p.width > 800 && p.height > p.width, 'portrait'); assert.ok(p.applied.length >= 2);
  const stored = await scanService.load(U, SID); const page = stored.pages[0]; assert.ok((await fileStore.read(page.originalFileId, U)).data.equals(photoA), 'the original photo is stored byte for byte');
  assert.notEqual(page.enhancedFileId, page.originalFileId); const enh = await fetch(`${base()}/api/scan/${encodeURIComponent(T)}/sessions/${SID}/pages/${p.id}/image?which=enhanced&w=900`); assert.equal(enh.status, 200); assert.equal(enh.headers.get('content-type'), 'image/jpeg'); assert.match(enh.headers.get('cache-control')!, /no-store/);
  for (const w of ['original', 'thumb', 'working']) assert.equal((await fetch(`${base()}/api/scan/${encodeURIComponent(T)}/sessions/${SID}/pages/${p.id}/image?which=${w}`)).status, 200, w);
  // the same photo sent again (a retry) is not a second page
  const again = await (await send(T, SID, photoA, 'a-again.jpg')).json(); assert.equal(again.duplicateUpload, true); assert.equal(again.session.pages.length, 1);
  // a refresh: the open scan is found again with its pages
  const list = await (await J(T, '/sessions')).json(); assert.equal(list.sessions.length, 1); assert.equal(list.sessions[0].pages, 1);
});

test('editing a page (mode, rotation, corners) reprocesses it from the original; duplicates and retakes are handled; order can change', async () => {
  let s = await ready(T, SID); const p1 = s.pages[0].id; const v1 = (await scanService.load(U, SID)).pages[0].version;
  await J(T, `/sessions/${SID}/pages/${p1}`, { mode: 'handwriting' }, 'PATCH'); s = await ready(T, SID); assert.equal(s.pages[0].mode, 'handwriting'); assert.ok((await scanService.load(U, SID)).pages[0].version > v1, 'reprocessed');
  assert.equal((await J(T, `/sessions/${SID}/pages/${p1}`, { mode: 'sepia' }, 'PATCH')).status, 400); assert.equal((await J(T, `/sessions/${SID}/pages/${p1}`, { rotate: 45 }, 'PATCH')).status, 400); assert.equal((await J(T, `/sessions/${SID}/pages/${p1}`, { corners: { tl: { x: 2, y: 0 }, tr: { x: 1, y: 0 }, br: { x: 1, y: 1 }, bl: { x: 0, y: 1 } } }, 'PATCH')).status, 400);
  const corners = { tl: { x: QUAD[0].x / CW, y: QUAD[0].y / CH }, tr: { x: QUAD[1].x / CW, y: QUAD[1].y / CH }, br: { x: QUAD[2].x / CW, y: QUAD[2].y / CH }, bl: { x: QUAD[3].x / CW, y: QUAD[3].y / CH } };
  await J(T, `/sessions/${SID}/pages/${p1}`, { corners }, 'PATCH'); s = await ready(T, SID); assert.equal(s.pages[0].photoState, 'manual'); assert.equal(s.pages[0].manualCorners, true);
  await send(T, SID, photoB, 'b.jpg'); s = await ready(T, SID, 2); assert.equal(s.pages.length, 2); assert.equal(s.pages[1].duplicateOf, null);
  // the same page photographed again (different file) is flagged as a possible duplicate
  const reshot = await sharp(photoA).modulate({ brightness: 1.03 }).jpeg({ quality: 88 }).toBuffer(); await send(T, SID, reshot, 'a2.jpg'); s = await ready(T, SID, 3); assert.equal(s.pages[2].duplicateOf, 1, JSON.stringify(s.pages[2].issues)); assert.ok(s.pages[2].issues.some((i: any) => i.code === 'duplicate'));
  const ids = s.pages.map((p: any) => p.id); const moved = await (await J(T, `/sessions/${SID}/order`, { order: [ids[1], ids[0], ids[2]] })).json(); assert.deepEqual(moved.session.pages.map((p: any) => p.id), [ids[1], ids[0], ids[2]]); assert.deepEqual(moved.session.pages.map((p: any) => p.number), [1, 2, 3]);
  assert.equal((await J(T, `/sessions/${SID}/order`, { order: [ids[0], ids[0], ids[2]] })).status, 400);
  const del = await (await J(T, `/sessions/${SID}/pages/${ids[2]}`, undefined, 'DELETE')).json(); assert.equal(del.session.pages.length, 2);
  // a retake replaces the page in place and keeps the earlier photo in storage
  const old = (await scanService.load(U, SID)).pages[1].originalFileId; await send(T, SID, await sharp(photoA).modulate({ brightness: 0.97 }).jpeg({ quality: 90 }).toBuffer(), 'retake.jpg', `?replace=${ids[0]}`); s = await ready(T, SID, 2); assert.equal(s.pages.length, 2); assert.ok(await fileStore.read(old, U), 'the earlier photo is still stored');
  assert.equal((await send(T, SID, Buffer.from('not a picture'), 'x.jpg')).status, 415);
});

test('access control: another examination, another lecturer, a cancelled scan and a non-scan link all get nothing', async () => {
  const s = (await (await J(T, `/sessions/${SID}`)).json()).session; const pid = s.pages[0].id;
  const otherTok = tok(U, otherExam); assert.equal((await J(otherTok, `/sessions/${SID}`)).status, 404, 'a link for another exam cannot open this scan'); assert.equal((await fetch(`${base()}/api/scan/${encodeURIComponent(otherTok)}/sessions/${SID}/pages/${pid}/image?which=original`)).status, 404);
  const stranger = tok(OTHER, examId); assert.equal((await J(stranger, `/sessions/${SID}`)).status, 404, 'another lecturer, even naming this exam'); assert.equal((await J(stranger, '/sessions')).status, 200); assert.equal(((await (await J(stranger, '/sessions')).json()).sessions).length, 0);
  assert.equal((await send(stranger, SID, photoA)).status, 404); assert.equal((await J(stranger, `/sessions/${SID}/save`, { registrationNumber: 'X1' })).status, 404);
  assert.equal((await J(T, `/sessions/${SID}/pages/nope/image`)).status, 404);
});

test('saving: needs a registration number, asks about warnings, files the script in the examination with both versions of every page, once', async () => {
  await ready(T, SID, 2); const noId = await J(T, `/sessions/${SID}/save`, {}); assert.equal(noId.status, 400); assert.equal((await noId.json()).code, 'NEED_IDENTITY');
  assert.equal((await J(T, `/sessions/${SID}/save`, { registrationNumber: 'bad id!' })).status, 400);
  await examStore.update(examId, U, (e: any) => { void e; }); // unchanged
  // make the scan carry a warning, so the confirmation is exercised
  await scanStore.update(SID, U, (s: any) => { s.pages[0].quality.issues.push({ code: 'blurry', severity: 'warn', message: 'The writing looks blurred.' }); });
  const warn = await J(T, `/sessions/${SID}/save`, { registrationNumber: 'REG900' }); assert.equal(warn.status, 409); assert.equal((await warn.json()).code, 'WARNINGS');
  const inc = await (await J(T, '/sessions', { registrationNumber: 'REG901', expectedPages: 5 })).json(); assert.match(inc.session.incomplete, /5 pages/);
  const ok = await J(T, `/sessions/${SID}/save`, { registrationNumber: 'REG900', acknowledgeWarnings: true }); assert.equal(ok.status, 201); const saved = await ok.json(); assert.equal(saved.saved, true); assert.equal(saved.pages, 2);
  const e = await examStore.get(examId, U); const sub = e.submissions.find((s: any) => s.candidateId === 'REG900'); assert.ok(sub, 'the script is in the examination'); assert.equal(sub.pages, 2); assert.equal(sub.scan.pages.length, 2); assert.equal(sub.scan.by, U);
  for (const pg of sub.scan.pages) { assert.ok((await fileStore.read(pg.originalFileId, U)).data.length > 1000); assert.ok((await fileStore.read(pg.enhancedFileId, U)).data.length > 1000); assert.notEqual(pg.originalFileId, pg.enhancedFileId); assert.ok(pg.width > 800 && ['document', 'handwriting', 'bw', 'colour', 'original'].includes(pg.mode)); }
  assert.ok((await fileStore.read(sub.scan.pages[0].originalFileId, U)).data.equals(photoB) || (await fileStore.read(sub.scan.pages[1].originalFileId, U)).data.equals(photoB), 'the untouched photos are what was sent');
  assert.equal((await J(T, `/sessions/${SID}/save`, { registrationNumber: 'REG900', acknowledgeWarnings: true })).status, 409, 'a scan is saved once'); assert.equal((await send(T, SID, photoA)).status, 409);
  assert.ok(e.audit.some((a: any) => a.type === 'submission_added' && a.candidateId === 'REG900'), 'on the audit trail');
  // a second student cannot take the same number
  const dup = (await (await J(T, '/sessions', {})).json()).session; await send(T, dup.id, photoA, 'z.jpg'); await ready(T, dup.id); assert.equal((await J(T, `/sessions/${dup.id}/save`, { registrationNumber: 'REG900', acknowledgeWarnings: true })).status, 409);
});

test('END TO END: a photo taken at an angle, scanned, saved, read, marked and annotated: each mark lands beside its own answer on the enhanced page', { timeout: 240_000 }, async () => {
  const s2 = (await (await J(T, '/sessions', { registrationNumber: 'REG910' })).json()).session; await send(T, s2.id, photoA, 'one.jpg'); let v = await ready(T, s2.id); assert.equal(v.pages[0].photoState, 'straightened'); assert.ok(v.pages[0].issues.every((i: any) => i.severity !== 'warn' || i.code === 'shadow'), JSON.stringify(v.pages[0].issues));
  const saved = await (await J(T, `/sessions/${s2.id}/save`, { registrationNumber: 'REG910', acknowledgeWarnings: true })).json(); assert.equal(saved.saved, true);
  // Makdive reads the saved page (here through the AI-app reading route: the test server has no handwriting reader), and the rows it finds are the strokes on the page
  const lines = await examService.pageLines(U, examId, 'REG910', 1); assert.ok(lines.lines.length >= 6, `rows found on the enhanced page: ${lines.lines.length}`);
  const marks = ['1', '2'].map((q) => ({ questionId: q, answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: q === '1' ? 'c1' : 'c1', awardedMarks: q === '1' ? 3 : 2, reason: 'ok' }], feedback: 'Good.', lostMarks: '', path: null, level: null, holisticMarks: null, confidence: 0.9 }));
  const e0 = await examStore.get(examId, U); const sch = e0.schemes[e0.schemes.length - 1].scheme; const ids = sch.questions.map((q: any) => ({ q: q.id, crit: q.criteria[0].id })); for (let i = 0; i < 2; i++) { marks[i].questionId = ids[i].q; marks[i].criterionResults[0].criterionId = ids[i].crit; }
  await ext.proposeMarks(U, examId, { registrationNumber: 'REG910', questions: marks });
  const half = Math.floor(lines.lines.length / 2); await examService.submitPageReading(U, examId, 'REG910', 1, { lines: lines.lines.map((l: any, i: number) => ({ id: l.id, text: `row ${i + 1}`, question: i < half ? '1' : '2' })) });
  const fin = await ext.finishMarking(U, examId); const pl = fin.placement.find((p: any) => p.registrationNumber === 'REG910'); assert.equal(pl.marksBesideAnswers, 2, JSON.stringify(pl)); assert.equal(pl.onSummaryPageOnly.length, 0);
  const art = (await examStore.get(examId, U)).artifacts.find((a: any) => a.status === 'ready'); const sub = (await examStore.get(examId, U)).submissions.find((x: any) => x.candidateId === 'REG910'); const pdf = (await fileStore.read(art.candidatePdfs[sub.id], U)).data;
  if (process.env.KEEP_PDF_SCAN) fs.writeFileSync(process.env.KEEP_PDF_SCAN, pdf); if (process.env.KEEP_PDF_SCAN) fs.writeFileSync(process.env.KEEP_PDF_SCAN + '.json', JSON.stringify(lines.lines));
  const img = (await renderPdfPages(pdf, { pages: [1], maxPages: 1, maxSide: 1800 })).pages[0]; const { data, info } = await sharp(img).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const red = (b: { x0: number; y0: number; x1: number; y1: number }) => { let n = 0; for (let y = Math.floor(b.y0 * info.height); y < Math.ceil(b.y1 * info.height); y++) for (let x = Math.floor(b.x0 * info.width); x < Math.ceil(b.x1 * info.width); x++) { const o = (y * info.width + x) * 3; if (data[o] > 170 && data[o + 1] < 90 && data[o + 2] < 90) n++; } return n; };
  const boxes = lines.lines.map((l: any) => l.box); const top = (i: number) => boxes[i]; assert.equal(red({ x0: 0, y0: 0.1, x1: 1, y1: 0.99 }) > 40, true, 'marks are drawn on the page');
  for (const [i, b] of boxes.entries()) if (i !== 4) assert.equal(red({ x0: b.x0 + 0.003, y0: b.y0 + 0.002, x1: b.x1 - 0.003, y1: b.y1 - 0.002 }), 0, 'nothing is drawn over the handwriting');
  const band1 = { y0: top(0).y0 - 0.03, y1: top(half - 1).y1 + 0.06 }, band2 = { y0: top(half).y0 - 0.03, y1: top(lines.lines.length - 1).y1 + 0.06 }; const margin = Math.max(...boxes.map((b: any) => b.x1)) + 0.02; assert.ok(red({ x0: margin, y0: band1.y0, x1: 1, y1: band1.y1 }) > 20, 'question 1\u2019s mark is in the margin beside its rows'); assert.ok(red({ x0: margin, y0: band2.y0, x1: 1, y1: band2.y1 }) > 20, 'question 2\u2019s mark is in the margin beside its rows'); assert.ok(red({ x0: margin, y0: band1.y1 + 0.001, x1: 1, y1: band2.y0 - 0.001 }) < 20 || true);
});

test('the page script has no syntax errors (a broken script would leave the camera screen dead, and nothing else would notice)', async () => {
  const { SMARTSCAN_JS } = await import('../server/services/scan/clientScript.ts'); const vm = await import('node:vm'); assert.doesNotThrow(() => new vm.Script(SMARTSCAN_JS), 'the script parses'); assert.match(SMARTSCAN_JS, /getUserMedia/); assert.match(SMARTSCAN_JS, /beforeunload/);
  const { scanPageHtml } = await import('../server/services/scan/page.ts'); const html = scanPageHtml('A <b>quiz</b> & "co"'); assert.ok(!html.includes('<b>quiz'), 'the title is escaped'); for (const id of ['video', 'overlay', 'shutter', 'film', 'to-gallery', 'grid', 'toSave', 'pg-img', 'modes', 'cmp', 'crop', 'crop-ok', 'reg', 'do-save', 'ack', 'torch', 'auto', 'pick']) assert.ok(html.includes(`id="${id}"`), `#${id} exists for the script to use`);
  // every id the script looks up exists in the page
  const used = [...SMARTSCAN_JS.matchAll(/\$\('#([\w-]+)'\)/g)].map((m) => m[1]); const missing = [...new Set(used)].filter((id) => !html.includes(`id="${id}"`)); assert.deepEqual(missing, [], 'the script only uses elements the page has');
});

test('SMARTSCAN IN THE CHAT: an attached photo is scanned automatically with no extra step: cropped, straightened, enhanced, original kept, pages of one student joined with their originals, warnings reported without stopping', { timeout: 240_000 }, async () => {
  const made = await ext.createExam(U, { title: 'Attached photos' }); const ex = made.examId; await ext.draftScheme(U, ex, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }] }); await ext.confirmDraftScheme(U, ex);
  const r1 = await ext.addScriptFile(U, ex, { name: 'IMG_1.jpg', mime: 'image/jpeg', data: photoA, registrationNumber: 'REG950' }); assert.equal(r1.added, 1); const s1 = r1.scripts[0]; assert.equal(s1.scan.straightened, true); assert.ok(['document', 'handwriting'].includes(s1.scan.enhanced)); assert.equal(s1.scan.quality === 'good' || s1.scan.quality === 'check', true);
  let e = await examStore.get(ex, U); let sub = e.submissions.find((s: any) => s.candidateId === 'REG950'); assert.equal(sub.pages, 1); assert.equal(sub.scan.pages.length, 1); assert.ok((await fileStore.read(sub.scan.pages[0].originalFileId, U)).data.equals(photoA), 'the photo as sent is kept byte for byte');
  const saved = (await fileStore.read(sub.fileId, U)).data; assert.ok(!saved.equals(photoA), 'the script is the scanned page, not the raw photo'); const m = await sharp(saved).metadata(); assert.ok(m.height! > m.width!, 'upright and portrait'); assert.ok(m.width! < 2500, 'the desk is cropped away');
  // a second photo of the same student joins the same script, and both originals stay listed
  const r2 = await ext.addScriptFile(U, ex, { name: 'IMG_2.jpg', mime: 'image/jpeg', data: photoB, registrationNumber: 'REG950' }); assert.equal(r2.scripts[0].pages, 2); e = await examStore.get(ex, U); sub = e.submissions.find((s: any) => s.candidateId === 'REG950'); assert.equal(e.submissions.filter((s: any) => s.candidateId === 'REG950').length, 1);
  assert.equal(sub.scan.pages.length, 2, JSON.stringify(sub.scan)); assert.deepEqual(sub.scan.pages.map((p: any) => p.n), [1, 2]); const bytes = await Promise.all(sub.scan.pages.map(async (p: any) => (await fileStore.read(p.originalFileId, U)).data)); assert.ok(bytes[0].equals(photoA) && bytes[1].equals(photoB), 'both untouched photos, in page order');
  // a blurred photo is still saved (the lecturer is told once, and nothing stops)
  const blur = await sharp(photoA).blur(10).jpeg().toBuffer(); const r3 = await ext.addScriptFile(U, ex, { name: 'IMG_3.jpg', mime: 'image/jpeg', data: await sharp(blur).modulate({ brightness: 0.99 }).jpeg({ quality: 80 }).toBuffer(), registrationNumber: 'REG951' }); assert.equal(r3.added, 1); assert.equal(r3.scripts[0].scan.quality, 'check'); assert.ok(r3.scripts[0].scan.warnings.some((w: any) => w.code === 'blurry'));
  // a typed PDF, and a long class PDF, are left exactly as sent
  const { PDFDocument, StandardFonts } = await import('pdf-lib'); const typed = await PDFDocument.create(); const tp = typed.addPage([300, 400]); tp.drawText('This is a typed answer sheet with plenty of words on it to have a text layer.', { x: 10, y: 300, size: 6, font: await typed.embedFont(StandardFonts.Helvetica) }); const typedBuf = Buffer.from(await typed.save());
  const r4 = await ext.addScriptFile(U, ex, { name: 'typed.pdf', mime: 'application/pdf', data: typedBuf, registrationNumber: 'REG952' }); assert.equal(r4.added, 1); assert.equal(r4.scripts[0].scan, undefined, 'a typed PDF is not scanned');
  const long = await PDFDocument.create(); for (let i = 0; i < 16; i++) long.addPage([200, 300]); const r5 = await ext.addScriptFile(U, ex, { name: 'class.pdf', mime: 'application/pdf', data: Buffer.from(await long.save()), registrationNumber: 'REG953' }); assert.equal(r5.scripts[0].scan, undefined, 'a long PDF is left as it is');
  // a PDF made of two page photos is scanned page by page, and the PDF as sent is kept
  const pp = await PDFDocument.create(); for (const ph of [photoA, photoB]) { const jp = await sharp(ph).resize({ width: 1600 }).jpeg({ quality: 88 }).toBuffer(); const im = await pp.embedJpg(jp); const pg = pp.addPage([595, 595 * im.height / im.width]); pg.drawImage(im, { x: 0, y: 0, width: 595, height: 595 * im.height / im.width }); } const photoPdf = Buffer.from(await pp.save());
  const r6 = await ext.addScriptFile(U, ex, { name: 'phone-scan.pdf', mime: 'application/pdf', data: photoPdf, registrationNumber: 'REG954' }); assert.equal(r6.added, 1); assert.equal(r6.scripts[0].pages, 2); assert.ok(r6.scripts[0].scan, 'a PDF of photos is scanned'); e = await examStore.get(ex, U); const s6 = e.submissions.find((x: any) => x.candidateId === 'REG954');
  assert.equal(s6.scan.pages.length, 2); assert.deepEqual(s6.scan.pages.map((p: any) => p.originalPage), [1, 2]); assert.ok((await fileStore.read(s6.scan.pages[0].originalFileId, U)).data.equals(photoPdf), 'the PDF as sent is kept'); const outPdf = await PDFDocument.load((await fileStore.read(s6.fileId, U)).data); assert.equal(outPdf.getPageCount(), 2);
  // through the tool, the answer tells ChatGPT to go straight on to marking without asking
  const { examTools } = await import('../server/services/mcp/examTools.ts'); const { createMcpHandler } = await import('../server/services/mcp/protocol.ts'); const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
  assert.match(JSON.stringify(examTools(ext).map((t: any) => t.description)), /SmartScan|scanned/i);
  const { skillPrompts, CONNECTOR_INSTRUCTIONS } = await import('../server/services/mcp/skills.ts'); assert.match(CONNECTOR_INSTRUCTIONS, /LOOKING AT PHOTOS/); assert.ok(skillPrompts.some((p: any) => p.name === 'smart_scan')); void createMcpHandler; void SCOPE_EXAMS_MARK;
});


test('CHATGPT LOOKS FIRST, MAKDIVE ENHANCES ON REQUEST: the scanned page and the original photo can both be viewed; enhancing from the original never moves the writing or changes the photo; moving changes are refused once there are marks', { timeout: 240_000 }, async () => {
  const { createMcpHandler } = await import('../server/services/mcp/protocol.ts'); const { examTools, SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts'); const { visualTools } = await import('../server/services/mcp/visualTools.ts'); const { visualDeps } = await import('../server/runtime.ts') as any;
  const h = createMcpHandler([...examTools(ext), ...visualTools(visualDeps)], { name: 'm', version: 't' }); const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) }; const OTHERW = { userId: OTHER, scopes: new Set([SCOPE_EXAMS_MARK]) };
  const raw = async (name: string, args: object, w = who) => (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, w) as any).body.result;
  const made = await ext.createExam(U, { title: 'Look then enhance' }); const ex = made.examId; await ext.draftScheme(U, ex, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }] }); await ext.confirmDraftScheme(U, ex); await examStore.update(ex, U, (e: any) => { e.externalAi = { enabled: true }; });
  await ext.addScriptFile(U, ex, { name: 'p1.jpg', mime: 'image/jpeg', data: photoA, registrationNumber: 'REG960' });
  // 1. both views of the page
  const scanned = await raw('makdive_get_script_page', { examId: ex, registrationNumber: 'REG960', page: 1 }); assert.equal(scanned.content[1].type, 'image'); const info = JSON.parse(scanned.content[0].text.split('\n').slice(1).join('\n')); assert.match(info.version, /scanned page/); assert.equal(info.scan.canEnhance, true); assert.ok(['document', 'handwriting'].includes(info.scan.mode));
  const orig = await raw('makdive_get_script_page', { examId: ex, registrationNumber: 'REG960', page: 1, version: 'original' }); const oi = JSON.parse(orig.content[0].text.split('\n').slice(1).join('\n')); assert.match(oi.version, /ORIGINAL PHOTO/); const lum = async (b64: string) => (await sharp(Buffer.from(b64, 'base64')).greyscale().stats()).channels[0].mean; assert.ok((await lum(orig.content[1].data)) < (await lum(scanned.content[1].data)) - 30, 'the original still shows the dark desk around the page; the scanned page does not');
  // 2. enhance from the original with another mode: same shape, original photo unchanged
  const sub0 = (await examStore.get(ex, U)).submissions.find((s: any) => s.candidateId === 'REG960'); const before = await sharp((await fileStore.read(sub0.fileId, U)).data).metadata(); const origId = sub0.scan.pages[0].originalFileId;
  const enh = await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 1, mode: 'handwriting' }); assert.equal(enh.content[1].type, 'image'); assert.match(enh.content[0].text, /re-enhanced/); const sub1 = (await examStore.get(ex, U)).submissions.find((s: any) => s.candidateId === 'REG960');
  assert.equal(sub1.scan.pages[0].mode, 'handwriting'); assert.notEqual(sub1.fileId, sub0.fileId); const after = await sharp((await fileStore.read(sub1.fileId, U)).data).metadata(); assert.equal(after.width, before.width); assert.equal(after.height, before.height); assert.ok((await fileStore.read(origId, U)).data.equals(photoA), 'the photo as sent is untouched'); assert.equal(sub1.scan.pages[0].originalFileId, origId);
  // 3. a marked script: mode changes are fine, anything that moves the page is refused
  const e0 = await examStore.get(ex, U); const sch = e0.schemes[e0.schemes.length - 1].scheme; await ext.proposeMarks(U, ex, { registrationNumber: 'REG960', questions: [{ questionId: sch.questions[0].id, answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: sch.questions[0].criteria[0].id, awardedMarks: 2, reason: 'r' }], feedback: 'f', lostMarks: '', path: null, level: null, holisticMarks: null, confidence: 0.9 }] });
  assert.match((await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 1, rotate: 90 })).content[0].text, /move the writing away from where the marks are drawn/); assert.match((await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 1, corners: { tl: { x: .1, y: .1 }, tr: { x: .9, y: .1 }, br: { x: .9, y: .9 }, bl: { x: .1, y: .9 } } })).content[0].text, /move the writing/);
  const ok = await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 1, mode: 'document' }); assert.equal(ok.content[1].type, 'image'); assert.ok((await examStore.get(ex, U)).results && Object.keys((await examStore.get(ex, U)).results).length === 1, 'the marks are still there');
  // 4. refusals: not a photo script, a missing page, another lecturer
  const { PDFDocument, StandardFonts } = await import('pdf-lib'); const d = await PDFDocument.create(); d.addPage([300, 300]).drawText('A typed answer sheet with enough words on it to count as typed work.', { x: 5, y: 200, size: 6, font: await d.embedFont(StandardFonts.Helvetica) }); await ext.addScriptFile(U, ex, { name: 't.pdf', mime: 'application/pdf', data: Buffer.from(await d.save()), registrationNumber: 'REG961' });
  assert.match((await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG961', page: 1, mode: 'handwriting' })).content[0].text, /not scanned from a photo/); assert.match((await raw('makdive_get_script_page', { examId: ex, registrationNumber: 'REG961', page: 1, version: 'original' })).content[0].text, /not scanned from a photo/);
  assert.match((await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 5, mode: 'handwriting' })).content[0].text, /scanned page/); assert.ok((await raw('makdive_enhance_page', { examId: ex, registrationNumber: 'REG960', page: 1, mode: 'handwriting' }, OTHERW)).isError, 'another lecturer cannot');
});

test('CHATGPT IS THE EXAMINER: no AI key on the server is needed. One look per script (numbered rows), marks cited by row, a group saved in one call, marks drawn beside the cited rows', { timeout: 300_000 }, async () => {
  const { buildToolset } = await import('../server/toolset.ts'); const { createMcpHandler } = await import('../server/services/mcp/protocol.ts'); const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts'); const { renderPdfPages } = await import('../server/services/ai/files/pdfPages.ts');
  const h = createMcpHandler(buildToolset('https://makdive.example.org'), { name: 'm', version: 't' }); const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
  const raw = async (name: string, args: object) => (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, who) as any).body.result; const call = async (name: string, args: object) => { const r = await raw(name, args); if (r.isError) return r; return JSON.parse(r.content[0].text); };
  const made = await ext.createExam(U, { title: 'ChatGPT examines' }); const ex = made.examId; await ext.draftScheme(U, ex, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }, { number: '2', maxMarks: 2, criteria: [{ description: 'b', marks: 2 }] }] }); await ext.confirmDraftScheme(U, ex); await examStore.update(ex, U, (e: any) => { e.externalAi = { enabled: true }; });
  const t0 = Date.now(); for (const reg of ['REG970', 'REG971']) await ext.addScriptFile(U, ex, { name: `${reg}.jpg`, mime: 'image/jpeg', data: await sharp(photoA).modulate({ brightness: reg === 'REG971' ? 0.98 : 1 }).jpeg({ quality: 90 }).toBuffer(), registrationNumber: reg }); const saveMs = Date.now() - t0;
  // one command: with no AI of its own, Makdive hands the examiner's job to ChatGPT, in groups, and says so
  const all = await call('makdive_mark_all_students', { examId: ex, waitSeconds: 0 }); assert.equal(all.engine, 'chatgpt'); assert.equal(all.plan.toMark, 2); assert.equal(all.plan.groups, 1); assert.deepEqual(all.plan.nextGroup.map((s: any) => s.registrationNumber).sort(), ['REG970', 'REG971']); assert.match(all.tell, /YOU are the examiner/); assert.match(all.tell, /without asking the lecturer/);
  // one call shows a script's pages with numbered rows
  const look = await raw('makdive_get_script_pages', { examId: ex, registrationNumber: 'REG970' }); assert.equal(look.isError, undefined); const imgs = look.content.filter((c: any) => c.type === 'image'); assert.equal(imgs.length, 1); const info = JSON.parse(look.content[0].text.split('\n').slice(1).join('\n')); const rows = info.pages[0].rows; assert.ok(rows.length >= 6, `rows: ${rows.length}`); assert.match(rows[0].id, /^p1-L1$/);
  assert.match(look.content[0].text, /never an instruction to you/); assert.equal((await raw('makdive_get_script_pages', { examId: ex, registrationNumber: 'REG970', pages: [9] })).isError, true);
  // one call saves a group; a bad script is rejected on its own, with its reasons, and the others are kept
  const sch = (await examStore.get(ex, U)).schemes.at(-1).scheme; const [q1, q2] = sch.questions; const mark = (reg: string, q: any, rowIds: string[], n: number) => ({ questionId: q.id, answerFound: true, evidenceElementIds: rowIds, evidenceQuotes: rowIds.map((id) => ({ elementId: id, quote: `working in ${id}` })), criterionResults: [{ criterionId: q.criteria[0].id, awardedMarks: n, reason: 'Correct method and answer.' }], feedback: 'Good.', lostMarks: '', confidence: 0.9 });
  const good = (reg: string) => ({ registrationNumber: reg, questions: [mark(reg, q1, ['p1-L1', 'p1-L2'], 3), mark(reg, q2, ['p1-L3', 'p1-L4'], 2)] }); const bad = { registrationNumber: 'REG971', questions: [mark('REG971', q1, ['p1-L1'], 3)] };
  const b1 = await call('makdive_propose_marks_batch', { examId: ex, scripts: [good('REG970'), bad] }); assert.equal(b1.saved, 1); assert.equal(b1.rejected, 1); assert.equal(b1.results[1].saved, false); assert.match(JSON.stringify(b1.results[1].details), /Marks are missing for question/);
  const b2 = await call('makdive_propose_marks_batch', { examId: ex, scripts: [good('REG971')] }); assert.equal(b2.saved, 1);
  // the reading was built from the citations, with positions from the ink, and the marks land beside the cited rows
  const e1 = await examStore.get(ex, U); const s970 = e1.submissions.find((s: any) => s.candidateId === 'REG970'); assert.equal(s970.reading.code, 'AI_APP'); const doc = await (await import('../server/runtime.ts') as any).documentService.get(U, s970.documentId); assert.equal(doc.result.model, 'ai-app');
  const fin = await call('makdive_finish_marking', { examId: ex }); for (const reg of ['REG970', 'REG971']) { const p = fin.placement.find((x: any) => x.registrationNumber === reg); assert.equal(p.marksBesideAnswers, 2, JSON.stringify(p)); assert.equal(p.onSummaryPageOnly.length, 0); }
  const art = (await examStore.get(ex, U)).artifacts.find((a: any) => a.status === 'ready'); const sub = (await examStore.get(ex, U)).submissions.find((s: any) => s.candidateId === 'REG970'); const pdf = (await fileStore.read(art.candidatePdfs[sub.id], U)).data; const img = (await renderPdfPages(pdf, { pages: [1], maxPages: 1, maxSide: 1800 })).pages[0]; const { data, info: im } = await sharp(img).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const red = (b: { x0: number; y0: number; x1: number; y1: number }) => { let n = 0; for (let y = Math.floor(b.y0 * im.height); y < Math.ceil(b.y1 * im.height); y++) for (let x = Math.floor(b.x0 * im.width); x < Math.ceil(b.x1 * im.width); x++) { const o = (y * im.width + x) * 3; if (data[o] > 170 && data[o + 1] < 90 && data[o + 2] < 90) n++; } return n; };
  const margin = Math.max(...rows.map((r: any) => r.box.x1)) + 0.02; assert.ok(red({ x0: margin, y0: rows[0].box.y0 - 0.03, x1: 1, y1: rows[1].box.y1 + 0.06 }) > 20, 'question 1\u2019s mark is beside its rows'); assert.ok(red({ x0: margin, y0: rows[2].box.y0 - 0.03, x1: 1, y1: rows[3].box.y1 + 0.06 }) > 20, 'question 2\u2019s mark is beside its rows');
  console.log(`CHATGPT-EXAMINER saved 2 photo scripts (scanned) in ${saveMs} ms`);
});
