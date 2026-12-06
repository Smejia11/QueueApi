import { randomUUID } from 'crypto';
import pino from 'pino';
import PinoHttp from 'pino-http';
import logger from '../logger';

/** Accepts a caller's X-Request-Id or generates one, and always returns it. */
export const loggerMiddleware = () =>
  PinoHttp({
    logger,
    genReqId(req, res) {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && incoming.length <= 128 ? incoming : randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    serializers: {
      err: pino.stdSerializers.err,
      req: pino.stdSerializers.req,
      res: pino.stdSerializers.res,
    },
    // Tokens must never reach the logs. Bodies are not logged: they carry user data.
    redact: ['request.headers.authorization', 'request.headers.cookie'],
    customAttributeKeys: { req: 'request', res: 'response', err: 'error', responseTime: 'timeTaken' },
    customLogLevel(_req, res, err) {
      if (res.statusCode >= 500 || err) return 'error';
      if (res.statusCode >= 400) return 'warn';
      if (res.statusCode >= 300) return 'silent';
      return 'info';
    },
    customSuccessMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode}`,
    customErrorMessage: (req, res, err) =>
      `${req.method} ${req.url} failed with ${res.statusCode}: ${err.message}`,
  });
