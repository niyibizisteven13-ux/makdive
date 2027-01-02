/**
 * Private Vault cryptography. It runs in the browser (and in tests under Node) with the platform's WebCrypto: AES-256-GCM and PBKDF2-SHA-256, no homemade primitives.
 * The server only ever receives ciphertext and wrapped keys. It never receives the passphrase, the recovery key, the vault key or a file key.
 *
 *   passphrase --PBKDF2--> KEK --wraps--> vault key (VMK, random 256-bit)   (also wrapped by a recovery key)
 *   VMK --wraps--> one random file key per item --encrypts--> the file and its name/type (AES-256-GCM, fresh 96-bit nonce each time)
 *
 * Every ciphertext is bound to its item id as associated data, so a blob moved onto another item fails to decrypt.
 */
const enc = new TextEncoder(), dec = new TextDecoder();
export const PBKDF2_ITERATIONS = 600_000; export const MIN_PASSPHRASE = 12; const VERSION = 1;
const subtle = () => (globalThis.crypto as Crypto).subtle; const rand = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export const b64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
export const unb64 = (s: string) => { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
export interface Wrapped { iv: string; data: string }
export interface VaultKeys { kdf: { salt: string; iterations: number }; wrappedByPass: Wrapped; wrappedByRecovery: Wrapped }
export interface SealedItem { ciphertext: Uint8Array; wrappedKey: Wrapped; encMeta: string }

const kek = async (passphrase: string, salt: Uint8Array, iterations: number) => {
  const base = await subtle().importKey('raw', enc.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
};
const wrap = async (key: CryptoKey, wrapping: CryptoKey, aad: string): Promise<Wrapped> => { const iv = rand(12); const data = new Uint8Array(await subtle().wrapKey('raw', key, wrapping, { name: 'AES-GCM', iv, additionalData: enc.encode(aad) })); return { iv: b64(iv), data: b64(data) }; };
const unwrap = (w: Wrapped, wrapping: CryptoKey, aad: string, usages: KeyUsage[], extractable = false) => subtle().unwrapKey('raw', unb64(w.data), wrapping, { name: 'AES-GCM', iv: unb64(w.iv), additionalData: enc.encode(aad) }, { name: 'AES-GCM', length: 256 }, extractable, usages);

/** A recovery key is 32 random bytes shown as 8 groups of 8 hex characters. It is the ONLY other way in; Makdive does not keep a copy. */
export const formatRecoveryKey = (raw: Uint8Array) => [...raw].map((x) => x.toString(16).padStart(2, '0')).join('').match(/.{8}/g)!.join('-');
export const parseRecoveryKey = (s: string) => { const h = s.replace(/[^0-9a-f]/gi, '').toLowerCase(); if (h.length !== 64) throw new Error('A recovery key has 64 characters (8 groups of 8).'); return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16))); };
const recoveryKek = (raw: Uint8Array) => subtle().importKey('raw', raw, 'AES-GCM', false, ['wrapKey', 'unwrapKey']);

export function passphraseProblem(p: string): string | null { if (p.length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters. A few random words is best.`; if (/^(.)\1+$/.test(p) || new Set(p).size < 5) return 'That passphrase is too repetitive.'; return null; }

/** Creates a new vault. `recoveryKey` is shown to the person once; only its wrapped effect is sent to the server. */
export async function createVault(passphrase: string): Promise<{ keys: VaultKeys; recoveryKey: string; vmk: CryptoKey }> {
  const bad = passphraseProblem(passphrase); if (bad) throw new Error(bad);
  const vmkExtractable = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  const salt = rand(16); const rk = rand(32);
  const keys: VaultKeys = { kdf: { salt: b64(salt), iterations: PBKDF2_ITERATIONS }, wrappedByPass: await wrap(vmkExtractable, await kek(passphrase, salt, PBKDF2_ITERATIONS), 'vault:v1:pass'), wrappedByRecovery: await wrap(vmkExtractable, await recoveryKek(rk), 'vault:v1:recovery') };
  const vmk = await unwrap(keys.wrappedByPass, await kek(passphrase, salt, PBKDF2_ITERATIONS), 'vault:v1:pass', ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']); // the working copy cannot be exported
  return { keys, recoveryKey: formatRecoveryKey(rk), vmk };
}
export async function unlockWithPassphrase(passphrase: string, keys: VaultKeys): Promise<CryptoKey> {
  try { return await unwrap(keys.wrappedByPass, await kek(passphrase, unb64(keys.kdf.salt), keys.kdf.iterations), 'vault:v1:pass', ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']); } catch { throw new Error('That passphrase is not right.'); }
}
export async function unlockWithRecoveryKey(recoveryKey: string, keys: VaultKeys): Promise<CryptoKey> {
  const raw = parseRecoveryKey(recoveryKey); try { return await unwrap(keys.wrappedByRecovery, await recoveryKek(raw), 'vault:v1:recovery', ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']); } catch { throw new Error('That recovery key is not right.'); }
}
/** A new passphrase for an unlocked vault: the same vault key, wrapped again. Files are not re-encrypted. Needs the vault key as an extractable copy, so it is done from the recovery key or old passphrase. */
export async function changePassphrase(oldPassphrase: string, newPassphrase: string, keys: VaultKeys): Promise<VaultKeys> {
  const bad = passphraseProblem(newPassphrase); if (bad) throw new Error(bad);
  let vmk: CryptoKey; try { vmk = await unwrap(keys.wrappedByPass, await kek(oldPassphrase, unb64(keys.kdf.salt), keys.kdf.iterations), 'vault:v1:pass', ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt'], true); } catch { throw new Error('That passphrase is not right.'); }
  const salt = rand(16); return { ...keys, kdf: { salt: b64(salt), iterations: PBKDF2_ITERATIONS }, wrappedByPass: await wrap(vmk, await kek(newPassphrase, salt, PBKDF2_ITERATIONS), 'vault:v1:pass') };
}

const aad = (itemId: string, part: 'data' | 'meta' | 'key') => enc.encode(`vault:v${VERSION}:item:${itemId}:${part}`);
export async function sealItem(vmk: CryptoKey, itemId: string, plain: Uint8Array, meta: { name: string; type: string }): Promise<SealedItem> {
  const fk = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const nonce = rand(12); const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(itemId, 'data') }, fk, plain));
  const mn = rand(12); const mc = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: mn, additionalData: aad(itemId, 'meta') }, fk, enc.encode(JSON.stringify(meta))));
  const ciphertext = new Uint8Array(1 + 12 + ct.length); ciphertext[0] = VERSION; ciphertext.set(nonce, 1); ciphertext.set(ct, 13);
  const mb = new Uint8Array(12 + mc.length); mb.set(mn); mb.set(mc, 12);
  return { ciphertext, wrappedKey: await wrap(fk, vmk, `vault:v1:item:${itemId}:key`), encMeta: b64(mb) };
}
async function fileKey(vmk: CryptoKey, itemId: string, w: Wrapped) { return unwrap(w, vmk, `vault:v1:item:${itemId}:key`, ['decrypt']); }
export async function openMeta(vmk: CryptoKey, itemId: string, wrappedKey: Wrapped, encMeta: string): Promise<{ name: string; type: string }> {
  try { const fk = await fileKey(vmk, itemId, wrappedKey); const b = unb64(encMeta); return JSON.parse(dec.decode(await subtle().decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: aad(itemId, 'meta') }, fk, b.subarray(12)))); } catch { throw new Error('This item could not be verified.'); }
}
export async function openItem(vmk: CryptoKey, itemId: string, wrappedKey: Wrapped, ciphertext: Uint8Array): Promise<Uint8Array> {
  if (ciphertext[0] !== VERSION) throw new Error('Unknown vault format.');
  try { const fk = await fileKey(vmk, itemId, wrappedKey); return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: ciphertext.subarray(1, 13), additionalData: aad(itemId, 'data') }, fk, ciphertext.subarray(13))); } catch { throw new Error('This file failed its integrity check. It was altered or damaged.'); }
}
