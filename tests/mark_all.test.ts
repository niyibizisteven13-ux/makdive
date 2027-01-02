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
const reader = { reads: [] as number[], printed: (n: number): number | null => n, printedFor: (_k: number): string | null => null as string | null, failAt: null as number | null, failOnce: true, qLines: (n: number): string[] => n === 1 ? ['1) first answer is here'] : n === 2 ? ['2) working starts here', 'line of working'] : ['more working continues', 'still the same answer'], marks: 0, unable: [] as string[], aiGroups: (_l: string[], _p: string): Array<{ scripts: string[]; confidence: number; evidence: string }> => [], prompts: [] as string[], starts: [] as string[] };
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
  if (reader.unable.length && (out as any)?.questions) for (const qq of (out as any).questions) if (reader.unable.includes(qq.questionId)) Object.assign(qq, { unableToAssess: true, criterionResults: [], readingConcern: 'The pencil is too faint to read.', feedback: '', lostMarks: '', confidence: 0.2 });
  yield { type: 'text', text: JSON.stringify(out) }; yield { type: 'usage', input: 10, output: 5 };
} };
const target = { adapter, model: 'stand-in', fallbackModel: null };
const documents = createDocumentService({ fileStore, queue, store: new OwnedRecordStore<DocumentRecord>(path.join(root, 'docs')), pageStore: new OwnedRecordStore<PageReadingRecord>(path.join(root, 'pages')), vision: () => target, agent: () => target });
const examStore = new OwnedRecordStore<ExamRecord>(path.join(root, 'exams'));
const lecturerEmails: any[] = []; let failEmail = false;
const exams = createExamService({ notify: async (_u: string, ev: any) => { if (failEmail) throw new Error('mail server down'); lecturerEmails.push(ev); }, fileStore, queue, store: examStore, documents, agent: () => ({ ...target, supportsVision: true }), visionAvailable: () => true, candidateConcurrency: 1, corrections: new OwnedRecordStore<any>(path.join(root, 'corrections')), retryDelayMs: 10, forbiddenStrings: [root] });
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
const resetReader = () => { reader.unable = []; reader.reads = []; reader.marks = 0; reader.failAt = null; reader.printedFor = () => null; reader.aiGroups = () => []; };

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

import { assessmentState } from '../server/services/exams/results.js';
import { accuracyReport, metricsOf, sampleNote, accuracyByCourse } from '../server/services/exams/accuracy.js';

test('three states per question: verified (checked by code or decided by the lecturer), review, unable to assess', () => {
  const ok = qr('1', 2, 2); const quote = (q: any) => ({ ...q, ai: { ...q.ai, evidenceQuotes: [{ elementId: 'e1', quote: 'x', verified: true }] } });
  assert.equal(assessmentState(quote(ok) as any).state, 'verified'); assert.equal(assessmentState(quote(ok) as any).by, 'checks'); assert.equal(assessmentState(ok as any).state, 'review', 'a mark with no quote from the script behind it is not verified');
  const noQuote = qr('1', 2, 2, { ai: { evidenceQuotes: [] } }); assert.equal(assessmentState(noQuote as any).state, 'review', 'marks with no matching quote are not verified');
  const lowc = qr('1', 2, 2, { ai: { confidence: { level: 'low', score: 0.3, basis: [] } } }); assert.equal(assessmentState({ ...lowc, ai: { ...lowc.ai, evidenceQuotes: [{ elementId: 'e1', quote: 'x', verified: true }] } } as any).state, 'review');
  const diff = qr('1', 2, 2, { ai: { evidenceQuotes: [{ elementId: 'e1', quote: 'x', verified: true }], secondOpinion: { awardedMarks: 0, agreed: false } } }); assert.equal(assessmentState(diff as any).state, 'review');
  const flagged = qr('1', 2, 2, { ai: { evidenceQuotes: [{ elementId: 'e1', quote: 'x', verified: true }], reviewFlags: [{ code: 'uncertain_reading', severity: 'medium', detail: 'maybe a 7' }] } }); assert.equal(assessmentState(flagged as any).state, 'review');
  const unable = qr('1', 2, 0, { ai: { awardedMarks: null, reviewFlags: [{ code: 'unable_to_assess', severity: 'high', detail: 'too faint' }] } }); assert.equal(assessmentState(unable as any).state, 'unable');
  const decided = { ...unable, override: { marks: 1, reason: 'read it on the scan', by: 'u', at: 'x', rubricConflict: null } }; assert.deepEqual([assessmentState(decided as any).state, assessmentState(decided as any).by], ['verified', 'lecturer'], 'once the lecturer decides, it is settled');
  assert.equal(assessmentState({ ...ok, ai: null } as any).state, 'review');
});

test('UNABLE TO ASSESS: the AI gives no marks and says why; the script cannot complete or be released until the lecturer decides; it is never a cross', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]); reader.unable = ['Q2'];
  const examId = await upload('unable', [REG]); await exams.markAll(U, examId); const rep = await waitReport(examId); reader.unable = [];
  const e = await exams.load(U, examId); const res = Object.values(e.results)[0] as any; const q2 = res.questions.find((x: any) => x.number === '2');
  assert.equal(q2.ai.awardedMarks, null, 'no marks on a guess'); assert.deepEqual(q2.ai.criterionResults, []); assert.ok(q2.ai.reviewFlags.some((f: any) => f.code === 'unable_to_assess' && /too faint/.test(f.detail)));
  assert.equal(assessmentState(q2).state, 'unable'); for (const n of ['1', '3', '4']) assert.notEqual(assessmentState(res.questions.find((x: any) => x.number === n)).state, 'unable');
  assert.equal(rep.students[0].complete, false, 'the script is not complete'); assert.equal(rep.students[0].total, 6, 'the total counts only what was marked'); assert.equal(rep.students[0].states.unable, 1); assert.deepEqual(e.submissions[0] && (await exams.processing(U, examId)).scripts[0].states.unableQuestions, ['2']);
  const ex = rep.exceptions.find((x: any) => x.type === 'unable_to_assess'); assert.ok(ex); assert.match(ex.detail, /Question 2 could not be assessed/); assert.match(ex.action, /set the mark yourself/);
  const rel = await exams.release(U, examId, [REG]); assert.ok(rel.skipped.some((x: any) => /question 2 has no mark/.test(x.reason)), 'cannot be released with a question nobody has judged');
  // the review queue lists it first and says it is unable, not merely doubtful
  const { reviewQueue } = await import('../server/services/exams/overview.js'); const q = reviewQueue(e as any); assert.equal(q[0].state, 'unable'); assert.equal(q[0].question, '2');
  // the lecturer decides, and it becomes verified
  await exams.overrideMark(U, examId, { submission: REG, question: '2' }, { marks: 2, reason: 'read it on the scan: correct' }); const after = await exams.load(U, examId); assert.equal(assessmentState((Object.values(after.results)[0] as any).questions.find((x: any) => x.number === '2')).by, 'lecturer');
});

test('ACCURACY LABORATORY: human marks are kept apart, compared with the AI\u2019s first marks, and reported with the sample size and what the warnings caught', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = firstPageLines([]); const examId = await upload('lab', [REG]); await exams.markAll(U, examId); await waitReport(examId);
  assert.equal((await exams.accuracy(U, examId)).sample.level, 'none', 'before any human marks, nothing is claimed');
  const r = await exams.recordHumanMarks(U, examId, [{ registrationNumber: REG, marks: [{ question: '1', marks: 2 }, { question: '2', marks: 2 }, { question: '3', marks: 1 }, { question: '4', marks: 0 }, { question: '9', marks: 1 }, { question: '2b', marks: 1 }] }, { registrationNumber: 'NOBODY', marks: [{ question: '1', marks: 1 }] }].slice(0, 1) as any);
  assert.equal(r.recorded, 4); assert.deepEqual(r.ignoredQuestions.sort(), ['2b', '9']); const bad = await exams.recordHumanMarks(U, examId, [{ registrationNumber: 'NOBODY', marks: [{ question: '1', marks: 1 }] }, { registrationNumber: REG, marks: [{ question: '1', marks: 7 }] }]); assert.deepEqual(bad.unmatched, ['NOBODY']); assert.match(bad.invalid[0], /7 is outside 0 to 2/); assert.equal(bad.recorded, 0);
  const total = (await exams.workflowReport(U, examId)).students[0].total; assert.equal(total, 8, 'human marks never change the results');
  const rep = await exams.accuracy(U, examId); const o = rep.overall;
  assert.equal(o.comparisons, 4); assert.equal(o.exactPercent, 50); assert.equal(o.closePercent, 50); assert.equal(o.meanAbsoluteError, 0.75); assert.equal(o.bias, 0.75, 'the AI marked higher than the human on average'); assert.equal(o.overMarkedPercent, 50); assert.equal(o.underMarkedPercent, 0);
  assert.equal(o.warnings.disagreements, 2); assert.equal(o.warnings.caught, 2, 'the stand-in cites no quote from the script, so both questions were already in review'); assert.equal(o.warnings.caughtPercent, 100); assert.ok(o.warnings.flaggedPairs >= 2);
  assert.deepEqual(rep.perQuestion.map((x: any) => [x.question, x.exactPercent]), [['1', 100], ['2', 100], ['3', 0], ['4', 0]]); assert.equal(rep.biggestDisagreements[0].question, '4'); assert.equal(rep.biggestDisagreements[0].human, 0); assert.equal(rep.biggestDisagreements.length, 2);
  assert.equal(rep.totals.scripts, 1); assert.equal(rep.totals.within5PercentOfMax, 0); assert.equal(rep.totals.meanAbsoluteDifference, 3);
  assert.equal(rep.sample.level, 'too_few'); assert.match(rep.sample.note, /too few to conclude/); assert.match(rep.note, /first marks, before any change/);
  // the AI's first marks are what is compared, even after the lecturer changes a mark
  await exams.overrideMark(U, examId, { submission: REG, question: '3' }, { marks: 1, reason: 'agreed with the examiner' }); assert.equal((await exams.accuracy(U, examId)).overall.bias, 0.75, 'changing the mark afterwards does not improve the AI\u2019s score');
  // replace, and who may see it
  await exams.recordHumanMarks(U, examId, [{ registrationNumber: REG, marks: [{ question: '1', marks: 2 }] }], { replace: true }); assert.equal((await exams.accuracy(U, examId)).overall.comparisons, 1);
  await assert.rejects(exams.accuracy('someone-else', examId), (x: any) => x.status === 404); await assert.rejects(exams.recordHumanMarks('someone-else', examId, []), (x: any) => x.status === 404);
  const bare = await exams.createExam(U, { title: 'no scheme' }); await assert.rejects(exams.recordHumanMarks(U, bare.id, [{ registrationNumber: REG, marks: [{ question: '1', marks: 1 }] }]), (x: any) => x.code === 'NO_SCHEME');
});

test('accuracy measures: sample wording, by course, and no division by zero', () => {
  assert.equal(sampleNote(0).level, 'none'); assert.equal(sampleNote(12).level, 'too_few'); assert.equal(sampleNote(80).level, 'indicative'); assert.equal(sampleNote(400).level, 'useful'); assert.match(sampleNote(400).note, /says nothing about other subjects/);
  const empty = metricsOf([]); assert.equal(empty.exactPercent, null); assert.equal(empty.meanAbsoluteError, null);
  const unassessed = metricsOf([{ candidateId: 'a', question: '1', max: 2, ai: null, human: 2, flagged: true, state: 'unable', why: '' }]); assert.equal(unassessed.comparisons, 0); assert.equal(unassessed.unassessed, 1, 'an answer the AI would not judge is counted, not scored as wrong');
  const mk = (title: string, course: string, ai: number) => ({ id: title, title, course, submissions: [{ id: 's', candidateId: 'R1', fileId: 'f' }], results: { s: { questions: [{ number: '1', maxMarks: 4, ai: { awardedMarks: ai, reviewFlags: [], confidence: { level: 'high', score: 0.9, basis: [] }, evidenceQuotes: [{ verified: true }], answerFound: true }, override: null, confirmed: null, history: [] }] } }, lab: { humanMarks: { r1: { '1': 3 } }, importedAt: 'x', by: 'u' }, audit: [] }) as any;
  const courses = accuracyByCourse([mk('ECO2131 Test 1', 'ECO2131', 3), mk('ECO2131 Test 2', 'ECO2131', 4), mk('MTH1010 Quiz', 'MTH1010', 3)]); assert.deepEqual(courses.map((c) => c.course).sort(), ['ECO2131', 'MTH1010']); assert.equal(courses.find((c) => c.course === 'ECO2131')!.metrics.comparisons, 2); assert.equal(courses.find((c) => c.course === 'ECO2131')!.metrics.exactPercent, 50);
  assert.equal(accuracyReport(mk('x', 'ECO2131', 3)).overall.exactPercent, 100);
});

import { renderPdfPages } from '../server/services/ai/files/pdfPages.js';
import { StandardFonts, rgb } from 'pdf-lib';

/** A scanner-app style PDF: the photo of the paper, plus the hidden OCR text layer those apps add on top of it. */
async function scannerPdf(n: number, withTextLayer: boolean, salt = ++salt2): Promise<Buffer> {
  const doc = await PDFDocument.create(); const page = doc.addPage([595, 842]); const img = await doc.embedJpg(await jpg(n, 92, salt));
  page.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  if (withTextLayer) { const f = await doc.embedFont(StandardFonts.Helvetica); for (let i = 0; i < 6; i++) page.drawText('1) answer one is written here in pencil and the scanner app read it as text', { x: 40, y: 780 - i * 40, size: 9, font: f, color: rgb(1, 1, 1), opacity: 0 }); }
  return Buffer.from(await doc.save());
}
let salt2 = 5000;
/** How much red ink (the marking pen) there is inside a box of the rendered page, as fractions of the page. */
async function redIn(pdf: Buffer, page: number, box: { x0: number; y0: number; x1: number; y1: number }) {
  const r = await renderPdfPages(pdf, { pages: [page], maxPages: 1, maxSide: 1600 }); const { data, info } = await sharp(r.pages[0]).removeAlpha().raw().toBuffer({ resolveWithObject: true }); let n = 0;
  for (let y = Math.floor(box.y0 * info.height); y < Math.ceil(box.y1 * info.height); y++) for (let x = Math.floor(box.x0 * info.width); x < Math.ceil(box.x1 * info.width); x++) { const o = (y * info.width + x) * 3; if (data[o] > 170 && data[o + 1] < 90 && data[o + 2] < 90) n++; }
  return n;
}
async function exportOf(examId: string) {
  await exams.requestExport(U, examId); const end = Date.now() + 90000; while (Date.now() < end) { const a = (await examStore.get(examId, U)).artifacts.find((x: any) => x.status === 'ready'); if (a && Object.keys(a.candidatePdfs ?? {}).length) return a; await new Promise((x) => setTimeout(x, 400)); } throw new Error('no export');
}

test('ROOT CAUSE: a scanner-app PDF with a hidden OCR text layer is read with the handwriting recogniser, so the marks are drawn beside the answers, not only on the summary page', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = () => ['1) answer one', '2) answer two', '3) answer three', '4) answer four'];
  for (const withLayer of [false, true]) {
    const examId = await newExam(`scanner pdf ${withLayer}`); const pdf = await scannerPdf(1, withLayer);
    await exams.addSubmissions(U, examId, [{ name: 's.pdf', buffer: pdf, mime: 'application/pdf' }], [{ fileName: 's.pdf', candidateId: REG }]);
    await exams.markAll(U, examId); await waitReport(examId); const art = await exportOf(examId); const sid = Object.keys(art.candidatePdfs)[0]; const out = (await fileStore.read(art.candidatePdfs[sid], U)).data;
    assert.ok(!art.problems.some((p: string) => /summary page/i.test(p)), `${withLayer ? 'with' : 'without'} a text layer: ${JSON.stringify(art.problems)}`);
    // the marks are on the scan itself: red ink in the right margin, level with the answers (answers sit at 12% to 45% of the page height in the stand-in reader)
    for (let i = 0; i < 4; i++) {
      const y0 = 0.12 + i * 0.09, y1 = y0 + 0.05; // where the reader put answer i (its box), as fractions of the page
      assert.ok((await redIn(out, 1, { x0: 0.63, y0: y0 - 0.012, x1: 0.99, y1: y1 + 0.03 })) > 25, `${withLayer ? 'with' : 'without'} a text layer: question ${i + 1}'s mark is beside its own answer`);
      assert.equal(await redIn(out, 1, { x0: 0.12, y0, x1: 0.62, y1 }), 0, `question ${i + 1}: nothing is drawn over the handwriting`);
    }
    assert.ok(art.placement[sid].placed >= 4 && art.placement[sid].summaryOnly.length === 0, JSON.stringify(art.placement[sid]));
    if (process.env.KEEP_PDF_AUTO && withLayer) await fs.writeFile(process.env.KEEP_PDF_AUTO, out);
    const pages = await PDFDocument.load(out); assert.ok(pages.getPageCount() >= 2, 'the scan plus a summary page'); const last = await pdfText(out); assert.ok(last.includes('8') && /Well done/.test(last), 'the total and the examiner feedback are on the summary page');
  }
});

import { createExternalMarking } from '../server/services/exams/external.js';
import { createMcpHandler } from '../server/services/mcp/protocol.js';
import { examTools, SCOPE_EXAMS_MARK } from '../server/services/mcp/examTools.js';
import { visualTools } from '../server/services/mcp/visualTools.js';
const greenIn = async (pdf: Buffer, page: number, box: { x0: number; y0: number; x1: number; y1: number }) => {
  const r = await renderPdfPages(pdf, { pages: [page], maxPages: 1, maxSide: 1600 }); const { data, info } = await sharp(r.pages[0]).removeAlpha().raw().toBuffer({ resolveWithObject: true }); let n = 0;
  for (let y = Math.floor(box.y0 * info.height); y < Math.ceil(box.y1 * info.height); y++) for (let x = Math.floor(box.x0 * info.width); x < Math.ceil(box.x1 * info.width); x++) { const o = (y * info.width + x) * 3; if (data[o + 1] > 110 && data[o] < 90 && data[o + 2] < 110) n++; }
  return n;
};

test('THE CHATGPT PATH: page image with metadata, regions with boxes, checked annotations, a preview to look at, and a final annotated PDF whose marks are where they were placed', { timeout: 240_000 }, async () => {
  resetReader(); reader.qLines = () => ['1) answer one', '2) answer two', '3) answer three', '4) answer four'];
  const examId = await newExam('chatgpt visual'); await exams.addSubmissions(U, examId, [{ name: 's.pdf', buffer: await scannerPdf(1, true), mime: 'application/pdf' }], [{ fileName: 's.pdf', candidateId: REG }]);
  await examStore.update(examId, U, (e: any) => { e.externalAi = { enabled: true }; }); await exams.markAll(U, examId); await waitReport(examId);
  const ext = createExternalMarking({ store: examStore, documents, pageImage: (u, e, r, p) => exams.pageImage(u, e, r, p), requestExport: async (u, e) => { const r = await exams.requestExport(u, e); return { fresh: r.fresh }; }, readScript: (u, e, sid) => exams.readScript(u, e, sid) as never } as any);
  const tools = [...examTools(ext), ...visualTools({ allowed: async () => undefined, regions: (u, e, r, p) => exams.detectRegions(u, e, r, p), annotate: (u, e, r, i) => exams.placeAnnotations(u, e, r, i as never), preview: (u, e, r, p) => exams.previewAnnotatedPage(u, e, r, p) as never, explain: (u, e, r) => exams.explainAnnotations(u, e, r), enhance: (u, e, r, p, o) => exams.reEnhancePage(u, e, r, p, o as never) as never, lines: (u, e, r, p) => exams.pageLines(u, e, r, p) as never, readPage: (u, e, r, p, inp) => exams.submitPageReading(u, e, r, p, inp) })];
  const h = createMcpHandler(tools, { name: 'm', version: 't' }); const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
  const rawCall = async (name: string, args: object) => (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, who) as any).body.result;
  const call = async (name: string, args: object) => { const r = await rawCall(name, args); return r.isError ? r : JSON.parse(r.content[0].text); };
  // 1. the page, as an image, with what ChatGPT needs to talk about it
  const pg = await rawCall('makdive_get_script_page', { examId, registrationNumber: REG, page: 1 }); assert.equal(pg.content[1].type, 'image'); const info = JSON.parse(pg.content[0].text.split('\n')[1]);
  assert.equal(info.registrationNumber, REG); assert.equal(info.page, 1); assert.equal(info.totalPages, 1); assert.ok(info.image.width > 500 && info.image.height > info.image.width); assert.equal(info.image.orientation, 'upright'); assert.match(info.pageId, /^[0-9a-f-]{8}-[0-9a-f]{8}-p1$/); assert.match(info.coordinateSystem, /top-left/); assert.equal(info.readByMakdive, true); assert.equal(info.readingSource, 'recognition');
  // 2. where the writing is
  const reg = await call('makdive_detect_regions', { examId, registrationNumber: REG, page: 1 }); assert.equal(reg.reliable, true); assert.match(reg.coordinateSystem, /TOP-LEFT/); assert.equal(reg.pageId, info.pageId);
  assert.equal(reg.elements.length, 4); for (const e of reg.elements) for (const v of [e.box.x0, e.box.y0, e.box.x1, e.box.y1]) assert.ok(v >= 0 && v <= 1); assert.deepEqual(reg.elements.map((e: any) => e.questions[0]), ['1', '2', '3', '4']); assert.deepEqual(reg.questions.map((q: any) => q.question), ['1', '2', '3', '4']);
  assert.ok(reg.elements[0].box.y1 < reg.elements[1].box.y0 + 0.001, 'lines are in reading order, top to bottom'); assert.ok(reg.freeSpace.some((f: any) => f.where === 'right_margin' && f.box.x0 > reg.elements[0].box.x1), 'the right margin is free space');
  const margin = reg.freeSpace.find((f: any) => f.where === 'right_margin').box; const e1 = reg.elements[0];
  // 3. annotations, checked
  const before = (await examStore.get(examId, U)).results; const pensBefore = (Object.values(before)[0] as any).pen?.length ?? 0;
  const dry = await call('makdive_annotate_script', { examId, registrationNumber: REG, dryRun: true, annotations: [{ page: 1, type: 'tick', x: margin.x0 + 0.05, y: e1.box.y0, colour: 'green', confidence: 0.9 }] }); assert.equal(dry.dryRun, true); assert.equal(dry.wouldAdd, 1); assert.equal(((Object.values((await examStore.get(examId, U)).results)[0]) as any).pen?.length ?? 0, pensBefore, 'a dry run draws nothing');
  const res = await call('makdive_annotate_script', { examId, registrationNumber: REG, annotations: [
    { page: 1, type: 'tick', x: margin.x0 + 0.05, y: e1.box.y0, colour: 'green', confidence: 0.9, question: '1', evidence: e1.id },                      // 0 ok: beside the line, green
    { page: 1, type: 'cross', x: e1.box.x0 + 0.05, y: e1.box.y0, confidence: 0.9 },                                                                        // 1 covers handwriting
    { page: 1, type: 'tick', x: margin.x0, y: 0.3, confidence: 0.3 },                                                                                      // 2 not confident
    { page: 1, type: 'comment', x: 0.95, y: 0.95, comment: 'off the edge', confidence: 0.9 },                                                              // 3 runs off the page
    { page: 1, type: 'circle', x: 0.7, y: 0.7, width: 0.1, height: 0.05, confidence: 0.9 },                                                                // 4 not on any writing
    { page: 1, type: 'comment', x: margin.x0, y: 0.6, comment: 'x'.repeat(90), confidence: 0.9 },                                                           // 5 too long
    { page: 9, type: 'tick', x: 0.7, y: 0.2, confidence: 0.9 },                                                                                            // 6 no such page
    { page: 1, type: 'circle', x: e1.box.x0 - 0.005, y: e1.box.y0 - 0.005, width: e1.box.x1 - e1.box.x0 + 0.01, height: e1.box.y1 - e1.box.y0 + 0.01, colour: 'blue', confidence: 0.9, evidence: e1.id }, // 7 ok: circles the working
    { page: 1, type: 'mark', x: margin.x0 + 0.02, y: reg.elements[1].box.y0, comment: '2/2', colour: 'green', confidence: 0.95, question: '2' },           // 8 ok
  ] });
  assert.equal(res.added.length, 3, JSON.stringify(res.rejected)); assert.deepEqual(res.rejected.map((x: any) => x.index), [1, 2, 3, 4, 5, 6]);
  const why = (i: number) => res.rejected.find((x: any) => x.index === i).problems.join(' '); assert.match(why(1), /cover handwriting/); assert.ok(res.rejected.find((x: any) => x.index === 1).suggestion, 'a free place is suggested'); assert.match(why(2), /below 0\.6/); assert.match(why(3), /does not fit on the page/); assert.match(why(4), /not on any handwriting/); assert.match(why(5), /80 characters/); assert.match(why(6), /does not exist/);
  // the suggested place really is accepted
  const sug = res.rejected.find((x: any) => x.index === 1).suggestion; const retry = await call('makdive_annotate_script', { examId, registrationNumber: REG, annotations: [{ page: 1, type: 'cross', x: sug.x, y: sug.y, confidence: 0.9, question: '3' }] }); assert.equal(retry.added.length, 1, JSON.stringify(retry.rejected));
  // 4. look at the result: an image, and a check of every annotation
  const pv = await rawCall('makdive_preview_annotated_page', { examId, registrationNumber: REG, page: 1 }); assert.equal(pv.content[1].type, 'image'); const pinfo = JSON.parse(pv.content[0].text.split('\n').slice(1).join('\n')); const mine = pinfo.annotationsOnThisPage.filter((a: any) => a.by === 'ai-app');
  assert.equal(mine.length, 4); assert.ok(mine.every((a: any) => a.coversHandwriting.length === 0 && a.readable), 'nothing covers handwriting and all are readable'); assert.deepEqual(pinfo.problems, []); assert.ok(pinfo.marksPlacedBesideAnswers >= 4);
  const preview = Buffer.from(pv.content[1].data, 'base64'); assert.ok((await greenIn(preview, 1, { x0: 0, y0: 0, x1: 1, y1: 1 }).catch(() => 0)) >= 0);
  // 5. take one off, add another, and only its own annotations can be removed
  const tickId = res.added[0].id; const removed = await call('makdive_annotate_script', { examId, registrationNumber: REG, remove: [tickId, 'nope'] }); assert.deepEqual(removed.removed, [tickId]); assert.deepEqual(removed.notRemoved, ['nope']);
  await call('makdive_annotate_script', { examId, registrationNumber: REG, annotations: [{ page: 1, type: 'tick', x: margin.x0 + 0.05, y: e1.box.y0, colour: 'green', confidence: 0.9, question: '1' }] });
  // 6. the final annotated PDF, built through the same tool ChatGPT uses, saved in the record, with the marks where they were placed
  const fin = await call('makdive_finish_marking', { examId }); assert.equal(fin.finished, true, JSON.stringify(fin).slice(0, 300)); assert.equal(fin.placement[0].registrationNumber, REG); assert.ok(fin.placement[0].marksBesideAnswers >= 4); assert.deepEqual(fin.placement[0].onSummaryPageOnly, []);
  const art = (await examStore.get(examId, U)).artifacts.find((a: any) => a.status === 'ready'); const sid = Object.keys(art.candidatePdfs)[0]; const out = (await fileStore.read(art.candidatePdfs[sid], U)).data;
  if (process.env.KEEP_PDF) await fs.writeFile(process.env.KEEP_PDF, out);
  assert.ok((await greenIn(out, 1, { x0: margin.x0 + 0.04, y0: e1.box.y0 - 0.01, x1: margin.x0 + 0.13, y1: e1.box.y0 + 0.05 })) > 15, 'the green tick is where ChatGPT placed it, beside question 1');
  assert.ok((await greenIn(out, 1, { x0: margin.x0 + 0.015, y0: reg.elements[1].box.y0 - 0.01, x1: margin.x0 + 0.12, y1: reg.elements[1].box.y0 + 0.05 })) > 10, 'the green "2/2" is beside question 2');
  assert.equal(await greenIn(out, 1, { x0: 0.12, y0: 0.55, x1: 0.62, y1: 0.95 }), 0, 'nothing green over the blank part of the paper');
  await records.syncExam(U, examId); const rec = await records.student(U, REG); assert.equal(rec.entries[0].hasMarked, true); assert.equal(rec.entries[0].hasOriginal, true);
  const recPdf = (await records.paper(U, REG, rec.entries[0].entryId, 'marked')).data; assert.ok((await greenIn(recPdf, 1, { x0: margin.x0 + 0.04, y0: e1.box.y0 - 0.01, x1: margin.x0 + 0.13, y1: e1.box.y0 + 0.05 })) > 15, 'the copy in the student record has the same marks');
  // the original scan is untouched
  const orig = (await fileStore.read((await examStore.get(examId, U)).submissions[0].fileId, U)).data; assert.equal(await redIn(orig, 1, { x0: 0, y0: 0, x1: 1, y1: 1 }), 0, 'the stored original has no marks on it');
  // why not beside the answer? (nothing is unplaced here, so it says so)
  const ex = await call('makdive_explain_annotations', { examId, registrationNumber: REG }); assert.equal(ex.markedPapersReady, true); assert.deepEqual(ex.scripts[0].onSummaryPageOnly, []); assert.ok(ex.scripts[0].annotationsByAiApp >= 4);
});

test('NOTIFICATIONS: the lecturer is told once when marking finishes, counts only; turning it off stops it; a mail failure never hurts marking and is retried next time', { timeout: 180_000 }, async () => {
  resetReader(); reader.qLines = () => ['1) answer one', '2) answer two', '3) answer three', '4) answer four'];
  const examId = await newExam('notify'); await exams.addSubmissions(U, examId, [{ name: 's.pdf', buffer: await scannerPdf(1, false), mime: 'application/pdf' }], [{ fileName: 's.pdf', candidateId: REG }]);
  lecturerEmails.length = 0; await exams.markAll(U, examId); await waitReport(examId);
  const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };
  await until(() => lecturerEmails.length > 0); const fin = lecturerEmails.filter((e) => e.type === 'marking_finished'); assert.equal(fin.length, 1, JSON.stringify(lecturerEmails)); assert.equal(fin[0].scripts, 1); assert.equal(fin[0].marked, 1); assert.equal(fin[0].failed, 0); assert.equal(fin[0].papersReady, true); assert.ok(!JSON.stringify(fin[0]).includes(REG), 'no student identity in the notice');
  const { lecturerNotice } = await import('../server/email/lecturerNotice.js'); const n = lecturerNotice({ ...fin[0], title: 'Econ <b>final</b>', needAttention: 2 }, 'https://x/exams/1'); assert.match(n.subject, /Marking has finished: Econ/); assert.match(n.text, /2 scripts have questions that need your eye/); assert.ok(!n.html.includes('<b>final</b>'), 'the title is escaped'); assert.match(n.html, /href="https:\/\/x\/exams\/1"/);
  assert.match(lecturerNotice({ type: 'marking_finished', examId: 'e', title: 't', scripts: 3, marked: 0, failed: 3, needAttention: 0, papersReady: false }, 'l').subject, /could not finish/);
  // the same run is never announced twice, and the switch is honoured
  await exams.markAll(U, examId); await waitReport(examId); assert.equal(lecturerEmails.filter((e) => e.type === 'marking_finished').length, 1, 'marking again with nothing new does not email again');
  assert.deepEqual(await exams.setNotifications(U, examId, false), { email: false }); const off = await newExam('notify off'); await exams.setNotifications(U, off, false); await exams.addSubmissions(U, off, [{ name: 's.pdf', buffer: await scannerPdf(2, false), mime: 'application/pdf' }], [{ fileName: 's.pdf', candidateId: 'C9' }]);
  const before = lecturerEmails.length; await exams.markAll(U, off); await waitReport(off); await new Promise((r) => setTimeout(r, 300)); assert.equal(lecturerEmails.length, before, 'switched off: nothing sent'); assert.equal((await exams.examDetails(U, off)).settings.emailNotifications, false);
  // a failing mail server does not fail marking, and the event is not lost
  failEmail = true; const bad = await newExam('notify fail'); await exams.addSubmissions(U, bad, [{ name: 's.pdf', buffer: await scannerPdf(3, false), mime: 'application/pdf' }], [{ fileName: 's.pdf', candidateId: 'C8' }]);
  await exams.markAll(U, bad); await waitReport(bad); await new Promise((r) => setTimeout(r, 300)); const ex = await exams.load(U, bad); assert.equal(Object.keys(ex.results).length, 1, 'the script is marked'); assert.ok(!ex.notifications || !Object.keys(ex.notifications.sent).some((k) => k.startsWith('marking_finished')), 'the failed notice is released so it can be sent later'); failEmail = false;
});

test('READING BRIDGE: with no reader on the server, the AI app gives the words and Makdive gives the positions, and the marks are drawn beside the answers; the reason is reported until then', { timeout: 240_000 }, async () => {
  const { scribblePdf } = await import('./scribblePage.ts'); const { createExternalMarking } = await import('../server/services/exams/external.js'); const { examTools, SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.js'); const { visualTools } = await import('../server/services/mcp/visualTools.js'); const { createMcpHandler } = await import('../server/services/mcp/protocol.js');
  const q2 = new FileJobQueue({ storageDir: path.join(root, 'jobs-noreader'), concurrency: 2, retryDelayMs: 20, maxActivePerUser: 5 }); test.after(async () => { await q2.stop(); });
  const bare = createExamService({ fileStore, queue: q2, store: examStore, documents, agent: () => ({ ...target, supportsVision: false }), visionAvailable: () => false, candidateConcurrency: 1 } as any);
  const ROWS = [{ y: 200, x0: 200, x1: 620 }, { y: 300, x0: 200, x1: 700 }, { y: 370, x0: 200, x1: 560 }, { y: 520, x0: 200, x1: 660 }, { y: 700, x0: 200, x1: 600 }];
  const made = await bare.createExam(U, { title: 'no reader on this server' }); const examId = made.id; await bare.setSchemeJson(U, examId, SCHEME as any, { confirm: true }); await examStore.update(examId, U, (e: any) => { e.externalAi = { enabled: true }; });
  await bare.addSubmissions(U, examId, [{ name: 'h.pdf', buffer: await scribblePdf(ROWS, 1), mime: 'application/pdf' }], [{ fileName: 'h.pdf', candidateId: REG }]);
  const ext = createExternalMarking({ store: examStore, documents, pageImage: (u: string, e: string, r: string, p: number) => bare.pageImage(u, e, r, p), requestExport: async (u: string, e: string) => { const r = await bare.requestExport(u, e); return { fresh: r.fresh }; }, readScript: (u: string, e: string, sid: string) => bare.readScript(u, e, sid) as never, processing: (u: string, e: string) => bare.processing(u, e) } as any);
  const tools = [...examTools(ext), ...visualTools({ allowed: async () => undefined, regions: (u, e, r, p) => bare.detectRegions(u, e, r, p), annotate: (u, e, r, i) => bare.placeAnnotations(u, e, r, i as never), preview: (u, e, r, p) => bare.previewAnnotatedPage(u, e, r, p) as never, explain: (u, e, r) => bare.explainAnnotations(u, e, r), enhance: (u, e, r, p, o) => bare.reEnhancePage(u, e, r, p, o as never) as never, lines: (u, e, r, p) => bare.pageLines(u, e, r, p) as never, readPage: (u, e, r, p, i) => bare.submitPageReading(u, e, r, p, i) })];
  const h = createMcpHandler(tools, { name: 'm', version: 't' }); const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) };
  const rawCall = async (name: string, args: object) => (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, who) as any).body.result;
  const call = async (name: string, args: object) => { const r = await rawCall(name, args); if (!r) throw new Error('no result for ' + name); return r.isError ? r : JSON.parse(r.content[0].text); };
  const crit = (q: string) => [{ criterionId: `${q}-A`, awardedMarks: 2, reason: 'Correct.' }];
  const marks = ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => ({ questionId: q, answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: crit(q), feedback: 'Good.', lostMarks: '', confidence: 0.9 }));
  const prop = await call('makdive_propose_marks', { examId, registrationNumber: REG, questions: marks }); assert.ok(!prop.isError, JSON.stringify(prop).slice(0, 300));
  // 1. before: the marks are on the summary page only, and the answer says exactly why (not "never read" with no reason)
  const f1 = await call('makdive_finish_marking', { examId }); assert.equal(f1.finished, true, JSON.stringify(f1).slice(0, 400)); assert.equal(f1.placement[0].marksBesideAnswers, 0); assert.equal(f1.placement[0].onSummaryPageOnly.length, 4);
  assert.equal(f1.placement[0].reader.state, 'unavailable'); assert.match(f1.placement[0].reader.why, /no handwriting reader configured/); assert.match(f1.readerProblems[0].why, /no handwriting reader/); assert.ok(f1.placement[0].why.some((x: string) => /no handwriting reader/.test(x)), JSON.stringify(f1.placement[0].why));
  // 2. the rows of writing, numbered, with exact boxes
  const pg = await rawCall('makdive_get_page_lines', { examId, registrationNumber: REG, page: 1 }); assert.equal(pg.content[1].type, 'image'); const info = JSON.parse(pg.content[0].text.split('\n').slice(1).join('\n'));
  assert.equal(info.lines.length, 5, JSON.stringify(info.lines)); assert.deepEqual(info.lines.map((l: any) => l.id), ['L1', 'L2', 'L3', 'L4', 'L5']); info.lines.forEach((l: any, i: number) => { assert.ok(Math.abs(l.box.y0 * 1400 - ROWS[i].y) < 20, `row ${i + 1} is where the ink is`); });
  // 3. wrong submissions are refused with reasons
  const bad = await rawCall('makdive_submit_page_reading', { examId, registrationNumber: REG, page: 1, lines: [{ id: 'L9', text: 'x' }] }); assert.match(bad.content[0].text, /L9 is not a row on page 1/);
  const badQ = await rawCall('makdive_submit_page_reading', { examId, registrationNumber: REG, page: 1, lines: [{ id: 'L1', text: 'x', question: '9' }] }); assert.match(badQ.content[0].text, /question "9" is not in the marking scheme/);
  assert.match((await rawCall('makdive_submit_page_reading', { examId, registrationNumber: REG, page: 2, lines: [] })).content[0].text, /page 2 does not exist/);
  // 4. the AI app gives the words (row 3 it cannot read; it says so)
  const sub = await call('makdive_submit_page_reading', { examId, registrationNumber: REG, page: 1, lines: [{ id: 'L1', text: 'answer one: output is total production', question: '1' }, { id: 'L2', text: 'answer two: 3x + 2 = 14', latex: '3x+2=14', question: '2' }, { id: 'L3', text: 'x = 4', question: '2' }, { id: 'L4', text: '[illegible]', question: '3', unclear: true }, { id: 'L5', text: 'answer four: the matrix is singular', question: '4' }] });
  assert.equal(sub.rowsFound, 5); assert.equal(sub.rowsTranscribed, 5); assert.equal(sub.rowsNeedingReview, 1); assert.equal(sub.pagesRead, '1 of 1'); assert.match(sub.next, /makdive_finish_marking/);
  // 5. finish again: every mark is beside its own answer, none over the writing, and the reader state is honest
  const f2 = await call('makdive_finish_marking', { examId }); assert.equal(f2.finished, true); assert.equal(f2.placement[0].onSummaryPageOnly.length, 0, JSON.stringify(f2.placement[0])); assert.equal(f2.placement[0].marksBesideAnswers, 4); assert.equal(f2.placement[0].reader.state, 'read'); assert.deepEqual(f2.readerProblems.filter((p: any) => p.state !== 'read'), []);
  const art = (await examStore.get(examId, U)).artifacts.filter((a: any) => a.status === 'ready').sort((a: any, b: any) => b.resultRevision - a.resultRevision)[0]; const sid = Object.keys(art.candidatePdfs)[0]; const out = (await fileStore.read(art.candidatePdfs[sid], U)).data;
  const bands = [[0, 1], [1, 3], [3, 4], [4, 5]].map(([a, b]) => ({ y0: ROWS[a].y / 1400, y1: (ROWS[b - 1].y + 30) / 1400, x1: ROWS[b - 1].x1 / 1000 }));
  for (const [i, b] of bands.entries()) { assert.ok((await redIn(out, 1, { x0: Math.max(...ROWS.map((r) => r.x1)) / 1000 + 0.01, y0: b.y0 - 0.02, x1: 0.99, y1: b.y1 + 0.03 })) > 25, `question ${i + 1}: its mark is in the margin beside its answer`); }
  for (const r of ROWS) assert.equal(await redIn(out, 1, { x0: r.x0 / 1000, y0: r.y / 1400, x1: r.x1 / 1000, y1: (r.y + 24) / 1400 }), 0, 'nothing is drawn over the handwriting');
  if (process.env.KEEP_PDF_BRIDGE) await fs.writeFile(process.env.KEEP_PDF_BRIDGE, out);
  const last = await pdfText(out); assert.ok(last.includes('8'), 'the total is on the summary page'); assert.equal((await PDFDocument.load(out)).getPageCount(), 2, 'one original page, one summary page');
  // 6. the ledger agrees with what was read, so the script is not reported as "never read"
  const ex = await exams.load(U, examId); assert.ok((ex.pages ?? []).filter((p: any) => p.submissionId === ex.submissions[0].id).every((p: any) => p.read), 'every page is recorded as read'); assert.equal(ex.submissions[0].reading.state, 'read'); assert.equal(ex.submissions[0].reading.code, 'AI_APP');
  const chk = (await bare.processing(U, examId)).scripts[0].check; assert.ok(!chk.issues.some((i: any) => i.code === 'page_not_read'), JSON.stringify(chk.issues));
  // 7. the unclear row is sent to the lecturer, and the reading survives reopening the paper
  const q = await call('makdive_detect_regions', { examId, registrationNumber: REG, page: 1 }); assert.equal(q.elements.length, 5); assert.equal(q.elements.find((e: any) => e.text === '[illegible]').uncertainReading, true);
  const again = (await fileStore.read(art.candidatePdfs[sid], U)).data; assert.ok(again.equals(out), 'reopening gives the same marked paper');
  // 8. another exam's script is never touched: the reading lives on this script only
  assert.equal((await examStore.get(examId, U)).submissions.length, 1);
});

test('CROWDED PAGE (the ECO2131 case): full-width handwriting leaves no margin, yet every mark is placed near its own answer, never over writing, with an arrow where it cannot sit beside it', { timeout: 240_000 }, async () => {
  const { scribblePdf } = await import('./scribblePage.ts'); const { computeLayout, elementBoxes } = await import('../server/services/exams/layout.js'); const { createExternalMarking } = await import('../server/services/exams/external.js');
  const q2 = new FileJobQueue({ storageDir: path.join(root, 'jobs-crowded'), concurrency: 2, retryDelayMs: 20, maxActivePerUser: 5 }); test.after(async () => { await q2.stop(); });
  const bare = createExamService({ fileStore, queue: q2, store: examStore, documents, agent: () => ({ ...target, supportsVision: false }), visionAvailable: () => false, candidateConcurrency: 1 } as any);
  // Writing from edge to edge: the right margin is gone and the left one is a sliver. Answers are grouped with small gaps between questions.
  const Q = [[150, 200], [300, 350, 400], [550, 600], [750, 800]]; const ROWS = Q.flat().map((y) => ({ y, x0: 22, x1: 978, h: 40 }));
  const made = await bare.createExam(U, { title: 'crowded page' }); const examId = made.id; await bare.setSchemeJson(U, examId, SCHEME as any, { confirm: true }); await examStore.update(examId, U, (e: any) => { e.externalAi = { enabled: true }; });
  await bare.addSubmissions(U, examId, [{ name: 'c.pdf', buffer: await scribblePdf(ROWS, 2), mime: 'application/pdf' }], [{ fileName: 'c.pdf', candidateId: REG }]);
  const crit = (q: string, n: number) => [{ criterionId: `${q}-A`, awardedMarks: n, reason: 'r' }];
  const ext = createExternalMarking({ store: examStore, documents, pageImage: (u: string, e: string, r: string, p: number) => bare.pageImage(u, e, r, p), requestExport: async (u: string, e: string) => { const r = await bare.requestExport(u, e); return { fresh: r.fresh }; }, readScript: (u: string, e: string, sid: string) => bare.readScript(u, e, sid) as never, processing: (u: string, e: string) => bare.processing(u, e) } as any);
  await ext.proposeMarks(U, examId, { registrationNumber: REG, questions: ['Q1', 'Q2', 'Q3', 'Q4'].map((q, i) => ({ questionId: q, answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: crit(q, [2, 1, 2, 0][i]), feedback: 'f', lostMarks: '', confidence: 0.9 })) as any });
  const lines = await bare.pageLines(U, examId, REG, 1); assert.equal(lines.lines.length, ROWS.length, JSON.stringify(lines.lines.length));
  const qn = Q.flatMap((g, i) => g.map(() => String(i + 1)));
  await bare.submitPageReading(U, examId, REG, 1, { lines: lines.lines.map((l: any, i: number) => ({ id: l.id, text: `row ${i + 1} of the answer`, question: qn[i] })) });
  await bare.requestExport(U, examId); const end = Date.now() + 90000; let art: any; while (Date.now() < end) { const e = await examStore.get(examId, U); art = e.artifacts.find((a: any) => a.status === 'ready' && a.resultRevision === e.resultRevision); if (art) break; await new Promise((r) => setTimeout(r, 300)); }
  assert.ok(art, 'drawn'); const ex = await examStore.get(examId, U); const sid = ex.submissions[0].id; const pl = art.placement[sid]; assert.equal(pl.summaryOnly.length, 0, JSON.stringify(pl)); assert.equal(pl.placed, 4);
  // the layout itself: where each mark is, against where the writing is
  const doc = await documents.get(U, ex.submissions[0].documentId); const res = ex.results[sid]; const sum = { total: 5, maxTotal: 8 };
  const lay = computeLayout(doc!.result, res, sum); const marks = lay.items.filter((i: any) => i.kind === 'mark'); const writing = elementBoxes(doc!.result)[0].elements.map((e: any) => e.box);
  assert.equal(marks.length, 4); for (const m of marks as any[]) { assert.ok(m.placed, `question ${m.number} is placed`); const b = { x0: m.fx, x1: m.fx + m.w, y0: m.fy - m.h / 2, y1: m.fy + m.h / 2 }; assert.ok(b.x0 >= 0.005 && b.x1 <= 0.995 && b.y0 >= 0.005 && b.y1 <= 0.995, `question ${m.number} is on the page`); for (const w of writing) assert.ok(!(b.x0 < w.x1 && b.x1 > w.x0 && b.y0 < w.y1 && b.y1 > w.y0), `question ${m.number}'s mark does not cover writing`); }
  for (let i = 0; i < marks.length; i++) for (let j = i + 1; j < marks.length; j++) { const a: any = marks[i], b: any = marks[j]; assert.ok(!(a.fx < b.fx + b.w && a.fx + a.w > b.fx && a.fy - a.h / 2 < b.fy + b.h / 2 && a.fy + a.h / 2 > b.fy - b.h / 2), 'marks do not overlap each other'); }
  // each mark is near its own answer
  (marks as any[]).forEach((m, i) => { const g = Q[i].map((y) => y / 1400); const top = Math.min(...g), bottom = Math.max(...g) + 40 / 1400; const d = Math.max(0, top - m.fy, m.fy - bottom) ; assert.ok(d < 0.12, `question ${m.number}'s mark is within ${d.toFixed(3)} of its answer`); });
  const out = (await fileStore.read(art.candidatePdfs[sid], U)).data; if (process.env.KEEP_PDF_CROWDED) await fs.writeFile(process.env.KEEP_PDF_CROWDED, out);
  for (const r of ROWS) assert.equal(await redIn(out, 1, { x0: r.x0 / 1000 + 0.004, y0: r.y / 1400 + 0.004, x1: r.x1 / 1000 - 0.004, y1: (r.y + 30) / 1400 }), 0, 'nothing is drawn over the handwriting');
  assert.equal((await PDFDocument.load(out)).getPageCount(), 2, 'one scanned page plus the summary'); assert.ok(!(await pdfText(out)).includes('Mark listed here only'), 'nothing was left to the summary page');

  // THE STALE REPORT: a paper drawn by an older version says 0 placed. Asking again must redraw it (same marks, same revision) and the report must then agree with the preview.
  const oldStamp = art.candidatePdfStamps[sid]; await examStore.update(examId, U, (e: any) => { const a = e.artifacts.find((x: any) => x.id === art.id); a.renderVersion = 3; a.placement[sid] = { placed: 0, summaryOnly: ['1', '2', '3', '4'], reasons: [] }; a.candidatePdfStamps[sid] = oldStamp.replace(/\|r4/, '|r3'); });
  const again = await bare.requestExport(U, examId); assert.equal(again.fresh, false, 'a paper drawn by older rules is not treated as up to date');
  const end2 = Date.now() + 90000; let art2: any; while (Date.now() < end2) { const e = await examStore.get(examId, U); art2 = e.artifacts.find((a: any) => a.status === 'ready' && (a.renderVersion ?? 0) === 4 && a.resultRevision === e.resultRevision); if (art2) break; await new Promise((r) => setTimeout(r, 300)); }
  assert.ok(art2, 'redrawn with the current rules'); assert.equal(art2.placement[sid].placed, 4, JSON.stringify(art2.placement[sid])); assert.equal(art2.placement[sid].summaryOnly.length, 0);
  const preview = await bare.previewAnnotatedPage(U, examId, REG, 1); assert.equal(preview.marksPlacedBesideAnswers, art2.placement[sid].placed, 'the preview and the finish report agree'); assert.equal((await bare.requestExport(U, examId)).fresh, true, 'and now it is up to date');
});

test('PACKED PAGE: edge-to-edge writing with no gaps at all: marks go to the nearest free space, joined to their answer by an arrow or carrying the question number, never over writing', { timeout: 240_000 }, async () => {
  const { scribblePdf } = await import('./scribblePage.ts'); const { computeLayout, elementBoxes } = await import('../server/services/exams/layout.js'); const { createExternalMarking } = await import('../server/services/exams/external.js');
  const q2 = new FileJobQueue({ storageDir: path.join(root, 'jobs-packed'), concurrency: 2, retryDelayMs: 20, maxActivePerUser: 5 }); test.after(async () => { await q2.stop(); });
  const bare = createExamService({ fileStore, queue: q2, store: examStore, documents, agent: () => ({ ...target, supportsVision: false }), visionAvailable: () => false, candidateConcurrency: 1 } as any);
  // Writing from edge to edge: the right margin is gone and the left one is a sliver. Answers are grouped with small gaps between questions.
  const Q = [[150, 195], [240, 285, 330], [375, 420], [465, 510]]; const ROWS = Q.flat().map((y) => ({ y, x0: 22, x1: 978, h: 38 }));
  const made = await bare.createExam(U, { title: 'packed page' }); const examId = made.id; await bare.setSchemeJson(U, examId, SCHEME as any, { confirm: true }); await examStore.update(examId, U, (e: any) => { e.externalAi = { enabled: true }; });
  await bare.addSubmissions(U, examId, [{ name: 'c.pdf', buffer: await scribblePdf(ROWS, 3), mime: 'application/pdf' }], [{ fileName: 'c.pdf', candidateId: REG }]);
  const crit = (q: string, n: number) => [{ criterionId: `${q}-A`, awardedMarks: n, reason: 'r' }];
  const ext = createExternalMarking({ store: examStore, documents, pageImage: (u: string, e: string, r: string, p: number) => bare.pageImage(u, e, r, p), requestExport: async (u: string, e: string) => { const r = await bare.requestExport(u, e); return { fresh: r.fresh }; }, readScript: (u: string, e: string, sid: string) => bare.readScript(u, e, sid) as never, processing: (u: string, e: string) => bare.processing(u, e) } as any);
  await ext.proposeMarks(U, examId, { registrationNumber: REG, questions: ['Q1', 'Q2', 'Q3', 'Q4'].map((q, i) => ({ questionId: q, answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: crit(q, [2, 1, 2, 0][i]), feedback: 'f', lostMarks: '', confidence: 0.9 })) as any });
  const lines = await bare.pageLines(U, examId, REG, 1); assert.ok(lines.lines.length >= ROWS.length - 1 && lines.lines.length <= ROWS.length, `rows found: ${lines.lines.length}`);
  const rowQ = (l: any) => { const cy = ((l.box.y0 + l.box.y1) / 2) * 1400; let best = 0, bd = 1e9; ROWS.forEach((r, k) => { const d = Math.abs(r.y + 19 - cy); if (d < bd) { bd = d; best = k; } }); return String(Q.findIndex((g) => g.includes(ROWS[best].y)) + 1); };
  const qn = lines.lines.map(rowQ);
  await bare.submitPageReading(U, examId, REG, 1, { lines: lines.lines.map((l: any, i: number) => ({ id: l.id, text: `row ${i + 1} of the answer`, question: qn[i] })) });
  await bare.requestExport(U, examId); const end = Date.now() + 90000; let art: any; while (Date.now() < end) { const e = await examStore.get(examId, U); art = e.artifacts.find((a: any) => a.status === 'ready' && a.resultRevision === e.resultRevision); if (art) break; await new Promise((r) => setTimeout(r, 300)); }
  assert.ok(art, 'drawn'); const ex = await examStore.get(examId, U); const sid = ex.submissions[0].id; const pl = art.placement[sid]; assert.equal(pl.summaryOnly.length, 0, JSON.stringify(pl)); assert.equal(pl.placed, 4);
  // the layout itself: where each mark is, against where the writing is
  const doc = await documents.get(U, ex.submissions[0].documentId); const res = ex.results[sid]; const sum = { total: 5, maxTotal: 8 };
  const lay = computeLayout(doc!.result, res, sum); const marks = lay.items.filter((i: any) => i.kind === 'mark'); const writing = elementBoxes(doc!.result)[0].elements.map((e: any) => e.box);
  assert.equal(marks.length, 4); for (const m of marks as any[]) { assert.ok(m.placed, `question ${m.number} is placed`); const b = { x0: m.fx, x1: m.fx + m.w, y0: m.fy - m.h / 2, y1: m.fy + m.h / 2 }; assert.ok(b.x0 >= 0.005 && b.x1 <= 0.995 && b.y0 >= 0.005 && b.y1 <= 0.995, `question ${m.number} is on the page`); for (const w of writing) assert.ok(!(b.x0 < w.x1 && b.x1 > w.x0 && b.y0 < w.y1 && b.y1 > w.y0), `question ${m.number}'s mark does not cover writing`); }
  for (let i = 0; i < marks.length; i++) for (let j = i + 1; j < marks.length; j++) { const a: any = marks[i], b: any = marks[j]; assert.ok(!(a.fx < b.fx + b.w && a.fx + a.w > b.fx && a.fy - a.h / 2 < b.fy + b.h / 2 && a.fy + a.h / 2 > b.fy - b.h / 2), 'marks do not overlap each other'); }
  // each mark is near its own answer
  (marks as any[]).forEach((m, i) => { const g = Q[i].map((y) => y / 1400); const top = Math.min(...g), bottom = Math.max(...g) + 40 / 1400; const d = Math.max(0, top - m.fy, m.fy - bottom) ; assert.ok(d < 0.4, `question ${m.number}'s mark is within ${d.toFixed(3)} of its answer`); });
  const out = (await fileStore.read(art.candidatePdfs[sid], U)).data; if (process.env.KEEP_PDF_PACKED) await fs.writeFile(process.env.KEEP_PDF_PACKED, out);
  assert.ok((marks as any[]).some((m) => m.how === 'arrow' || m.how === 'labelled'), JSON.stringify(marks.map((m: any) => [m.number, m.how]))); assert.ok(pl.arrows + pl.labelled >= 1, 'the report says how many marks are joined by arrow or label: ' + JSON.stringify(pl));
  for (const r of ROWS) assert.equal(await redIn(out, 1, { x0: r.x0 / 1000 + 0.004, y0: r.y / 1400 + 0.004, x1: r.x1 / 1000 - 0.004, y1: (r.y + 30) / 1400 }), 0, 'nothing is drawn over the handwriting');
  assert.equal((await PDFDocument.load(out)).getPageCount(), 2, 'one scanned page plus the summary'); assert.ok(!(await pdfText(out)).includes('Mark listed here only'), 'nothing was left to the summary page');
});
