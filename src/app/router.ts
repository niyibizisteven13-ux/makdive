import { useEffect, useState } from 'react';

/**
 * A small client-side router: moving between Makdive's own pages changes the view without reloading the site, so the shell, the session and the cache stay alive.
 * Links need no changes: a normal click on an <a> that points at another screen of the app is handled here; everything else (new tab, download, other sites, server pages) behaves as before.
 */
const SERVER_PATHS = /^\/(api|s|u|live|n|scan|assets|auth)(\/|$)/;
const APP_PATH = /^\/(dashboard|exams|records|archive|sealed|account|notebooks|connect|connect-claude)(\/|$)/;
export const isAppPath = (p: string) => APP_PATH.test(p);
type Listener = () => void; const listeners = new Set<Listener>();
const notify = () => listeners.forEach((l) => l());

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const url = new URL(to, window.location.href);
  if (url.origin !== window.location.origin || SERVER_PATHS.test(url.pathname) || !isAppPath(url.pathname)) { window.location.assign(to); return; }
  if (url.pathname === window.location.pathname && url.search === window.location.search) return;
  window.history[opts.replace ? 'replaceState' : 'pushState']({}, '', url.pathname + url.search + url.hash); window.scrollTo?.(0, 0); notify();
}
export const usePath = () => {
  const [p, set] = useState(() => window.location.pathname);
  useEffect(() => { const l = () => set(window.location.pathname); listeners.add(l); window.addEventListener('popstate', l); l(); return () => { listeners.delete(l); window.removeEventListener('popstate', l); }; }, []);
  return p;
};

type Loader = () => Promise<unknown>; const loaders: Array<[RegExp, Loader]> = []; const warmed = new Set<string>();
/** Each screen registers how to load its code, so hovering or touching a link loads it before the click. */
export function registerRoute(match: RegExp, load: Loader) { loaders.push([match, load]); }
const warm1 = (re: RegExp, load: Loader) => { if (warmed.has(re.source)) return; warmed.add(re.source); void load().catch(() => warmed.delete(re.source)); };
export function prefetchPath(path: string) { for (const [re, load] of loaders) if (re.test(path)) { warm1(re, load); return; } }
/** After the first screen is up, load the other screens' code when the browser is idle. */
export function prefetchAllWhenIdle() { const go = () => loaders.forEach(([re, load], i) => { setTimeout(() => warm1(re, load), i * 150); }); const w = window as unknown as { requestIdleCallback?: (f: () => void) => void }; if (w.requestIdleCallback) w.requestIdleCallback(go); else setTimeout(go, 2000); }

/** Install once: turns ordinary link clicks into in-app navigation. */
export function installLinkHandling() {
  const w = window as unknown as { __mkLinks?: boolean }; if (w.__mkLinks) return; w.__mkLinks = true;
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a'); if (!a || !a.href || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    const url = new URL(a.href, window.location.href); if (url.origin !== window.location.origin || SERVER_PATHS.test(url.pathname) || !isAppPath(url.pathname)) return;
    e.preventDefault(); navigate(url.pathname + url.search + url.hash);
  });
  const warm = (e: Event) => { const a = (e.target as Element | null)?.closest?.('a'); if (a?.href) { const u = new URL(a.href, window.location.href); if (u.origin === window.location.origin) prefetchPath(u.pathname); } };
  document.addEventListener('pointerover', warm, { passive: true }); document.addEventListener('touchstart', warm, { passive: true });
}
