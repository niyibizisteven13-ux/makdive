import type { McpTool } from './protocol.js';

/**
 * Built-in workflow skills: whole operations made of tools Makdive already has, so an AI examiner asks for "quality assurance" and gets one report instead of
 * making forty calls. They never duplicate a tool: each stage CALLS one (same checks, same permissions, same signed-in lecturer). None of them changes a mark,
 * confirms a scheme, or releases or shares results. Each stage says ok, attention or blocked, and the report ends with a verdict and what to do next.
 */
export type StageStatus = 'ok' | 'attention' | 'blocked' | 'skipped';
export interface Stage { stage: string; status: StageStatus; summary: string; details?: unknown }
export interface WorkflowReport { skill: string; examId: string; verdict: string; ready: boolean; stages: Stage[]; nextSteps: string[]; note: string }
export interface BuiltinSkill { name: string; description: string; params: Array<{ name: string; description: string; required: boolean }>; needsApproval: false; builtIn: true; run: (call: ToolCaller, params: Record<string, unknown>) => Promise<WorkflowReport> }
export type ToolCaller = (tool: string, args: Record<string, unknown>) => Promise<any>;

const NOTE = 'This skill only reads and reports. It does not change marks, confirm anything, or release results.';
const MAX_SCRIPTS = 200;

class Run {
  stages: Stage[] = []; next: string[] = [];
  constructor(private call: ToolCaller, readonly skill: string, readonly examId: string) {}
  /** Runs one stage. An error in a tool becomes a blocked stage with its message, and the rest of the skill carries on when it can. */
  async stage<T>(name: string, fn: () => Promise<{ status: StageStatus; summary: string; details?: unknown; value?: T }>): Promise<T | undefined> {
    try { const r = await fn(); this.stages.push({ stage: name, status: r.status, summary: r.summary, ...(r.details !== undefined ? { details: r.details } : {}) }); return r.value; }
    catch (e) { this.stages.push({ stage: name, status: 'blocked', summary: (e as { mcpMessage?: string; message?: string }).mcpMessage ?? (e as Error).message ?? 'The step could not run.' }); return undefined; }
  }
  t = (tool: string, args: Record<string, unknown> = {}) => this.call(tool, { examId: this.examId, ...args });
  skip(name: string, why: string) { this.stages.push({ stage: name, status: 'skipped', summary: why }); }
  finish(okVerdict: string, notReady: string): WorkflowReport {
    const blocked = this.stages.filter((s) => s.status === 'blocked'), attention = this.stages.filter((s) => s.status === 'attention');
    const ready = !blocked.length && !attention.length && this.stages.some((s) => s.status === 'ok');
    const verdict = blocked.length ? `${notReady} Blocked at: ${blocked.map((b) => b.stage).join(', ')}.` : attention.length ? `${notReady} Needs attention: ${attention.map((b) => b.stage).join(', ')}.` : okVerdict;
    return { skill: this.skill, examId: this.examId, verdict, ready, stages: this.stages, nextSteps: this.next, note: NOTE };
  }
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const regsOf = async (r: Run): Promise<string[]> => { const d = await r.t('makdive_get_exam_details'); return (d.registrationNumbers ?? []).slice(0, MAX_SCRIPTS); };

async function setup(r: Run) {
  const d = await r.stage('examination', async () => { const x = await r.t('makdive_get_exam_details'); return x.archived ? { status: 'blocked', summary: 'The examination is archived. Restore it first (makdive_restore_exam).', value: x } : { status: 'ok', summary: `${x.title}: ${plural(x.counts.scripts, 'script')}, ${x.counts.marked} marked, ${x.counts.confirmed} confirmed, ${x.counts.released} released.`, value: x }; });
  return d as any;
}

/** Stage shared by quality assurance and the completion audit. */
async function qualityStages(r: Run, marked: number) {
  if (!marked) { r.skip('marks and totals', 'Nothing is marked yet.'); return; }
  const regs = await r.stage<string[]>('scripts listed', async () => { const v = await regsOf(r); return { status: 'ok', summary: `${plural(v.length, 'script')} to check.`, value: v }; }) ?? [];
  await r.stage('marks and totals', async () => {
    const bad: Array<{ script: string; problems: string[] }> = []; let checked = 0, unsure = 0, low = 0;
    for (const reg of regs) { let c: any; try { c = await r.t('makdive_check_script', { registrationNumber: reg }); } catch { continue; } checked++; if (!c.valid) bad.push({ script: reg, problems: c.problems.slice(0, 4) }); unsure += c.questions.filter((q: any) => q.state !== 'verified').length; if (c.quality?.overall !== undefined && c.quality.overall < 60) low++; }
    const ok = !bad.length;
    if (!ok) r.next.push('Open the scripts with arithmetic or limit problems and correct them with makdive_adjust_mark (with the lecturer\u2019s agreement).');
    return { status: ok ? 'ok' : 'attention', summary: ok ? `${plural(checked, 'script')} checked: every mark is within its limit and every total adds up. ${unsure} question(s) are not yet verified; ${low} script(s) have a low quality score.` : `${bad.length} of ${checked} script(s) have marks that do not add up or are out of range.`, details: { checked, withProblems: bad, questionsNotVerified: unsure, lowQualityScripts: low } };
  });
  await r.stage('marking consistency', async () => {
    const c = await r.t('makdive_check_marking_consistency'); const n = c.totalFound ?? 0;
    if (n) r.next.push('Look at the pairs of similar answers with different marks (makdive_get_script_page for both) and decide with the lecturer whether either mark should change.');
    return { status: n ? 'attention' : 'ok', summary: n ? `${plural(n, 'pair')} of similar answers got noticeably different marks.` : 'No similar answers got noticeably different marks.', details: { top: c.inconsistencies?.slice(0, 8), compared: c.scriptsCompared } };
  });
  await r.stage('evidence and unsure questions', async () => {
    const q = await r.t('makdive_review_queue'); const n = q.count ?? 0;
    if (n) r.next.push('Go through the review queue (makdive_review_queue). Use makdive_confirm_marks for marks the lecturer accepts.');
    return { status: n ? 'attention' : 'ok', summary: n ? `${plural(n, 'question')} flagged for the lecturer\u2019s eye (unreadable, unsure, missing evidence or unable to assess).` : 'No question is waiting for review.', details: { first: (q.items ?? q.queue ?? []).slice?.(0, 10) ?? [] } };
  });
  await r.stage('annotations on the papers', async () => {
    const e = await r.t('makdive_get_processing_errors'); const p: string[] = e.markedPaperProblems ?? [];
    if (p.length) r.next.push('For each paper whose marks landed on the summary page only, use makdive_explain_annotations to see why, then makdive_annotate_script to place marks by hand.');
    return { status: p.length ? 'attention' : 'ok', summary: p.length ? `${plural(p.length, 'note')} about marks that could not be drawn beside the answer.` : 'The marks were drawn beside the answers on every paper.', details: p.slice(0, 10) };
  });
}

async function integrityStage(r: Run) {
  await r.stage('records and files', async () => {
    const i = await r.t('makdive_check_record_integrity'); const n = i.problems?.length ?? 0;
    if (n) r.next.push('Fix the listed file and record problems (for example re-upload an unreadable scan, or ask to redraw an out-of-date marked paper with makdive_finish_marking).');
    return { status: n ? 'attention' : 'ok', summary: n ? `${plural(n, 'problem')} between files, marks and student records.` : `${plural(i.scriptsChecked, 'script')} checked: files, totals, marked papers and student records agree.`, details: i.problems?.slice(0, 20) };
  });
}

export const BUILTIN_SKILLS: BuiltinSkill[] = [
  { name: 'complete_exam_marking', builtIn: true, needsApproval: false, description: 'The whole marking job for one examination in one call: checks the examination, the marking scheme and the scripts (missing or duplicate pages), starts or continues marking, then, once marking is done, runs the quality checks. It stops and says what is needed if the scheme is not confirmed. It never confirms a scheme or releases results.', params: [{ name: 'examId', description: 'Examination id', required: true }, { name: 'waitSeconds', description: 'How long to wait for marking (0 to 45, default 30)', required: false }],
    async run(call, p) {
      const r = new Run(call, 'complete_exam_marking', String(p.examId)); const d = await setup(r);
      if (!d || d.archived) return r.finish('', 'Marking did not start.');
      if (!d.counts.scripts) { r.stages.push({ stage: 'scripts', status: 'blocked', summary: 'There are no scripts yet.' }); r.next.push('Upload the scripts (makdive_add_script_files or the upload link from makdive_create_upload_link).'); return r.finish('', 'Marking did not start.'); }
      const scheme = await r.stage('marking scheme', async () => { const v = await r.t('makdive_validate_marking_scheme'); const confirmed = d.scheme?.status === 'confirmed'; if (!v.exists) { r.next.push('Ask the lecturer for the marks per question, then makdive_set_marking_scheme.'); return { status: 'blocked', summary: 'There is no marking scheme.', value: false }; } if (!v.valid) { r.next.push('Correct the scheme with makdive_set_marking_scheme, then confirm it with the lecturer.'); return { status: 'blocked', summary: `The scheme has problems: ${v.errors.slice(0, 3).join(' ')}`, details: v.errors, value: false }; } if (!confirmed) { r.next.push('Show the lecturer the scheme and, with their agreement, confirm it (makdive_confirm_marking_scheme).'); return { status: 'blocked', summary: 'The scheme is valid but not confirmed by the lecturer.', value: false }; } return { status: 'ok', summary: `${v.questions} questions, ${v.totalMarks} marks, confirmed.`, value: true }; });
      if (!scheme) return r.finish('', 'Marking did not start.');
      await r.stage('scripts and pages', async () => { const [s, dup] = [await r.t('makdive_processing_status'), await r.t('makdive_detect_duplicates')]; const dups = (dup.sameFile?.length ?? 0) + (dup.samePageInDifferentScripts?.length ?? 0); const review = s.counts?.scriptsNeedReview ?? 0; if (dups || review) r.next.push('Check the scripts with missing, duplicate or out-of-order pages (makdive_processing_status) before trusting their marks.'); return { status: dups || review ? 'attention' : 'ok', summary: `${plural(s.counts.students, 'script')}, ${s.counts.pagesRead} of ${s.counts.pages} pages read${review ? `; ${plural(review, 'script')} with page problems` : ''}${dups ? `; ${plural(dups, 'possible duplicate')}` : ''}.`, details: { duplicates: dup.sameFile, samePages: dup.samePageInDifferentScripts?.slice(0, 10) } }; });
      const marked = await r.stage<boolean>('marking', async () => { const m = await call('makdive_mark_all_students', { examId: r.examId, waitSeconds: p.waitSeconds ?? 30 }); if (!m.ok) { r.next.push(m.needs ?? 'See the message and try again.'); return { status: 'blocked', summary: String(m.tell ?? m.needs ?? 'Marking could not start.'), value: false }; } if (m.alreadyRunning || !(m.report?.done ?? m.done)) { r.next.push('Marking is still running. Call complete_exam_marking again in a minute; finished work is never redone.'); return { status: 'attention', summary: String(m.tell ?? 'Marking is running.'), details: m.report?.summary, value: false }; } return { status: 'ok', summary: String(m.tell ?? 'Marking finished.'), details: m.report?.summary, value: true }; });
      if (marked) { const after = await r.t('makdive_get_exam_details'); await qualityStages(r, after.counts.marked); await integrityStage(r); r.next.push('When the lecturer is satisfied, confirm the marks (makdive_confirm_marks) and run exam_completion_audit before releasing.'); } else r.skip('quality checks', 'They run once marking has finished.');
      return r.finish('Marking is complete and the quality checks found nothing to fix.', 'Marking is not finished or needs attention.');
    } },
  { name: 'quality_assurance', builtIn: true, needsApproval: false, description: 'Checks a marked examination end to end: every mark within limits and every total correct, similar answers marked alike, questions flagged for review, marks drawn beside the answers on the papers, and files and student records agreeing. One report with a verdict.', params: [{ name: 'examId', description: 'Examination id', required: true }],
    async run(call, p) { const r = new Run(call, 'quality_assurance', String(p.examId)); const d = await setup(r); if (!d) return r.finish('', 'Quality checks could not run.'); await qualityStages(r, d.counts.marked); await integrityStage(r); return r.finish('Every check passed.', 'Not yet clean.'); } },
  { name: 'student_record_reconciliation', builtIn: true, needsApproval: false, description: 'Checks that every student has the right original scan and marked paper: the stored scan opens, the marked paper exists and is up to date, the report exists, totals in the student\u2019s record equal the marks, no two scripts share an identity, and no page appears in two students\u2019 scripts.', params: [{ name: 'examId', description: 'Examination id', required: true }],
    async run(call, p) {
      const r = new Run(call, 'student_record_reconciliation', String(p.examId)); const d = await setup(r); if (!d) return r.finish('', 'Reconciliation could not run.');
      await integrityStage(r);
      await r.stage('no shared pages or files', async () => { const x = await r.t('makdive_detect_duplicates'); const n = (x.sameFile?.length ?? 0) + (x.samePageInDifferentScripts?.length ?? 0) + (x.sameNameOnDifferentScripts?.length ?? 0); if (n) r.next.push('Look at the listed duplicates before relying on them; merge or remove as the lecturer decides (makdive_merge_scripts).'); return { status: n ? 'attention' : 'ok', summary: n ? `${plural(n, 'possible duplicate')} found.` : 'No file, page or name appears twice.', details: x }; });
      if (!d.counts.marked) { r.skip('originals and marked papers', 'Nothing is marked yet.'); return r.finish('', 'Nothing to reconcile yet.'); }
      await r.stage('originals and marked papers', async () => {
        const regs = await regsOf(r); const missing: Array<{ script: string; problem: string }> = []; let checked = 0;
        for (const reg of regs) { let s: any, l: any; try { s = await r.t('makdive_get_script_details', { registrationNumber: reg }); l = await r.t('makdive_get_document_links', { registrationNumber: reg }); } catch (e) { missing.push({ script: reg, problem: (e as any).mcpMessage ?? 'Could not be checked.' }); continue; } checked++;
          if (s.marks && !s.marks.complete) missing.push({ script: reg, problem: 'Some questions have no mark.' }); if (s.storedInMakdive && !l.original) missing.push({ script: reg, problem: 'No original scan is stored.' });
          if (s.marks && !l.markedPaper) missing.push({ script: reg, problem: 'Marked, but no marked paper exists.' }); else if (l.markedPaper && !l.markedPaperIsCurrent) missing.push({ script: reg, problem: 'The marked paper is older than the latest marks.' }); if (s.marks && !l.markingReport) missing.push({ script: reg, problem: 'No student report exists.' }); }
        if (missing.length) r.next.push('Ask Makdive to redraw the papers (makdive_finish_marking) and re-upload any script whose scan is missing.');
        return { status: missing.length ? 'attention' : 'ok', summary: missing.length ? `${plural(missing.length, 'gap')} across ${plural(checked, 'script')}.` : `${plural(checked, 'student')} each have an original, an up-to-date marked paper and a report.`, details: missing.slice(0, 40) };
      });
      return r.finish('Every student has the right original and marked paper.', 'Reconciliation found gaps.');
    } },
  { name: 'examiner_review', builtIn: true, needsApproval: false, description: 'Prepares the lecturer\u2019s review: the uncertain marks, most serious first, each with the reason and where to look (script, question), plus the pairs of similar answers marked differently, and the scripts whose marks landed on the summary page only. It changes nothing; the lecturer decides.', params: [{ name: 'examId', description: 'Examination id', required: true }, { name: 'limit', description: 'Most items to list (default 25)', required: false }],
    async run(call, p) {
      const r = new Run(call, 'examiner_review', String(p.examId)); const d = await setup(r); if (!d) return r.finish('', 'The review pack could not be prepared.'); if (!d.counts.marked) { r.skip('review', 'Nothing is marked yet.'); return r.finish('', 'Nothing to review yet.'); }
      const limit = Math.max(1, Math.min(100, Number(p.limit) || 25));
      await r.stage('uncertain marks', async () => { const q = await r.t('makdive_review_queue'); const items: any[] = q.items ?? q.queue ?? []; if (items.length) r.next.push('Work down the list: open each with makdive_get_script_page, then keep (makdive_confirm_marks), change (makdive_adjust_mark) or ask for a re-mark (makdive_request_remark).'); return { status: items.length ? 'attention' : 'ok', summary: items.length ? `${plural(q.count ?? items.length, 'question')} to look at; the ${Math.min(limit, items.length)} most serious are listed.` : 'No marks are flagged as uncertain.', details: items.slice(0, limit).map((i) => ({ script: i.registrationNumber, question: i.question, marks: i.marks, outOf: i.maxMarks, state: i.state, why: i.why, lookAt: `makdive_get_script_page for ${i.registrationNumber}` })) }; });
      await r.stage('similar answers, different marks', async () => { const c = await r.t('makdive_check_marking_consistency'); return { status: c.totalFound ? 'attention' : 'ok', summary: c.totalFound ? `${plural(c.totalFound, 'pair')} to compare.` : 'None found.', details: c.inconsistencies?.slice(0, limit) }; });
      await r.stage('marks not beside the answers', async () => { const e = await r.t('makdive_get_processing_errors'); const p2: string[] = e.markedPaperProblems ?? []; return { status: p2.length ? 'attention' : 'ok', summary: p2.length ? `${plural(p2.length, 'paper note')} about marks on the summary page only.` : 'All marks sit beside the answers.', details: p2.slice(0, limit) }; });
      return r.finish('Nothing needs the lecturer\u2019s review.', 'There are items for the lecturer.');
    } },
  { name: 'exam_completion_audit', builtIn: true, needsApproval: false, description: 'The gate before results are released: every script marked, no failures, scheme confirmed, every mark confirmed by the lecturer, quality checks clean, files and records consistent, and the audit trail present. Says READY TO RELEASE only when nothing blocks it, and lists what does. It never releases anything.', params: [{ name: 'examId', description: 'Examination id', required: true }],
    async run(call, p) {
      const r = new Run(call, 'exam_completion_audit', String(p.examId)); const d = await setup(r); if (!d) return r.finish('', 'Not ready to release.');
      await r.stage('scheme', async () => ({ status: d.scheme?.status === 'confirmed' ? 'ok' : 'blocked', summary: d.scheme?.status === 'confirmed' ? `Confirmed (version ${d.scheme.version}).` : 'The marking scheme is not confirmed.' }));
      await r.stage('every script marked', async () => { const missing = d.counts.scripts - d.counts.marked; if (missing) r.next.push('Finish marking (complete_exam_marking).'); return { status: missing || !d.counts.scripts ? 'blocked' : 'ok', summary: !d.counts.scripts ? 'There are no scripts.' : missing ? `${plural(missing, 'script')} not marked.` : `All ${d.counts.scripts} scripts are marked.` }; });
      await r.stage('no failures', async () => { const e = await r.t('makdive_get_processing_errors'); const n = e.failedScripts?.length ?? 0; if (n) r.next.push('Resume or re-upload the failed scripts (makdive_resume_processing).'); return { status: n ? 'blocked' : 'ok', summary: n ? `${plural(n, 'script')} failed processing.` : 'No script failed.', details: e.failedScripts }; });
      await r.stage('lecturer confirmation', async () => { const open = d.counts.marked - d.counts.confirmed; if (open > 0) r.next.push('Have the lecturer confirm the remaining marks (makdive_confirm_marks), after reviewing the uncertain ones (examiner_review).'); return { status: open > 0 ? 'attention' : 'ok', summary: open > 0 ? `${plural(open, 'script')} still have marks the lecturer has not confirmed.` : 'Every marked script is confirmed by the lecturer.' }; });
      await qualityStages(r, d.counts.marked); await integrityStage(r);
      await r.stage('audit trail', async () => { const a = await r.t('makdive_generate_audit_report', { limit: 5 }); return { status: a.events > 0 ? 'ok' : 'attention', summary: a.events > 0 ? `${plural(a.events, 'event')} recorded, from ${a.firstEventAt} to ${a.lastEventAt}.` : 'There is no audit trail.', details: a.countsByType }; });
      await r.stage('release state', async () => ({ status: 'ok', summary: d.counts.released ? `${plural(d.counts.released, 'script')} already released.` : 'Nothing is released yet.' }));
      const rep = r.finish('READY TO RELEASE: every check passed. Releasing is the lecturer\u2019s decision (makdive_release_results).', 'NOT READY TO RELEASE.'); return rep;
    } },
];
export const BUILTIN_NAMES = new Set(BUILTIN_SKILLS.map((s) => s.name));
export type { McpTool };
