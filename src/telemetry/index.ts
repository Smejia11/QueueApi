/*
 * The only place the OpenTelemetry SDK is started. It must run before express,
 * http, ioredis and pino are first required, or their instrumentations cannot
 * patch them: src/instrumentation.ts imports it as the first module of app.ts.
 * Nothing here imports the application (or its logger) for the same reason.
 */
import { ExpressInstrumentation, ExpressLayerType } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { startNodeSdk, type StartSdkFromEnvOptions } from '@opentelemetry/sdk-node';
import { Env, telemetryConfig } from './config';

type Sdk = { shutdown: () => Promise<void> };

/** Exporters and readers to use instead of the OTEL_* ones; tests pass in-memory ones. */
export type TelemetryOverrides = Pick<
  StartSdkFromEnvOptions,
  'spanProcessors' | 'metricReaders' | 'logRecordProcessors'
>;

let sdk: Sdk | undefined;

/** Requests that only add noise: readiness probes hit /health every few seconds. */
const IGNORED_PATHS = new Set(['/health']);

function instrumentations(exportLogs: boolean): Instrumentation[] {
  const list: Instrumentation[] = [
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (req) => IGNORED_PATHS.has((req.url ?? '').split('?')[0]),
      // No headers are recorded (the default): Authorization and cookies never reach a span.
    }),
    new ExpressInstrumentation({
      // One span per router and handler; one per middleware (helmet, cors...) is noise.
      ignoreLayersType: [ExpressLayerType.MIDDLEWARE],
    }),
    new IORedisInstrumentation({
      // BullMQ polls Redis constantly; only commands inside a request or job are traced.
      requireParentSpan: true,
      // The command name only: arguments carry job payloads.
      dbStatementSerializer: (command) => command,
    }),
  ];
  // Pino records go to stdout either way; they are also exported only when asked for.
  // Trace ids are added to every record by the logger's own mixin, not here.
  if (exportLogs) list.push(new PinoInstrumentation({ disableLogCorrelation: true }));
  return list;
}

/**
 * Starts the SDK once, when OTEL_ENABLED is true. Returns whether telemetry is on.
 * The SDK reads OTEL_EXPORTER_OTLP_*, OTEL_TRACES_EXPORTER, OTEL_METRICS_EXPORTER,
 * OTEL_LOGS_EXPORTER, OTEL_TRACES_SAMPLER, OTEL_RESOURCE_ATTRIBUTES, etc.
 */
export function startTelemetry(env: Env = process.env, overrides: TelemetryOverrides = {}): boolean {
  if (sdk) return true;
  const config = telemetryConfig(env);
  if (!config.enabled) return false;
  // Defaults the SDK would otherwise pick differently: our service name, and no
  // OTLP log exporter unless asked for (logs already go to stdout).
  process.env.OTEL_SERVICE_NAME ??= config.serviceName;
  process.env.OTEL_LOGS_EXPORTER ??= 'none';
  sdk = startNodeSdk({ instrumentations: instrumentations(config.exportLogs), ...overrides });
  return true;
}

export function telemetryStarted(): boolean {
  return sdk !== undefined;
}

/**
 * Flushes pending spans, metrics and logs and stops the SDK. Safe to call more than
 * once and when telemetry is off; gives up after timeoutMs so an unreachable
 * collector cannot hold the process open.
 */
export async function shutdownTelemetry(timeoutMs = 5000): Promise<void> {
  const current = sdk;
  sdk = undefined;
  if (!current) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    current.shutdown().catch(() => undefined),
    new Promise<void>((resolve) => {
      // Not unref'd: the caller must get control back to exit with its own code.
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}
