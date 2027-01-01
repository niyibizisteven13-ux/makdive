import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { records } from '../runtime.js';
import { RecordsError } from '../services/records/service.js';
import logger from '../utils/logger.js';

/** Student records (mounted behind requireAuth). Every lookup is owner-scoped. */
const userIdOf = (req: Request): string => (req as any).user?.userId;
const run = (f: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  f(req, res).catch((err) => {
    if (err instanceof RecordsError) return res.status(err.status).json({ code: err.code, error: err.message });
    if (err instanceof z.ZodError) return res.status(400).json({ code: 'INVALID_REQUEST', error: err.issues.map((i) => i.message).join('; ') });
    logger.error('[records] request failed', { path: req.path, errorType: (err as Error)?.name });
    next(err);
  });
};
const reg = (req: Request) => z.string().trim().min(1).max(60).parse(req.params.reg);

export const recordsRouter = Router();

recordsRouter.get('/students', run(async (req, res) => { res.json({ students: await records.search(userIdOf(req), String(req.query.q ?? '').slice(0, 80)) }); }));
recordsRouter.get('/students/:reg', run(async (req, res) => { res.json(await records.student(userIdOf(req), reg(req))); }));
recordsRouter.patch('/students/:reg', run(async (req, res) => {
  const body = z.object({ name: z.string().max(120).nullable() }).strict().parse(req.body ?? {});
  res.json(await records.setName(userIdOf(req), reg(req), body.name));
}));
recordsRouter.delete('/students/:reg', run(async (req, res) => { const ok = await records.deleteStudent(userIdOf(req), reg(req)); res.status(ok ? 204 : 404).end(); }));
recordsRouter.delete('/students/:reg/entries/:entryId', run(async (req, res) => { const ok = await records.deleteEntry(userIdOf(req), reg(req), String(req.params.entryId).slice(0, 120)); res.status(ok ? 204 : 404).end(); }));

const send = (res: Response, f: { data: Buffer; mime: string; filename: string }, download: boolean) => {
  // Only the file types we store are ever sent, and never as something a browser would run.
  const mime = /^(application\/pdf|image\/(png|jpeg|webp|heic))$/.test(f.mime) ? f.mime : 'application/octet-stream';
  res.set({ 'Content-Type': mime, 'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${f.filename.replace(/"/g, '')}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(f.data.length) }).send(f.data);
};
recordsRouter.get('/students/:reg/entries/:entryId/:which(original|marked|report)', run(async (req, res) => {
  send(res, await records.paper(userIdOf(req), reg(req), String(req.params.entryId).slice(0, 120), req.params.which as 'original' | 'marked' | 'report'), req.query.download === '1');
}));
recordsRouter.get('/students/:reg/entries/:entryId/:which(original|marked)/pages', run(async (req, res) => {
  res.set('Cache-Control', 'private, no-store'); res.json({ pages: await records.pageCountOf(userIdOf(req), reg(req), String(req.params.entryId).slice(0, 120), req.params.which as 'original' | 'marked') });
}));
recordsRouter.get('/students/:reg/entries/:entryId/:which(original|marked)/pages/:n', run(async (req, res) => {
  const n = Math.max(1, Math.min(200, parseInt(String(req.params.n), 10) || 1));
  const img = await records.pageImage(userIdOf(req), reg(req), String(req.params.entryId).slice(0, 120), req.params.which as 'original' | 'marked', n);
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' }); res.send(img.data);
}));
recordsRouter.get('/students/:reg/results.pdf', run(async (req, res) => { send(res, { data: await records.studentPdf(userIdOf(req), reg(req)), mime: 'application/pdf', filename: `${reg(req)}-results.pdf` }, req.query.download === '1'); }));

recordsRouter.get('/recent', run(async (req, res) => { res.set('Cache-Control', 'private, no-store'); res.json({ papers: await records.recent(userIdOf(req), parseInt(String(req.query.limit ?? '8'), 10) || 8) }); }));
recordsRouter.get('/exams/:examId/marks.:ext(xlsx|csv)', run(async (req, res) => {
  const f = await records.marksSheet(userIdOf(req), String(req.params.examId).slice(0, 80), req.params.ext as 'xlsx' | 'csv', String(req.query.names ?? '1') !== '0');
  send(res, { data: f.data, mime: f.mime, filename: f.filename }, true);
}));
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
/** "Fill my class list": the lecturer's own list comes back with the marks filled in. */
recordsRouter.post('/exams/:examId/fill', sheetUpload.single('sheet'), run(async (req, res) => {
  if (!req.file) throw new RecordsError('NO_FILE', 'Attach your class list (Excel or CSV).', 400);
  const out = await records.fillSheet(userIdOf(req), String(req.params.examId).slice(0, 80), req.file.buffer, req.file.originalname, typeof req.body?.marksHeader === 'string' ? req.body.marksHeader.slice(0, 60) : undefined);
  res.set({ 'Content-Type': out.mime, 'Content-Disposition': `attachment; filename="${out.filename.replace(/"/g, '')}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Filled': String(out.filled), 'X-Matched-By': out.matchedBy, 'X-Marks-Column': encodeURIComponent(out.marksColumn), 'X-Not-In-Makdive': encodeURIComponent(out.notInMakdive.slice(0, 40).join(',')), 'X-Not-In-Your-List': encodeURIComponent(out.notInYourList.slice(0, 40).join(',')),
    'Access-Control-Expose-Headers': 'X-Filled, X-Matched-By, X-Marks-Column, X-Not-In-Makdive, X-Not-In-Your-List, Content-Disposition' });
  res.send(out.file);
}));
recordsRouter.get('/exams', run(async (req, res) => { res.json({ exams: await records.examsWithRecords(userIdOf(req)) }); }));
recordsRouter.get('/exams/:examId/class.pdf', run(async (req, res) => { send(res, { data: await records.classPdf(userIdOf(req), String(req.params.examId).slice(0, 80)), mime: 'application/pdf', filename: `class-${String(req.params.examId).slice(0, 8)}.pdf` }, req.query.download === '1'); }));
/** Saves records for an exam whose marks were already released (before records existed, or to add the marked papers once they are ready). */
recordsRouter.post('/sync/:examId', run(async (req, res) => { res.json(await records.syncExam(userIdOf(req), String(req.params.examId).slice(0, 80))); }));
