import { createHmac, timingSafeEqual } from 'node:crypto';
import type { OwnedRecord, OwnedRecordStore } from './storage/ownedRecordStore.js';
import { recordId } from './records/service.js';

/**
 * The lecturer's profile and their passkeys, kept together in one small record per account. Passkeys use WebAuthn (Face ID, fingerprint, a
 * phone or a security key): only a public key is stored here, never anything that could be used to sign in elsewhere.
 */
export interface PasskeyCred { id: string; publicKey: string; counter: number; transports?: string[]; label: string; createdAt: string; lastUsedAt?: string }
export interface Profile { displayName: string; title: string; institution: string; department: string; staffId: string; country: string; defaultIdLabel: string }
export interface AccountRecord extends OwnedRecord { profile: Profile; passkeys: PasskeyCred[]; /** When on, results and records open only after a passkey check. */ protectResults: boolean }
export class AccountError extends Error { constructor(public code: string, message: string, public status = 400) { super(message); } }

const EMPTY: Profile = { displayName: '', title: '', institution: '', department: '', staffId: '', country: 'Rwanda', defaultIdLabel: 'Registration number' };
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function createAccount(store: OwnedRecordStore<AccountRecord>) {
  const id = (userId: string) => recordId(userId, '__account__');
  async function load(userId: string): Promise<AccountRecord | null> { return store.get(id(userId), userId); }
  async function save(userId: string, patch: (a: { profile: Profile; passkeys: PasskeyCred[]; protectResults: boolean }) => void) {
    const cur = await load(userId); const next = { profile: { ...EMPTY, ...(cur?.profile ?? {}) }, passkeys: [...(cur?.passkeys ?? [])], protectResults: cur?.protectResults ?? false };
    patch(next); return store.put(id(userId), userId, next);
  }
  const publicView = (a: AccountRecord | null) => {
    const profile = { ...EMPTY, ...(a?.profile ?? {}) };
    return { profile, profileComplete: !!(profile.displayName && profile.institution), protectResults: !!a?.protectResults && (a?.passkeys.length ?? 0) > 0,
      passkeys: (a?.passkeys ?? []).map((p) => ({ id: p.id, label: p.label, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt ?? null })) };
  };
  return {
    view: async (userId: string) => publicView(await load(userId)),
    profileOf: async (userId: string) => ({ ...EMPTY, ...((await load(userId))?.profile ?? {}) }),
    async saveProfile(userId: string, input: Partial<Profile>) {
      await save(userId, (a) => { const p = a.profile;
        if (input.displayName !== undefined) p.displayName = clean(input.displayName, 80); if (input.title !== undefined) p.title = clean(input.title, 40); if (input.institution !== undefined) p.institution = clean(input.institution, 120);
        if (input.department !== undefined) p.department = clean(input.department, 120); if (input.staffId !== undefined) p.staffId = clean(input.staffId, 40); if (input.country !== undefined) p.country = clean(input.country, 60);
        if (input.defaultIdLabel !== undefined) p.defaultIdLabel = clean(input.defaultIdLabel, 40) || 'Registration number'; });
      return publicView(await load(userId));
    },
    passkeys: async (userId: string) => (await load(userId))?.passkeys ?? [],
    async addPasskey(userId: string, cred: PasskeyCred) {
      if ((await load(userId))?.passkeys.some((p) => p.id === cred.id)) throw new AccountError('PASSKEY_EXISTS', 'This passkey is already added.', 409);
      await save(userId, (a) => { if (a.passkeys.length >= 10) throw new AccountError('TOO_MANY', 'At most 10 passkeys.', 400); a.passkeys.push({ ...cred, label: clean(cred.label, 40) || 'Passkey' }); });
    },
    async touchPasskey(userId: string, credId: string, counter: number) { await save(userId, (a) => { const p = a.passkeys.find((x) => x.id === credId); if (p) { p.counter = counter; p.lastUsedAt = new Date().toISOString(); } }); },
    async removePasskey(userId: string, credId: string) {
      let removed = false; await save(userId, (a) => { const n = a.passkeys.length; a.passkeys = a.passkeys.filter((p) => p.id !== credId); removed = a.passkeys.length < n; if (!a.passkeys.length) a.protectResults = false; });
      if (!removed) throw new AccountError('NOT_FOUND', 'No such passkey.', 404);
    },
    async setProtect(userId: string, on: boolean) {
      if (on && !((await load(userId))?.passkeys.length)) throw new AccountError('NO_PASSKEY', 'Add a passkey first, then turn the lock on.', 409);
      await save(userId, (a) => { a.protectResults = on; }); return publicView(await load(userId));
    },
    async isLocked(userId: string) { const a = await load(userId); return !!a?.protectResults && a.passkeys.length > 0; },
  };
}
export type Account = ReturnType<typeof createAccount>;

/** A short-lived proof that the passkey check just passed: signed so it cannot be forged or moved to another account. */
export function signUnlock(userId: string, secret: string, minutes = 10, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ u: userId, e: now + minutes * 60_000 })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(`unlock:${body}`).digest('base64url')}`;
}
export function verifyUnlock(token: string | undefined, userId: string, secret: string, now = Date.now()): boolean {
  if (!token) return false; const [body, sig] = token.split('.'); if (!body || !sig) return false;
  const want = createHmac('sha256', secret).update(`unlock:${body}`).digest('base64url'); const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try { const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u: string; e: number }; return v.u === userId && v.e > now; } catch { return false; }
}
