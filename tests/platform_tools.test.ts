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
const { createMcpHandler } = await import('../server/services/mcp/protocol.ts');
const { platformTools } = await import('../server/services/mcp/platformTools.ts');
const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
const { platformDeps } = await import('../server/runtime.ts') as any;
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


const handle = createMcpHandler(platformTools(platformDeps), { name: 'makdive', version: 't' });
const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
const rpc = async (method: string, params?: unknown, principal = who) => (await handle({ jsonrpc: '2.0', id: 1, method, params }, principal) as any).body.result;
const call = (name: string, args: object, principal = who) => rpc('tools/call', { name, arguments: args }, principal);
const data = (r: any) => JSON.parse(r.content[0].text);

test('tools are listed with the right read/write and confirmation hints', async () => {
  const t = Object.fromEntries((await rpc('tools/list')).tools.map((x: any) => [x.name, x.annotations]));
  assert.equal(t.makdive_find_students.readOnlyHint, true); assert.equal(t.makdive_student_record.readOnlyHint, true); assert.equal(t.makdive_release_results.readOnlyHint, false); assert.equal(t.makdive_release_results.destructiveHint, true); assert.equal(t.makdive_share_results.destructiveHint, false);
  for (const gone of ['makdive_delete_student', 'makdive_delete_record', 'makdive_account', 'makdive_passkeys']) assert.equal(t[gone], undefined, `${gone} is not offered`);
});

test('the AI sees registration numbers only: no names in search or record', async () => {
  const f = data(await call('makdive_find_students', { query: 'reg00' })); assert.equal(f.total, 4); assert.ok(f.students.every((x: any) => /^REG00\d$/.test(x.registrationNumber)));
  const r = data(await call('makdive_student_record', { registrationNumber: 'REG001' })); assert.equal(r.entries[0].total, 5); assert.equal(r.entries[0].released, true); assert.equal(r.entries[0].hasMarked, true);
  const all = JSON.stringify([f, r]); for (const n of ['Alice', 'Bob', 'Carol', 'Uwase', 'Mugisha', 'Ingabire']) assert.ok(!all.includes(n), `${n} must not reach the AI`);
  assert.equal((await call('makdive_student_record', { registrationNumber: 'NOPE' })).isError, true);
});

test('approve, then release: release needs confirm:true and a target, skips what is not ready, and students see it only after', async () => {
  assert.match((await call('makdive_release_results', { examId, everyone: true })).content[0].text, /Invalid arguments/, 'confirm is required');
  assert.match((await call('makdive_release_results', { examId, everyone: true, confirm: false })).content[0].text, /Invalid arguments/);
  assert.equal(data(await call('makdive_release_results', { examId, confirm: true })).ok, false, 'no target, nothing released');
  const ok = data(await call('makdive_confirm_marks', { examId, registrationNumber: 'REG003' })); assert.equal(ok.ok, true);
  assert.equal((await examStore.get(examId, U)).results[(await examStore.get(examId, U)).submissions.find((s: any) => s.candidateId === 'REG003').id].questions.every((q: any) => q.confirmed), true);
  const rel = data(await call('makdive_release_results', { examId, registrationNumbers: ['REG003'], confirm: true })); assert.equal(rel.ok, true); assert.equal(rel.released, 1);
  const other = await call('makdive_release_results', { examId, everyone: true, confirm: true }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) }); assert.ok(other.isError, 'another lecturer cannot release this exam');
});

test('student links from the chat: made, listed, switched off', async () => {
  const made = data(await call('makdive_share_results', { examId, days: 3, identity: 'both' })); assert.match(made.link, /\/s\/[\w-]{40,}$/); assert.equal(made.students, 'whole class'); assert.equal(made.pin, false);
  const pin = data(await call('makdive_share_results', { examId, registrationNumbers: ['REG001'], pin: 'kigali26' })); assert.equal(pin.pin, true);
  const list = data(await call('makdive_list_share_links', { examId })).links; assert.equal(list.length, 2); assert.ok(!JSON.stringify(list).includes('kigali26'));
  assert.equal(data(await call('makdive_revoke_share_link', { shareId: made.id })).ok, true); assert.equal(data(await call('makdive_list_share_links', {})).links.find((l: any) => l.id === made.id).revoked, true);
  assert.ok((await call('makdive_revoke_share_link', { shareId: made.id }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).isError);
  assert.ok((await call('makdive_share_results', { examId, days: 3 }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).isError, 'no links for another lecturer\u2019s exam');
});

test('the chat can choose how strongly marked papers are cleaned, and the choice is saved for the exam', async () => {
  assert.equal(data(await call('makdive_set_paper_cleanup', { examId, level: 'strong' })).level, 'strong'); assert.equal((await examStore.get(examId, U)).scanCleanup, 'strong');
  assert.match((await call('makdive_set_paper_cleanup', { examId, level: 'extreme' })).content[0].text, /Invalid arguments/);
  await call('makdive_set_paper_cleanup', { examId, level: 'standard' }); assert.equal((await examStore.get(examId, U)).scanCleanup, 'standard');
});

test('the one-command tool: with no scheme it asks for one and starts nothing; the report is plain; another lecturer is refused', async () => {
  const { externalMarking: ext } = await import('../server/runtime.ts') as any; const bare = await ext.createExam(U, { title: 'Needs a scheme' });
  const r = data(await call('makdive_mark_all_students', { examId: bare.examId, waitSeconds: 0 })); assert.equal(r.ok, false); assert.equal(r.started, false); assert.match(r.needs, /confirmed marking scheme/); assert.ok(r.exceptions.some((x: any) => x.type === 'no_scheme'));
  const t = (await rpc('tools/list')).tools.find((x: any) => x.name === 'makdive_mark_all_students'); assert.equal(t.annotations.readOnlyHint, false); assert.equal(t.annotations.destructiveHint, false, 'marking is not destructive: no confirmation prompt is asked for it');
  assert.ok((await call('makdive_mark_all_students', { examId: bare.examId, waitSeconds: 0 }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).isError);
});

test('accuracy laboratory tools: saving human marks and reading the report are plain, honest and owner-only', async () => {
  const { externalMarking: ext } = await import('../server/runtime.ts') as any; const bare = await ext.createExam(U, { title: 'Lab exam' });
  const tools = (await rpc('tools/list')).tools; assert.equal(tools.find((x: any) => x.name === 'makdive_record_human_marks').annotations.readOnlyHint, false); assert.equal(tools.find((x: any) => x.name === 'makdive_accuracy_report').annotations.readOnlyHint, true);
  const noScheme = data(await call('makdive_record_human_marks', { examId: bare.examId, rows: [{ registrationNumber: 'R1', marks: [{ question: '1', marks: 2 }] }] })); assert.equal(noScheme.ok, false); assert.match(noScheme.error, /confirmed marking scheme/);
  const rep = data(await call('makdive_accuracy_report', { examId: bare.examId })); assert.equal(rep.sample.level, 'none'); assert.match(rep.sample.note, /No comparisons yet/);
  assert.ok(Array.isArray(data(await call('makdive_accuracy_report', {})).byCourse));
  assert.ok((await call('makdive_accuracy_report', { examId: bare.examId }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).isError);
});
