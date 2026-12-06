import boom from '@hapi/boom';
import { NextFunction, Request, Response } from 'express';
import type { PassportInstance } from '../auth';

type AuthInfo = { message?: string } | string | null | undefined;

function describe(info: AuthInfo | AuthInfo[]): string | undefined {
  if (!info) return undefined;
  if (Array.isArray(info)) {
    const messages = [...new Set(info.map(describe).filter(Boolean))];
    return messages.length ? messages.join('; ') : undefined;
  }
  return typeof info === 'string' ? info : info.message;
}

/** Tries the strategies in order; answers 401 in the API's JSON error format. */
export function authenticate(passport: PassportInstance, strategies: string[]) {
  return (req: Request, res: Response, next: NextFunction) =>
    passport.authenticate(
      strategies,
      { session: false },
      (error: Error | null, user: Express.User | false | undefined, info: AuthInfo | AuthInfo[]) => {
        if (error) return next(boom.unauthorized(error.message));
        if (!user) return next(boom.unauthorized(describe(info) ?? 'Invalid token'));
        req.user = user;
        next();
      },
    )(req, res, next);
}

/** Use after authenticate: the role comes from the verified token, never from a header. */
export function checkRoles(roles: string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = (req.user as { role?: unknown } | undefined)?.role;
    if (typeof role === 'string' && roles.includes(role)) next();
    else next(boom.forbidden('Insufficient role'));
  };
}

export const checkAdminRole = checkRoles(['admin']);
