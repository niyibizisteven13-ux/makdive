import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { account } from '../runtime.js';
import { AccountError, signUnlock, verifyUnlock } from '../services/account.js';
import { getJwtSecret } from '../auth/secrets.js';
import logger from '../utils/logger.js';

/** Profile, passkeys and the results lock (mounted behind requireAuth). */
const userIdOf = (req: Request): string => (req as any).user?.userId;
const emailOf = (req: Request): string => (req as any).user?.email ?? userIdOf(req);
const UNLOCK_COOKIE = 'mk_unlock';
const unlockMinutes = () => Math.max(1, Math.min(120, Number(process.env.PASSKEY_UNLOCK_MINUTES ?? 10)));

/** The site's identity for WebAuthn: passkeys work only on this exact host. */
export function relyingParty(req: Request): { rpID: string; origin: string } {
  try { const u = new URL(process.env.APP_BASE_URL || ''); if (u.hostname) return { rpID: u.hostname, origin: u.origin }; } catch { /* use the request in development */ }
  if (process.env.NODE_ENV === 'production') throw new AccountError('NOT_CONFIGURED', 'APP_BASE_URL is not set, so passkeys cannot be used.', 500);
  return { rpID: req.hostname, origin: `${req.protocol}://${req.get('host')}` };
}

// One challenge at a time per person and purpose, valid for five minutes.
const challenges = new Map<string, { challenge: string; exp: number }>();
const putChallenge = (k: string, challenge: string) => { challenges.set(k, { challenge, exp: Date.now() + 5 * 60_000 }); if (challenges.size > 5000) for (const [key, v] of challenges) if (v.exp < Date.now()) challenges.delete(key); };
const takeChallenge = (k: string) => { const v = challenges.get(k); challenges.delete(k); if (!v || v.exp < Date.now()) throw new AccountError('CHALLENGE_EXPIRED', 'That took too long. Try again.', 400); return v.challenge; };

const run = (f: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  f(req, res).catch((err) => {
    if (err instanceof AccountError) return res.status(err.status).json({ code: err.code, error: err.message });
    if (err instanceof z.ZodError) return res.status(400).json({ code: 'INVALID_REQUEST', error: err.issues.map((i) => i.message).join('; ') });
    logger.warn('[account] request failed', { errorType: err?.name }); next(err);
  });
};
const secure = (req: Request) => process.env.NODE_ENV === 'production' || req.secure;
const setUnlock = (req: Request, res: Response) => res.cookie(UNLOCK_COOKIE, signUnlock(userIdOf(req), getJwtSecret(), unlockMinutes()), { httpOnly: true, sameSite: 'strict', secure: secure(req), path: '/api', maxAge: unlockMinutes() * 60_000 });

export const accountRouter = Router();
accountRouter.get('/', run(async (req, res) => {
  const v = await account.view(userIdOf(req)); const locked = v.protectResults;
  res.set('Cache-Control', 'private, no-store'); res.json({ ...v, unlocked: !locked || verifyUnlock((req as any).cookies?.[UNLOCK_COOKIE], userIdOf(req), getJwtSecret()), email: emailOf(req) });
}));
accountRouter.put('/profile', run(async (req, res) => {
  const b = z.object({ displayName: z.string().max(80), title: z.string().max(40), institution: z.string().max(120), department: z.string().max(120), staffId: z.string().max(40), country: z.string().max(60), defaultIdLabel: z.string().max(40) }).partial().strict().parse(req.body ?? {});
  res.json(await account.saveProfile(userIdOf(req), b));
}));

// ── Passkeys ───────────────────────────────────────────────────────────────────────────────────────────────────────────
accountRouter.post('/passkeys/register/options', run(async (req, res) => {
  const { rpID } = relyingParty(req); const uid = userIdOf(req); const existing = await account.passkeys(uid);
  const opts = await generateRegistrationOptions({ rpName: 'Makdive', rpID, userName: emailOf(req), userID: new TextEncoder().encode(uid), attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports as never })), authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' } });
  putChallenge(`reg:${uid}`, opts.challenge); res.json(opts);
}));
accountRouter.post('/passkeys/register/verify', run(async (req, res) => {
  const { rpID, origin } = relyingParty(req); const uid = userIdOf(req); const body = z.object({ response: z.any(), label: z.string().max(40).optional() }).parse(req.body ?? {});
  const v = await verifyRegistrationResponse({ response: body.response, expectedChallenge: takeChallenge(`reg:${uid}`), expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch(() => null);
  if (!v?.verified || !v.registrationInfo) throw new AccountError('PASSKEY_REJECTED', 'The passkey could not be verified. Try again.', 400);
  const c = v.registrationInfo.credential;
  await account.addPasskey(uid, { id: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter, transports: c.transports as string[] | undefined, label: body.label || 'Passkey', createdAt: new Date().toISOString() });
  res.status(201).json(await account.view(uid));
}));
accountRouter.delete('/passkeys/:id', run(async (req, res) => { await account.removePasskey(userIdOf(req), String(req.params.id).slice(0, 400)); res.json(await account.view(userIdOf(req))); }));
accountRouter.put('/protect', run(async (req, res) => { const b = z.object({ on: z.boolean() }).strict().parse(req.body ?? {}); const v = await account.setProtect(userIdOf(req), b.on); if (b.on) setUnlock(req, res); res.json(v); }));

// ── Unlock ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
accountRouter.post('/unlock/options', run(async (req, res) => {
  const { rpID } = relyingParty(req); const uid = userIdOf(req); const list = await account.passkeys(uid);
  if (!list.length) throw new AccountError('NO_PASSKEY', 'No passkey is set up.', 409);
  const opts = await generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: list.map((p) => ({ id: p.id, transports: p.transports as never })) });
  putChallenge(`auth:${uid}`, opts.challenge); res.json(opts);
}));
accountRouter.post('/unlock/verify', run(async (req, res) => {
  const { rpID, origin } = relyingParty(req); const uid = userIdOf(req); const body = z.object({ response: z.any() }).parse(req.body ?? {});
  const cred = (await account.passkeys(uid)).find((p) => p.id === body.response?.id);
  if (!cred) throw new AccountError('PASSKEY_REJECTED', 'That passkey is not set up on this account.', 400);
  const v = await verifyAuthenticationResponse({ response: body.response, expectedChallenge: takeChallenge(`auth:${uid}`), expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
    credential: { id: cred.id, publicKey: Buffer.from(cred.publicKey, 'base64url'), counter: cred.counter, transports: cred.transports as never } }).catch(() => null);
  if (!v?.verified) throw new AccountError('PASSKEY_REJECTED', 'The passkey check failed. Try again.', 400);
  await account.touchPasskey(uid, cred.id, v.authenticationInfo.newCounter); setUnlock(req, res); res.json({ unlocked: true, minutes: unlockMinutes() });
}));
accountRouter.post('/lock', run(async (req, res) => { res.clearCookie(UNLOCK_COOKIE, { path: '/api' }); res.json({ unlocked: false }); }));

/** Guards the routes it is put in front of: when the lecturer turned the lock on, results open only after a fresh passkey check. */
export async function requireUnlock(req: Request, res: Response, next: NextFunction) {
  try {
    const uid = userIdOf(req); if (!uid || !(await account.isLocked(uid))) return next();
    if (verifyUnlock((req as any).cookies?.[UNLOCK_COOKIE], uid, getJwtSecret())) return next();
    res.set('Cache-Control', 'private, no-store').status(423).json({ code: 'LOCKED', error: 'Unlock with your passkey to open results.' });
  } catch (e) { next(e); }
}
