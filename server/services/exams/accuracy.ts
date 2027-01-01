import type { ExamRecord, QuestionResult } from './types.js';
import { courseCodeOf } from './identity.js';
import { assessmentState } from './results.js';

/**
 * The marking accuracy laboratory. The lecturer gives the marks a human examiner gave to scripts Makdive also marked; this compares them with the AI's FIRST
 * marks (not the marks after the lecturer changed them) and reports how close they are, where they differ, and whether Makdive's own warnings caught the
 * differences. It is a measurement, not a promise: a small sample says little, and the human marks are only as good as the human.
 */
export interface Pair { candidateId: string; question: string; max: number; ai: number | null; human: number; flagged: boolean; state: string; why: string }
export interface Metrics {
  comparisons: number; unassessed: number; exactPercent: number | null; closePercent: number | null; meanAbsoluteError: number | null; meanErrorPercentOfMax: number | null; bias: number | null; overMarkedPercent: number | null; underMarkedPercent: number | null;
  warnings: { disagreements: number; caught: number; caughtPercent: number | null; flaggedPairs: number; flaggedThatDisagreed: number; flaggedPrecisionPercent: number | null };
}
export interface AccuracyReport {
  examId: string; title: string; course: string | null; importedAt: string | null; scripts: number; overall: Metrics;
  totals: { scripts: number; within5PercentOfMax: number | null; meanAbsoluteDifference: number | null } ;
  perQuestion: Array<{ question: string; comparisons: number; exactPercent: number | null; meanAbsoluteError: number | null; bias: number | null; maxMarks: number }>;
  biggestDisagreements: Pair[];
  consistency: { questionsMarkedMoreThanOnce: number; identicalPercent: number | null };
  recognition: { readingsCorrectedByLecturer: number; scriptsWithCorrections: number };
  sample: { level: 'none' | 'too_few' | 'indicative' | 'useful'; note: string };
  note: string;
}

const r1 = (n: number) => Math.round(n * 10) / 10; const r2 = (n: number) => Math.round(n * 100) / 100;
const tol = (max: number) => Math.max(0.5, 0.1 * max);
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function pairsOf(exam: ExamRecord): Pair[] {
  const lab = exam.lab?.humanMarks ?? {}; const out: Pair[] = [];
  for (const sub of exam.submissions) {
    const res = exam.results[sub.id]; if (!res) continue;
    const human = lab[key(sub.candidateId)] ?? (sub.candidateName ? lab[key(sub.candidateName)] : undefined); if (!human) continue;
    for (const q of res.questions) {
      const h = human[q.number]; if (typeof h !== 'number') continue;
      const st = assessmentState(q); const ai = q.ai?.awardedMarks ?? null;
      const flagged = st.state !== 'verified' || (q.ai?.reviewFlags.length ?? 0) > 0 || (q.ai?.confidence?.level ?? 'high') !== 'high';
      out.push({ candidateId: sub.candidateId, question: q.number, max: q.maxMarks, ai, human: h, flagged, state: st.state, why: (q.ai?.lostMarks || q.ai?.feedback || '').replace(/\s+/g, ' ').slice(0, 140) });
    }
  }
  return out;
}

export function metricsOf(pairs: Pair[]): Metrics {
  const both = pairs.filter((p) => p.ai !== null); const n = both.length; const unassessed = pairs.length - n;
  const diff = (p: Pair) => (p.ai as number) - p.human;
  const exact = both.filter((p) => Math.abs(diff(p)) < 1e-9).length; const close = both.filter((p) => Math.abs(diff(p)) <= tol(p.max) + 1e-9).length;
  const dis = both.filter((p) => Math.abs(diff(p)) > tol(p.max) + 1e-9); const caught = dis.filter((p) => p.flagged).length; const flagged = both.filter((p) => p.flagged);
  const pct = (a: number, b: number) => (b ? r1((100 * a) / b) : null);
  return {
    comparisons: n, unassessed, exactPercent: pct(exact, n), closePercent: pct(close, n),
    meanAbsoluteError: n ? r2(both.reduce((a, p) => a + Math.abs(diff(p)), 0) / n) : null, meanErrorPercentOfMax: n ? r1(both.reduce((a, p) => a + (p.max ? Math.abs(diff(p)) / p.max : 0), 0) / n * 100) : null,
    bias: n ? r2(both.reduce((a, p) => a + diff(p), 0) / n) : null, overMarkedPercent: pct(both.filter((p) => diff(p) > 1e-9).length, n), underMarkedPercent: pct(both.filter((p) => diff(p) < -1e-9).length, n),
    warnings: { disagreements: dis.length, caught, caughtPercent: pct(caught, dis.length), flaggedPairs: flagged.length, flaggedThatDisagreed: flagged.filter((p) => Math.abs(diff(p)) > tol(p.max) + 1e-9).length, flaggedPrecisionPercent: pct(flagged.filter((p) => Math.abs(diff(p)) > tol(p.max) + 1e-9).length, flagged.length) },
  };
}

export function sampleNote(n: number): AccuracyReport['sample'] {
  if (!n) return { level: 'none', note: 'No comparisons yet: give the marks a human examiner gave to scripts Makdive marked.' };
  if (n < 30) return { level: 'too_few', note: `Only ${n} comparison${n === 1 ? '' : 's'}: too few to conclude anything. Use at least 30, and ideally several hundred across different students and questions.` };
  if (n < 150) return { level: 'indicative', note: `${n} comparisons: indicative only. A result from one exam, one marker and one subject does not show how Makdive performs elsewhere.` };
  return { level: 'useful', note: `${n} comparisons: a reasonable sample for this exam. It still says nothing about other subjects, handwriting or examiners.` };
}

export function accuracyReport(exam: ExamRecord): AccuracyReport {
  const pairs = pairsOf(exam); const overall = metricsOf(pairs);
  const scripts = new Set(pairs.map((p) => p.candidateId)); const byQ = new Map<string, Pair[]>();
  for (const p of pairs) byQ.set(p.question, [...(byQ.get(p.question) ?? []), p]);
  // Total marks per script, only where every question has both marks.
  const totals: number[] = []; const maxes: number[] = [];
  for (const id of scripts) { const ps = pairs.filter((p) => p.candidateId === id); if (ps.some((p) => p.ai === null)) continue; totals.push(Math.abs(ps.reduce((a, p) => a + (p.ai as number) - p.human, 0))); maxes.push(ps.reduce((a, p) => a + p.max, 0)); }
  // Consistency between markings: the same question marked by the AI more than once (a re-mark) and whether it gave the same mark.
  let multi = 0, same = 0; for (const sub of exam.submissions) for (const q of exam.results[sub.id]?.questions ?? []) { const ai = q.history.filter((h) => h.kind === 'ai_mark' || h.kind === 'ai_remark').map((h) => h.after); if (ai.length >= 2) { multi++; if (new Set(ai).size === 1) same++; } }
  const corrected = exam.audit.filter((a) => a.type === 'transcription_correction');
  return {
    examId: exam.id, title: exam.title, course: exam.course ?? null, importedAt: exam.lab?.importedAt ?? null, scripts: scripts.size, overall,
    totals: { scripts: totals.length, within5PercentOfMax: totals.length ? r1((100 * totals.filter((d, i) => maxes[i] && d / maxes[i] <= 0.05).length) / totals.length) : null, meanAbsoluteDifference: totals.length ? r2(totals.reduce((a, b) => a + b, 0) / totals.length) : null },
    perQuestion: [...byQ.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([question, ps]) => { const m = metricsOf(ps); return { question, comparisons: m.comparisons, exactPercent: m.exactPercent, meanAbsoluteError: m.meanAbsoluteError, bias: m.bias, maxMarks: ps[0].max }; }),
    biggestDisagreements: pairs.filter((p) => p.ai !== null).sort((a, b) => Math.abs((b.ai as number) - b.human) / (b.max || 1) - Math.abs((a.ai as number) - a.human) / (a.max || 1)).filter((p) => Math.abs((p.ai as number) - p.human) > tol(p.max) + 1e-9).slice(0, 8),
    consistency: { questionsMarkedMoreThanOnce: multi, identicalPercent: multi ? r1((100 * same) / multi) : null },
    recognition: { readingsCorrectedByLecturer: corrected.length, scriptsWithCorrections: new Set(corrected.map((a) => a.submissionId)).size },
    sample: sampleNote(overall.comparisons),
    note: 'Compared with the AI\\u2019s first marks, before any change by the lecturer. "Close" means within 10% of the question\\u2019s marks (at least half a mark). Human marks are treated as the reference, but examiners also differ from each other.',
  };
}

/** The same measures for all of a lecturer's exams with human marks, grouped by course (subject). */
export function accuracyByCourse(exams: ExamRecord[]) {
  const groups = new Map<string, Pair[]>(); const titles = new Map<string, string[]>();
  for (const e of exams) { const ps = pairsOf(e); if (!ps.length) continue; const code = courseCodeOf(e.course) ?? courseCodeOf(e.title) ?? (e.course ?? e.title); groups.set(code, [...(groups.get(code) ?? []), ...ps]); titles.set(code, [...(titles.get(code) ?? []), e.title]); }
  return [...groups.entries()].map(([course, ps]) => ({ course, exams: titles.get(course)!, metrics: metricsOf(ps), sample: sampleNote(metricsOf(ps).comparisons) }));
}
export type { QuestionResult };
