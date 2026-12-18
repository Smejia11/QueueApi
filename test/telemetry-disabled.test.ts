import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { metrics, trace } from '@opentelemetry/api';
import pino from 'pino';
import { telemetryConfig } from '../src/telemetry/config';
import { shutdownTelemetry, startTelemetry, telemetryStarted } from '../src/telemetry';
import { traceFields } from '../src/telemetry/log-correlation';
import { traceEnqueue, traceProcessor } from '../src/telemetry/bullmq';
import type { Job } from 'bullmq';

// This file runs in its own process and never starts the SDK.
describe('telemetry configuration', () => {
  it('is off unless OTEL_ENABLED is true', () => {
    assert.equal(telemetryConfig({}).enabled, false);
    assert.equal(telemetryConfig({ OTEL_ENABLED: 'false' }).enabled, false);
    assert.equal(telemetryConfig({ OTEL_ENABLED: 'TRUE' }).enabled, true);
    assert.equal(telemetryConfig({ OTEL_ENABLED: '1' }).enabled, true);
    // The standard kill switch wins.
    assert.equal(telemetryConfig({ OTEL_ENABLED: 'true', OTEL_SDK_DISABLED: 'true' }).enabled, false);
  });

  it('defaults the service name and does not export logs unless asked', () => {
    assert.deepEqual(telemetryConfig({}), { enabled: false, serviceName: 'queue-api', exportLogs: false });
    assert.equal(telemetryConfig({ OTEL_SERVICE_NAME: 'svc' }).serviceName, 'svc');
    assert.equal(telemetryConfig({ OTEL_LOGS_EXPORTER: 'none' }).exportLogs, false);
    assert.equal(telemetryConfig({ OTEL_LOGS_EXPORTER: 'otlp' }).exportLogs, true);
  });
});

describe('telemetry disabled', () => {
  it('does not start the SDK nor register global providers', async () => {
    assert.equal(startTelemetry({ OTEL_ENABLED: 'false' }), false);
    assert.equal(telemetryStarted(), false);
    const span = trace.getTracer('t').startSpan('x');
    assert.equal(span.isRecording(), false);
    span.end();
    assert.equal(metrics.getMeterProvider().constructor.name, 'NoopMeterProvider');
    // Shutting down what never started is a no-op.
    await shutdownTelemetry();
  });

  it('still enqueues and processes jobs, with an empty carrier', async () => {
    let stored: Record<string, string> | undefined;
    const job = await traceEnqueue('q', 'task', async (carrier) => {
      stored = carrier;
      return { id: '1' };
    });
    assert.equal(job.id, '1');
    assert.deepEqual(stored, {});
    const run = traceProcessor('q', async (j: Job) => j.data.value);
    assert.equal(await run({ data: { value: 7 }, attemptsMade: 0, opts: {}, name: 'task' } as Job), 7);
  });

  it('logs without trace fields', () => {
    assert.deepEqual(traceFields(), {});
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    pino({ mixin: traceFields }, stream).info('hello');
    const record = JSON.parse(lines[0]);
    assert.equal(record.msg, 'hello');
    assert.equal(record.trace_id, undefined);
  });
});
