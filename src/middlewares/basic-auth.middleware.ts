import { createHash, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { clientKey } from './rate.limit.middleware';

/** Compares digests, so neither content nor length leaks through timing. */
function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function parseBasicAuth(header: string | undefined): { user: string; password: string } | null {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? '');
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
}

/**
 * HTTP Basic auth for the operators' dashboard. Only failed attempts count
 * toward the limit, so the UI's polling never locks out a valid session.
 */
export function basicAuth(user: string, password: string, realm = 'Queue dashboard') {
  const failedAttempts = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => clientKey(req.ip),
  });

  const check = (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    const credentials = parseBasicAuth(req.headers.authorization);
    // Both comparisons always run: the response time does not tell which one failed.
    const userOk = safeEqual(credentials?.user ?? '', user);
    const passwordOk = safeEqual(credentials?.password ?? '', password);
    if (credentials && userOk && passwordOk) return next();
    res.setHeader('WWW-Authenticate', `Basic realm="${realm}", charset="UTF-8"`);
    res.status(401).json({ message: 'Authentication required', statusCode: 401, typeError: 'Unauthorized' });
  };

  return [failedAttempts, check];
}
