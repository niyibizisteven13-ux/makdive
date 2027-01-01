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
const exams = createExamService({ fileStore, queue, store: examStore, documents, agent: () => ({ ...target, supportsVision: true }), visionAvailable: () => true, candidateConcurrency: 1, retryDelayMs: 10, forbiddenStrings: [root] });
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
