import boom, { Boom } from '@hapi/boom';
import { NextFunction, Request, Response } from 'express';
import { ValidationError } from 'joi';
import { AppConfig } from '../config';
import logger from '../logger';

export interface JsonError {
  message: string;
  typeError: string;
  statusCode: number;
  idRequest: string | null;
  timestamp: string;
  details?: { path: string; message: string }[];
  stack?: string;
}

function toBoom(err: unknown): Boom {
  if (boom.isBoom(err)) return err;
  if (err instanceof ValidationError) {
    return boom.badRequest(
      err.message,
      err.details.map(({ path, message }) => ({ path: path.join('.'), message })),
    );
  }
  // body-parser marks its own errors (bad JSON, body too large) with a 4xx status.
  const status = (err as { status?: number } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new Boom((err as Error).message, { statusCode: status });
  }
  return boom.boomify(err instanceof Error ? err : new Error(String(err)), {
    statusCode: 500,
    override: false,
  });
}

/**
 * Registered after the routes. One JSON shape for every error; 5xx messages and
 * stack traces are only shown in dev/uat.
 */
export function createErrorHandler({ env }: AppConfig) {
  const verbose = ['dev', 'uat'].includes(env);

  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const error = toBoom(err);
    const { statusCode, payload } = error.output;
    logger[statusCode >= 500 ? 'error' : 'warn']({ err: error, requestId: req.id }, 'request failed');
    if (res.headersSent) return void res.end();

    const body: JsonError = {
      message: statusCode >= 500 && !verbose ? 'Internal Server Error' : payload.message,
      typeError: payload.error,
      statusCode,
      idRequest: req.id ? String(req.id) : null,
      timestamp: new Date().toISOString(),
    };
    if (Array.isArray(error.data)) body.details = error.data;
    if (verbose) body.stack = error.stack;
    res.status(statusCode).json(body);
  };
}

export const notFoundHandler = (_req: Request, _res: Response, next: NextFunction) =>
  next(boom.notFound('Route not found'));
