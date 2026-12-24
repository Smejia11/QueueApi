import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { Job } from 'bullmq';
import { eventually, testConfig, token } from './helpers';
import { shutdownTelemetry, startTelemetry } from '../src/telemetry';

/*
 * The log records of a job's life: which ones are written, that they belong to the
 * trace of the request that enqueued it, and that they never carry the job's data.
 */

class RecordingExporter implements SpanExporter {
  spans: ReadableSpan[] = [];
  export(spans: ReadableSpan[], done: (result: { code: number }) => void) {
    this.spans.push(...spans);
    done({ code: 0 });
  }
  async shutdown() {}
  async forceFlush() {}
}

interface LogRecord {
  msg: string;
  fields: Record<string, unknown>;
  trace_id?: string;
}

const exporter = new RecordingExporter();
const records: LogRecord[] = [];
let flakyCalls = 0;
const processors = {
  reports: async (job: Job) => ({ secret: job.data.name }),
  flaky: async () => {
    flakyCalls += 1;
    if (flakyCalls < 2) throw new TypeError('temporary failure');
    return { ok: true };
  },
  broken: async () => {
    throw new TypeError('permanent failure');
  },
};

let request: typeof import('supertest');
let app: ReturnType<typeof import('../src/server').createApp>;
let manager: InstanceType<typeof import('../src/queues/queue-manager').QueueManager>;

async function enqueue(queue: string): Promise<string> {
  const res = await request(app)
    .post('/api/v1/bgtask')
    .set('Authorization', `Bearer ${token()}`)
    .send({ queue, taskName: 'monthly', data: { name: 'private-value' } })
    .expect(200);
  return res.body.id;
}

function jobRecords(queue: string, id: string) {
  return records.filter((r) => r.fields.queue === queue && r.fields.jobId === id);
}

async function waitFor(queue: string, id: string, done: (list: LogRecord[]) => boolean) {
  return eventually(async () => jobRecords(queue, id), done);
}

describe('job logs', () => {
  before(async () => {
    process.env.OTEL_METRICS_EXPORTER = 'none';
    process.env.OTEL_LOG_LEVEL = 'none';
    startTelemetry({ OTEL_ENABLED: 'true' }, { spanProcessors: [new SimpleSpanProcessor({ exporter })] });

    request = (await import('supertest')).default;
    const { traceFields } = await import('../src/telemetry/log-correlation');
    const logger = (await import('../src/logger')).default;
    // The logger is silent under tests; record each call with the trace its mixin would see.
    for (const level of ['info', 'warn'] as const) {
      mock.method(logger, level, (fields: unknown, msg?: string) => {
        if (msg && fields && typeof fields === 'object')
          records.push({ msg, fields: fields as Record<string, unknown>, trace_id: traceFields().trace_id });
      });
    }
    const { QueueManager } = await import('../src/queues/queue-manager');
    const { createApp } = await import('../src/server');
    const config = testConfig({ JOB_ATTEMPTS: '2' });
    manager = new QueueManager(config, processors);
    app = createApp(config, manager);
    manager.startWorkers();
  });

  after(async () => {
    await manager.obliterateAll();
    await manager.close();
    await shutdownTelemetry();
    mock.restoreAll();
  });

  it('logs enqueued, started and completed in the trace of the request', async () => {
    const id = await enqueue('reports');
    const list = await waitFor('reports', id, (all) => all.some((r) => r.msg === 'job completed'));
    // "started" and "enqueued" can race: the worker may pick the job up before add() returns.
    assert.deepEqual(list.map((r) => r.msg).sort(), ['job completed', 'job enqueued', 'job started']);

    const send = exporter.spans.find((s) => s.name === 'send reports');
    assert.ok(send);
    for (const record of list) assert.equal(record.trace_id, send.spanContext().traceId, record.msg);
    const completed = list.find((r) => r.msg === 'job completed');
    assert.equal(typeof completed?.fields.durationMs, 'number');
  });

  it('never logs the data or the result of the job', async () => {
    const id = await enqueue('reports');
    const list = await waitFor('reports', id, (all) => all.some((r) => r.msg === 'job completed'));
    assert.doesNotMatch(JSON.stringify(list), /private-value/);
  });

  it('logs a failed attempt that will be retried, in the same trace', async () => {
    const id = await enqueue('flaky');
    const list = await waitFor('flaky', id, (all) => all.some((r) => r.msg === 'job completed'));
    const failed = list.filter((r) => r.msg === 'job attempt failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].fields.finalFailure, false);
    assert.deepEqual(
      list.filter((r) => r.msg === 'job started').map((r) => r.fields.attempt),
      [1, 2],
    );
    assert.equal(new Set(list.map((r) => r.trace_id)).size, 1);
    assert.ok(failed[0].trace_id);
  });

  it('marks the failure that has no retry left', async () => {
    const id = await enqueue('broken');
    const list = await waitFor(
      'broken',
      id,
      (all) => all.filter((r) => r.msg === 'job attempt failed').length === 2,
    );
    const failures = list.filter((r) => r.msg === 'job attempt failed').map((r) => r.fields.finalFailure);
    assert.deepEqual(failures, [false, true]);
  });
});
