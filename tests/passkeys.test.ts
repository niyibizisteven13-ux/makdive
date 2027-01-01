import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'passkeys-'));
for (const k of ['EXAMS_DIR', 'DOCUMENTS_DIR', 'RECORDS_DIR', 'RECORD_FILES_DIR', 'NOTEBOOKS_DIR', 'FILES_DIR', 'FILE_STORE_DIR', 'JOBS_DIR', 'ASSESSMENTS_DIR', 'COURSES_DIR', 'ACCOUNT_DIR']) process.env[k] = path.join(tmp, k.toLowerCase());
process.env.FILE_URL_SECRET = 'f'.repeat(40); process.env.APP_BASE_URL = 'https://makdive.example.org';
const { accountRouter, requireUnlock } = await import('../server/routes/accountRoutes.ts');
const { cookieParser } = await import('../server/utils/cookies.ts');
const { signUnlock, verifyUnlock } = await import('../server/services/account.ts');
const RP = 'makdive.example.org', ORIGIN = 'https://makdive.example.org';

// ── a software authenticator (what a phone's Face ID or a fingerprint reader does) ───────────────────────────────────────
const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url'); const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();
function cbor(v: unknown): Buffer {
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]); if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  return Buffer.concat([head(5, Object.keys(v as object).length), ...Object.entries(v as object).flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}
function head(major: number, n: number) { return n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]); }
class Authenticator {
  key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); credId = crypto.randomBytes(32); counter = 0;
  create(challenge: string, origin = ORIGIN) {
    const jwk = this.key.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const idLen = Buffer.alloc(2); idLen.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([sha(RP), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), idLen, this.credId, cose]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }));
    return { id: b64(this.credId), rawId: b64(this.credId), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), attestationObject: b64(cbor({ fmt: 'none', attStmt: {}, authData })), transports: ['internal'] } };
  }
  assert(challenge: string, { origin = ORIGIN, rp = RP, tamper = false } = {}) {
    const c = Buffer.alloc(4); c.writeUInt32BE(++this.counter); const authData = Buffer.concat([sha(rp), Buffer.from([0x05]), c]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
    let sig = crypto.sign('sha256', Buffer.concat([authData, sha(clientData)]), this.key.privateKey); if (tamper) sig = Buffer.from(sig.map((x, i) => (i === 10 ? x ^ 1 : x)));
    return { id: b64(this.credId), rawId: b64(this.credId), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(sig) } };
  }
}

// ── the app ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const app = express(); app.use(express.json()); app.use(cookieParser);
app.use((req, _res, next) => { (req as any).user = { userId: (req.headers['x-user'] as string) || 'lect-1', email: 'lect@example.org' }; next(); });
app.use('/api/account', accountRouter); app.get('/api/records/secret', requireUnlock, (_q, r) => r.json({ ok: true }));
const server = app.listen(0); test.after(() => server.close());
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let cookie = '';
async function call(method: string, url: string, body?: unknown, user = 'lect-1', withCookie = true) {
  const r = await fetch(base() + url, { method, headers: { 'content-type': 'application/json', 'x-user': user, ...(withCookie && cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.get('set-cookie'); if (set && /mk_unlock=/.test(set)) cookie = /mk_unlock=;|Max-Age=0|Expires=Thu, 01 Jan 1970/.test(set) && !/mk_unlock=[^;]+\./.test(set) ? '' : set.split(';')[0];
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ } return { status: r.status, json, set };
}

test('profile: saved clean, reported complete once name and institution are filled', async () => {
  const a = await call('GET', '/api/account'); assert.equal(a.json.profileComplete, false); assert.equal(a.json.profile.defaultIdLabel, 'Registration number');
  const b = await call('PUT', '/api/account/profile', { displayName: '  Dr   Uwase\u0000 Jane ', institution: 'Test University', department: 'Economics', staffId: 'S-123', defaultIdLabel: 'Student number' });
  assert.equal(b.json.profile.displayName, 'Dr Uwase Jane'); assert.equal(b.json.profileComplete, true); assert.equal((await call('GET', '/api/account')).json.profile.defaultIdLabel, 'Student number');
  assert.equal((await call('PUT', '/api/account/profile', { hacker: 'x' })).status, 400);
});

test('the lock cannot be turned on without a passkey, and a passkey is verified for real (origin, challenge, signature)', async () => {
  assert.equal((await call('PUT', '/api/account/protect', { on: true })).status, 409);
  const dev = new Authenticator();
  // a wrong origin is refused
  const o1 = (await call('POST', '/api/account/passkeys/register/options')).json; assert.equal(o1.rp.id, RP); assert.equal(o1.authenticatorSelection.userVerification, 'required');
  assert.equal((await call('POST', '/api/account/passkeys/register/verify', { response: dev.create(o1.challenge, 'https://evil.example') })).status, 400);
  // the challenge is single-use
  assert.equal((await call('POST', '/api/account/passkeys/register/verify', { response: dev.create(o1.challenge) })).status, 400, 'the failed attempt used it up');
  const o2 = (await call('POST', '/api/account/passkeys/register/options')).json;
  const ok = await call('POST', '/api/account/passkeys/register/verify', { response: dev.create(o2.challenge), label: 'My phone' }); assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.deepEqual(ok.json.passkeys.map((p: any) => p.label), ['My phone']); assert.ok(!JSON.stringify(ok.json).includes('publicKey'), 'no key material is ever sent back');
  (globalThis as any).dev = dev;
});

test('with the lock on, results are closed until the passkey check passes; forged, expired and borrowed unlocks are refused', async () => {
  const dev: Authenticator = (globalThis as any).dev;
  const on = await call('PUT', '/api/account/protect', { on: true }); assert.equal(on.json.protectResults, true); assert.ok(cookie.startsWith('mk_unlock='), 'turning it on keeps this session open');
  assert.equal((await call('GET', '/api/records/secret')).status, 200);
  assert.equal((await call('POST', '/api/account/lock')).json.unlocked, false); cookie = '';
  const locked = await call('GET', '/api/records/secret'); assert.equal(locked.status, 423); assert.equal(locked.json.code, 'LOCKED');
  assert.equal((await call('GET', '/api/account')).json.unlocked, false);

  // a tampered signature fails; then a genuine one works
  const o = (await call('POST', '/api/account/unlock/options')).json; assert.equal(o.userVerification, 'required'); assert.equal(o.allowCredentials.length, 1);
  assert.equal((await call('POST', '/api/account/unlock/verify', { response: dev.assert(o.challenge, { tamper: true }) })).status, 400);
  assert.equal((await call('POST', '/api/account/unlock/verify', { response: dev.assert(o.challenge) })).status, 400, 'that challenge is spent');
  const o2 = (await call('POST', '/api/account/unlock/options')).json;
  assert.equal((await call('POST', '/api/account/unlock/verify', { response: dev.assert(o2.challenge, { origin: 'https://evil.example' }) })).status, 400, 'a look-alike site cannot get an unlock');
  const o3 = (await call('POST', '/api/account/unlock/options')).json;
  const good = await call('POST', '/api/account/unlock/verify', { response: dev.assert(o3.challenge) }); assert.equal(good.status, 200); assert.match(good.set ?? '', /HttpOnly/); assert.match(good.set ?? '', /SameSite=Strict/);
  assert.equal((await call('GET', '/api/records/secret')).status, 200);

  // tokens: signed, for one account, and they expire
  const secret = 'x'.repeat(40); const t = signUnlock('lect-1', secret, 10);
  assert.ok(verifyUnlock(t, 'lect-1', secret)); assert.ok(!verifyUnlock(t, 'lect-2', secret), 'not usable by another account'); assert.ok(!verifyUnlock(t + 'x', 'lect-1', secret)); assert.ok(!verifyUnlock(t, 'lect-1', 'y'.repeat(40)));
  assert.ok(!verifyUnlock(t, 'lect-1', secret, Date.now() + 11 * 60_000), 'expired after ten minutes');
  await call('POST', '/api/account/lock'); cookie = `mk_unlock=${encodeURIComponent(signUnlock('lect-2', 'z'.repeat(40)))}`; assert.equal((await call('GET', '/api/records/secret')).status, 423, 'a forged cookie does not open it'); cookie = '';
  // another lecturer is not affected by this lecturer's lock
  assert.equal((await call('GET', '/api/records/secret', undefined, 'lect-2', false)).status, 200);
});

test('removing the last passkey turns the lock off, so nobody is locked out of their own results', async () => {
  const list = (await call('GET', '/api/account')).json.passkeys; assert.equal(list.length, 1);
  const r = await call('DELETE', `/api/account/passkeys/${list[0].id}`); assert.equal(r.status, 200); assert.equal(r.json.protectResults, false); assert.equal(r.json.passkeys.length, 0);
  assert.equal((await call('GET', '/api/records/secret', undefined, 'lect-1', false)).status, 200);
  assert.equal((await call('DELETE', '/api/account/passkeys/nope')).status, 404);
});
