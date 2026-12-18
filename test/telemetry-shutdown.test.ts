import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { trace } from '@opentelemetry/api';
import { BatchSpanProcessor, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import { shutdownTelemetry, startTelemetry, telemetryStarted } from '../src/telemetry';

class RecordingExporter implements SpanExporter {
  spans: ReadableSpan[] = [];
  export(spans: ReadableSpan[], done: (result: { code: number }) => void) {
    this.spans.push(...spans);
    done({ code: 0 });
  }
  async shutdown() {}
}

describe('telemetry shutdown', () => {
  it('flushes buffered spans and can be called again', async () => {
    process.env.OTEL_METRICS_EXPORTER = 'none';
    process.env.OTEL_LOG_LEVEL = 'none';
    const exporter = new RecordingExporter();
    // A batch that would not export for a minute: only the shutdown flush sends it.
    const processor = new BatchSpanProcessor({ exporter, scheduledDelayMillis: 60_000 });
    assert.equal(startTelemetry({ OTEL_ENABLED: 'true' }, { spanProcessors: [processor] }), true);

    trace.getTracer('test').startSpan('pending').end();
    assert.equal(exporter.spans.length, 0);

    await shutdownTelemetry();
    assert.deepEqual(
      exporter.spans.map((span) => span.name),
      ['pending'],
    );
    assert.equal(telemetryStarted(), false);
    await shutdownTelemetry();
  });

  it('does not wait forever for an exporter that hangs', async () => {
    const hanging: SpanExporter = { export: () => undefined, shutdown: () => new Promise(() => undefined) };
    startTelemetry(
      { OTEL_ENABLED: 'true' },
      { spanProcessors: [new BatchSpanProcessor({ exporter: hanging, exportTimeoutMillis: 60_000 })] },
    );
    trace.getTracer('test').startSpan('stuck').end();
    const started = Date.now();
    await shutdownTelemetry(200);
    assert.ok(Date.now() - started < 2000);
  });
});
