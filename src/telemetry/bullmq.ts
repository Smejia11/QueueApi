/*
 * Trace context propagation through BullMQ.
 *
 * Redis instrumentation sees LPUSH/BZPOPMIN-style commands, not jobs, so it cannot
 * link the request that enqueued a job to the worker that runs it. Here:
 *  - the producer wraps Queue.add in a PRODUCER span "send <queue>" and writes the
 *    W3C trace context (traceparent/tracestate) into the reserved `_otel` key of
 *    the job data (keys starting with "_" are server metadata, never returned to clients);
 *  - the worker reads it back and runs every attempt in a CONSUMER span
 *    "process <queue>" whose parent is the producer span, so the request, the
 *    enqueue and every attempt (retries included) share one trace.
 */
import {
  Attributes,
  context,
  metrics,
  propagation,
  ROOT_CONTEXT,
  Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import type { Job } from 'bullmq';

/** Job data key holding the propagated context. */
export const TRACE_CONTEXT_KEY = '_otel';
export type TraceCarrier = Record<string, string>;

const SCOPE = 'queue_api.bullmq';

// Messaging semantic conventions (still "development" status, so copied rather than
// imported from the incubating entry point, as the semantic-conventions package advises).
const ATTR_MESSAGING_SYSTEM = 'messaging.system';
const ATTR_MESSAGING_DESTINATION_NAME = 'messaging.destination.name';
const ATTR_MESSAGING_OPERATION_NAME = 'messaging.operation.name';
const ATTR_MESSAGING_OPERATION_TYPE = 'messaging.operation.type';
const ATTR_MESSAGING_MESSAGE_ID = 'messaging.message.id';
const ATTR_JOB_NAME = 'messaging.bullmq.job.name';
const ATTR_JOB_ATTEMPT = 'messaging.bullmq.job.attempt';
const ATTR_FINAL_FAILURE = 'queue_api.job.final_failure';
const SYSTEM = 'bullmq';

/** Seconds; jobs here run from milliseconds to minutes. */
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

const tracer = () => trace.getTracer(SCOPE);

// Instruments are created lazily: the global MeterProvider is set when the SDK starts.
let instruments: ReturnType<typeof createInstruments> | undefined;
function createInstruments() {
  const meter = metrics.getMeter(SCOPE);
  return {
    sent: meter.createCounter('messaging.client.sent.messages', {
      description: 'Jobs added to a queue.',
      unit: '{message}',
    }),
    processDuration: meter.createHistogram('messaging.process.duration', {
      description: 'Duration of one job attempt in a worker.',
      unit: 's',
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    }),
    completed: meter.createCounter('queue_api.jobs.completed', {
      description: 'Jobs completed by a worker.',
      unit: '{job}',
    }),
    failed: meter.createCounter('queue_api.jobs.failed', {
      description: `Failed job attempts; ${ATTR_FINAL_FAILURE}=true when no retry is left.`,
      unit: '{job}',
    }),
    active: meter.createUpDownCounter('queue_api.jobs.active', {
      description: 'Jobs being processed by this process right now.',
      unit: '{job}',
    }),
  };
}
function meters() {
  return (instruments ??= createInstruments());
}

/** Bounded attributes only: queue names come from the registered processors, never from clients. */
function metricAttributes(queue: string, operation: 'send' | 'process'): Attributes {
  return {
    [ATTR_MESSAGING_SYSTEM]: SYSTEM,
    [ATTR_MESSAGING_DESTINATION_NAME]: queue,
    [ATTR_MESSAGING_OPERATION_NAME]: operation,
  };
}

function errorType(err: unknown): string {
  return err instanceof Error && err.name ? err.name : '_OTHER';
}

function recordError(span: Span, err: unknown) {
  span.recordException(err instanceof Error ? err : String(err));
  span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : undefined });
  span.setAttribute(ATTR_ERROR_TYPE, errorType(err));
}

/**
 * Runs `add` inside a producer span. `add` receives the carrier to store in the job
 * data; it is empty when telemetry is off.
 */
export function traceEnqueue<T extends Pick<Job, 'id'>>(
  queue: string,
  jobName: string,
  add: (carrier: TraceCarrier) => Promise<T>,
): Promise<T> {
  return tracer().startActiveSpan(
    `send ${queue}`,
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        ...metricAttributes(queue, 'send'),
        [ATTR_MESSAGING_OPERATION_TYPE]: 'send',
        [ATTR_JOB_NAME]: jobName,
      },
    },
    async (span) => {
      const carrier: TraceCarrier = {};
      propagation.inject(context.active(), carrier);
      try {
        const job = await add(carrier);
        if (job.id) span.setAttribute(ATTR_MESSAGING_MESSAGE_ID, job.id);
        meters().sent.add(1, metricAttributes(queue, 'send'));
        return job;
      } catch (err) {
        recordError(span, err);
        meters().sent.add(1, { ...metricAttributes(queue, 'send'), [ATTR_ERROR_TYPE]: errorType(err) });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

function carrierOf(job: Job): TraceCarrier {
  const value = (job.data as Record<string, unknown> | undefined)?.[TRACE_CONTEXT_KEY];
  if (!value || typeof value !== 'object') return {};
  // Only strings: the carrier is read from Redis and handed to the propagator.
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

/**
 * Runs `fn` in the trace that enqueued the job. BullMQ emits its worker events outside
 * the processor's span, so without this their log records would carry no trace_id. The
 * span id they get is the producer's ("send <queue>").
 */
export function withJobContext<T>(job: Job | undefined, fn: () => T): T {
  if (!job) return fn();
  return context.with(propagation.extract(ROOT_CONTEXT, carrierOf(job)), fn);
}

/** Wraps a processor so every attempt runs in a consumer span continuing the producer's trace. */
export function traceProcessor<R>(queue: string, processor: (job: Job) => Promise<R>) {
  return (job: Job): Promise<R> => {
    const parent = propagation.extract(ROOT_CONTEXT, carrierOf(job));
    const attempt = job.attemptsMade + 1;
    const attributes = metricAttributes(queue, 'process');
    const started = performance.now();
    meters().active.add(1, attributes);
    return tracer().startActiveSpan(
      `process ${queue}`,
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          ...attributes,
          [ATTR_MESSAGING_OPERATION_TYPE]: 'process',
          [ATTR_JOB_NAME]: job.name,
          ...(job.id ? { [ATTR_MESSAGING_MESSAGE_ID]: job.id } : {}),
          [ATTR_JOB_ATTEMPT]: attempt,
        },
      },
      parent,
      async (span) => {
        let outcome: Attributes = attributes;
        try {
          const result = await processor(job);
          meters().completed.add(1, attributes);
          return result;
        } catch (err) {
          recordError(span, err);
          outcome = { ...attributes, [ATTR_ERROR_TYPE]: errorType(err) };
          const finalFailure = attempt >= (job.opts.attempts ?? 1);
          span.setAttribute(ATTR_FINAL_FAILURE, finalFailure);
          meters().failed.add(1, { ...outcome, [ATTR_FINAL_FAILURE]: finalFailure });
          throw err;
        } finally {
          meters().processDuration.record((performance.now() - started) / 1000, outcome);
          meters().active.add(-1, attributes);
          span.end();
        }
      },
    );
  };
}
