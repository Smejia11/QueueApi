import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config';
import { clientKey } from '../src/middlewares/rate.limit.middleware';

describe('loadConfig', () => {
  const internal = 'i'.repeat(32);
  const external = 'e'.repeat(32);
  const secrets = { JWT_SECRET: internal, JWT_SECRET_SERVICES: external };

  it('fails fast when a secret is missing', () => {
    assert.throws(() => loadConfig({ JWT_SECRET: internal }), /JWT_SECRET_SERVICES/);
  });

  it('accepts only HMAC algorithms for the JWT secrets', () => {
    for (const algorithm of ['none', 'RS256', 'ES256', 'hs256', 'HS256 ']) {
      assert.throws(
        () => loadConfig({ ...secrets, JWT_ALGORITHM: algorithm }),
        /JWT_ALGORITHM must be one of HS256, HS384, HS512/,
      );
      assert.throws(
        () => loadConfig({ ...secrets, JWT_ALGORITHM_SERVICES: algorithm }),
        /JWT_ALGORITHM_SERVICES must be one of/,
      );
    }
    assert.equal(loadConfig(secrets).tokens.jwt.algorithm, 'HS256');
  });

  it('requires a secret at least as long as the hash output (RFC 7518)', () => {
    assert.throws(
      () => loadConfig({ ...secrets, JWT_SECRET: 'i'.repeat(31) }),
      /JWT_SECRET must have at least 32 bytes for HS256/,
    );
    assert.throws(
      () => loadConfig({ ...secrets, JWT_ALGORITHM_SERVICES: 'HS512' }),
      /JWT_SECRET_SERVICES must have at least 64 bytes for HS512/,
    );
    const strong = loadConfig({ ...secrets, JWT_ALGORITHM: 'HS384', JWT_SECRET: 'i'.repeat(48) });
    assert.equal(strong.tokens.jwt.algorithm, 'HS384');
    // Bytes, not characters: 16 two-byte characters are 32 bytes.
    assert.doesNotThrow(() => loadConfig({ ...secrets, JWT_SECRET: 'ñ'.repeat(16) }));
  });

  it('refuses the same secret for internal and external tokens', () => {
    assert.throws(
      () => loadConfig({ JWT_SECRET: internal, JWT_SECRET_SERVICES: internal }),
      /JWT_SECRET and JWT_SECRET_SERVICES must be different/,
    );
  });

  it('reads the optional issuer and audience per token type', () => {
    const config = loadConfig({
      ...secrets,
      JWT_ISSUER: 'auth.internal',
      JWT_AUDIENCE: 'queue-api',
      JWT_AUDIENCE_SERVICES: 'queue-api-services',
    });
    assert.deepEqual(config.tokens.jwt, {
      secret: internal,
      algorithm: 'HS256',
      issuer: 'auth.internal',
      audience: 'queue-api',
    });
    assert.deepEqual(config.tokens.jwtExternal, {
      secret: external,
      algorithm: 'HS256',
      audience: 'queue-api-services',
    });
  });

  it('applies defaults for everything else', () => {
    const config = loadConfig(secrets);
    assert.equal(config.env, 'prod');
    assert.equal(config.port, 9091);
    assert.deepEqual(config.redis, { host: '127.0.0.1', port: 6379, db: 0, password: undefined });
    assert.equal(config.jobs.attempts, 3);
  });

  it('rejects invalid numbers', () => {
    assert.throws(() => loadConfig({ ...secrets, JOB_ATTEMPTS: '0' }), /JOB_ATTEMPTS/);
    assert.throws(() => loadConfig({ ...secrets, REDIS_PORT: 'x' }), /REDIS_PORT/);
  });
});

describe('clientKey', () => {
  it('removes the port from IPv4 addresses only', () => {
    assert.equal(clientKey('10.0.0.1:5000'), '10.0.0.1');
    assert.equal(clientKey('2001:db8::1'), '2001:db8::1');
  });
});
