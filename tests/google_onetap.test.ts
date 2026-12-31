import test from 'node:test';
import assert from 'node:assert/strict';
import { googleOneTap } from '../server/controllers/authController.ts';

const res = () => {
  const r: any = { statusCode: 200, body: undefined as unknown };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
};
const req = (headers: Record<string, string>, body: unknown) => ({ get: (h: string) => headers[h.toLowerCase()], body, headers, ip: '127.0.0.1' }) as any;

test('one-tap sign-in refuses a request that does not come from our own page', async () => {
  const r = res(); await googleOneTap(req({}, { credential: 'x' }), r);
  assert.equal(r.statusCode, 403); assert.equal((r.body as any).error.code, 'forbidden');
});

test('one-tap sign-in refuses a missing or oversized credential', async () => {
  for (const credential of [undefined, '', 'a'.repeat(5000), 42]) {
    const r = res(); await googleOneTap(req({ 'x-requested-with': 'makdive' }, { credential }), r);
    assert.equal(r.statusCode, 400, String(credential).slice(0, 10)); assert.equal((r.body as any).error.code, 'invalid_request');
  }
});

test('one-tap sign-in refuses a credential Google did not sign for this app, and never creates a session', async () => {
  const r = res(); await googleOneTap(req({ 'x-requested-with': 'makdive' }, { credential: 'not-a-real-token' }), r);
  assert.equal(r.statusCode, 401); assert.equal((r.body as any).error.code, 'google_failed');
  assert.equal((r.body as any).accessToken, undefined);
});
