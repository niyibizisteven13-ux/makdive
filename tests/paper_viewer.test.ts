import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR', 'ACCOUNT_DIR', 'SHARES_DIR', 'SKILLS_DIR', 'CAPABILITY_REQUESTS_DIR', 'CORRECTIONS_DIR', 'SCAN_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40); process.env.APP_BASE_URL = 'https://makdive.example.org';
const { externalMarking: ext, examStore, examService, records } = await import('../server/runtime.ts') as any;
const { paperRouter } = await import('../server/routes/paperRoutes.ts');
const { createMcpHandler } = await import('../server/services/mcp/protocol.ts');
const { paperTools } = await import('../server/services/mcp/paperTools.ts');
const { paperViewerResource, VIEWER_URI } = await import('../server/services/mcp/paperViewer.ts');
const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
const { paperView, paperAdjust, paperRebuild } = await import('../server/runtime.ts') as any;
const { signPaper } = await import('../server/services/paperView.ts');
const U = 'lecturer-1';
const wait = async (c: () => Promise<boolean>, ms = 25000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c()) return true; await new Promise((r) => setTimeout(r, 150)); } return false; };

let examId = ''; let img: Buffer;
test.before(async () => {
  img = await sharp({ create: { width: 500, height: 700, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const made = await ext.createExam(U, { title: 'Economics final', course: 'ECON 201', idLabel: 'Student number' }); examId = made.examId;
  await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }, { number: '2', maxMarks: 2, criteria: [{ description: 'b', marks: 2 }] }] }); await ext.confirmDraftScheme(U, examId);
  for (const reg of ['REG001', 'REG002', 'REG003', 'REG004']) await ext.addScriptFile(U, examId, { name: `${reg}.jpg`, mime: 'image/jpeg', data: await sharp(img).modulate({ brightness: 1 - Number(reg.slice(-1)) * 0.01 }).jpeg().toBuffer(), registrationNumber: reg });
  const marks = (a: number, b: number) => [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: a, reason: 'r' }], feedback: `Question one feedback for the student (${a}/3).`, lostMarks: a < 3 ? 'Lost a mark on the method.' : '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null },
    { questionId: '2', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: b, reason: 'r' }], feedback: 'Question two feedback.', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }];
  for (const [reg, a, b] of [['REG001', 3, 2], ['REG002', 2, 1], ['REG003', 1, 1], ['REG004', 0, 0]] as const) await ext.proposeMarks(U, examId, { registrationNumber: reg, questions: marks(a, b) });
  await examService.overrideMark(U, examId, { submission: 'REG002', question: '1' }, { marks: 3, reason: 'Checked the working again' });
  await ext.finishMarking(U, examId); assert.ok(await wait(async () => Object.keys((await examStore.get(examId, U)).artifacts[0]?.candidatePdfs ?? {}).length === 4));
  await examService.release(U, examId, ['REG001', 'REG002', 'REG004']); // REG003 stays unreleased
  const exp = await examService.requestExport(U, examId); assert.ok(await wait(async () => { const e = await examStore.get(examId, U); return e.artifacts[0]?.resultRevision === e.resultRevision && Object.values(e.artifacts[0].candidatePdfStamps).every((s: any) => /released|draft/.test(s)); }));
  void exp; await records.syncExam(U, examId); await wait(async () => (await records.student(U, 'REG001')).entries[0].hasMarked);
  await records.setName(U, 'REG001', 'Alice Uwase'); await records.setName(U, 'REG002', 'Bob Mugisha'); await records.setName(U, 'REG003', 'Carol Ingabire'); await records.setName(U, 'REG004', 'Bob Mugisha');
});


const handle = createMcpHandler(paperTools({ paperView, adjust: paperAdjust, rebuild: paperRebuild }), { name: 'makdive', version: 't' }, [], [paperViewerResource(() => 'https://makdive.example.org')]);
const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
const rpc = async (method: string, params?: unknown, principal = who) => (await handle({ jsonrpc: '2.0', id: 1, method, params }, principal) as any).body.result;
const app = express(); app.use('/api/paper', paperRouter);
const server = app.listen(0); test.after(() => server.close());
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const show = async (reg: string, principal = who) => (await rpc('tools/call', { name: 'makdive_show_marked_paper', arguments: { examId, registrationNumber: reg } }, principal));

test('the connector offers the viewer as an app page and links the tool to it', async () => {
  const tools = (await rpc('tools/list')).tools; const t = tools.find((x: any) => x.name === 'makdive_show_marked_paper');
  assert.equal(t._meta.ui.resourceUri, VIEWER_URI); assert.equal(t._meta['openai/outputTemplate'], VIEWER_URI); assert.equal(t._meta['openai/widgetAccessible'], true); assert.equal(t.annotations.readOnlyHint, true);
  assert.equal(tools.find((x: any) => x.name === 'makdive_adjust_mark').annotations.readOnlyHint, false);
  const list = (await rpc('resources/list')).resources; assert.equal(list[0].uri, VIEWER_URI); assert.equal(list[0].mimeType, 'text/html;profile=mcp-app'); assert.deepEqual(list[0]._meta.ui.csp.resourceDomains, ['https://makdive.example.org']); assert.deepEqual(list[0]._meta['openai/widgetCSP'].resource_domains, ['https://makdive.example.org']);
  const read = (await rpc('resources/read', { uri: VIEWER_URI })).contents[0]; assert.match(read.text, /<!doctype html>/); assert.match(read.text, /makdive_adjust_mark/); assert.match(read.text, /Original writing/);
  assert.ok(!/https?:\/\/(?!makdive\.example)/.test(read.text.replace(/http:\/\/www\.w3\.org[^"']*/g, '')), 'the page loads nothing from any other site');
  assert.equal((await handle({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: VIEWER_URI } }, { userId: U, scopes: new Set(['other']) }) as any).body.error.code, -32002, 'hidden without the marking scope');
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).capabilities.resources.listChanged, false);
});

test('showing a paper returns structured data for the viewer, with registration numbers only', async () => {
  const r = await show('reg-001');  const d = r.structuredContent;
  assert.equal(d.ready, true); assert.equal(d.student.registrationNumber, 'REG001'); assert.equal(d.total, 5); assert.equal(d.grade, 'A'); assert.ok(d.markedPages >= 1); assert.deepEqual(d.questions.map((q: any) => [q.number, q.marks, q.maxMarks]), [['1', 3, 3], ['2', 2, 2]]);
  assert.match(d.pagesUrl, /^https?:\/\/[^/]+\/api\/paper\/[\w-]+\.[\w-]+$/); assert.equal(d.canChange, true);
  const everything = JSON.stringify(r); assert.ok(!everything.includes('Alice') && !everything.includes('Uwase'), 'names never reach the AI app');
  assert.match(r.content[0].text, /REG001: 5\/5/); assert.equal((await show('REG999')).structuredContent.ready, false);
});

test('page pictures: the right size for the screen, cleaned up, and only for a valid unexpired address', async () => {
  const d = (await show('REG001')).structuredContent; const get = async (u: string) => { const r = await fetch(u); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') }; };
  const small = await get(`${d.pagesUrl.replace(/^https?:\/\/[^/]+/, base())}/marked/1?w=640&e=1`); const big = await get(`${d.pagesUrl.replace(/^https?:\/\/[^/]+/, base())}/marked/1?w=1800&e=1`);
  assert.equal(small.status, 200); assert.equal(small.type, 'image/jpeg'); const ms = await sharp(small.buf).metadata(), mb = await sharp(big.buf).metadata();
  assert.ok(ms.width! <= 640, `phone size ${ms.width}`); assert.ok(mb.width! > ms.width!, 'a larger screen gets a larger picture'); assert.ok(small.buf.length < big.buf.length, 'and the phone picture is lighter');
  const orig = await get(`${d.pagesUrl.replace(/^https?:\/\/[^/]+/, base())}/original/1?w=1100`); assert.equal(orig.status, 200, 'the original writing is there to compare');
  const plain = await get(`${d.pagesUrl.replace(/^https?:\/\/[^/]+/, base())}/marked/1?w=1100`); const enh = await get(`${d.pagesUrl.replace(/^https?:\/\/[^/]+/, base())}/marked/1?w=1100&e=1`); assert.notDeepEqual(plain.buf, enh.buf, 'enhancing changes the picture');
  const token = d.pagesUrl.split('/api/paper/')[1]; const bad = await get(`${base()}/api/paper/${token.slice(0, -3)}xyz/marked/1`); assert.equal(bad.status, 403, 'a tampered address is refused');
  const old = signPaper('f'.repeat(40), { u: U, reg: 'REG001', entry: 'x' }, Date.now() - 3 * 3600_000); assert.equal((await get(`${base()}/api/paper/${old}/marked/1`)).status, 403, 'an address older than two hours is refused');
  const other = signPaper('f'.repeat(40), { u: 'someone-else', reg: 'REG001', entry: 'x' }); assert.notEqual((await get(`${base()}/api/paper/${other}/marked/1`)).status, 200, 'an address for another lecturer finds nothing');
  assert.equal((await get(`${base()}/api/paper/${token}/marked/1?w=99999`)).status, 200, 'an unknown size falls back to a safe one'); assert.equal((await get(`${base()}/api/paper/${token}/marked/999`)).status, 404);
});

test('changing a mark from the chat: checked against the scheme, recorded with the reason, total updated, other lecturers refused', async () => {
  const call = (args: object, principal = who) => rpc('tools/call', { name: 'makdive_adjust_mark', arguments: args }, principal);
  const ok = await call({ examId, registrationNumber: 'REG003', question: '1', marks: 3, reason: 'Method is right, slip in the last line' }); assert.equal(ok.structuredContent.ok, true); assert.equal(ok.structuredContent.before, 1); assert.equal(ok.structuredContent.after, 3); assert.equal(ok.structuredContent.total, 4); assert.match(ok.content[0].text, /changed from 1 to 3/);
  const tooMany = await call({ examId, registrationNumber: 'REG003', question: '1', marks: 9, reason: 'x' }); assert.equal(tooMany.structuredContent.ok, false); assert.match(tooMany.structuredContent.error, /worth 3/);
  const half = await call({ examId, registrationNumber: 'REG003', question: '1', marks: 2.25, reason: 'x' }); assert.equal(half.structuredContent.ok, false);
  assert.equal((await call({ examId, registrationNumber: 'REG003', question: '77', marks: 1, reason: 'x' })).structuredContent.ok, false);
  const exam = await examStore.get(examId, U); const sub = exam.submissions.find((s: any) => s.candidateId === 'REG003'); const q = exam.results[sub.id].questions.find((x: any) => x.number === '1'); assert.equal(q.override.marks, 3); assert.equal(q.override.reason, 'Method is right, slip in the last line'); assert.ok(exam.audit.some((a: any) => a.type === 'override' && a.after === 3));
  const stranger = await call({ examId, registrationNumber: 'REG003', question: '1', marks: 0, reason: 'x' }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) }); assert.ok(stranger.isError || stranger.structuredContent?.ok === false, 'another lecturer cannot change it');
  assert.equal((await examStore.get(examId, U)).results[sub.id].questions.find((x: any) => x.number === '1').override.marks, 3);
  await records.syncExam(U, examId); assert.ok(await wait(async () => { const r = await records.student(U, 'REG003'); return r.entries[0].total === 4; }, 20000), 'the record follows the new mark');
});

test('after new marks are drawn the viewer shows the NEW paper (the filed copy is refreshed on demand), and opening twice or at once gives the same answer', async () => {
  const sub = (await examStore.get(examId, U)).submissions.find((s: any) => s.candidateId === 'REG003'); const before = (await show('REG003')).structuredContent;
  await paperAdjust(U, examId, 'REG003', '1', 2, 'Rechecked the method'); await paperRebuild(U, examId);
  const redrawn = await wait(async () => { const e = await examStore.get(examId, U); const a = e.artifacts.find((x: any) => x.status === 'ready'); return !!a && a.resultRevision === e.resultRevision; }, 90000); if (!redrawn) { const e = await examStore.get(examId, U); console.log('DBG', e.resultRevision, JSON.stringify(e.artifacts.map((a: any) => [a.status, a.resultRevision, a.renderVersion, a.error]))); } assert.ok(redrawn, 'the paper was redrawn');
  const art = (await examStore.get(examId, U)).artifacts.find((x: any) => x.status === 'ready'); const want = art.candidatePdfStamps[sub.id]; assert.notEqual(want, before.version);
  const many = await Promise.all([1, 2, 3, 4].map(() => show('REG003'))); for (const m of many) { assert.equal(m.structuredContent.ready, true); assert.equal(m.structuredContent.state, 'ready'); }
  assert.ok(many.some((m) => m.structuredContent.version === want), 'the new drawing is shown'); const again = (await show('REG003')).structuredContent; assert.equal(again.version, want); assert.equal(again.updating, undefined); assert.equal(again.questions.find((q: any) => q.number === '1').marks, 2, 'with the new mark');
  assert.equal((await records.student(U, 'REG003')).entries[0].markedStamp, want, 'and the filed copy now matches what the exam drew');
});

test('a long multi-page paper opens promptly: the page count needs no drawing, and the last page is served', async () => {
  const { PDFDocument } = await import('pdf-lib'); const doc = await PDFDocument.create();
  for (let i = 1; i <= 14; i++) { const p = doc.addPage([595, 842]); p.drawImage(await doc.embedJpg(await sharp({ create: { width: 1240, height: 1754, channels: 3, background: { r: 250 - i, g: 248, b: 240 } } }).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1240" height="1754"><text x="100" y="200" font-size="60" fill="#223">page ${i} working ${i * 3}</text></svg>`) }]).jpeg({ quality: 90 }).toBuffer()), { x: 0, y: 0, width: 595, height: 842 }); }
  await ext.addScriptFile(U, examId, { name: 'REG010.pdf', mime: 'application/pdf', data: Buffer.from(await doc.save()), registrationNumber: 'REG010' });
  const crit = [{ criterionId: 'c1', awardedMarks: 2, reason: 'r' }]; await ext.proposeMarks(U, examId, { registrationNumber: 'REG010', questions: [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 3, reason: 'r' }], feedback: 'ok', lostMarks: '', path: null, level: null, holisticMarks: null, confidence: 0.9 }, { questionId: '2', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: crit, feedback: 'ok', lostMarks: '', path: null, level: null, holisticMarks: null, confidence: 0.9 }] });
  await ext.finishMarking(U, examId); assert.ok(await wait(async () => { const e = await examStore.get(examId, U); const a = e.artifacts.find((x: any) => x.status === 'ready'); const s = e.submissions.find((x: any) => x.candidateId === 'REG010'); return !!a && a.resultRevision === e.resultRevision && !!a.candidatePdfs[s.id]; }, 60000));
  const t0 = Date.now(); const r = (await show('REG010')).structuredContent; const ms = Date.now() - t0;
  assert.equal(r.ready, true, JSON.stringify(r)); assert.equal(r.originalPages, 14); assert.equal(r.markedPages, 15, '14 scanned pages plus the summary page'); assert.ok(ms < 8000, `opened in ${ms} ms`);
  const local = r.pagesUrl.replace('https://makdive.example.org', base()); const last = await fetch(`${local}/marked/15?w=640`); assert.equal(last.status, 200); assert.equal(last.headers.get('content-type'), 'image/jpeg'); assert.equal((await fetch(`${local}/marked/16?w=640`)).status, 404, 'a page that does not exist is not found, not a timeout');
  const t1 = Date.now(); const second = (await show('REG010')).structuredContent; assert.equal(second.ready, true); assert.ok(Date.now() - t1 <= ms + 50, 'the second opening is no slower');
});
