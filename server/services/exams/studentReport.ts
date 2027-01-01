import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { CandidateResult } from './types.js';
import type { MarkingScheme, SchemeQuestion } from './scheme.js';
import type { CandidateSummary } from './results.js';
import { effectiveMarks, questionStatus, assessmentState } from './results.js';
import { pdfSafe } from './annotate.js';

/**
 * One student's marking report: a clean document beside the marked paper. For each question it says what was asked, the marks, where they were earned,
 * where they were lost and why, what the examiner says, and what to revise. Built from the stored marks, so it always matches the marked paper.
 * Nothing here is invented: a question with no reason recorded says so.
 */
export interface StudentReportInput {
  examTitle: string; course: string | null; candidateId: string; candidateName?: string | null; idLabel?: string; generatedAt: string;
  result: CandidateResult; scheme: MarkingScheme; summary: CandidateSummary; grade: string; passPercent: number;
  status: 'proposal' | 'approved' | 'released';
}

const A4: [number, number] = [595.28, 841.89]; const M = 48; const INK = rgb(0.09, 0.09, 0.1); const MUTE = rgb(0.42, 0.42, 0.45); const GREEN = rgb(0.06, 0.55, 0.4); const RED = rgb(0.8, 0.18, 0.15); const AMBER = rgb(0.72, 0.42, 0); const LINE = rgb(0.88, 0.88, 0.9);
const f2 = (n: number) => (Math.round(n * 100) / 100).toString();

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of pdfSafe(text).split(/\r?\n/)) {
    let line = ''; for (const w of para.split(/\s+/).filter(Boolean)) { const t = line ? `${line} ${w}` : w; if (font.widthOfTextAtSize(t, size) <= width) line = t; else { if (line) out.push(line); line = w; } }
    out.push(line);
  }
  return out;
}

export async function buildStudentReport(i: StudentReportInput): Promise<Buffer> {
  const doc = await PDFDocument.create(); doc.setTitle(pdfSafe(`Marking report ${i.candidateId} - ${i.examTitle}`)); doc.setProducer('Makdive'); doc.setCreator('Makdive');
  const reg = await doc.embedFont(StandardFonts.Helvetica); const bold = await doc.embedFont(StandardFonts.HelveticaBold); const W = A4[0] - M * 2;
  let page: PDFPage = doc.addPage(A4); let y = A4[1] - M;
  const room = (h: number) => { if (y - h < M + 28) { page = doc.addPage(A4); y = A4[1] - M; } };
  const text = (t: string, o: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; x?: number; width?: number; gap?: number } = {}) => {
    const size = o.size ?? 10; const font = o.font ?? reg; const lines = wrap(t, font, size, o.width ?? W);
    for (const l of lines) { room(size + 4); page.drawText(l, { x: o.x ?? M, y: y - size, size, font, color: o.color ?? INK }); y -= size + 3.5; }
    y -= o.gap ?? 2;
  };
  const rule = () => { room(10); page.drawLine({ start: { x: M, y }, end: { x: M + W, y }, thickness: 0.6, color: LINE }); y -= 10; };

  // Header
  text('Marking report', { size: 20, font: bold, gap: 4 });
  text(`${i.course ? `${i.course} · ` : ''}${i.examTitle}`, { size: 12, color: MUTE, gap: 8 });
  text(`${i.idLabel ?? 'Registration number'}: ${i.candidateId}${i.candidateName ? `   ·   ${i.candidateName}` : ''}`, { size: 11, font: bold, gap: 2 });
  text(`Marked on ${new Date(i.generatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`, { size: 10, color: MUTE, gap: 10 });
  const st = i.status === 'released' ? { t: 'Final result: released by the lecturer', c: GREEN } : i.status === 'approved' ? { t: 'Confirmed by the lecturer; not yet released', c: GREEN } : { t: 'AI-proposed marks: not yet confirmed by the lecturer', c: AMBER };
  room(60); page.drawRectangle({ x: M, y: y - 52, width: W, height: 52, color: rgb(0.96, 0.96, 0.97), borderColor: LINE, borderWidth: 0.6 });
  page.drawText(`${f2(i.summary.total)} / ${f2(i.summary.maxTotal)}`, { x: M + 14, y: y - 34, size: 24, font: bold, color: INK });
  page.drawText(`${f2(i.summary.percent)}%   ·   Grade ${pdfSafe(i.grade)}${i.summary.passed === null ? '' : i.summary.passed ? '   ·   Pass' : '   ·   Below the pass mark'}`, { x: M + 150, y: y - 24, size: 11, font: bold });
  page.drawText(pdfSafe(st.t), { x: M + 150, y: y - 40, size: 9.5, font: reg, color: st.c });
  y -= 68;

  // Questions
  text('Question by question', { size: 13, font: bold, gap: 6 });
  for (const q of i.result.questions) {
    const sq: SchemeQuestion | undefined = i.scheme.questions.find((x) => x.id === q.questionId); const m = effectiveMarks(q); const status = questionStatus(q);
    room(70); rule();
    text(`Question ${q.number}`, { size: 12, font: bold, gap: 0 });
    // marks on the right of the title line
    const label = `${m === null ? '-' : f2(m)} / ${f2(q.maxMarks)}`; page.drawText(label, { x: M + W - bold.widthOfTextAtSize(label, 12), y: y + 15.5, size: 12, font: bold, color: m !== null && m >= q.maxMarks ? GREEN : m === 0 ? RED : INK });
    const as = assessmentState(q);
    const who = as.state === 'unable' ? 'Unable to assess: there was not enough evidence, so no marks were given' : q.override ? 'Changed by the lecturer' : q.confirmed ? 'Confirmed by the lecturer' : status === 'needs_review' ? 'AI mark, flagged for the lecturer to check' : 'AI-proposed mark';
    text(who, { size: 8.5, color: q.override ? AMBER : MUTE, gap: 4 });
    if (sq?.text) text(`Asked: ${sq.text.slice(0, 420)}${sq.text.length > 420 ? '...' : ''}`, { size: 9.5, color: MUTE, gap: 4 });
    const crit = q.ai?.criterionResults ?? [];
    const earned = crit.filter((c) => c.awardedMarks > 0); const lost = crit.filter((c) => c.awardedMarks < c.maxMarks);
    if (earned.length) { text('Where marks were earned', { size: 10, font: bold, color: GREEN, gap: 1 }); for (const c of earned) text(`+ ${f2(c.awardedMarks)}/${f2(c.maxMarks)}  ${(c.rubric ?? sq?.criteria.find((x) => x.id === c.criterionId)?.description ?? c.criterionId).slice(0, 200)}${c.reason ? ` - ${c.reason}` : ''}`, { size: 9.5, x: M + 10, width: W - 10, gap: 1 }); y -= 3; }
    if (lost.length || (m !== null && m < q.maxMarks)) {
      text('Where marks were lost', { size: 10, font: bold, color: RED, gap: 1 });
      for (const c of lost) text(`- ${f2(c.maxMarks - c.awardedMarks)} of ${f2(c.maxMarks)}  ${(c.rubric ?? sq?.criteria.find((x) => x.id === c.criterionId)?.description ?? c.criterionId).slice(0, 200)}${c.reason ? ` - ${c.reason}` : ''}`, { size: 9.5, x: M + 10, width: W - 10, gap: 1 });
      if (q.ai?.lostMarks) text(q.ai.lostMarks, { size: 9.5, x: M + 10, width: W - 10, gap: 1 });
      if (q.ai?.correction) text(`Correct working: ${q.ai.correction}`, { size: 9.5, x: M + 10, width: W - 10, color: RED, gap: 1 });
      if (!lost.length && !q.ai?.lostMarks && !q.ai?.correction) text(q.override ? `The lecturer set this mark${q.override.reason ? `: ${q.override.reason}` : '.'}` : 'No reason was recorded for the marks lost on this question.', { size: 9.5, x: M + 10, width: W - 10, color: MUTE, gap: 1 });
      y -= 3;
    }
    if (q.ai?.feedback?.trim()) { text('Examiner feedback', { size: 10, font: bold, gap: 1 }); text(q.ai.feedback.trim(), { size: 9.5, x: M + 10, width: W - 10, gap: 3 }); }
    // What to revise: only from what was actually recorded as missing.
    if (m !== null && m < q.maxMarks) { const focus = lost.map((c) => (c.rubric ?? sq?.criteria.find((x) => x.id === c.criterionId)?.description ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 3); if (focus.length) { text('To improve', { size: 10, font: bold, gap: 1 }); text(`Revise: ${focus.join('; ')}.`, { size: 9.5, x: M + 10, width: W - 10, gap: 3 }); } }
    else if (m !== null) text('Full marks.', { size: 9.5, color: GREEN, gap: 2 });
  }

  // Footer on every page
  const pages = doc.getPages(); pages.forEach((p, n) => { p.drawText(pdfSafe(`Makdive marking report  ·  ${i.candidateId}  ·  page ${n + 1} of ${pages.length}`), { x: M, y: 24, size: 8, font: reg, color: MUTE }); p.drawText(pdfSafe(i.status === 'proposal' ? 'Marks are proposals until the lecturer confirms them.' : ''), { x: M + W - 250, y: 24, size: 8, font: reg, color: MUTE }); });
  return Buffer.from(await doc.save());
}
