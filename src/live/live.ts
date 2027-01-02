import { useEffect, useState } from 'react';
import { authFetch } from '../utils/authFetch';
import { invalidate } from './cache';

/**
 * One live connection per tab (Server-Sent Events over an authenticated fetch, so the normal sign-in applies). When the server says something changed, screens showing
 * it refresh by themselves. It reconnects on its own, and after any gap it refreshes everything once so nothing stays stale. Events carry no student details.
 */
export type LiveState = 'connecting' | 'live' | 'offline';
let state: LiveState = 'connecting'; const watchers = new Set<(s: LiveState) => void>(); let started = false; let stop = false;
const set = (s: LiveState) => { if (s !== state) { state = s; watchers.forEach((w) => w(s)); } };
export const useLive = () => { const [s, setS] = useState(state); useEffect(() => { watchers.add(setS); setS(state); return () => { watchers.delete(setS); }; }, []); return s; };

const TOPIC_PREFIX: Record<string, string[]> = { exams: ['/api/exams', '/api/records'], records: ['/api/records'], notebooks: ['/api/notebooks'], account: ['/api/account'] };

export function startLive() {
  if (started) return; started = true; stop = false; let wait = 1000;
  const run = async () => {
    while (!stop) {
      try {
        const res = await authFetch('/api/events', { headers: { Accept: 'text/event-stream' } }); if (!res.ok || !res.body) throw new Error('no stream'); const wasOffline = state === 'offline';
        set('live'); wait = 1000; if (wasOffline) invalidate('/api/'); // after a gap, refresh everything once
        const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 2); } }
      } catch { /* fall through to reconnect */ }
      if (stop) break; set('offline'); await new Promise((r) => setTimeout(r, wait)); wait = Math.min(wait * 2, 20_000);
    }
  };
  void run(); window.addEventListener('online', () => { wait = 500; });
}
export function stopLive() { stop = true; started = false; set('connecting'); }
function handle(block: string) {
  const ev = /^event: (.+)$/m.exec(block)?.[1]; const data = /^data: (.+)$/m.exec(block)?.[1]; if (ev !== 'change' || !data) return;
  try { const { changes } = JSON.parse(data) as { changes: Array<{ topic: string }> }; invalidate(...changes.flatMap((c) => TOPIC_PREFIX[c.topic] ?? [])); } catch { /* ignore a malformed event */ }
}
