/**
 * Content-Security-Policy for the web app. Scripts may come only from this site (no inline or injected
 * scripts), so an XSS bug cannot run attacker code. AI-generated HTML runs in /sandbox.html instead, which has
 * its own policy: inline scripts allowed, but sandboxed, without the app's cookies and without network access.
 *
 * CSP_MODE: "enforce" (default in production), "report" (violations are only reported) or "off".
 * Development is left without a policy because the Vite dev server injects inline scripts.
 */

const APP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob: https://accounts.google.com/gsi/client",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  // blob: lets the PDF viewer read a file the page itself just downloaded (a submitted paper is fetched with the
  // sign-in, turned into a blob: address and opened). Only this page's own script can make a blob: address, so it opens
  // nothing to the outside. Without it, every PDF preview fails in production while working in development.
  "connect-src 'self' blob: https: wss:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: data: https://www.youtube-nocookie.com https://accounts.google.com/gsi/",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https:",
  "frame-ancestors 'self'",
  'report-uri /api/csp-report',
].join('; ');

const SANDBOX = [
  'sandbox allow-scripts allow-downloads allow-popups',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src data: https://fonts.gstatic.com",
  "img-src data: blob: https:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-ancestors 'self'",
].join('; ');

/** Pages that keep their own rules: the Telegram scanner (framed by Telegram) and the old scanner redirect. */
const EXEMPT = new Set(['/scanner.html', '/scan.html']);
/** Pages opened from a signed link (upload, live marking, notebook sources). They are plain pages with one small inline script and nothing the user can inject into them. */
const TOKEN_PAGES = ['/u/', '/live/', '/n/'];

export function contentSecurityPolicy(path: string, env: NodeJS.ProcessEnv = process.env): { header: string; value: string } | null {
  const mode = env.CSP_MODE ?? (env.NODE_ENV === 'production' ? 'enforce' : 'off');
  if (path === '/builder-preview.html') return {
    header: 'Content-Security-Policy',
    value: "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
  };
  if (mode === 'off' || EXEMPT.has(path) || path.startsWith('/api/') || TOKEN_PAGES.some((p) => path.startsWith(p))) return null;
  if (path === '/sandbox.html') return { header: 'Content-Security-Policy', value: SANDBOX };
  return { header: mode === 'report' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy', value: APP };
}
