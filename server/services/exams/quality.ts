import type { CandidateResult, PageEntry, Submission } from './types.js';
import type { MarkingScheme } from './scheme.js';
import { effectiveMarks, openFlags } from './results.js';

/**
 * A quality score for one marked script, in six separate measures. It shows where a lecturer should look first. It is NOT a probability that the marks are
 * right: nobody has checked these marks against an examiner's, so a high score means "nothing here looks doubtful", not "this is correct".
 */
export interface QualityMeasure { key: 'recognition' | 'marking' | 'scheme' | 'annotation' | 'feedback' | 'presentation'; label: string; score: number; reasons: string[] }
export interface QualityScore { overall: 'good' | 'check' | 'review'; lowest: number; measures: QualityMeasure[]; note: string }

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
export const QUALITY_NOTE = 'These scores show what deserves a second look. They do not prove the marks are correct.';

export function qualityOf(input: { sub: Pick<Submission, 'pages' | 'fromChat'>; result: CandidateResult; scheme: MarkingScheme; ledger: PageEntry[]; markedPaper: boolean; placedMarks?: number }): QualityScore {
  const { result, scheme, ledger } = input; const qs = result.questions;
  // 1 Recognition: how much of the writing was hard to read, and whether every page was read.
  const rec: string[] = []; let recognition = 100;
  if (input.sub.fromChat) { recognition = 70; rec.push('Marked from photos in a chat: Makdive did not read the handwriting itself.'); }
  else if (!ledger.length) { recognition = 70; rec.push('The pages have not been checked yet.'); }
  else {
    const unread = ledger.filter((p) => !p.read).length; const el = ledger.reduce((a, p) => a + (p.elements ?? 0), 0); const un = ledger.reduce((a, p) => a + (p.unclear ?? 0), 0);
    if (unread) { recognition -= Math.min(60, unread * 20); rec.push(`${unread} page${unread === 1 ? ' was' : 's were'} not read.`); }
    if (el && un / el > 0.05) { recognition -= Math.min(40, Math.round((un / el) * 150)); rec.push(`${Math.round((un / el) * 100)}% of the writing was unclear to the reader.`); }
    const hard = ledger.filter((p) => (p.warnings ?? []).length).length; if (hard) { recognition -= Math.min(25, hard * 8); rec.push(`${hard} page${hard === 1 ? ' has' : 's have'} an image-quality warning.`); }
    if (ledger.some((p) => p.blank)) rec.push('A blank page was found (not a fault).');
  }
  // 2 Marking confidence: the marker's own estimate (capped by code), less the open review flags.
  const conf = qs.map((q) => q.ai?.confidence?.score).filter((v): v is number => typeof v === 'number'); const mk: string[] = [];
  let marking = conf.length ? (conf.reduce((a, b) => a + b, 0) / conf.length) * 100 : 55; if (!conf.length) mk.push('No confidence was recorded for these marks.');
  const high = qs.reduce((a, q) => a + openFlags(q).filter((f) => f.severity === 'high').length, 0); const some = qs.reduce((a, q) => a + openFlags(q).length, 0);
  if (high) { marking -= Math.min(40, high * 12); mk.push(`${high} serious flag${high === 1 ? '' : 's'} still open.`); } else if (some) { marking -= Math.min(20, some * 5); mk.push(`${some} flag${some === 1 ? '' : 's'} still open.`); }
  const low = qs.filter((q) => q.ai?.confidence?.level === 'low').map((q) => q.number); if (low.length) mk.push(`Low confidence on question${low.length === 1 ? '' : 's'} ${low.join(', ')}.`);
  const differ = qs.filter((q) => q.ai?.secondOpinion && !q.ai.secondOpinion.agreed).map((q) => q.number); if (differ.length) { marking -= Math.min(30, differ.length * 10); mk.push(`A second marking disagreed on question${differ.length === 1 ? '' : 's'} ${differ.join(', ')}.`); }
  // 3 Scheme consistency: every question marked, within its maximum, criteria adding up, total adding up.
  const sc: string[] = []; let scheme100 = 100; const total = qs.reduce((a, q) => a + (effectiveMarks(q) ?? 0), 0);
  for (const sq of scheme.questions) if (!qs.some((q) => q.questionId === sq.id)) { scheme100 -= 25; sc.push(`Question ${sq.number} has no result.`); }
  for (const q of qs) {
    const m = effectiveMarks(q); if (m === null) { scheme100 -= 25; sc.push(`Question ${q.number} has no mark.`); continue; }
    if (m < 0 || m > q.maxMarks) { scheme100 -= 40; sc.push(`Question ${q.number}: ${m} is outside 0 to ${q.maxMarks}.`); }
    const crit = q.ai?.criterionResults ?? []; if (!q.override && crit.length) { const s = crit.reduce((a, c) => a + c.awardedMarks, 0); if (Math.abs(s - (q.ai?.awardedMarks ?? s)) > 0.01) { scheme100 -= 20; sc.push(`Question ${q.number}: the criteria add up to ${s}, not ${q.ai?.awardedMarks}.`); } }
  }
  if (total > scheme.totalMarks + 0.001) { scheme100 -= 30; sc.push(`The total ${total} is above the paper's ${scheme.totalMarks}.`); }
  if (qs.some((q) => q.override)) sc.push('Some marks were set by the lecturer (counted as consistent).');
  // 4 Annotation accuracy: marks tied to real answer locations instead of the summary page.
  const an: string[] = []; const answered = qs.filter((q) => q.ai?.answerFound !== false); const tied = answered.filter((q) => q.mappedElementIds.length > 0).length;
  let annotation = answered.length ? (tied / answered.length) * 100 : 100; const loose = answered.filter((q) => !q.mappedElementIds.length).map((q) => q.number);
  if (input.sub.fromChat && !tied) { annotation = 60; an.push('Located from the summary page only (the paper was marked in a chat).'); }
  if (loose.length) an.push(`Question${loose.length === 1 ? '' : 's'} ${loose.join(', ')} ${loose.length === 1 ? 'is' : 'are'} on the summary page because the answer's place is uncertain.`);
  // 5 Feedback completeness: a comment on every question, and a reason wherever marks were lost.
  const fb: string[] = []; const noFb = qs.filter((q) => (q.ai?.feedback ?? '').trim().length < 12 && !q.override).map((q) => q.number);
  const lostNoWhy = qs.filter((q) => { const m = effectiveMarks(q); return m !== null && m < q.maxMarks && !q.override && !(q.ai?.lostMarks || q.ai?.correction); }).map((q) => q.number);
  let feedback = 100 - (qs.length ? (noFb.length / qs.length) * 60 : 0) - (qs.length ? (lostNoWhy.length / qs.length) * 40 : 0);
  if (noFb.length) fb.push(`No feedback on question${noFb.length === 1 ? '' : 's'} ${noFb.join(', ')}.`); if (lostNoWhy.length) fb.push(`No reason given for the marks lost on question${lostNoWhy.length === 1 ? '' : 's'} ${lostNoWhy.join(', ')}.`);
  // 6 Presentation: the marked paper exists and shows every page.
  const pr: string[] = []; let presentation = input.markedPaper ? 100 : 40; if (!input.markedPaper) pr.push('The marked paper has not been drawn yet.');
  const measures: QualityMeasure[] = [
    { key: 'recognition', label: 'Recognition', score: clamp(recognition), reasons: rec }, { key: 'marking', label: 'Marking confidence', score: clamp(marking), reasons: mk },
    { key: 'scheme', label: 'Scheme consistency', score: clamp(scheme100), reasons: sc }, { key: 'annotation', label: 'Annotation placement', score: clamp(annotation), reasons: an },
    { key: 'feedback', label: 'Feedback completeness', score: clamp(feedback), reasons: fb }, { key: 'presentation', label: 'Document presentation', score: clamp(presentation), reasons: pr },
  ];
  const lowest = Math.min(...measures.map((m) => m.score));
  return { overall: lowest < 50 ? 'review' : lowest < 75 ? 'check' : 'good', lowest, measures, note: QUALITY_NOTE };
}
