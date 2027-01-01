import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { shares } from '../runtime.js';
import { ShareError } from '../services/shares.js';
import logger from '../utils/logger.js';

const userIdOf = (req: Request): string => (req as any).user?.userId;
const run = (f: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  f(req, res).catch((err) => {
    if (err instanceof ShareError) { if (err.code === 'LOCKED') res.set('Retry-After', '600'); return res.status(err.status).json({ code: err.code, error: err.message }); }
    if (err instanceof z.ZodError) return res.status(400).json({ code: 'INVALID_REQUEST', error: err.issues.map((i) => i.message).join('; ') });
    logger.warn('[share] request failed', { errorType: err?.name }); next(err);
  });
};

/** What a student sees. No sign-in: the long link is the way in, and the student then says who they are. Nothing is cached or indexed. */
export const publicShareRouter = Router();
publicShareRouter.use((_req, res, next) => { res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); next(); });
publicShareRouter.get('/:token/info', run(async (req, res) => { res.json(await shares.info(String(req.params.token))); }));
publicShareRouter.post('/:token/open', run(async (req, res) => {
  const b = z.object({ id: z.string().max(80).optional(), name: z.string().max(120).optional(), pin: z.string().max(40).optional() }).strict().parse(req.body ?? {});
  res.json(await shares.open(String(req.params.token), b, req.ip || 'unknown'));
}));
publicShareRouter.get('/:token/paper/:which(marked|original)/:n', run(async (req, res) => {
  const n = Math.max(1, Math.min(2000, parseInt(String(req.params.n), 10) || 1));
  const img = await shares.page(String(req.params.token), typeof req.query.v === 'string' ? req.query.v : undefined, req.params.which as 'marked' | 'original', n);
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline' }).send(img.data);
}));

/** The lecturer's side: make, list, extend and switch off links (behind sign-in). */
export const sharesRouter = Router();
sharesRouter.get('/', run(async (req, res) => { res.set('Cache-Control', 'private, no-store').json({ shares: await shares.list(userIdOf(req), typeof req.query.examId === 'string' ? req.query.examId.slice(0, 80) : undefined) }); }));
sharesRouter.post('/', run(async (req, res) => {
  const b = z.object({ examId: z.string().min(1).max(80), students: z.array(z.string().min(1).max(60)).max(2000).optional(), identity: z.enum(['either', 'id', 'name', 'both']).optional(),
    show: z.object({ marks: z.boolean(), questions: z.boolean(), feedback: z.boolean(), marked: z.boolean(), original: z.boolean() }).partial().optional(), pin: z.string().max(20).optional(), days: z.number().min(1).max(365).optional(), until: z.string().max(40).optional() }).strict().parse(req.body ?? {});
  res.status(201).json(await shares.create(userIdOf(req), b));
}));
sharesRouter.post('/:id/revoke', run(async (req, res) => { res.json(await shares.revoke(userIdOf(req), String(req.params.id))); }));
sharesRouter.post('/:id/extend', run(async (req, res) => { const b = z.object({ days: z.number().min(1).max(365) }).strict().parse(req.body ?? {}); res.json(await shares.extend(userIdOf(req), String(req.params.id), b.days)); }));
sharesRouter.delete('/:id', run(async (req, res) => { res.json(await shares.remove(userIdOf(req), String(req.params.id))); }));
