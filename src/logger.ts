import pino from 'pino';
import { traceFields } from './telemetry/log-correlation';

const env = process.env.NODE_ENV;

/**
 * JSON to stdout; pretty only in local development, silent under tests. Records written
 * inside a traced request or job carry trace_id, span_id and trace_flags.
 */
export default pino({
  level: process.env.LOG_LEVEL ?? (env === 'test' ? 'silent' : env === 'dev' ? 'debug' : 'info'),
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin: traceFields,
  ...(env === 'dev' ? { transport: { target: 'pino-pretty' } } : {}),
});
