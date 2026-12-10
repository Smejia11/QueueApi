import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { hostname } from 'os';
import request from 'supertest';
import { loadConfig } from '../src/config';
import { QueueManager } from '../src/queues/queue-manager';
import { createApp } from '../src/server';
import { eventually, testConfig, token } from './helpers';

const USER = 'ops';
const PASSWORD = 'a-long-dashboard-password';
const withDashboard = { DASHBOARD_USER: USER, DASHBOARD_PASSWORD: PASSWORD };
const processors = { emails: async () => ({ sent: true }), reports: async () => ({ rows: 1 }) };

describe('dashboard configuration', () => {
  const secrets = { JWT_SECRET: 'i'.repeat(32), JWT_SECRET_SERVICES: 'e'.repeat(32) };

  it('is disabled when no credentials are set', async () => {
    assert.equal(loadConfig(secrets).dashboard, null);
    const config = testConfig();
    const manager = new QueueManager(config, processors);
    try {
      await request(createApp(config, manager)).get('/admin/queues').expect(404);
      await request(createApp(config, manager)).get('/admin/workers').expect(404);
    } finally {
      await manager.close();
    }
  });

  it('refuses half or weak configurations', () => {
    assert.throws(() => loadConfig({ ...secrets, DASHBOARD_USER: 'ops' }), /DASHBOARD_PASSWORD/);
    assert.throws(
      () => loadConfig({ ...secrets, DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'short' }),
      /12 characters/,
    );
    assert.throws(
      () => loadConfig({ ...secrets, ...withDashboard, DASHBOARD_PATH: 'admin' }),
      /DASHBOARD_PATH/,
    );
  });

  it('is read-only unless DASHBOARD_READ_ONLY=false', () => {
    assert.equal(loadConfig({ ...secrets, ...withDashboard }).dashboard?.readOnly, true);
    assert.equal(
      loadConfig({ ...secrets, ...withDashboard, DASHBOARD_READ_ONLY: 'false' }).dashboard?.readOnly,
      false,
    );
  });
});

describe('dashboard', () => {
  const config = testConfig(withDashboard);
  const manager = new QueueManager(config, processors);
  const app = createApp(config, manager);

  before(async () => {
    manager.startWorkers();
    // Workers register their Redis connection name asynchronously.
    await eventually(
      () => manager.workersStatus(),
      (status) => status.status === 'ok',
    );
  });
  after(async () => {
    await manager.obliterateAll();
    await manager.close();
  });

  describe('authentication', () => {
    it('asks for credentials and rejects wrong ones', async () => {
      const res = await request(app).get('/admin/workers').expect(401);
      assert.match(res.headers['www-authenticate'], /^Basic realm=/);
      assert.equal(res.headers['cache-control'], 'no-store');
      await request(app).get('/admin/workers').auth(USER, 'wrong-password').expect(401);
      await request(app).get('/admin/workers').auth('other', PASSWORD).expect(401);
      await request(app).get('/admin/queues').expect(401);
    });

    it('does not accept an API token instead of the dashboard credentials', async () => {
      await request(app).get('/admin/workers').auth(token(), { type: 'bearer' }).expect(401);
    });
  });

  describe('GET /admin/workers', () => {
    it('lists the connected workers and job counts of every queue', async () => {
      const res = await request(app).get('/admin/workers').auth(USER, PASSWORD).expect(200);
      assert.equal(res.body.status, 'ok');
      assert.deepEqual(res.body.queues.map((q: { name: string }) => q.name).sort(), ['emails', 'reports']);
      for (const queue of res.body.queues) {
        assert.equal(queue.status, 'ok');
        assert.equal(queue.workers.length, 1);
        assert.equal(queue.workers[0].name, `${hostname()}-${process.pid}`);
        assert.equal(typeof queue.counts.waiting, 'number');
        assert.equal(typeof queue.counts.failed, 'number');
      }
      assert.deepEqual(
        res.body.local.map((w: { queue: string; running: boolean }) => [w.queue, w.running]).sort(),
        [
          ['emails', true],
          ['reports', true],
        ],
      );
    });

    it('answers 503 when a queue has no worker connected', async () => {
      const lonely = testConfig(withDashboard);
      const noWorkers = new QueueManager(lonely, processors);
      try {
        const res = await request(createApp(lonely, noWorkers))
          .get('/admin/workers')
          .auth(USER, PASSWORD)
          .expect(503);
        assert.equal(res.body.status, 'degraded');
        assert.deepEqual(
          res.body.queues.map((q: { status: string }) => q.status),
          ['no-workers', 'no-workers'],
        );
      } finally {
        await noWorkers.close();
      }
    });

    it('reports a paused queue', async () => {
      const [emails] = manager.queueList();
      await emails.pause();
      try {
        const res = await request(app).get('/admin/workers').auth(USER, PASSWORD).expect(503);
        assert.equal(res.body.queues.find((q: { name: string }) => q.name === emails.name).status, 'paused');
      } finally {
        await emails.resume();
      }
    });
  });

  describe('bull-board UI', () => {
    it('serves the UI and its API behind the same credentials', async () => {
      const page = await request(app).get('/admin/queues').auth(USER, PASSWORD).expect(200);
      assert.match(page.headers['content-type'], /html/);
      const api = await request(app).get('/admin/queues/api/queues').auth(USER, PASSWORD).expect(200);
      const names = api.body.queues.map((q: { name: string }) => q.name).sort();
      assert.deepEqual(names, ['emails', 'reports']);
      assert.ok(api.body.queues.every((q: { readOnlyMode: boolean }) => q.readOnlyMode));
      await request(app).get('/admin/queues/api/queues').expect(401);
    });

    it('rejects actions in read-only mode', async () => {
      const res = await request(app).put('/admin/queues/api/queues/emails/retry/failed').auth(USER, PASSWORD);
      assert.ok(res.status >= 400 && res.status < 500, `expected 4xx, got ${res.status}`);
    });
  });

  describe('brute force', () => {
    it('blocks an address after 10 failed attempts, without counting successful ones', async () => {
      const attacker = createApp(config, manager);
      for (let i = 0; i < 20; i += 1)
        await request(attacker).get('/admin/workers').auth(USER, PASSWORD).expect(200);
      for (let i = 0; i < 10; i += 1)
        await request(attacker).get('/admin/workers').auth(USER, `bad-${i}`).expect(401);
      await request(attacker).get('/admin/workers').auth(USER, PASSWORD).expect(429);
    });
  });
});
