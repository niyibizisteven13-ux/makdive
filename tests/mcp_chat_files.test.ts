import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';
import { createExternalMarking } from '../server/services/exams/external.ts';
import { examTools } from '../server/services/mcp/examTools.ts';
import { createMcpHandler } from '../server/services/mcp/protocol.ts';
import { hostAllowed, sniffFile, fetchChatFile, ChatFileError } from '../server/services/mcp/chatFiles.ts';
import type { ExamRecord } from '../server/services/exams/types.ts';

const U = 'lecturer-1';
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(40, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 2)]);
const res = (body: Buffer | string, init: ResponseInit = {}) => new Response(body as any, { status: 200, ...init });

test('files are accepted only from OpenAI\u2019s hosts, over HTTPS, never by address', () => {
  const ok = (u: string) => hostAllowed(new URL(u));
  assert.ok(ok('https://files.oaiusercontent.com/file-abc?sig=1')); assert.ok(ok('https://cdn.openai.com/x'));
  for (const bad of ['http://files.oaiusercontent.com/x', 'https://evil.example/x', 'https://oaiusercontent.com.evil.example/x', 'https://evil-oaiusercontent.com/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://files.oaiusercontent.com:8443/x', 'https://user:pw@files.oaiusercontent.com/x'])
    assert.ok(!ok(bad), bad);
});

test('what a file really is comes from its bytes, not its name', () => {
  assert.equal(sniffFile(PDF)?.ext, 'pdf'); assert.equal(sniffFile(PNG)?.ext, 'png');
  assert.equal(sniffFile(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(sniffFile(Buffer.from('MZ'.repeat(20))), null);
});

test('downloading: a real scan comes back named safely; wrong hosts, wrong types, big files and bad redirects are refused', async () => {
  const hosts = ['oaiusercontent.com'];
  const f = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a/b?x=1', file_name: '../../etc/REG037 scan.pdf' }, { hosts, fetchImpl: (async () => res(PDF)) as any });
  assert.equal(f.mime, 'application/pdf'); assert.equal(f.name, 'REG037 scan.pdf'); assert.equal(f.data.length, PDF.length);
  const named = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a/photo' }, { hosts, fetchImpl: (async () => res(PNG)) as any });
  assert.equal(named.name, 'photo.png');
  const rej = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: any) => e instanceof ChatFileError && e.code === code);
  await rej(fetchChatFile({ download_url: 'https://evil.example/a' }, { hosts, fetchImpl: (async () => res(PDF)) as any }), 'FILE_HOST');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, fetchImpl: (async () => res('<html>nope</html>')) as any }), 'FILE_TYPE');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, maxBytes: 20, fetchImpl: (async () => res(PDF)) as any }), 'FILE_TOO_LARGE');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, fetchImpl: (async () => res('x', { status: 404 })) as any }), 'FILE_UNAVAILABLE');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, fetchImpl: (async () => res('', { status: 302, headers: { location: 'https://169.254.169.254/latest' } })) as any }), 'FILE_HOST');
  const hop = (async (u: URL) => (u.hostname === 'files.oaiusercontent.com' ? res('', { status: 302, headers: { location: 'https://cdn.oaiusercontent.com/real' } }) : res(PDF))) as any;
  assert.equal((await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, fetchImpl: hop })).mime, 'application/pdf', 'a redirect inside the allowed hosts is followed');
});

async function setup(consent: boolean) {
  const store = new OwnedRecordStore<ExamRecord>(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-file-')));
  const rec = await store.create(U, { title: 'Econ', passPercent: 50, questionPaper: null, schemes: [], submissions: [], runs: [], results: {}, resultRevision: 0, audit: [], artifacts: [], ...(consent ? { externalAi: { enabled: true, at: '', by: U } } : {}) } as any);
  const seen: any[] = [];
  const ext = createExternalMarking({ store, documents: { get: async () => null } as any, addScripts: async (u, e, files, mapping) => { seen.push({ u, e, files, mapping }); return { accepted: [{ candidateId: mapping[0]?.candidateId ?? 'REG055', identity: mapping.length ? 'manifest' : 'filename', pages: 3, fileName: files[0].name }], rejected: [] }; } });
  return { ext, id: rec.id, seen };
}
const run = (ext: any, args: unknown, fetchFile: any, userId = U) => createMcpHandler(examTools(ext, { fetchFile }), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'makdive_add_script_file', arguments: args } }, { userId, scopes: new Set(['exams:mark']) }).then((r: any) => { const t = r.body.result?.content?.[0]?.text ?? ''; return { text: t as string, error: !!r.body.result?.isError || !!r.body.error }; });
const fetched = async () => ({ name: 'REG055.pdf', mime: 'application/pdf', data: PDF });

test('the tool tells ChatGPT which input is a file, and saves the paper into the exam with the registration number', async () => {
  const list: any = await createMcpHandler(examTools({} as any), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { userId: U, scopes: new Set(['exams:mark']) });
  const tool = list.body.result.tools.find((t: any) => t.name === 'makdive_add_script_file');
  assert.deepEqual(tool._meta, { 'openai/fileParams': ['file'] }); assert.equal(tool.annotations.readOnlyHint, false);
  assert.ok(tool.inputSchema.properties.file.properties.download_url);
  const { ext, id, seen } = await setup(true);
  const out = await run(ext, { examId: id, file: { download_url: 'https://files.oaiusercontent.com/x', file_id: 'file-1' }, registrationNumber: ' reg055 ' }, fetched);
  assert.ok(!out.error, out.text); const j = JSON.parse(out.text);
  assert.equal(j.added, 1); assert.equal(j.scripts[0].registrationNumber, 'REG055'); assert.ok(!/name/i.test(JSON.stringify(j.scripts[0])), 'no student name');
  assert.equal(seen[0].files[0].name, 'REG055.pdf'); assert.deepEqual(seen[0].mapping, [{ fileName: 'REG055.pdf', candidateId: 'REG055' }]);
});

test('without a registration number the file name or the paper decides; nothing is saved unless the lecturer switched the exam on', async () => {
  const on = await setup(true);
  assert.deepEqual(((await run(on.ext, { examId: on.id, file: { download_url: 'https://files.oaiusercontent.com/x' } }, fetched)).text, on.seen[0].mapping), []);
  const off = await setup(false);
  const refused = await run(off.ext, { examId: off.id, file: { download_url: 'https://files.oaiusercontent.com/x' } }, fetched);
  assert.ok(refused.error); assert.match(refused.text, /not switched on/); assert.equal(off.seen.length, 0);
  const other = await run(on.ext, { examId: on.id, file: { download_url: 'https://files.oaiusercontent.com/x' } }, fetched, 'someone-else');
  assert.ok(other.error, 'another account cannot add papers to this exam'); assert.equal(on.seen.length, 1);
});

test('a download problem is explained to the lecturer instead of failing the chat', async () => {
  const { ext, id, seen } = await setup(true);
  const out = await run(ext, { examId: id, file: { download_url: 'https://evil.example/x' } }, async () => { throw new ChatFileError('FILE_HOST', 'The attached file is not on a host Makdive accepts files from.'); });
  const j = JSON.parse(out.text); assert.equal(j.added, 0); assert.equal(j.code, 'FILE_HOST'); assert.match(j.tell, /upload_link/); assert.equal(seen.length, 0);
});
