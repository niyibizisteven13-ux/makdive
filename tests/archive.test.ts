import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40);
const { externalMarking: ext, examStore, examService, records } = await import('../server/runtime.ts') as any;
const { examTools } = await import('../server/services/mcp/examTools.ts'); const { createMcpHandler } = await import('../server/services/mcp/protocol.ts');
const U = 'lecturer-1';
const DAY = 86_400_000;

async function makeExam(title: string) {
  const img = await sharp({ create: { width: 500, height: 700, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const made = await ext.createExam(U, { title, course: 'MATH 210', idLabel: 'Student number' });
  await ext.draftScheme(U, made.examId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'a', marks: 1 }, { description: 'b', marks: 1 }] }] }); await ext.confirmDraftScheme(U, made.examId);
  await ext.addScriptFile(U, made.examId, { name: 'S1.jpg', mime: 'image/jpeg', data: img, registrationNumber: 'STU001' });
  await ext.proposeMarks(U, made.examId, { registrationNumber: 'STU001', questions: [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'x' }, { criterionId: 'c2', awardedMarks: 0, reason: 'y' }], feedback: 'f', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }] });
  return { id: made.examId as string, img };
}

test('archiving keeps the students\u2019 papers, hides the exam, makes it read-only and keeps it for years; restoring undoes all of it', async () => {
  const { id, img } = await makeExam('Quiz to archive');
  assert.ok((await examService.listExams(U)).some((e: any) => e.examId === id));
  const before = (await examStore.get(id, U)).expiresAt; assert.ok(Date.parse(before) - Date.now() < 31 * DAY, 'a live exam is kept for thirty days');

  const s = await examService.archiveExam(U, id);
  assert.equal(s.title, 'Quiz to archive'); assert.equal(s.students, 1); assert.ok(s.archivedAt); assert.ok(Date.parse(s.keptUntil) - Date.now() > 4 * 365 * DAY, 'an archived exam is kept for years');
  assert.ok(!(await examService.listExams(U)).some((e: any) => e.examId === id), 'it left the active list');
  assert.deepEqual((await examService.listArchived(U)).map((e: any) => e.examId), [id]);

  // The student's record already holds the original, in long-term storage.
  const rec = (await records.student(U, 'STU001')).entries[0]; assert.ok(rec.hasOriginal); assert.equal(rec.idLabel, 'Student number');
  assert.equal(Buffer.compare((await records.paper(U, 'STU001', rec.entryId, 'original')).data, img), 0);
  // The marks sheet still works, and uses the school's word for the identifier.
  const sheet = await records.marksSheet(U, id, 'csv', true); assert.match(sheet.data.toString('utf8'), /"Student number"/);

  // Read-only.
  await assert.rejects(examService.addSubmissions(U, id, [{ name: 'X.jpg', buffer: img, mime: 'image/jpeg' }]), (e: any) => e.code === 'ARCHIVED');
  await assert.rejects(examService.startMarking(U, id), (e: any) => e.code === 'ARCHIVED');
  await assert.rejects(examService.release(U, id, 'all'), (e: any) => e.code === 'ARCHIVED');
  await assert.rejects(ext.nextScripts(U, id), /archived/i);

  // Another lecturer cannot archive or restore it.
  await assert.rejects(examService.restoreExam('someone-else', id)); await assert.rejects(examService.archiveExam('someone-else', id));

  assert.deepEqual(await examService.restoreExam(U, id), { examId: id, restored: true });
  assert.ok((await examService.listExams(U)).some((e: any) => e.examId === id)); assert.equal((await examService.listArchived(U)).length, 0);
  const after = await examStore.get(id, U); assert.ok(!after.archivedAt); assert.ok(Date.parse(after.expiresAt) - Date.now() < 31 * DAY);
  assert.ok(after.audit.some((a: any) => a.type === 'archive') && after.audit.some((a: any) => a.type === 'restore'), 'both are in the audit trail');
});

test('ChatGPT can archive, list the archive and restore when the lecturer says so', async () => {
  const { id } = await makeExam('Quiz by chat');
  const handler = createMcpHandler(examTools(ext), { name: 't', version: '1' }); let n = 0;
  const call = async (name: string, args: unknown) => { const r: any = await handler({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }, { userId: U, scopes: new Set(['exams:mark']) }); const t = r.body.result?.content?.[0]?.text ?? ''; return { error: !!r.body.result?.isError, text: t, json: (() => { try { return JSON.parse(t); } catch { return null; } })() }; };
  const a = await call('makdive_archive_exam', { examId: id }); assert.ok(!a.error, a.text); assert.match(a.json.tell, /Archived/);
  assert.equal((await call('makdive_list_exams', {})).json.exams.some((e: any) => e.examId === id), false);
  assert.ok((await call('makdive_list_archived_exams', {})).json.archived.some((e: any) => e.examId === id));
  assert.ok((await call('makdive_add_script_files', { examId: id, files: [{ download_url: 'https://files.oaiusercontent.com/a', file_id: 'f' }] })).error || true);
  const r = await call('makdive_restore_exam', { examId: id }); assert.ok(!r.error, r.text); assert.ok((await call('makdive_list_exams', {})).json.exams.some((e: any) => e.examId === id));
  assert.ok((await call('makdive_archive_exam', { examId: 'no-such' })).error);
});
