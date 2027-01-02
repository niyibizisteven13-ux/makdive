import type { OwnedRecord, OwnedRecordStore } from '../storage/ownedRecordStore.js';
import type { FileStore } from '../ai/files/FileStore.js';

/**
 * The server side of the Private Vault. It stores opaque ciphertext and wrapped keys for the owner and gives them back to the owner. It has no passphrase, recovery
 * key, vault key or file key, and no way to make one, so it cannot read a vault item. It can see sizes, times and how many items exist.
 */
export interface Wrapped { iv: string; data: string }
export interface VaultKeysRecord extends OwnedRecord { kind: 'keys'; kdf: { salt: string; iterations: number }; wrappedByPass: Wrapped; wrappedByRecovery: Wrapped }
export interface VaultItemRecord extends OwnedRecord { kind: 'item'; fileId: string; size: number; wrappedKey: Wrapped; encMeta: string }
export type VaultRecord = VaultKeysRecord | VaultItemRecord;
export class VaultError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const MAX_BYTES = 15 * 1024 * 1024, MAX_ITEMS = 2000, TEN_YEARS = 10 * 365 * 24 * 3600 * 1000;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/; const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const b64Len = (s: unknown, min: number, max: number) => typeof s === 'string' && B64.test(s) && Buffer.from(s, 'base64').length >= min && Buffer.from(s, 'base64').length <= max;
const wrappedOk = (w: any): w is Wrapped => !!w && b64Len(w.iv, 12, 12) && b64Len(w.data, 48, 48); // 32-byte key + 16-byte tag
const kdfOk = (k: any) => !!k && b64Len(k.salt, 16, 16) && Number.isInteger(k.iterations) && k.iterations >= 310_000 && k.iterations <= 5_000_000;

export function createVault(store: OwnedRecordStore<VaultRecord>, files: FileStore) {
  const keysOf = async (userId: string) => (await store.list(userId, 5000)).find((r): r is VaultKeysRecord => r.kind === 'keys') ?? null;
  const itemsOf = async (userId: string) => (await store.list(userId, 5000)).filter((r): r is VaultItemRecord => r.kind === 'item').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    async state(userId: string) { const k = await keysOf(userId); return k ? { setup: true as const, kdf: k.kdf, wrappedByPass: k.wrappedByPass, wrappedByRecovery: k.wrappedByRecovery } : { setup: false as const }; },
    async isSetUp(userId: string) { return !!(await keysOf(userId)); },
    async setup(userId: string, b: any) {
      if (await keysOf(userId)) throw new VaultError(409, 'A vault already exists for this account.');
      if (!kdfOk(b?.kdf) || !wrappedOk(b?.wrappedByPass) || !wrappedOk(b?.wrappedByRecovery)) throw new VaultError(400, 'The vault keys are not valid.');
      await store.create(userId, { kind: 'keys', kdf: { salt: b.kdf.salt, iterations: b.kdf.iterations }, wrappedByPass: { iv: b.wrappedByPass.iv, data: b.wrappedByPass.data }, wrappedByRecovery: { iv: b.wrappedByRecovery.iv, data: b.wrappedByRecovery.data } } as never);
    },
    async changePassphrase(userId: string, b: any) {
      const k = await keysOf(userId); if (!k) throw new VaultError(404, 'No vault.'); if (!kdfOk(b?.kdf) || !wrappedOk(b?.wrappedByPass)) throw new VaultError(400, 'The vault keys are not valid.');
      await store.update(k.id, userId, (r) => { const x = r as VaultKeysRecord; x.kdf = { salt: b.kdf.salt, iterations: b.kdf.iterations }; x.wrappedByPass = { iv: b.wrappedByPass.iv, data: b.wrappedByPass.data }; });
    },
    async list(userId: string) { return (await itemsOf(userId)).map((r) => ({ id: r.id, size: r.size, createdAt: r.createdAt, wrappedKey: r.wrappedKey, encMeta: r.encMeta })); },
    async add(userId: string, b: any) {
      if (!(await keysOf(userId))) throw new VaultError(409, 'Set up your vault first.');
      if (typeof b?.id !== 'string' || !UUID.test(b.id)) throw new VaultError(400, 'Invalid item id.'); if (!wrappedOk(b.wrappedKey) || typeof b.encMeta !== 'string' || b.encMeta.length > 4096 || !B64.test(b.encMeta)) throw new VaultError(400, 'Invalid item keys.');
      if (typeof b.ciphertext !== 'string' || !B64.test(b.ciphertext)) throw new VaultError(400, 'Invalid content.'); const data = Buffer.from(b.ciphertext, 'base64');
      if (data.length > MAX_BYTES + 64) throw new VaultError(413, `Vault files can be up to ${MAX_BYTES / 1048576} MB.`); if (data.length < 13 + 16 || data[0] !== 1) throw new VaultError(400, 'Invalid content.');
      if ((await itemsOf(userId)).length >= MAX_ITEMS) throw new VaultError(409, 'The vault is full.');
      const f = await files.put({ userId, name: 'vault-item', mime: 'application/octet-stream', kind: 'document', data, ttlMs: TEN_YEARS });
      try { await store.put(b.id, userId, { kind: 'item', fileId: f.id, size: data.length, wrappedKey: { iv: b.wrappedKey.iv, data: b.wrappedKey.data }, encMeta: b.encMeta } as never); } catch { await files.delete(f.id, userId).catch(() => undefined); throw new VaultError(409, 'That item id is already in use.'); }
      return { id: b.id, size: data.length };
    },
    async blob(userId: string, id: string) { const r = await store.get(id, userId); if (!r || r.kind !== 'item') throw new VaultError(404, 'Not found.'); return (await files.read(r.fileId, userId)).data; },
    async remove(userId: string, id: string) { const r = await store.get(id, userId); if (!r || r.kind !== 'item') throw new VaultError(404, 'Not found.'); await files.delete(r.fileId, userId).catch(() => undefined); await store.delete(id, userId); },
  };
}
export type VaultService = ReturnType<typeof createVault>;
