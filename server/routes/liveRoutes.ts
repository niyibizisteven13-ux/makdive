import { Router } from 'express';
import { attach } from '../services/live/hub.js';

/** GET /api/events (sign-in required, mounted behind requireAuth): the live stream described in services/live/hub.ts. */
export function createLiveRouter() {
  const r = Router();
  r.get('/', (req, res) => { const id = (req as unknown as { user?: { userId?: string } }).user?.userId; if (!id) { res.status(401).json({ error: 'Sign in first.' }); return; } attach(id, res, (fn) => { req.on('close', fn); }); });
  return r;
}
