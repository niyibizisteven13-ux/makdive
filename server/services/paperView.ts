import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Records } from './records/service.js';
import type { OwnedRecordStore } from './storage/ownedRecordStore.js';
import type { ExamRecord } from './exams/types.js';

/**
 * Showing a marked paper in the AI chat. The chat shows a small page (see paperViewer.ts) that loads the student's pages as pictures. Each picture
 * address carries a signed, short-lived pass for ONE paper, so the page needs no sign-in and a copied address stops working after two hours.
 */
const TTL_MS = 2 * 3_600_000;
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const mac = (secret: string, body: string) => createHmac('sha256', secret).update(`paper:${body}`).digest('base64url');

export function signPaper(secret: string, p: { u: string; reg: string; entry: string }, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...p, e: now + TTL_MS })).toString('base64url'); return `${body}.${mac(secret, body)}`;
}
export function readPaper(secret: string, token: string, now = Date.now()): { u: string; reg: string; entry: string } | null {
  const [body, sig] = String(token).split('.'); if (!body || !sig) return null;
  const want = Buffer.from(mac(secret, body)), got = Buffer.from(sig); if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try { const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u: string; reg: string; entry: string; e: number }; return v.e > now ? { u: v.u, reg: v.reg, entry: v.entry } : null; } catch { return null; }
}

export interface PaperViewDeps { records: Records; exams: OwnedRecordStore<ExamRecord>; secret: string; baseUrl: () => string }
export interface PaperViewData {
  ready: boolean; message?: string;
  exam?: { title: string; course: string | null }; student?: { registrationNumber: string; idLabel: string };
  total?: number; maxTotal?: number; percent?: number; grade?: string; approved?: boolean; released?: boolean;
  questions?: Array<{ number: string; marks: number | null; maxMarks: number; pages: number[] }>;
  /** Addresses are `${pagesUrl}/{marked|original}/{page}?w={640|1100|1800|2600}&e=1`. `version` changes when the marked paper is rebuilt. */
  pagesUrl?: string; markedPages?: number; originalPages?: number; version?: string;
  examId?: string; canChange?: boolean;
}

export function createPaperView(deps: PaperViewDeps) {
  /** Registration numbers only: names never go to the AI app. */
  async function show(userId: string, examId: string, reg: string): Promise<PaperViewData> {
    const exam = await deps.exams.get(examId, userId); if (!exam) return { ready: false, message: 'No such examination.' };
    const sub = exam.submissions.find((s) => norm(s.candidateId ?? '') === norm(reg)); if (!sub) return { ready: false, message: `No paper for ${reg} in this examination.` };
    const rec = await deps.records.student(userId, sub.candidateId!).catch(() => null);
    const entry = rec?.entries.find((e) => e.examId === examId);
    if (!rec || !entry) return { ready: false, message: 'This paper is not in the records yet. It is saved as soon as it is marked. Try again in a moment.' };
    if (!entry.hasMarked) return { ready: false, message: 'The marked paper is still being drawn. Try again in about a minute.' };
    const [markedPages, originalPages] = await Promise.all([deps.records.pageCountOf(userId, rec.registrationNumber, entry.entryId, 'marked').catch(() => 0), entry.hasOriginal ? deps.records.pageCountOf(userId, rec.registrationNumber, entry.entryId, 'original').catch(() => 0) : 0]);
    const where = new Map<string, number[]>(); for (const p of exam.pages ?? []) if (p.submissionId === sub.id) for (const q of p.questions ?? []) where.set(q, [...(where.get(q) ?? []), p.n]);
    const token = signPaper(deps.secret, { u: userId, reg: rec.registrationNumber, entry: entry.entryId });
    return { ready: true, exam: { title: entry.examTitle, course: entry.course }, student: { registrationNumber: rec.registrationNumber, idLabel: entry.idLabel ?? 'Registration number' },
      total: entry.total, maxTotal: entry.maxTotal, percent: entry.percent, grade: entry.grade, approved: entry.approval === 'approved', released: entry.published,
      questions: entry.questions.map((q) => ({ number: q.number, marks: q.marks, maxMarks: q.maxMarks, pages: where.get(q.number) ?? [] })),
      pagesUrl: `${deps.baseUrl().replace(/\/$/, '')}/api/paper/${token}`, markedPages, originalPages, version: entry.markedStamp ?? entry.stamp, examId, canChange: true };
  }
  /** The picture for one page, for a signed address. */
  async function picture(token: string, which: 'marked' | 'original', n: number, opts: { width?: number; enhance?: boolean }) {
    const p = readPaper(deps.secret, token); if (!p) return null;
    return deps.records.pageImage(p.u, p.reg, p.entry, which, n, opts);
  }
  return { show, picture };
}
export type PaperView = ReturnType<typeof createPaperView>;
