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
const { resolveIdentity, sameName, testFromPaper, courseCodeOf, isGenericTitle, sameTest } = await import('../server/services/exams/identity.ts');
const U = 'lecturer-1';
const wait = async (c: () => Promise<boolean>, ms = 25000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c()) return true; await new Promise((r) => setTimeout(r, 150)); } return false; };

let examId = ''; let img: Buffer;

test('identity is read as a number, a name, or both, and never guessed', () => {
  assert.deepEqual(resolveIdentity('REG 001'), { candidateId: 'REG001', candidateName: null, kind: 'number' });
  assert.deepEqual(resolveIdentity('2024/015'), { candidateId: '2024-015', candidateName: null, kind: 'number' });
  assert.deepEqual(resolveIdentity('Seat 14'), { candidateId: 'SEAT14', candidateName: null, kind: 'number' });
  assert.deepEqual(resolveIdentity('Alice Uwase'), { candidateId: 'ALICE-UWASE', candidateName: 'Alice Uwase', kind: 'name' });
  assert.equal(resolveIdentity('Mukamana Aim\u00e9e')!.candidateId, 'MUKAMANA-AIMEE', 'accents are removed from the id but kept in the name'); assert.equal(resolveIdentity('Mukamana Aim\u00e9e')!.candidateName, 'Mukamana Aim\u00e9e');
  assert.deepEqual(resolveIdentity('Bob Mugisha 2024/016'), { candidateId: '2024-016', candidateName: 'Bob Mugisha', kind: 'number' });
  for (const bad of ['', '   ', '??', 'illegible', 'A', null, undefined]) assert.equal(resolveIdentity(bad as any), null, `not guessed: ${String(bad)}`);
  assert.equal(resolveIdentity('12')!.kind, 'number', 'a bare seat number is fine');
  assert.ok(sameName('Uwase  ALICE', 'alice uwase')); assert.ok(!sameName('Alice', 'Alicia')); assert.ok(!sameName('', ''));
});

test('papers with no number: saved under the name as written, found again by any spelling, marked, and shown in the class table in order', async () => {
  const { externalMarking: ext, examStore, examService, records } = await import('../server/runtime.ts') as any;
  const { default: sharp } = await import('sharp'); const U = 'lecturer-names';
  const made = await ext.createExam(U, { title: 'No numbers quiz' }); const examId = made.examId;
  await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }] }); await ext.confirmDraftScheme(U, examId);
  const img = (n: number) => sharp({ create: { width: 500, height: 700, channels: 3, background: { r: 250 - n * 9, g: 250, b: 245 } } }).jpeg().toBuffer();
  const people = ['Mugisha Bob', 'Alice Uwase', 'Carol Ingabire'];
  for (let i = 0; i < people.length; i++) { const r = await ext.addScriptFile(U, examId, { name: `scan${i}.jpg`, mime: 'image/jpeg', data: await img(i), registrationNumber: people[i] }); assert.equal(r.added, 1, JSON.stringify(r)); }
  const subs = (await examStore.get(examId, U)).submissions; assert.deepEqual(subs.map((s: any) => s.candidateId).sort(), ['ALICE-UWASE', 'CAROL-INGABIRE', 'MUGISHA-BOB']); assert.equal(subs.find((s: any) => s.candidateId === 'ALICE-UWASE').candidateName, 'Alice Uwase');
  const mark = (m: number) => [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: m, reason: 'r' }], feedback: 'Good.', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }];
  // the AI refers to the student differently each time: name in another order, and lower case
  await ext.proposeMarks(U, examId, { registrationNumber: 'uwase alice', questions: mark(3) }); await ext.proposeMarks(U, examId, { registrationNumber: 'MUGISHA-BOB', questions: mark(2) }); await ext.proposeMarks(U, examId, { registrationNumber: 'Carol Ingabire', questions: mark(1) });
  const after = await examStore.get(examId, U); assert.equal(after.submissions.length, 3, 'no duplicate students were created'); assert.equal(Object.keys(after.results).length, 3);
  const table = (await ext.progress(U, examId)).table.map((r: any) => r.registrationNumber); assert.deepEqual(table, ['ALICE-UWASE', 'CAROL-INGABIRE', 'MUGISHA-BOB'], 'alphabetical when there are no numbers');
  assert.equal(examService.findSub(after, 'Alice  Uwase').candidateId, 'ALICE-UWASE', 'the name as written finds the paper');
  await records.syncExam(U, examId); const rec = await records.student(U, 'ALICE-UWASE'); assert.equal(rec.name, 'Alice Uwase'); assert.equal(rec.entries[0].total, 3);
  // a paper that shows a number and a name keeps the number as the id
  const both = await ext.addScriptFile(U, examId, { name: 'scan9.jpg', mime: 'image/jpeg', data: await img(9), registrationNumber: 'Dan Kamanzi 2024/016' }); assert.equal(both.added, 1);
  const d = (await examStore.get(examId, U)).submissions.find((s: any) => s.candidateId === '2024-016'); assert.equal(d.candidateName, 'Dan Kamanzi');
  const bad = await ext.addScriptFile(U, examId, { name: 'scan10.jpg', mime: 'image/jpeg', data: await img(10), registrationNumber: '??' }); assert.equal(bad.added, 0); assert.match(bad.problem, /Could not read/);
  await assert.rejects(ext.proposeMarks(U, examId, { registrationNumber: '???', questions: mark(1) }), /Could not read who/);
});

test('numbers sort like a register: 2 before 10', async () => {
  const { externalMarking: ext } = await import('../server/runtime.ts') as any; const { default: sharp } = await import('sharp'); const U = 'lecturer-sort';
  const made = await ext.createExam(U, { title: 'Order' }); const examId = made.examId; await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 1, criteria: [{ description: 'a', marks: 1 }] }] }); await ext.confirmDraftScheme(U, examId);
  const m = [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'r' }], feedback: 'ok', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }];
  for (const reg of ['REG10', 'REG2', 'REG1']) { await ext.addScriptFile(U, examId, { name: `${reg}.jpg`, mime: 'image/jpeg', data: await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 200 + reg.length * 7 + Number(reg.slice(3)) * 3, g: 230, b: 230 } } }).jpeg().toBuffer(), registrationNumber: reg }); await ext.proposeMarks(U, examId, { registrationNumber: reg, questions: m }); }
  assert.deepEqual((await ext.progress(U, examId)).table.map((r: any) => r.registrationNumber), ['REG1', 'REG2', 'REG10']);
});

test('a paper with nothing readable is still marked under a made-up label, and giving it an identity later moves the paper, the marked copy and the record', async () => {
  const { externalMarking: ext, examStore, records, platformDeps } = await import('../server/runtime.ts') as any; const { default: sharp } = await import('sharp'); const U = 'lecturer-blank';
  const made = await ext.createExam(U, { title: 'Unlabelled' }); const examId = made.examId; await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'a', marks: 2 }] }] }); await ext.confirmDraftScheme(U, examId);
  const pic = (n: number) => sharp({ create: { width: 400, height: 560, channels: 3, background: { r: 230 - n * 11, g: 235, b: 240 } } }).jpeg().toBuffer();
  const a = await ext.addScriptFile(U, examId, { name: 'image.jpg', mime: 'image/jpeg', data: await pic(1) }); const b = await ext.addScriptFile(U, examId, { name: 'image2.jpg', mime: 'image/jpeg', data: await pic(2) });
  assert.deepEqual([a.scripts[0].registrationNumber, b.scripts[0].registrationNumber], ['C001', 'C002']); assert.equal(a.scripts[0].readFrom, 'assigned');
  const m = [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 2, reason: 'r' }], feedback: 'ok', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }];
  await ext.proposeMarks(U, examId, { registrationNumber: 'C001', questions: m }); await ext.proposeMarks(U, examId, { registrationNumber: 'C002', questions: m }); await records.syncExam(U, examId);
  assert.equal((await records.student(U, 'C001')).entries.length, 1);
  const r = await platformDeps.setIdentity(U, examId, 'C001', 'Dana Kagabo'); assert.equal(r.now, 'DANA-KAGABO'); assert.equal(r.was, 'C001');
  const exam = await examStore.get(examId, U); const sub = exam.submissions.find((s: any) => s.candidateId === 'DANA-KAGABO'); assert.equal(sub.candidateName, 'Dana Kagabo'); assert.equal(exam.results[sub.id].candidateId, 'DANA-KAGABO');
  await records.syncExam(U, examId); assert.equal((await records.student(U, 'DANA-KAGABO')).name, 'Dana Kagabo'); await assert.rejects(records.student(U, 'C001'), /No record/, 'nothing is left under the old label'); assert.equal((await records.student(U, 'C002')).entries.length, 1, 'the other paper is untouched');
  assert.equal((await platformDeps.setIdentity(U, examId, 'C002', '2024-1')).now, '2024-1'); await assert.rejects(platformDeps.setIdentity(U, examId, 'DANA-KAGABO', '2024-1'), /already has the identity/, 'two papers cannot share an identity');
  await assert.rejects(platformDeps.setIdentity(U, examId, 'NOBODY', 'Eve Ntare'), /No paper labelled/); await assert.rejects(platformDeps.setIdentity(U, examId, 'C002', '??'), /Could not read/);
});

test('the test name and course code are read from the top of the paper, and only what is written', () => {
  const doc = (lines: string[], y0 = 100) => ({ pages: [{ page: 1, readingOrder: lines.map((_, i) => `e${i}`), elements: lines.map((text, i) => ({ id: `e${i}`, text, crossedOut: false, region: { x0: 0, y0: y0 + i * 40, x1: 900, y1: y0 + i * 40 + 30 } })) }] }) as any;
  assert.deepEqual(testFromPaper(doc(['ECO2131 Mathematics for Economists - Test 1', 'Name: Alice Uwase', 'Reg no: 2200000001', '1) answer'])), { course: 'ECO2131', title: 'ECO2131 Mathematics for Economists - Test 1' });
  assert.deepEqual(testFromPaper(doc(['University of Rwanda', 'Module: MTH 101 Calculus', 'Test: Continuous Assessment 2'])), { course: 'MTH101', title: 'MTH 101 Calculus' });
  assert.equal(testFromPaper(doc(['Name: Alice Uwase', 'Reg no: 2200000001', 'Question 1: solve the following'])).course, null, 'nothing is invented when no test is named');
  assert.deepEqual(testFromPaper(doc(['Name: Alice', 'Mid-Semester Test'])), { course: null, title: 'Mid-Semester Test' });
  assert.equal(testFromPaper(doc(['ECO2131 Test'], 900)).course, null, 'text far down the page is an answer, not a header');
  assert.equal(courseCodeOf('eco 2131: test 1'), 'ECO2131'); assert.equal(courseCodeOf('Reg no: 2200000001'), null); assert.ok(isGenericTitle('Examination')); assert.ok(isGenericTitle('Test 2')); assert.ok(!isGenericTitle('ECO2131 Mathematics for Economists'));
  assert.ok(sameTest({ title: 'ECO2131 Test 1' }, { title: 'eco 2131 - test 1' })); assert.ok(sameTest({ title: 'Mid-sem', course: 'ECO2131' }, { title: 'ECO2131 Mid-sem test' })); assert.ok(!sameTest({ title: 'ECO2131 Test 1' }, { title: 'ECO2131 Final exam' })); assert.ok(!sameTest({ title: 'ECO2131 Test 1' }, { title: 'MTH1010 Test 1' }));
});
