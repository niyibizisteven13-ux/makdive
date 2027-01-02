import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../utils/authFetch';

/**
 * Stale-while-revalidate data for screens. A screen you have already opened shows its last data at once and quietly refreshes it; live updates mark it stale.
 *
 * The cache lives in this tab's MEMORY only: nothing is written to localStorage, IndexedDB or the service worker, so student names and marks never remain on a shared
 * device after the tab closes, and it is emptied when you sign out.
 */
interface Entry { data: unknown; at: number; stale: boolean }
const store = new Map<string, Entry>(); const inflight = new Map<string, Promise<unknown>>(); const subs = new Set<(key: string) => void>(); const MAX_ENTRIES = 200;

export const clearCache = () => { store.clear(); inflight.clear(); subs.forEach((s) => s('*')); };
/** Marks everything whose address starts with one of the prefixes as out of date, and tells screens showing it to refresh. */
export function invalidate(...prefixes: string[]) { for (const [k, e] of store) if (prefixes.some((p) => k.startsWith(p))) e.stale = true; subs.forEach((s) => s(prefixes.join('|'))); }
export function peek<T>(key: string): T | undefined { return store.get(key)?.data as T | undefined; }

async function load<T>(url: string): Promise<T> {
  const running = inflight.get(url); if (running) return running as Promise<T>; // two screens asking for the same thing make one request
  const p = (async () => { const r = await authFetch(url); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status }); const data = await r.json() as T; store.set(url, { data, at: Date.now(), stale: false }); if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value as string); return data; })().finally(() => inflight.delete(url));
  inflight.set(url, p); return p;
}
/** Starts loading something the person will probably open next; the answer waits in the cache. */
export function prefetch(url: string) { const e = store.get(url); if (e && !e.stale && Date.now() - e.at < 30_000) return; void load(url).catch(() => undefined); }

export interface ApiState<T> { data: T | undefined; loading: boolean; refreshing: boolean; error: boolean; offline: boolean; reload: () => void; set: (fn: (d: T | undefined) => T | undefined) => void }
/** `url` null means "not yet". `data` is the cached answer immediately when there is one. */
export function useApi<T>(url: string | null, opts: { maxAgeMs?: number } = {}): ApiState<T> {
  const maxAge = opts.maxAgeMs ?? 20_000; const [, tick] = useState(0); const [error, setError] = useState(false); const [refreshing, setRefreshing] = useState(false); const live = useRef(true);
  const entry = url ? store.get(url) : undefined;
  const run = useCallback(() => { if (!url) return; setRefreshing(true); load<T>(url).then(() => setError(false)).catch(() => setError(true)).finally(() => { if (live.current) { setRefreshing(false); tick((n) => n + 1); } }); }, [url]);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { if (!url) return; const e = store.get(url); if (!e || e.stale || Date.now() - e.at > maxAge) run(); else tick((n) => n + 1); }, [url, run, maxAge]);
  useEffect(() => { const s = (key: string) => { if (!url) return; if (key === '*') { tick((n) => n + 1); return; } if (key.split('|').some((p) => url.startsWith(p))) run(); }; subs.add(s); return () => { subs.delete(s); }; }, [url, run]);
  useEffect(() => { const back = () => { if (url && store.get(url)?.stale) run(); }; window.addEventListener('online', back); document.addEventListener('visibilitychange', back); return () => { window.removeEventListener('online', back); document.removeEventListener('visibilitychange', back); }; }, [url, run]);
  const set = useCallback((fn: (d: T | undefined) => T | undefined) => { if (!url) return; const cur = store.get(url); const next = fn(cur?.data as T | undefined); if (next !== undefined) store.set(url, { data: next, at: cur?.at ?? Date.now(), stale: cur?.stale ?? false }); tick((n) => n + 1); }, [url]);
  return { data: entry?.data as T | undefined, loading: !!url && !entry && !error, refreshing, error: error && !entry, offline: error && !!entry, reload: run, set };
}
