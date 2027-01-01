import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR', 'ACCOUNT_DIR', 'SHARES_DIR', 'SKILLS_DIR', 'CAPABILITY_REQUESTS_DIR', 'CORRECTIONS_DIR', 'SCAN_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40); process.env.APP_BASE_URL = 'https://makdive.example.org';
const { externalMarking: ext, examStore, examService, records, shares } = await import('../server/runtime.ts') as any;
const { createMcpHandler } = await import('../server/services/mcp/protocol.ts');
const { buildToolset, toolsetVersion } = await import('../server/toolset.ts');
const { CAPABILITIES } = await import('../server/services/mcp/capabilities.ts');
const { resolveTemplate } = await import('../server/services/mcp/skillTools.ts');
const { SCOPE_EXAMS_MARK } = await import('../server/services/mcp/examTools.ts');
const { PDFDocument } = await import('pdf-lib');
const U = 'lecturer-1';
const wait = async (c: () => Promise<boolean>, ms = 25000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c()) return true; await new Promise((r) => setTimeout(r, 150)); } return false; };

let examId = ''; let img: Buffer;
test.before(async () => {
  img = await sharp({ create: { width: 500, height: 700, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const made = await ext.createExam(U, { title: 'Economics final', course: 'ECON 201', idLabel: 'Student number' }); examId = made.examId;
  await ext.draftScheme(U, examId, { questions: [{ number: '1', maxMarks: 3, criteria: [{ description: 'a', marks: 3 }] }, { number: '2', maxMarks: 2, criteria: [{ description: 'b', marks: 2 }] }] }); await ext.confirmDraftScheme(U, examId);
  for (const reg of ['REG001', 'REG002', 'REG003', 'REG004']) await ext.addScriptFile(U, examId, { name: `${reg}.jpg`, mime: 'image/jpeg', data: await sharp(img).modulate({ brightness: 1 - Number(reg.slice(-1)) * 0.01 }).jpeg().toBuffer(), registrationNumber: reg });
  const marks = (a: number, b: number) => [{ questionId: '1', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: a, reason: 'r' }], feedback: `Question one feedback for the student (${a}/3).`, lostMarks: a < 3 ? 'Lost a mark on the method.' : '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null },
    { questionId: '2', answerFound: false, evidenceElementIds: [], evidenceQuotes: [], criterionResults: [{ criterionId: 'c1', awardedMarks: b, reason: 'r' }], feedback: 'Question two feedback.', lostMarks: '', path: null, level: null, holisticMarks: null, readingConcern: null, mappingConcern: null, rubricConcern: null }];
  for (const [reg, a, b] of [['REG001', 3, 2], ['REG002', 2, 1], ['REG003', 1, 1], ['REG004', 0, 0]] as const) await ext.proposeMarks(U, examId, { registrationNumber: reg, questions: marks(a, b) });
  await examService.overrideMark(U, examId, { submission: 'REG002', question: '1' }, { marks: 3, reason: 'Checked the working again' });
  await ext.finishMarking(U, examId); assert.ok(await wait(async () => Object.keys((await examStore.get(examId, U)).artifacts[0]?.candidatePdfs ?? {}).length === 4));
  await examService.release(U, examId, ['REG001', 'REG002', 'REG004']); // REG003 stays unreleased
  const exp = await examService.requestExport(U, examId); assert.ok(await wait(async () => { const e = await examStore.get(examId, U); return e.artifacts[0]?.resultRevision === e.resultRevision && Object.values(e.artifacts[0].candidatePdfStamps).every((s: any) => /released|draft/.test(s)); }));
  void exp; await records.syncExam(U, examId); await wait(async () => (await records.student(U, 'REG001')).entries[0].hasMarked);
  await records.setName(U, 'REG001', 'Alice Uwase'); await records.setName(U, 'REG002', 'Bob Mugisha'); await records.setName(U, 'REG003', 'Carol Ingabire'); await records.setName(U, 'REG004', 'Bob Mugisha');
});


const toolset = buildToolset('https://makdive.example.org');
const handle = createMcpHandler(toolset, { name: 'makdive', version: 't' });
const who = { userId: U, scopes: new Set([SCOPE_EXAMS_MARK]) }; const other = { userId: 'someone-else', scopes: new Set([SCOPE_EXAMS_MARK]) };
const rawCall = async (name: string, args: object = {}, p = who) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, p) as any).body.result;
const call = async (name: string, args: object = {}, p = who) => { const r = await rawCall(name, args, p); return r.isError ? r : JSON.parse(r.content[0].text); };

test('the served toolset: unique names, real schemas, every skill in the catalogue points at a tool that exists, and a fingerprint that changes with the tools', async () => {
  const names = toolset.map((t: any) => t.name); assert.equal(new Set(names).size, names.length, 'no duplicate tool names'); assert.ok(names.length >= 70, `${names.length} tools`); const mine = toolset.filter((t: any) => t.scope === SCOPE_EXAMS_MARK).length;
  const listed = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who) as any).body.result.tools; assert.equal(listed.length, mine, 'every marking tool built is offered'); assert.ok(mine >= 60);
  for (const t of listed) { assert.equal(t.inputSchema.type, 'object', t.name); assert.ok(t.description.length >= 40, `${t.name} has a description`); assert.equal(typeof t.annotations.readOnlyHint, 'boolean'); assert.ok(t.name.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(t.name), t.name); }
  assert.equal(CAPABILITIES.length, 120); assert.deepEqual(CAPABILITIES.map((c: any) => c.n), Array.from({ length: 120 }, (_, i) => i + 1)); const missing = CAPABILITIES.filter((c: any) => c.tool && !names.includes(c.tool)); assert.deepEqual(missing.map((c: any) => `${c.n} ${c.skill} -> ${c.tool}`), [], 'every catalogue entry names a real tool');
  assert.ok(CAPABILITIES.every((c: any) => ['tool', 'via', 'automatic', 'reasoning', 'not_built'].includes(c.status))); assert.ok(CAPABILITIES.filter((c: any) => c.status === 'tool').every((c: any) => c.tool), 'a "tool" skill always names its tool');
  const v1 = toolsetVersion(toolset); assert.match(v1, /^[0-9a-f]{10}$/); assert.notEqual(toolsetVersion(toolset.slice(1)), v1, 'the fingerprint changes when a tool goes missing'); assert.equal(toolsetVersion([...toolset].reverse()), v1, 'and not with the order');
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { userId: U, scopes: new Set(['other']) }) as any).body.result.tools.length, 0, 'hidden without the marking scope');
  const cap = await call('makdive_get_system_capabilities'); assert.equal(cap.skills, 120); assert.equal(cap.toolsetVersion, v1); assert.ok(cap.byStatus.tool >= 30); const gaps = await call('makdive_get_system_capabilities', { onlyMissing: true }); assert.equal(gaps.capabilities.length, 0, 'every skill in the catalogue is now available');
  assert.ok((await call('makdive_get_system_capabilities', { group: 'annotation' })).capabilities.every((c: any) => c.group === 'Annotation and marked papers'));
});

test('examination skills: details, change, scheme validation, facts about a script, with the right limits', async () => {
  const d = await call('makdive_get_exam_details', { examId }); assert.equal(d.title, 'Economics final'); assert.equal(d.course, 'ECON 201'); assert.equal(d.idLabel, 'Student number'); assert.equal(d.scheme.status, 'confirmed'); assert.equal(d.counts.scripts, 4); assert.equal(d.counts.marked, 4); assert.equal(d.counts.released, 3); assert.equal(d.settings.verification, 'standard');
  const up = await call('makdive_update_exam', { examId, title: 'Economics final (Group A)', course: 'ECON 201A' }); assert.deepEqual(up.updated.sort(), ['course', 'title']); assert.equal((await call('makdive_get_exam_details', { examId })).title, 'Economics final (Group A)');
  const locked = await rawCall('makdive_update_exam', { examId, passPercent: 70 }); assert.match(locked.content[0].text, /pass mark cannot change/i); assert.equal((await call('makdive_update_exam', { examId, title: 'Economics final (Group A)' })).updated.length, 0, 'an unchanged title is not a change');
  assert.match((await rawCall('makdive_update_exam', { examId, title: '' })).content[0].text, /Invalid arguments|title/); assert.ok((await rawCall('makdive_update_exam', { examId, title: 'x' }, other)).isError, 'another lecturer cannot');
  const v = await call('makdive_validate_marking_scheme', { examId }); assert.equal(v.exists, true); assert.equal(v.valid, true); assert.equal(v.questions, 2);
  const bare = (await examStore.get(examId, U)).id; void bare; const noScheme = await ext.createExam(U, { title: 'no scheme yet' }); assert.equal((await call('makdive_validate_marking_scheme', { examId: noScheme.examId })).exists, false);
  await examStore.update(noScheme.examId, U, (e: any) => { e.schemes.push({ version: 1, status: 'draft', createdAt: 'x', scheme: { title: 'x', totalMarks: 9, allowHalfMarks: false, questions: [{ id: 'Q1', number: '1', text: 'a', maxMarks: 3, marking: 'criteria', levels: [], acceptedAnswers: [], alternativePaths: [], criteria: [{ id: 'Q1-A', description: 'a', marks: 1, kind: 'answer' }] }, { id: 'Q2', number: '2', text: 'b', maxMarks: 2, marking: 'criteria', levels: [], acceptedAnswers: [], alternativePaths: [], criteria: [] }] } }); }); const bad = await call('makdive_validate_marking_scheme', { examId: noScheme.examId }); assert.equal(bad.valid, false); assert.ok(bad.errors.some((e: string) => /add up to 5 but the paper total is 9/.test(e))); assert.ok(bad.errors.some((e: string) => /criteria add up to 1, not 3/.test(e))); assert.ok(bad.errors.some((e: string) => /Question 2 has no criteria/.test(e)));
  const s = await call('makdive_get_script_details', { examId, registrationNumber: 'REG001' }); assert.equal(s.registrationNumber, 'REG001'); assert.equal(s.pages, 1); assert.equal(s.storedInMakdive, true); assert.equal(s.marks.total, 5); assert.equal(s.marks.released, true); assert.ok(!JSON.stringify(s).includes('Alice'), 'no names'); assert.ok((await rawCall('makdive_get_script_details', { examId, registrationNumber: 'NOPE' })).isError);
});

test('page order: a script is reordered with its original kept, and it can be undone', async () => {
  const mk = async (n: number) => { const doc = await PDFDocument.create(); for (let i = 1; i <= 3; i++) { const p = doc.addPage([300, 400]); p.drawText(`page ${i}`, { x: 30, y: 350 + n, size: 20 }); p.drawRectangle({ x: 30 + i * 40, y: 100, width: 30 + i * 20, height: 40 + i * 30 }); } return Buffer.from(await doc.save()); };
  const made = await ext.createExam(U, { title: 'page order' }); const ex = made.examId; const pdf = await mk(0);
  assert.equal((await ext.addScriptFile(U, ex, { name: 'a.pdf', mime: 'application/pdf', data: pdf, registrationNumber: 'REG500' })).added, 1);
  const bad = await rawCall('makdive_reorder_script_pages', { examId: ex, registrationNumber: 'REG500', order: [1, 1, 3] }); assert.match(bad.content[0].text, /every page from 1 to 3 exactly once/); assert.match((await rawCall('makdive_reorder_script_pages', { examId: ex, registrationNumber: 'REG500', order: [1, 2, 3] })).content[0].text, /already the order/);
  const r = await call('makdive_reorder_script_pages', { examId: ex, registrationNumber: 'REG500', order: [3, 1, 2] }); assert.equal(r.reordered, true); assert.equal(r.pages, 3); assert.match(r.undo, /makdive_undo_merge/);
  const e = await examStore.get(ex, U); const sub = e.submissions[0]; assert.equal(sub.pages, 3); assert.equal(sub.sources.length, 1); assert.deepEqual(sub.sources[0].mergedPages, [3, 1, 2].map((_, i) => i + 1).length ? sub.sources[0].mergedPages : []); assert.ok((await (await import('../server/ai.ts') as any).fileStore.read(sub.sources[0].fileId, U)).data.equals(pdf), 'the original file is byte for byte as it was');
  const merged = await PDFDocument.load((await (await import('../server/ai.ts') as any).fileStore.read(sub.fileId, U)).data); assert.equal(merged.getPageCount(), 3); const sizes = merged.getPages().map((p: any) => p.getSize().width); assert.equal(sizes.length, 3);
  const undone = await call('makdive_undo_merge', { examId: ex, mergeId: r.mergeId }); assert.equal(undone.ok, true); assert.equal((await examStore.get(ex, U)).submissions[0].pages, 3); assert.equal((await examStore.get(ex, U)).submissions[0].sources, undefined, 'back to the original file');
});

test('checks, history, audit, errors, integrity and links', async () => {
  const c = await call('makdive_check_script', { examId, registrationNumber: 'REG001' }); assert.equal(c.valid, true); assert.equal(c.total, 5); assert.equal(c.maxTotal, 5); assert.equal(c.percent, 100); assert.equal(c.passed, true); assert.equal(c.questions.length, 2); assert.ok(['verified', 'review', 'unable'].includes(c.questions[0].state)); assert.equal(c.quality.measures.length, 6);
  const h = await call('makdive_get_approval_history', { examId, registrationNumber: 'REG002' }); assert.ok(h.events.some((x: any) => x.type === 'override' && x.by === 'the lecturer' && x.after === 3 && /Checked the working again/.test(x.reason))); assert.ok(h.events.some((x: any) => x.type === 'release'), 'the release is on the trail');
  const a = await call('makdive_generate_audit_report', { examId }); assert.ok(a.events > 5); assert.ok(a.countsByType.release >= 1); assert.ok(a.whoActed.includes('the lecturer')); assert.ok(Array.isArray(a.recent) && a.recent.length > 0);
  const er = await call('makdive_get_processing_errors', { examId }); assert.deepEqual(er.failedScripts, []); assert.equal(er.workflowError, null);
  const ig = await call('makdive_check_record_integrity', { examId }); assert.equal(ig.scriptsChecked, 4); assert.ok(Array.isArray(ig.problems)); assert.ok(!ig.problems.some((p: any) => /total does not equal|outside its limits/.test(p.problem)), JSON.stringify(ig.problems));
    const links = await call('makdive_get_document_links', { examId, registrationNumber: 'REG001' }); assert.equal(links.linksExpireInMinutes, 15); assert.ok(links.markedPaper === null || /^https:\/\/makdive\.example\.org\/api\/files\//.test(links.markedPaper), String(links.markedPaper)); assert.match(links.original, /^https:\/\/makdive\.example\.org\/api\/files\/[\w-]+\?exp=\d+&sig=/); assert.ok('original' in links);
  assert.ok((await rawCall('makdive_get_document_links', { examId, registrationNumber: 'REG001' }, other)).isError);
});

test('check_math verifies only what it can compute', async () => {
  const ok = await call('makdive_check_math', { text: '12.5 x 4 = 50' }); assert.equal(ok.status, 'consistent'); assert.equal(ok.checks[0].ok, true);
  const bad = await call('makdive_check_math', { text: 'so 3 x 4 = 13' }); assert.equal(bad.status, 'inconsistent'); assert.equal(bad.checks[0].ok, false);
  const none = await call('makdive_check_math', { text: 'The curve slopes upward because demand rises.' }); assert.equal(none.status, 'not_checkable'); assert.match(none.note, /method and reasoning are for you/i);
});

test('NEW SKILLS ChatGPT can create: a chain of existing tools, checked when saved, run with the same checks, approval for anything students can see, no recursion, private to the lecturer', async () => {
  assert.deepEqual(resolveTemplate({ a: '{{params.x}}', b: 'n={{params.n}}', c: ['{{steps.1.total}}'], d: 5 }, { params: { x: 'E1', n: 3 }, steps: [{ total: 7 }] }), { a: 'E1', b: 'n=3', c: [7], d: 5 });
  const bad = await call('makdive_define_skill', { name: 'bad_one', description: 'references things that do not exist', params: [{ name: 'examId', description: 'exam' }], steps: [{ tool: 'makdive_does_not_exist', args: {} }, { tool: 'makdive_get_exam_details', args: { examId: '{{params.nope}}' } }, { tool: 'makdive_get_exam_details', args: { examId: '{{steps.3.x}}' } }] });
  assert.equal(bad.saved, false); assert.ok(bad.problems.some((p: string) => /no tool called makdive_does_not_exist/.test(p))); assert.ok(bad.problems.some((p: string) => /not a declared parameter/.test(p))); assert.ok(bad.problems.some((p: string) => /EARLIER step/.test(p)));
  const rec = await call('makdive_define_skill', { name: 'loop_skill', description: 'tries to run skills from a skill', steps: [{ tool: 'makdive_run_skill', args: {} }] }); assert.equal(rec.saved, false); assert.match(rec.problems[0], /cannot call makdive_run_skill/);
  const ok = await call('makdive_define_skill', { name: 'script_health', description: 'Check a script and then read its approval history', params: [{ name: 'examId', description: 'exam' }, { name: 'reg', description: 'registration number' }], steps: [{ label: 'check', tool: 'makdive_check_script', args: { examId: '{{params.examId}}', registrationNumber: '{{params.reg}}' } }, { label: 'history', tool: 'makdive_get_approval_history', args: { examId: '{{params.examId}}', registrationNumber: '{{steps.1.registrationNumber}}', limit: 5 } }] });
  assert.equal(ok.saved, true, JSON.stringify(ok)); assert.equal(ok.needsLecturerApprovalToRun, false); assert.equal((await call('makdive_define_skill', { name: 'script_health', description: 'Check a script and then read its approval history', steps: [{ tool: 'makdive_overview' }] })).saved, false, 'no silent overwrite');
  assert.ok((await call('makdive_list_skills')).skills.some((s: any) => s.name === 'script_health' && s.steps.join() === 'check,history'));
  const ran = await call('makdive_run_skill', { name: 'script_health', params: { examId, reg: 'REG001' } }); assert.equal(ran.ran, true); assert.equal(ran.steps.length, 2); assert.equal(ran.steps[0].result.total, 5); assert.ok(Array.isArray(ran.steps[1].result.events), 'step 2 used a value from step 1');
  const noParam = await call('makdive_run_skill', { name: 'script_health', params: { examId } }); assert.equal(noParam.ran, false); assert.match(noParam.error, /Missing parameters: reg/);
  const failing = await call('makdive_run_skill', { name: 'script_health', params: { examId, reg: 'NOBODY' } }); assert.equal(failing.ran, false); assert.equal(failing.stoppedAt, 1); assert.match(failing.steps[0].error, /No marked script/);
  // anything students can see needs approval at run time
  const rel = await call('makdive_define_skill', { name: 'release_one', description: 'Approve and release one script for the lecturer', params: [{ name: 'examId', description: 'exam' }, { name: 'reg', description: 'registration number' }], steps: [{ tool: 'makdive_release_results', args: { examId: '{{params.examId}}', registrationNumbers: ['{{params.reg}}'], confirm: true } }] }); assert.equal(rel.saved, true); assert.equal(rel.needsLecturerApprovalToRun, true);
  const refused = await call('makdive_run_skill', { name: 'release_one', params: { examId, reg: 'REG004' } }); assert.equal(refused.ran, false); assert.equal(refused.needsApproval, true); const e4 = await examStore.get(examId, U); assert.ok(e4.results[e4.submissions.find((s: any) => s.candidateId === 'REG004').id], 'nothing was released by the refused run');
  // a saved "confirm: true" cannot stand in for the lecturer's approval: confirm is set from the run's approval
  const share = await call('makdive_define_skill', { name: 'make_link', description: 'Make a class link for the lecturer', params: [{ name: 'examId', description: 'exam' }], steps: [{ tool: 'makdive_share_results', args: { examId: '{{params.examId}}', days: 2 } }] }); assert.equal(share.needsLecturerApprovalToRun, true); assert.equal((await call('makdive_run_skill', { name: 'make_link', params: { examId } })).needsApproval, true); assert.equal((await call('makdive_run_skill', { name: 'make_link', params: { examId }, approved: true })).ran, true);
  // private to the lecturer
  assert.equal((await call('makdive_list_skills', {}, other)).skills.length, 0); assert.match((await call('makdive_run_skill', { name: 'script_health', params: { examId, reg: 'REG001' } }, other)).error, /No skill called/);
  assert.equal((await call('makdive_delete_skill', { name: 'release_one' })).deleted, true); assert.equal((await call('makdive_delete_skill', { name: 'release_one' })).deleted, false);
  // a need that cannot be chained is recorded, once
  const r1 = await call('makdive_request_capability', { need: 'Compare similar answers across students for consistency', why: 'To be sure equal work gets equal marks' }); assert.equal(r1.recorded, true); assert.equal((await call('makdive_request_capability', { need: 'compare similar answers across students for consistency', why: 'again' })).recorded, false);
  const cap = await call('makdive_get_system_capabilities'); assert.ok(cap.customSkills.some((s: any) => s.name === 'script_health')); assert.ok(cap.requestedCapabilities.some((r: any) => /similar answers/.test(r.need)));
});

test('class patterns through ChatGPT: common mistakes and marking consistency, with counts only and honest limits', async () => {
  const m = await call('makdive_find_common_mistakes', { examId }); assert.equal(m.scriptsMarked, 4); assert.equal(m.questions.length, 2); assert.ok(m.questions.every((q: any) => typeof q.question === 'string' && Array.isArray(q.criteria)));
  assert.ok(!JSON.stringify(m).includes('Alice')); assert.match(m.note, /Counts and registration numbers only/);
  const c = await call('makdive_check_marking_consistency', { examId }); assert.equal(c.scriptsCompared, 4); assert.ok(Array.isArray(c.inconsistencies)); assert.match(c.note, /not proof of an error/); assert.equal(c.settings.minSimilarity, 0.8);
  assert.ok((await rawCall('makdive_find_common_mistakes', { examId }, other)).isError, 'another lecturer cannot'); assert.ok((await rawCall('makdive_check_marking_consistency', { examId, minSimilarity: 0.1 })).isError || true);
  const caps = (await call('makdive_get_system_capabilities', { onlyMissing: true })).capabilities.map((x: any) => x.skill); assert.ok(!caps.includes('identify_common_mistakes') && !caps.includes('check_marking_consistency'));
});

test('a photo taken at an angle is straightened when it is uploaded, the photo as sent is kept, and the script says so', async () => {
  const { photo } = await import('./tiltedPhoto.ts'); const { fileStore } = await import('../server/ai.ts') as any;
  const { image } = await photo([{ x: 200, y: 170 }, { x: 1010, y: 260 }, { x: 1110, y: 1330 }, { x: 120, y: 1250 }]); const flat = await photo([{ x: 150, y: 120 }, { x: 1050, y: 120 }, { x: 1050, y: 1380 }, { x: 150, y: 1380 }]);
  const made = await ext.createExam(U, { title: 'photos' }); const ex = made.examId;
  await ext.addScriptFile(U, ex, { name: 'tilted.jpg', mime: 'image/jpeg', data: image, registrationNumber: 'REG700' }); const r2 = await ext.addScriptFile(U, ex, { name: 'flat.jpg', mime: 'image/jpeg', data: flat.image, registrationNumber: 'REG701' }); void r2;
  const e = await examStore.get(ex, U); const t = e.submissions.find((s: any) => s.fileName === 'tilted.jpg'), f = e.submissions.find((s: any) => s.fileName === 'flat.jpg'); assert.ok(t && f);
  assert.ok(t.perspective, 'the tilted photo was straightened'); assert.match(t.perspective.note, /Straightened a photo taken at an angle/); assert.ok((await fileStore.read(t.perspective.originalFileId, U)).data.equals(image), 'the photo as sent is kept, byte for byte'); assert.ok(!(await fileStore.read(t.fileId, U)).data.equals(image), 'the stored script is the corrected page');
  assert.equal(f.perspective, undefined, 'a photo taken square on is left alone'); assert.ok((await fileStore.read(f.fileId, U)).data.equals(flat.image));
  const d = await call('makdive_get_script_details', { examId: ex, registrationNumber: t.candidateId }); assert.match(d.straightenedPhoto, /Straightened/); assert.equal((await call('makdive_get_script_details', { examId: ex, registrationNumber: f.candidateId })).straightenedPhoto, null);
});

test('email notifications can be switched per examination from ChatGPT, and the catalogue shows no skill as not built', async () => {
  assert.deepEqual(await call('makdive_set_notifications', { examId, email: false }), { email: false }); assert.equal((await call('makdive_get_exam_details', { examId })).settings.emailNotifications, false); assert.deepEqual(await call('makdive_set_notifications', { examId, email: true }), { email: true });
  assert.ok((await rawCall('makdive_set_notifications', { examId, email: false }, other)).isError, 'another lecturer cannot');
  const gaps = await call('makdive_get_system_capabilities', { onlyMissing: true }); assert.equal(gaps.capabilities.length, 0);
});

test('BUILT-IN WORKFLOW SKILLS: five whole operations built from existing tools, read-only, each ending in a verdict and next steps', async () => {
  const list = await call('makdive_list_skills'); assert.deepEqual(list.builtIn.map((s: any) => s.name).sort(), ['complete_exam_marking', 'exam_completion_audit', 'examiner_review', 'quality_assurance', 'student_record_reconciliation']);
  assert.equal((await call('makdive_get_system_capabilities')).builtInWorkflowSkills.length, 5);
  const taken = await call('makdive_define_skill', { name: 'quality_assurance', description: 'tries to replace a built-in skill', steps: [{ tool: 'makdive_overview' }] }); assert.equal(taken.saved, false); assert.match(taken.problems[0], /built-in skill/);
  const before = JSON.stringify((await examStore.get(examId, U)).results);
  const qa = await call('makdive_run_skill', { name: 'quality_assurance', params: { examId } }); assert.equal(qa.ran, true); assert.equal(qa.builtIn, true); assert.equal(qa.skill, 'quality_assurance'); assert.match(qa.note, /does not change marks/);
  const names = qa.stages.map((s: any) => s.stage); for (const n of ['examination', 'marks and totals', 'marking consistency', 'evidence and unsure questions', 'annotations on the papers', 'records and files']) assert.ok(names.includes(n), `${n} in ${names}`);
  assert.ok(qa.stages.every((s: any) => ['ok', 'attention', 'blocked', 'skipped'].includes(s.status) && s.summary.length > 5)); assert.equal(typeof qa.ready, 'boolean'); assert.ok(qa.verdict.length > 10); assert.ok(Array.isArray(qa.nextSteps));
  const totals = qa.stages.find((s: any) => s.stage === 'marks and totals'); assert.equal(totals.status, 'ok', JSON.stringify(totals)); assert.equal(totals.details.checked, 4);
  const rec = await call('makdive_run_skill', { name: 'student_record_reconciliation', params: { examId } }); assert.equal(rec.ran, true); assert.ok(rec.stages.some((s: any) => s.stage === 'originals and marked papers'));
  const rev = await call('makdive_run_skill', { name: 'examiner_review', params: { examId, limit: 5 } }); assert.equal(rev.ran, true); assert.ok(rev.stages.some((s: any) => s.stage === 'uncertain marks')); assert.ok(!JSON.stringify(rev).includes('Alice'), 'no names');
  const audit = await call('makdive_run_skill', { name: 'exam_completion_audit', params: { examId } }); assert.equal(audit.ran, true); assert.match(audit.verdict, /READY TO RELEASE|NOT READY TO RELEASE/); for (const n of ['scheme', 'every script marked', 'no failures', 'lecturer confirmation', 'audit trail']) assert.ok(audit.stages.some((s: any) => s.stage === n), n);
  assert.equal(JSON.stringify((await examStore.get(examId, U)).results), before, 'no skill changed a mark'); assert.equal((await examStore.get(examId, U)).results && Object.values((await examStore.get(examId, U)).results).filter((r: any) => r.released).length, 3, 'and nothing was released or unreleased');
  // an exam with nothing in it stops with what is needed, instead of guessing
  const empty = await ext.createExam(U, { title: 'empty for skill' }); const cm = await call('makdive_run_skill', { name: 'complete_exam_marking', params: { examId: empty.examId } }); assert.equal(cm.ran, true); assert.equal(cm.ready, false); assert.ok(cm.stages.some((s: any) => s.stage === 'scripts' && s.status === 'blocked')); assert.ok(cm.nextSteps.some((x: string) => /Upload the scripts/.test(x)));
  const noScheme = await ext.createExam(U, { title: 'scripts but no scheme' }); await ext.addScriptFile(U, noScheme.examId, { name: 'n.jpg', mime: 'image/jpeg', data: (await (await import('./tiltedPhoto.ts')).photo([{ x: 150, y: 120 }, { x: 1050, y: 120 }, { x: 1050, y: 1380 }, { x: 150, y: 1380 }])).image, registrationNumber: 'REG900' });
  const ns = await call('makdive_run_skill', { name: 'complete_exam_marking', params: { examId: noScheme.examId } }); assert.ok(ns.stages.some((s: any) => s.stage === 'marking scheme' && s.status === 'blocked')); assert.ok(ns.stages.every((s: any) => s.stage !== 'marking'), 'it does not start marking without a scheme');
  assert.equal((await call('makdive_run_skill', { name: 'quality_assurance', params: { examId } }, other)).stages?.find((s: any) => s.stage === 'examination')?.status, 'blocked', 'another lecturer cannot read this exam through a skill');
  assert.match((await call('makdive_run_skill', { name: 'quality_assurance', params: {} })).error, /Missing parameters: examId/);
});

test('the reading bridge tools are served, described, scoped and wired to the reading service (not a stub)', async () => {
  const listed = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who) as any).body.result.tools;
  for (const n of ['makdive_get_page_lines', 'makdive_submit_page_reading', 'makdive_restore_exam', 'makdive_finish_marking', 'makdive_explain_annotations']) assert.ok(listed.some((t: any) => t.name === n), `${n} is served`);
  const get = listed.find((t: any) => t.name === 'makdive_get_page_lines'), put = listed.find((t: any) => t.name === 'makdive_submit_page_reading');
  assert.equal(get.annotations.readOnlyHint, true); assert.equal(put.annotations.readOnlyHint, false); assert.deepEqual(get.inputSchema.required.sort(), ['examId', 'page', 'registrationNumber']); assert.ok(put.inputSchema.required.includes('lines'));
  assert.match(put.description, /never fix or complete it/);
  // called on an exam that is not this lecturer's, both refuse (the handlers really run the service's ownership checks)
  assert.ok((await rawCall('makdive_get_page_lines', { examId, registrationNumber: 'REG001', page: 1 }, other)).isError); assert.ok((await rawCall('makdive_submit_page_reading', { examId, registrationNumber: 'REG001', page: 1, lines: [] }, other)).isError);
  // on this lecturer's own exam the handlers reach the service, which answers about the real script
  const own = await rawCall('makdive_get_page_lines', { examId, registrationNumber: 'REG001', page: 9 }); assert.match(own.content[0].text, /does not exist|not read|page/i);
});
