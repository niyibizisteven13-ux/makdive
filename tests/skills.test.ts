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
const { examTools, SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
const { paperTools } = await import('../server/services/mcp/paperTools.ts');
const { platformTools } = await import('../server/services/mcp/platformTools.ts');
const { workflowTools } = await import('../server/services/mcp/workflowTools.ts');
const { CONNECTOR_INSTRUCTIONS, skillPrompts } = await import('../server/services/mcp/skills.ts');
const { paperView, paperAdjust, paperRebuild, platformDeps, workflowDeps } = await import('../server/runtime.ts') as any;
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


const { buildToolset } = await import('../server/toolset.ts'); const tools = buildToolset('https://makdive.example.org') as any[];
const handle = createMcpHandler(tools, { name: 'makdive', version: 't', instructions: CONNECTOR_INSTRUCTIONS }, skillPrompts);
const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
const rpc = async (method: string, params?: unknown, principal = who) => (await handle({ jsonrpc: '2.0', id: 1, method, params }, principal) as any).body.result;
const call = async (name: string, args: object = {}, principal = who) => { const r = await rpc('tools/call', { name, arguments: args }, principal); return r.isError ? r : JSON.parse(r.content[0].text); };

test('the manual and every playbook only name tools that exist, and the connector sends the manual when it connects', async () => {
  const names = new Set(tools.map((t) => t.name)); const mentioned = new Set<string>();
  const texts = [CONNECTOR_INSTRUCTIONS, ...skillPrompts.map((p) => p.text({}))]; for (const t of texts) for (const m of t.matchAll(/makdive_[a-z_]+/g)) mentioned.add(m[0]);
  const missing = [...mentioned].filter((n) => !names.has(n)); assert.deepEqual(missing, [], `named but not offered: ${missing.join(', ')}`);
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).instructions, CONNECTOR_INSTRUCTIONS);
  const ps = (await rpc('prompts/list')).prompts.map((p: any) => p.name); for (const n of ['catch_up', 'check_and_fix', 'approve_release_share', 'class_report', 'wrap_up', 'fix_one_paper']) assert.ok(ps.includes(n), n);
  assert.match(CONNECTOR_INSTRUCTIONS, /registration numbers, not names/i); assert.match(CONNECTOR_INSTRUCTIONS, /IDENTIFYING PAPERS/); assert.match(CONNECTOR_INSTRUCTIONS, /pass null/); assert.match(CONNECTOR_INSTRUCTIONS, /makdive_set_student_identity/); assert.match(CONNECTOR_INSTRUCTIONS, /confirm true/);
  assert.ok(!/You never release marks/.test(CONNECTOR_INSTRUCTIONS), 'the manual matches what the tools now allow');
  const get = await handle({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'wrap_up', arguments: { examId } } }, who) as any; assert.match(get.body.result.messages[0].content.text, new RegExp(examId));
});

test('overview works out each exam\u2019s stage and next steps from the stored data, with numbers only', async () => {
  const o = await call('makdive_overview'); const e = o.exams.find((x: any) => x.examId === examId);
  assert.equal(e.scripts, 4); assert.equal(e.marked, 4); assert.equal(e.notMarked, 0); assert.equal(e.released, 3); assert.equal(e.shareLinks, 0); assert.ok(e.nextSteps.length >= 1);
  assert.ok(['checking', 'ready to approve', 'ready to release'].includes(e.stage), e.stage); assert.match(e.nextSteps.join(' '), /makdive_(review_queue|confirm_marks|release_results)/);
  assert.ok(!JSON.stringify(o).match(/Alice|Bob|Carol/));
  await platformDeps.shares.create(U, { examId, days: 2 }); assert.equal((await call('makdive_overview')).exams.find((x: any) => x.examId === examId).shareLinks, 1);
  assert.equal((await call('makdive_overview', {}, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).exams.length, 0, 'another lecturer sees nothing of it');
});

test('a brand-new exam is told to get a scheme first, then papers', async () => {
  const fresh = await ext.createExam(U, { title: 'New one' }); let e = (await call('makdive_overview')).exams.find((x: any) => x.examId === fresh.examId); assert.equal(e.stage, 'needs a marking scheme'); assert.match(e.nextSteps[0], /makdive_set_marking_scheme/);
  await ext.draftScheme(U, fresh.examId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'a', marks: 2 }] }] }); await ext.confirmDraftScheme(U, fresh.examId);
  e = (await call('makdive_overview')).exams.find((x: any) => x.examId === fresh.examId); assert.equal(e.stage, 'waiting for papers'); assert.match(e.nextSteps[0], /makdive_prepare_papers|makdive_create_upload_link/);
});

test('review queue and class report: real figures, most serious first, no names', async () => {
  const q = await call('makdive_review_queue', { examId }); assert.equal(q.examId, examId); assert.ok(Array.isArray(q.items)); for (const i of q.items) { assert.match(i.registrationNumber, /^REG00\d$/); assert.ok(i.why.length >= 1); }
  const c = await call('makdive_class_report', { examId }); assert.equal(c.students, 4); assert.equal(c.average, 55); assert.equal(c.median, 60); assert.equal(c.highest.registrationNumber, 'REG001'); assert.equal(c.lowest.registrationNumber, 'REG004'); assert.equal(c.lowest.percent, 0);
  assert.deepEqual(c.questions.map((x: any) => [x.question, x.averageMarks]), [['1', 1.75], ['2', 1]]); assert.equal(c.hardestQuestions[0], '2'); assert.equal(c.distribution.reduce((a: number, b: any) => a + b.students, 0), 4);
  assert.ok(!JSON.stringify([q, c]).match(/Alice|Bob|Carol|Uwase/));
  assert.equal((await call('makdive_class_report', { examId }, { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) })).error, 'No such examination.');
  const dl = await call('makdive_where_to_download', { examId }); assert.match(dl.records, /\/records$/); assert.ok(dl.files.length >= 3);
});

test('papers that name a test go to the examination Makdive already has for it, with no question when it is clear', async () => {
  const { examFromPaperTest } = await import('../server/services/mcp/examTools.ts');
  const all = [{ examId: 'a', title: 'ECO2131 Mathematics for Economists: Test 1', course: 'ECO2131' }, { examId: 'b', title: 'MTH1010 Calculus Test', course: 'MTH1010' }];
  assert.deepEqual(examFromPaperTest(all, 'ECO 2131 Mathematics for Economists, Test 1'), { examId: 'a' }, 'the same test, written differently');
  assert.deepEqual(examFromPaperTest(all, 'ECO2131'), { examId: 'a' }, 'one exam has that course code');
  assert.deepEqual(examFromPaperTest(all, 'mth 1010'), { examId: 'b' });
  const two = [...all, { examId: 'c', title: 'ECO2131 Final Examination', course: 'ECO2131' }];
  assert.deepEqual(examFromPaperTest(two, 'ECO2131 Mathematics for Economists Test 1'), { examId: 'a' }, 'the test name settles it when a course has several');
  const amb = examFromPaperTest(two, 'ECO2131') as any; assert.deepEqual(amb.choose.map((x: any) => x.examId).sort(), ['a', 'c'], 'only the likely ones are offered');
  assert.equal(examFromPaperTest(all, 'Physics PHY3000 test'), null, 'an unknown test matches nothing: a new exam is made, or the lecturer is asked'); assert.equal(examFromPaperTest(all, '   '), null);
  const tools = platformToolsForTest(); void tools;
});
function platformToolsForTest() { return null; }
