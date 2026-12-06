import pino from 'pino';

const env = process.env.NODE_ENV;

/** JSON to stdout; pretty only in local development, silent under tests. */
export default pino({
  level: process.env.LOG_LEVEL ?? (env === 'test' ? 'silent' : env === 'dev' ? 'debug' : 'info'),
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(env === 'dev' ? { transport: { target: 'pino-pretty' } } : {}),
});
