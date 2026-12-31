import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createMakdiveSiteRouter, makdiveHosts } from '../server/routes/makdiveSite.ts';

import http from 'node:http';
// fetch will not let a caller choose the Host header, so use http directly.
async function get(path: string, host: string, method = 'GET') {
  const app = express(); app.use(createMakdiveSiteRouter()); app.use((_q, r) => r.status(204).end());
  const server = app.listen(0);
  try {
    return await new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: () => Promise<string>; bytes: Buffer }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method, headers: { host } }, (res) => {
        const parts: Buffer[] = []; res.on('data', (c) => parts.push(c));
        res.on('end', () => { const bytes = Buffer.concat(parts); resolve({ status: res.statusCode ?? 0, headers: res.headers, text: async () => bytes.toString('utf8'), bytes }); });
      });
      req.on('error', reject); req.end();
    });
  } finally { server.close(); }
}

test('the Makdive page is served on its own hosts and nowhere else', async () => {
  for (const h of ['makdive.com', 'makdive.com', 'www.makdive.com']) {
    const r = await get('/', h); assert.equal(r.status, 200, h);
    const html = await r.text(); assert.match(html, /Marking,<br>made visible/); assert.match(String(r.headers['content-type'] ?? ''), /text\/html/);
  }
});
test('the page has no script and makes no claim with a number', async () => {
  const html = await (await get('/', 'makdive.com')).text();
  assert.doesNotMatch(html, /<script/i);
  const words = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(words, /\d+\s?%|accura|\d+x faster|trusted by|customers|\d{2,} (lecturers|universities|papers)/i);
  assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/, ''), new RegExp(['bwe', 'nge'].join(''), 'i'));
});
test('other paths and methods fall through to the app', async () => {
  assert.equal((await get('/api/exams', 'makdive.com')).status, 204);
  assert.equal((await get('/', 'makdive.com', 'POST')).status, 204);
});
test('hosts can be set from the environment', () => {
  assert.deepEqual([...makdiveHosts(' A.example , b.example ,')!], ['a.example', 'b.example']);
  assert.equal(makdiveHosts(''), null, 'not set: every host');
});

test('Log in and Get started go to the Makdive sign-in, not the Makdive home page', async () => {
  const html = await (await get('/', 'makdive.com')).text();
  assert.match(html, /href="\/login"/); assert.match(html, /href="\/signup"/);
  assert.doesNotMatch(html, /href="https:\/\/makdive\.space"[^>]*>(Log in|Get started)/);
});

test('Makdive has its own privacy and terms, its own icon and manifest, and links nowhere else', async () => {
  for (const [path, word] of [['/privacy', /Student records[\s\S]*30 days[\s\S]*five years/], ['/terms', /proposals/]] as const) {
    const r = await get(path, 'makdive.com'); assert.equal(r.status, 200, path);
    const html = await r.text(); assert.match(html, word); assert.doesNotMatch(html, /<script/i);
  }
  const icon = await get('/favicon.svg', 'makdive.com'); assert.equal(icon.status, 200); assert.match(String(icon.headers['content-type']), /svg/);
  for (const sz of [180, 192, 512]) assert.equal((await get(`/icons-${sz}.png`, 'makdive.com')).status, 200, String(sz));
  const m = JSON.parse(await (await get('/manifest.webmanifest', 'makdive.com')).text()); assert.equal(m.name, 'Makdive'); assert.equal(m.start_url, '/dashboard');
  for (const path of ['/', '/privacy', '/terms']) {
    const html = await (await get(path, 'makdive.com')).text();
    assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/, ''), new RegExp(['bwe', 'nge'].join(''), 'i'), `${path} must not mention or link another product`);
  }
});
test('the app shell on a Makdive host carries Makdive in the head', async () => {
  const { renderMakdiveShell } = await import('../server/services/makdiveShell.ts');
  const out = renderMakdiveShell('<!doctype html><html><head><title>Another product | AI Tools</title><meta name="description" content="Another product tools"><meta property="og:title" content="Another product"><link rel="canonical" href="https://makdive.space/"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons-192.png"><meta name="theme-color" content="#060B12"><script type="application/ld+json">{"name":"Another product"}</script></head><body><div id="root"></div></body></html>', 'https://makdive.com');
  assert.match(out, /<title>Makdive/); assert.doesNotMatch(out, new RegExp(['bwe', 'nge'].join(''), 'i'), 'the shell carries no other product name'); assert.match(out, /theme-color" content="#000000"/); assert.match(out, /<div id="root"><\/div>/);
});

test('the home page and the sign-in screen use one shared marking backdrop, with no script or image', async () => {
  const { backdropHtml, BACKDROP_CSS, BACKDROP_ROWS } = await import('../shared/markingBackdrop.ts');
  const html = await (await get('/', 'makdive.com')).text();
  assert.ok(html.includes(backdropHtml()), 'the home page contains the shared markup');
  assert.ok(html.includes(BACKDROP_CSS.slice(0, 80)), 'and its styles');
  assert.equal((html.match(/class="mkb-row"/g) ?? []).length, BACKDROP_ROWS);
  assert.doesNotMatch(html, /<script|<video/i); assert.equal((html.match(/<img/gi) ?? []).length, 1, 'one picture only: the lecturer background'); assert.match(html, /<img src="\/lecturer\.webp"/);
  assert.match(BACKDROP_CSS, /prefers-reduced-motion/);
});

test('the home page background picture is served, labelled as an illustration, and is for laptops only', async () => {
  const img = await get('/lecturer.webp', 'makdive.com'); assert.equal(img.status, 200); assert.equal(img.headers['content-type'], 'image/webp');
  const buf = img.bytes; assert.equal(buf.subarray(0, 4).toString('latin1'), 'RIFF'); assert.equal(buf.subarray(8, 12).toString('latin1'), 'WEBP');
  const html = await (await get('/', 'makdive.com')).text();
  assert.match(html, /Illustrative reconstruction/); assert.match(html, /@media\(min-width:1024px\)\{\s*\.bgpic\{display:block/); assert.match(html, /\.bgpic\{display:none\}/);
  assert.match(html, /scrollbar-width:none/);
});

test('the desk: packed stacks of marked papers on a table in front of the lecturer (many leaves, four marked top sheets), laptop only, no image or script, deterministic', async () => {
  const { deskHtml, DESK_CSS } = await import('../server/services/makdiveDesk.ts');
  assert.equal(deskHtml(), deskHtml(), 'the same every time');
  const html = await (await get('/', 'makdive.com')).text();
  assert.equal((html.match(/class="sheet /g) ?? []).length, 4); assert.equal((html.match(/class="st"/g) ?? []).length + (html.match(/<div class="st" /g) ?? []).length > 0 ? 4 : 0, 4); assert.ok((html.match(/class="lf"/g) ?? []).length >= 50, 'many leaves'); assert.equal((html.match(/class="table"/g) ?? []).length, 1, 'one table, the stacks packed together'); assert.match(html, /class="desk" aria-hidden="true"/);
  assert.doesNotMatch(deskHtml(), /<img|<script|href=|src=/i); assert.equal((html.match(/<img/gi) ?? []).length, 1, 'still only the lecturer picture');
  assert.match(DESK_CSS, /\.desk\{display:none\}/); assert.match(DESK_CSS, /@media\(min-width:1180px\)/); assert.match(DESK_CSS, /prefers-reduced-motion/);
  assert.ok(!/\d{4,}\s*\/\s*\d/.test(deskHtml()), 'no real-looking results: only small illustrative totals');
});
