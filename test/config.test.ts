import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config';
import { clientKey } from '../src/middlewares/rate.limit.middleware';

describe('loadConfig', () => {
  const secrets = { JWT_SECRET: 'a', JWT_SECRET_SERVICES: 'b' };

  it('fails fast when a secret is missing', () => {
    assert.throws(() => loadConfig({ JWT_SECRET: 'a' }), /JWT_SECRET_SERVICES/);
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
