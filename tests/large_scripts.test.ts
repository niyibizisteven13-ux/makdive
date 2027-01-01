import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import type { ProviderAdapter, ProviderRequest } from '../server/services/ai/providers/types.js';
import { FileStore } from '../server/services/ai/files/FileStore.js';
import { FileJobQueue } from '../server/services/ai/jobs/fileJobQueue.js';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.js';
import { createDocumentService, type DocumentRecord, type PageReadingRecord } from '../server/services/documents/service.js';
import { createExamService } from '../server/services/exams/service.js';
import type { ExamRecord } from '../server/services/exams/types.js';
import { matchAnswers } from '../server/services/exams/matching.js';
import { analyzeScript, fingerprintFile, hamming, printedNumber } from '../server/services/exams/ledger.js';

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
const reader = { reads: [] as number[], printed: (n: number): number | null => n, failAt: null as number | null, failOnce: true, qLines: (n: number): string[] => n === 1 ? ['1) first answer is here'] : n === 2 ? ['2) working starts here', 'line of working'] : ['more working continues', 'still the same answer'], marks: 0, prompts: [] as string[], starts: [] as string[] };
const adapter: ProviderAdapter = { name: 'stand-in', async *stream(req) {
  const sys = typeof req.messages[0].content === 'string' ? req.messages[0].content : ''; let out: unknown;
  if (sys.startsWith('You transcribe scanned pages')) {
    const n = Number(/Transcribe page (\d+)\./.exec(textOf(req))![1]); reader.reads.push(n);
    if (reader.failAt === n && reader.failOnce) { reader.failOnce = false; throw Object.assign(new Error('refused'), { category: 'CONTENT_REFUSED' }); }
    const lines = reader.qLines(n); const pn = reader.printed(n);
    const els = [...lines.map((t, i) => ({ id: `e${i + 1}`, text: t, y: 120 + i * 90 })), ...(pn ? [{ id: 'pn', text: `Page ${pn}`, y: 930 }] : [])];
    out = { languages: ['en'], notes: [], readingOrder: els.map((e) => e.id), elements: els.map((e) => ({ id: e.id, type: 'paragraph', text: e.text, latex: null, table: null, region: { x0: 120, y0: e.y, x1: 620, y1: e.y + 50 }, legibility: 'clear', uncertainSpans: [], crossedOut: false, handwritten: true, language: 'en' })) };
  } else if (sys.startsWith('You look at scanned pages')) {
    const m = /pages (\d+) to (\d+)/.exec(textOf(req))!; const first = Number(m[1]); const last = Number(m[2]); reader.starts.push(`${first}-${last}`);
    out = { pages: Array.from({ length: last - first + 1 }, (_, i) => ({ page: first + i, startsNewStudent: (first + i - 1) % 4 === 0, name: null })) };
  } else if (sys.startsWith('You are an experienced examiner')) {
    const prompt = textOf(req); reader.marks++; reader.prompts.push(prompt);
    const ids = /Mark exactly these question ids: ([^\n.]+)/.exec(prompt)![1].split(',').map((x) => x.trim());
    const lines = [...prompt.matchAll(/^\[(p\d+-e\d+) [^\]]*\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
    const critIds = (q: string) => [...prompt.matchAll(new RegExp(`- (${q}-[\\w-]+) \\[(\\w+)\\]`, 'g'))].map((m) => m[1]);
    out = { questions: ids.map((q) => { const ev = lines.find((l) => /answer|working/.test(l.text)) ?? lines[0]; return { questionId: q, answerFound: !!ev, evidenceElementIds: ev ? [ev.id] : [], evidenceQuotes: ev ? [{ elementId: ev.id, quote: ev.text }] : [], path: null, level: null, holisticMarks: null, criterionResults: critIds(q).map((c) => ({ criterionId: c, awardedMarks: q === 'Q1' ? 3 : 2, reason: 'Correct' })), feedback: 'Well done.', lostMarks: '', correction: null, confidence: 0.9, readingConcern: null, mappingConcern: null, rubricConcern: null }; }) };
  } else throw new Error(`unexpected request: ${sys.slice(0, 50)}`);
  yield { type: 'text', text: JSON.stringify(out) }; yield { type: 'usage', input: 10, output: 5 };
} };
const target = { adapter, model: 'stand-in', fallbackModel: null };
const documents = createDocumentService({ fileStore, queue, store: new OwnedRecordStore<DocumentRecord>(path.join(root, 'docs')), pageStore: new OwnedRecordStore<PageReadingRecord>(path.join(root, 'pages')), vision: () => target, agent: () => target });
const examStore = new OwnedRecordStore<ExamRecord>(path.join(root, 'exams'));
const exams = createExamService({ fileStore, queue, store: examStore, documents, agent: () => ({ ...target, supportsVision: true }), visionAvailable: () => true, candidateConcurrency: 1, retryDelayMs: 10, forbiddenStrings: [root] });
const SCHEME = { title: 'Quiz', totalMarks: 5, allowHalfMarks: false, questions: [
  { id: 'Q1', number: '1', text: 'First.', maxMarks: 3, criteria: [{ id: 'Q1-A', description: 'Correct', marks: 3, kind: 'answer' }] },
  { id: 'Q2', number: '2', text: 'Second.', maxMarks: 2, criteria: [{ id: 'Q2-A', description: 'Correct', marks: 2, kind: 'answer' }] }] };

/** A PDF whose pages look different from each other; pages listed in `same` are drawn exactly like the page they point to. */
async function pdfOf(pages: number, opts: { same?: Record<number, number>; seed?: number } = {}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let n = 1; n <= pages; n++) {
    const look = opts.same?.[n] ?? n; const page = doc.addPage([420, 595]); let s = (look * 2654435761 + (opts.seed ?? 0) * 40503) >>> 0; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    for (let k = 0; k < 9; k++) { const g = 0.15 + rnd() * 0.5; page.drawRectangle({ x: rnd() * 300, y: rnd() * 480, width: 40 + rnd() * 200, height: 20 + rnd() * 110, color: rgb(g, g, g) }); }
    page.drawText(`script page ${n}`, { x: 40, y: 560, size: 10 });
  }
  return Buffer.from(await doc.save());
}
async function newExam(title: string) {
  const e = await exams.createExam(U, { title }); const v = await exams.setSchemeJson(U, e.id, SCHEME as any, { confirm: true }); assert.equal(v.status, 'confirmed', JSON.stringify(v.errors)); return e.id as string;
}
async function waitRun(examId: string) {
  for (let i = 0; i < 6000; i++) { const e = await exams.load(U, examId); const r = e.runs[e.runs.length - 1]; if (r && ['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(r.state)) return e; await new Promise((r2) => setTimeout(r2, 50)); }
  throw new Error('the run did not finish');
}
const rss = () => { (globalThis as any).gc?.(); return Math.round(process.memoryUsage().rss / 1048576); };

// ── pure rules ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('printed page numbers are read from the top or bottom edge only', () => {
  const page = (els: Array<{ t: string; y0: number }>) => ({ page: 1, elements: els.map((e, i) => ({ id: `e${i}`, text: e.t, region: { x0: 100, y0: e.y0, x1: 300, y1: e.y0 + 30 } })) }) as any;
  assert.deepEqual(printedNumber(page([{ t: 'Page 7', y0: 930 }])), { no: 7, of: null }); assert.deepEqual(printedNumber(page([{ t: '3 / 12', y0: 940 }])), { no: 3, of: 12 });
  assert.equal(printedNumber(page([{ t: '7', y0: 400 }])), null, 'a number in the middle of the page is an answer, not a page number');
});

test('answers that start on one page and run on are kept together: the unlabelled pages belong to the question that came before', () => {
  const doc = { pipelineVersion: 't', file: { name: 'x.pdf', sha256: 'x', format: 'pdf', totalPages: 4 }, needsReview: false, model: 'm', usage: { input: 0, output: 0 }, limitations: [], pages: [1, 2, 3, 4].map((n) => ({ page: n, source: 'recognition', width: 1000, height: 1400, deskewDegrees: 0, transforms: [], quality: { width: 1000, height: 1400, estimatedDpi: 200, contrast: 100, sharpness: 10, warnings: [] }, languages: ['en'], notes: [], needsReview: false, readingOrder: [], elements: (n === 1 ? ['1) first answer'] : n === 2 ? ['2) starts here', 'working'] : ['continues', 'and finishes']).map((t, i) => ({ id: `p${n}-e${i}`, type: 'paragraph', text: t, latex: null, table: null, region: { x0: 80, y0: 80 + i * 60, x1: 600, y1: 120 + i * 60 }, legibility: 'clear', uncertainSpans: [], crossedOut: false, handwritten: true, language: 'en', checks: { region: 'ok' }, signals: [], uncertainty: 'low', flags: [], needsReview: false })) })) } as any;
  const m = matchAnswers(doc, [], SCHEME as any);
  const pagesOfQ2 = [...new Set(m.elements.filter((e) => e.questionIds.includes('Q2')).map((e) => Number(/^p(\d+)-/.exec(e.id)![1])))].sort();
  assert.deepEqual(pagesOfQ2, [2, 3, 4], 'question 2 is answered on pages 2, 3 and 4'); assert.ok(m.elements.filter((e) => /^p[34]-/.test(e.id)).every((e) => e.how === 'continued'));
});

// ── real pages, real fingerprints ───────────────────────────────────────────────────────────────────────────────────────────
test('the ledger finds a page scanned twice and a blank page from the pictures alone', async () => {
  const pdf = await pdfOf(8, { same: { 5: 4 } }); const fps = await fingerprintFile(pdf, 'application/pdf', 8);
  assert.equal(fps.length, 8); assert.ok(hamming(fps[3].fp, fps[4].fp) <= 1, 'pages 4 and 5 are the same sheet'); assert.ok(hamming(fps[0].fp, fps[1].fp) > 6, 'different pages look different');
  const blank = await PDFDocument.create(); blank.addPage([420, 595]); const b = await fingerprintFile(Buffer.from(await blank.save()), 'application/pdf', 1); assert.ok(b[0].ink < 0.004, `blank page ink ${b[0].ink}`);
});

test('completeness rules: duplicate, missing, out-of-order, unread and unanswered are each reported, and a clean script is complete', () => {
  const sub: any = { id: 's', pages: 5, state: 'completed', candidateId: 'R1' };
  const p = (n: number, extra: object = {}) => ({ submissionId: 's', n, fp: ((BigInt(n) * 0x9e3779b97f4a7c15n) % (1n << 64n)).toString(16).padStart(16, '0'), ink: 0.05, blank: false, read: true, printedNo: n, elements: 6, unclear: 0, ...extra });
  const clean = analyzeScript({ sub, pages: [1, 2, 3, 4, 5].map((n) => p(n)) as any }); assert.equal(clean.status, 'complete'); assert.equal(clean.pages.read, 5);
  const missing = analyzeScript({ sub, pages: [p(1), p(2), p(4, { printedNo: 4 }), p(5), p(6, { printedNo: 6 })] as any }); assert.equal(missing.status, 'incomplete'); assert.match(missing.issues.find((i) => i.code === 'missing_page')!.detail, /page 3 is missing/);
  const order = analyzeScript({ sub, pages: [p(1), p(2, { printedNo: 3 }), p(3, { printedNo: 2 }), p(4), p(5)] as any }); assert.ok(order.issues.some((i) => i.code === 'out_of_order'));
  const dup = analyzeScript({ sub, pages: [p(1), p(2), p(3), p(4, { fp: p(3).fp, printedNo: 3 }), p(5)] as any }); assert.ok(dup.issues.some((i) => i.code === 'duplicate_page' && i.page === 4));
  const unread = analyzeScript({ sub, pages: [1, 2, 3, 4, 5].map((n) => p(n, n > 3 ? { read: false } : {})) as any }); assert.equal(unread.status, 'incomplete'); assert.match(unread.issues.find((i) => i.code === 'page_not_read')!.detail, /2 pages were never read/);
  const building = analyzeScript({ sub, pages: [p(1), p(2)] as any }); assert.equal(building.status, 'pending', 'while the ledger is still being built nothing is guessed');
  const ofN = analyzeScript({ sub, pages: [1, 2, 3, 4, 5].map((n) => p(n, { printedOf: 6 })) as any }); assert.match(ofN.issues.find((i) => i.code === 'missing_page')!.detail, /says it has 6 pages/);
});

// ── end to end, several sizes ──────────────────────────────────────────────────────────────────────────────────────────────
for (const size of [5, 20, 100, ...(Number(process.env.SCALE_TEST_PAGES) > 100 ? [Number(process.env.SCALE_TEST_PAGES)] : [])]) {
  test(`${size}-page script: every page is in the ledger, read once, matched to questions, and marked once`, { timeout: 600_000 }, async () => {
    reader.reads = []; reader.printed = (n) => n; reader.failAt = null; reader.marks = 0;
    const examId = await newExam(`${size} pages`); const start = Date.now(); const before = rss();
    const out = await exams.addSubmissions(U, examId, [{ name: 'REG001.pdf', buffer: await pdfOf(size, { seed: 1000 + size }), mime: 'application/pdf' }], [{ fileName: 'REG001.pdf', candidateId: 'REG001' }]);
    assert.equal(out.accepted.length, 1, JSON.stringify(out.rejected)); assert.equal(out.accepted[0].pages, size, 'a script of any length is one script when it has its own registration number');
    const ledger = await exams.ensureLedger(U, examId); assert.deepEqual(ledger, { built: 1, failed: 0, remaining: 0 });
    let p = await exams.processing(U, examId); assert.equal(p.counts.pages, size); assert.equal(p.counts.pagesInLedger, size); assert.equal(p.counts.pagesRead, 0); assert.equal(p.counts.pagesPending, size);
    await exams.startMarking(U, examId); const done = await waitRun(examId); assert.ok(['completed', 'completed_with_warnings'].includes(done.submissions[0].state), JSON.stringify(done.submissions[0].error));
    assert.deepEqual(reader.reads.sort((a, b) => a - b), Array.from({ length: size }, (_, i) => i + 1), 'each page was read exactly once');
    p = await exams.processing(U, examId); assert.equal(p.counts.pagesRead, size); assert.equal(p.counts.pagesPending, 0); const script = p.scripts[0];
    // A long synthetic file can legitimately trip the image-quality check on a page; that is a flag for the lecturer, never a failure. Anything else is a bug.
    assert.ok(script.check.issues.every((i) => i.code === 'hard_to_read'), JSON.stringify(script.check.issues)); assert.ok(['complete', 'needs_review'].includes(script.check.status)); assert.equal(script.total, 5); assert.equal(p.counts.scriptsComplete + p.counts.scriptsNeedReview, 1);
    assert.equal(Object.keys(done.results).length, 1, 'one result, not several'); assert.equal(reader.marks, 2, 'each of the two questions was marked once (no repeat marking)');
    const carried = (await exams.load(U, examId)).pages!.filter((x) => x.questions?.includes('2')).map((x) => x.n); if (size >= 4) assert.ok(carried.includes(2) && carried.includes(3) && carried.includes(4), `question 2 runs over pages ${carried.slice(0, 6)}`);
    console.log(`  [${size} pages] ${((Date.now() - start) / 1000).toFixed(1)} s, memory ${before} -> ${rss()} MB`);
  });
}

test('a class PDF of 25 students (100 pages) is cut into scripts, every page is accounted for, and the cut is shown as decided by Makdive when the AI chose it', { timeout: 600_000 }, async () => {
  const examId = await newExam('class'); const pdf = await pdfOf(100, { seed: 3 });
  const every = await exams.addSubmissions(U, examId, [{ name: 'class-a.pdf', buffer: pdf, mime: 'application/pdf' }], [], { pagesPerStudent: 4 });
  assert.equal(every.accepted.length, 25); assert.ok(every.accepted.every((s) => s.pages === 4 && s.boundary?.source === 'every_n')); assert.equal(every.accepted.reduce((a, s) => a + s.pages, 0), 100, 'no page was dropped in the cut');
  const ai = await newExam('class by ai'); reader.starts = [];
  const cut = await exams.addSubmissions(U, ai, [{ name: 'class-b.pdf', buffer: await pdfOf(100, { seed: 9 }), mime: 'application/pdf' }], []);
  assert.equal(cut.accepted.length, 25, JSON.stringify(cut.rejected)); assert.equal(cut.accepted.reduce((a, s) => a + s.pages, 0), 100); assert.ok(cut.accepted.every((s) => s.boundary?.source === 'ai'));
  assert.deepEqual(reader.starts.filter((x) => /^(1|41|81)-/.test(x)).map((x) => x.split('-')[0]), ['1', '41', '81'], 'the previews were made 40 pages at a time, numbered correctly');
  await exams.ensureLedger(U, ai); const p = await exams.processing(U, ai);
  assert.equal(p.counts.students, 25); assert.equal(p.counts.pages, 100); assert.equal(p.counts.pagesInLedger, 100); assert.ok(p.scripts.every((s) => s.check.issues.some((i) => i.code === 'check_boundary')), 'every cut the AI decided is flagged for a look');
  // A file with its own registration number is one script whatever its length, even past the class-file guess.
  const one = await exams.addSubmissions(U, await newExam('long one'), [{ name: 'REG9.pdf', buffer: await pdfOf(60, { seed: 4 }), mime: 'application/pdf' }], [{ fileName: 'REG9.pdf', candidateId: 'REG9' }]); assert.equal(one.accepted.length, 1); assert.equal(one.accepted[0].pages, 60);
  const forced = await exams.addSubmissions(U, await newExam('whole'), [{ name: 'scan.pdf', buffer: await pdfOf(60, { seed: 5 }), mime: 'application/pdf' }], [], { wholeFile: true }); assert.equal(forced.accepted.length, 1, 'wholeFile keeps a long PDF as one script');
});

test('missing, duplicate and out-of-order pages are found after real reading, and the script says exactly what is wrong', { timeout: 300_000 }, async () => {
  const examId = await newExam('problems'); const add = async (id: string, same?: Record<number, number>) => (await exams.addSubmissions(U, examId, [{ name: `${id}.pdf`, buffer: await pdfOf(6, { same, seed: [...id].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 100000 }), mime: 'application/pdf' }], [{ fileName: `${id}.pdf`, candidateId: id }])).accepted[0];
  const a = await add('GOOD1'); const b = await add('GAP02'); const c = await add('DUP03', { 5: 4 }); const d = await add('ORD04');
  await exams.ensureLedger(U, examId);
  const runOne = async (id: string, printed: (n: number) => number | null) => { reader.printed = printed; reader.reads = []; await exams.startMarking(U, examId, { submissionIds: [id] }); await waitRun(examId); };
  await runOne(a.id, (n) => n); await runOne(b.id, (n) => (n <= 2 ? n : n + 1)); await runOne(c.id, (n) => n); await runOne(d.id, (n) => [1, 3, 2, 4, 5, 6][n - 1]);
  const p = await exams.processing(U, examId); const by = (id: string) => p.scripts.find((s) => s.candidateId === id)!;
  assert.equal(by('GOOD1').check.status, 'complete'); assert.equal(by('GAP02').check.status, 'incomplete'); assert.match(by('GAP02').check.issues.find((i) => i.code === 'missing_page')!.detail, /page 3 is missing/);
  assert.ok(by('DUP03').check.issues.some((i) => i.code === 'duplicate_page' && i.page === 5)); assert.ok(by('ORD04').check.issues.some((i) => i.code === 'out_of_order'));
  assert.deepEqual([p.counts.scriptsComplete, p.counts.scriptsNeedReview], [1, 3]); assert.equal(p.counts.pagesRead, 24, 'all 24 pages were read and none was discarded');
});

test('an interrupted run resumes: pages already read are not read again, marks are not duplicated, and progress is kept', { timeout: 300_000 }, async () => {
  const examId = await newExam('resume'); reader.printed = (n) => n; reader.reads = []; reader.marks = 0; reader.failAt = 7; reader.failOnce = true;
  await exams.addSubmissions(U, examId, [{ name: 'REG5.pdf', buffer: await pdfOf(12, { seed: 77 }), mime: 'application/pdf' }], [{ fileName: 'REG5.pdf', candidateId: 'REG5' }]);
  await exams.ensureLedger(U, examId); await exams.startMarking(U, examId); const stopped = await waitRun(examId);
  assert.equal(stopped.submissions[0].state, 'failed'); let p = await exams.processing(U, examId);
  assert.equal(p.counts.pagesRead, 6, 'the six pages read before the stop are kept'); assert.equal(p.counts.errors, 1); assert.equal(p.canResume, true); assert.equal(p.resumeCount, 1); assert.deepEqual(reader.reads, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(Object.keys(stopped.results).length, 0, 'no half-finished marks were saved');
  reader.reads = []; const resumed = await exams.resumeProcessing(U, examId); assert.equal(resumed.resumed, 1); const done = await waitRun(examId);
  assert.deepEqual(reader.reads, [7, 8, 9, 10, 11, 12], 'only the pages that were not read yet were read');
  p = await exams.processing(U, examId); assert.equal(p.counts.pagesRead, 12); assert.equal(p.counts.scriptsComplete, 1); assert.equal(Object.keys(done.results).length, 1); assert.equal(reader.marks, 2, 'each question was marked once: the stopped run never reached marking, so nothing was marked twice');
  const cached = (await exams.load(U, examId)).pages!.filter((x) => x.cached).map((x) => x.n); assert.deepEqual(cached, [1, 2, 3, 4, 5, 6], 'the ledger records which pages came from the earlier reading');
  await assert.rejects(exams.resumeProcessing(U, examId), (e: any) => e.code === 'NOTHING_TO_RESUME');
});
