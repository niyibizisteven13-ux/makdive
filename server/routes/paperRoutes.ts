import { Router } from 'express';
import { paperView } from '../runtime.js';
import { PAGE_WIDTHS } from '../services/records/service.js';
import logger from '../utils/logger.js';

/**
 * Page pictures for the marked-paper viewer in the AI chat. No sign-in: the long signed address is the pass, it names one paper and lapses after two hours.
 * Sizes are limited to a fixed list, so nobody can ask for a huge render.
 */
export const paperRouter = Router();
paperRouter.get('/:token/:which(marked|original)/:n', async (req, res) => {
  try {
    const w = parseInt(String(req.query.w), 10); const n = Math.max(1, Math.min(2000, parseInt(String(req.params.n), 10) || 1));
    const out = await paperView.picture(String(req.params.token).slice(0, 2000), req.params.which as 'marked' | 'original', n, { width: PAGE_WIDTHS.includes(w) ? w : 1100, enhance: req.query.e === '1' });
    if (!out) return res.status(403).json({ error: 'This address has expired. Ask for the paper again.' });
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=600', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(out.data);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status && status < 500) return res.status(status).json({ error: (err as Error).message });
    logger.warn('[paper] picture failed', { errorType: (err as Error)?.name }); res.status(500).json({ error: 'The page could not be drawn.' });
  }
});
