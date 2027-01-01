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
const jpg = (n: number, q = 90) => sharp({ create: { width: 640, height: 900, channels: 3, background: { r: 250 - n * 12, g: 248, b: 240 } } }).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><text x="60" y="120" font-size="48" fill="#223">page ${n} writing ${n * 7}</text><rect x="${40 + n * 60}" y="300" width="200" height="120" fill="#446"/></svg>`) }]).jpeg({ quality: q }).toBuffer();
async function threeScripts(title: string) {
  const examId = await newExam(title); const files = [await jpg(1), await jpg(2), await jpg(3)];
  const out = await exams.addSubmissions(U, examId, files.map((b, i) => ({ name: `scan${i + 1}.jpg`, buffer: b, mime: 'image/jpeg' })), [{ fileName: 'scan1.jpg', candidateId: REG, candidateName: 'Test Student' }]);
  assert.equal(out.accepted.length, 3, JSON.stringify(out.rejected)); const e = await exams.load(U, examId); const by = (f: string) => e.submissions.find((s: any) => s.fileName === f)!;
  return { examId, files, ids: [by('scan1.jpg').id, by('scan2.jpg').id, by('scan3.jpg').id] as string[], labels: [by('scan1.jpg').candidateId, by('scan2.jpg').candidateId, by('scan3.jpg').candidateId] };
}

test('preview: three scripts of one student, the real record suggested as primary, nothing blocking', async () => {
  const { examId, ids, labels } = await threeScripts('preview'); assert.equal(labels[0], REG); assert.match(labels[1], /^C\d{3}$/);
  const p = await exams.previewMerge(U, examId, ids); assert.deepEqual(p.blockers, []); assert.equal(p.scripts.length, 3); assert.equal(p.suggestedPrimary, ids[0]); assert.equal(p.order.length, 3); assert.equal(p.orderedBy, 'selection order');
  assert.deepEqual(p.scripts.map((s: any) => [s.pages, s.placeholder]), [[1, false], [1, true], [1, true]]);
  assert.ok((await exams.previewMerge(U, examId, [ids[0], 'nope'])).blockers[0].includes('Not found'));
  assert.ok((await exams.previewMerge(U, examId, [ids[0]])).blockers.some((b: string) => /at least two/.test(b)));
});

test('THE scenario: three single-page records of one student become one record with all three original pages; originals untouched; marked as one script', { timeout: 120_000 }, async () => {
  const { examId, files, ids, labels } = await threeScripts('scenario'); const before = await exams.load(U, examId);
  const m = await exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids }); assert.equal(m.pages, 3); assert.equal(m.candidateId, REG); assert.equal(m.merged, 3);
  const e = await exams.load(U, examId);
  // 1. only one record remains active
  assert.equal(e.submissions.length, 1); const sub = e.submissions[0]; assert.equal(sub.candidateId, REG); assert.equal(sub.candidateName, 'Test Student'); assert.equal(sub.pages, 3); assert.equal(sub.state, 'queued'); assert.equal(e.merges.length, 1);
  // 2. all three original pages are reachable, in order, and a fourth does not exist
  for (const n of [1, 2, 3]) assert.ok((await exams.pageImage(U, examId, REG, n)).length > 1000, `page ${n}`); await assert.rejects(exams.pageImage(U, examId, REG, 4), /does not exist/);
  // 3. no evidence lost: every original file is still stored, byte for byte, and listed as a source of the merged script
  assert.equal(sub.sources.length, 3); assert.deepEqual(sub.sources.map((x: any) => x.mergedPages), [[1], [2], [3]]);
  for (let i = 0; i < 3; i++) { const got = (await fileStore.read(sub.sources[i].fileId, U)).data; assert.ok(got.equals(files[i]), `original ${i + 1} is unchanged`); assert.equal(sub.sources[i].candidateId, labels[i]); assert.equal(sub.sources[i].sha256, before.submissions.find((s: any) => s.id === ids[i]).sha256); }
  const merged = (await fileStore.read(sub.fileId, U)).data; const pdf = await PDFDocument.load(merged); assert.equal(pdf.getPageCount(), 3);
  for (let i = 0; i < 3; i++) assert.ok(merged.includes(files[i]), `photo ${i + 1} is inside the merged file exactly as taken (not recompressed)`);
  // the merge is on the audit trail
  assert.ok(e.audit.some((a: any) => a.type === 'merge' && a.actor === U && a.candidateId === REG)); assert.equal(e.merges[0].by, U);
  // 4. the marker reads the complete script: every page once, questions 1 to 4 across the pages, one total, one result
  reader.reads = []; reader.marks = 0; reader.failAt = null; await exams.startMarking(U, examId); const done = await waitRun(examId);
  assert.ok(['completed', 'completed_with_warnings'].includes(done.submissions[0].state), JSON.stringify(done.submissions[0].error)); assert.deepEqual(reader.reads.sort(), [1, 2, 3]);
  assert.equal(Object.keys(done.results).length, 1); const res = done.results[done.submissions[0].id]; assert.equal(res.candidateId, REG); assert.deepEqual(res.questions.map((q: any) => q.number), ['1', '2', '3', '4']);
  const proc = await exams.processing(U, examId); assert.equal(proc.counts.students, 1); assert.equal(proc.counts.pages, 3); assert.equal(proc.counts.pagesRead, 3); assert.equal(proc.scripts[0].total, 8);
  const pages = (await exams.load(U, examId)).pages.filter((p: any) => p.submissionId === sub.id).sort((a: any, b: any) => a.n - b.n); assert.deepEqual(pages.map((p: any) => p.questions), [['1'], ['2', '3'], ['4']], 'each question is found on its own page of the one script');
  // 5. records: one student record, the original is the full three-page paper, the old records are gone
  await records.syncExam(U, examId); const rec = await records.student(U, REG); assert.equal(rec.entries.length, 1); assert.equal(rec.name, 'Test Student'); assert.equal(rec.entries[0].total, 8); assert.equal(rec.entries[0].hasOriginal, true);
  assert.equal(await records.pageCountOf(U, REG, rec.entries[0].entryId, 'original'), 3);
  for (const l of [labels[1], labels[2]]) await assert.rejects(records.student(U, l), /No record/, `${l} has no record of its own`);
});

test('undo restores the separate scripts, their marks and pages; nothing is lost either way', { timeout: 120_000 }, async () => {
  const { examId, ids, labels } = await threeScripts('undo'); reader.reads = []; await exams.startMarking(U, examId); await waitRun(examId); const marked = await exams.load(U, examId); assert.equal(Object.keys(marked.results).length, 3);
  const m = await exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids }); let e = await exams.load(U, examId);
  assert.equal(Object.keys(e.results).length, 0, 'the merged script starts unmarked'); assert.equal(e.pages.filter((p: any) => ids.includes(p.submissionId)).length, 0); assert.equal(e.merges[0].results[ids[1]].questions.length, marked.results[ids[1]].questions.length, 'the earlier marks are kept in the merge record');
  const list = await exams.listMerges(U, examId); assert.equal(list[0].canUndo, true); assert.deepEqual(list[0].scripts.map((s: any) => s.candidateId), labels);
  await exams.undoMerge(U, examId, m.mergeId); e = await exams.load(U, examId);
  assert.deepEqual(e.submissions.map((s: any) => s.candidateId).sort(), [...labels].sort()); assert.equal(Object.keys(e.results).length, 3); for (const id of ids) assert.equal(e.results[id].questions.length, 4, 'marks restored');
  assert.ok(e.pages.filter((p: any) => ids.includes(p.submissionId)).length >= 3, 'page ledger restored'); assert.ok(e.audit.some((a: any) => a.type === 'unmerge'));
  assert.equal((await exams.listMerges(U, examId))[0].undone, true); await assert.rejects(exams.undoMerge(U, examId, m.mergeId), /already undone/);
  // and the scripts can be merged again
  assert.equal((await exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids })).pages, 3);
});

test('safety: different students, released results, missing pages and identity clashes are all refused, with nothing changed', async () => {
  const { examId, ids } = await threeScripts('safety'); const e0 = await exams.load(U, examId);
  // a second real identity among the selection needs an explicit yes
  const two = await newExam('two students'); const f = [await jpg(1), await jpg(2)];
  await exams.addSubmissions(U, two, f.map((b, i) => ({ name: `s${i}.jpg`, buffer: b, mime: 'image/jpeg' })), [{ fileName: 's0.jpg', candidateId: '2200000011' }, { fileName: 's1.jpg', candidateId: '2200000012' }]);
  const t = await exams.load(U, two); const tid = t.submissions.map((s: any) => s.id);
  await assert.rejects(exams.mergeScripts(U, two, { primary: tid[0], scripts: tid }), (x: any) => x.code === 'DIFFERENT_STUDENTS'); assert.equal((await exams.load(U, two)).submissions.length, 2, 'nothing changed');
  assert.equal((await exams.mergeScripts(U, two, { primary: tid[0], scripts: tid, acknowledgeDifferentStudents: true })).pages, 2);
  // pages must all be accounted for
  await assert.rejects(exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids, order: [{ submissionId: ids[0], page: 1 }, { submissionId: ids[1], page: 1 }] }), (x: any) => x.code === 'BAD_PAGE_ORDER');
  await assert.rejects(exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids, order: [{ submissionId: ids[0], page: 1 }, { submissionId: ids[0], page: 1 }, { submissionId: ids[1], page: 1 }, { submissionId: ids[2], page: 1 }] }), (x: any) => x.code === 'BAD_PAGE_ORDER');
  await assert.rejects(exams.mergeScripts(U, examId, { primary: ids[0], scripts: [ids[0], 'missing'] }), (x: any) => x.code === 'UNKNOWN_CANDIDATE'); await assert.rejects(exams.mergeScripts(U, examId, { primary: ids[2], scripts: [ids[0], ids[1]] }), (x: any) => x.code === 'BAD_PRIMARY');
  assert.equal((await exams.load(U, examId)).submissions.length, 3, 'still three after every refusal'); assert.equal((await exams.load(U, examId)).merges ?? undefined, undefined);
  // an identity that belongs to an unselected script is refused
  await assert.rejects(exams.mergeScripts(U, examId, { primary: ids[0], scripts: [ids[0], ids[1]], identity: e0.submissions.find((s: any) => s.id === ids[2]).candidateId }), (x: any) => x.code === 'DUPLICATE_IDENTITY');
  // the lecturer can correct the identity while merging
  const fixed = await exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids, identity: '2200000099' }); assert.equal(fixed.candidateId, '2200000099');
  // released results block a merge and an undo
  const rel = await threeScripts('released'); await exams.startMarking(U, rel.examId); await waitRun(rel.examId); await exams.release(U, rel.examId, [rel.labels[1]]);
  await assert.rejects(exams.mergeScripts(U, rel.examId, { primary: rel.ids[0], scripts: rel.ids }), (x: any) => x.code === 'MERGE_BLOCKED' && /released/.test(x.message));
  // archived exams are read-only
  await exams.archiveExam(U, rel.examId); await assert.rejects(exams.mergeScripts(U, rel.examId, { primary: rel.ids[0], scripts: rel.ids }), (x: any) => x.code === 'ARCHIVED');
  // another lecturer cannot touch it
  await assert.rejects(exams.mergeScripts('someone-else', examId, { primary: ids[0], scripts: ids }), (x: any) => x.status === 404);
  await assert.rejects(exams.previewMerge('someone-else', examId, ids), (x: any) => x.status === 404);
});

test('a page scanned twice is found and left out of the merged script, but kept in the original file', { timeout: 120_000 }, async () => {
  const examId = await newExam('dups'); const a = await jpg(1), b = await jpg(2), dup = await jpg(2, 70);
  await exams.addSubmissions(U, examId, [a, b, dup].map((buf, i) => ({ name: `d${i}.jpg`, buffer: buf, mime: 'image/jpeg' })), [{ fileName: 'd0.jpg', candidateId: '2200000021' }]);
  const e = await exams.load(U, examId); const ids = e.submissions.map((s: any) => s.id); await exams.ensureLedger(U, examId);
  const plan = await exams.previewMerge(U, examId, ids); assert.equal(plan.duplicates.length, 1, 'the second scan of page 2 is spotted'); assert.ok(plan.warnings.some((w: string) => /scanned twice/.test(w)));
  const m = await exams.mergeScripts(U, examId, { primary: ids[0], scripts: ids }); assert.equal(m.pages, 2); assert.equal(m.excluded, 1);
  const after = await exams.load(U, examId); assert.equal(after.merges[0].excluded[0].reason, 'the same sheet scanned twice'); assert.equal(after.submissions[0].sources.length, 3, 'all three files are still listed as sources');
});

test('from the chat: another page with an identity that already exists is added to that script; the merge tool merges at once and can be undone', { timeout: 120_000 }, async () => {
  const rt = await import('../server/runtime.ts') as any; const { createMcpHandler } = await import('../server/services/mcp/protocol.ts'); const { platformTools } = await import('../server/services/mcp/platformTools.ts'); const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
  const V = 'lecturer-chat'; const made = await rt.externalMarking.createExam(V, { title: 'Chat merge' }); const exId = made.examId; await rt.externalMarking.draftScheme(V, exId, { questions: [{ number: '1', maxMarks: 2, criteria: [{ description: 'a', marks: 2 }] }] }); await rt.externalMarking.confirmDraftScheme(V, exId);
  const add = (n: number, who?: string) => jpg(n).then((data) => rt.externalMarking.addScriptFile(V, exId, { name: `p${n}.jpg`, mime: 'image/jpeg', data, registrationNumber: who }));
  assert.equal((await add(1, REG)).added, 1); const second = await add(2, REG); assert.equal(second.added, 1, JSON.stringify(second)); assert.match(second.scripts[0].readFrom, /added to the existing script/); assert.equal(second.scripts[0].pages, 2);
  const third = await add(3, '2200000001'); assert.equal(third.scripts[0].pages, 3); const e1 = await rt.examStore.get(exId, V); assert.equal(e1.submissions.length, 1, 'one script, not three'); assert.equal(e1.submissions[0].sources.length, 3, 'every page file is listed as a source after repeated merges'); assert.deepEqual(e1.submissions[0].sources.map((s: any) => s.mergedPages), [[1], [2], [3]]);
  // separate records, merged by the tool
  const x1 = await add(4, '2200000002'); const c2 = await add(5); const c3 = await add(6); assert.ok(c2.scripts[0].registrationNumber.startsWith('C') && c3.scripts[0].registrationNumber.startsWith('C'));
  const h = createMcpHandler(platformTools(rt.platformDeps), { name: 'm', version: 't' }); const who = { userId: V, scopes: new Set([SCOPE_EXAMS_MARK]) };
  const call = async (name: string, args: object) => { const r = (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, who) as any).body.result; return r.isError ? r : JSON.parse(r.content[0].text); };
  const dry = await call('makdive_merge_scripts', { examId: exId, scripts: ['2200000002', c2.scripts[0].registrationNumber, c3.scripts[0].registrationNumber], previewOnly: true }); assert.equal(dry.merged, false); assert.equal(dry.ok, true); assert.equal((await rt.examStore.get(exId, V)).submissions.length, 4, 'a preview changes nothing');
  const did = await call('makdive_merge_scripts', { examId: exId, scripts: [c3.scripts[0].registrationNumber, '2200000002', c2.scripts[0].registrationNumber] }); assert.equal(did.ok, true, JSON.stringify(did)); assert.equal(did.registrationNumber, '2200000002', 'the real identity is kept'); assert.equal(did.pages, 3); assert.match(did.next, /makdive_next_scripts/);
  assert.equal((await rt.examStore.get(exId, V)).submissions.length, 2);
  const undone = await call('makdive_undo_merge', { examId: exId, mergeId: did.mergeId }); assert.equal(undone.ok, true); assert.equal((await rt.examStore.get(exId, V)).submissions.length, 4);
  const refused = await call('makdive_merge_scripts', { examId: exId, scripts: ['2200000001', '2200000002'] }); assert.equal(refused.merged, false); assert.equal((await rt.examStore.get(exId, V)).submissions.length, 4, 'two different real students are not merged by the tool');
});
