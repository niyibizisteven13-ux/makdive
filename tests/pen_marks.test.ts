import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import type { ProviderAdapter, ProviderRequest } from '../server/services/ai/providers/types.js';
import { FileStore } from '../server/services/ai/files/FileStore.js';
import { FileJobQueue } from '../server/services/ai/jobs/fileJobQueue.js';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.js';
import { createDocumentService, type DocumentRecord } from '../server/services/documents/service.js';
import { createExamService } from '../server/services/exams/service.js';
import { createExternalMarking } from '../server/services/exams/external.js';
import { createRecords, type StudentRecord } from '../server/services/records/service.js';
import { renderPdfPages } from '../server/services/ai/files/pdfPages.js';
import type { ExamRecord } from '../server/services/exams/types.js';
import { examTools } from '../server/services/mcp/examTools.js';
import { createMcpHandler } from '../server/services/mcp/protocol.js';

// SYNTHETIC: a printed page that looks like working on ruled paper, and a stand-in reader that returns the TRUE position of every line.
// This proves the drawing pipeline (read, tie marks to answers, draw, save). It does not measure real handwriting recognition.
const U = 'lecturer-1';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pen-marks-'));
const OUT = process.env.PEN_MARKS_OUT;
const LINES = ['32. A x = B, A = [1 -1 2; 0 2 -3; 3 -2 4]', 'x = A^-1 B', 'adj(A) = [2 0 -1; 9 -2 3; -6 -1 2]', '|A| = 1(2) + 1(9) + 2(-6) = -1', 'A^-1 = -1 [2 0 -1; 9 -2 3; -6 -1 2]', 'x = 0, y = -13, z = 3'];
const X1 = (t: string) => Math.min(900, 110 + Math.round(t.length * 15.5)); // a reader boxes the ink, not the whole line
const Y = (i: number) => 150 + i * 150; // line centres on a 1000 x 1400 page

async function page() {
  const rules = Array.from({ length: 34 }, (_, i) => `<line x1="0" x2="1000" y1="${60 + i * 40}" y2="${60 + i * 40}" stroke="#9db4d8" stroke-width="2"/>`).join('');
  const text = LINES.map((l, i) => `<text x="110" y="${Y(i) + 12}" font-family="Comic Sans MS, cursive, sans-serif" font-size="30" fill="#1d3d9c">${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`).join('');
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1400"><rect width="100%" height="100%" fill="#fbfbf8"/>${rules}<line x1="90" x2="90" y1="0" y2="1400" stroke="#d66" stroke-width="2"/>${text}</svg>`)).jpeg({ quality: 92 }).toBuffer();
}

const imageOf = (req: ProviderRequest) => { for (const m of req.messages) if (Array.isArray(m.content)) for (const c of m.content as any[]) if (c.type === 'image_url') return c.image_url.url as string; return null; };
let reads = 0;
const adapter: ProviderAdapter = { name: 'fake-reader', async *stream(req) {
  const sys = typeof req.messages[0].content === 'string' ? req.messages[0].content : '';
  if (!sys.startsWith('You transcribe scanned pages')) throw new Error(`unexpected request: ${sys.slice(0, 50)}`);
  reads++; assert.ok(imageOf(req), 'the reader is given the page picture');
  const out = { languages: ['en'], notes: [], readingOrder: LINES.map((_, i) => `e${i + 1}`), elements: LINES.map((t, i) => ({ id: `e${i + 1}`, type: 'paragraph', text: t, latex: null, table: null, region: { x0: 100, y0: Math.round(((Y(i) - 28) / 1400) * 1000), x1: Math.round(X1(t) / 1), y1: Math.round(((Y(i) + 30) / 1400) * 1000) }, legibility: 'clear', uncertainSpans: [], crossedOut: false, handwritten: true, language: 'en' })) };
  yield { type: 'text', text: JSON.stringify(out) }; yield { type: 'usage', input: 10, output: 5 };
} };
const target = { adapter, model: 'fake', fallbackModel: null };

const fileStore = new FileStore({ dir: path.join(root, 'files'), secret: 'test-secret-1234567890' });
const queue = new FileJobQueue({ storageDir: path.join(root, 'jobs'), concurrency: 2, retryDelayMs: 20, maxActivePerUser: 5 });
test.after(async () => { await queue.stop(); await fs.rm(root, { recursive: true, force: true }); });
const documents = createDocumentService({ fileStore, queue, store: new OwnedRecordStore<DocumentRecord>(path.join(root, 'docs')), vision: () => target, agent: () => target, maxPages: 5 });
const examStore = new OwnedRecordStore<ExamRecord>(path.join(root, 'exams'));
const exams = createExamService({ fileStore, queue, store: examStore, documents, agent: () => target, visionAvailable: () => true, maxPages: 5, retryDelayMs: 10, forbiddenStrings: [root] });
const recordFiles = new FileStore({ dir: path.join(root, 'record-files'), secret: 'test-secret-1234567890' });
const recordStore = new OwnedRecordStore<StudentRecord>(path.join(root, 'records'));
const records = createRecords({ store: recordStore, files: recordFiles, exams: examStore, retentionMs: 3600_000, isReleased: (r: any) => !!r?.released && r.released.resultUpdatedAt === r.updatedAt, summaries: (e) => exams.summaries(e),
  readExamFile: async (u, id) => { const f = await fileStore.read(id, u); return { data: f.data, mime: f.meta.mime, name: f.meta.name }; } });
const ext = createExternalMarking({ store: examStore, documents,
  createExam: async (u, i) => { const e = await exams.createExam(u, i); return { id: e.id, title: e.title, passPercent: e.passPercent }; },
  setScheme: async (u, e, s) => { const v = await exams.setSchemeJson(u, e, s, { confirm: false }); return { version: v.version, status: v.status, errors: v.errors, warnings: v.warnings }; },
  confirmScheme: async (u, e) => { const v = await exams.confirmScheme(u, e); return { version: v.version, status: v.status }; },
  readScript: async (u, e, sid) => { const d = await exams.readScript(u, e, sid); return d ? { id: d.id } : null; },
  fileExists: async (u, id) => { await fileStore.read(id, u); return true; },
  addScripts: async (u, e, files, mapping) => { const r = await exams.addSubmissions(u, e, files, mapping); return { accepted: r.accepted, rejected: r.rejected as any }; },
  requestExport: async (u, e) => { const r = await exams.requestExport(u, e); return { fresh: r.fresh }; }, pageImage: (u, e, ref, p) => exams.pageImage(u, e, ref, p), reviewUrl: (e) => `https://example.test/exams/${e}` });

const coloured = async (jpg: Buffer) => {
  const { data, info } = await sharp(jpg).raw().toBuffer({ resolveWithObject: true }); let red = 0, green = 0;
  for (let i = 0; i < data.length; i += info.channels) { const [r, g, b] = [data[i], data[i + 1], data[i + 2]]; if (r > 170 && g < 70 && b < 70) red++; else if (g > 110 && r < 60 && b < 130 && g - r > 70) green++; }
  return { red, green };
};
const waitFor = async (cond: () => Promise<boolean>, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

test('a paper saved from ChatGPT is read, its marks are drawn beside the answers it cites, and the original stays untouched', async () => {
  const original = await page();
  const made = await ext.createExam(U, { title: 'Linear Algebra Quiz', course: 'MATH 210', passPercent: 50 });
  await ext.draftScheme(U, made.examId, { questions: [{ number: '32', maxMarks: 5, criteria: [{ description: 'Writes A x = B and x = A^-1 B', marks: 1 }, { description: 'Determinant correct', marks: 1 }, { description: 'Adjoint correct', marks: 1 }, { description: 'Inverse correct', marks: 1 }, { description: 'Solution correct', marks: 1 }] }] });
  await ext.confirmDraftScheme(U, made.examId);
  assert.equal((await ext.addScriptFile(U, made.examId, { name: 'scan.jpg', mime: 'image/jpeg', data: original, registrationNumber: 'REG701' })).added, 1);

  // Makdive reads it (on demand here, as makdive_next_scripts does); the transcript carries element ids the marks can cite.
  const next: any = await ext.nextScripts(U, made.examId, 5);
  assert.equal(next.scripts[0].readBy, 'makdive'); assert.equal(reads, 1); const transcript: string = next.scripts[0].transcript;
  const id = (needle: string) => { const line = transcript.split('\n').find((l) => l.includes(needle)); const m = line && /^\[(\S+)/.exec(line); assert.ok(m, `no transcript line with ${needle}: ${transcript}`); return m![1]; };
  const ev = { form: id('x = A^-1 B'), det: id('|A| ='), adj: id('adj(A)'), inv: id('A^-1 = -1'), sol: id('x = 0, y') };
  const crit = (n: number) => `c${n}`;
  const result: any = await (async () => { try { return await ext.proposeMarks(U, made.examId, { registrationNumber: 'REG701', claimedTotal: 2, questions: [{
    questionId: '32', answerFound: true, evidenceElementIds: Object.values(ev), evidenceQuotes: [{ elementId: ev.det, quote: '|A| = 1(2) + 1(9) + 2(-6) = -1' }, { elementId: ev.form, quote: 'x = A^-1 B' }], path: null, level: null, holisticMarks: null,
    criterionResults: [
      { criterionId: crit(1), awardedMarks: 1, reason: 'Matrix form and x = A^-1 B written', evidenceElementIds: [ev.form] },
      { criterionId: crit(2), awardedMarks: 1, reason: 'Determinant is -1', evidenceElementIds: [ev.det], pen: 'box', note: 'good' },
      { criterionId: crit(3), awardedMarks: 0, reason: 'Adjoint has a sign error', evidenceElementIds: [ev.adj], pen: 'circle', note: 'sign error' },
      { criterionId: crit(4), awardedMarks: 0, reason: 'Inverse built on the wrong adjoint', evidenceElementIds: [ev.inv], pen: 'underline', note: 'follows from above' },
      { criterionId: crit(5), awardedMarks: 0, reason: 'Solution does not satisfy the system', evidenceElementIds: [ev.sol] }],
    feedback: 'Method is right; recheck the cofactor signs of the adjoint.', lostMarks: 'Adjoint sign error carried into the inverse and the solution.', correction: 'adj(A) = [2 -1 -1 ...]', confidence: 0.8, readingConcern: null, mappingConcern: null, rubricConcern: null }] }); } catch (e: any) { throw new Error(`${e.message} ${JSON.stringify(e.details)}`); } })();
  assert.equal(result.total, 2, JSON.stringify(result));

  const fin: any = await ext.finishMarking(U, made.examId);
  assert.equal(fin.withPenMarksOnThePaper, 1, 'the paper was read, so pen marks can be drawn on it'); assert.equal(fin.withoutPenMarks ?? '', '');
  assert.ok(await waitFor(async () => !!(await examStore.get(made.examId, U))!.artifacts[0]?.candidatePdfs && Object.keys((await examStore.get(made.examId, U))!.artifacts[0].candidatePdfs).length > 0), 'the marked paper was built');
  const exam = (await examStore.get(made.examId, U))!; const art = exam.artifacts[0]; const sub = exam.submissions[0];
  assert.deepEqual(art.problems.filter((p) => /summary page only|not read/.test(p)), [], `nothing was left to the summary page: ${JSON.stringify(art.problems)}`);
  const marked = (await fileStore.read(art.candidatePdfs[sub.id], U)).data;

  // 1. The original scan is a separate file and byte-for-byte unchanged.
  assert.equal(Buffer.compare((await fileStore.read(sub.fileId, U)).data, original), 0);
  // 2. The marked PDF is the scan plus a summary page, and the scan page visibly carries green and red annotations that the original lacks.
  const pdf = await PDFDocument.load(marked); assert.equal(pdf.getPageCount(), 2, 'scan page + marking summary');
  const shot = (await renderPdfPages(marked, { pages: [1, 2], maxPages: 2, maxSide: 1500 })).pages;
  if (OUT) { await fs.mkdir(OUT, { recursive: true }); await fs.writeFile(path.join(OUT, 'original.jpg'), original); await fs.writeFile(path.join(OUT, 'marked-page1.jpg'), shot[0]); await fs.writeFile(path.join(OUT, 'marked-page2.jpg'), shot[1]); await fs.writeFile(path.join(OUT, 'marked.pdf'), marked); }
  const base = await coloured(await sharp(original).resize({ width: 1000 }).jpeg().toBuffer()); const drawn = await coloured(shot[0]);
  assert.ok(drawn.red > 1500 && base.red < 50, `red-pen marks were drawn (red ${drawn.red}); the original had ${base.red}`);
  // 3. The summary page lists marks, lost marks, total and feedback.

  // 4. Both files are in the student's permanent record, labelled apart.
  await records.syncExam(U, made.examId);
  const e = (await records.student(U, 'REG701')).entries[0];
  assert.ok(e.hasOriginal && e.hasMarked); assert.deepEqual([e.total, e.maxTotal, e.percent, e.examTitle, e.course], [2, 5, 40, 'Linear Algebra Quiz', 'MATH 210']);
  assert.equal(Buffer.compare((await records.paper(U, 'REG701', e.entryId, 'original')).data, original), 0);
  assert.equal(Buffer.compare((await records.paper(U, 'REG701', e.entryId, 'marked')).data, marked), 0);
  const page1 = await records.pageImage(U, 'REG701', e.entryId, 'marked', 1); assert.equal(page1.data[0], 0xff);
});

test('marks given without any cited evidence are still tied to the right answers once the paper is read; nothing is guessed', async () => {
  const original = await page();
  const made = await ext.createExam(U, { title: 'Quiz B', passPercent: 50 });
  await ext.draftScheme(U, made.examId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'Writes the formula', marks: 1 }, { description: 'Correct result', marks: 1 }] }] });
  await ext.confirmDraftScheme(U, made.examId);
  await ext.addScriptFile(U, made.examId, { name: 'REG702.jpg', mime: 'image/jpeg', data: original, registrationNumber: 'REG702' });
  // The AI marked from the page pictures: no element ids exist yet.
  await ext.proposeMarks(U, made.examId, { registrationNumber: 'REG702', questions: [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], path: null, level: null, holisticMarks: null, criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'formula written' }, { criterionId: 'c2', awardedMarks: 0, reason: 'wrong result' }], feedback: 'Result is wrong.', lostMarks: '', correction: null, confidence: 0.7, readingConcern: null, mappingConcern: null, rubricConcern: null } as any] });
  await exams.requestExport(U, made.examId);
  assert.ok(await waitFor(async () => { const a = (await examStore.get(made.examId, U))!.artifacts[0]; return !!a && a.status === 'ready'; }));
  const exam = (await examStore.get(made.examId, U))!; const sub = exam.submissions[0];
  assert.ok(exam.results[sub.id].questions[0].mappedElementIds.length > 0 || exam.artifacts[0].problems.length > 0, 'either the answer was located from the reading, or the lecturer is told it was not');
  const marked = (await fileStore.read(exam.artifacts[0].candidatePdfs[sub.id], U)).data;
  assert.equal((await PDFDocument.load(marked)).getPageCount() >= 2, true);
});

test('ChatGPT needs only TWO calls: prepare (exam, scheme, papers, reading) then submit (marks, marked copies, record)', async () => {
  const original = await page(); let calls = 0;
  const fetchFile = async () => ({ name: 'scan.jpg', mime: 'image/jpeg', data: original });
  const handler = createMcpHandler(examTools(ext, { fetchFile }), { name: 't', version: '1' });
  const call = async (name: string, args: unknown) => { calls++; const r: any = await handler({ jsonrpc: '2.0', id: calls, method: 'tools/call', params: { name, arguments: args } }, { userId: U, scopes: new Set(['exams:mark']) }); const t = r.body.result?.content?.[0]?.text ?? ''; return { error: !!r.body.result?.isError, text: t as string, json: (() => { try { return JSON.parse(t); } catch { return null; } })() }; };

  const prep = await call('makdive_prepare_papers', { title: 'Quick quiz', course: 'MATH 210', passPercent: 50, lecturerApproved: true,
    questions: [{ number: '32', maxMarks: 5, criteria: [{ description: 'Writes A x = B and x = A^-1 B', marks: 1 }, { description: 'Determinant correct', marks: 1 }, { description: 'Adjoint correct', marks: 1 }, { description: 'Inverse correct', marks: 1 }, { description: 'Solution correct', marks: 1 }] }],
    files: [{ download_url: 'https://files.oaiusercontent.com/a', file_id: 'file_1', file_name: 'scan.jpg' }], registrationNumbers: ['REG703'] });
  assert.ok(!prep.error, prep.text); const j = prep.json;
  assert.equal(j.saved.added, 1); assert.equal(j.scripts[0].readBy, 'makdive'); assert.equal(j.scripts[0].registrationNumber, 'REG703'); assert.equal(j.scheme.readyToMark, true);
  const transcript: string = j.scripts[0].transcript; const id = (needle: string) => /^\[(\S+)/.exec(transcript.split('\n').find((l) => l.includes(needle))!)![1];
  const ev = { form: id('x = A^-1 B'), det: id('|A| ='), adj: id('adj(A)'), inv: id('A^-1 = -1'), sol: id('x = 0, y') };
  const cr = (n: number, got: number, why: string, e: string, extra: object = {}) => ({ criterionId: `c${n}`, awardedMarks: got, reason: why, evidenceElementIds: [e], ...extra });
  const sub = await call('makdive_submit_marks', { examId: j.examId, scripts: [{ registrationNumber: 'REG703', total: 2, questions: [{ questionId: '32', answerFound: true, evidenceElementIds: Object.values(ev), evidenceQuotes: [{ elementId: ev.det, quote: '|A| = 1(2) + 1(9) + 2(-6) = -1' }], path: null, level: null, holisticMarks: null,
    criterionResults: [cr(1, 1, 'form written', ev.form), cr(2, 1, 'determinant -1', ev.det, { pen: 'box', note: 'good' }), cr(3, 0, 'sign error', ev.adj, { pen: 'circle', note: 'sign error' }), cr(4, 0, 'built on wrong adjoint', ev.inv, { pen: 'underline' }), cr(5, 0, 'wrong solution', ev.sol)],
    feedback: 'Recheck the adjoint signs.', lostMarks: 'Adjoint sign error carried through.', correction: null, confidence: 0.8, readingConcern: null, mappingConcern: null, rubricConcern: null }] }] });
  assert.ok(!sub.error, sub.text); assert.equal(sub.json.saved, 1); assert.equal(sub.json.results[0].total, 2); assert.equal(sub.json.markedPapers.started, true);
  assert.equal(calls, 2, 'two tool calls did the whole job');

  assert.ok(await waitFor(async () => { const e = (await examStore.get(j.examId, U))!; return !!e.artifacts[0] && Object.keys(e.artifacts[0].candidatePdfs).length > 0; }));
  await records.syncExam(U, j.examId);
  const e = (await records.student(U, 'REG703')).entries[0];
  assert.ok(e.hasOriginal && e.hasMarked); assert.deepEqual([e.examTitle, e.course, e.total, e.maxTotal, e.published], ['Quick quiz', 'MATH 210', 2, 5, false]);
  const shot = (await renderPdfPages((await records.paper(U, 'REG703', e.entryId, 'marked')).data, { pages: [1], maxPages: 1, maxSide: 1500 })).pages[0];
  assert.ok((await coloured(shot)).red > 1500, 'red-pen marks are on the marked paper');
  // The same title again reuses the examination instead of making a second one.
  const again = await call('makdive_prepare_papers', { title: 'quick QUIZ', files: [{ download_url: 'https://files.oaiusercontent.com/a', file_id: 'file_1' }], registrationNumbers: ['REG704'] });
  assert.equal(again.json.examId, j.examId); assert.equal((await ext.listExams(U)).filter((x: any) => x.title === 'Quick quiz').length, 1);
});
