import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { ProviderAdapter, ProviderRequest } from '../server/services/ai/providers/types.js';
import { FileStore } from '../server/services/ai/files/FileStore.js';
import { FileJobQueue } from '../server/services/ai/jobs/fileJobQueue.js';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.js';
import { createDocumentService, type DocumentRecord, type PageReadingRecord } from '../server/services/documents/service.js';
import { createExamService } from '../server/services/exams/service.js';
import type { ExamRecord } from '../server/services/exams/types.js';
import { matchAnswers } from '../server/services/exams/matching.js';

// SYNTHETIC: generated pages and a stand-in reader that returns scripted lines. This tests the pipeline (pages, order, duplicates, resume,
// memory), not how well a model reads real handwriting.
process.env.DOC_PAGE_CONCURRENCY = '1';
const U = 'lecturer-1';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'large-scripts-'));
const fileStore = new FileStore({ dir: path.join(root, 'files'), secret: 'test-secret-1234567890', maxFileBytes: 1 << 30 });
const queue = new FileJobQueue({ storageDir: path.join(root, 'jobs'), concurrency: 2, retryDelayMs: 20, maxActivePerUser: 5 });
test.after(async () => { await queue.stop(); await fs.rm(root, { recursive: true, force: true }); });

const textOf = (req: ProviderRequest) => req.messages.map((m) => (typeof m.content === 'string' ? m.content : (m.content as any[]).map((c) => c.text ?? '').join(''))).join('\n');
/** What the stand-in reader "sees" on page n of the script being processed. */
const reader = { reads: [] as number[], printed: (n: number): number | null => n, printedFor: (_k: number): string | null => null as string | null, failAt: null as number | null, failOnce: true, qLines: (n: number): string[] => n === 1 ? ['1) first answer is here'] : n === 2 ? ['2) working starts here', 'line of working'] : ['more working continues', 'still the same answer'], marks: 0, aiGroups: (_l: string[], _p: string): Array<{ scripts: string[]; confidence: number; evidence: string }> => [], prompts: [] as string[], starts: [] as string[] };
const scriptIndexOf = async (req: ProviderRequest): Promise<number> => { const m = /data:image\/(?:png|jpeg);base64,([A-Za-z0-9+\/=]+)/.exec(JSON.stringify(req.messages)); if (!m) return 1; const meta = await sharp(Buffer.from(m[1], 'base64')).metadata(); const ratio = (meta.height ?? 1) / (meta.width ?? 1); return [1, 2, 3].map((k) => [k, Math.abs(ratio - (880 + 40 * k) / 640)] as const).sort((a, b) => a[1] - b[1])[0][0]; };
const adapter: ProviderAdapter = { name: 'stand-in', async *stream(req) {
  const sys = typeof req.messages[0].content === 'string' ? req.messages[0].content : ''; let out: unknown;
  if (sys.startsWith('You transcribe scanned pages')) {
    const n = Number(/Transcribe page (\d+)\./.exec(textOf(req))![1]); reader.reads.push(n);
    if (reader.failAt === n && reader.failOnce) { reader.failOnce = false; throw Object.assign(new Error('refused'), { category: 'CONTENT_REFUSED' }); }
    const idx = await scriptIndexOf(req); const lines = reader.qLines(idx); const pn = reader.printedFor(idx);
    const els = [...lines.map((t, i) => ({ id: `e${i + 1}`, text: t, y: 120 + i * 90 })), ...(pn ? [{ id: 'pn', text: `${pn}`, y: 930 }] : [])];
    out = { languages: ['en'], notes: [], readingOrder: els.map((e) => e.id), elements: els.map((e) => ({ id: e.id, type: 'paragraph', text: e.text, latex: null, table: null, region: { x0: 120, y0: e.y, x1: 620, y1: e.y + 50 }, legibility: 'clear', uncertainSpans: [], crossedOut: false, handwritten: true, language: 'en' })) };
  } else if (sys.startsWith('You look at scanned pages')) {
    const m = /pages (\d+) to (\d+)/.exec(textOf(req))!; const first = Number(m[1]); const last = Number(m[2]); reader.starts.push(`${first}-${last}`);
    out = { pages: Array.from({ length: last - first + 1 }, (_, i) => ({ page: first + i, startsNewStudent: (first + i - 1) % 4 === 0, name: null })) };
  } else if (sys.startsWith('You decide which scanned exam scripts')) {
    const labels = [...textOf(req).matchAll(/^SCRIPT (\S+)/gm)].map((m) => m[1]); out = { groups: reader.aiGroups(labels, textOf(req)) };
  } else if (sys.startsWith('You are an experienced examiner')) {
    const prompt = textOf(req); reader.marks++; reader.prompts.push(prompt);
    const ids = /Mark exactly these question ids: ([^\n.]+)/.exec(prompt)![1].split(',').map((x) => x.trim());
    const lines = [...prompt.matchAll(/^\[(p\d+-e\d+) [^\]]*\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
    const critIds = (q: string) => [...prompt.matchAll(new RegExp(`- (${q}-[\\w-]+) \\[(\\w+)\\]`, 'g'))].map((m) => m[1]);
    out = { questions: ids.map((q) => { const ev = lines.find((l) => /answer|working/.test(l.text)) ?? lines[0]; return { questionId: q, answerFound: !!ev, evidenceElementIds: ev ? [ev.id] : [], evidenceQuotes: ev ? [{ elementId: ev.id, quote: ev.text }] : [], path: null, level: null, holisticMarks: null, criterionResults: critIds(q).map((c) => ({ criterionId: c, awardedMarks: 2, reason: 'Correct' })), feedback: 'Well done.', lostMarks: '', correction: null, confidence: 0.9, readingConcern: null, mappingConcern: null, rubricConcern: null }; }) };
  } else throw new Error(`unexpected request: ${sys.slice(0, 50)}`);
  yield { type: 'text', text: JSON.stringify(out) }; yield { type: 'usage', input: 10, output: 5 };
} };
const target = { adapter, model: 'stand-in', fallbackModel: null };
const documents = createDocumentService({ fileStore, queue, store: new OwnedRecordStore<DocumentRecord>(path.join(root, 'docs')), pageStore: new OwnedRecordStore<PageReadingRecord>(path.join(root, 'pages')), vision: () => target, agent: () => target });
const examStore = new OwnedRecordStore<ExamRecord>(path.join(root, 'exams'));
const exams = createExamService({ fileStore, queue, store: examStore, documents, agent: () => ({ ...target, supportsVision: true }), visionAvailable: () => true, candidateConcurrency: 1, corrections: new OwnedRecordStore<any>(path.join(root, 'corrections')), retryDelayMs: 10, forbiddenStrings: [root] });
import { createRecords, type StudentRecord } from '../server/services/records/service.js';
import { currentSummaries } from '../server/services/exams/results.js';
import { isReleased } from '../server/services/exams/service.js';
const recordFiles = new FileStore({ dir: path.join(root, 'record-files'), secret: 'test-secret-1234567890', maxFileBytes: 1 << 30 });
const records = createRecords({ store: new OwnedRecordStore<StudentRecord>(path.join(root, 'records')), files: recordFiles, exams: examStore, retentionMs: 1e12, summaries: (e) => ({ list: currentSummaries(e).summaries }), isReleased,
  readExamFile: async (u, id) => { const f = await fileStore.read(id, u); return { data: f.data, mime: f.meta.mime, name: f.meta.name }; } } as any);
const SCHEME = { title: 'Quiz', totalMarks: 8, allowHalfMarks: false, questions: [1, 2, 3, 4].map((n) => ({ id: `Q${n}`, number: String(n), text: `Question ${n}.`, maxMarks: 2, criteria: [{ id: `Q${n}-A`, description: 'Correct', marks: 2, kind: 'answer' }] })) };
async function newExam(title: string) { const e = await exams.createExam(U, { title }); const v = await exams.setSchemeJson(U, e.id, SCHEME as any, { confirm: true }); assert.equal(v.status, 'confirmed', JSON.stringify(v.errors)); return e.id as string; }
async function waitRun(examId: string) { for (let i = 0; i < 4000; i++) { const e = await exams.load(U, examId); const r = e.runs[e.runs.length - 1]; if (r && ['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state)) return e; await new Promise((r2) => setTimeout(r2, 50)); } throw new Error('the run did not finish'); }
// MADE-UP DATA ONLY: the student below does not exist.
const REG = '2200000001';
reader.qLines = (n) => (n === 1 ? ['1) answer one'] : n === 2 ? ['2) answer two', '3) answer three'] : ['4) answer four']); reader.printed = () => null;
let salt = 0; const jpg = (n: number, q = 92, s2 = ++salt) => sharp({ create: { width: 640, height: 880 + 40 * n, channels: 3, background: { r: 252, g: 250, b: 244 } } }).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="${880 + 40 * n}"><text x="60" y="120" font-size="46" fill="#223">page ${n} writing ${n * 7}</text><rect x="${10 + (s2 % 40) * 2}" y="${860 - (s2 % 17) * 7}" width="6" height="6" fill="#223"/><rect x="${40 + n * 90}" y="300" width="${120 + n * 30}" height="${90 + n * 25}" fill="#223"/></svg>`) }]).jpeg({ quality: q }).toBuffer();

const fileStoreRef = fileStore; void fileStoreRef;
async function upload(title: string, ids: Array<string | null>) {
  const examId = await newExam(title); const files = [await jpg(1), await jpg(2), await jpg(3)].slice(0, ids.length);
  const mapping = ids.map((id, i) => (id ? [{ fileName: `p${i + 1}.jpg`, candidateId: id, candidateName: i === 0 ? 'Test Student' : undefined }] : [])).flat();
  const out = await exams.addSubmissions(U, examId, files.map((b, i) => ({ name: `p${i + 1}.jpg`, buffer: b, mime: 'image/jpeg' })), mapping); assert.equal(out.accepted.length, ids.length, JSON.stringify(out.rejected));
  return examId;
}
async function waitReport(examId: string, ms = 120000) { const end = Date.now() + ms; let r: any; while (Date.now() < end) { r = await exams.workflowReport(U, examId); if (r.done && r.state === 'done') return r; await new Promise((x) => setTimeout(x, 300)); } throw new Error(`the workflow did not finish: ${JSON.stringify(r?.stages)} ${r?.state} ${r?.error}`); }

test('printed page numbers prove which loose pages belong to one student; weaker evidence is only a suggestion', async () => {
  const { proposeGroups } = await import('../server/services/exams/workflow.js');
  const mk = (subs: any[], pages: any[]) => ({ submissions: subs, pages, results: {} }) as any;
  const sub = (id: string, cid: string, extra: any = {}) => ({ id, candidateId: cid, fileId: `f${id}`, pages: 1, identity: extra.identity ?? 'manifest', ...extra });
  const page = (sid: string, no: number | null, of: number | null = 3) => ({ submissionId: sid, n: 1, fp: '0', ink: 0.1, blank: false, read: true, printedNo: no, printedOf: no ? of : null });
  const ph = (s: any) => s.identity === 'assigned'; const none = () => false;
  // the scenario: one real record saying "1 of 3", two made-up labels carrying 2 and 3
  let g = proposeGroups(mk([sub('a', '2200000001'), sub('b', 'C002', { identity: 'assigned' }), sub('c', 'C003', { identity: 'assigned' })], [page('a', 1), page('b', 2), page('c', 3)]), ph, none);
  assert.equal(g.length, 1); assert.equal(g[0].certainty, 'certain'); assert.equal(g[0].primary, 'a'); assert.deepEqual(g[0].members.sort(), ['b', 'c']); assert.match(g[0].reason, /missing page numbers 2, 3/);
  // no printed numbers: only a suggestion, never certain
  g = proposeGroups(mk([sub('a', '2200000001'), sub('b', 'C002', { identity: 'assigned' }), sub('c', 'C003', { identity: 'assigned' })], [page('a', null), page('b', null), page('c', null)]), ph, none);
  assert.deepEqual(g.map((x) => x.certainty), ['suggested']); assert.deepEqual(g[0].members.sort(), ['b', 'c']); assert.match(g[0].reason, /nothing on the paper proves it/);
  // two loose scripts claiming the same page number: not certain
  g = proposeGroups(mk([sub('a', 'R1'), sub('b', 'C002', { identity: 'assigned' }), sub('c', 'C003', { identity: 'assigned' })], [page('a', 1), page('b', 2), page('c', 2)]), ph, none); assert.ok(g.every((x) => x.certainty !== 'certain'));
  // two different complete students are never grouped, even uploaded together
  g = proposeGroups(mk([sub('a', 'R1'), sub('b', 'R2')], [page('a', 1, 1), page('b', 1, 1)]), ph, none); assert.deepEqual(g, []);
  // a page that fits two incomplete students is ambiguous, so nothing is certain
  g = proposeGroups(mk([sub('a', 'R1'), sub('d', 'R2'), sub('b', 'C002', { identity: 'assigned' })], [page('a', 1), page('d', 1), page('b', 2)]), ph, none); assert.ok(g.every((x) => x.certainty !== 'certain'));
  // released scripts are left alone
  g = proposeGroups(mk([sub('a', 'R1'), sub('b', 'C002', { identity: 'assigned' })], [page('a', 1, 2), page('b', 2, 2)]), ph, (id) => id === 'a'); assert.deepEqual(g, []);
});

test('autoGroup combines proven pages into one script, keeps the originals, and is safe to run twice', async () => {
  const examId = await upload('auto group', [REG, null, null]); await exams.ensureLedger(U, examId); const e = await exams.load(U, examId);
  await examStore.update(examId, U, (x: any) => { const by = (i: number) => x.submissions[i].id; const set = (sid: string, no: number) => { for (const p of x.pages) if (p.submissionId === sid) { p.read = true; p.printedNo = no; p.printedOf = 3; } }; set(by(0), 1); set(by(1), 2); set(by(2), 3); });
  const first = await exams.autoGroup(U, examId); assert.equal(first.merged.length, 1); assert.equal(first.merged[0].candidateId, REG); assert.equal(first.merged[0].pages, 3); assert.deepEqual(first.failed, []);
  const after = await exams.load(U, examId); assert.equal(after.submissions.length, 1); assert.equal(after.submissions[0].sources.length, 3); assert.ok(after.audit.some((a: any) => a.type === 'merge'));
  const second = await exams.autoGroup(U, examId); assert.deepEqual(second.merged, [], 'nothing is merged twice'); assert.equal((await exams.load(U, examId)).merges.length, 1);
});

test('MARK ALL STUDENTS: one call reads, groups by printed page numbers, marks, and reports; calling again changes nothing', { timeout: 180_000 }, async () => {
  reader.reads = []; reader.marks = 0; reader.failAt = null; reader.printedFor = (k: number) => `${k} / 3`;
  reader.qLines = (k: number) => (k === 1 ? ['1) answer one'] : k === 2 ? ['2) answer two', '3) answer three'] : ['4) answer four']);
  const examId = await upload('mark all', [REG, null, null]);
  const started = await exams.markAll(U, examId); assert.equal(started.started, true);
  const rep = await waitReport(examId); 
  // grouped: one student, three pages, identified by the registration number
  assert.equal(rep.merged.length, 1); assert.equal(rep.stages.received, 1); assert.equal(rep.stages.pagesTotal, 3); assert.equal(rep.students.length, 1); assert.equal(rep.students[0].candidateId, REG); assert.equal(rep.students[0].pages, 3);
  // marked: one result, four questions across three pages, one total
  const e = await exams.load(U, examId); assert.equal(Object.keys(e.results).length, 1); assert.equal(e.submissions.length, 1); const res = Object.values(e.results)[0] as any; assert.deepEqual(res.questions.map((q: any) => q.number), ['1', '2', '3', '4']);
  assert.equal(rep.students[0].total, 8); assert.equal(rep.students[0].maxTotal, 8); assert.equal(rep.students[0].percent, 100); assert.equal(rep.students[0].passed, true); assert.equal(reader.marks, 4, 'each of the four questions was marked once');
  assert.equal(rep.stages.marksSaved, 1); assert.equal(rep.stages.completed, 1); assert.equal(rep.exceptions.filter((x: any) => x.type !== 'marked_paper_pending').length, 0, JSON.stringify(rep.exceptions));
  // the marked paper is drawn and filed beside the original
  await exams.requestExport(U, examId); const end = Date.now() + 90000; let art: any; while (Date.now() < end) { art = (await examStore.get(examId, U)).artifacts.find((a: any) => a.status === 'ready'); if (art?.candidatePdfs && Object.keys(art.candidatePdfs).length) break; await new Promise((x) => setTimeout(x, 400)); }
  assert.ok(art && Object.keys(art.candidatePdfs).length === 1, 'the marked paper was generated'); const pdf = await PDFDocument.load((await fileStore.read(Object.values(art.candidatePdfs)[0] as string, U)).data); assert.ok(pdf.getPageCount() >= 3, 'three script pages plus the summary');
  await records.syncExam(U, examId); const rec = await records.student(U, REG); assert.equal(rec.entries.length, 1); assert.equal(rec.entries[0].hasOriginal, true); assert.equal(rec.entries[0].hasMarked, true); assert.equal(rec.entries[0].total, 8); assert.equal(await records.pageCountOf(U, REG, rec.entries[0].entryId, 'original'), 3);
  // idempotent: again and again, no second merge, no second marking, no duplicate record
  const marksBefore = reader.marks; const readsBefore = reader.reads.length;
  for (let i = 0; i < 2; i++) { await exams.markAll(U, examId); await waitReport(examId); }
  const e2 = await exams.load(U, examId); assert.equal(e2.submissions.length, 1); assert.equal(e2.merges.length, 1); assert.equal(Object.keys(e2.results).length, 1); assert.equal(reader.marks, marksBefore, 'nothing was marked twice'); assert.equal(reader.reads.length, readsBefore, 'nothing was read twice');
  assert.equal((await records.student(U, REG)).entries.length, 1);
});

test('without proof, pages are NOT merged: separate students, and the report says what to check', { timeout: 180_000 }, async () => {
  reader.reads = []; reader.marks = 0; reader.printedFor = () => null; reader.qLines = (k: number) => [`${k}) answer ${k}`];
  const examId = await upload('no proof', [REG, null, null]); await exams.markAll(U, examId); const rep = await waitReport(examId);
  assert.equal(rep.merged.length, 0); assert.equal(rep.stages.received, 3, 'three students, nothing merged behind the lecturer\'s back'); assert.equal(rep.students.length, 3);
  const types = rep.exceptions.map((x: any) => x.type); assert.ok(types.includes('possible_continuation')); assert.equal(types.filter((t: string) => t === 'unidentified').length, 2);
  const sug = rep.exceptions.find((x: any) => x.type === 'possible_continuation'); assert.equal(sug.candidateId, REG); assert.equal(sug.members.length, 2);
});

test('an exam with no confirmed scheme asks for it instead of guessing, and an archived exam is refused', async () => {
  const bare = await exams.createExam(U, { title: 'no scheme' }); const r = await exams.markAll(U, bare.id); assert.equal(r.started, false); assert.equal(r.reason, 'no_scheme'); assert.ok(r.report.exceptions.some((x: any) => x.type === 'no_scheme'));
  const ex = await upload('arch', [REG]); await exams.archiveExam(U, ex); await assert.rejects(exams.markAll(U, ex), (x: any) => x.code === 'ARCHIVED'); await assert.rejects(exams.markAll('someone-else', ex), (x: any) => x.status === 404);
});

const firstPageLines = (header: string[]) => (k: number) => (k === 1 ? [...header, '1) answer one'] : k === 2 ? ['2) answer two', '3) answer three'] : ['4) answer four']);
const resetReader = () => { reader.reads = []; reader.marks = 0; reader.failAt = null; reader.printedFor = () => null; reader.aiGroups = () => []; };

test('the AI recognises the continuation pages; the merge happens only because the question numbers also run on in the writing', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]); let prompt = '';
  reader.aiGroups = (labels, p) => { prompt = p; return [{ scripts: [labels.find((l) => l === REG)!, ...labels.filter((l) => l !== REG)], confidence: 0.93, evidence: 'the same paper: answers continue from question 1 to 2, 3 and 4 with no name on the later pages' }]; };
  const examId = await upload('ai group', [REG, null, null]); await exams.markAll(U, examId); const rep = await waitReport(examId);
  assert.match(prompt, /SCRIPT 2200000001 \(has its own identity\)/); assert.match(prompt, /no name or number found on it/); assert.ok(!/Test Student/.test(prompt), 'the student name is not sent to the AI');
  assert.equal(rep.merged.length, 1); assert.match(rep.merged[0].reason, /AI confidence 93%/); assert.match(rep.merged[0].reason, /checked: question numbers run on/);
  assert.equal(rep.stages.received, 1); assert.equal(rep.students.length, 1); assert.equal(rep.students[0].candidateId, REG); assert.equal(rep.students[0].total, 8); assert.equal(rep.exceptions.filter((x: any) => x.type === 'possible_continuation').length, 0);
});

test('a confident AI is not enough: a gap in the question numbers, low confidence, or two identities keep the scripts apart', { timeout: 180_000 }, async () => {
  // gap: the second script starts at question 4 while the first ends at question 1
  resetReader(); reader.qLines = (k: number) => (k === 1 ? ['1) answer one'] : k === 2 ? ['4) answer four'] : ['5) answer five']);
  reader.aiGroups = (labels) => [{ scripts: [REG, ...labels.filter((l) => l !== REG)], confidence: 0.97, evidence: 'looks like the same paper' }];
  let examId = await upload('gap', [REG, null, null]); await exams.markAll(U, examId); let rep = await waitReport(examId);
  assert.equal(rep.merged.length, 0); assert.equal(rep.stages.received, 3); const g = rep.exceptions.find((x: any) => x.type === 'possible_continuation'); assert.ok(g, 'reported for the lecturer'); assert.match(g.detail, /not confirmed/); assert.match(g.detail, /does not follow question 1/);
  // low confidence
  resetReader(); reader.qLines = firstPageLines([]); reader.aiGroups = (labels) => [{ scripts: [REG, ...labels.filter((l) => l !== REG)], confidence: 0.6, evidence: 'maybe' }];
  examId = await upload('low', [REG, null, null]); await exams.markAll(U, examId); rep = await waitReport(examId); assert.equal(rep.merged.length, 0); assert.equal(rep.stages.received, 3); assert.match(rep.exceptions.find((x: any) => x.type === 'possible_continuation').detail, /60%/);
  // two scripts that each carry their own identity are never one student, whatever the AI says
  resetReader(); reader.qLines = firstPageLines([]); reader.aiGroups = (labels) => [{ scripts: labels.slice(0, 2), confidence: 0.99, evidence: 'same paper' }];
  examId = await upload('two ids', [REG, '2200000002', null]); await exams.markAll(U, examId); rep = await waitReport(examId); assert.equal(rep.merged.length, 0); assert.ok(rep.stages.received >= 3);
});

test('the test name on the paper is read and used: an untitled exam is named, a title the lecturer set is never overwritten, a paper from another course is flagged', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines(['Course: ECO2131 Mathematics for Economists', 'Test 1: Mid-Semester']);
  const bare = await exams.createExam(U, {}); assert.equal(bare.title, 'Examination'); await exams.setSchemeJson(U, bare.id, SCHEME as any, { confirm: true });
  await exams.addSubmissions(U, bare.id, [{ name: 'a.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'a.jpg', candidateId: REG }]); await exams.markAll(U, bare.id); await waitReport(bare.id);
  const e = await exams.load(U, bare.id); assert.equal(e.course, 'ECO2131'); assert.match(e.title, /ECO2131 Mathematics for Economists|Mid-Semester/i); assert.equal(e.submissions[0].testName.course, 'ECO2131');
  // the lecturer's own title and course stay, and a paper that names a different course is reported
  const own = await exams.createExam(U, { title: 'MTH1010 Calculus Test', course: 'MTH1010' }); await exams.setSchemeJson(U, own.id, SCHEME as any, { confirm: true });
  await exams.addSubmissions(U, own.id, [{ name: 'b.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'b.jpg', candidateId: REG }]); await exams.markAll(U, own.id); const rep = await waitReport(own.id); const e2 = await exams.load(U, own.id);
  assert.equal(e2.title, 'MTH1010 Calculus Test'); assert.equal(e2.course, 'MTH1010'); const d = rep.exceptions.find((x: any) => x.type === 'different_test'); assert.ok(d, JSON.stringify(rep.exceptions)); assert.match(d.detail, /says ECO2131.*MTH1010/);
});

// ── quality score, student report, correction memory ─────────────────────────────────────────────────────────────────────────────────────────────
import { qualityOf } from '../server/services/exams/quality.js';
import { buildStudentReport } from '../server/services/exams/studentReport.js';
import { correctionLines } from '../server/services/exams/corrections.js';
import { PDFParse } from 'pdf-parse';
const pdfText = async (b: Buffer) => { const p = new PDFParse({ data: new Uint8Array(b) }); try { return (await p.getText()).text; } finally { await p.destroy().catch(() => undefined); } };
const qr = (n: string, max: number, awarded: number, extra: any = {}) => ({ questionId: `Q${n}`, number: n, maxMarks: max, override: null, confirmed: null, mappedElementIds: ['e1'], mappingFlags: [], history: [], ai: { awardedMarks: awarded, criterionResults: [{ criterionId: `Q${n}-A`, awardedMarks: awarded, maxMarks: max, reason: 'As the scheme says' }], feedback: 'Clear working and a correct answer.', lostMarks: awarded < max ? 'The final step was missing.' : '', answerFound: true, evidenceElementIds: ['e1'], evidenceQuotes: [], reviewFlags: [], confidence: { level: 'high', score: 0.9, basis: [] }, model: 'm', at: 'x', runId: 'r', schemeVersion: 1, ...(extra.ai ?? {}) }, ...extra.q });
const schemeOf = (n: number) => ({ title: 'T', totalMarks: n * 2, allowHalfMarks: false, questions: Array.from({ length: n }, (_, i) => ({ id: `Q${i + 1}`, number: String(i + 1), text: `Differentiate f(x) = x^${i + 2} and explain the rule used.`, maxMarks: 2, criteria: [{ id: `Q${i + 1}-A`, description: 'Correct derivative', marks: 2, kind: 'answer' }] })) }) as any;
const pageOf = (n: number, extra: any = {}) => ({ submissionId: 's', n, fp: String(n), ink: 0.1, blank: false, read: true, elements: 20, unclear: 0, warnings: [], ...extra });

test('quality score: six separate measures with reasons; never described as proof', () => {
  const sub = { pages: 2, fromChat: false } as any; const good = { candidateId: 'R', questions: [qr('1', 2, 2), qr('2', 2, 2)] } as any;
  const a = qualityOf({ sub, result: good, scheme: schemeOf(2), ledger: [pageOf(1), pageOf(2)] as any, markedPaper: true });
  assert.equal(a.measures.length, 6); assert.deepEqual(a.measures.map((m) => m.key), ['recognition', 'marking', 'scheme', 'annotation', 'feedback', 'presentation']); assert.equal(a.overall, 'good'); assert.match(a.note, /do not prove the marks are correct/);
  const bad = { candidateId: 'R', questions: [qr('1', 2, 2, { ai: { confidence: { level: 'low', score: 0.3, basis: [] }, reviewFlags: [{ code: 'uncertain_reading', severity: 'high', detail: 'x' }], feedback: '' }, q: { mappedElementIds: [] } }), { ...qr('2', 2, 0), ai: null }] } as any;
  const b = qualityOf({ sub, result: bad, scheme: schemeOf(2), ledger: [pageOf(1, { unclear: 8 }), pageOf(2, { read: false, warnings: ['blurred'] })] as any, markedPaper: false }); const by = Object.fromEntries(b.measures.map((m) => [m.key, m]));
  assert.ok(['check', 'review'].includes(b.overall)); assert.ok(by.recognition.score < 70 && by.recognition.reasons.length >= 2); assert.ok(by.marking.score < 60); assert.ok(by.scheme.reasons.some((r: string) => /Question 2 has no mark/.test(r))); assert.ok(by.annotation.reasons.some((r: string) => /summary page/.test(r)));
  assert.ok(by.feedback.reasons.length >= 1); assert.ok(by.presentation.reasons.some((r: string) => /not been drawn/.test(r))); assert.equal(by.presentation.score, 40);
  const over = qualityOf({ sub, result: { candidateId: 'R', questions: [qr('1', 2, 5), qr('2', 2, 2)] } as any, scheme: schemeOf(2), ledger: [pageOf(1), pageOf(2)] as any, markedPaper: true }); assert.ok(over.measures.find((m) => m.key === 'scheme')!.reasons.some((r: string) => /outside 0 to 2|above/.test(r)));
  const chat = qualityOf({ sub: { pages: 0, fromChat: true } as any, result: good, scheme: schemeOf(2), ledger: [], markedPaper: true }); assert.ok(chat.measures[0].reasons[0].includes('chat'));
});

test('student marking report: a real PDF with the marks, where they were won and lost, the feedback and what to revise; status is honest', async () => {
  const result = { candidateId: REG, questions: [qr('1', 2, 2), qr('2', 2, 1), { ...qr('3', 2, 0), override: { marks: 1, reason: 'Accepted the alternative method', by: 'u', at: 'x', rubricConflict: null } }] } as any;
  const summary = { total: 4, maxTotal: 6, percent: 66.7, passed: true } as any; const base = { examTitle: 'ECO2131 Test 1', course: 'ECO2131', candidateId: REG, candidateName: 'Test Student', idLabel: 'Registration number', generatedAt: '2027-01-01T10:00:00Z', result, scheme: schemeOf(3), summary, grade: 'B', passPercent: 50 };
  const pdf = await buildStudentReport({ ...base, status: 'proposal' }); const doc = await PDFDocument.load(pdf); assert.ok(doc.getPageCount() >= 1); const t = await pdfText(pdf);
  for (const want of ['Marking report', 'ECO2131 Test 1', REG, 'Test Student', '4 / 6', 'Grade B', 'AI-proposed marks: not yet confirmed', 'Question 1', 'Question 2', 'Question 3', 'Where marks were earned', 'Where marks were lost', 'The final step was missing', 'Examiner feedback', 'Clear working and a correct answer', 'To improve', 'Revise: Correct derivative', 'Changed by the lecturer', 'Full marks.', 'Differentiate f(x)']) assert.ok(t.includes(want), `the report says "${want}"`);
  assert.ok((await pdfText(await buildStudentReport({ ...base, status: 'released' }))).includes('Final result: released by the lecturer'));
  assert.ok((await pdfText(await buildStudentReport({ ...base, status: 'approved' }))).includes('Confirmed by the lecturer; not yet released'));
  // nothing is invented: a lost mark with no recorded reason says so
  const bare = { ...result, questions: [{ ...qr('1', 2, 1, { ai: { lostMarks: '', criterionResults: [], feedback: '' } }) }] } as any; assert.ok((await pdfText(await buildStudentReport({ ...base, result: bare, scheme: schemeOf(1), summary: { ...summary, total: 1, maxTotal: 2 }, status: 'proposal' }))).includes('No reason was recorded'));
  // long reports flow onto more pages, and unusual characters do not break it
  const many = { candidateId: REG, questions: Array.from({ length: 14 }, (_, i) => qr(String(i + 1), 2, 1, { ai: { feedback: `Feedback with accents \u00e9\u00e8 and symbols \u2264 \u03b1 for question ${i + 1}. `.repeat(3) } })) } as any;
  const long = await PDFDocument.load(await buildStudentReport({ ...base, result: many, scheme: schemeOf(14), summary: { ...summary, total: 14, maxTotal: 28 }, status: 'proposal' })); assert.ok(long.getPageCount() >= 3, `${long.getPageCount()} pages`);
});

test('every student gets a marking report beside the marked paper, saved in the record; the quality score is on the progress data', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]); reader.printedFor = (k: number) => `${k} / 3`;
  const examId = await upload('report', [REG, null, null]); await exams.markAll(U, examId); await waitReport(examId);
  await exams.requestExport(U, examId); const end = Date.now() + 90000; let art: any; while (Date.now() < end) { art = (await examStore.get(examId, U)).artifacts.find((a: any) => a.status === 'ready'); if (art?.candidateReports && Object.keys(art.candidateReports).length) break; await new Promise((x) => setTimeout(x, 400)); }
  assert.ok(art?.candidateReports && Object.keys(art.candidateReports).length === 1, JSON.stringify(art?.problems)); const sid = Object.keys(art.candidateReports)[0]; const rep = (await fileStore.read(art.candidateReports[sid], U)).data; const text = await pdfText(rep);
  assert.ok(text.includes(REG) && text.includes('8 / 8') && text.includes('AI-proposed marks: not yet confirmed')); assert.ok(art.candidatePdfs[sid], 'and the marked paper is there too');
  await records.syncExam(U, examId); const r = await records.student(U, REG); assert.equal(r.entries[0].hasReport, true); assert.equal(r.entries[0].hasMarked, true); assert.equal(r.entries[0].hasOriginal, true, 'original, marked paper and report are all in the record');
  const file = await records.paper(U, REG, r.entries[0].entryId, 'report'); assert.equal(file.mime, 'application/pdf'); assert.match(file.filename, /report/); assert.ok((await pdfText(file.data)).includes('Marking report'));
  // unchanged marks reuse the same report; a change builds a new one
  const before = art.candidateReports[sid]; await exams.requestExport(U, examId); assert.equal((await examStore.get(examId, U)).artifacts.find((a: any) => a.status === 'ready').candidateReports[sid], before, 'nothing changed, nothing rebuilt');
  const p = await exams.processing(U, examId); const q = p.scripts[0].quality; assert.ok(q && q.measures.length === 6); assert.equal(q.measures.find((m: any) => m.key === 'presentation').score, 100, 'the marked paper exists'); assert.ok(['good', 'check', 'review'].includes(q.overall));
  const wf = await exams.workflowReport(U, examId); assert.ok(wf.students[0].quality && typeof wf.students[0].quality.lowest === 'number');
});

test('correction memory: the lecturer\u2019s changes guide later marking of the same course, without any student data, and can be switched off and deleted', { timeout: 180_000 }, async () => {
  const mkExam = async (title: string, course: string) => { const e = await exams.createExam(U, { title, course }); await exams.setSchemeJson(U, e.id, SCHEME as any, { confirm: true }); return e.id as string; };
  const lines = correctionLines([{ id: 'a', ownerId: U, createdAt: '2027-01-02', updatedAt: '', expiresAt: '', examId: 'x', course: 'ECO2131', question: '2', questionText: 'Find the derivative', maxMarks: 4, before: 2, after: 3, reason: 'accepted the chain-rule route' }, { id: 'b', ownerId: U, createdAt: '2027-01-01', updatedAt: '', expiresAt: '', examId: 'x', course: 'ECO2131', question: '2', questionText: 'Find the derivative', maxMarks: 4, before: 1, after: 3, reason: 'older, same direction' }, { id: 'c', ownerId: U, createdAt: '2027-01-03', updatedAt: '', expiresAt: '', examId: 'z', course: 'MTH1010', question: '1', questionText: 'other course', maxMarks: 2, before: 0, after: 2, reason: 'x' }] as any, { id: 'new', course: 'ECO2131', title: 'ECO2131 Test 2' });
  assert.equal(lines.length, 1, 'one line per question and direction; other courses never appear'); assert.match(lines[0], /an earlier exam of this course/); assert.match(lines[0], /the AI gave 2, the lecturer decided 3, because: accepted the chain-rule route/);
  // capture: changing a mark in one exam is remembered
  resetReader(); reader.qLines = firstPageLines([]); reader.printedFor = () => null;
  const first = await mkExam('ECO2131 Test 1', 'ECO2131'); await exams.addSubmissions(U, first, [{ name: 'a.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'a.jpg', candidateId: REG, candidateName: 'Test Student' }]); await exams.markAll(U, first); await waitReport(first);
  const none = await exams.correctionMemory(U); const o = await exams.overrideMark(U, first, { submission: REG, question: '1' }, { marks: 1, reason: 'Only full method earns the second mark' }); assert.equal(o.before, 2); assert.equal((await exams.correctionMemory(U)).remembered, none.remembered + 1);
  await exams.overrideMark(U, first, { submission: REG, question: '2' }, { marks: 2, reason: 'no change in the mark' }); assert.equal((await exams.correctionMemory(U)).remembered, none.remembered + 1, 'an unchanged mark is not a correction');
  // use: a later exam of the same course is marked with the lesson in the prompt, and the prompt holds no student data
  reader.prompts = []; const second = await mkExam('ECO2131 Test 2', 'ECO2131'); await exams.addSubmissions(U, second, [{ name: 'b.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'b.jpg', candidateId: '2200000077', candidateName: 'Someone Else' }]); await exams.markAll(U, second); await waitReport(second);
  const prompt = reader.prompts.join('\n'); assert.match(prompt, /THIS LECTURER'S EARLIER DECISIONS/); assert.match(prompt, /the AI gave 2, the lecturer decided 1, because: Only full method earns the second mark/); assert.ok(!prompt.includes(REG) || !/decided 1[^\n]*2200000001/.test(prompt)); assert.ok(!/Test Student/.test(prompt.split("EARLIER DECISIONS")[1] ?? ''), 'no student names in the lesson');
  // a different course does not get it
  reader.prompts = []; const other = await mkExam('MTH1010 Calculus', 'MTH1010'); await exams.addSubmissions(U, other, [{ name: 'c.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'c.jpg', candidateId: '2200000088' }]); await exams.markAll(U, other); await waitReport(other); assert.ok(!reader.prompts.join('\n').includes("EARLIER DECISIONS"), 'another course learns nothing from it');
  // off per exam, and delete all
  const off = await mkExam('ECO2131 Test 3', 'ECO2131'); await exams.setPreferences(U, off, { learn: false }); await exams.addSubmissions(U, off, [{ name: 'd.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'd.jpg', candidateId: '2200000099' }]); await exams.markAll(U, off); await waitReport(off);
  const before = (await exams.correctionMemory(U)).remembered; await exams.overrideMark(U, off, { submission: '2200000099', question: '1' }, { marks: 0, reason: 'learning is off for this exam' }); assert.equal((await exams.correctionMemory(U)).remembered, before, 'nothing is remembered when it is off');
  const del = await exams.forgetCorrections(U); assert.ok(del.deleted >= 1); assert.equal((await exams.correctionMemory(U)).remembered, 0); assert.equal((await exams.correctionMemory('someone-else')).remembered, 0);
});

import { secondOpinionCandidates, INDEPENDENT_VERIFIER_INSTRUCTION, verificationSettings } from '../server/services/exams/marking.js';

test('independent verification: the second marker solves first and finds the first wrong step; thorough widens the net; standard stays light', () => {
  assert.match(INDEPENDENT_VERIFIER_INSTRUCTION, /INDEPENDENT VERIFIER/); assert.match(INDEPENDENT_VERIFIER_INSTRUCTION, /BEFORE reading how the student answered, work out the correct answer/); assert.match(INDEPENDENT_VERIFIER_INSTRUCTION, /FIRST step that goes wrong/); assert.match(INDEPENDENT_VERIFIER_INSTRUCTION, /charged once/);
  assert.ok(!/SECOND, independent examiner/.test(INDEPENDENT_VERIFIER_INSTRUCTION), 'not the first marker\u2019s instruction repeated');
  const qs = Array.from({ length: 6 }, (_, i) => ({ id: `Q${i + 1}`, number: String(i + 1), maxMarks: 2 })) as any; const marks = Object.fromEntries(qs.map((q: any) => [q.id, { awardedMarks: 1, answerFound: true, reviewFlags: [], confidence: { level: 'medium', score: 0.8, basis: [] } }])) as any;
  assert.equal(secondOpinionCandidates(qs, marks).length, 0, 'standard: a fairly confident mark is not re-marked'); assert.equal(secondOpinionCandidates(qs, marks, verificationSettings('thorough')).length, 6, 'thorough: every question below 92% confidence is verified');
  assert.equal(secondOpinionCandidates(qs, { ...marks, Q1: { ...marks.Q1, confidence: { level: 'low', score: 0.3, basis: [] } } }).length, 1, 'standard: the unsure one is verified'); assert.deepEqual(verificationSettings('standard'), {});
  const unreadable = { ...marks, Q1: { ...marks.Q1, confidence: { level: 'low', score: 0.2, basis: [] }, reviewFlags: [{ code: 'unreadable_handwriting', severity: 'high', detail: 'x' }] } } as any; assert.ok(!secondOpinionCandidates(qs, unreadable, verificationSettings('thorough')).some((q: any) => q.id === 'Q1'), 'unreadable writing goes to the lecturer, not to a second guess');
});

test('a thorough exam is verified by the independent marker; a standard exam is not, and nothing else changes', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]);
  const mk = async (title: string, verification?: 'standard' | 'thorough') => { const e = await exams.createExam(U, { title }); await exams.setSchemeJson(U, e.id, SCHEME as any, { confirm: true }); if (verification) await exams.setPreferences(U, e.id, { verification }); await exams.addSubmissions(U, e.id, [{ name: 'a.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'a.jpg', candidateId: REG }]); return e.id as string; };
  reader.prompts = []; const std = await mk('standard exam'); await exams.markAll(U, std); await waitReport(std); assert.ok(!reader.prompts.join('\n').includes('INDEPENDENT VERIFIER'), 'no second pass when the marker is confident');
  reader.prompts = []; const thorough = await mk('thorough exam', 'thorough'); await exams.markAll(U, thorough); const rep = await waitReport(thorough);
  assert.ok(reader.prompts.join('\n').includes('INDEPENDENT VERIFIER'), 'the independent verifier was used'); const e = await exams.load(U, thorough); const q = (Object.values(e.results)[0] as any).questions; assert.ok(q.some((x: any) => x.ai.secondOpinion), 'the second marking is recorded beside the first'); assert.ok(q.every((x: any) => !x.ai.secondOpinion || x.ai.secondOpinion.agreed), 'the stand-in agrees, so nothing is flagged'); assert.equal(rep.students[0].total, 8);
  assert.equal((await exams.setPreferences(U, thorough, { verification: 'standard' })).verification, 'standard');
});

test('lecturer agreement: how many of the decided marks were kept and how many changed, and only what was decided', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]);
  const e = await exams.createExam(U, { title: 'agreement' }); await exams.setSchemeJson(U, e.id, SCHEME as any, { confirm: true }); await exams.addSubmissions(U, e.id, [{ name: 'a.jpg', buffer: await jpg(1), mime: 'image/jpeg' }], [{ fileName: 'a.jpg', candidateId: REG }]); await exams.markAll(U, e.id); let rep = await waitReport(e.id);
  assert.equal(rep.agreement, null, 'nothing decided yet, nothing claimed');
  await exams.overrideMark(U, e.id, { submission: REG, question: '1' }, { marks: 1, reason: 'missing unit' }); await exams.confirmResults(U, e.id, { submission: REG, question: '2' }); await exams.confirmResults(U, e.id, { submission: REG, question: '3' });
  rep = await exams.workflowReport(U, e.id); assert.deepEqual({ d: rep.agreement.decided, k: rep.agreement.kept, c: rep.agreement.changed, p: rep.agreement.keptPercent, m: rep.agreement.meanChange }, { d: 3, k: 2, c: 1, p: 67, m: 1 }); assert.match(rep.agreement.note, /not proof/);
});
