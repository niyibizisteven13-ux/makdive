import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

// The real Makdive services (exam service, file store, records), every store in a temporary folder. Only ChatGPT's download is simulated.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-att-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40);

const { externalMarking, examStore, examService, records } = await import('../server/runtime.ts') as any;
const { fileStore } = await import('../server/ai.ts') as any;
const { examTools } = await import('../server/services/mcp/examTools.ts');
const { createMcpHandler } = await import('../server/services/mcp/protocol.ts');
const { fetchChatFile } = await import('../server/services/mcp/chatFiles.ts');

const U = 'lecturer-1';
const jpg = (tag: string) => sharp({ create: { width: 600, height: 800, channels: 3, background: '#fff' } }).composite([{ input: Buffer.from(`<svg width="600" height="800"><text x="40" y="100" font-size="30">${tag}</text></svg>`), top: 0, left: 0 }]).jpeg().toBuffer();
const png = (tag: string) => sharp({ create: { width: 600, height: 800, channels: 3, background: '#fff' } }).composite([{ input: Buffer.from(`<svg width="600" height="800"><text x="40" y="100" font-size="30">${tag}</text></svg>`), top: 0, left: 0 }]).png().toBuffer();
const pdf = async (tag: string, pages = 1) => { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([300, 400]).drawText(`${tag} page ${i + 1}`, { x: 40, y: 300 }); return Buffer.from(await d.save()); };

/** What ChatGPT's file host does: serves bytes at a temporary signed address; the address stops working after it expires. */
function chatgptHost(files: Record<string, Buffer | number>) {
  const hits: string[] = [];
  const fetchImpl = (async (u: URL) => {
    const key = u.pathname.replace(/^\//, ''); hits.push(key);
    const f = files[key];
    if (typeof f === 'number') return new Response('gone', { status: f });
    if (!f) return new Response('no', { status: 404 });
    return new Response(f as any, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  }) as any;
  const fetchFile = (ref: any) => fetchChatFile(ref, { fetchImpl, resolve: async () => ['93.184.216.34'], retries: 0 });
  return { fetchFile, hits };
}
const call = async (fetchFile: any, name: string, args: unknown, userId = U) => {
  const r: any = await createMcpHandler(examTools(externalMarking, { fetchFile }), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { userId, scopes: new Set(['exams:mark']) });
  const t = r.body.result?.content?.[0]?.text ?? ''; let json: any = null; try { json = JSON.parse(t); } catch { /* text */ }
  return { text: t as string, error: !!r.body.result?.isError || !!r.body.error, json, raw: r.body.result };
};
const ref = (n: string, name?: string) => ({ download_url: `https://files.oaiusercontent.com/${n}?sig=abc`, file_id: `file-${n}`, file_name: name ?? n });

async function newExam(fetchFile: any) {
  const made = (await call(fetchFile, 'makdive_create_exam', { title: 'Linear algebra quiz', course: 'MATH 210' })).json;
  await call(fetchFile, 'makdive_set_marking_scheme', { examId: made.examId, questions: [{ number: '1', maxMarks: 5, criteria: [{ description: 'Eigenvalue equation', marks: 1 }, { description: 'Invertibility', marks: 1 }, { description: 'Computes the inverse', marks: 3 }] }] });
  await call(fetchFile, 'makdive_confirm_marking_scheme', { examId: made.examId, lecturerApproved: true });
  return made.examId as string;
}

test('a JPG, a PNG and a PDF attached in ChatGPT are all saved, with their registration numbers, and the real files can be read back', async () => {
  const bytes = { 'a.jpg': await jpg('REG101 answer'), 'b.png': await png('REG102 answer'), 'c.pdf': await pdf('REG103 answer', 2) };
  const { fetchFile, hits } = chatgptHost(bytes);
  const examId = await newExam(fetchFile);
  const out = await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('a.jpg', 'REG101.jpg'), ref('b.png', 'scan 2.png'), ref('c.pdf', 'REG103.pdf')], registrationNumbers: [null, 'reg102', null] });
  assert.ok(!out.error, out.text); assert.equal(out.json.added, 3, out.text); assert.equal(out.json.failed, 0);
  assert.deepEqual(hits.sort(), ['a.jpg', 'b.png', 'c.pdf']);
  const regs = out.json.results.map((r: any) => r.registrationNumber).sort(); assert.deepEqual(regs, ['REG101', 'REG102', 'REG103']);
  // The originals are really in Makdive: the exam holds them and their bytes come back identical.
  const exam = await examStore.get(examId, U); assert.equal(exam.submissions.length, 3);
  // A photo is scanned on the way in (the script is the scanned page); the photo as attached is kept beside it, with its own type.
  const mimes: Record<string, string> = Object.fromEntries(await Promise.all(exam.submissions.map(async (s: any) => [s.candidateId, s.scan ? (await fileStore.read(s.scan.pages[0].originalFileId, U)).meta.mime : s.mime])));
  assert.deepEqual(mimes, { REG101: 'image/jpeg', REG102: 'image/png', REG103: 'application/pdf' });
  for (const s of exam.submissions) {
    const stored = await fileStore.read(s.scan ? s.scan.pages[0].originalFileId : s.fileId, U); const want = Object.values(bytes).find((b) => Buffer.compare(b, stored.data) === 0);
    assert.ok(want, `${s.candidateId}: the stored file is byte-for-byte what ChatGPT sent`);
  }
  assert.equal(exam.submissions.find((s: any) => s.candidateId === 'REG103').pages, 2);
  // Another lecturer sees none of it.
  await assert.rejects(examStore.get(examId, 'lecturer-2').then((e: any) => { if (!e) throw new Error('not found'); }));
  assert.ok((await call(fetchFile, 'makdive_next_scripts', { examId }, 'lecturer-2')).error);
});

test('the saved papers go on to marking: pages can be read, marks are saved as proposals', async () => {
  const { fetchFile } = chatgptHost({ 'a.jpg': await jpg('REG201 answer'), 'c.pdf': await pdf('REG202 answer') });
  const examId = await newExam(fetchFile);
  await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('a.jpg', 'REG201.jpg'), ref('c.pdf', 'REG202.pdf')] });
  const next = await call(fetchFile, 'makdive_next_scripts', { examId }); assert.ok(!next.error, next.text);
  assert.deepEqual(next.json.scripts.map((s: any) => s.registrationNumber).sort(), ['REG201', 'REG202']);
  const page = await call(fetchFile, 'makdive_get_script_page', { examId, registrationNumber: 'REG201', page: 1 });
  assert.ok(!page.error, page.text); assert.ok(page.raw.content.some((c: any) => c.type === 'image' && c.data.length > 200), 'the scanned page image is returned for reading');
  const marks = { questionId: '1', answerFound: true, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'Wrote the eigenvalue equation' }, { criterionId: 'c2', awardedMarks: 0, reason: 'No invertibility condition' }, { criterionId: 'c3', awardedMarks: 1, reason: 'Method started, not finished' }], feedback: 'Good start; finish the inverse.' };
  const saved = await call(fetchFile, 'makdive_propose_marks', { examId, registrationNumber: 'REG201', questions: [marks], claimedTotal: 2 });
  assert.ok(!saved.error, saved.text); assert.equal(saved.json.total, 2); assert.match(saved.json.status, /proposed/);
  const exam = await examStore.get(examId, U); const sub = exam.submissions.find((s: any) => s.candidateId === 'REG201');
  assert.equal(exam.results[sub.id].questions[0].ai.awardedMarks, 2);
  assert.ok(!exam.results[sub.id].released, 'nothing is released: the lecturer approves in Makdive');
});

test('a retry is safe: the same paper twice is saved once and is not reported as a failure', async () => {
  const { fetchFile } = chatgptHost({ 'a.jpg': await jpg('REG301 answer') });
  const examId = await newExam(fetchFile);
  const first = await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('a.jpg', 'REG301.jpg')] }); assert.equal(first.json.added, 1);
  const again = await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('a.jpg', 'REG301.jpg')] });
  assert.equal(again.json.added, 0); assert.equal(again.json.alreadySaved, 1); assert.equal(again.json.failed, 0); assert.match(again.json.tell, /already saved/);
  assert.equal((await examStore.get(examId, U)).submissions.length, 1);
});

test('failures are named, never hidden: expired link, unsupported file, oversize, unknown exam, no exam rights, and the good files still save', async () => {
  const { fetchFile } = chatgptHost({ 'ok.jpg': await jpg('REG401 answer'), 'x.html': Buffer.from('<html><script>alert(1)</script></html>'), 'old.pdf': 410, 'big.pdf': Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 1)]) });
  const examId = await newExam(fetchFile);
  const out = await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('ok.jpg', 'REG401.jpg'), ref('x.html'), ref('old.pdf'), ref('nothing.pdf')] });
  assert.equal(out.json.added, 1); assert.equal(out.json.failed, 3);
  const why = (n: number) => out.json.results.find((r: any) => r.file === n).problem as string;
  assert.match(why(2), /Only PDF, photo/); assert.match(why(3), /expired/); assert.match(why(4), /expired|not allowed/);
  assert.equal((await examStore.get(examId, U)).submissions.length, 1);
  const unknown = await call(fetchFile, 'makdive_add_script_files', { examId: 'nope', files: [ref('ok.jpg')] }); assert.ok(unknown.error || unknown.json?.added === 0, unknown.text); assert.ok(unknown.text.length > 10);
  const noConsent = await examStore.create(U, { title: 'Off', passPercent: 50, questionPaper: null, schemes: [], submissions: [], runs: [], results: {}, resultRevision: 0, audit: [], artifacts: [] });
  assert.match((await call(fetchFile, 'makdive_add_script_files', { examId: noConsent.id, files: [ref('ok.jpg')] })).text, /not switched on/);
});

test('a ChatGPT sandbox path or a numeric/internal address is refused with a clear reason and nothing is fetched', async () => {
  const { fetchFile, hits } = chatgptHost({});
  const examId = await newExam(fetchFile);
  for (const bad of ['sandbox:/mnt/data/REG1.jpg', '/mnt/data/REG1.jpg', 'http://files.oaiusercontent.com/a', 'https://127.0.0.1/a', 'https://169.254.169.254/latest', 'https://localhost/a', 'https://files.oaiusercontent.com:8443/a', 'https://[::1]/a']) {
    const out = await call(fetchFile, 'makdive_add_script_files', { examId, files: [{ download_url: bad }] });
    assert.ok(out.error || (out.json?.added === 0 && out.json?.failed === 1), `${bad}: ${out.text}`);
  }
  assert.equal(hits.length, 0, 'no request left the server for any of them');
  const raw = await fetchChatFile({ download_url: 'sandbox:/mnt/data/REG1.jpg' }).catch((e: any) => e); assert.equal(raw.code, 'FILE_NOT_A_LINK'); assert.match(raw.message, /upload link/);
  const dns = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { resolve: async () => ['10.0.0.7'], fetchImpl: (async () => { throw new Error('must not fetch'); }) as any }).catch((e: any) => e);
  assert.equal(dns.code, 'FILE_HOST'); assert.match(dns.message, /private network/);
  const hop = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { resolve: async (h) => (h === 'evil.example' ? ['127.0.0.1'] : ['93.184.216.34']), fetchImpl: (async (u: URL) => u.hostname === 'files.oaiusercontent.com' ? new Response('', { status: 302, headers: { location: 'https://evil.example/x' } }) : new Response('bad')) as any }).catch((e: any) => e);
  assert.equal(hop.code, 'FILE_HOST', 'a redirect into a private network is refused');
});

test('a host OpenAI uses that we did not list is accepted when it is public HTTPS; strict mode keeps to the list; temporary failures are retried', async () => {
  const resolve = async () => ['93.184.216.34']; const pdfBytes = await pdf('REG501');
  const f = await fetchChatFile({ download_url: 'https://files.some-new-host.example/a', file_name: 'REG501.pdf' }, { resolve, fetchImpl: (async () => new Response(pdfBytes as any)) as any });
  assert.equal(f.mime, 'application/pdf');
  process.env.MCP_FILE_HOSTS_STRICT = 'on';
  try { assert.equal((await fetchChatFile({ download_url: 'https://files.some-new-host.example/a' }, { resolve, fetchImpl: (async () => new Response(pdfBytes as any)) as any }).catch((e: any) => e)).code, 'FILE_HOST'); }
  finally { delete process.env.MCP_FILE_HOSTS_STRICT; }
  let calls = 0;
  const flaky = (async () => (++calls < 3 ? new Response('busy', { status: 503 }) : new Response(pdfBytes as any))) as any;
  assert.equal((await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { resolve, fetchImpl: flaky })).mime, 'application/pdf'); assert.equal(calls, 3);
});

test('storage that fails is never reported as saved', async () => {
  const { fetchFile } = chatgptHost({ 'a.jpg': await jpg('REG601 answer') });
  const examId = await newExam(fetchFile);
  const { createExternalMarking } = await import('../server/services/exams/external.ts');
  const broken = createExternalMarking({ store: examStore, documents: { get: async () => null } as any, fileExists: async () => false,
    addScripts: async (u: string, e: string, files: any[]) => { await examStore.update(e, u, (x: any) => { x.submissions.push({ id: 's', candidateId: 'REG601', fileId: 'missing', fileName: files[0].name, mime: 'image/jpeg', sha256: 'z', pages: 1, uploadedAt: '', state: 'queued', stateAt: '', identity: 'filename' }); }); return { accepted: [{ candidateId: 'REG601', pages: 1, identity: 'filename' }], rejected: [] } as any; } });
  const out: any = await createMcpHandler(examTools(broken, { fetchFile }), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'makdive_add_script_files', arguments: { examId, files: [ref('a.jpg', 'REG601.jpg')] } } }, { userId: U, scopes: new Set(['exams:mark']) });
  const j = JSON.parse(out.body.result.content[0].text); assert.equal(j.added, 0); assert.equal(j.failed, 1); assert.match(j.results[0].problem, /could not be stored/);
});

test('the whole path: attach in ChatGPT, propose marks, build the marked paper, lecturer approves, and the student record holds the original and the marked paper', async () => {
  const original = await jpg('REG701 answer');
  const { fetchFile } = chatgptHost({ 'a.jpg': original });
  const examId = await newExam(fetchFile);
  assert.equal((await call(fetchFile, 'makdive_add_script_files', { examId, files: [ref('a.jpg', 'scan.jpg')], registrationNumbers: ['REG701'] })).json.added, 1);
  const marks = { questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: 1, reason: 'Eigenvalue equation' }, { criterionId: 'c2', awardedMarks: 1, reason: 'Condition' }, { criterionId: 'c3', awardedMarks: 0, reason: 'No inverse' }], feedback: 'Finish the inverse.' };
  assert.ok(!(await call(fetchFile, 'makdive_propose_marks', { examId, registrationNumber: 'REG701', questions: [marks] })).error);
  const fin = await call(fetchFile, 'makdive_finish_marking', { examId }); assert.ok(!fin.error, fin.text); assert.equal(fin.json.started, true);
  // Wait for the export job, then check the marked paper was really built from the stored scan.
  let art: any; for (let i = 0; i < 60; i++) { art = (await examStore.get(examId, U)).artifacts[0]; if (art?.status === 'ready') break; await new Promise((r) => setTimeout(r, 250)); }
  assert.equal(art.status, 'ready'); const sub = (await examStore.get(examId, U)).submissions[0];
  assert.ok(art.candidatePdfs[sub.id], `a marked paper exists: ${JSON.stringify(art.problems)}`);
  const { fileStore } = await import('../server/ai.ts') as any; const markedPdf = (await fileStore.read(art.candidatePdfs[sub.id], U)).data;
  const doc = await PDFDocument.load(markedPdf); assert.ok(doc.getPageCount() >= 2, 'the scan plus a summary page');
  // The lecturer approves in Makdive; only then does the student have a record.
  await assert.rejects(records.student(U, 'REG701'), /No record/);
  await examService.release(U, examId, 'all');
  await records.syncExam(U, examId); // approval saves the record at once; the final marked paper follows when the export is ready, as in the real release route
  const exp = await examService.requestExport(U, examId); assert.ok(exp?.job?.id);
  for (let i = 0; i < 80; i++) { const j = await (await import('../server/ai.ts') as any).fileJobQueue.get(exp.job.id, U); if (j && ['completed', 'failed', 'cancelled'].includes(j.state)) break; await new Promise((r) => setTimeout(r, 250)); }
  await records.syncExam(U, examId);
  const rec = await records.student(U, 'REG701'); const e = rec.entries[0];
  assert.equal(e.total, 2); assert.equal(e.maxTotal, 5); assert.ok(e.hasOriginal && e.hasMarked);
  const kept = await records.paper(U, 'REG701', e.entryId, 'original'); assert.equal(Buffer.compare(kept.data, original), 0, 'the record keeps the exact scan ChatGPT sent');
  const markedPage = await records.pageImage(U, 'REG701', e.entryId, 'marked', 1); assert.equal(markedPage.data[0], 0xff, 'and the marked paper shows as a page image');
});
