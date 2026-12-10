import { randomUUID } from 'crypto';
import { regexTimeout } from 'express-validator-regex-timeout-sm';
import logger from '../logger';

/**
 * Request ids a caller may send: letters, digits and `.` `_` `:` `-`, 1 to 128
 * characters. That covers UUIDs and common trace ids. The value is echoed in the
 * response and written to the logs, so anything else (spaces, quotes, markup,
 * control or non-ASCII characters) is replaced by a new id. Same rule as ApiGateway.
 */
export const REQUEST_ID_PATTERN = '[A-Za-z0-9._:-]+';
export const MAX_REQUEST_ID_LENGTH = 128;

// Compiled once. The pattern is anchored (fullMatch), the length is checked before
// the regex runs, and the evaluation has a time limit: a non-string value, a value
// that is too long or a timeout are all rejected (fail closed).
const isValidRequestId = regexTimeout(REQUEST_ID_PATTERN, {
  maxLength: MAX_REQUEST_ID_LENGTH,
  timeoutMs: 50,
  // The hook gets the input length, never the input, so it is safe to log.
  onTimeout: (info) => logger.warn({ validation: info }, 'X-Request-Id validation timed out'),
});

/** Returns the caller's id when it is acceptable, otherwise undefined. */
export function acceptRequestId(incoming: unknown): string | undefined {
  try {
    isValidRequestId(incoming, { location: 'headers', path: 'x-request-id' });
    return incoming as string;
  } catch {
    return undefined;
  }
}

/** The caller's id when acceptable, otherwise a new UUID. */
export function requestIdFor(incoming: unknown): string {
  return acceptRequestId(incoming) ?? randomUUID();
}
