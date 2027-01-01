import { z } from 'zod';
import type { McpTool } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';
import { VIEWER_URI } from './paperViewer.js';
import type { PaperView } from '../paperView.js';
import { classify, withDeadline } from '../reliability.js';

/** Shorter than the chat's own limit, so the lecturer always gets our answer (with a reason and a safe retry) rather than the chat's generic timeout. */
const SHOW_DEADLINE_MS = Number(process.env.MCP_SHOW_DEADLINE_MS ?? 25_000);

export interface PaperToolsDeps {
  paperView: PaperView;
  /** The lecturer's own change of one mark (the exam service's override: checked against the scheme, recorded with a reason, never silent). */
  adjust: (userId: string, examId: string, reg: string, question: string, marks: number, reason: string) => Promise<{ question: string; before: number | null; after: number; total: number | null; maxTotal: number | null; note: string | null }>;
  /** Starts redrawing the marked papers after a change. */
  rebuild: (userId: string, examId: string) => Promise<void>;
}

const examId = z.string().min(1).max(100).describe('Examination id from makdive_list_exams');
const reg = z.string().min(1).max(40).describe('The student\u2019s registration number (or whatever number the school uses)');

const showIn = z.object({ examId, registrationNumber: reg });
const adjustIn = z.object({ examId, registrationNumber: reg, question: z.string().min(1).max(20).describe('Question number as printed, e.g. "3" or "2b"'), marks: z.number().min(0).max(1000), reason: z.string().min(1).max(300).describe('Why, in the lecturer\u2019s words') });

export function paperTools(d: PaperToolsDeps): McpTool[] {
  const show: McpTool = {
    name: 'makdive_show_marked_paper', title: 'Show a marked paper', scope: SCOPE_EXAMS_MARK, readOnly: true,
    description: 'Shows one student\u2019s marked paper in the chat: the scanned pages with the red-pen ticks, crosses, circles and marks, zoomable, with a switch to the original writing and a way to change a mark. Use it when the lecturer asks to see, check, open, zoom or review a paper. The paper appears by itself under your answer: do not describe its pages or repeat the marks, just say it is there.',
    input: showIn,
    meta: { ui: { resourceUri: VIEWER_URI }, 'openai/outputTemplate': VIEWER_URI, 'openai/widgetAccessible': true, 'openai/toolInvocation/invoking': 'Opening the marked paper…', 'openai/toolInvocation/invoked': 'Marked paper ready' },
    async run(args, who) {
      const { examId: e, registrationNumber } = args as z.infer<typeof showIn>;
      // The lecturer gets an answer within the time the chat allows: a slow start is reported as "still preparing, ask again", never as a generic timeout.
      const v = await withDeadline(d.paperView.show(who.userId, e, registrationNumber), SHOW_DEADLINE_MS, 'Opening the marked paper').catch((err) => ({ ready: false as const, state: 'timeout' as const, retryable: true, retryAfterSeconds: 10, message: classify(err).message } satisfies import('../paperView.js').PaperViewData));
      const line = v.ready ? `Showing the marked paper of ${v.student!.registrationNumber}: ${v.total}/${v.maxTotal} (${v.grade}), ${v.markedPages} page(s). Questions: ${v.questions!.map((q) => `Q${q.number} ${q.marks ?? '-'}/${q.maxMarks}`).join(', ')}. ${v.updating ? 'NOTE: a newer drawing is being filed, so this may be the previous one: open it again in a minute. ' : ''}The viewer is on screen; the lecturer can zoom, jump to a question and switch to the original writing there.` : `${v.message ?? 'Not ready.'}${v.retryable ? ' It is safe to ask again; nothing is started twice.' : ''}`;
      return { __mcpWidget: { text: line, structured: v } };
    },
  };
  const adjust: McpTool = {
    name: 'makdive_adjust_mark', title: 'Change one mark on a marked paper', scope: SCOPE_EXAMS_MARK, readOnly: false,
    description: 'Changes the mark for ONE question of ONE student, only when the lecturer has asked for exactly that change (for example "give Q3 of REG001 4 marks because the method is right"). The mark must fit the scheme. Makdive records who changed it, the old mark and the reason, takes the AI\u2019s feedback off that question, and redraws the marked paper (about a minute). It never releases results to students.',
    input: adjustIn,
    meta: { 'openai/widgetAccessible': true, 'openai/toolInvocation/invoking': 'Changing the mark…', 'openai/toolInvocation/invoked': 'Mark changed' },
    async run(args, who) {
      const a = args as z.infer<typeof adjustIn>;
      try {
        const r = await d.adjust(who.userId, a.examId, a.registrationNumber, a.question, a.marks, a.reason);
        await d.rebuild(who.userId, a.examId).catch(() => undefined);
        const structured = { ok: true, registrationNumber: a.registrationNumber, question: r.question, before: r.before, after: r.after, total: r.total, maxTotal: r.maxTotal, note: r.note, redrawing: true };
        return { __mcpWidget: { text: `Question ${r.question} for ${a.registrationNumber} changed from ${r.before ?? 'unmarked'} to ${r.after}. Total now ${r.total}/${r.maxTotal}. The marked paper is being redrawn (about a minute).${r.note ? ` Note: ${r.note}` : ''}`, structured } };
      } catch (e) {
        const msg = (e as { message?: string }).message ?? 'The mark could not be changed.';
        const st = (e as { status?: number }).status; if (typeof st === 'number' && st < 500 && (e as { code?: string }).code) return { __mcpWidget: { text: `Not changed: ${msg}`, structured: { ok: false, error: msg } } };
        throw e;
      }
    },
  };
  return [show, adjust];
}
