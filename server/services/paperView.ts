import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Records } from './records/service.js';
import type { OwnedRecordStore } from './storage/ownedRecordStore.js';
import type { ExamRecord } from './exams/types.js';
import { classify, logPaper, newRequestId, singleFlight, withDeadline, type FailureKind } from './reliability.js';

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

export interface PaperViewDeps { records: Records; exams: OwnedRecordStore<ExamRecord>; secret: string; baseUrl: () => string; /** Files the exam's current marked papers into the student records (one run at a time per exam). */ sync?: (userId: string, examId: string) => Promise<unknown>; syncDeadlineMs?: number }
export interface PaperViewData {
  ready: boolean; message?: string;
  /** ready: open it. generating: the marked paper is still being drawn, ask again shortly (safe to repeat). not_saved: marked but not filed yet. Otherwise the kind of failure. */
  state?: 'ready' | 'generating' | 'not_saved' | FailureKind; /** The filed copy is older than the newest drawing and is being brought up to date: what you see may be the previous drawing. */ updating?: boolean; retryable?: boolean; retryAfterSeconds?: number; requestId?: string;
  exam?: { title: string; course: string | null }; student?: { registrationNumber: string; idLabel: string };
  total?: number; maxTotal?: number; percent?: number; grade?: string; approved?: boolean; released?: boolean;
  questions?: Array<{ number: string; marks: number | null; maxMarks: number; pages: number[] }>;
  /** Addresses are `${pagesUrl}/{marked|original}/{page}?w={640|1100|1800|2600}&e=1`. `version` changes when the marked paper is rebuilt. */
  pagesUrl?: string; markedPages?: number; originalPages?: number; version?: string;
  examId?: string; canChange?: boolean;
}

export function createPaperView(deps: PaperViewDeps) {
  /** Registration numbers only: names never go to the AI app. */
  const syncing = new Map<string, Promise<unknown>>();
  const seeded = new Set<string>();
  async function show(userId: string, examId: string, reg: string): Promise<PaperViewData> {
    const requestId = newRequestId(); const t0 = Date.now(); let version: string | undefined; let retries = 0;
    const done = (r: PaperViewData, result: string, reason?: string): PaperViewData => { logPaper({ requestId, op: 'show', examId, reg, version, ms: Date.now() - t0, retries, result, reason }); return { ...r, requestId }; };
    try {
      const exam = await deps.exams.get(examId, userId); if (!exam) return done({ ready: false, state: 'not_found', retryable: false, message: 'No such examination.' }, 'not_found', 'exam');
      const sub = exam.submissions.find((s) => norm(s.candidateId ?? '') === norm(reg)); if (!sub) return done({ ready: false, state: 'not_found', retryable: false, message: `No paper for ${reg} in this examination.` }, 'not_found', 'script');
      // The records hold a filed copy of the marked paper. If the exam has drawn a newer one (new marks, a new reading), file it first, once, however many windows ask.
      const art = exam.artifacts.find((a) => a.status === 'ready'); const want = art?.candidatePdfStamps?.[sub.id]; const res = exam.results[sub.id];
      let rec = await deps.records.student(userId, sub.candidateId!).catch(() => null); let entry = rec?.entries.find((e) => e.examId === examId);
      if (deps.sync && res && want && (!entry || entry.markedStamp !== want)) {
        await withDeadline(singleFlight(syncing, `${userId}:${examId}`, () => deps.sync!(userId, examId) as Promise<unknown>), deps.syncDeadlineMs ?? 15_000, 'Filing the marked paper').catch(() => undefined);
        rec = await deps.records.student(userId, sub.candidateId!).catch(() => null); entry = rec?.entries.find((e) => e.examId === examId);
      }
      if (!rec || !entry) return done({ ready: false, state: res ? 'generating' : 'not_saved', retryable: true, retryAfterSeconds: 20, message: res ? 'The marked paper is being filed. Try again in about 20 seconds; asking again is safe.' : 'This script has no marks yet, so there is no marked paper to show.' }, res ? 'generating' : 'not_saved');
      if (!entry.hasMarked) return done({ ready: false, state: 'generating', retryable: true, retryAfterSeconds: 30, message: 'The marked paper is still being drawn. Try again in about a minute; asking again is safe and does not start it twice.' }, 'generating');
      version = entry.markedStamp ?? entry.stamp; const updating = !!(deps.sync && res && want && entry.markedStamp !== want);
      const [markedPages, originalPages] = await Promise.all([deps.records.pageCountOf(userId, rec.registrationNumber, entry.entryId, 'marked'), entry.hasOriginal ? deps.records.pageCountOf(userId, rec.registrationNumber, entry.entryId, 'original').catch(() => 0) : Promise.resolve(0)]);
      const where = new Map<string, number[]>(); for (const p of exam.pages ?? []) if (p.submissionId === sub.id) for (const q of p.questions ?? []) where.set(q, [...(where.get(q) ?? []), p.n]);
      const token = signPaper(deps.secret, { u: userId, reg: rec.registrationNumber, entry: entry.entryId });
      // Draw the first page now, in the background, so the picture the viewer asks for first is already ready.
      const warmKey = `${entry.entryId}:${version}`; if (!seeded.has(warmKey)) { seeded.add(warmKey); if (seeded.size > 200) seeded.delete(seeded.values().next().value!); void deps.records.pageImage(userId, rec.registrationNumber, entry.entryId, 'marked', 1, { width: 1100, enhance: true }).catch(() => seeded.delete(warmKey)); }
      return done({ ready: true, state: 'ready', exam: { title: entry.examTitle, course: entry.course }, student: { registrationNumber: rec.registrationNumber, idLabel: entry.idLabel ?? 'Registration number' },
        total: entry.total, maxTotal: entry.maxTotal, percent: entry.percent, grade: entry.grade, approved: entry.approval === 'approved', released: entry.published,
        questions: entry.questions.map((q) => ({ number: q.number, marks: q.marks, maxMarks: q.maxMarks, pages: where.get(q.number) ?? [] })),
        pagesUrl: `${deps.baseUrl().replace(/\/$/, '')}/api/paper/${token}`, markedPages, originalPages, version, examId, canChange: true, ...(updating ? { updating: true } : {}) }, 'ok');
    } catch (err) {
      const c = classify(err); return done({ ready: false, state: c.kind, retryable: c.retryable, ...(c.retryable ? { retryAfterSeconds: 10 } : {}), message: c.message }, 'failed', c.kind);
    }
  }
  /** The picture for one page, for a signed address. */
  async function picture(token: string, which: 'marked' | 'original', n: number, opts: { width?: number; enhance?: boolean }) {
    const p = readPaper(deps.secret, token); if (!p) return null;
    return deps.records.pageImage(p.u, p.reg, p.entry, which, n, opts);
  }
  return { show, picture };
}
export type PaperView = ReturnType<typeof createPaperView>;
