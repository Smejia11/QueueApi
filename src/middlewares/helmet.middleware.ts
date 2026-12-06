import { NextFunction, Request, Response } from 'express';
import { HelmetOptions } from 'helmet';

/** Disables browser features this API never needs. */
export const validatePermisionPolicy = (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), fullscreen=()');
  next();
};

export const helmetOptions: HelmetOptions = {
  xFrameOptions: { action: 'deny' },
  contentSecurityPolicy: { directives: { scriptSrc: ["'self'"] } },
};
