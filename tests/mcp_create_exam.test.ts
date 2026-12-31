import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';
import { createExternalMarking } from '../server/services/exams/external.ts';
import { examTools } from '../server/services/mcp/examTools.ts';
import { createMcpHandler } from '../server/services/mcp/protocol.ts';
import { validateScheme } from '../server/services/exams/scheme.ts';
import type { ExamRecord } from '../server/services/exams/types.ts';

const U = 'lecturer-1';
function setup() {
  const store = new OwnedRecordStore<ExamRecord>(fs.mkdtempSync(path.join(os.tmpdir(), 'create-exam-')));
  const saved: any[] = [];
  const ext = createExternalMarking({
    store, documents: { get: async () => null } as any, reviewUrl: (id) => `https://example.test/exams/${id}`,
    createExam: async (u, input) => { const e = await store.create(u, { title: input.title, ...(input.course ? { course: input.course } : {}), passPercent: input.passPercent ?? 50, questionPaper: null, schemes: [], submissions: [], runs: [], results: {}, resultRevision: 0, audit: [], artifacts: [] } as any); return { id: e.id, title: e.title, passPercent: e.passPercent }; },
    setScheme: async (u, id, scheme) => {
      const v = validateScheme(scheme); saved.push(scheme);
      const sv = { version: (saved.length), status: v.errors.length ? 'invalid' : 'needs_confirmation', scheme: v.scheme, errors: v.errors, warnings: v.warnings, source: { kind: 'json', fileIds: [] } } as any;
      await store.update(id, u, (e) => { e.schemes.push(sv); }); return { version: sv.version, status: sv.status, errors: v.errors, warnings: v.warnings };
    },
    confirmScheme: async (u, id) => { let out: any; await store.update(id, u, (e) => { const sv = e.schemes[e.schemes.length - 1]; if (sv.status === 'invalid') throw new Error('invalid'); sv.status = 'confirmed'; out = sv; }); return { version: out.version, status: out.status }; },
  });
  return { store, ext, saved };
}
const call = (ext: any, name: string, args: unknown, userId = U) => createMcpHandler(examTools(ext), { name: 't', version: '1' })({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { userId, scopes: new Set(['exams:mark']) }).then((r: any) => { const t = r.body.result?.content?.[0]?.text ?? ''; return { text: t as string, error: !!r.body.result?.isError || !!r.body.error, json: () => JSON.parse(t) }; });
const SCHEME = { examId: '', questions: [{ number: '1', text: 'Find B inverse', maxMarks: 5, criteria: [{ description: 'Eigenvalue equation', marks: 1 }, { description: 'Invertibility condition', marks: 1 }, { description: 'Computes the inverse', marks: 3 }] }, { number: '2', maxMarks: 4 }] };

test('with no exams, the AI is told it can create one', async () => {
  const { ext } = setup(); const r = (await call(ext, 'makdive_list_exams', {})).json();
  assert.deepEqual(r.exams, []); assert.match(r.tell, /makdive_create_exam/);
});

test('the AI creates an exam by itself, with AI marking already on, and it appears in the list', async () => {
  const { ext, store } = setup();
  const made = (await call(ext, 'makdive_create_exam', { title: 'Linear algebra quiz', course: 'MATH 210', passPercent: 40 })).json();
  assert.equal(made.passMark, 40); assert.equal(made.aiMarking, 'on'); assert.match(made.tell, /makdive_set_marking_scheme/);
  const rec = await store.get(made.examId, U); assert.equal(rec?.externalAi?.enabled, true); assert.equal((rec as any).course, 'MATH 210');
  const list = (await call(ext, 'makdive_list_exams', {})).json(); assert.equal(list.exams.length, 1); assert.equal(list.exams[0].externalAiAllowed, true); assert.equal(list.tell, undefined);
});

test('a marking scheme is written from the lecturer\u2019s words as a draft; a question with no criteria gets one and a warning; nothing is invented', async () => {
  const { ext, saved } = setup(); const { examId } = (await call(ext, 'makdive_create_exam', { title: 'Quiz' })).json();
  const out = (await call(ext, 'makdive_set_marking_scheme', { ...SCHEME, examId })).json();
  assert.equal(out.status, 'needs_confirmation'); assert.equal(out.totalMarks, 9); assert.deepEqual(out.errors, []);
  assert.ok(out.warnings.some((w: string) => /Question 2.*one criterion/.test(w))); assert.match(out.tell, /DRAFT/); assert.match(out.reviewUrl, /exams\//);
  assert.deepEqual(saved[0].questions.map((q: any) => [q.id, q.number, q.maxMarks, q.criteria.reduce((a: number, c: any) => a + c.marks, 0)]), [['q1', '1', 5, 5], ['q2', '2', 4, 4]]);
});

test('criteria that do not add up are reported, not saved as good', async () => {
  const { ext } = setup(); const { examId } = (await call(ext, 'makdive_create_exam', { title: 'Quiz' })).json();
  const bad = (await call(ext, 'makdive_set_marking_scheme', { examId, questions: [{ number: '1', maxMarks: 5, criteria: [{ description: 'a', marks: 1 }, { description: 'b', marks: 1 }] }] })).json();
  assert.equal(bad.status, 'invalid'); assert.match(bad.errors.join(' '), /add up to 2, but the question is worth 5/); assert.match(bad.tell, /problems/);
});

test('confirming needs the lecturer\u2019s yes (a literal true), works only on an exam AI marking is on for, and then the scheme is ready', async () => {
  const { ext, store } = setup(); const { examId } = (await call(ext, 'makdive_create_exam', { title: 'Quiz' })).json();
  await call(ext, 'makdive_set_marking_scheme', { ...SCHEME, examId });
  assert.ok((await call(ext, 'makdive_confirm_marking_scheme', { examId })).error, 'no approval flag');
  assert.ok((await call(ext, 'makdive_confirm_marking_scheme', { examId, lecturerApproved: false })).error, 'a false flag is refused');
  const ok = (await call(ext, 'makdive_confirm_marking_scheme', { examId, lecturerApproved: true })).json();
  assert.equal(ok.status, 'confirmed'); assert.equal(ok.readyToMark, true); assert.deepEqual(ok.problems, []); assert.match(ok.tell, /makdive_add_script_files/);
  await store.update(examId, U, (e) => { e.externalAi = { enabled: false, at: '', by: U }; });
  assert.match((await call(ext, 'makdive_confirm_marking_scheme', { examId, lecturerApproved: true })).text, /not switched on/);
});

test('a scheme in use cannot be replaced from the chat, and another account cannot touch the exam', async () => {
  const { ext, store } = setup(); const { examId } = (await call(ext, 'makdive_create_exam', { title: 'Quiz' })).json();
  assert.ok((await call(ext, 'makdive_set_marking_scheme', { ...SCHEME, examId }, 'someone-else')).error);
  assert.ok((await call(ext, 'makdive_confirm_marking_scheme', { examId, lecturerApproved: true }, 'someone-else')).error);
  await store.update(examId, U, (e) => { e.results = { s1: { submissionId: 's1' } as any }; });
  assert.match((await call(ext, 'makdive_set_marking_scheme', { ...SCHEME, examId })).text, /already has marks/);
});

test('there is no tool that releases marks: approving stays with the lecturer in Makdive', () => {
  const names = examTools({} as any).map((t) => t.name);
  assert.ok(!names.some((n) => /release|approve/.test(n)), names.join(', '));
  assert.ok(names.includes('makdive_create_exam') && names.includes('makdive_set_marking_scheme') && names.includes('makdive_confirm_marking_scheme') && names.includes('makdive_add_script_files'));
});
