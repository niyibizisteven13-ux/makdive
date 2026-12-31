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
const pub = async () => ['93.184.216.34'];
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
  const f = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a/b?x=1', file_name: '../../etc/REG037 scan.pdf' }, { hosts, resolve: pub, fetchImpl: (async () => res(PDF)) as any });
  assert.equal(f.mime, 'application/pdf'); assert.equal(f.name, 'REG037 scan.pdf'); assert.equal(f.data.length, PDF.length);
  const named = await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a/photo' }, { hosts, resolve: pub, fetchImpl: (async () => res(PNG)) as any });
  assert.equal(named.name, 'photo.png');
  const rej = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: any) => e instanceof ChatFileError && e.code === code);
  process.env.MCP_FILE_HOSTS_STRICT = 'on';
  await rej(fetchChatFile({ download_url: 'https://evil.example/a' }, { hosts, resolve: pub, fetchImpl: (async () => res(PDF)) as any }), 'FILE_HOST');
  delete process.env.MCP_FILE_HOSTS_STRICT;
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, resolve: pub, fetchImpl: (async () => res('<html>nope</html>')) as any }), 'FILE_TYPE');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, resolve: pub, maxBytes: 20, fetchImpl: (async () => res(PDF)) as any }), 'FILE_TOO_LARGE');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, resolve: pub, fetchImpl: (async () => res('x', { status: 404 })) as any }), 'FILE_EXPIRED');
  await rej(fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, resolve: pub, fetchImpl: (async () => res('', { status: 302, headers: { location: 'https://169.254.169.254/latest' } })) as any }), 'FILE_HOST');
  const hop = (async (u: URL) => (u.hostname === 'files.oaiusercontent.com' ? res('', { status: 302, headers: { location: 'https://cdn.oaiusercontent.com/real' } }) : res(PDF))) as any;
  assert.equal((await fetchChatFile({ download_url: 'https://files.oaiusercontent.com/a' }, { hosts, resolve: pub, fetchImpl: hop })).mime, 'application/pdf', 'a redirect inside the allowed hosts is followed');
});

async function setup(...consents: boolean[]) {
  const store = new OwnedRecordStore<ExamRecord>(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-file-')));
  const ids: string[] = [];
  for (const [i, consent] of (consents.length ? consents : [true]).entries()) {
    ids.push((await store.create(U, { title: `Exam ${i + 1}`, passPercent: 50, questionPaper: null, schemes: [], submissions: [], runs: [], results: {}, resultRevision: 0, audit: [], artifacts: [], ...(consent ? { externalAi: { enabled: true, at: '', by: U } } : {}) } as any)).id);
  }
  const seen: any[] = []; let n = 54;
  const ext = createExternalMarking({ store, documents: { get: async () => null } as any, addScripts: async (u, e, files, mapping) => { seen.push({ u, e, files, mapping }); const reg = mapping[0]?.candidateId ?? `REG0${++n}`; await store.update(e, u, (x) => { x.submissions.push({ id: reg, candidateId: reg, fileId: `f-${reg}`, fileName: files[0].name, mime: 'application/pdf', sha256: reg, pages: 3, uploadedAt: '', state: 'queued', stateAt: '', identity: 'filename' } as any); }); return { accepted: [{ candidateId: reg, identity: mapping.length ? 'manifest' : 'filename', pages: 3, fileName: files[0].name }], rejected: [] }; } });
  return { ext, ids, id: ids[0], seen };
}
const run = (ext: any, args: unknown, fetchFile: any, userId = U) => createMcpHandler(examTools(ext, { fetchFile }), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'makdive_add_script_files', arguments: args } }, { userId, scopes: new Set(['exams:mark']) }).then((r: any) => { const t = r.body.result?.content?.[0]?.text ?? ''; return { text: t as string, error: !!r.body.result?.isError || !!r.body.error }; });
const fetched = async (ref: any) => ({ name: ref.file_name ?? 'REG055.pdf', mime: 'application/pdf', data: PDF });
const F = (n: string) => ({ download_url: `https://files.oaiusercontent.com/${n}`, file_id: `file_${n}`, file_name: n });

test('the tool tells ChatGPT the inputs are files and to use it at once, and the server says so in its standing instructions', async () => {
  const handler = createMcpHandler(examTools({} as any), { name: 't', version: '1' });
  const list: any = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { userId: U, scopes: new Set(['exams:mark']) });
  const tool = list.body.result.tools.find((t: any) => t.name === 'makdive_add_script_files');
  assert.deepEqual(tool._meta, { 'openai/fileParams': ['files'] }); assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.inputSchema.properties.files.type, 'array'); assert.match(tool.description, /AT ONCE, WITHOUT ASKING/);
  const init: any = await handler({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { userId: U, scopes: new Set(['exams:mark']) });
  assert.match(init.body.result.instructions, /attaches exam papers[\s\S]*TWO calls[\s\S]*makdive_prepare_papers[\s\S]*makdive_submit_marks/);
  const prep = list.body.result.tools.find((t: any) => t.name === 'makdive_prepare_papers'); assert.deepEqual(prep._meta, { 'openai/fileParams': ['files'] }); assert.deepEqual([...prep.inputSchema.properties.files.items.required].sort(), ['download_url', 'file_id']);
  assert.ok(list.body.result.tools.some((t: any) => t.name === 'makdive_submit_marks') && list.body.result.tools.some((t: any) => t.name === 'makdive_add_script_files'), 'the single-step tools stay');
});

test('every attached paper is saved in one call, into the one exam the lecturer switched on, with the registration numbers ChatGPT could read', async () => {
  const { ext, seen } = await setup(true);
  const out = await run(ext, { files: [F('a.pdf'), F('b.pdf'), F('c.pdf')], registrationNumbers: [' reg055 ', null, 'REG057'] }, fetched);
  assert.ok(!out.error, out.text); const j = JSON.parse(out.text);
  assert.equal(j.added, 3); assert.equal(j.failed, 0); assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((x) => x.mapping), [[{ fileName: 'a.pdf', candidateId: 'REG055' }], [], [{ fileName: 'c.pdf', candidateId: 'REG057' }]]);
  assert.ok(!/name"?:\s*"?[A-Z][a-z]+ [A-Z]/.test(JSON.stringify(j.results)), 'no student name in the reply');
});

test('a bad file does not stop the others, and the lecturer is told which one failed', async () => {
  const { ext, seen } = await setup(true);
  const mixed = async (ref: any) => { if (ref.file_name === 'bad.pdf') throw new ChatFileError('FILE_TYPE', 'Only PDF, photo and ZIP files can be added as scripts.'); return fetched(ref); };
  const j = JSON.parse((await run(ext, { files: [F('a.pdf'), F('bad.pdf'), F('c.pdf')] }, mixed)).text);
  assert.equal(j.added, 2); assert.equal(j.failed, 1); assert.equal(seen.length, 2); assert.match(j.results.find((r: any) => r.problem).problem, /Only PDF/); assert.equal(j.results.find((r: any) => r.problem).file, 2);
});

test('without an exam id: one switched-on exam is used; several or none are explained so ChatGPT asks one short question', async () => {
  const several = await setup(true, true, false);
  const choose = JSON.parse((await run(several.ext, { files: [F('a.pdf')] }, fetched)).text);
  assert.equal(choose.added, 0); assert.match(choose.problem, /More than one/); assert.equal(choose.examinations.length, 2); assert.equal(several.seen.length, 0);
  const picked = JSON.parse((await run(several.ext, { examId: several.ids[1], files: [F('a.pdf')] }, fetched)).text); assert.equal(picked.added, 1); assert.equal(several.seen[0].e, several.ids[1]);
  const none = await setup(false);
  const refused = JSON.parse((await run(none.ext, { files: [F('a.pdf')] }, fetched)).text); assert.equal(refused.added, 0); assert.match(refused.problem, /switched on/); assert.equal(none.seen.length, 0);
});

test('an exam that is not switched on refuses papers even when named, and another account cannot add to it', async () => {
  const off = await setup(false);
  const named = await run(off.ext, { examId: off.id, files: [F('a.pdf')] }, fetched);
  const j = JSON.parse(named.text.startsWith('{') ? named.text : '{}'); assert.ok(named.error || (j.results ?? []).every((r: any) => r.problem), named.text); assert.equal(off.seen.length, 0);
  const on = await setup(true);
  const other = await run(on.ext, { examId: on.id, files: [F('a.pdf')] }, fetched, 'someone-else'); assert.ok(other.error || /problem|No such/.test(other.text)); assert.equal(on.seen.length, 0);
});

test('the file input follows OpenAI\u2019s documented file-parameter schema exactly (so the Scan Tools step and ChatGPT accept it)', async () => {
  const handler = createMcpHandler(examTools({} as any), { name: 't', version: '1' });
  const list: any = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { userId: U, scopes: new Set(['exams:mark']) });
  const tool = list.body.result.tools.find((t: any) => t.name === 'makdive_add_script_files');
  assert.deepEqual(tool._meta['openai/fileParams'], ['files']);
  const item = tool.inputSchema.properties.files.items;
  assert.deepEqual(Object.keys(item.properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
  assert.ok(Object.values(item.properties).every((p: any) => p.type === 'string'));
  assert.deepEqual([...item.required].sort(), ['download_url', 'file_id'], 'both download_url and file_id are required; mime_type and file_name are optional');
  assert.equal(item.additionalProperties, false);
});
