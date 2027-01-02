import { Router } from 'express';
import type { createSecurityStatus } from '../services/security/status.js';

/** GET /api/security/status (behind requireAuth): the measured protection status shown in the app. Aggregate counts only; nothing about any person's data. */
export function createSecurityRouter(s: ReturnType<typeof createSecurityStatus>, vaultSetUp: (userId: string) => Promise<boolean> = async () => false) {
  const r = Router();
  r.get('/status', async (req, res) => { const uid = (req as unknown as { user?: { userId?: string } }).user?.userId; res.set('Cache-Control', 'no-store').json({ ...(await s.status(req.secure)), vault: { setup: uid ? await vaultSetUp(uid).catch(() => false) : false } }); });
  return r;
}
