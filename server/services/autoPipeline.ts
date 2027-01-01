import type { OwnedRecordStore } from './storage/ownedRecordStore.js';
import type { ExamRecord } from './exams/types.js';

/**
 * Follows every examination so the lecturer never has to: whenever an exam changes it
 *   1. saves each paper into the students' records (original first, permanently, never replaced),
 *   2. starts Makdive's own marking for papers that are waiting, once the marking scheme is confirmed,
 *   3. builds the marked copies once marking has settled, and
 *   4. saves those marked copies beside the originals.
 * Papers an AI app (ChatGPT, Claude) added are marked by that app, so step 2 leaves them alone.
 * Nothing here approves or releases a result: that stays the lecturer's decision.
 */
export interface PipelineDeps {
  exams: OwnedRecordStore<ExamRecord>;
  startMarking: (userId: string, examId: string, opts: { submissionIds: string[] }) => Promise<unknown>;
  requestExport: (userId: string, examId: string) => Promise<unknown>;
  syncRecords: (userId: string, examId: string) => Promise<unknown>;
  /** Gives every newly uploaded page its place in the page ledger. */
  buildLedger?: (userId: string, examId: string) => Promise<unknown>;
  /** Reads a script's handwriting (so marks can be drawn beside the answers). Optional: without it nothing is read ahead of time. */
  readScript?: (userId: string, examId: string, submissionId: string) => Promise<unknown>;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
  /** Wait before acting after the last change, so a burst of changes is handled once. */
  settleMs?: number;
  /** A marked copy is built only after the exam has been quiet this long (a lecturer editing marks should not trigger a rebuild per click). */
  exportQuietMs?: number;
  autoMark?: boolean;
}

const RUN_DONE = ['completed', 'completed_with_warnings', 'failed', 'cancelled'];

export function createAutoPipeline(deps: PipelineDeps) {
  const settle = deps.settleMs ?? 2500, quiet = deps.exportQuietMs ?? 8000;
  const timers = new Map<string, NodeJS.Timeout>(); const running = new Set<string>(); const again = new Set<string>();
  const exportTried = new Map<string, number>();
  const readTried = new Set<string>();
  const key = (u: string, e: string) => `${u}:${e}`;

  function schedule(userId: string, examId: string, delay = settle) {
    const k = key(userId, examId); clearTimeout(timers.get(k));
    const t = setTimeout(() => { timers.delete(k); void run(userId, examId); }, delay); t.unref?.(); timers.set(k, t);
  }

  async function run(userId: string, examId: string): Promise<void> {
    const k = key(userId, examId);
    if (running.has(k)) { again.add(k); return; }
    running.add(k);
    try {
      if (deps.buildLedger) await deps.buildLedger(userId, examId).catch((e) => deps.log?.('[pipeline] page ledger failed', { errorType: (e as Error)?.name }));
      await deps.syncRecords(userId, examId).catch((e) => deps.log?.('[pipeline] saving records failed', { errorType: (e as Error)?.name }));
      const exam = await deps.exams.get(examId, userId); if (!exam) return;
      if (exam.archivedAt) return; // an archived examination is read-only: nothing is marked or rebuilt
      const active = exam.runs.some((r) => !RUN_DONE.includes(r.state));
      const confirmed = exam.schemes.some((s) => s.status === 'confirmed' && s.scheme);

      if (deps.autoMark !== false && confirmed && !active) {
        const waiting = exam.submissions.filter((s) => s.state === 'queued' && !exam.results[s.id] && !s.fromChat && s.via !== 'ai_app' && s.fileId).map((s) => s.id);
        if (waiting.length) await deps.startMarking(userId, examId, { submissionIds: waiting }).catch((e) => deps.log?.('[pipeline] marking did not start', { code: (e as { code?: string })?.code }));
      }

      // Read papers that arrived from an AI app right away, so the AI app gets a transcript with element ids to cite and the pen marks land beside answers.
      if (deps.readScript) {
        const unread = exam.submissions.filter((s) => !s.documentId && !s.fromChat && s.fileId && (s.via === 'ai_app' || confirmed) && !readTried.has(s.id)).slice(0, 3);
        for (const s of unread) { readTried.add(s.id); await deps.readScript(userId, examId, s.id).catch((e) => deps.log?.('[pipeline] reading failed', { code: (e as { code?: string })?.code })); }
      }

      const fresh = await deps.exams.get(examId, userId); if (!fresh) return;
      const busy = fresh.runs.some((r) => !RUN_DONE.includes(r.state));
      const latest = fresh.artifacts.find((a) => a.status === 'ready');
      if (!busy && Object.keys(fresh.results).length && (!latest || latest.resultRevision !== fresh.resultRevision) && exportTried.get(k) !== fresh.resultRevision) {
        if (Date.now() - new Date(fresh.updatedAt).getTime() < quiet) schedule(userId, examId, quiet);
        else { exportTried.set(k, fresh.resultRevision); await deps.requestExport(userId, examId).catch((e) => deps.log?.('[pipeline] marked copies not started', { code: (e as { code?: string })?.code })); }
      }
    } catch (e) { deps.log?.('[pipeline] failed', { errorType: (e as Error)?.name }); }
    finally { running.delete(k); if (again.delete(k)) schedule(userId, examId); }
  }

  return { schedule, run, stop: () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); } };
}
