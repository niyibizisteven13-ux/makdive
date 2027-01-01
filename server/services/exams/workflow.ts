import type { ExamRecord, PageEntry, Submission } from './types.js';
import { currentSummaries } from './results.js';

/**
 * The one-command workflow, the decisions that do not need the database: which scripts are really pages of one student (only when the paper itself
 * proves it), and the report of what is done and what needs the lecturer.
 *
 * Grouping is deliberately strict. Pages are combined automatically ONLY when the printed page numbers prove it: a script that says "Page 1 of 3"
 * but holds one page, and scripts with no identity of their own whose printed numbers are exactly the missing 2 and 3. Anything weaker (for example "uploaded
 * right after it") is reported as a suggestion for the lecturer, never done. Different students are never merged because they were uploaded together.
 */
export interface GroupProposal { primary: string; members: string[]; certainty: 'certain' | 'suggested'; reason: string }

const pagesOf = (exam: ExamRecord, s: Submission): PageEntry[] => (exam.pages ?? []).filter((p) => p.submissionId === s.id).sort((a, b) => a.n - b.n);
const numbers = (ps: PageEntry[]) => ps.map((p) => p.printedNo ?? null);

export function proposeGroups(exam: ExamRecord, isPlaceholder: (s: Submission) => boolean, isReleased: (id: string) => boolean): GroupProposal[] {
  const subs = exam.submissions.filter((s) => !s.fromChat && s.fileId && !isReleased(s.id));
  const info = new Map(subs.map((s) => { const ps = pagesOf(exam, s); const nums = numbers(ps); return [s.id, { ps, nums: nums as number[], read: ps.length === s.pages && ps.every((p) => p.read), known: nums.length > 0 && nums.every((n) => n !== null), of: Math.max(0, ...ps.map((p) => p.printedOf ?? 0)) }] as const; }));
  const marked = (s: Submission) => !!exam.results[s.id];
  const out: GroupProposal[] = []; const used = new Set<string>();

  // Certain: the printed page numbers prove which script the loose pages belong to.
  const orphans = subs.filter((s) => { const i = info.get(s.id)!; return isPlaceholder(s) && !marked(s) && i.read && i.known && Math.min(...i.nums) >= 2; });
  const wanting = subs.filter((s) => { const i = info.get(s.id)!; return !marked(s) && i.read && i.known && i.of > s.pages && Math.min(...i.nums) === 1; });
  const missing = (s: Submission) => { const i = info.get(s.id)!; const have = new Set(i.nums); return Array.from({ length: i.of }, (_, k) => k + 1).filter((n) => !have.has(n)); };
  const claims = new Map<string, Submission[]>();
  for (const o of orphans) {
    const on = info.get(o.id)!.nums; const fits = wanting.filter((p) => p.id !== o.id && on.every((n) => missing(p).includes(n)));
    if (fits.length === 1) { const list = claims.get(fits[0].id) ?? []; list.push(o); claims.set(fits[0].id, list); }
  }
  for (const [pid, members] of claims) {
    const p = wanting.find((x) => x.id === pid)!; const nums = members.flatMap((m) => info.get(m.id)!.nums).sort((a, b) => a - b);
    if (new Set(nums).size !== nums.length) continue; // two loose scripts claim the same page number: not certain
    out.push({ primary: pid, members: members.map((m) => m.id), certainty: 'certain', reason: `${p.candidateId} says it has ${info.get(pid)!.of} pages but holds ${p.pages}. ${members.map((m) => m.candidateId).join(' and ')} have no identity of their own and carry the missing page number${nums.length === 1 ? '' : 's'} ${nums.join(', ')}.` });
    used.add(pid); for (const m of members) used.add(m.id);
  }

  // Suggested only: no identity of its own and uploaded right after a script that has one. Reported for the lecturer, never done by itself.
  for (let i = 1; i < exam.submissions.length; i++) {
    const s = exam.submissions[i];
    if (s.fromChat || used.has(s.id) || !isPlaceholder(s) || isReleased(s.id)) continue;
    const prev = [...exam.submissions.slice(0, i)].reverse().find((x) => !x.fromChat && !isPlaceholder(x));
    if (!prev || used.has(prev.id) || isReleased(prev.id)) continue;
    const g = out.find((x) => x.primary === prev.id && x.certainty === 'suggested');
    if (g) g.members.push(s.id); else out.push({ primary: prev.id, members: [s.id], certainty: 'suggested', reason: '' });
  }
  const label = (id: string) => exam.submissions.find((x) => x.id === id)?.candidateId ?? id;
  return out.map((g) => (g.certainty === 'suggested' ? { ...g, reason: `${g.members.map(label).join(' and ')} ${g.members.length === 1 ? 'has' : 'have'} no identity of ${g.members.length === 1 ? 'its' : 'their'} own and ${g.members.length === 1 ? 'was' : 'were'} uploaded after ${label(g.primary)}. ${g.members.length === 1 ? 'It may be a continuation page' : 'They may be continuation pages'}, but nothing on the paper proves it.` } : g));
}

export interface WorkflowStages { received: number; identified: number; pagesTotal: number; pagesOrganized: number; merged: number; marking: number; marksSaved: number; annotated: number; completed: number; exceptions: number }
export interface WorkflowException { candidateId: string | null; type: 'no_scheme' | 'unidentified' | 'possible_continuation' | 'failed' | 'needs_review' | 'missing_page' | 'not_marked' | 'marked_paper_pending' | 'different_test' | 'unable_to_assess'; detail: string; action: string; members?: string[] }

export function stagesOf(exam: ExamRecord, isPlaceholder: (s: Submission) => boolean, exceptions: number): WorkflowStages {
  const subs = exam.submissions.filter((s) => !s.fromChat); const latest = exam.artifacts.find((a) => a.status === 'ready');
  return { received: exam.submissions.length, identified: subs.filter((s) => !isPlaceholder(s)).length + exam.submissions.filter((s) => s.fromChat).length, pagesTotal: subs.reduce((a, s) => a + s.pages, 0), pagesOrganized: (exam.pages ?? []).filter((p) => subs.some((s) => s.id === p.submissionId)).length,
    merged: (exam.merges ?? []).filter((m) => !m.undoneAt).length, marking: exam.submissions.filter((s) => ['validating', 'recognizing', 'matching_questions', 'marking', 'verifying', 'generating_artifacts'].includes(s.state)).length,
    marksSaved: Object.keys(exam.results).length, annotated: exam.submissions.filter((s) => latest?.candidatePdfs?.[s.id]).length, completed: currentSummaries(exam).summaries.filter((x) => x.complete).length, exceptions };
}


// ── AI recognition of which scripts are one student's, with a check in code that must also pass ───────────────────────────────────────────────────────

export interface ScriptDigest { id: string; label: string; pages: number; placeholder: boolean; labels: number[]; head: string; tail: string }

/** Question numbers a transcript shows, in order ("1)", "Q2.", "Question 3:"). */
export function labelsIn(lines: string[]): number[] {
  const out: number[] = [];
  for (const l of lines) { const m = /^\s*(?:q(?:uestion)?\.?\s*)?(\d{1,2})\s*[).:]/i.exec(l); if (m) out.push(Number(m[1])); }
  return out;
}

/**
 * The paper itself must show the order fits: the first script stops at question k, and each next script carries on at k or k+1 (or, with no question
 * number, is the rest of an answer still being written). A script with an identity of its own is never a continuation. This is checked in code whatever the AI said.
 */
export function continuityOk(primary: ScriptDigest, members: ScriptDigest[]): { ok: boolean; why: string } {
  if (!members.length) return { ok: false, why: 'no pages to add' };
  if (!primary.labels.length) return { ok: false, why: `${primary.label} shows no question numbers to continue from` };
  let cursor = Math.max(...primary.labels);
  for (const m of members) {
    if (!m.placeholder) return { ok: false, why: `${m.label} has an identity of its own` };
    if (!m.head.trim()) return { ok: false, why: `${m.label} has no readable writing` };
    if (m.labels.length) { const first = m.labels[0]; if (first !== cursor && first !== cursor + 1) return { ok: false, why: `${m.label} starts at question ${first}, which does not follow question ${cursor}` }; cursor = Math.max(cursor, ...m.labels); }
  }
  return { ok: true, why: `question numbers run on without a gap (${primary.label} ends at ${Math.max(...primary.labels)})` };
}

export const AI_GROUP_SYSTEM = `You decide which scanned exam scripts are the pages of ONE student. Each script below is a file that was uploaded on its own. Some are the first page of a student's paper; others are later pages of the same paper that were saved separately.
Group scripts ONLY when the writing itself shows they are the same paper: the same name or number written on them, printed page numbers that continue, or the question numbers and the sentence flow running on from one to the next (a script that starts in the middle of an answer, or at the next question number, with no name of its own).
Uploaded at the same time or next to each other is NOT evidence. A script that shows its own name or number is a different student from one that shows another. If you are not sure, do not group: say so. List the scripts of a group in page order. Give a confidence from 0 to 1 and the evidence you used.`;
export const AI_GROUP_SCHEMA = { type: 'object', additionalProperties: false, required: ['groups'], properties: { groups: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['scripts', 'confidence', 'evidence'], properties: { scripts: { type: 'array', items: { type: 'string' }, minItems: 2 }, confidence: { type: 'number' }, evidence: { type: 'string' } } } } } } as const;
