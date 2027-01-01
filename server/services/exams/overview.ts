import type { ExamRecord } from './types.js';
import { assessmentState, currentSummaries, effectiveMarks, openFlags } from './results.js';
import { isReleased } from './service.js';

/**
 * A lecturer's whole position at a glance, worked out by code from the stored exams (never guessed by the AI): what stage each exam is at, what needs
 * attention, and the next step in order. Registration numbers only, never names. The AI chat uses this to arrange the work across exams.
 */
export interface ExamOverview {
  examId: string; title: string; course: string | null; stage: string;
  scripts: number; marked: number; notMarked: number; failed: number; needsReview: number; approved: number; released: number; shareLinks: number;
  average: number | null; passRate: number | null;
  nextSteps: string[];
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const paperApproved = (r: ExamRecord['results'][string]) => r.questions.length > 0 && r.questions.every((q) => !!q.confirmed || !!q.override);
const lowConfidence = (q: ExamRecord['results'][string]['questions'][number]) => q.ai?.confidence?.level === 'low';

export function overviewOf(exam: ExamRecord, shareLinks = 0): ExamOverview {
  const results = Object.entries(exam.results); const marked = results.length; const scripts = exam.submissions.length;
  const failed = exam.submissions.filter((s) => s.state === 'failed' && !exam.results[s.id]).length;
  const notMarked = exam.submissions.filter((s) => !exam.results[s.id]).length;
  const needsReview = results.filter(([, r]) => !isReleased(r) && r.questions.some((q) => !q.confirmed && !q.override && (openFlags(q).length > 0 || lowConfidence(q)))).length;
  const approved = results.filter(([, r]) => paperApproved(r)).length; const released = results.filter(([, r]) => isReleased(r)).length;
  const cur = currentSummaries(exam).summaries.filter((s) => s.complete);
  const average = cur.length ? round(cur.reduce((a, s) => a + s.percent, 0) / cur.length) : null;
  const judged = cur.filter((s) => s.passed !== null); const passRate = judged.length ? round((100 * judged.filter((s) => s.passed).length) / judged.length, 0) : null;
  const confirmed = exam.schemes.some((s) => s.status === 'confirmed');

  const next: string[] = [];
  let stage: string;
  if (!confirmed) { stage = 'needs a marking scheme'; next.push('Write the marking scheme from the lecturer\u2019s marks (makdive_set_marking_scheme), show it, and confirm it once the lecturer agrees (makdive_confirm_marking_scheme).'); }
  else if (!scripts) { stage = 'waiting for papers'; next.push('Ask the lecturer to attach the papers in the chat (makdive_prepare_papers) or send them the upload link (makdive_create_upload_link).'); }
  else if (notMarked || failed) { stage = 'marking'; if (failed) next.push(`${failed} paper(s) failed to process: run makdive_resume_processing, then check makdive_processing_status.`); if (notMarked - failed > 0) next.push(`${notMarked - failed} paper(s) are not marked yet: continue with makdive_next_scripts and makdive_submit_marks.`); }
  else if (needsReview) { stage = 'checking'; next.push(`${needsReview} paper(s) have questions that need the lecturer\u2019s eye: list them with makdive_review_queue, show each with makdive_show_marked_paper, and fix marks with makdive_adjust_mark only as the lecturer decides.`); }
  else if (approved < marked) { stage = 'ready to approve'; next.push(`${marked - approved} marked paper(s) are not approved yet. When the lecturer says they have checked them, approve with makdive_confirm_marks.`); }
  else if (released < marked) { stage = 'ready to release'; next.push(`${marked - released} approved paper(s) are not released. Tell the lecturer how many, and release only on their clear yes (makdive_release_results).`); }
  else if (!shareLinks) { stage = 'released, not shared'; next.push('Results are released. Offer a student link (makdive_share_results): whole class, number or name, expiry.'); }
  else { stage = 'complete'; next.push('Everything is done. Offer makdive_class_report, and makdive_archive_exam when the lecturer is finished with this exam.'); }
  if (stage !== 'complete' && stage !== 'released, not shared' && released > 0 && released < marked) next.push(`${released} paper(s) are already released; changing their marks makes students see the new mark after re-release.`);
  return { examId: exam.id, title: exam.title, course: exam.course ?? null, stage, scripts, marked, notMarked, failed, needsReview, approved, released, shareLinks, average, passRate, nextSteps: next };
}

export interface ReviewItem { registrationNumber: string; question: string; marks: number | null; maxMarks: number; state: 'review' | 'unable'; why: string[]; }
/** Everything the lecturer should look at, most serious first. */
export function reviewQueue(exam: ExamRecord): ReviewItem[] {
  const out: Array<ReviewItem & { rank: number }> = [];
  for (const s of exam.submissions) {
    const r = exam.results[s.id]; if (!r || isReleased(r)) continue;
    for (const q of r.questions) {
      if (q.confirmed || q.override) continue;
      const st = assessmentState(q); const flags = openFlags(q); const why = st.state === 'unable' ? st.why : flags.map((f) => `${f.severity}: ${f.detail}`); if (lowConfidence(q)) why.push('low confidence');
      if (effectiveMarks(q) === null) why.push('no mark yet');
      if (!why.length) continue;
      out.push({ registrationNumber: s.candidateId, question: q.number, marks: effectiveMarks(q), maxMarks: q.maxMarks, state: st.state === 'unable' ? 'unable' : 'review', why: why.slice(0, 4), rank: st.state === 'unable' ? -1 : flags.some((f) => f.severity === 'high') ? 0 : effectiveMarks(q) === null ? 1 : 2 });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 200).map(({ rank: _r, ...x }) => x);
}

/** Class statistics and the questions students found hardest. */
export function classReport(exam: ExamRecord) {
  const { summaries, scheme } = currentSummaries(exam); const done = summaries.filter((s) => s.complete);
  if (!done.length) return { students: 0, note: 'No fully marked papers yet.' };
  const pcts = done.map((s) => s.percent).sort((a, b) => a - b); const mid = Math.floor(pcts.length / 2);
  const median = pcts.length % 2 ? pcts[mid] : round((pcts[mid - 1] + pcts[mid]) / 2);
  const bands = [[0, 40], [40, 50], [50, 60], [60, 70], [70, 80], [80, 101]].map(([lo, hi]) => ({ range: hi > 100 ? `${lo}-100%` : `${lo}-${hi - 1}%`, students: pcts.filter((p) => p >= lo && p < hi).length }));
  const per = (scheme?.questions ?? []).map((sq) => { const m = done.map((s) => s.questions.find((q) => q.questionId === sq.id)).filter((q) => q && q.marks !== null) as Array<{ marks: number | null }>; const avg = m.length ? m.reduce((a, q) => a + (q.marks ?? 0), 0) / m.length : null; return { question: sq.number, maxMarks: sq.maxMarks, averageMarks: avg === null ? null : round(avg, 2), averagePercent: avg === null || !sq.maxMarks ? null : round((100 * avg) / sq.maxMarks, 0), fullMarks: m.filter((q) => (q.marks ?? 0) >= sq.maxMarks).length, zero: m.filter((q) => (q.marks ?? 0) <= 0).length }; });
  const ranked = per.filter((p) => p.averagePercent !== null).sort((a, b) => a.averagePercent! - b.averagePercent!);
  const by = [...done].sort((a, b) => b.percent - a.percent);
  return { students: done.length, average: round(pcts.reduce((a, b) => a + b, 0) / pcts.length), median, highest: { registrationNumber: by[0].candidateId, percent: by[0].percent }, lowest: { registrationNumber: by[by.length - 1].candidateId, percent: by[by.length - 1].percent },
    passRate: done.some((s) => s.passed !== null) ? round((100 * done.filter((s) => s.passed).length) / done.filter((s) => s.passed !== null).length, 0) : null, passMark: exam.passPercent, distribution: bands, questions: per, hardestQuestions: ranked.slice(0, 3).map((p) => p.question), easiestQuestions: ranked.slice(-3).reverse().map((p) => p.question) };
}
