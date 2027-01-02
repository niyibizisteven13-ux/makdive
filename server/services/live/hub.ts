import type { Response } from 'express';

/**
 * Live updates: a signed-in page keeps one Server-Sent Events stream open, and is told WHICH area changed ("exams", "records") so it can fetch fresh data.
 * Events carry a topic and an id, never names, marks or any student detail, and only ever go to the record's owner.
 */
export type Topic = 'exams' | 'records' | 'notebooks' | 'account';
interface Client { res: Response; userId: string }
const clients = new Set<Client>(); const pending = new Map<string, { timer: NodeJS.Timeout; topics: Map<string, Set<string>> }>();
const COALESCE_MS = 250; // a class handing in together becomes a few events, not hundreds

function send(c: Client, event: string, data: unknown) { try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { clients.delete(c); } }

/** Tells the owner's open pages that something in `topic` (optionally one id) changed. */
export function publish(userId: string, topic: Topic, id?: string) {
  let p = pending.get(userId); if (!p) { p = { topics: new Map(), timer: setTimeout(() => flush(userId), COALESCE_MS) }; p.timer.unref?.(); pending.set(userId, p); }
  const ids = p.topics.get(topic) ?? new Set<string>(); if (id) ids.add(id); p.topics.set(topic, ids);
}
function flush(userId: string) {
  const p = pending.get(userId); pending.delete(userId); if (!p) return;
  const changes = [...p.topics].map(([topic, ids]) => ({ topic, ids: [...ids].slice(0, 20) }));
  for (const c of clients) if (c.userId === userId) send(c, 'change', { changes, at: Date.now() });
}

const MAX_PER_USER = 6;
/** Opens the stream for a signed-in user. The caller has already authenticated the request. */
export function attach(userId: string, res: Response, onClose: (fn: () => void) => void) {
  const mine = [...clients].filter((c) => c.userId === userId); if (mine.length >= MAX_PER_USER) { try { mine[0].res.end(); } catch { /* already closed */ } clients.delete(mine[0]); }
  res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.flushHeaders?.();
  const c: Client = { res, userId }; clients.add(c); res.write('retry: 3000\n\n'); send(c, 'ready', { at: Date.now() });
  const beat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch { /* closed */ } }, 25_000); beat.unref?.();
  onClose(() => { clearInterval(beat); clients.delete(c); });
}
export const liveClients = () => clients.size;
