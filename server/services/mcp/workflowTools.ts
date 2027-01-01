import { z } from 'zod';
import type { McpTool } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';
import type { OwnedRecordStore } from '../storage/ownedRecordStore.js';
import type { ExamRecord } from '../exams/types.js';
import { classReport, overviewOf, reviewQueue } from '../exams/overview.js';

export interface WorkflowDeps { exams: OwnedRecordStore<ExamRecord>; shareCounts: (userId: string) => Promise<Map<string, number>>; appUrl: () => string }
const quiet = { 'openai/toolInvocation/invoking': 'Looking…', 'openai/toolInvocation/invoked': 'Done' };
const examId = z.string().min(1).max(100).describe('Examination id from makdive_overview or makdive_list_exams');
const ovIn = z.object({}); const exIn = z.object({ examId });

/** The tools that let the chat arrange the whole job: see everything, know what is next, find what needs a look, and report. All read-only, numbers only. */
export function workflowTools(d: WorkflowDeps): McpTool[] {
  const mk = (t: Omit<McpTool, 'scope' | 'run' | 'readOnly' | 'meta'>, f: (a: any, u: string) => Promise<unknown>): McpTool => ({ ...t, scope: SCOPE_EXAMS_MARK, readOnly: true, meta: quiet, async run(a, w) { return f(a, w.userId); } } as McpTool);
  return [
    mk({ name: 'makdive_overview', title: 'Everything at a glance', input: ovIn, description: 'START HERE when the request is broad or unclear ("what should I do", "where are we", "catch me up", "what is left"). Shows every active exam with its stage, counts (papers, marked, need a look, approved, released, shared) and the exact next steps in order, worked out by Makdive. Registration numbers only. Use the next steps to plan the work and do them in that order, asking the lecturer only for decisions.',
      }, async (_a, u) => { const shares = await d.shareCounts(u); const list = (await d.exams.list(u, 200)).filter((e) => !e.archivedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); return { exams: list.map((e) => overviewOf(e, shares.get(e.id) ?? 0)), open: `${d.appUrl().replace(/\/$/, '')}/exams`, note: list.length ? undefined : 'No active exams yet. Offer to create one (makdive_create_exam) or to mark papers the lecturer attaches (makdive_prepare_papers).' }; }),
    mk({ name: 'makdive_review_queue', title: 'What needs the lecturer\u2019s eye', input: exIn, description: 'Lists the marked questions in one exam that should be checked, most serious first: unreadable or uncertain answers, missing evidence, low confidence, and questions with no mark. Each has registration number, question, current mark and the reasons. Work through them with the lecturer: show the paper (makdive_show_marked_paper), then keep or change the mark.' },
      async (a: z.infer<typeof exIn>, u) => { const e = await d.exams.get(a.examId, u); if (!e) return { error: 'No such examination.' }; const q = reviewQueue(e); return { examId: e.id, title: e.title, count: q.length, items: q, note: q.length ? undefined : 'Nothing is flagged.' }; }),
    mk({ name: 'makdive_class_report', title: 'Class results and analysis', input: exIn, description: 'Class statistics for one exam: average, median, pass rate, highest and lowest, a score distribution, each question\u2019s average and the hardest and easiest questions. Use it for "how did the class do", "which questions were hard", "write a summary for the department". Registration numbers only.' },
      async (a: z.infer<typeof exIn>, u) => { const e = await d.exams.get(a.examId, u); if (!e) return { error: 'No such examination.' }; return { examId: e.id, title: e.title, course: e.course ?? null, ...classReport(e) }; }),
    mk({ name: 'makdive_where_to_download', title: 'Marks sheet, class PDF and records', input: exIn, description: 'Where the lecturer downloads the marks sheet (Excel or CSV), the whole-class marked PDF, or fills their own class list: in Makdive under Records, signed in. Use it when asked for an export or spreadsheet. You cannot hand over the files yourself; say what the file contains and where to click.' },
      async (a: z.infer<typeof exIn>, u) => { const e = await d.exams.get(a.examId, u); if (!e) return { error: 'No such examination.' }; return { records: `${d.appUrl().replace(/\/$/, '')}/records`, exam: e.title, files: ['Marks sheet (Excel or CSV): registration number, optional name, marks per question, total, grade', 'Each student\u2019s own marking report (PDF) and marked paper: open the student in Records', 'Whole-class marked PDF', 'Fill my class list: upload CAMIS, Moodle, Canvas or your own list and get the same file back with the marks filled in'], steps: 'Open Records, find the exam under Whole class, and choose Marks sheet, CSV, Class PDF or Fill my class list.' }; }),
  ];
}
