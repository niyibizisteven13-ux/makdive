import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { parseKeyring, encrypt, decrypt, rewrap, isEncrypted, keyIdOf, newMasterKey, CryptoError, deriveKey } from '../server/services/security/crypto.ts';
import { FileStore } from '../server/services/ai/files/FileStore.ts';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';

const k1 = newMasterKey('k1'), k2 = newMasterKey('k2'); const ring1 = parseKeyring(k1), ring12 = parseKeyring(`${k2},${k1}`), ring2only = parseKeyring(k2), none = parseKeyring(undefined);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sec-')); test.after(() => fs.rm(tmp, { recursive: true, force: true }));
const SECRET = 'Alice Uwase 2215061920 answer: x = 125';

test('envelope encryption: round trip, fresh nonces and data keys every time, nothing readable in the output', () => {
  const a = encrypt(Buffer.from(SECRET), ring1, 'file:1:data'), b = encrypt(Buffer.from(SECRET), ring1, 'file:1:data');
  assert.ok(isEncrypted(a)); assert.ok(!a.equals(b), 'the same content never encrypts to the same bytes'); assert.ok(!a.includes('Alice') && !a.includes('2215061920')); assert.equal(decrypt(a, ring1, 'file:1:data').toString(), SECRET); assert.equal(keyIdOf(a, ring1), 'k1');
  assert.equal(decrypt(encrypt(Buffer.alloc(0), ring1, 'x'), ring1, 'x').length, 0, 'empty content works'); const big = randomBytes(3_000_000); assert.ok(decrypt(encrypt(big, ring1, 'big'), ring1, 'big').equals(big));
  assert.throws(() => encrypt(Buffer.from('x'), none, 'c'), (e: any) => e instanceof CryptoError && e.code === 'no_key');
});

test('tampering is detected everywhere: wrapped key, nonce, ciphertext, tag, truncation, and a ciphertext moved to another id', () => {
  const good = encrypt(Buffer.from(SECRET), ring1, 'file:7:data'); const spots = [10, 22, 40, 60, 70, 85, good.length - 1, good.length - 20];
  for (const i of spots) { const bad = Buffer.from(good); bad[i] ^= 0x01; assert.throws(() => decrypt(bad, ring1, 'file:7:data'), (e: any) => e instanceof CryptoError && e.code === 'tampered', `byte ${i}`); }
  assert.throws(() => decrypt(good.subarray(0, good.length - 5), ring1, 'file:7:data'), CryptoError); assert.throws(() => decrypt(good, ring1, 'file:8:data'), (e: any) => e.code === 'tampered', 'moved to another id'); assert.throws(() => decrypt(good, ring1, 'file:7:meta'), (e: any) => e.code === 'tampered', 'content read as metadata');
  assert.throws(() => decrypt(good, ring2only, 'file:7:data'), (e: any) => e.code === 'unknown_key'); assert.throws(() => decrypt(good, parseKeyring(newMasterKey('k1')), 'file:7:data'), (e: any) => e.code === 'tampered', 'the right id with the wrong key');
});

test('key rotation re-wraps the data key under the new master key without touching the content; the old key can then be retired', () => {
  const old = encrypt(Buffer.from(SECRET), ring1, 'file:9:data'); const moved = rewrap(old, ring12, 'file:9:data')!; assert.equal(keyIdOf(moved, ring12), 'k2'); assert.ok(moved.subarray(68).equals(old.subarray(68)), 'the encrypted content is byte for byte the same');
  assert.equal(decrypt(moved, ring2only, 'file:9:data').toString(), SECRET, 'readable with only the new key'); assert.equal(rewrap(moved, ring12, 'file:9:data'), null, 'already current'); assert.throws(() => decrypt(old, ring2only, 'file:9:data'), (e: any) => e.code === 'unknown_key');
  assert.throws(() => parseKeyring('k1:notbase64!'), /32 random bytes/); assert.throws(() => parseKeyring(`${k1},${k1}`), /Duplicate/); assert.ok(!deriveKey(Buffer.alloc(32, 1), 'log').equals(Buffer.alloc(32, 1)), 'the signing key is not the master key');
  for (const e of [() => decrypt(old, parseKeyring(newMasterKey('k1')), 'file:9:data')]) try { e(); } catch (err) { assert.ok(!String(err).includes(k1.split(':')[1]), 'an error never contains key material'); }
});

test('FileStore: content AND metadata (file names can hold registration numbers) are unreadable on disk; plain files from before still read; secure() seals them; rotation and tampering behave', async () => {
  const dir = path.join(tmp, 'files'); let ring = none; const store = new FileStore({ dir, secret: 's'.repeat(32), keyring: () => ring });
  const legacy = await store.put({ userId: 'u1', name: '2215061920-Alice.pdf', mime: 'application/pdf', kind: 'pdf', data: Buffer.from(SECRET) }); assert.ok((await fs.readFile(path.join(dir, legacy.id))).toString().includes('Alice'), 'before encryption: plain, as it always was');
  ring = ring1; const fresh = await store.put({ userId: 'u1', name: '2215061920-Bob.pdf', mime: 'application/pdf', kind: 'pdf', data: Buffer.from(SECRET) });
  const raw = await fs.readFile(path.join(dir, fresh.id)), rawMeta = await fs.readFile(path.join(dir, fresh.id + '.json')); assert.ok(isEncrypted(raw) && isEncrypted(rawMeta)); for (const b of [raw, rawMeta]) { const t = b.toString('latin1'); assert.ok(!t.includes('Alice') && !t.includes('Bob') && !t.includes('2215061920') && !t.includes('application/pdf') && !t.includes('u1')); }
  assert.equal((await store.read(fresh.id, 'u1')).data.toString(), SECRET); assert.equal((await store.read(legacy.id, 'u1')).data.toString(), SECRET, 'a plain file from before is still readable'); await assert.rejects(store.read(fresh.id, 'u2'), /forbidden/);
  assert.equal((await store.readRange(fresh.id, 'u1', 6, 5)).data.toString(), SECRET.slice(6, 11)); const chunks: Buffer[] = []; for await (const c of (await store.openStream(fresh.id, 'u1', { start: 0, end: 4 })).stream) chunks.push(Buffer.from(c)); assert.equal(Buffer.concat(chunks).toString(), SECRET.slice(0, 5));
  const before = await store.encryptionStats(); assert.deepEqual([before.encrypted, before.plain], [1, 1]); const run1 = await store.secure(); assert.equal(run1.sealed, 1); assert.equal(run1.failed, 0); assert.deepEqual([(await store.encryptionStats()).plain], [0]); assert.equal((await store.read(legacy.id, 'u1')).data.toString(), SECRET); assert.equal((await store.secure()).sealed, 0, 'safe to run again');
  // rotation: new key first, old key kept until everything is re-wrapped
  ring = ring12; assert.equal((await store.read(fresh.id, 'u1')).data.toString(), SECRET); const rot = await store.secure(); assert.equal(rot.rewrapped, 2); ring = ring2only; assert.equal((await store.read(fresh.id, 'u1')).data.toString(), SECRET, 'the old key is no longer needed'); assert.equal((await store.read(legacy.id, 'u1')).data.toString(), SECRET);
  // tampering and swapping
  const file = path.join(dir, fresh.id); const bytes = await fs.readFile(file); bytes[bytes.length - 30] ^= 0xff; await fs.writeFile(file, bytes); await assert.rejects(store.read(fresh.id, 'u1'), (e: any) => e instanceof CryptoError && e.code === 'tampered');
  const other = await store.put({ userId: 'u1', name: 'o.pdf', mime: 'application/pdf', kind: 'pdf', data: Buffer.from('other') }); await fs.copyFile(path.join(dir, other.id), path.join(dir, legacy.id)); await assert.rejects(store.read(legacy.id, 'u1'), (e: any) => e.code === 'tampered', 'a valid file moved onto another id is refused');
  ring = none; await assert.rejects(store.read(other.id, 'u1'), (e: any) => e.code === 'no_key' || e.code === 'unknown_key', 'without a key, sealed files stay sealed');
});

test('OwnedRecordStore: student names and marks are unreadable on disk, other owners see nothing, plain records migrate, a tampered record is loud', async () => {
  const dir = path.join(tmp, 'records'); let ring = none; const store = new OwnedRecordStore<any>(dir, 1e9, () => ring);
  const plain = await store.create('u1', { student: 'Alice Uwase', reg: '2215061920', marks: 14.5 }); assert.ok((await fs.readFile(path.join(dir, `${plain.id}.json`), 'utf8')).includes('Alice'), 'before: plain as it was');
  ring = ring1; const sealed = await store.create('u1', { student: 'Bob Mugisha', reg: '2200000002', marks: 9 }); const raw = await fs.readFile(path.join(dir, `${sealed.id}.json`)); assert.ok(isEncrypted(raw)); assert.ok(!raw.toString('latin1').includes('Bob') && !raw.toString('latin1').includes('2200000002') && !raw.toString('latin1').includes('u1'));
  assert.equal((await store.get(sealed.id, 'u1'))!.student, 'Bob Mugisha'); assert.equal(await store.get(sealed.id, 'u2'), null, 'another owner gets nothing'); assert.equal((await store.list('u1')).length, 2, 'plain and sealed records list together');
  const upd = await store.update(plain.id, 'u1', (r: any) => { r.marks = 15; }); assert.equal(upd.marks, 15); assert.ok(isEncrypted(await fs.readFile(path.join(dir, `${plain.id}.json`))), 'an update seals a plain record'); const s = await store.encryptionStats(); assert.deepEqual([s.encrypted, s.plain], [2, 0]);
  const third = await store.create('u1', { student: 'Carol', reg: 'R3', marks: 1 }); ring = ring12; const mig = await store.secure(); assert.equal(mig.rewrapped, 3); ring = ring2only; assert.equal((await store.get(third.id, 'u1'))!.student, 'Carol');
  const f = path.join(dir, `${sealed.id}.json`); const b = await fs.readFile(f); b[b.length - 20] ^= 1; await fs.writeFile(f, b); await assert.rejects(store.get(sealed.id, 'u1'), (e: any) => e instanceof CryptoError, 'an altered record is an error, not a missing record'); assert.equal((await store.list('u1')).length, 2, 'lists skip it rather than hand out damaged data');
});
