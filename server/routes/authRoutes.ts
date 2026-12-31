import { Router, Request, Response, NextFunction } from 'express';
import {
  googleStart,
  googleCallback,
  googleOneTap,
  emailStart,
  emailVerify,
  getMe,
  logout,
  patchMe,
  getSessions,
  revokeSession,
  revokeAllSessions,
  refreshTokenHandler,
} from '../controllers/authController.js';
import {
  authLimiter,
  otpRequestIpLimiter,
  otpRequestEmailLimiter,
  otpVerifyIpLimiter,
  otpVerifyEmailLimiter,
} from '../../production/rateLimiter.js';
import { requireAuth } from '../../production/auth.js';

const router = Router();

const logErrors = (name: string, h: any) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await h(req, res, next);
    } catch (err: any) {
      console.error(`[AUTH ${name}]`, err?.code, err?.message, err?.stack);
      if (!res.headersSent) res.status(500).json({ error: { code: 'server_error', message: err?.message } });
    }
  };

/** Which sign-in methods this server offers, so the page shows only those that work. */
router.get('/providers', (_req, res) => res.json({ google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET), googleClientId: process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? process.env.GOOGLE_CLIENT_ID : null, email: true }));
router.get('/google/start', logErrors('googleStart', googleStart));
router.post('/google/onetap', authLimiter, logErrors('googleOneTap', googleOneTap));
router.get('/google/callback', logErrors('googleCallback', googleCallback));
router.post('/email/start', otpRequestIpLimiter, otpRequestEmailLimiter, logErrors('emailStart', emailStart));
router.post('/email/verify', otpVerifyIpLimiter, otpVerifyEmailLimiter, logErrors('emailVerify', emailVerify));
router.post('/refresh', authLimiter, logErrors('refreshToken', refreshTokenHandler));

router.get('/me', requireAuth, logErrors('getMe', getMe));
router.post('/logout', logErrors('logout', logout));
router.patch('/me', requireAuth, logErrors('patchMe', patchMe));

router.get('/sessions', requireAuth, logErrors('getSessions', getSessions));
router.delete('/sessions/:id', requireAuth, logErrors('revokeSession', revokeSession));
router.post('/logout-all', requireAuth, logErrors('revokeAllSessions', revokeAllSessions));

export default router;
