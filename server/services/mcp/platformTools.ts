import { z } from 'zod';
import type { McpTool } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';
import type { Records } from '../records/service.js';
import type { Shares } from '../shares.js';

/**
 * The rest of the platform, for the lecturer's own AI chat. Everything here acts as the signed-in lecturer on that lecturer's own data, exactly like the
 * Makdive screens do, and the same checks apply (marks must fit the scheme, archived exams are read-only, results reach students only when released).
 *
 * Kept deliberately out of reach of the chat: deleting student records, the account and passkey settings, and student names (the AI sees registration
 * numbers only). Anything students can see, or that cannot be quietly undone, is marked as such so the chat app asks the lecturer to confirm first.
 */
export interface PlatformDeps {
  records: Records; shares: Shares;
  confirm: (userId: string, examId: string, reg: string, question?: string) => Promise<{ confirmed: boolean }>;
  release: (userId: string, examId: string, refs: string[] | 'all') => Promise<{ released: string[]; skipped: Array<{ candidateId: string; reason: string }> }>;
  markAll: (userId: string, examId: string) => Promise<{ started: boolean; alreadyRunning?: boolean; reason?: string; report: Record<string, unknown> }>;
  report: (userId: string, examId: string) => Promise<Record<string, any>>;
  preview: (userId: string, examId: string, scripts: string[]) => Promise<{ scripts: Array<{ candidateId: string; pages: number; placeholder: boolean; marked: boolean }>; orderedBy: string; duplicates: unknown[]; blockers: string[]; warnings: string[]; suggestedPrimary: string; order: Array<{ submissionId: string; page: number }> }>;
  merge: (userId: string, examId: string, input: { scripts: string[]; primary?: string; identity?: string }) => Promise<{ mergeId: string; candidateId: string; pages: number; merged: number; excluded: number; note: string }>;
  undoMerge: (userId: string, examId: string, mergeId: string) => Promise<{ mergeId: string; restored: Array<{ candidateId: string; pages: number }> }>;
  setIdentity: (userId: string, examId: string, ref: string, identity: string) => Promise<{ ok: boolean; was: string; now: string; name: string | null; note: string }>;
  setCleanup: (userId: string, examId: string, level: 'off' | 'standard' | 'strong') => Promise<void>;
}
const examId = z.string().min(1).max(100).describe('Examination id from makdive_list_exams');
const reg = z.string().min(1).max(40).describe('Registration number (or the school\u2019s own number)');
const quiet = { 'openai/toolInvocation/invoking': 'Working…', 'openai/toolInvocation/invoked': 'Done' };

const findIn = z.object({ query: z.string().max(60).optional().describe('Part of a registration number. Names cannot be searched from here.') });
const recordIn = z.object({ registrationNumber: reg });
const confirmIn = z.object({ examId, registrationNumber: reg, question: z.string().max(20).optional().describe('One question number, or leave out for the whole paper') });
const releaseIn = z.object({ examId, registrationNumbers: z.array(reg).max(2000).optional(), everyone: z.boolean().optional().describe('true to release every marked paper in the exam'), confirm: z.literal(true).describe('Must be true, and only after the lecturer has clearly said to release these results to students') });
const shareIn = z.object({ examId, registrationNumbers: z.array(reg).max(2000).optional().describe('Leave out for a link for the whole class'), identity: z.enum(['either', 'id', 'name', 'both']).optional(), days: z.number().min(1).max(365).optional(), pin: z.string().max(20).optional().describe('Only if the lecturer asks for a PIN'), showOriginal: z.boolean().optional() });
const revokeIn = z.object({ shareId: z.string().min(1).max(100) });
const listShareIn = z.object({ examId: examId.optional() });
const identityIn = z.object({ examId, paper: z.string().min(1).max(120).describe('The paper\u2019s current label, for example C003, or the name it was saved under'), identity: z.string().min(1).max(120).describe('The real identity: registration, seat or candidate number, or the name as written on the paper') });
const mergeIn = z.object({ examId, scripts: z.array(z.string().min(1).max(120)).min(2).max(60).describe('The labels or identities of the scripts that are ONE student\u2019s pages (for example ["2215061920","C002","C003"]), listed in the order the pages belong'), primary: z.string().max(120).optional().describe('Which one is the student\u2019s real record (the one with the real number). Default: the one that has a real identity.'), identity: z.string().max(120).optional().describe('Correct registration number or name for the merged script, only if the lecturer gave one'), previewOnly: z.boolean().optional().describe('true to only check what would happen') });
const markAllIn = z.object({ examId, waitSeconds: z.number().min(0).max(45).optional().describe('How long to wait for the result before answering (default 30). Small exams finish within it.') });
const undoIn = z.object({ examId, mergeId: z.string().min(1).max(80) });
const cleanIn = z.object({ examId, level: z.enum(['off', 'standard', 'strong']).describe('off: the photo as taken; standard: even light, clearer contrast, standard size; strong: for dim, faint or very low-resolution photos') });

export function platformTools(d: PlatformDeps): McpTool[] {
  return [mk({ name: 'makdive_find_students', title: 'Find students in the records', readOnly: true, input: findIn, meta: quiet, description: 'Lists students in the lecturer\u2019s records by registration number, with their latest exam and result. Registration numbers only: names are never shown to you.' }, async (a: z.infer<typeof findIn>, u) => { const rows = await d.records.search(u, a.query ?? ''); return { students: rows.slice(0, 200).map((r) => ({ registrationNumber: r.registrationNumber, exams: r.exams, lastExam: r.lastExam, lastPercent: r.lastPercent, lastGrade: r.lastGrade })), total: rows.length, note: rows.length > 200 ? 'Showing the first 200; narrow the query.' : undefined }; }),
    mk({ name: 'makdive_student_record', title: 'A student\u2019s record', readOnly: true, input: recordIn, meta: quiet, description: 'One student\u2019s record by registration number: every exam with marks per question, grade, whether it is approved and released, and whether the original scan and marked paper exist. No names.' },
      async (a: z.infer<typeof recordIn>, u) => { const r = await d.records.student(u, a.registrationNumber); return { registrationNumber: r.registrationNumber, average: r.average, entries: r.entries.map((e) => ({ examId: e.examId, exam: e.examTitle, course: e.course, total: e.total, maxTotal: e.maxTotal, percent: e.percent, grade: e.grade, approved: e.approval === 'approved', released: e.published, questions: e.questions.map((q) => ({ number: q.number, marks: q.marks, maxMarks: q.maxMarks })), hasOriginal: e.hasOriginal, hasMarked: e.hasMarked, hasMarkingReport: e.hasReport })) }; }),
    mk({ name: 'makdive_confirm_marks', title: 'Approve marks', readOnly: false, input: confirmIn, meta: quiet, description: 'Approves the marks of one paper (or one question) as the lecturer\u2019s own, when the lecturer says they have checked them. Approving does not show anything to students.' },
      async (a: z.infer<typeof confirmIn>, u) => { await d.confirm(u, a.examId, a.registrationNumber, a.question); return { ok: true, registrationNumber: a.registrationNumber, question: a.question ?? 'all', note: 'Approved. Students cannot see it until the results are released.' }; }),
    mk({ name: 'makdive_release_results', title: 'Release results to students', readOnly: false, destructive: true, input: releaseIn, meta: quiet, description: 'Releases approved marks so students can see them through a share link and in their record. Use ONLY when the lecturer has clearly asked to release these specific results; say how many papers are affected first. Papers with an unmarked question are skipped and listed.' },
      async (a: z.infer<typeof releaseIn>, u) => { if (!a.registrationNumbers?.length && !a.everyone) return { ok: false, error: 'Say which papers (registrationNumbers) or set everyone to true.' }; const r = await d.release(u, a.examId, a.everyone ? 'all' : a.registrationNumbers!); return { ok: true, released: r.released.length, skipped: r.skipped }; }),
    mk({ name: 'makdive_share_results', title: 'Make a link for students', readOnly: false, input: shareIn, meta: quiet, description: 'Makes a link students open to see their own released result and marked paper. They say who they are by number or name; no secret is needed unless a PIN is asked for. Only released results can be seen. Give the lecturer the link to send to the class.' },
      async (a: z.infer<typeof shareIn>, u) => { const s = await d.shares.create(u, { examId: a.examId, students: a.registrationNumbers, identity: a.identity, days: a.days ?? 7, pin: a.pin, show: a.showOriginal ? { original: true } : undefined }); return { link: s.link, scope: s.scope, students: s.students.length || 'whole class', validUntil: s.validUntil, pin: s.pin, id: s.id }; }),
    mk({ name: 'makdive_list_share_links', title: 'List student links', readOnly: true, input: listShareIn, meta: quiet, description: 'The links made for students, with expiry, whether switched off, and how many times each was opened.' },
      async (a: z.infer<typeof listShareIn>, u) => ({ links: (await d.shares.list(u, a.examId)).map((s) => ({ id: s.id, exam: s.examTitle, scope: s.scope, validUntil: s.validUntil, expired: s.expired, revoked: s.revoked, opens: s.opens, lastOpenedAt: s.lastOpenedAt, link: s.link })) })),
    mk({ name: 'makdive_revoke_share_link', title: 'Switch off a student link', readOnly: false, input: revokeIn, meta: quiet, description: 'Switches a student link off immediately. The lecturer can turn it on again in Records.' },
      async (a: z.infer<typeof revokeIn>, u) => { await d.shares.revoke(u, a.shareId); return { ok: true }; }),
    mk({ name: 'makdive_set_student_identity', title: 'Give a paper its identity', readOnly: false, input: identityIn, meta: quiet, description: 'Sets or corrects who a paper belongs to: used for papers first saved under a made-up label (C001, C002 in the order received) because no number or name could be read, or when the lecturer tells you who a paper is. Refuses an identity another paper already has. The marked paper and the student\u2019s record are updated.' },
      async (a: z.infer<typeof identityIn>, u) => { const r = await d.setIdentity(u, a.examId, a.paper, a.identity); return { ...r }; }),
    mk({ name: 'makdive_mark_all_students', title: 'Mark all students', readOnly: false, input: markAllIn, meta: quiet, description: 'THE ONE-COMMAND WORKFLOW. Use it at once, without asking, when the lecturer says "mark this examination", "mark all students", "mark everything" or similar and the papers are in Makdive (attach and save them first with makdive_add_script_files if they are still in the chat). Makdive reads every script, combines the pages that the paper itself proves belong to one student, marks every question with the confirmed scheme, draws the marked papers and files everything in the student records, all by itself. It never approves or releases anything. Calling it again is safe: it reports progress and never marks twice. The answer is a report: stages (received, identified, pages organised, marking, marks saved, marked papers, completed) and the exceptions that need the lecturer. Tell the lecturer the report plainly; call it again to refresh while it is still running.' },
      async (a: z.infer<typeof markAllIn>, u) => {
        const first = await d.markAll(u, a.examId); const limit = Date.now() + (a.waitSeconds ?? 30) * 1000; let rep = first.report as Record<string, any>;
        while (Date.now() < limit && !rep.done && !first.reason) { await new Promise((r) => setTimeout(r, 2000)); rep = await d.report(u, a.examId); }
        const s = rep.stages ?? {};
        return { ok: !first.reason, started: first.started, alreadyRunning: !!first.alreadyRunning, needs: first.reason === 'no_scheme' ? 'A confirmed marking scheme. Ask the lecturer for the marks per question, then makdive_set_marking_scheme and confirm it.' : undefined, state: rep.state, done: rep.done, stages: s, students: rep.students, exceptions: rep.exceptions, merged: rep.merged, summary: rep.summary, error: rep.error,
          tell: rep.error ? `Makdive could not finish on its own: ${rep.error}. If its own marker is unavailable, mark in the chat instead: makdive_next_scripts, then makdive_submit_marks.` : rep.done ? `Done: ${rep.summary?.completed ?? 0} of ${rep.summary?.students ?? 0} students marked${(rep.exceptions?.length ?? 0) ? `, ${rep.exceptions.length} need you (listed)` : ', nothing needs you'}. Approving and releasing are still the lecturer's call.` : 'Still working in the background. Call makdive_mark_all_students again in a moment for the latest report.' };
      }),
    mk({ name: 'makdive_merge_scripts', title: 'Merge pages into one student\u2019s script', readOnly: false, input: mergeIn, meta: quiet, description: 'USE THIS AT ONCE, WITHOUT ASKING, when the pages of ONE student were saved as separate records (for example a numbered record plus C002 and C003 that are its pages 2 and 3). It builds one script in the order you list them, keeps every original file untouched, leaves out a page scanned twice, and can be undone. Different real students are never merged by this tool unless the lecturer said so. It is refused for released results. Afterwards the merged script must be read and marked again as ONE script: call makdive_next_scripts for it, mark questions across all pages, then makdive_submit_marks. Do it all in one go.' },
      async (a: z.infer<typeof mergeIn>, u) => {
        const p = await d.preview(u, a.examId, a.scripts);
        if (a.previewOnly || p.blockers.length) return { ok: !p.blockers.length, merged: false, blockers: p.blockers, warnings: p.warnings, scripts: p.scripts.map((s) => ({ label: s.candidateId, pages: s.pages, madeUpLabel: s.placeholder, hasMarks: s.marked })), pageOrder: p.orderedBy, duplicatePages: p.duplicates.length };
        const primary = a.primary ?? p.scripts.find((s) => s.candidateId.toLowerCase() === (a.scripts.find((x) => !/^C\d{3}$/i.test(x)) ?? '').toLowerCase())?.candidateId ?? a.scripts[0];
        let r: Awaited<ReturnType<typeof d.merge>>;
        try { r = await d.merge(u, a.examId, { scripts: a.scripts, primary, identity: a.identity }); }
        catch (e) { const st = (e as { status?: number }).status; if (typeof st === 'number' && st < 500) return { ok: false, merged: false, error: (e as Error).message, note: 'Nothing was changed. If the lecturer confirms these really are the same student, ask them to do the merge in Makdive (Exams, Merge Scripts).' }; throw e; }
        return { ok: true, merged: true, registrationNumber: r.candidateId, pages: r.pages, scriptsMerged: r.merged, pagesLeftOut: r.excluded, mergeId: r.mergeId, warnings: p.warnings, next: `One script now. Read and mark ${r.candidateId} as a whole: makdive_next_scripts with registrationNumbers ["${r.candidateId}"], then makdive_submit_marks.`, undo: 'The lecturer can undo this with makdive_undo_merge.' };
      }),
    mk({ name: 'makdive_undo_merge', title: 'Undo a merge', readOnly: false, input: undoIn, meta: quiet, description: 'Undoes a merge and restores the separate scripts and their marks. Use only if the lecturer says the merge was wrong. Not possible after results are released.' },
      async (a: z.infer<typeof undoIn>, u) => { try { return { ok: true, ...(await d.undoMerge(u, a.examId, a.mergeId)) }; } catch (e) { const st = (e as { status?: number }).status; if (typeof st === 'number' && st < 500) return { ok: false, error: (e as Error).message }; throw e; } }),
    mk({ name: 'makdive_set_paper_cleanup', title: 'Choose how marked papers are cleaned up', readOnly: false, input: cleanIn, meta: quiet, description: 'Decides how strongly photographed pages are cleaned in the MARKED copy: even lighting, clearer contrast, standard size. Use "strong" when the marked papers look dim, shadowed or soft (check with makdive_show_marked_paper first), "off" to keep the photo as taken. The stored original is never changed. The marked papers are redrawn afterwards (about a minute).' },
      async (a: z.infer<typeof cleanIn>, u) => { await d.setCleanup(u, a.examId, a.level); return { ok: true, level: a.level, note: 'Saved. The marked papers are being redrawn.' }; }),
  ];
}
type Impl<I> = (args: I, userId: string) => Promise<unknown>;
function mk<S extends z.ZodType>(t: Omit<McpTool<S>, 'scope' | 'run'>, impl: Impl<z.infer<S>>): McpTool {
  return { ...t, scope: SCOPE_EXAMS_MARK, async run(args, principal) { return impl(args as z.infer<S>, principal.userId); } } as unknown as McpTool;
}
