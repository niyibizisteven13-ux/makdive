import { z } from 'zod';
import type { McpTool } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';

/**
 * Visual marking for the lecturer's AI chat: see where the writing is, place annotations at exact positions (checked by Makdive), look at the result, fix it.
 * Makdive already places marks by itself beside the cited answers; these tools are for the cases where it could not (the reason is reported by makdive_finish_marking).
 */
export interface VisualDeps {
  allowed: (userId: string, examId: string) => Promise<void>;
  regions: (userId: string, examId: string, ref: string, page: number) => Promise<unknown>;
  annotate: (userId: string, examId: string, ref: string, input: { annotations?: unknown[]; remove?: string[]; dryRun?: boolean }) => Promise<unknown>;
  preview: (userId: string, examId: string, ref: string, page: number) => Promise<{ jpeg: Buffer } & Record<string, unknown>>;
  explain: (userId: string, examId: string, ref?: string) => Promise<unknown>;
  lines: (userId: string, examId: string, ref: string, page: number) => Promise<{ jpeg: Buffer } & Record<string, unknown>>;
  readPage: (userId: string, examId: string, ref: string, page: number, input: { lines: Array<{ id: string; text: string; latex?: string; question?: string; crossedOut?: boolean; unclear?: boolean }>; pageNote?: string }) => Promise<unknown>;
}
const examId = z.string().min(1).max(100).describe('Examination id from makdive_list_exams');
const reg = z.string().min(1).max(60).describe('Registration number (or the identity Makdive holds for the paper)');
const fail = (e: unknown): never => { const m = (e as { message?: string }).message; const st = (e as { status?: number }).status; if (typeof st === 'number' && st < 500 && m) throw Object.assign(new Error(m), { mcpMessage: m }); throw e; };

const annotation = z.object({
  page: z.number().int().min(1).max(500), pageId: z.string().max(80).optional().describe('pageId from makdive_get_script_page, to confirm it is the same page'),
  question: z.string().max(20).optional().describe('Question number this belongs to'), criterion: z.string().max(80).optional(),
  type: z.enum(['tick', 'cross', 'circle', 'underline', 'highlight', 'box', 'mark', 'comment']).describe('tick, cross, mark ("2/3") and comment are written beside the work and must not cover handwriting; circle, underline, highlight and box go on the working itself'),
  x: z.number().min(0).max(1).describe('Left edge, 0 to 1, from the left'), y: z.number().min(0).max(1).describe('Top edge, 0 to 1, from the TOP'),
  width: z.number().min(0).max(1).optional().describe('Needed for circle, underline, highlight and box. Ticks, crosses, marks and comments have a fixed size.'), height: z.number().min(0).max(1).optional(),
  colour: z.enum(['red', 'green', 'blue', 'black', 'orange']).optional(), comment: z.string().max(200).optional().describe('Text for mark and comment (80 characters at most); an optional note for the others'),
  confidence: z.number().min(0).max(1).optional().describe('How sure you are, 0 to 1. Below 0.6 is not drawn.'), evidence: z.string().max(40).optional().describe('The element id (from makdive_detect_regions) that this refers to'),
});

export function visualTools(d: VisualDeps): McpTool[] {
  const meta = { 'openai/toolInvocation/invoking': 'Looking at the page…', 'openai/toolInvocation/invoked': 'Done' };
  const regionsIn = z.object({ examId, registrationNumber: reg, page: z.number().int().min(1).max(500) });
  const annotateIn = z.object({ examId, registrationNumber: reg, annotations: z.array(annotation).max(60).optional(), remove: z.array(z.string().max(20)).max(60).optional().describe('ids of annotations YOU added earlier, to take off'), dryRun: z.boolean().optional().describe('true to check the annotations without drawing them') });
  const previewIn = z.object({ examId, registrationNumber: reg, page: z.number().int().min(1).max(500) });
  const explainIn = z.object({ examId, registrationNumber: reg.optional() });
  const regions: McpTool = { name: 'makdive_detect_regions', title: 'Where the writing is on a page', scope: SCOPE_EXAMS_MARK, readOnly: true, input: regionsIn, meta,
    description: 'Look at a page BEFORE annotating it. Returns, for one page of a script: every piece of writing with its box (questions, equations, tables, diagrams, margin notes), the question each belongs to, individual lines, the free space where a tick, cross or comment can go without covering handwriting, and the coordinate system (fractions 0 to 1 of the image from makdive_get_script_page, origin top-left, y grows down). Use it to decide positions; never guess them.',
    async run(a, who) { const v = a as z.infer<typeof regionsIn>; try { await d.allowed(who.userId, v.examId); return await d.regions(who.userId, v.examId, v.registrationNumber, v.page); } catch (e) { return fail(e); } } };
  const annotate: McpTool = { name: 'makdive_annotate_script', title: 'Write marks on the paper', scope: SCOPE_EXAMS_MARK, readOnly: false, input: annotateIn, meta,
    description: 'Places annotations on a MARKED script at exact positions. Makdive already draws ticks, crosses, marks and corrections beside the answers you cited when you saved the marks; use this to add or fix marks it could not place (makdive_finish_marking says which and why). Each annotation is checked: inside the page, confident enough (0.6 or more), and ticks, crosses, marks and comments are refused if they would cover handwriting (you get the reason and a free position to try). The AI app\'s annotations stay editable: remove them by id. Use dryRun to check first. Then look at the result with makdive_preview_annotated_page. Nothing here releases results or changes a mark.',
    async run(a, who) { const v = a as z.infer<typeof annotateIn>; try { await d.allowed(who.userId, v.examId); return await d.annotate(who.userId, v.examId, v.registrationNumber, { annotations: v.annotations, remove: v.remove, dryRun: v.dryRun }); } catch (e) { return fail(e); } } };
  const preview: McpTool = { name: 'makdive_preview_annotated_page', title: 'See the marked page', scope: SCOPE_EXAMS_MARK, readOnly: true, input: previewIn, meta,
    description: 'Returns the page as the marked paper will show it, with every mark drawn, and a check of each annotation (does it cover handwriting, does it fit). Look at the image yourself: are the ticks and crosses beside the right lines and readable? If something is misplaced, remove it (makdive_annotate_script remove) and add it again at a better position.',
    async run(a, who) { const v = a as z.infer<typeof previewIn>; try { await d.allowed(who.userId, v.examId); const p = await d.preview(who.userId, v.examId, v.registrationNumber, v.page); const { jpeg, ...info } = p; return { __mcpImage: { text: `Marked page ${v.page} of ${v.registrationNumber}.\n${JSON.stringify(info)}`, data: jpeg.toString('base64'), mimeType: 'image/jpeg' } }; } catch (e) { return fail(e); } } };
  const explain: McpTool = { name: 'makdive_explain_annotations', title: 'Why a mark is not beside its answer', scope: SCOPE_EXAMS_MARK, readOnly: true, input: explainIn, meta,
    description: 'For the last marked papers: how many marks were drawn beside answers, which questions are only on the summary page, and the reason for each (for example: the answer is not labelled with the question number, or the script was read from a PDF text layer). Use it when the lecturer asks why there are no ticks or crosses on a paper.',
    async run(a, who) { const v = a as z.infer<typeof explainIn>; try { await d.allowed(who.userId, v.examId); return await d.explain(who.userId, v.examId, v.registrationNumber); } catch (e) { return fail(e); } } };
  const linesIn = z.object({ examId, registrationNumber: reg, page: z.number().int().min(1).max(500) });
  const getLines: McpTool = { name: 'makdive_get_page_lines', title: 'See the rows of writing on a page', scope: SCOPE_EXAMS_MARK, readOnly: true, input: linesIn, meta,
    description: 'USE THIS when Makdive has not read a script itself (makdive_finish_marking or makdive_explain_annotations says the reader is unavailable or failed, or marks are on the summary page only). Returns the page with every row of writing outlined and numbered (L1, L2, ...). Makdive found the rows from the ink, so their positions are exact. You read the words: then call makdive_submit_page_reading with the text of each row and which question it belongs to. Do this for every page of the script.',
    async run(a, who) { const v = a as z.infer<typeof linesIn>; try { await d.allowed(who.userId, v.examId); const p = await d.lines(who.userId, v.examId, v.registrationNumber, v.page); const { jpeg, ...info } = p; return { __mcpImage: { text: `${v.registrationNumber}, page ${v.page}: ${(info.lines as unknown[]).length} numbered rows of writing.\n${JSON.stringify(info)}`, data: jpeg.toString('base64'), mimeType: 'image/jpeg' } }; } catch (e) { return fail(e); } } };
  const readIn = z.object({ examId, registrationNumber: reg, page: z.number().int().min(1).max(500), pageNote: z.string().max(300).optional(),
    lines: z.array(z.object({ id: z.string().regex(/^L\d{1,3}$/).describe('Row number from makdive_get_page_lines, for example L7'), text: z.string().max(800).describe('Exactly what the student wrote on that row, including numbers and symbols. Do not correct mistakes. Use [illegible] for parts you cannot read.'), latex: z.string().max(800).optional().describe('For mathematics: the same row as LaTeX'), question: z.string().max(20).optional().describe('Question this row belongs to, as in the marking scheme, for example 2 or 2(b). Give it on every row of an answer.'), crossedOut: z.boolean().optional(), unclear: z.boolean().optional().describe('true if you could not read the row with confidence: it is sent to the lecturer instead of being trusted') })).max(150) });
  const readPage: McpTool = { name: 'makdive_submit_page_reading', title: 'Give Makdive the words on a page', scope: SCOPE_EXAMS_MARK, readOnly: false, input: readIn, meta,
    description: 'Saves your transcription of one page, row by row, using the row numbers from makdive_get_page_lines. Makdive adds the exact positions, links each row to its question, and from then on draws the marks beside the right answers (call makdive_finish_marking afterwards). Rules: transcribe exactly what is written, never fix or complete it; mark anything you cannot read as unclear (it goes to the lecturer); rows you leave out are kept as "not transcribed" and flagged, and their space is still protected from marks. You cannot use this on a script Makdive has already read itself.',
    async run(a, who) { const v = a as z.infer<typeof readIn>; try { await d.allowed(who.userId, v.examId); return await d.readPage(who.userId, v.examId, v.registrationNumber, v.page, { lines: v.lines, pageNote: v.pageNote }); } catch (e) { return fail(e); } } };
  return [regions, annotate, preview, explain, getLines, readPage];
}
