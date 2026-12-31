import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';
import { FileStore } from '../server/services/ai/files/FileStore.ts';
import { createRecords, gradeFor, recordId, normalizeReg, type StudentRecord } from '../server/services/records/service.ts';
import type { ExamRecord } from '../server/services/exams/types.ts';

const A = 'lecturer-a', B = 'lecturer-b';
const pdf = async (pages: number, tag: string) => { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([300, 400]).drawText(`${tag} p${i + 1}`, { x: 30, y: 300 }); return Buffer.from(await d.save()); };

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
  const exams = new OwnedRecordStore<ExamRecord>(path.join(root, 'exams'));
  const store = new OwnedRecordStore<StudentRecord>(path.join(root, 'records'));
  const files = new FileStore({ dir: path.join(root, 'rfiles'), secret: 's'.repeat(32), defaultTtlMs: 3600_000 });
  const examFiles = new FileStore({ dir: path.join(root, 'efiles'), secret: 's'.repeat(32), defaultTtlMs: 3600_000 });
  const put = async (name: string, data: Buffer, mime = 'application/pdf') => (await examFiles.put({ userId: A, name, mime, kind: 'pdf', data })).id;

  const original = await put('REG001.pdf', await pdf(1, 'original-001')); const marked = await put('m1.pdf', await pdf(2, 'marked-001'));
  const original2 = await put('REG002.pdf', await pdf(1, 'original-002')); const marked2 = await put('m2.pdf', await pdf(1, 'marked-002'));
  const subs = [
    { id: 's1', candidateId: 'reg001', candidateName: 'Alice Test', identity: 'filename', fileId: original, fileName: 'REG001.pdf', mime: 'application/pdf', pages: 1 },
    { id: 's2', candidateId: 'REG002', identity: 'filename', fileId: original2, fileName: 'REG002.pdf', mime: 'application/pdf', pages: 1 },
    { id: 's3', candidateId: 'REG003', identity: 'manifest', fileId: 'none', fileName: 'chat', mime: 'image/jpeg', pages: 0, fromChat: true },
    { id: 's4', candidateId: 'REG004', identity: 'filename', fileId: original, fileName: 'REG004.pdf', mime: 'application/pdf', pages: 1 },
  ];
  const res = (id: string, released: boolean, updatedAt = '2026-12-31T10:00:00Z') => ({ submissionId: id, updatedAt, released: released ? { at: '2026-12-31T11:00:00Z', by: A, resultUpdatedAt: updatedAt } : null, questions: [] });
  const exam = await exams.create(A, { title: 'Microeconomics final', course: 'ECON 201', passPercent: 50, questionPaper: null, schemes: [], submissions: subs, runs: [], resultRevision: 1, audit: [],
    results: { s1: res('s1', true), s2: res('s2', true), s3: res('s3', true), s4: res('s4', false) },
    artifacts: [{ id: 'a1', resultRevision: 1, createdAt: '', status: 'ready', candidatePdfs: { s1: marked, s2: marked2 }, candidatePdfStamps: { s1: '2026-12-31T10:00:00Z|released', s2: '2026-12-31T10:00:00Z|released' }, problems: [] }] } as any);
  const sum = (id: string, reg: string, total: number, max = 20) => ({ submissionId: id, candidateId: reg, total, maxTotal: max, percent: (total / max) * 100, passed: total / max >= 0.5, questions: [{ questionId: 'q1', number: '1', maxMarks: 10, marks: total / 2 }, { questionId: 'q2', number: '2', maxMarks: 10, marks: total / 2 }] });
  let list = [sum('s1', 'reg001', 17), sum('s2', 'REG002', 9), sum('s3', 'REG003', 12), sum('s4', 'REG004', 5)];
  const records = createRecords({ store, files, exams, retentionMs: 3600_000, isReleased: (r: any) => !!r?.released && r.released.resultUpdatedAt === r.updatedAt, summaries: () => ({ list: list as any }),
    readExamFile: async (u, id) => { const f = await examFiles.read(id, u); return { data: f.data, mime: f.meta.mime, name: f.meta.name }; } });
  return { records, exams, examId: exam.id, store, files, setList: (l: any[]) => { list = l; }, sum, marked };
}

test('grades: fixed bands from A to C, D from the pass mark (never above 60), F below', () => {
  assert.deepEqual([85, 80, 79.9, 70, 65, 60, 55, 50, 49.9].map((p) => gradeFor(p, 50)), ['A', 'A', 'B', 'B', 'C', 'C', 'D', 'D', 'F']);
  assert.equal(gradeFor(58, 70), 'F', 'a pass mark above 60 does not lift D above C');
  assert.equal(gradeFor(60, 70), 'C'); assert.equal(gradeFor(45, 40), 'D');
});

test('one stable record per account and registration number', () => {
  assert.match(recordId(A, 'REG001'), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(recordId(A, ' reg 001 '), recordId(A, 'REG001')); assert.notEqual(recordId(A, 'REG001'), recordId(B, 'REG001')); assert.equal(normalizeReg(' reg 0 01'), 'REG001');
});

test('every paper is saved in its student\u2019s record as it arrives: marks, grade, the original and the AI-marked copy, with approval and release as separate fields', async () => {
  const { records, examId } = await setup();
  const out = await records.syncExam(A, examId);
  assert.equal(out.saved, 4); assert.equal(out.withMarkedPaper, 2);
  const s = await records.student(A, 'REG001');
  assert.equal(s.name, 'Alice Test'); assert.equal(s.entries.length, 1);
  const e = s.entries[0]; assert.equal(e.course, 'ECON 201'); assert.equal(e.examTitle, 'Microeconomics final'); assert.equal(e.total, 17); assert.equal(e.percent, 85); assert.equal(e.grade, 'A');
  assert.deepEqual(e.questions.map((q) => [q.number, q.marks, q.maxMarks]), [['1', 8.5, 10], ['2', 8.5, 10]]); assert.ok(e.hasOriginal && e.hasMarked);
  assert.deepEqual([e.status, e.published], ['marked', true]);
  const pending = (await records.student(A, 'REG004')).entries[0];
  assert.deepEqual([pending.status, pending.approval, pending.published], ['marked', 'pending', false], 'marked by AI, not approved, not released: kept apart');
  assert.ok(pending.hasOriginal, 'the original is saved before anyone approves anything'); assert.equal(pending.hasMarked, false, 'no marked copy was built for this one yet');
  const chat = (await records.student(A, 'REG003')).entries[0]; assert.equal(chat.source, 'chat'); assert.equal(chat.hasOriginal, false); assert.equal(chat.hasMarked, false);
});

test('the original and the marked paper are the real files, kept in the record', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  const entryId = (await records.student(A, 'REG001')).entries[0].entryId;
  const o = await records.paper(A, 'REG001', entryId, 'original'); const m = await records.paper(A, 'REG001', entryId, 'marked');
  assert.equal(o.mime, 'application/pdf'); assert.equal((await PDFDocument.load(o.data)).getPageCount(), 1);
  assert.equal((await PDFDocument.load(m.data)).getPageCount(), 2, 'the marked copy is the second file');
  assert.match(o.filename, /^REG001-Microeconomics_final-original\.pdf$/);
  await assert.rejects(records.paper(A, 'REG003', (await records.student(A, 'REG003')).entries[0].entryId, 'original'), /not stored/);
});

test('saving again changes nothing; a changed and re-approved mark replaces the entry and the marked paper', async () => {
  const { records, examId, exams, setList, sum } = await setup(); await records.syncExam(A, examId);
  assert.deepEqual(await records.syncExam(A, examId), { saved: 0, withMarkedPaper: 2 });
  const before = (await records.student(A, 'REG002')).entries[0];
  await exams.update(examId, A, (e: any) => { e.results.s2.updatedAt = '2026-12-31T12:00:00Z'; e.results.s2.released = { at: '2026-12-31T12:05:00Z', by: A, resultUpdatedAt: '2026-12-31T12:00:00Z' }; });
  setList([sum('s1', 'REG001', 17), sum('s2', 'REG002', 15), sum('s3', 'REG003', 12), sum('s4', 'REG004', 5)]);
  assert.equal((await records.syncExam(A, examId)).saved, 1);
  const after = (await records.student(A, 'REG002')); assert.equal(after.entries.length, 1, 'the same exam is one entry, not two');
  assert.equal(after.entries[0].total, 15); assert.equal(after.entries[0].grade, 'B'); assert.notEqual(after.entries[0].stamp, before.stamp);
});

test('another account cannot see or open anything', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  const entryId = (await records.student(A, 'REG001')).entries[0].entryId;
  await assert.rejects(records.student(B, 'REG001'), /No record/); await assert.rejects(records.paper(B, 'REG001', entryId, 'original'), /not stored|not ready/);
  assert.deepEqual(await records.search(B, ''), []); assert.equal(await records.deleteStudent(B, 'REG001'), false);
  await assert.rejects(records.syncExam(B, examId), /No such examination/);
});

test('search by registration number (exact first, then starting with), by name, and the empty search lists everyone', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  assert.deepEqual((await records.search(A, 'REG001')).map((r) => r.registrationNumber), ['REG001']);
  assert.deepEqual((await records.search(A, 'reg00')).map((r) => r.registrationNumber), ['REG001', 'REG002', 'REG003', 'REG004']);
  assert.deepEqual((await records.search(A, 'alice')).map((r) => r.registrationNumber), ['REG001']);
  assert.equal((await records.search(A, '')).length, 4); assert.deepEqual(await records.search(A, 'nobody'), []);
  await records.setName(A, 'REG002', '  Bob Test '); assert.equal((await records.student(A, 'REG002')).name, 'Bob Test');
});

test('the results PDF and the whole-class PDF are real PDFs: class pages = cover + each marked paper', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  const one = await PDFDocument.load(await records.studentPdf(A, 'REG001')); assert.ok(one.getPageCount() >= 1);
  const cls = await PDFDocument.load(await records.classPdf(A, examId));
  // cover (1) + REG001 marked (2) + REG002 marked (1) + REG003 placeholder (1, marks only)
  assert.equal(cls.getPageCount(), 6, 'cover + marked papers + a marks-only page for each paper with no marked copy yet');
  assert.deepEqual((await records.examsWithRecords(A)).map((x) => [x.title, x.course, x.students]), [['Microeconomics final', 'ECON 201', 4]]);
  await assert.rejects(records.classPdf(A, 'no-such-exam'), /No marked papers/);
});

test('names with characters a PDF font cannot draw do not break the exports', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  await records.setName(A, 'REG001', 'Ngabo \u7530\u4E2D \u{1F600} M\u00E9lanie');
  assert.ok((await records.studentPdf(A, 'REG001')).length > 500); assert.ok((await records.classPdf(A, examId)).length > 500);
});

test('deleting an entry or a student removes the record and its stored papers', async () => {
  const { records, examId, files, store } = await setup(); await records.syncExam(A, examId);
  const s = await store.get(recordId(A, 'REG001'), A); const ids = [s!.entries[0].files.originalId!, s!.entries[0].files.markedId!];
  for (const id of ids) assert.ok((await files.read(id, A)).data.length > 0);
  assert.equal(await records.deleteEntry(A, 'REG001', s!.entries[0].entryId), true);
  for (const id of ids) await assert.rejects(files.read(id, A));
  await assert.rejects(records.student(A, 'REG001'), /No record/);
  assert.equal(await records.deleteStudent(A, 'REG002'), true); assert.equal(await records.deleteStudent(A, 'REG002'), false);
});

test('both papers can be read as page pictures, for any phone or laptop', async () => {
  const { records, examId } = await setup(); await records.syncExam(A, examId);
  const entryId = (await records.student(A, 'REG001')).entries[0].entryId;
  assert.equal(await records.pageCountOf(A, 'REG001', entryId, 'original'), 1); assert.equal(await records.pageCountOf(A, 'REG001', entryId, 'marked'), 2);
  for (const [which, n] of [['original', 1], ['marked', 1], ['marked', 2]] as const) {
    const img = await records.pageImage(A, 'REG001', entryId, which, n);
    assert.equal(img.data[0], 0xff); assert.equal(img.data[1], 0xd8, `${which} page ${n} is a JPEG`);
  }
  await assert.rejects(records.pageImage(A, 'REG001', entryId, 'original', 2), /does not exist/);
  await assert.rejects(records.pageImage(B, 'REG001', entryId, 'original', 1), /not stored|No record|not ready/, 'another lecturer cannot read it');
});
