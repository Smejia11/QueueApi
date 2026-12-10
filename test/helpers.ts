import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { AppConfig, loadConfig } from '../src/config';

// At least 32 bytes: loadConfig refuses shorter HS256 secrets.
export const SECRET = 'internal-secret-for-tests-0123456789';
export const SECRET_EXTERNAL = 'external-secret-for-tests-0123456789';

/** Real Redis (local or the CI service); a unique prefix isolates every run. */
export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'prod',
    JWT_SECRET: SECRET,
    JWT_SECRET_SERVICES: SECRET_EXTERNAL,
    REDIS_HOST: process.env.REDIS_HOST ?? '127.0.0.1',
    REDIS_PORT: process.env.REDIS_PORT ?? '6379',
    QUEUE_PREFIX: `test-${randomUUID()}`,
    JOB_BACKOFF_MS: '20',
    CORS_ORIGINS: 'https://allowed.example',
    ...overrides,
  });
}

export function token(secret = SECRET, options: jwt.SignOptions = {}) {
  return tokenFor('user-1', secret, options);
}

/** A token for another client (`sub`), or without `sub` when it is undefined. */
export function tokenFor(sub: string | undefined, secret = SECRET, options: jwt.SignOptions = {}) {
  return jwt.sign(sub === undefined ? { role: 'svc' } : { sub }, secret, { expiresIn: '5m', ...options });
}

export async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`condition not met in ${timeoutMs} ms: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
