/* Makdive service worker: makes the app open instantly and keeps it opening when the network drops.
 * It stores ONLY the app's own code and images (the hashed files under /assets and the icons). It never touches /api, stores no API answer, and the page shell it keeps is the same
 * for everyone (it carries no student data), so nothing sensitive can remain on a shared device. */
const CACHE = 'makdive-shell-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil((async () => { for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k); await self.clients.claim(); })()); });
const isStatic = (u) => u.origin === self.location.origin && /^\/assets\/[^/]+\.(js|css|woff2?|png|svg|webp)$/.test(u.pathname);
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return; const url = new URL(req.url);
  if (isStatic(url)) { e.respondWith(caches.open(CACHE).then(async (c) => { const hit = await c.match(req); if (hit) return hit; const res = await fetch(req); if (res.ok) c.put(req, res.clone()); return res; })); return; }
  // The page itself: always ask the network first so a new version is never hidden; fall back to the last shell only when offline.
  if (req.mode === 'navigate' && !/^\/(api|s|u|live|n|scan)\//.test(url.pathname)) { e.respondWith(fetch(req).then((res) => { if (res.ok && res.headers.get('content-type')?.includes('text/html')) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('/__shell', copy)); } return res; }).catch(async () => (await (await caches.open(CACHE)).match('/__shell')) || Response.error())); }
});
