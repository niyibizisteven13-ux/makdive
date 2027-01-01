import type { MarkingScheme } from './scheme.js';
import type { CandidateResult } from './types.js';
import { assessmentState, effectiveMarks } from './results.js';

/** What went wrong across the class, and whether equal answers got equal marks. Both work from marks and reasons already stored; nothing is sent to an AI. */
const r2 = (n: number) => Math.round(n * 100) / 100;
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}.%+\-*/^=\s]/gu, ' ').replace(/\s+/g, ' ').trim();

export interface Mistake { reason: string; scripts: number; examples: string[] }
export interface CriterionMiss { criterion: string; maxMarks: number; lostBy: number; of: number; percentLost: number; commonReasons: Mistake[] }
export interface QuestionMistakes { question: string; maxMarks: number; scripts: number; averagePercent: number | null; criteria: CriterionMiss[]; unableToAssess: number; flagged: Array<{ flag: string; scripts: number }>; themes: Mistake[] }

/** Groups reasons that say nearly the same thing (same words, ignoring numbers and small words) so "sign error" and "Sign error in step 2" count together. */
const STOP = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'to', 'is', 'was', 'for', 'and', 'or', 'but', 'not', 'no', 'has', 'have', 'did', 'does', 'student', 'answer', 'candidate', 'it', 'their', 'they', 'this', 'that', 'with', 'by', 'at', 'as']);
export const themeKey = (reason: string): string => [...new Set(norm(reason).replace(/\d+(\.\d+)?/g, ' ').split(' ').filter((w) => w.length > 2 && !STOP.has(w)).map((w) => w.replace(/(ing|ed|es|s)$/, '')))].sort().slice(0, 6).join(' ');

export function commonMistakes(scheme: MarkingScheme, results: CandidateResult[], limit = 5): QuestionMistakes[] {
  return scheme.questions.map((sq) => {
    const rows = results.map((r) => ({ id: r.candidateId, q: r.questions.find((x) => x.questionId === sq.id) })).filter((x) => x.q);
    const marked = rows.filter((x) => effectiveMarks(x.q!) !== null);
    const avg = marked.length && sq.maxMarks ? (100 * marked.reduce((a, x) => a + (effectiveMarks(x.q!) ?? 0), 0)) / (marked.length * sq.maxMarks) : null;
    const criteria: CriterionMiss[] = [];
    for (const c of sq.criteria) {
      const seen = rows.filter((x) => x.q!.ai?.criterionResults?.some((cr) => cr.criterionId === c.id));
      const lost = seen.map((x) => ({ id: x.id, cr: x.q!.ai!.criterionResults.find((cr) => cr.criterionId === c.id)! })).filter((x) => x.cr.awardedMarks < c.marks - 1e-9);
      if (!lost.length) continue;
      const themes = new Map<string, Mistake>();
      for (const l of lost) { const k = themeKey(l.cr.reason) || 'no reason given'; const t = themes.get(k) ?? { reason: (l.cr.note || l.cr.reason || 'No reason given').slice(0, 140), scripts: 0, examples: [] }; t.scripts++; if (t.examples.length < 5) t.examples.push(l.id); themes.set(k, t); }
      criteria.push({ criterion: c.description.slice(0, 160), maxMarks: c.marks, lostBy: lost.length, of: seen.length, percentLost: r2((100 * lost.length) / seen.length), commonReasons: [...themes.values()].sort((a, b) => b.scripts - a.scripts).slice(0, limit) });
    }
    criteria.sort((a, b) => b.percentLost - a.percentLost);
    const flags = new Map<string, number>(); for (const x of rows) for (const f of [...(x.q!.mappingFlags ?? []), ...(x.q!.ai?.reviewFlags ?? [])]) flags.set(f.code, (flags.get(f.code) ?? 0) + 1);
    // Themes from the marker's overall notes on questions that lost marks, for questions marked by level or without criteria.
    const themes = new Map<string, Mistake>();
    for (const x of rows) { const m = effectiveMarks(x.q!); const why = x.q!.ai?.lostMarks || x.q!.ai?.feedback; if (m === null || m >= sq.maxMarks - 1e-9 || !why || (sq.marking === 'criteria' && sq.criteria.length)) continue; const k = themeKey(why) || 'x'; const t = themes.get(k) ?? { reason: why.slice(0, 140), scripts: 0, examples: [] }; t.scripts++; if (t.examples.length < 5) t.examples.push(x.id); themes.set(k, t); }
    return { question: sq.number, maxMarks: sq.maxMarks, scripts: rows.length, averagePercent: avg === null ? null : r2(avg), criteria: criteria.slice(0, limit), unableToAssess: rows.filter((x) => assessmentState(x.q!).state === 'unable').length, flagged: [...flags].map(([flag, scripts]) => ({ flag, scripts })).sort((a, b) => b.scripts - a.scripts).slice(0, 5), themes: [...themes.values()].sort((a, b) => b.scripts - a.scripts).slice(0, limit) };
  }).filter((q) => q.scripts > 0);
}

/* ── Consistency: similar answers, different marks ───────────────────────────── */
export interface Answer { id: string; text: string }
export interface Inconsistency { question: string; a: { script: string; marks: number }; b: { script: string; marks: number }; similarity: number; markGap: number; gapPercentOfQuestion: number; why: string }
const tokens = (s: string) => norm(s).split(' ').filter(Boolean);
const shingles = (t: string[]) => { const out = new Set<string>(); if (t.length < 3) { for (const w of t) out.add(w); return out; } for (let i = 0; i + 2 < t.length + 0; i++) out.add(`${t[i]} ${t[i + 1]} ${t[i + 2]}`); return out; };
export function similarity(a: string, b: string): number {
  const ta = tokens(a), tb = tokens(b); if (!ta.length || !tb.length) return 0; if (ta.join(' ') === tb.join(' ')) return 1;
  const sa = new Set(ta), sb = new Set(tb); let inter = 0; for (const w of sa) if (sb.has(w)) inter++; const jac = inter / (sa.size + sb.size - inter);
  const ha = shingles(ta), hb = shingles(tb); let si = 0; for (const w of ha) if (hb.has(w)) si++; const shj = ha.size + hb.size - si ? si / (ha.size + hb.size - si) : 0;
  return r2(0.5 * jac + 0.5 * shj);
}

export interface ConsistencyOptions { minSimilarity?: number; minGapPercent?: number; limit?: number }
export function consistency(scheme: MarkingScheme, results: CandidateResult[], opt: ConsistencyOptions = {}) {
  const minSim = opt.minSimilarity ?? 0.8, minGap = opt.minGapPercent ?? 20, limit = opt.limit ?? 30; const found: Inconsistency[] = []; const checked: Array<{ question: string; answersCompared: number; pairsChecked: number }> = []; const skipped: string[] = [];
  for (const sq of scheme.questions) {
    const rows = results.map((r) => { const q = r.questions.find((x) => x.questionId === sq.id); const text = q?.ai?.answerAsRead ?? ''; const m = q ? effectiveMarks(q) : null; return { id: r.candidateId, text, m, decided: !!q && (!!q.override || !!q.confirmed) }; }).filter((x) => x.m !== null && tokens(x.text).length > 0);
    if (rows.length < 2) { skipped.push(sq.number); continue; }
    let pairs = 0;
    for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i], b = rows[j]; const long = Math.min(tokens(a.text).length, tokens(b.text).length) >= 6; const exact = norm(a.text) === norm(b.text); if (!long && !exact) continue; pairs++;
      const sim = exact ? 1 : similarity(a.text, b.text); if (sim < minSim) continue;
      const gap = Math.abs(a.m! - b.m!); const pct = sq.maxMarks ? (100 * gap) / sq.maxMarks : 0; if (pct < minGap) continue;
      found.push({ question: sq.number, a: { script: a.id, marks: a.m! }, b: { script: b.id, marks: b.m! }, similarity: sim, markGap: r2(gap), gapPercentOfQuestion: r2(pct), why: exact ? 'The two answers read the same, yet the marks differ.' : `The two answers are ${Math.round(sim * 100)}% alike in wording, yet the marks differ.` });
    }
    checked.push({ question: sq.number, answersCompared: rows.length, pairsChecked: pairs });
  }
  found.sort((x, y) => y.gapPercentOfQuestion * y.similarity - x.gapPercentOfQuestion * x.similarity);
  return { inconsistencies: found.slice(0, limit), totalFound: found.length, checked, notCompared: skipped, settings: { minSimilarity: minSim, minGapPercent: minGap },
    note: 'Similar wording with different marks is a reason to look again, not proof of an error: a small difference in a formula or a number can justify a different mark. Makdive compares the transcribed words only, not diagrams. Equal wording can also mean students shared a source; this tool does not judge that.' };
}
