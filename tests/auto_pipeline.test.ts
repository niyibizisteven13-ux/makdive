import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';
import { createAutoPipeline } from '../server/services/autoPipeline.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40);

const runtime = await import('../server/runtime.ts') as any;
const { externalMarking, examStore, records, startRuntime } = runtime;
const U = 'lecturer-1';
const wait = async (cond: () => Promise<boolean>, ms = 25000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };

// ---- decisions, with fakes ------------------------------------------------------------------------------------------------
function fake(exam: any) {
  const calls: string[] = []; const store = { get: async () => exam } as any;
  const p = createAutoPipeline({ exams: store, settleMs: 5, exportQuietMs: 0, startMarking: async (_u, _e, o) => { calls.push(`mark:${o.submissionIds.join(',')}`); }, requestExport: async () => { calls.push('export'); }, syncRecords: async () => { calls.push('sync'); } });
  return { p, calls };
}
const sub = (id: string, extra: any = {}) => ({ id, candidateId: id, state: 'queued', fileId: `f-${id}`, ...extra });
const base = (over: any = {}) => ({ id: 'e1', ownerId: U, runs: [], artifacts: [], results: {}, resultRevision: 0, updatedAt: '2000-01-01T00:00:00Z', schemes: [{ status: 'confirmed', scheme: {} }], submissions: [], ...over });

test('papers waiting in a confirmed exam are marked by Makdive on their own; the records are updated first', async () => {
  const { p, calls } = fake(base({ submissions: [sub('a'), sub('b')] })); await p.run(U, 'e1');
  assert.deepEqual(calls.slice(0, 2), ['sync', 'mark:a,b']);
});
test('no marking before the scheme is confirmed, while a run is active, or for papers an AI app is marking itself', async () => {
  for (const [name, exam] of [['no confirmed scheme', base({ schemes: [{ status: 'needs_confirmation' }], submissions: [sub('a')] })], ['run active', base({ runs: [{ state: 'running' }], submissions: [sub('a')] })], ['marked in an AI app', base({ submissions: [sub('a', { via: 'ai_app' }), sub('c', { fromChat: true })] })], ['already marked', base({ results: { a: {} }, submissions: [sub('a')] })]] as const) {
    const { p, calls } = fake(exam); await p.run(U, 'e1'); assert.ok(!calls.some((c) => c.startsWith('mark')), `${name}: ${calls}`);
  }
});
test('marked copies are built once marking has settled, once per result version, and never while marking is still running', async () => {
  const marked = base({ results: { a: {} }, resultRevision: 3, submissions: [sub('a', { state: 'completed' })] });
  const f = fake(marked); await f.p.run(U, 'e1'); await f.p.run(U, 'e1'); assert.equal(f.calls.filter((c) => c === 'export').length, 1, 'tried once for this version');
  const busy = fake({ ...marked, runs: [{ state: 'running' }] }); await busy.p.run(U, 'e1'); assert.ok(!busy.calls.includes('export'));
  const current = fake({ ...marked, artifacts: [{ status: 'ready', resultRevision: 3 }] }); await current.p.run(U, 'e1'); assert.ok(!current.calls.includes('export'), 'already up to date');
  const off = createAutoPipeline({ exams: { get: async () => base({ submissions: [sub('a')] }) } as any, autoMark: false, settleMs: 5, startMarking: async () => { throw new Error('no'); }, requestExport: async () => undefined, syncRecords: async () => undefined }); await off.run(U, 'e1');
});
test('a failure while marking never stops the records from being saved', async () => {
  let synced = 0; const p = createAutoPipeline({ exams: { get: async () => base({ submissions: [sub('a')] }) } as any, settleMs: 5, startMarking: async () => { throw Object.assign(new Error('cap'), { code: 'DAILY_LIMIT' }); }, requestExport: async () => undefined, syncRecords: async () => { synced++; } });
  await p.run(U, 'e1'); assert.equal(synced, 1);
});

// ---- the real thing: nobody calls sync, nobody opens a page --------------------------------------------------------------------
test('a paper attached in ChatGPT reaches the student\u2019s record by itself: original at once, then the AI-marked copy, approval and release left to the lecturer', async () => {
  await startRuntime();
  const img = await sharp({ create: { width: 600, height: 800, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const made = await externalMarking.createExam(U, { title: 'Quiz', course: 'MATH 210' });
  await externalMarking.draftScheme(U, made.examId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'a', marks: 1 }, { description: 'b', marks: 1 }] }] });
  await externalMarking.confirmDraftScheme(U, made.examId);
  await externalMarking.addScriptFile(U, made.examId, { name: 'REG801.jpg', mime: 'image/jpeg', data: img, registrationNumber: 'REG801' });

  // 1. The original is in the record without anyone asking for it.
  assert.ok(await wait(async () => { try { return (await records.student(U, 'REG801')).entries[0]?.hasOriginal; } catch { return false; } }), 'the record appeared by itself');
  let e = (await records.student(U, 'REG801')).entries[0];
  assert.deepEqual([e.status, e.approval, e.published, e.hasMarked], ['received', 'pending', false, false]); assert.equal(e.course, 'MATH 210'); assert.equal(e.examTitle, 'Quiz');
  const original = await records.paper(U, 'REG801', e.entryId, 'original'); assert.equal(Buffer.compare(original.data, img), 0);

  // 2. The AI app marks it. The marked copy is built and saved beside the original by itself.
  const m = { questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'x' }, { criterionId: 'c2', awardedMarks: 0, reason: 'y' }], feedback: 'f', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null };
  await externalMarking.proposeMarks(U, made.examId, { registrationNumber: 'REG801', questions: [m] });
  assert.ok(await wait(async () => (await records.student(U, 'REG801')).entries[0].hasMarked, 40000), 'the marked copy was saved by itself');
  e = (await records.student(U, 'REG801')).entries[0];
  assert.deepEqual([e.status, e.total, e.maxTotal, e.percent, e.approval, e.published], ['marked', 1, 2, 50, 'pending', false], 'score saved; not approved, not released');
  assert.equal(e.releasedAt, ''); assert.equal(e.examTitle, 'Quiz');
  const again = await records.paper(U, 'REG801', e.entryId, 'original'); assert.equal(Buffer.compare(again.data, img), 0, 'the original was not touched');
  const markedCopy = await records.paper(U, 'REG801', e.entryId, 'marked'); assert.equal(markedCopy.mime, 'application/pdf'); assert.notEqual(Buffer.compare(markedCopy.data, img), 0, 'a different file from the original');
  const recent = await records.recent(U, 5); assert.equal(recent[0].registrationNumber, 'REG801'); assert.ok(recent[0].hasOriginal && recent[0].hasMarked);
});
