import type { OwnedRecord } from '../storage/ownedRecordStore.js';
import { courseCodeOf } from './identity.js';

/**
 * Correction memory. When a lecturer changes a mark, Makdive remembers what the question was, what the AI gave and what the lecturer decided (and why).
 * Later marking for the SAME lecturer, in the same exam or the same course, is shown those decisions so it judges similar answers the way the lecturer does.
 *
 * What is kept: question number, the question's wording from the lecturer's own marking scheme, the marks, and the lecturer's reason. What is never kept: student
 * names, registration numbers, answers or pictures. It is used only for that lecturer's own marking, never to train any model, never shared, can be turned off per exam,
 * and can be deleted at any time. It never overrides the official marking scheme.
 */
export interface CorrectionRecord extends OwnedRecord { examId: string; course: string | null; question: string; questionText: string; maxMarks: number; before: number | null; after: number; reason: string }

/** The lessons to show the marker, newest first, one per question and direction, for this exam and other exams of the same course. */
export function correctionLines(all: CorrectionRecord[], exam: { id: string; course?: string | null; title: string }, max = 8): string[] {
  const code = courseCodeOf(exam.course) ?? courseCodeOf(exam.title);
  const mine = all.filter((c) => c.examId === exam.id || (!!code && (courseCodeOf(c.course) === code)))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const seen = new Set<string>(); const out: string[] = [];
  for (const c of mine) {
    const dir = c.before === null ? 'set' : c.after > c.before ? 'up' : 'down'; const k = `${c.examId === exam.id ? 'same' : 'course'}|${c.question}|${dir}`; if (seen.has(k)) continue; seen.add(k);
    const where = c.examId === exam.id ? `Question ${c.question}` : `Question ${c.question} (an earlier exam of this course)`;
    out.push(`${where}${c.questionText ? ` ("${c.questionText.replace(/\s+/g, ' ').slice(0, 120)}")` : ''}, worth ${c.maxMarks}: the AI gave ${c.before === null ? 'no mark' : c.before}, the lecturer decided ${c.after}${c.reason.trim() ? `, because: ${c.reason.replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''}.`);
    if (out.length >= max) break;
  }
  return out;
}
