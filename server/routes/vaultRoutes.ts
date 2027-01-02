import { Router, type Request, type Response } from 'express';
import { VaultError, type VaultService } from '../services/vault/vault.js';

/** /api/vault/* (behind requireAuth). Every call is for the signed-in user's own vault; ids of other users' items answer 404. */
export function createVaultRouter(v: VaultService) {
  const r = Router(); const uid = (req: Request) => (req as unknown as { user?: { userId?: string } }).user?.userId as string;
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => { res.set('Cache-Control', 'no-store'); fn(req, res).catch((e) => { if (e instanceof VaultError) res.status(e.status).json({ error: e.message }); else { res.status(500).json({ error: 'The vault could not complete that.' }); } }); };
  r.get('/', wrap(async (req, res) => res.json(await v.state(uid(req)))));
  r.post('/setup', wrap(async (req, res) => { await v.setup(uid(req), req.body); res.status(201).json({ ok: true }); }));
  r.post('/passphrase', wrap(async (req, res) => { await v.changePassphrase(uid(req), req.body); res.json({ ok: true }); }));
  r.get('/items', wrap(async (req, res) => res.json({ items: await v.list(uid(req)) })));
  r.post('/items', wrap(async (req, res) => res.status(201).json(await v.add(uid(req), req.body))));
  r.get('/items/:id/blob', wrap(async (req, res) => { const d = await v.blob(uid(req), String(req.params.id)); res.type('application/octet-stream').send(d); }));
  r.delete('/items/:id', wrap(async (req, res) => { await v.remove(uid(req), String(req.params.id)); res.json({ ok: true }); }));
  return r;
}
