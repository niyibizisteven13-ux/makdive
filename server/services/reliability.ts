import { createHash, randomUUID } from 'node:crypto';
import logger from '../utils/logger.js';

/** Small tools for operations that must not hang, duplicate or fail without a reason: one run per key, a deadline, retries for transient failures, and a named failure kind. */
export type FailureKind = 'not_found' | 'access_denied' | 'storage' | 'timeout' | 'generation' | 'busy' | 'internal';
export class Timeout extends Error { readonly kind = 'timeout' as const; constructor(readonly what: string, readonly ms: number) { super(`${what} took longer than ${Math.round(ms / 1000)} seconds`); } }

/** Concurrent callers with the same key share one run (so two windows, or a retry, never start the work twice). */
export function singleFlight<T>(flights: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const running = flights.get(key); if (running) return running;
  const p = run().finally(() => flights.delete(key)); flights.set(key, p); return p;
}

export function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout; return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Timeout(what, ms)), ms); })]).finally(() => clearTimeout(t!)) as Promise<T>;
}

const TRANSIENT = /ETIMEDOUT|ECONNRESET|EAGAIN|EBUSY|EMFILE|EIO|ENOTCONN|EPIPE|socket hang up|temporar/i;
export const isTransient = (e: unknown): boolean => { const x = e as { code?: string; message?: string; status?: number }; if (typeof x?.status === 'number' && x.status >= 400 && x.status < 500) return false; return TRANSIENT.test(`${x?.code ?? ''} ${x?.message ?? ''}`); };

/** Retries only failures that can pass by themselves, with exponential backoff (a missing file or a refusal is never retried). */
export async function withRetry<T>(fn: () => Promise<T>, o: { tries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (n: number, e: unknown) => void } = {}): Promise<{ value: T; retries: number }> {
  const tries = o.tries ?? 3, base = o.baseMs ?? 150, sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))); let last: unknown;
  for (let i = 0; i < tries; i++) { try { return { value: await fn(), retries: i }; } catch (e) { last = e; if (!isTransient(e) || i === tries - 1) break; o.onRetry?.(i + 1, e); await sleep(base * 2 ** i + Math.floor(Math.random() * base / 2)); } }
  throw last;
}

export function classify(e: unknown): { kind: FailureKind; message: string; retryable: boolean } {
  if (e instanceof Timeout) return { kind: 'timeout', message: 'Opening the paper took too long. Nothing was lost: try again in a moment.', retryable: true };
  const x = e as { status?: number; code?: string; message?: string };
  if (x?.status === 404 || x?.code === 'NOT_FOUND') return { kind: 'not_found', message: x.message ?? 'The paper or file was not found.', retryable: false };
  if (x?.status === 401 || x?.status === 403) return { kind: 'access_denied', message: 'You do not have access to this paper.', retryable: false };
  if (isTransient(e) || /ENOENT|storage|file store/i.test(`${x?.code ?? ''} ${x?.message ?? ''}`)) return { kind: 'storage', message: 'The stored file could not be read just now. Try again in a moment.', retryable: true };
  if (/generat|render|draw/i.test(x?.message ?? '')) return { kind: 'generation', message: 'The marked paper could not be drawn. Ask to redraw it (makdive_finish_marking).', retryable: true };
  return { kind: 'internal', message: 'Something went wrong opening the paper.', retryable: true };
}

/** One structured log line. Identifiers are shortened hashes, never names or raw registration numbers. */
export const shortId = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 10);
export const newRequestId = () => randomUUID().slice(0, 8);
export function logPaper(event: { requestId: string; op: string; examId?: string; reg?: string; version?: string; ms?: number; retries?: number; result: string; reason?: string; extra?: Record<string, unknown> }) {
  const { reg, examId, ...rest } = event; (event.result === 'ok' ? logger.info : logger.warn)(`[paper] ${event.op} ${event.result}`, { ...rest, exam: examId ? shortId(examId) : undefined, script: reg ? shortId(reg.toUpperCase()) : undefined });
}

/** At most n of these run at once; the rest wait their turn. Results come back in the order asked. */
export function pLimit(n: number) { let active = 0; const queue: Array<() => void> = []; const next = () => { active--; queue.shift()?.(); };
  return <T>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => { const run = () => { active++; fn().then(resolve, reject).finally(next); }; if (active < n) run(); else queue.push(run); }); }
