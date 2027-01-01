import { authFetch } from './authFetch';

/** Passkeys (Face ID, fingerprint, phone or security key) through the browser's built-in WebAuthn. Nothing secret ever leaves the device. */
const toBuf = (s: string): ArrayBuffer => { const p = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4); const b = atob(p); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; };
const toB64u = (b: ArrayBuffer | null): string | undefined => { if (!b) return undefined; const u = new Uint8Array(b); let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
export const passkeysSupported = () => typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;

async function post<T>(path: string, body?: unknown): Promise<T> {
  const r = await authFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const j = await r.json().catch(() => ({})) as { error?: string } & T; if (!r.ok) throw new Error(j.error || 'That did not work. Try again.'); return j;
}
const nice = (e: unknown) => { const n = (e as { name?: string })?.name; return n === 'NotAllowedError' ? new Error('Cancelled. Nothing was changed.') : n === 'InvalidStateError' ? new Error('This device is already added.') : e instanceof Error ? e : new Error('That did not work.'); };

export async function addPasskey(label: string): Promise<void> {
  try {
    const o = await post<any>('/api/account/passkeys/register/options');
    const cred = await navigator.credentials.create({ publicKey: { ...o, challenge: toBuf(o.challenge), user: { ...o.user, id: toBuf(o.user.id) }, excludeCredentials: (o.excludeCredentials ?? []).map((c: any) => ({ ...c, id: toBuf(c.id) })) } }) as PublicKeyCredential | null;
    if (!cred) throw new Error('Cancelled. Nothing was changed.'); const r = cred.response as AuthenticatorAttestationResponse;
    await post('/api/account/passkeys/register/verify', { label, response: { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: (cred as any).authenticatorAttachment,
      response: { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject), transports: r.getTransports?.() ?? [] } } });
  } catch (e) { throw nice(e); }
}

/** Asks the device to confirm it is the lecturer (Face ID, fingerprint or the device PIN), then the server opens results for a few minutes. */
export async function unlockResults(): Promise<void> {
  try {
    const o = await post<any>('/api/account/unlock/options');
    const cred = await navigator.credentials.get({ publicKey: { ...o, challenge: toBuf(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c: any) => ({ ...c, id: toBuf(c.id) })) } }) as PublicKeyCredential | null;
    if (!cred) throw new Error('Cancelled.'); const r = cred.response as AuthenticatorAssertionResponse;
    await post('/api/account/unlock/verify', { response: { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
      response: { clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature), userHandle: toB64u(r.userHandle) } } });
  } catch (e) { throw nice(e); }
}
