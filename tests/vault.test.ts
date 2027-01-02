import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import express from 'express';
import { randomUUID } from 'node:crypto';
import * as V from '../src/vault/crypto.ts';
import { createVault, type VaultRecord } from '../server/services/vault/vault.ts';
import { createVaultRouter } from '../server/routes/vaultRoutes.ts';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';
import { FileStore } from '../server/services/ai/files/FileStore.ts';
import { parseKeyring } from '../server/services/security/crypto.ts';

const PASS = 'correct horse battery staple', SECRET = 'MADE-UP ANSWER SCRIPT: Student X scored 17/20';
const bytes = (s: string) => new TextEncoder().encode(s);

test('VAULT CRYPTO: round trip, wrong passphrase, recovery key, tamper, id binding, fresh nonces, passphrase change', async () => {
  const { keys, recoveryKey, vmk } = await V.createVault(PASS); assert.match(recoveryKey, /^([0-9a-f]{8}-){7}[0-9a-f]{8}$/);
  const id = randomUUID(); const sealed = await V.sealItem(vmk, id, bytes(SECRET), { name: 'script-2215.pdf', type: 'application/pdf' });
  assert.ok(!Buffer.from(sealed.ciphertext).includes(SECRET) && !Buffer.from(sealed.encMeta, 'base64').includes('script'), 'nothing readable in what is uploaded');
  assert.equal(new TextDecoder().decode(await V.openItem(vmk, id, sealed.wrappedKey, sealed.ciphertext)), SECRET); assert.deepEqual(await V.openMeta(vmk, id, sealed.wrappedKey, sealed.encMeta), { name: 'script-2215.pdf', type: 'application/pdf' });
  const again = await V.sealItem(vmk, id, bytes(SECRET), { name: 'a', type: 'b' }); assert.notDeepEqual(Buffer.from(again.ciphertext), Buffer.from(sealed.ciphertext), 'a fresh key and nonce every time');
  // the vault key is not exportable from the working copy
  await assert.rejects(globalThis.crypto.subtle.exportKey('raw', vmk));
  // unlocking
  const v2 = await V.unlockWithPassphrase(PASS, keys); assert.equal(new TextDecoder().decode(await V.openItem(v2, id, sealed.wrappedKey, sealed.ciphertext)), SECRET);
  await assert.rejects(V.unlockWithPassphrase('wrong passphrase here', keys), /not right/); const v3 = await V.unlockWithRecoveryKey(recoveryKey, keys); assert.equal(new TextDecoder().decode(await V.openItem(v3, id, sealed.wrappedKey, sealed.ciphertext)), SECRET);
  await assert.rejects(V.unlockWithRecoveryKey('00000000-'.repeat(7) + '00000000', keys), /not right/); await assert.rejects(V.unlockWithRecoveryKey('short', keys), /64 characters/);
  // tampering, truncation, swapping onto another item
  for (const at of [1, 5, 20, sealed.ciphertext.length - 1]) { const bad = new Uint8Array(sealed.ciphertext); bad[at] ^= 1; await assert.rejects(V.openItem(vmk, id, sealed.wrappedKey, bad), /integrity/, `byte ${at}`); }
  await assert.rejects(V.openItem(vmk, id, sealed.wrappedKey, sealed.ciphertext.subarray(0, sealed.ciphertext.length - 3)), /integrity/); await assert.rejects(V.openItem(vmk, randomUUID(), sealed.wrappedKey, sealed.ciphertext), /integrity/, 'moved to another item id');
  // passphrase change keeps every file readable and invalidates the old passphrase
  const keys2 = await V.changePassphrase(PASS, 'a brand new long passphrase', keys); await assert.rejects(V.unlockWithPassphrase(PASS, keys2), /not right/); const v4 = await V.unlockWithPassphrase('a brand new long passphrase', keys2); assert.equal(new TextDecoder().decode(await V.openItem(v4, id, sealed.wrappedKey, sealed.ciphertext)), SECRET); assert.ok((await V.unlockWithRecoveryKey(recoveryKey, keys2)), 'the recovery key still works');
  assert.ok(V.passphraseProblem('short') && V.passphraseProblem('aaaaaaaaaaaaaaaa') && !V.passphraseProblem(PASS));
  // the server-bound payload contains no key material in the clear
  const payload = JSON.stringify(keys); assert.ok(!payload.includes(PASS) && !payload.includes(recoveryKey.replace(/-/g, '')));
});

test('VAULT SERVER: stores only ciphertext, isolates owners, refuses bad input, and cannot decrypt', { timeout: 120_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-')); const ring = parseKeyring(undefined);
  const store = new OwnedRecordStore<VaultRecord>(path.join(dir, 'v'), 1e10, () => ring); const files = new FileStore({ dir: path.join(dir, 'f'), secret: 's'.repeat(32), keyring: () => ring }); const vault = createVault(store, files);
  const app = express(); app.use(express.json({ limit: '25mb' })); app.use('/api/vault', (req, _res, next) => { const u = req.header('x-test-user'); if (u) (req as any).user = { userId: u }; next(); }, (req, res, next) => ((req as any).user ? next() : res.status(401).json({ error: 'no' })), createVaultRouter(vault));
  const server = app.listen(0); const port = (server.address() as any).port;
  const call = (user: string | null, method: string, p: string, body?: unknown) => new Promise<{ status: number; body: Buffer }>((resolve) => { const data = body ? Buffer.from(JSON.stringify(body)) : undefined; const req = http.request({ port, path: `/api/vault${p}`, method, headers: { ...(user ? { 'x-test-user': user } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => { const c: Buffer[] = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(c) })); }); if (data) req.write(data); req.end(); });
  try {
    assert.equal((await call(null, 'GET', '')).status, 401); assert.equal(JSON.parse((await call('A', 'GET', '')).body.toString()).setup, false);
    const { keys, vmk } = await V.createVault(PASS); assert.equal((await call('A', 'POST', '/setup', { ...keys, kdf: { ...keys.kdf, iterations: 1000 } })).status, 400, 'a weak key derivation is refused'); assert.equal((await call('A', 'POST', '/items', { id: randomUUID() })).status, 409, 'no upload before setup');
    assert.equal((await call('A', 'POST', '/setup', keys)).status, 201); assert.equal((await call('A', 'POST', '/setup', keys)).status, 409, 'setup only once');
    const st = JSON.parse((await call('A', 'GET', '')).body.toString()); assert.equal(st.setup, true); assert.equal((await call('B', 'GET', '')).body.toString().includes('"setup":true'), false, 'another account has no vault');
    const id = randomUUID(); const s = await V.sealItem(vmk, id, bytes(SECRET), { name: 'Alice-2215061920.pdf', type: 'application/pdf' });
    const up = await call('A', 'POST', '/items', { id, ciphertext: Buffer.from(s.ciphertext).toString('base64'), wrappedKey: s.wrappedKey, encMeta: s.encMeta }); assert.equal(up.status, 201);
    // what the server holds on disk: nothing readable
    for (const d of [path.join(dir, 'v'), path.join(dir, 'f')]) for (const n of await fs.readdir(d)) { const t = (await fs.readFile(path.join(d, n))).toString('latin1'); assert.ok(!t.includes('Student X') && !t.includes('Alice') && !t.includes('2215061920') && !t.includes('pdf'), `${n} is free of content and names`); }
    // the owner gets it back and can open it; the server's stored bytes are the client's ciphertext
    const list = JSON.parse((await call('A', 'GET', '/items')).body.toString()).items; assert.equal(list.length, 1); const blob = (await call('A', 'GET', `/items/${id}/blob`)).body;
    const again = await V.unlockWithPassphrase(PASS, st); assert.equal(new TextDecoder().decode(await V.openItem(again, id, list[0].wrappedKey, new Uint8Array(blob))), SECRET); assert.equal((await V.openMeta(again, id, list[0].wrappedKey, list[0].encMeta)).name, 'Alice-2215061920.pdf');
    // another account cannot list, download or delete it
    assert.equal(JSON.parse((await call('B', 'GET', '/items')).body.toString()).items.length, 0); assert.equal((await call('B', 'GET', `/items/${id}/blob`)).status, 404); assert.equal((await call('B', 'DELETE', `/items/${id}`)).status, 404); assert.equal((await call(null, 'GET', `/items/${id}/blob`)).status, 401);
    // input checks: bad ids, oversize, format, reuse of an id by another account
    assert.equal((await call('A', 'POST', '/items', { id: 'x', ciphertext: 'AAAA', wrappedKey: s.wrappedKey, encMeta: s.encMeta })).status, 400); assert.equal((await call('A', 'POST', '/items', { id: randomUUID(), ciphertext: Buffer.alloc(16 * 1024 * 1024, 1).toString('base64'), wrappedKey: s.wrappedKey, encMeta: s.encMeta })).status, 413);
    await call('B', 'POST', '/setup', keys); assert.equal((await call('B', 'POST', '/items', { id, ciphertext: Buffer.from(s.ciphertext).toString('base64'), wrappedKey: s.wrappedKey, encMeta: s.encMeta })).status, 409, 'cannot take over another account\u2019s item id');
    assert.equal(JSON.parse((await call('A', 'GET', '/items')).body.toString()).items.length, 1, 'A\u2019s item is untouched');
    // change passphrase
    const k2 = await V.changePassphrase(PASS, 'another long passphrase!!', st); assert.equal((await call('A', 'POST', '/passphrase', { kdf: k2.kdf, wrappedByPass: k2.wrappedByPass })).status, 200); const st2 = JSON.parse((await call('A', 'GET', '')).body.toString()); await assert.rejects(V.unlockWithPassphrase(PASS, st2)); assert.ok(await V.unlockWithPassphrase('another long passphrase!!', st2));
    assert.equal((await call('A', 'DELETE', `/items/${id}`)).status, 200); assert.equal((await call('A', 'GET', `/items/${id}/blob`)).status, 404);
  } finally { server.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
