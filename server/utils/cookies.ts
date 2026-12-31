import type { NextFunction, Request, Response } from 'express';

/** Reads the Cookie header into req.cookies. The sign-in code (refresh session, Google state) needs it before it runs. */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0) continue;
    const name = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (!name) continue;
    try { cookies[name] = decodeURIComponent(value); } catch { cookies[name] = value; }
  }
  return cookies;
}

export function cookieParser(req: Request, _res: Response, next: NextFunction) {
  (req as Request & { cookies: Record<string, string> }).cookies = parseCookieHeader(req.headers.cookie);
  next();
}
