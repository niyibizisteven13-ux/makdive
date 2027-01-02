import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { processPage, type ProcessOptions, type ProcessedPage } from './process.js';

/**
 * Page scanning on a small pool of worker threads (SCAN_WORKERS, default: up to 3, leaving a core for the server). Without it, each photo blocks the server for a
 * second or more, so a class of photos would freeze every other request and could never run in parallel. With SCAN_WORKERS=0, or if a worker cannot start, the scan
 * runs in the main thread as before, so nothing depends on the pool.
 */
const SIZE = process.env.SCAN_WORKERS !== undefined ? Math.max(0, Number(process.env.SCAN_WORKERS) || 0) : Math.min(3, Math.max(1, os.cpus().length - 1));
interface Slot { w: Worker; busy: boolean }
const slots: Slot[] = []; const waiting: Array<() => void> = []; const pending = new Map<number, { resolve: (r: ProcessedPage) => void; reject: (e: Error) => void; slot: Slot }>(); let seq = 0; let broken = false;

function spawn(): Slot | null {
  try {
    const here = import.meta.url; const ts = here.endsWith('.ts');
    const file = ts ? fileURLToPath(new URL('./worker.ts', here)) : fileURLToPath(new URL('./scanWorker.js', here));
    const w = new Worker(file, ts ? { execArgv: ['--import', 'tsx'] } : {}); const slot: Slot = { w, busy: false };
    w.on('message', (m: { id: number; ok: boolean; result?: ProcessedPage; error?: string }) => { const p = pending.get(m.id); if (!p) return; pending.delete(m.id); p.slot.busy = false; p.slot.w.unref(); if (m.ok) { const r = m.result!; p.resolve({ ...r, working: Buffer.from(r.working), enhanced: Buffer.from(r.enhanced) }); } else p.reject(new Error(m.error)); waiting.shift()?.(); });
    w.on('error', () => { broken = true; for (const [id, p] of pending) if (p.slot === slot) { pending.delete(id); p.reject(new Error('The scanning worker stopped.')); } const i = slots.indexOf(slot); if (i >= 0) slots.splice(i, 1); waiting.shift()?.(); });
    w.unref(); return slot;
  } catch { broken = true; return null; }
}
async function acquire(): Promise<Slot | null> {
  for (;;) {
    if (!SIZE || broken) return null; const idle = slots.find((s) => !s.busy); if (idle) { idle.busy = true; return idle; }
    if (slots.length < SIZE) { const s = spawn(); if (!s) return null; slots.push(s); s.busy = true; return s; }
    await new Promise<void>((r) => waiting.push(r));
  }
}

/** Scans one page off the main thread when it can, in the main thread when it cannot. */
export async function scanPage(data: Buffer, opts: ProcessOptions): Promise<ProcessedPage> {
  const slot = await acquire(); if (!slot) return processPage(data, opts);
  slot.w.ref(); // while it works it keeps the process alive; when idle it does not
  return new Promise<ProcessedPage>((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject, slot }); const copy = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)); slot.w.postMessage({ id, data: copy, opts }, [copy.buffer]); })
    .catch((e: Error) => { if (/worker stopped/.test(e.message)) return processPage(data, opts); throw e; });
}
export const scanWorkers = () => ({ configured: SIZE, running: slots.length, inline: !SIZE || broken });
