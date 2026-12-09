import { CustomHelpers } from 'joi';
import { codes, regexTimeout } from 'express-validator-regex-timeout-sm';
import logger from '../logger';

/**
 * A Joi rule that checks a string against an allowlist pattern with
 * express-validator-regex-timeout-sm: the pattern is compiled once, anchored
 * (the whole value must match), the length is checked before the regex runs
 * and the evaluation has a time limit. A timeout rejects the value (fail
 * closed). The error message never contains the value.
 */
export function safePattern(source: string, description: string, maxLength: number) {
  const validate = regexTimeout(source, {
    maxLength,
    timeoutMs: 50,
    // The hook receives the input length, never the input, so it is safe to log.
    onTimeout: (info) => logger.warn({ validation: info }, 'pattern validation timed out'),
  });

  return (value: string, helpers: CustomHelpers) => {
    try {
      validate(value, { location: 'request', path: helpers.state.path?.join('.') });
      return value;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === codes.VALUE_TIMEOUT)
        return helpers.message({ custom: '{{#label}} could not be validated' });
      if (code === codes.VALUE_TOO_LONG)
        return helpers.message({ custom: `{{#label}} must be at most ${maxLength} characters` });
      return helpers.message({ custom: `{{#label}} ${description}` });
    }
  };
}

/** Queue names are the keys of `processors` (for example `testQueue`). */
export const queueName = safePattern(
  '[A-Za-z][A-Za-z0-9_-]*',
  'must start with a letter and contain only letters, digits, "_" and "-"',
  64,
);

/** Task names identify the kind of job (for example `sendWelcomeEmail`). */
export const taskName = safePattern(
  '[A-Za-z0-9][A-Za-z0-9_.:-]*',
  'must start with a letter or digit and contain only letters, digits, "_", ".", ":" and "-"',
  100,
);

/** Job ids: BullMQ's numeric ids, or custom ids with the same safe characters. */
export const jobId = safePattern(
  '[A-Za-z0-9_.:-]+',
  'must contain only letters, digits, "_", ".", ":" and "-"',
  100,
);
