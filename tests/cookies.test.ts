import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { cookieParser, parseCookieHeader } from '../server/utils/cookies.ts';

test('cookies are read, decoded, and a broken value does not stop the others', () => {
  assert.deepEqual(parseCookieHeader('a=1; google_auth_state=%7B%22state%22%3A%22x%22%7D; b=%E0%A4%A; empty; =novalue'), { a: '1', google_auth_state: '{"state":"x"}', b: '%E0%A4%A' });
  assert.deepEqual(parseCookieHeader(undefined), {});
});

test('a route behind the middleware sees the browser cookies (what the Google callback and session refresh need)', async () => {
  const app = express(); app.use(cookieParser); app.get('/c', (req, res) => res.json((req as any).cookies));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/c`, { headers: { cookie: 'refresh_token=abc; google_auth_state=%7B%22k%22%3A1%7D' } });
    assert.deepEqual(await r.json(), { refresh_token: 'abc', google_auth_state: '{"k":1}' });
  } finally { server.close(); }
});

test('the server entry turns the cookie reader on before the routes', () => {
  const entry = fs.readFileSync(path.resolve(import.meta.dirname, '../server/index.ts'), 'utf8');
  const at = entry.indexOf('app.use(cookieParser)');
  assert.ok(at > 0, 'cookieParser is mounted');
  assert.ok(at < entry.indexOf("app.use('/api/auth'"), 'and comes before the sign-in routes');
});
