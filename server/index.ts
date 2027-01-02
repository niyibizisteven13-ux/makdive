/**
 * Makdive: marking, made visible. One small server: sign-in, examinations, notebooks, the connector for Claude and
 * ChatGPT, the public site and the web app. Nothing here belongs to any other product.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { prisma } from './db.js';
import logger from './utils/logger.js';
import { contentSecurityPolicy } from './utils/csp.js';
import { cookieParser } from './utils/cookies.js';
import { fileJobQueue } from './ai.js';
import { startRuntime, scanService, examStore, security, vault } from './runtime.js';
import { createScanRouter } from './routes/scanRoutes.js';
import { buildToolset, toolsetVersion } from './toolset.js';
import { shutdownOcr } from './services/documents/ocr.js';
import { generalLimiter } from '../production/rateLimiter.js';
import { createVaultRouter } from './routes/vaultRoutes.js';
import { createSecurityRouter } from './routes/securityRoutes.js';
import { createLiveRouter } from './routes/liveRoutes.js';
import { requireAuth } from '../production/auth.js';
import authRoutes from './routes/authRoutes.js';
import { examsRouter, createUploadLinkRouter } from './routes/examRoutes.js';
import { notebooksRouter } from './routes/notebookRoutes.js';
import { recordsRouter } from './routes/recordRoutes.js';
import { accountRouter, requireUnlock } from './routes/accountRoutes.js';
import { publicShareRouter, sharesRouter } from './routes/shareRoutes.js';
import { paperRouter } from './routes/paperRoutes.js';
import { CONNECTOR_INSTRUCTIONS, skillPrompts } from './services/mcp/skills.js';
import { paperViewerResource } from './services/mcp/paperViewer.js';
import { createMcpPublicRouter, createMcpAccountRouter, mcpConnectorEnabled } from './routes/mcpRoutes.js';
import { memoryStore } from './services/mcp/oauth.js';
import { prismaMcpStore } from './services/mcp/prismaStore.js';
import { examPrompts } from './services/mcp/examTools.js';
import { notebookPrompts } from './services/mcp/notebookTools.js';
import { signUploadLink } from './services/exams/uploadLink.js';
import { getFileUrlSecret } from './auth/secrets.js';
import { createMakdiveSiteRouter } from './routes/makdiveSite.js';
import { renderMakdiveShell } from './services/makdiveShell.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Production needs PostgreSQL. SQLite (file:) URLs and a missing URL are refused at start-up, never silently replaced by a local store.
if (process.env.NODE_ENV === 'production' && (!/^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL ?? '') || /^file:/i.test(process.env.DATABASE_URL ?? ''))) {
  throw new Error('DATABASE_URL must use PostgreSQL in production (file: SQLite URLs are refused).');
}
const PORT = Number(process.env.PORT) || 3000;
const prod = process.env.NODE_ENV === 'production';
const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) > 0 ? Number(process.env.TRUST_PROXY_HOPS) : 1);
app.disable('x-powered-by');

// Security headers: scripts only from this site, no framing, HTTPS only in production.
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  const csp = contentSecurityPolicy(req.path);
  if (csp) res.setHeader(csp.header, csp.value);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (prod) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});
app.use((req, res, next) => {
  const incoming = req.headers['x-request-id'];
  const requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  (req as any).requestId = requestId; res.setHeader('X-Request-Id', requestId); next();
});
app.use((req, _res, next) => { if (req.url.startsWith('/api/') && req.url.length > 5 && req.url.endsWith('/')) req.url = req.url.slice(0, -1); next(); });

// Cross-origin calls only from this product's own addresses.
const own = [process.env.APP_BASE_URL, process.env.MCP_PUBLIC_URL, 'http://localhost:3000', 'http://localhost:5173'].filter(Boolean).map((o) => String(o).replace(/\/+$/, ''));
const allowedOrigins = new Set(own.flatMap((o) => { try { const u = new URL(o); const alt = u.hostname.startsWith('www.') ? u.hostname.slice(4) : `www.${u.hostname}`; return u.protocol === 'https:' ? [u.origin, `${u.protocol}//${alt}`] : [u.origin]; } catch { return [o]; } }));
app.use((req, res, next) => {
  const origin = req.headers.origin as string | undefined; const ok = !prod || (origin && allowedOrigins.has(origin));
  if (ok) { if (origin) res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Access-Control-Allow-Credentials', 'true'); res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization'); }
  if (req.method === 'OPTIONS') { res.status(ok ? 204 : 403).end(); return; }
  next();
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 200 }));
// The sign-in code reads req.cookies (the refresh session and Google's state), so this runs before any route.
app.use(cookieParser);

app.post('/api/csp-report', express.json({ type: ['application/csp-report', 'application/json', 'application/reports+json'], limit: '16kb' }), (req, res) => {
  logger.warn('[csp] violation', { directive: String(req.body?.['csp-report']?.['violated-directive'] ?? '').slice(0, 80) }); res.status(204).end();
});
app.get('/api/health', async (_req, res) => {
  try { await prisma.$queryRaw`SELECT 1`; res.json({ status: 'ok', database: 'ok' }); } catch { res.status(503).json({ status: 'degraded', database: 'unavailable' }); }
});
app.use('/api', generalLimiter);

// Sign-in, examinations, notebooks.
app.use('/api/auth', authRoutes);
app.use(createUploadLinkRouter());
app.use(createScanRouter(scanService, async (u, e) => (await examStore.get(e, u))?.title ?? 'Examination'));
app.use(createMakdiveSiteRouter());
app.use('/api/events', requireAuth, createLiveRouter());
app.use('/api/vault', requireAuth, createVaultRouter(vault));
app.use('/api/security', requireAuth, createSecurityRouter(security, (u) => vault.isSetUp(u)));
app.use('/api/exams', requireAuth, examsRouter);
app.use('/api/notebooks', requireAuth, notebooksRouter);
app.use('/api/share', publicShareRouter);
app.use('/api/paper', paperRouter);
app.use('/api/shares', requireAuth, sharesRouter);
app.use('/s', (_req, res, next) => { res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, no-store' }); next(); });
app.use('/api/account', requireAuth, accountRouter);
app.use('/api/records', requireAuth, requireUnlock, recordsRouter);

// Connector for Claude and ChatGPT: off unless MCP_CONNECTOR_ENABLED=on. Its own public address (MCP_PUBLIC_URL) defaults to the app address.
if (mcpConnectorEnabled()) {
  const store = process.env.DATABASE_URL ? prismaMcpStore : memoryStore();
  const issuer = (process.env.MCP_PUBLIC_URL || process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
  const extra = (process.env.MCP_OAUTH_EXTRA_REDIRECTS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const toolset = buildToolset(issuer);
  // Lets anyone check which tool list this server is serving (a count and a fingerprint, nothing else) without going through an AI app's cached copy.
  app.get('/api/mcp-version', (_req, res) => { res.set('Cache-Control', 'no-store').json({ toolsetVersion: toolsetVersion(toolset), tools: toolset.length }); });
  app.use(createMcpPublicRouter({ store, tools: toolset, toolsetVersion: toolsetVersion(toolset), prompts: [...examPrompts, ...skillPrompts, ...notebookPrompts], instructions: CONNECTOR_INSTRUCTIONS, resources: [paperViewerResource(() => (process.env.APP_BASE_URL || issuer).replace(/\/$/, ''))], issuer, appUrl: issuer, extraRedirects: extra }));
  app.use('/api/mcp-oauth', requireAuth, createMcpAccountRouter({ store, issuer, extraRedirects: extra }));
}

app.use('/api', (req, res) => { res.status(404).json({ error: `No such endpoint: ${req.method} ${req.originalUrl}` }); });

// The web app (built by Vite into dist/web). Makdive's own name, icon and manifest go in the head.
const web = path.join(__dirname, 'web');
app.use(express.static(web, { index: false, setHeaders(res, file) { if (path.basename(file) === 'sw.js') res.setHeader('Cache-Control', 'no-cache'); if (path.dirname(file) === path.join(web, 'assets')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); } }));
app.get('*', async (req, res, next) => {
  try {
    const html = await fs.readFile(path.join(web, 'index.html'), 'utf8');
    const origin = prod ? `https://${req.hostname.toLowerCase()}` : (process.env.APP_BASE_URL || `http://localhost:${PORT}`);
    res.type('html').setHeader('Cache-Control', 'no-cache'); res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.send(renderMakdiveShell(html, origin));
  } catch (error) { next(error); }
});

app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  logger.error('Request failed', { message: err?.message, stack: err?.stack });
  res.status(err?.status || 500).json({ error: prod ? 'Internal server error' : (err?.message || 'Internal server error') });
});

const server = createServer(app);
async function start() {
  await prisma.$connect().catch((e) => logger.warn('Database not reachable yet', { message: e?.message }));
  await startRuntime();
  server.listen(PORT, process.env.HOST || '0.0.0.0', () => logger.info(`Makdive running on http://0.0.0.0:${PORT}`));
}
const shutdown = (signal: string) => {
  logger.info(`${signal} received, shutting down...`);
  server.close(async () => { try { await fileJobQueue.stop(); await shutdownOcr(); await prisma.$disconnect(); } finally { process.exit(0); } });
  setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_GRACE_MS) || 30_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error('Unhandled promise rejection', { message: reason instanceof Error ? reason.message.slice(0, 200) : String(reason).slice(0, 200) }));
void start();
