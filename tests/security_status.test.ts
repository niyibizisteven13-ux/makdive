import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createSecurityStatus } from '../server/services/security/status.ts';
import { OwnedRecordStore } from '../server/services/storage/ownedRecordStore.ts';
import { parseKeyring, newMasterKey } from '../server/services/security/crypto.ts';

test('SECURITY STATUS only reports "on" when measured: off without a key, partial while plain items remain, on once all are sealed, end-to-end always off', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-')); const prev = process.env.MAKDIVE_MASTER_KEYS;
  try {
    delete process.env.MAKDIVE_MASTER_KEYS; let ring = parseKeyring(undefined); const store = new OwnedRecordStore<any>(dir, 1e9, () => ring); await store.create('u', { student: 'Made Up', reg: 'R1' }); await store.create('u', { student: 'Made Up 2', reg: 'R2' });
    const mk = () => createSecurityStatus([store]); let s = await mk().status(true); assert.equal(s.atRest.state, 'off'); assert.match(s.atRest.detail, /not encrypted/); assert.equal(s.transport.state, 'on'); assert.equal((await mk().status(false)).transport.state, 'off'); assert.equal(s.endToEnd.state, 'off');
    process.env.MAKDIVE_MASTER_KEYS = newMasterKey('k1'); ring = parseKeyring(process.env.MAKDIVE_MASTER_KEYS); await store.create('u', { student: 'Sealed', reg: 'R3' });
    s = await mk().status(true); assert.equal(s.atRest.state, 'partial'); assert.deepEqual([s.atRest.encrypted, s.atRest.plain], [1, 2]);
    const m = mk(); await m.maintain(); s = await m.status(true); assert.equal(s.atRest.state, 'on'); assert.equal(s.atRest.plain, 0); assert.equal(s.endToEnd.state, 'off');
    assert.ok(!JSON.stringify(s).includes('Made Up'), 'the status holds counts only, never anyone\u2019s data');
  } finally { if (prev === undefined) delete process.env.MAKDIVE_MASTER_KEYS; else process.env.MAKDIVE_MASTER_KEYS = prev; await fs.rm(dir, { recursive: true, force: true }); }
});
