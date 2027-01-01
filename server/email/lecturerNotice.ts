import type { LecturerEvent } from '../services/exams/service.js';
import { renderMakdiveEmail } from './MakdiveEmailLayout.js';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The email a lecturer gets. Exam title and counts only: no student names, numbers or writing ever go into an email. */
export function lecturerNotice(ev: LecturerEvent, link: string): { subject: string; text: string; html: string } {
  const title = ev.title.slice(0, 120); const lines: string[] = []; let subject: string; let heading: string;
  if (ev.type === 'marking_finished') {
    heading = ev.failed === ev.scripts ? 'Marking could not finish' : 'Marking has finished';
    subject = `${heading}: ${title}`;
    lines.push(`${plural(ev.marked, 'script')} of ${ev.scripts} marked${ev.failed ? `, ${ev.failed} could not be processed` : ''}.`);
    if (ev.needAttention) lines.push(`${plural(ev.needAttention, 'script')} ${ev.needAttention === 1 ? 'has' : 'have'} questions that need your eye before you trust the marks.`);
    else if (ev.marked) lines.push('Nothing was flagged for review.');
    if (ev.papersReady) lines.push('The marked papers are ready to open and download.');
  } else { heading = 'Marked papers are ready'; subject = `${heading}: ${title}`; lines.push(`${plural(ev.papers, 'marked paper')} with the marks drawn on, the report and the results sheet are ready.`); }
  const footer = 'Open Makdive to review. You get these emails for each examination; ask your AI assistant to turn them off for this examination ("stop email notifications").';
  const text = `${heading}\n\n${title}\n\n${lines.join('\n')}\n\n${link}\n\n${footer}\n`;
  const html = renderMakdiveEmail(`<h2 style="margin:0 0 6px;font-size:20px">${esc(heading)}</h2><p style="margin:0 0 14px;color:#6e6e73">${esc(title)}</p>${lines.map((l) => `<p style="margin:0 0 8px">${esc(l)}</p>`).join('')}<p style="margin:18px 0"><a href="${esc(link)}" style="background:#0071e3;color:#fff;text-decoration:none;padding:11px 20px;border-radius:980px;display:inline-block">Open Makdive</a></p><p style="margin:0;font-size:13px;color:#6e6e73">${esc(footer)}</p>`);
  return { subject, text, html };
}
