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
const { externalMarking: ext, examStore, examService, records, shares } = await import('../server/runtime.ts') as any;
const { publicShareRouter, sharesRouter } = await import('../server/routes/shareRoutes.ts');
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

const app = express(); app.use(express.json()); app.use((req, _res, next) => { (req as any).user = { userId: (req.headers['x-user'] as string) || U }; next(); });
app.use('/api/share', publicShareRouter); app.use('/api/shares', sharesRouter);
const server = app.listen(0); test.after(() => server.close());
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
async function call(method: string, url: string, body?: unknown, user = U) { const r = await fetch(base() + url, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body === undefined ? undefined : JSON.stringify(body) }); const buf = Buffer.from(await r.arrayBuffer()); let json: any = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* image */ } return { status: r.status, json, buf, headers: r.headers }; }
const tokenOf = (link: string) => link.split('/s/')[1];

test('the lecturer makes one class link with no secret; the student says who they are and sees only their own released result', async () => {
  const made = await call('POST', '/api/shares', { examId, days: 7 }); assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.match(made.json.link, /^https:\/\/makdive\.example\.org\/s\/[\w-]{40,}$/); assert.equal(made.json.scope, 'class'); assert.equal(made.json.pin, false); assert.equal(made.json.identity, 'either');
  const t = tokenOf(made.json.link);
  const info = (await call('GET', `/api/share/${t}/info`)).json; assert.equal(info.title, 'Economics final'); assert.equal(info.idLabel, 'Student number'); assert.equal(info.needsPin, false); assert.ok(!JSON.stringify(info).includes('Alice'), 'the page before sign-in holds no student data');
  const byId = (await call('POST', `/api/share/${t}/open`, { id: ' reg-001 ' })).json; assert.equal(byId.released, true); assert.equal(byId.total, 5); assert.equal(byId.maxTotal, 5); assert.equal(byId.grade, 'A'); assert.equal(byId.student.name, 'Alice Uwase'); assert.equal(byId.exam.course, 'ECON 201');
  assert.deepEqual(byId.questions.map((q: any) => [q.number, q.marks, q.maxMarks]), [['1', 3, 3], ['2', 2, 2]]); assert.ok(byId.papers.marked >= 1); assert.equal(byId.papers.original, 0, 'the original stays hidden unless the lecturer allows it');
  const byName = (await call('POST', `/api/share/${t}/open`, { name: 'uwase  ALICE' })).json; assert.equal(byName.student.id, 'REG001', 'name works in any order, case and spacing');
  // wrong identity: a plain refusal that says nothing about who exists
  const no = await call('POST', `/api/share/${t}/open`, { id: 'REG999' }); assert.equal(no.status, 404); assert.match(no.json.error, /could not find/i);
  // another student's data never comes back for this student
  assert.ok(!JSON.stringify(byId).includes('Bob') && !JSON.stringify(byId).includes('REG002'));
  // headers: nothing cached or indexed
  const h = (await call('GET', `/api/share/${t}/info`)).headers; assert.match(h.get('cache-control') ?? '', /no-store/); assert.match(h.get('x-robots-tag') ?? '', /noindex/); assert.equal(h.get('referrer-policy'), 'no-referrer');
});

test('only released results are shown: an unreleased student is told it is not released yet, with no marks', async () => {
  const t = tokenOf((await call('POST', '/api/shares', { examId })).json.link); const r = (await call('POST', `/api/share/${t}/open`, { id: 'REG003' })).json;
  assert.equal(r.released, false); assert.match(r.message, /not been released/); assert.equal(r.total, undefined); assert.equal(r.questions, undefined);
});

test('feedback is shown where the AI wrote it, and hidden for a question the lecturer changed', async () => {
  const t = tokenOf((await call('POST', '/api/shares', { examId })).json.link);
  const ok = (await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).json; assert.match(ok.questions[0].feedback.text, /Question one feedback/);
  const changed = (await call('POST', `/api/share/${t}/open`, { id: 'REG002' })).json; assert.equal(changed.questions[0].marks, 3, 'the lecturer\u2019s mark'); assert.equal(changed.questions[0].feedback, null, 'the AI\u2019s words may no longer fit a changed mark'); assert.ok(changed.questions[1].feedback);
  assert.ok(!JSON.stringify(changed).includes('Checked the working again'), 'the lecturer\u2019s private reason is never shown');
  const off = tokenOf((await call('POST', '/api/shares', { examId, show: { feedback: false, questions: false, marked: false } })).json.link); const lean = (await call('POST', `/api/share/${off}/open`, { id: 'REG001' })).json; assert.equal(lean.questions, null); assert.equal(lean.papers.marked, 0); assert.equal(lean.total, 5);
});

test('marked paper pages open only with the view pass from the identity step, and only for that student', async () => {
  const t = tokenOf((await call('POST', '/api/shares', { examId })).json.link); const a = (await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).json;
  const img1 = await call('GET', `/api/share/${t}/paper/marked/1?v=${encodeURIComponent(a.view)}`); assert.equal(img1.status, 200); assert.equal(img1.buf[0], 0xff); assert.equal(img1.buf[1], 0xd8);
  assert.equal((await call('GET', `/api/share/${t}/paper/marked/1`)).status, 403, 'no pass, no picture'); assert.equal((await call('GET', `/api/share/${t}/paper/marked/1?v=garbage`)).status, 403);
  assert.equal((await call('GET', `/api/share/${t}/paper/original/1?v=${encodeURIComponent(a.view)}`)).status, 403, 'the original is not shared by default');
  const other = tokenOf((await call('POST', '/api/shares', { examId })).json.link); assert.equal((await call('GET', `/api/share/${other}/paper/marked/1?v=${encodeURIComponent(a.view)}`)).status, 403, 'a pass from one link does not work on another');
  const withOrig = tokenOf((await call('POST', '/api/shares', { examId, show: { original: true } })).json.link); const o = (await call('POST', `/api/share/${withOrig}/open`, { id: 'REG001' })).json; assert.ok(o.papers.original >= 1);
  assert.equal((await call('GET', `/api/share/${withOrig}/paper/original/1?v=${encodeURIComponent(o.view)}`)).status, 200);
});

test('a link for one student, or a few, works for those students only', async () => {
  const one = (await call('POST', '/api/shares', { examId, students: ['REG001'] })).json; assert.equal(one.scope, 'students'); const t = tokenOf(one.link);
  assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).json.released, true); assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG002' })).status, 404, 'a classmate is not in this link');
  assert.equal((await call('POST', `/api/share/${t}/open`, { name: 'Bob Mugisha' })).status, 404);
});

test('identity choices: number only, name only, both together; a shared name asks for the number', async () => {
  const mk = async (identity: string) => tokenOf((await call('POST', '/api/shares', { examId, identity })).json.link);
  const idOnly = await mk('id'); assert.equal((await call('POST', `/api/share/${idOnly}/open`, { name: 'Alice Uwase' })).status, 400); assert.equal((await call('POST', `/api/share/${idOnly}/open`, { id: 'REG001' })).status, 200);
  const nameOnly = await mk('name'); assert.equal((await call('POST', `/api/share/${nameOnly}/open`, { id: 'REG001' })).status, 400); assert.equal((await call('POST', `/api/share/${nameOnly}/open`, { name: 'Alice Uwase' })).status, 200);
  const both = await mk('both'); assert.equal((await call('POST', `/api/share/${both}/open`, { id: 'REG001' })).status, 400); assert.equal((await call('POST', `/api/share/${both}/open`, { id: 'REG001', name: 'Bob Mugisha' })).status, 404, 'number and name must belong to the same student'); assert.equal((await call('POST', `/api/share/${both}/open`, { id: 'REG001', name: 'Alice Uwase' })).status, 200);
  const dup = await call('POST', `/api/share/${nameOnly}/open`, { name: 'Bob Mugisha' }); assert.equal(dup.status, 409); assert.match(dup.json.error, /Use your number/);
});

test('the optional PIN: off by default, required when set, never stored in the clear', async () => {
  const made = (await call('POST', '/api/shares', { examId, pin: 'kigali26' })).json; assert.equal(made.pin, true); const t = tokenOf(made.link);
  assert.equal((await call('GET', `/api/share/${t}/info`)).json.needsPin, true); assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).status, 403); assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001', pin: 'wrong' })).status, 403);
  assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001', pin: ' kigali26 ' })).status, 200);
  const file = fs.readdirSync(process.env.SHARES_DIR!).map((f) => fs.readFileSync(path.join(process.env.SHARES_DIR!, f), 'utf8')).find((x) => x.includes(t))!; assert.ok(!file.includes('kigali26'));
  assert.equal((await call('POST', '/api/shares', { examId, pin: 'ab' })).status, 400);
});

test('expiry and switching off: per link, and a link can be extended or removed', async () => {
  const soon = (await call('POST', '/api/shares', { examId, until: new Date(Date.now() + 1500).toISOString() })).json; const t = tokenOf(soon.link);
  assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).status, 200); await new Promise((r) => setTimeout(r, 1700));
  const gone = await call('POST', `/api/share/${t}/open`, { id: 'REG001' }); assert.equal(gone.status, 410); assert.match(gone.json.error, /expired/i); assert.equal((await call('GET', `/api/share/${t}/info`)).status, 410);
  const ext = await call('POST', `/api/shares/${soon.id}/extend`, { days: 3 }); assert.equal(ext.status, 200); assert.equal((await call('POST', `/api/share/${t}/open`, { id: 'REG001' })).status, 200, 'extended links work again');
  assert.equal((await call('POST', `/api/shares/${soon.id}/revoke`)).status, 200); const off = await call('POST', `/api/share/${t}/open`, { id: 'REG001' }); assert.equal(off.status, 410); assert.match(off.json.error, /switched off/);
  assert.equal((await call('POST', '/api/shares', { examId, until: new Date(Date.now() - 1000).toISOString() })).status, 400); assert.equal((await call('POST', '/api/shares', { examId, days: 400 })).status, 400);
  const list = (await call('GET', `/api/shares?examId=${examId}`)).json.shares; const mine = list.find((s: any) => s.id === soon.id); assert.equal(mine.revoked, true); assert.equal(mine.opens, 2, 'only the two successful opens are counted');
  assert.equal((await call('DELETE', `/api/shares/${soon.id}`)).status, 200);
});

test('guessing is slowed and then stopped: repeated wrong tries lock that visitor, and a flood locks the link', async () => {
  const t = tokenOf((await call('POST', '/api/shares', { examId })).json.link); let last = 0;
  for (let i = 0; i < 9; i++) last = (await call('POST', `/api/share/${t}/open`, { id: `REG9${i}` })).status;
  assert.equal(last, 429, 'the ninth wrong try is refused'); const locked = await call('POST', `/api/share/${t}/open`, { id: 'REG001' }); assert.equal(locked.status, 429, 'even the right answer waits once locked'); assert.equal(locked.headers.get('retry-after'), '600');
});

test('links are private to their owner and a made-up link finds nothing', async () => {
  const made = (await call('POST', '/api/shares', { examId })).json;
  assert.equal((await call('POST', `/api/shares/${made.id}/revoke`, undefined, 'someone-else')).status, 404); assert.equal((await call('GET', '/api/shares', undefined, 'someone-else')).json.shares.length, 0);
  assert.equal((await call('POST', '/api/shares', { examId }, 'someone-else')).status, 404, 'no sharing another lecturer\u2019s exam');
  assert.equal((await call('GET', '/api/share/not-a-real-link/info')).status, 404); assert.equal((await call('GET', `/api/share/${'A'.repeat(43)}/info`)).status, 404);
});
