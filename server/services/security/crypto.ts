import { createCipheriv, createDecipheriv, createHash, randomBytes, hkdfSync } from 'node:crypto';

/**
 * Encryption at rest with envelope keys, using Node's built-in OpenSSL AES-256-GCM (no homemade cryptography).
 *
 *   master key (32 bytes, from the server's environment, never written to data or logs)
 *     └─ wraps a fresh random data key for EVERY file or record (AES-256-GCM)
 *          └─ encrypts the content (AES-256-GCM, its own random 96-bit nonce)
 *
 * Both layers are authenticated, and the file's or record's id is bound in as associated data, so a ciphertext copied onto another id, or altered in any way,
 * fails to decrypt. Rotation re-wraps the small data keys under a new master key without touching the content.
 *
 * IMPORTANT: the master key lives on the server, so this protects data at rest (a stolen disk, a leaked backup, another account on the machine). It is NOT
 * end-to-end encryption: whoever controls the running server and its environment can decrypt.
 *
 * Layout: "MKE1" | keyId (4 bytes) | wrap nonce (12) | wrapped data key (32) | wrap tag (16) | content nonce (12) | ciphertext | content tag (16)
 */
const MAGIC = Buffer.from('MKE1'); const HEAD = 4 + 4 + 12 + 32 + 16 + 12;
export class CryptoError extends Error { constructor(readonly code: 'no_key' | 'unknown_key' | 'tampered' | 'bad_format', message: string) { super(message); } }

export interface KeyEntry { id: string; key: Buffer }
export interface Keyring { current: KeyEntry | null; all: Map<string, Buffer> }

/** MAKDIVE_MASTER_KEYS: comma-separated "id:base64key" entries, newest first (for example "k2:...,k1:..."). Each key is 32 random bytes. Returns null when unset. */
export function parseKeyring(spec: string | undefined): Keyring {
  const all = new Map<string, Buffer>(); let current: KeyEntry | null = null;
  for (const part of (spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(':'); const id = part.slice(0, i); const key = Buffer.from(part.slice(i + 1), 'base64');
    if (i < 1 || !/^[A-Za-z0-9_-]{1,24}$/.test(id) || key.length !== 32) throw new Error('MAKDIVE_MASTER_KEYS must be "id:base64" with 32 random bytes per key. Generate one with: npm run security:key');
    if (all.has(id)) throw new Error(`Duplicate master key id "${id}".`); all.set(id, key); current ??= { id, key };
  }
  return { current, all };
}
export const newMasterKey = (id: string) => `${id}:${randomBytes(32).toString('base64')}`;
const idBytes = (id: string) => createHash('sha256').update(id).digest().subarray(0, 4);
const aad = (context: string) => Buffer.from(`makdive:v1:${context}`);

export function isEncrypted(data: Buffer): boolean { return data.length >= HEAD + 16 && data.subarray(0, 4).equals(MAGIC); }
/** Which master key (by id) wrapped this content, or null when it is not encrypted content. */
export function keyIdOf(data: Buffer, ring: Keyring): string | null { if (!isEncrypted(data)) return null; const b = data.subarray(4, 8); for (const id of ring.all.keys()) if (idBytes(id).equals(b)) return id; return null; }

export function encrypt(plain: Buffer, ring: Keyring, context: string): Buffer {
  if (!ring.current) throw new CryptoError('no_key', 'No master key is configured.');
  const dataKey = randomBytes(32); const wn = randomBytes(12); const wc = createCipheriv('aes-256-gcm', ring.current.key, wn); wc.setAAD(aad(`wrap:${context}`)); const wrapped = Buffer.concat([wc.update(dataKey), wc.final()]); const wt = wc.getAuthTag();
  const cn = randomBytes(12); const cc = createCipheriv('aes-256-gcm', dataKey, cn); cc.setAAD(aad(`data:${context}`)); const ct = Buffer.concat([cc.update(plain), cc.final()]); const tag = cc.getAuthTag(); dataKey.fill(0);
  return Buffer.concat([MAGIC, idBytes(ring.current.id), wn, wrapped, wt, cn, ct, tag]);
}

export function decrypt(blob: Buffer, ring: Keyring, context: string): Buffer {
  if (!isEncrypted(blob)) throw new CryptoError('bad_format', 'Not encrypted content.');
  const id = keyIdOf(blob, ring); if (!id) throw new CryptoError('unknown_key', 'This content was encrypted with a master key that is not configured.'); const master = ring.all.get(id)!;
  let dataKey: Buffer; try { const wn = blob.subarray(8, 20), wrapped = blob.subarray(20, 52), wt = blob.subarray(52, 68); const d = createDecipheriv('aes-256-gcm', master, wn); d.setAAD(aad(`wrap:${context}`)); d.setAuthTag(wt); dataKey = Buffer.concat([d.update(wrapped), d.final()]); } catch { throw new CryptoError('tampered', 'The data key could not be verified (wrong id, wrong key, or altered content).'); }
  try { const cn = blob.subarray(68, 80), tag = blob.subarray(blob.length - 16), ct = blob.subarray(80, blob.length - 16); const d = createDecipheriv('aes-256-gcm', dataKey, cn); d.setAAD(aad(`data:${context}`)); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]); }
  catch { throw new CryptoError('tampered', 'The content failed its integrity check (altered, truncated, or moved to another id).'); } finally { dataKey.fill(0); }
}

/** Re-wraps the data key under the current master key, leaving the content bytes as they are. Returns null if already under the current key. */
export function rewrap(blob: Buffer, ring: Keyring, context: string): Buffer | null {
  if (!ring.current) throw new CryptoError('no_key', 'No master key is configured.'); const id = keyIdOf(blob, ring); if (!id) throw new CryptoError('unknown_key', 'Unknown master key.'); if (id === ring.current.id) return null;
  const old = ring.all.get(id)!; let dataKey: Buffer; try { const d = createDecipheriv('aes-256-gcm', old, blob.subarray(8, 20)); d.setAAD(aad(`wrap:${context}`)); d.setAuthTag(blob.subarray(52, 68)); dataKey = Buffer.concat([d.update(blob.subarray(20, 52)), d.final()]); } catch { throw new CryptoError('tampered', 'The data key could not be verified.'); }
  const wn = randomBytes(12); const c = createCipheriv('aes-256-gcm', ring.current.key, wn); c.setAAD(aad(`wrap:${context}`)); const wrapped = Buffer.concat([c.update(dataKey), c.final()]); const wt = c.getAuthTag(); dataKey.fill(0);
  return Buffer.concat([MAGIC, idBytes(ring.current.id), wn, wrapped, wt, blob.subarray(68)]);
}

/** A separate key for signing the security log, derived from the master key (so it needs no second secret and never equals the encryption key). */
export const deriveKey = (secret: Buffer | string, label: string): Buffer => Buffer.from(hkdfSync('sha256', typeof secret === 'string' ? Buffer.from(secret) : secret, Buffer.alloc(0), `makdive:${label}`, 32));
