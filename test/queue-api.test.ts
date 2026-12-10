import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Job } from 'bullmq';
import { strFromU8, unzipSync } from 'fflate';
import request from 'supertest';
import { QueueManager } from '../src/queues/queue-manager';
import { createApp } from '../src/server';
import { FAILED_MESSAGE } from '../src/queues/queue-manager';
import { eventually, SECRET_EXTERNAL, testConfig, token, tokenFor } from './helpers';

let flakyCalls = 0;
const processors = {
  reports: async (job: Job) => ({
    data: [
      ['name', 'total'],
      [job.data.name, 3],
    ],
  }),
  flaky: async () => {
    flakyCalls += 1;
    if (flakyCalls < 3) throw new Error(`temporary failure ${flakyCalls}`);
    return { ok: true };
  },
  broken: async () => {
    throw new Error('always fails');
  },
  idle: async () => ({ ok: true }),
};

describe('queue api', () => {
  const config = testConfig();
  const manager = new QueueManager(config, processors);
  const app = createApp(config, manager);
  const bearer = () => ({ Authorization: `Bearer ${token()}` });

  const enqueue = (body: object) => request(app).post('/api/v1/bgtask').set(bearer()).send(body);
  const status = (queue: string, id: string, taskName = 'task') =>
    request(app).get(`/api/v1/bgtask/${id}/${queue}/${taskName}`).set(bearer());

  before(() => manager.startWorkers());
  after(async () => {
    await manager.obliterateAll();
    await manager.close();
  });

  describe('public endpoints', () => {
    it('answers the welcome route and the health check', async () => {
      await request(app).get('/').expect(200, 'Server On');
      await request(app).get('/health').expect(200, { status: 'ok', redis: true });
    });

    it('answers 404 in JSON for unknown routes', async () => {
      const res = await request(app).get('/nope').expect(404);
      assert.equal(res.body.message, 'Route not found');
    });
  });

  describe('authentication', () => {
    it('rejects missing, foreign and wrong-algorithm tokens with JSON 401', async () => {
      const res = await request(app).post('/api/v1/bgtask').expect(401);
      assert.equal(res.body.typeError, 'Unauthorized');
      assert.equal(res.body.idRequest, res.headers['x-request-id']);
      await request(app).post('/api/v1/bgtask').auth(token('other'), { type: 'bearer' }).expect(401);
      await request(app)
        .post('/api/v1/bgtask')
        .auth(token(undefined, { algorithm: 'HS512' }), { type: 'bearer' })
        .expect(401);
    });

    it('echoes an allowed X-Request-Id and replaces any other with a UUID', async () => {
      const kept = await request(app).get('/').set('X-Request-Id', 'trace.v1:abc-123').expect(200);
      assert.equal(kept.headers['x-request-id'], 'trace.v1:abc-123');
      const replaced = await request(app).get('/').set('X-Request-Id', '<img src=x>').expect(200);
      assert.match(replaced.headers['x-request-id'], /^[0-9a-f-]{36}$/);
      const tooLong = await request(app).get('/').set('X-Request-Id', 'x'.repeat(129)).expect(200);
      assert.match(tooLong.headers['x-request-id'], /^[0-9a-f-]{36}$/);
    });

    it('accepts tokens issued to external services', async () => {
      await request(app)
        .post('/api/v1/bgtask')
        .auth(token(SECRET_EXTERNAL), { type: 'bearer' })
        .send({ queue: 'idle', taskName: 'ext', data: {} })
        .expect(200);
    });
  });

  describe('enqueue', () => {
    it('answers 400, not 500, when the body is missing or not JSON (Express 5: req.body is undefined)', async () => {
      const required = '"queue" is required. "taskName" is required. "data" is required';
      const noBody = await request(app).post('/api/v1/bgtask').set(bearer()).expect(400);
      assert.equal(noBody.body.message, required);
      const text = await request(app)
        .post('/api/v1/bgtask')
        .set(bearer())
        .set('Content-Type', 'text/plain')
        .send('queue=idle')
        .expect(400);
      assert.equal(text.body.message, required);
    });

    it('sends errors from async handlers to the error middleware (Express 5)', async () => {
      // An invalid route parameter makes validateAsync() reject inside the handler.
      const res = await request(app).get('/api/v1/bgtask/1/idle/bad%20name').set(bearer()).expect(400);
      assert.equal(res.body.typeError, 'Bad Request');
      assert.equal(res.body.idRequest, res.headers['x-request-id']);
    });

    it('creates a job and never echoes server metadata or the token', async () => {
      const data = { name: 'Tom & Jerry <ok>' };
      const res = await enqueue({ queue: 'idle', taskName: 'report', data }).expect(200);
      assert.ok(res.body.id);
      assert.equal(res.body.taskName, 'report');
      assert.deepEqual(res.body.payload, data, 'data is stored as sent, not HTML-escaped');

      const stored = await Job.fromId(manager['queues'].get('idle')!, res.body.id);
      assert.equal(stored!.data._requestedBy, 'user-1');
      assert.ok(stored!.data._ip);
      assert.ok(!JSON.stringify(stored!.data).includes('Bearer'), 'the token is not stored in Redis');
      assert.equal(stored!.opts.attempts, 3);
      assert.deepEqual(stored!.opts.backoff, { type: 'exponential', delay: 20 });
      assert.ok(stored!.opts.removeOnComplete, 'completed jobs expire');
    });

    it('answers 404 for a queue without worker', async () => {
      const res = await enqueue({ queue: 'ghost', taskName: 't', data: {} }).expect(404);
      assert.equal(res.body.message, 'Queue ghost has no worker');
      assert.ok(!res.body.message.includes('idle'), 'the other queues are not listed');
    });

    it('validates the body and lists every problem', async () => {
      const res = await enqueue({ queue: 'idle', taskName: '', data: [1] }).expect(400);
      assert.equal(res.body.typeError, 'Bad Request');
      assert.deepEqual(res.body.details.map((d: { path: string }) => d.path).sort(), ['data', 'taskName']);
      await enqueue({ queue: 'idle', taskName: 't', data: { _ip: 'spoofed' } }).expect(400);
      await enqueue({ queue: 'idle', taskName: 't', data: {}, options: { delay: -1 } }).expect(400);
    });

    it('rejects queue and task names outside the allowlist without echoing them', async () => {
      const evil = 'a b"<script>';
      const res = await enqueue({ queue: evil, taskName: evil, data: {} }).expect(400);
      assert.deepEqual(res.body.details.map((d: { path: string }) => d.path).sort(), ['queue', 'taskName']);
      assert.ok(!JSON.stringify(res.body).includes('<script>'), 'the response echoes the value');
    });

    it('rejects an oversized queue name with 400 instead of reflecting it in a 404', async () => {
      const long = 'q'.repeat(10_000);
      const res = await enqueue({ queue: long, taskName: 't', data: {} }).expect(400);
      assert.ok(!JSON.stringify(res.body).includes(long), 'the response echoes the value');
    });

    it('validates the route parameters with the same allowlist', async () => {
      await status('idle', '1', 'bad%20name').expect(400);
      await status('idle', 'x'.repeat(101)).expect(400);
      await status('bad%3Cqueue', '1').expect(400);
    });

    it('rejects malformed JSON with 400, not 500', async () => {
      await request(app)
        .post('/api/v1/bgtask')
        .set(bearer())
        .set('Content-Type', 'application/json')
        .send('{"queue":')
        .expect(400);
    });

    it('honours a delay', async () => {
      const res = await enqueue({
        queue: 'idle',
        taskName: 'later',
        data: {},
        options: { delay: 60_000 },
      }).expect(200);
      assert.equal(res.body.state, 'DELAYED');
    });
  });

  describe('processing', () => {
    it('reports COMPLETED with the worker result', async () => {
      const { body } = await enqueue({ queue: 'reports', taskName: 'sales', data: { name: 'Ana' } });
      const done = await eventually(
        async () => (await status('reports', body.id)).body,
        (task) => task.state === 'COMPLETED',
      );
      assert.deepEqual(done.data, {
        data: [
          ['name', 'total'],
          ['Ana', 3],
        ],
      });
      assert.equal(done.attemptsMade, 1);
    });

    it('retries a failing job with backoff until it succeeds', async () => {
      const { body } = await enqueue({ queue: 'flaky', taskName: 'sync', data: {} });
      const done = await eventually(
        async () => (await status('flaky', body.id)).body,
        (task) => task.state === 'COMPLETED',
      );
      assert.equal(done.attemptsMade, 3);
      assert.equal(flakyCalls, 3);
    });

    it('reports ERROR with the reason once attempts are exhausted', async () => {
      const { body } = await enqueue({ queue: 'broken', taskName: 'x', data: {} });
      const failed = await eventually(
        async () => (await status('broken', body.id)).body,
        (task) => task.state === 'ERROR',
      );
      // The real reason ('always fails') stays in the logs: it can contain internal details.
      assert.equal(failed.error, FAILED_MESSAGE);
      assert.ok(!JSON.stringify(failed).includes('always fails'));
      assert.equal(failed.attemptsMade, 3);
    });

    it('answers 404 for an unknown job id', async () => {
      await status('reports', '999999').expect(404);
    });
  });

  describe('job ownership', () => {
    const as = (bearerToken: string) => ({ Authorization: `Bearer ${bearerToken}` });

    it('rejects tokens without a subject', async () => {
      const res = await request(app)
        .post('/api/v1/bgtask')
        .set(as(tokenFor(undefined)))
        .send({ queue: 'idle', taskName: 't', data: {} })
        .expect(401);
      // Both strategies report: the internal one rejects the missing sub, the external one the signature.
      assert.match(res.body.message, /Token without subject/);
    });

    it("answers another client's job exactly like a missing one (404, same message)", async () => {
      const { body } = await enqueue({
        queue: 'reports',
        taskName: 'sales',
        data: { name: 'secret' },
      }).expect(200);
      await status('reports', body.id).expect(200);

      const other = await request(app)
        .get(`/api/v1/bgtask/${body.id}/reports/sales`)
        .set(as(tokenFor('user-2')))
        .expect(404);
      assert.equal(other.body.message, `Job ${body.id} not found in queue reports`);
      assert.ok(!JSON.stringify(other.body).includes('secret'));

      const missing = await request(app).get('/api/v1/bgtask/999999/reports/sales').set(bearer()).expect(404);
      assert.equal(missing.body.message, 'Job 999999 not found in queue reports');

      await request(app)
        .get(`/api/v1/bgtask/excel/${body.id}/reports/sales`)
        .set(as(tokenFor('user-2')))
        .expect(404);
    });

    it('treats the same sub in an external token as a different client', async () => {
      const { body } = await enqueue({ queue: 'idle', taskName: 't', data: {} }).expect(200);
      await request(app)
        .get(`/api/v1/bgtask/${body.id}/idle/t`)
        .set(as(tokenFor('user-1', SECRET_EXTERNAL)))
        .expect(404);
      const stored = await Job.fromId(manager['queues'].get('idle')!, body.id);
      assert.equal(stored!.data._owner, 'jwt:user-1');
    });
  });

  describe('excel export', () => {
    it('returns an .xlsx file once the job is completed', async () => {
      const { body } = await enqueue({ queue: 'reports', taskName: 'sales', data: { name: 'Ana' } });
      await eventually(
        async () => (await status('reports', body.id)).body,
        (task) => task.state === 'COMPLETED',
      );
      const res = await request(app)
        .get(`/api/v1/bgtask/excel/${body.id}/reports/sales`)
        .set(bearer())
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
      assert.match(res.headers['content-type'], /spreadsheetml/);
      const sheet = strFromU8(unzipSync(new Uint8Array(res.body as Buffer))['xl/worksheets/sheet1.xml']);
      assert.match(sheet, />Ana</, 'the worker result is in the sheet');
    });

    it('answers 422 when the result is not tabular', async () => {
      const { body } = await enqueue({ queue: 'idle', taskName: 'x', data: {} });
      await eventually(
        async () => (await status('idle', body.id)).body,
        (task) => task.state === 'COMPLETED',
      );
      await request(app).get(`/api/v1/bgtask/excel/${body.id}/idle/x`).set(bearer()).expect(422);
    });
  });

  describe('security', () => {
    it('sends security headers and enforces CORS', async () => {
      const res = await request(app).get('/health');
      assert.equal(res.headers['x-powered-by'], undefined);
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.match(res.headers['permissions-policy'], /camera=\(\)/);
      await request(app).get('/health').set('Origin', 'https://evil.example').expect(403);
    });
  });
});

describe('rate limit', () => {
  it('answers 429 after the configured requests', async () => {
    const config = testConfig({ RATE_LIMIT_MAX: '2' });
    const manager = new QueueManager(config, processors);
    const app = createApp(config, manager);
    try {
      for (let i = 0; i < 2; i += 1)
        await request(app).get('/api/v1/bgtask/1/idle/x').set('Authorization', `Bearer ${token()}`);
      await request(app).get('/api/v1/bgtask/1/idle/x').set('Authorization', `Bearer ${token()}`).expect(429);
    } finally {
      await manager.close();
    }
  });
});

describe('issuer and audience', () => {
  it('rejects tokens with another iss or aud when they are configured', async () => {
    const config = testConfig({ JWT_ISSUER: 'auth.internal', JWT_AUDIENCE: 'queue-api' });
    const manager = new QueueManager(config, processors);
    const app = createApp(config, manager);
    const get = (bearer: string) =>
      request(app).get('/api/v1/bgtask/1/idle/x').set('Authorization', `Bearer ${bearer}`);
    try {
      // Authenticated: the job does not exist.
      await get(token(undefined, { issuer: 'auth.internal', audience: 'queue-api' })).expect(404);
      await get(token(undefined, { issuer: 'other', audience: 'queue-api' })).expect(401);
      await get(token(undefined, { issuer: 'auth.internal', audience: 'other-api' })).expect(401);
      await get(token()).expect(401);
      // External tokens have no issuer or audience configured here, so they still pass.
      await get(token(SECRET_EXTERNAL)).expect(404);
    } finally {
      await manager.close();
    }
  });
});

describe('health without Redis', () => {
  // A real unreachable Redis is not used here: closing a BullMQ connection that never
  // connected leaves a late ECONNREFUSED rejection (BullMQ RedisConnection.close).
  it('answers 503 when the ping fails', async () => {
    const stub = { ping: async () => false } as unknown as QueueManager;
    await request(createApp(testConfig(), stub))
      .get('/health')
      .expect(503, { status: 'unavailable', redis: false });
  });

  it('ping gives up after its timeout instead of waiting for Redis forever', async () => {
    const manager = new QueueManager(testConfig(), { idle: processors.idle });
    const queues = manager['queues'];
    const real = queues.get('idle')!;
    queues.set('idle', { client: new Promise(() => {}) } as unknown as typeof real);
    try {
      const started = Date.now();
      assert.equal(await manager.ping(100), false);
      assert.ok(Date.now() - started < 1000);
    } finally {
      queues.set('idle', real);
      await manager.close();
    }
  });
});
