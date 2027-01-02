import { Router } from 'express';
import type { createSecurityStatus } from '../services/security/status.js';

/** GET /api/security/status (behind requireAuth): the measured protection status shown in the app. Aggregate counts only; nothing about any person's data. */
export function createSecurityRouter(s: ReturnType<typeof createSecurityStatus>) {
  const r = Router();
  r.get('/status', async (req, res) => { res.set('Cache-Control', 'no-store').json(await s.status(req.secure)); });
  return r;
}
