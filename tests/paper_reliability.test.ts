process.env.MCP_SHOW_DEADLINE_MS = '300';
import test from 'node:test';
import assert from 'node:assert/strict';
import { singleFlight, withDeadline, withRetry, classify, Timeout, isTransient, shortId } from '../server/services/reliability.ts';
import { createPaperView } from '../server/services/paperView.ts';
import { createMcpHandler } from '../server/services/mcp/protocol.ts';
import { SCOPE_EXAMS_MARK } from '../server/services/mcp/examTools.ts';

const { paperTools } = await import('../server/services/mcp/paperTools.ts'); // after the env above: the deadline is read when the module loads
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('one run per key: concurrent callers share it, and the key is free again afterwards', async () => {
  const flights = new Map<string, Promise<number>>(); let runs = 0; const job = async () => { runs++; await nap(40); return runs; };
  const all = await Promise.all([1, 2, 3, 4, 5].map(() => singleFlight(flights, 'k', job))); assert.deepEqual(all, [1, 1, 1, 1, 1]); assert.equal(runs, 1);
  assert.equal(await singleFlight(flights, 'k', job), 2, 'a later request runs again'); assert.equal(flights.size, 0);
  const failing = () => singleFlight(flights, 'f', async () => { throw new Error('boom'); }); await assert.rejects(failing(), /boom/); await assert.rejects(failing(), /boom/); assert.equal(flights.size, 0, 'a failure does not stick');
});

test('deadline and retries: a slow step is cut off with a named error; only passing failures are retried, with growing waits', async () => {
  await assert.rejects(withDeadline(nap(300), 40, 'Filing'), (e: any) => e instanceof Timeout && /Filing took longer than/.test(e.message)); assert.equal(await withDeadline(Promise.resolve(7), 100, 'x'), 7);
  const waits: number[] = []; let n = 0; const r = await withRetry(async () => { if (++n < 3) throw Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }); return 'ok'; }, { sleep: async (ms) => { waits.push(ms); }, baseMs: 100 });
  assert.equal(r.value, 'ok'); assert.equal(r.retries, 2); assert.equal(waits.length, 2); assert.ok(waits[1] >= 200 && waits[0] >= 100 && waits[1] > waits[0], `exponential: ${waits}`);
  let calls = 0; await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error('gone'), { status: 404, code: 'NOT_FOUND' }); }, { sleep: async () => undefined }), /gone/); assert.equal(calls, 1, 'a missing file is not retried');
  let c2 = 0; await assert.rejects(withRetry(async () => { c2++; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }, { tries: 3, sleep: async () => undefined })); assert.equal(c2, 3, 'gives up after the limit');
  assert.ok(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' }))); assert.ok(!isTransient(Object.assign(new Error('x'), { status: 403 })));
});

test('failures are named: timeout, not found, access denied, storage, generation', () => {
  assert.equal(classify(new Timeout('x', 1000)).kind, 'timeout'); assert.equal(classify(Object.assign(new Error('No page'), { status: 404 })).kind, 'not_found'); assert.equal(classify(Object.assign(new Error('no'), { status: 403 })).kind, 'access_denied');
  assert.equal(classify(Object.assign(new Error('read failed'), { code: 'EIO' })).kind, 'storage'); assert.equal(classify(new Error('could not render the page')).kind, 'generation'); assert.equal(classify(new Error('weird')).kind, 'internal');
  assert.equal(classify(new Timeout('x', 1)).retryable, true); assert.equal(classify(Object.assign(new Error('n'), { status: 404 })).retryable, false);
  assert.match(shortId('2215061920'), /^[0-9a-f]{10}$/); assert.ok(!shortId('2215061920').includes('2215'));
});

// A paper view over stand-in records, to drive every state.
function view(o: { entry?: any; stale?: boolean; syncMs?: number; hasResult?: boolean; storageFails?: boolean } = {}) {
  let syncs = 0; let entry: any = o.entry === undefined ? { entryId: 'E1', examId: 'X', examTitle: 'T', course: null, total: 5, maxTotal: 5, percent: 100, grade: 'A', approval: 'pending', published: false, hasMarked: true, hasOriginal: true, markedStamp: o.stale ? 'old' : 'new', stamp: 's', questions: [{ number: '1', marks: 5, maxMarks: 5 }] } : o.entry;
  const exam: any = { id: 'X', submissions: [{ id: 'S1', candidateId: 'REG1' }], results: o.hasResult === false ? {} : { S1: { questions: [] } }, artifacts: [{ status: 'ready', candidatePdfStamps: { S1: 'new' } }], pages: [] };
  const v = createPaperView({ secret: 's'.repeat(32), baseUrl: () => 'https://x', syncDeadlineMs: 120, exams: { get: async () => exam } as any,
    records: { student: async () => { if (o.storageFails) throw Object.assign(new Error('read EIO'), { code: 'EIO' }); return entry ? { registrationNumber: 'REG1', entries: [entry] } : null; }, pageCountOf: async () => 3, pageImage: async () => ({ data: Buffer.alloc(1) }) } as any,
    sync: async () => { syncs++; await nap(o.syncMs ?? 30); if (entry) entry = { ...entry, markedStamp: 'new' }; } });
  return { pv: v, syncs: () => syncs };
}

test('a stale filed copy is brought up to date once, however many windows ask at the same time', async () => {
  const { pv, syncs } = view({ stale: true }); const r = await Promise.all([1, 2, 3, 4, 5, 6].map(() => pv.show('u', 'X', 'REG1')));
  assert.ok(r.every((x) => x.ready && x.state === 'ready' && x.version === 'new' && x.markedPages === 3 && !x.updating), JSON.stringify(r[0])); assert.equal(syncs(), 1, 'one filing, not six');
  assert.equal(new Set(r.map((x) => x.requestId)).size, 6, 'every request has its own id for the logs'); assert.equal((await pv.show('u', 'X', 'REG1')).ready, true); assert.equal(syncs(), 1, 'an up-to-date copy is not filed again');
});

test('when filing is slow the lecturer still gets an answer within the deadline, and is told it may be the previous drawing', async () => {
  const { pv } = view({ stale: true, syncMs: 2000 }); const t0 = Date.now(); const r = await pv.show('u', 'X', 'REG1'); assert.ok(Date.now() - t0 < 1000, 'did not wait for the slow filing'); assert.equal(r.ready, true); assert.equal(r.updating, true); assert.equal(r.version, 'old');
});

test('clear states instead of a generic failure', async () => {
  const none = await view({ entry: null, hasResult: true }).pv.show('u', 'X', 'REG1'); assert.equal(none.ready, false); assert.equal(none.state, 'generating'); assert.equal(none.retryable, true); assert.match(none.message!, /safe/);
  const unmarked = await view({ entry: null, hasResult: false }).pv.show('u', 'X', 'REG1'); assert.equal(unmarked.state, 'not_saved'); assert.match(unmarked.message!, /no marks yet/);
  const drawing = await view({ entry: { hasMarked: false, markedStamp: null, questions: [] } }).pv.show('u', 'X', 'REG1'); assert.equal(drawing.state, 'generating'); assert.ok(drawing.retryAfterSeconds! > 0);
  const nobody = await view().pv.show('u', 'X', 'NOBODY'); assert.equal(nobody.state, 'not_found'); assert.equal(nobody.retryable, false); assert.match(nobody.message!, /No paper for NOBODY/);
  const storage = await view({ storageFails: true }).pv.show('u', 'X', 'REG1'); assert.equal(storage.ready, false); assert.equal(storage.state, 'generating', 'a failed read of the record looks like "not filed yet" and is retried safely');
});

test('the tool answers inside its own deadline with a retryable state, never a hang, and never says ready when it is not', async () => {
  const slow = { show: async () => { await nap(3000); return { ready: true } as any; } } as any;
  const h = createMcpHandler(paperTools({ paperView: slow, adjust: (async () => undefined) as any, rebuild: (async () => undefined) as any }), { name: 'm', version: 't' }); const who = { userId: 'u', scopes: new Set([SCOPE_EXAMS_MARK]) };
  const t0 = Date.now(); const r = (await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'makdive_show_marked_paper', arguments: { examId: 'X', registrationNumber: 'REG1' } } }, who) as any).body.result;
  assert.ok(Date.now() - t0 < 1500); assert.equal(r.structuredContent.ready, false); assert.equal(r.structuredContent.state, 'timeout'); assert.equal(r.structuredContent.retryable, true); assert.match(r.content[0].text, /safe to ask again/); assert.ok(!/Showing the marked paper/.test(r.content[0].text));
});
