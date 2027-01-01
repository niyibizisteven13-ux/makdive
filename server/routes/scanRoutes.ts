import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { verifyUploadLink } from '../services/exams/uploadLink.js';
import { getFileUrlSecret } from '../auth/secrets.js';
import { ScanError, type ScanService } from '../services/scan/sessions.js';
import { scanPageHtml } from '../services/scan/page.js';
import { SMARTSCAN_JS } from '../services/scan/clientScript.js';
import logger from '../utils/logger.js';

/**
 * SmartScan endpoints. Every request carries a signed, two-hour link that names one lecturer and one examination; a scan session must belong to both, so a link
 * can never reach another exam or another lecturer's pages. Pictures are sent through these endpoints only (private, never cached), not through public file addresses.
 */
const corner = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const corners = z.object({ tl: corner, tr: corner, br: corner, bl: corner });
const MODES = ['original', 'document', 'handwriting', 'bw', 'colour'] as const;
const photo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 1 } });

export function createScanRouter(scan: ScanService, examTitle: (userId: string, examId: string) => Promise<string>) {
  const r = Router(); const priv = (res: Response) => res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' });
  const claims = (req: Request) => verifyUploadLink(String(req.params.token), getFileUrlSecret(), Date.now(), 'scan');
  const fail = (res: Response, err: unknown) => {
    if (err instanceof ScanError) return res.status(err.status).json({ code: err.code, error: err.message });
    if (err instanceof z.ZodError) return res.status(400).json({ code: 'INVALID_REQUEST', error: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    if (err instanceof multer.MulterError) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ code: 'INVALID_UPLOAD', error: err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large (40 MB at most).' : 'The photo was not accepted.' });
    const x = err as { status?: number; code?: string; message?: string }; if (x?.status && x.status < 500 && x.message) return res.status(x.status).json({ code: x.code ?? 'REJECTED', error: x.message });
    logger.error('[scan] request failed', { errorType: (err as Error)?.name }); return res.status(500).json({ code: 'INTERNAL_ERROR', error: 'The request could not be completed.' });
  };
  const gate = (req: Request, res: Response) => { const c = claims(req); if (!c) { res.status(410).json({ code: 'LINK_EXPIRED', error: 'This scanning link has expired. Ask your AI app for a new one.' }); return null; } return c; };
  const owned = async (req: Request, res: Response) => { const c = gate(req, res); if (!c) return null; const s = await scan.load(c.u, String(req.params.sid)).catch(() => null); if (!s || s.examId !== c.e) { res.status(404).json({ code: 'NOT_FOUND', error: 'No such scan.' }); return null; } return { c, s }; };
  const dto = async (c: { u: string; e: string }, sid: string) => { const s = await scan.load(c.u, sid); return { ...scan.view(s), examTitle: await examTitle(c.u, c.e).catch(() => 'Examination'), busy: scan.view(s).busy }; };

  r.get('/scan/:token', async (req, res) => { const c = claims(req); if (!c) return res.status(410).type('text/plain').send('This scanning link has expired. Ask your AI app for a new one.'); priv(res).set('X-Frame-Options', 'DENY').type('html').send(scanPageHtml(await examTitle(c.u, c.e).catch(() => 'Examination'))); });
  r.get('/api/scan-assets/smartscan.js', (_req, res) => { res.set({ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(SMARTSCAN_JS); });

  r.get('/api/scan/:token/sessions', async (req, res) => { const c = gate(req, res); if (!c) return; try { priv(res).json({ sessions: await scan.list(c.u, c.e) }); } catch (e) { fail(res, e); } });
  r.post('/api/scan/:token/sessions', async (req, res) => { const c = gate(req, res); if (!c) return; try { const b = z.object({ registrationNumber: z.string().trim().max(40).optional(), expectedPages: z.number().int().min(1).max(500).optional() }).parse(req.body ?? {}); const s = await scan.create(c.u, c.e, b); priv(res).status(201).json({ session: await dto(c, s.id) }); } catch (e) { fail(res, e); } });
  r.get('/api/scan/:token/sessions/:sid', async (req, res) => { try { const o = await owned(req, res); if (!o) return; await scan.resume(o.c.u, o.s.id); priv(res).json({ session: await dto(o.c, o.s.id) }); } catch (e) { fail(res, e); } });
  r.post('/api/scan/:token/sessions/:sid/pages', async (req, res, next) => { const o = await owned(req, res).catch(() => null); if (!o) return; (req as any).own = o; next(); }, photo.single('page'), async (req, res) => {
    try { const o = (req as any).own as { c: { u: string; e: string }; s: { id: string } }; if (!req.file) return res.status(400).json({ code: 'NO_FILE', error: 'No photo was sent.' });
      const out = await scan.addPage(o.c.u, o.s.id, { name: req.file.originalname, buffer: req.file.buffer }, { replaceId: typeof req.query.replace === 'string' ? req.query.replace : undefined }); priv(res).status(201).json({ duplicateUpload: out.duplicateUpload, session: await dto(o.c, o.s.id) }); } catch (e) { fail(res, e); } });
  r.patch('/api/scan/:token/sessions/:sid/pages/:pid', async (req, res) => { try { const o = await owned(req, res); if (!o) return; const b = z.object({ mode: z.enum(MODES).optional(), rotate: z.number().int().optional(), corners: corners.nullable().optional(), autoCrop: z.boolean().optional() }).parse(req.body ?? {}); await scan.adjust(o.c.u, o.s.id, String(req.params.pid), b as never); priv(res).json({ session: await dto(o.c, o.s.id) }); } catch (e) { fail(res, e); } });
  r.delete('/api/scan/:token/sessions/:sid/pages/:pid', async (req, res) => { try { const o = await owned(req, res); if (!o) return; await scan.remove(o.c.u, o.s.id, String(req.params.pid)); priv(res).json({ session: await dto(o.c, o.s.id) }); } catch (e) { fail(res, e); } });
  r.post('/api/scan/:token/sessions/:sid/order', async (req, res) => { try { const o = await owned(req, res); if (!o) return; const b = z.object({ order: z.array(z.string().max(60)).max(500) }).parse(req.body ?? {}); await scan.reorder(o.c.u, o.s.id, b.order); priv(res).json({ session: await dto(o.c, o.s.id) }); } catch (e) { fail(res, e); } });
  r.get('/api/scan/:token/sessions/:sid/pages/:pid/image', async (req, res) => { try { const o = await owned(req, res); if (!o) return; const which = ['original', 'enhanced', 'working', 'thumb'].includes(String(req.query.which)) ? String(req.query.which) as 'original' : 'enhanced'; const w = parseInt(String(req.query.w), 10) || 1400; priv(res).type('image/jpeg').send(await scan.image(o.c.u, o.s.id, String(req.params.pid), which, w)); } catch (e) { fail(res, e); } });
  r.post('/api/scan/:token/sessions/:sid/save', async (req, res) => { try { const o = await owned(req, res); if (!o) return; const b = z.object({ registrationNumber: z.string().trim().max(40).optional(), acknowledgeWarnings: z.boolean().optional(), acknowledgeIncomplete: z.boolean().optional() }).parse(req.body ?? {}); priv(res).status(201).json(await scan.save(o.c.u, o.s.id, b)); } catch (e) { fail(res, e); } });
  r.post('/api/scan/:token/sessions/:sid/cancel', async (req, res) => { try { const o = await owned(req, res); if (!o) return; priv(res).json(await scan.cancel(o.c.u, o.s.id)); } catch (e) { fail(res, e); } });
  return r;
}
