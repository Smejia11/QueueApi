import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { MetricReader, type ResourceMetrics } from '@opentelemetry/sdk-metrics';
import { SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { Job } from 'bullmq';
import { eventually, testConfig, token } from './helpers';
import { shutdownTelemetry, startTelemetry, telemetryStarted } from '../src/telemetry';

/*
 * Starts the SDK with in-memory exporters (no collector), then loads the app, as
 * src/instrumentation.ts does in production. Modules that the instrumentations
 * patch (http, express, ioredis, pino, supertest) are imported only after that.
 */

/** Keeps every exported span; unlike InMemorySpanExporter, shutdown does not clear them. */
class RecordingExporter implements SpanExporter {
  spans: ReadableSpan[] = [];
  export(spans: ReadableSpan[], done: (result: { code: number }) => void) {
    this.spans.push(...spans);
    done({ code: 0 });
  }
  async shutdown() {}
  async forceFlush() {}
}

class TestMetricReader extends MetricReader {
  protected async onForceFlush() {}
  protected async onShutdown() {}
}

const exporter = new RecordingExporter();
const reader = new TestMetricReader();

let flakyCalls = 0;
const processors = {
  reports: async (job: Job) => ({ name: job.data.name }),
  flaky: async () => {
    flakyCalls += 1;
    if (flakyCalls < 2) throw new TypeError('temporary failure');
    return { ok: true };
  },
};

type Modules = {
  request: typeof import('supertest');
  QueueManager: typeof import('../src/queues/queue-manager').QueueManager;
  createApp: typeof import('../src/server').createApp;
  traceFields: typeof import('../src/telemetry/log-correlation').traceFields;
  pino: typeof import('pino');
};
let m: Modules;
let manager: InstanceType<Modules['QueueManager']>;
let app: ReturnType<Modules['createApp']>;

const spansNamed = (name: string) => exporter.spans.filter((span) => span.name === name);
const parentId = (span: ReadableSpan) => span.parentSpanContext?.spanId;

async function metricsByName() {
  const { resourceMetrics } = (await reader.collect()) as { resourceMetrics: ResourceMetrics };
  const all = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
  return new Map(all.map((metric) => [metric.descriptor.name, metric]));
}

describe('telemetry enabled', () => {
  before(async () => {
    process.env.OTEL_METRICS_EXPORTER = 'none';
    process.env.OTEL_TRACES_EXPORTER = 'none';
    process.env.OTEL_LOG_LEVEL = 'none';
    const started = startTelemetry(
      { OTEL_ENABLED: 'true' },
      { spanProcessors: [new SimpleSpanProcessor({ exporter })], metricReaders: [reader] },
    );
    assert.equal(started, true);
    // A second start is ignored: there is only ever one SDK.
    assert.equal(startTelemetry({ OTEL_ENABLED: 'true' }), true);

    m = {
      request: (await import('supertest')).default,
      QueueManager: (await import('../src/queues/queue-manager')).QueueManager,
      createApp: (await import('../src/server')).createApp,
      traceFields: (await import('../src/telemetry/log-correlation')).traceFields,
      pino: (await import('pino')).default,
    };
    const config = testConfig({ JOB_ATTEMPTS: '3' });
    manager = new m.QueueManager(config, processors);
    app = m.createApp(config, manager);
    manager.startWorkers();
  });

  after(async () => {
    await manager.obliterateAll();
    await manager.close();
    await shutdownTelemetry();
  });

  it('starts once and names the service', () => {
    assert.equal(telemetryStarted(), true);
    const span = trace.getTracer('test').startSpan('resource') as unknown as ReadableSpan;
    assert.equal(span.resource.attributes['service.name'], 'queue-api');
    (span as unknown as { end(): void }).end();
  });

  it('traces HTTP requests with the route template, method and status, and no credentials', async () => {
    const res = await m
      .request(app)
      .get('/api/v1/bgtask/123/reports/report')
      .set('Authorization', `Bearer ${token()}`)
      .set('Cookie', 'session=secret')
      .expect(404);
    assert.ok(res.headers['x-request-id']);

    const server = await eventually(
      async () => exporter.spans.find((s) => s.kind === SpanKind.SERVER && s.attributes['http.route']),
      Boolean,
    );
    assert.ok(server);
    assert.equal(server.attributes['http.request.method'], 'GET');
    assert.equal(server.attributes['http.response.status_code'], 404);
    assert.equal(server.attributes['http.route'], '/api/v1/bgtask/:id/:queue/:taskName');
    assert.match(server.name, /^GET \/api\/v1\/bgtask\/:id\/:queue\/:taskName$/);
    const dump = JSON.stringify(exporter.spans.map((s) => s.attributes));
    assert.doesNotMatch(dump, /Bearer|session=secret/);
  });

  it('does not trace the readiness probe', async () => {
    const before = exporter.spans.length;
    await m.request(app).get('/health').expect(200);
    assert.equal(
      exporter.spans.slice(before).some((s) => s.kind === SpanKind.SERVER),
      false,
    );
  });

  it('records HTTP duration metrics keyed by route, not by URL', async () => {
    const metric = (await metricsByName()).get('http.server.request.duration');
    assert.ok(metric, 'http.server.request.duration is recorded');
    const routes = metric.dataPoints.map((point) => point.attributes['http.route']);
    assert.ok(routes.includes('/api/v1/bgtask/:id/:queue/:taskName'));
    assert.ok(!routes.some((route) => String(route).includes('123')));
  });

  it('continues the request trace in the worker: request -> send -> process', async () => {
    const res = await m
      .request(app)
      .post('/api/v1/bgtask')
      .set('Authorization', `Bearer ${token()}`)
      .send({ queue: 'reports', taskName: 'monthly', data: { name: 'acme' } })
      .expect(200);
    const id = res.body.id as string;
    // The trace context is server metadata: never returned to the client.
    assert.deepEqual(res.body.payload, { name: 'acme' });

    const consumer = await eventually(
      async () => spansNamed('process reports').find((s) => s.attributes['messaging.message.id'] === id),
      Boolean,
    );
    assert.ok(consumer);
    const producer = spansNamed('send reports').find((s) => s.attributes['messaging.message.id'] === id);
    assert.ok(producer, 'producer span');
    const server = exporter.spans.find(
      (s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === producer.spanContext().traceId,
    );
    assert.ok(server, 'the HTTP request is in the same trace');

    assert.equal(producer.kind, SpanKind.PRODUCER);
    assert.equal(consumer.kind, SpanKind.CONSUMER);
    assert.equal(consumer.spanContext().traceId, producer.spanContext().traceId);
    assert.equal(parentId(consumer), producer.spanContext().spanId);
    assert.equal(consumer.attributes['messaging.system'], 'bullmq');
    assert.equal(consumer.attributes['messaging.destination.name'], 'reports');
    assert.equal(consumer.attributes['messaging.bullmq.job.attempt'], 1);
    // Payloads never reach span attributes.
    assert.doesNotMatch(JSON.stringify([producer.attributes, consumer.attributes]), /acme/);
  });

  it('gives every retry its own consumer span under the same producer', async () => {
    const res = await m
      .request(app)
      .post('/api/v1/bgtask')
      .set('Authorization', `Bearer ${token()}`)
      .send({ queue: 'flaky', taskName: 'retry', data: {} })
      .expect(200);
    const id = res.body.id as string;
    const attempts = await eventually(
      async () => spansNamed('process flaky').filter((s) => s.attributes['messaging.message.id'] === id),
      (spans) => spans.length === 2,
    );
    const producer = spansNamed('send flaky').find((s) => s.attributes['messaging.message.id'] === id);
    assert.ok(producer);
    const [failed, succeeded] = attempts.sort(
      (a, b) =>
        Number(a.attributes['messaging.bullmq.job.attempt']) -
        Number(b.attributes['messaging.bullmq.job.attempt']),
    );
    for (const span of attempts) assert.equal(parentId(span), producer.spanContext().spanId);
    assert.equal(failed.status.code, SpanStatusCode.ERROR);
    assert.equal(failed.attributes['error.type'], 'TypeError');
    assert.equal(failed.attributes['queue_api.job.final_failure'], false);
    assert.ok(failed.events.some((event) => event.name === 'exception'));
    assert.equal(succeeded.status.code, SpanStatusCode.UNSET);
    assert.equal(succeeded.attributes['messaging.bullmq.job.attempt'], 2);
  });

  it('records queue metrics with bounded attributes', async () => {
    const byName = await metricsByName();
    for (const name of [
      'messaging.client.sent.messages',
      'messaging.process.duration',
      'queue_api.jobs.completed',
      'queue_api.jobs.failed',
      'queue_api.jobs.active',
    ])
      assert.ok(byName.has(name), `${name} is recorded`);

    const keys = new Set(
      [...byName.values()]
        .filter((metric) => !metric.descriptor.name.startsWith('http.'))
        .flatMap((metric) => metric.dataPoints.flatMap((point) => Object.keys(point.attributes))),
    );
    assert.deepEqual([...keys].sort(), [
      'error.type',
      'messaging.destination.name',
      'messaging.operation.name',
      'messaging.system',
      'queue_api.job.final_failure',
    ]);
    const failed = byName.get('queue_api.jobs.failed')!.dataPoints;
    assert.ok(failed.some((point) => point.attributes['messaging.destination.name'] === 'flaky'));
  });

  it('adds trace_id, span_id and trace_flags to Pino records inside a span', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = m.pino({ mixin: m.traceFields }, stream);
    const ids = trace.getTracer('test').startActiveSpan('logging', (span) => {
      log.info('inside');
      span.end();
      return span.spanContext();
    });
    log.info('outside');
    const [inside, outside] = lines.map((line) => JSON.parse(line));
    assert.equal(inside.trace_id, ids.traceId);
    assert.equal(inside.span_id, ids.spanId);
    assert.equal(inside.trace_flags, '01');
    assert.equal(outside.trace_id, undefined);
  });
});
