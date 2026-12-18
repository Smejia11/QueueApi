/*
 * The only place the OpenTelemetry SDK is started. It must run before express,
 * http, ioredis and pino are first required, or their instrumentations cannot
 * patch them: src/instrumentation.ts imports it as the first module of app.ts.
 * Nothing here imports the application (or its logger) for the same reason.
 */
import { context, diag, DiagConsoleLogger, logs, metrics, propagation, trace } from '@opentelemetry/api';
import type { TextMapPropagator } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  diagLogLevelFromString,
  getNumberFromEnv,
  getStringFromEnv,
  getStringListFromEnv,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { OTLPLogExporter as OTLPLogExporterJson } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as OTLPLogExporterProto } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter as OTLPMetricExporterJson } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPMetricExporter as OTLPMetricExporterProto } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter as OTLPTraceExporterJson } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as OTLPTraceExporterProto } from '@opentelemetry/exporter-trace-otlp-proto';
import { registerInstrumentations, type Instrumentation } from '@opentelemetry/instrumentation';
import { ExpressInstrumentation, ExpressLayerType } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import {
  defaultResource,
  detectResources,
  hostDetector,
  osDetector,
  processDetector,
  resourceAttributesEnvDetector,
  resourceFromAttributes,
  serviceInstanceIdDetector,
  type Resource,
} from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  LoggerProvider,
  type LogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type IMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type Sampler,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { Env, telemetryConfig } from './config';

type Sdk = { shutdown: () => Promise<void> };

/** Exporters and readers to use instead of the OTEL_* ones; tests pass in-memory ones. */
export interface TelemetryOverrides {
  spanProcessors?: SpanProcessor[];
  metricReaders?: IMetricReader[];
  logRecordProcessors?: LogRecordProcessor[];
}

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

/*
 * The SDK is wired here instead of with @opentelemetry/sdk-node: sdk-node always
 * installs the gRPC exporters, which pull @grpc/grpc-js and protobufjs. OTLP goes
 * over HTTP only (http/protobuf or http/json), so neither is a dependency.
 * Endpoint, headers, timeout and compression (OTEL_EXPORTER_OTLP_*) are read by the
 * exporters themselves.
 */

/** OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL, then OTEL_EXPORTER_OTLP_PROTOCOL, default http/protobuf. */
function protocol(signal: 'TRACES' | 'METRICS' | 'LOGS'): 'http/protobuf' | 'http/json' {
  const value =
    getStringFromEnv(`OTEL_EXPORTER_OTLP_${signal}_PROTOCOL`) ??
    getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL') ??
    'http/protobuf';
  if (value === 'http/json' || value === 'http/protobuf') return value;
  diag.warn(`OTLP protocol "${value}" is not supported (grpc is not installed); using http/protobuf.`);
  return 'http/protobuf';
}

/** OTEL_<SIGNAL>_EXPORTER: otlp (default), console or none; several separated by commas. */
function exporterNames(variable: string, fallback: string): string[] {
  const names = [...new Set(getStringListFromEnv(variable) ?? [])];
  if (names.length === 0) return [fallback];
  return names.includes('none') ? [] : names;
}

function unknownExporter(variable: string, name: string) {
  diag.warn(`Unknown ${variable} value "${name}"; supported: otlp, console, none.`);
}

function spanProcessorsFromEnv(): SpanProcessor[] {
  const processors: SpanProcessor[] = [];
  for (const name of exporterNames('OTEL_TRACES_EXPORTER', 'otlp')) {
    if (name === 'otlp') {
      const exporter =
        protocol('TRACES') === 'http/json' ? new OTLPTraceExporterJson() : new OTLPTraceExporterProto();
      // Queue size, delay and batch size come from OTEL_BSP_* when set.
      processors.push(
        new BatchSpanProcessor({
          exporter,
          maxQueueSize: getNumberFromEnv('OTEL_BSP_MAX_QUEUE_SIZE'),
          scheduledDelayMillis: getNumberFromEnv('OTEL_BSP_SCHEDULE_DELAY'),
          exportTimeoutMillis: getNumberFromEnv('OTEL_BSP_EXPORT_TIMEOUT'),
          maxExportBatchSize: getNumberFromEnv('OTEL_BSP_MAX_EXPORT_BATCH_SIZE'),
        }),
      );
    } else if (name === 'console')
      processors.push(new BatchSpanProcessor({ exporter: new ConsoleSpanExporter() }));
    else unknownExporter('OTEL_TRACES_EXPORTER', name);
  }
  return processors;
}

function metricReadersFromEnv(): IMetricReader[] {
  const interval = getNumberFromEnv('OTEL_METRIC_EXPORT_INTERVAL') ?? 60_000;
  const timeout = Math.min(getNumberFromEnv('OTEL_METRIC_EXPORT_TIMEOUT') ?? 30_000, interval);
  const readers: IMetricReader[] = [];
  for (const name of exporterNames('OTEL_METRICS_EXPORTER', 'otlp')) {
    const exporter =
      name === 'otlp'
        ? protocol('METRICS') === 'http/json'
          ? new OTLPMetricExporterJson()
          : new OTLPMetricExporterProto()
        : name === 'console'
          ? new ConsoleMetricExporter()
          : undefined;
    if (!exporter) unknownExporter('OTEL_METRICS_EXPORTER', name);
    else
      readers.push(
        new PeriodicExportingMetricReader({
          exporter,
          exportIntervalMillis: interval,
          exportTimeoutMillis: timeout,
        }),
      );
  }
  return readers;
}

function logProcessorsFromEnv(): LogRecordProcessor[] {
  const processors: LogRecordProcessor[] = [];
  for (const name of exporterNames('OTEL_LOGS_EXPORTER', 'none')) {
    if (name === 'otlp') {
      const exporter =
        protocol('LOGS') === 'http/json' ? new OTLPLogExporterJson() : new OTLPLogExporterProto();
      processors.push(new BatchLogRecordProcessor({ exporter }));
    } else if (name === 'console')
      processors.push(new BatchLogRecordProcessor({ exporter: new ConsoleLogRecordExporter() }));
    else unknownExporter('OTEL_LOGS_EXPORTER', name);
  }
  return processors;
}

/** OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG; default parentbased_always_on. */
function samplerFromEnv(): Sampler {
  const name = getStringFromEnv('OTEL_TRACES_SAMPLER') ?? 'parentbased_always_on';
  const arg = getNumberFromEnv('OTEL_TRACES_SAMPLER_ARG');
  const ratio = arg !== undefined && arg >= 0 && arg <= 1 ? arg : 1;
  switch (name) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(ratio);
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
    case 'parentbased_always_on':
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    default:
      diag.warn(`Unknown OTEL_TRACES_SAMPLER "${name}"; using parentbased_always_on.`);
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

/** OTEL_PROPAGATORS: tracecontext and baggage (default), or none. */
function propagatorFromEnv(): TextMapPropagator | undefined {
  const names = getStringListFromEnv('OTEL_PROPAGATORS') ?? ['tracecontext', 'baggage'];
  if (names.includes('none')) return undefined;
  const propagators: TextMapPropagator[] = [];
  for (const name of new Set(names)) {
    if (name === 'tracecontext') propagators.push(new W3CTraceContextPropagator());
    else if (name === 'baggage') propagators.push(new W3CBaggagePropagator());
    else diag.warn(`Unsupported OTEL_PROPAGATORS value "${name}"; supported: tracecontext, baggage.`);
  }
  return new CompositePropagator({ propagators });
}

/** service.name, service.instance.id, host.*, os.*, process.*, then OTEL_RESOURCE_ATTRIBUTES. */
function resource(serviceName: string): Resource {
  const detected = detectResources({
    detectors: [
      serviceInstanceIdDetector,
      hostDetector,
      osDetector,
      processDetector,
      resourceAttributesEnvDetector,
    ],
  });
  // OTEL_SERVICE_NAME (serviceName) wins over a service.name in OTEL_RESOURCE_ATTRIBUTES, as the spec says.
  return defaultResource()
    .merge(detected)
    .merge(resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }));
}

function startSdk(serviceName: string, list: Instrumentation[], overrides: TelemetryOverrides): Sdk {
  diag.setLogger(new DiagConsoleLogger(), {
    logLevel: diagLogLevelFromString(getStringFromEnv('OTEL_LOG_LEVEL') ?? 'info'),
  });
  const res = resource(serviceName);
  const contextManager = new AsyncLocalStorageContextManager().enable();
  const tracerProvider = new TracerProvider({
    resource: res,
    sampler: samplerFromEnv(),
    spanProcessors: overrides.spanProcessors ?? spanProcessorsFromEnv(),
  });
  const meterProvider = new MeterProvider({
    resource: res,
    readers: overrides.metricReaders ?? metricReadersFromEnv(),
  });
  const loggerProvider = new LoggerProvider({
    resource: res,
    processors: overrides.logRecordProcessors ?? logProcessorsFromEnv(),
  });

  context.setGlobalContextManager(contextManager);
  const propagator = propagatorFromEnv();
  if (propagator) propagation.setGlobalPropagator(propagator);
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  logs.setGlobalLoggerProvider(loggerProvider);
  const disable = registerInstrumentations({ instrumentations: list });

  return {
    async shutdown() {
      // Flush and stop every provider even if one fails.
      await Promise.allSettled([
        tracerProvider.shutdown(),
        meterProvider.shutdown(),
        loggerProvider.shutdown(),
      ]);
      disable();
      trace.disable();
      metrics.disable();
      logs.disable();
      propagation.disable();
      context.disable();
    },
  };
}

/**
 * Starts the SDK once, when OTEL_ENABLED is true. Returns whether telemetry is on.
 * Reads the standard OTEL_EXPORTER_OTLP_*, OTEL_TRACES_EXPORTER, OTEL_METRICS_EXPORTER,
 * OTEL_LOGS_EXPORTER, OTEL_TRACES_SAMPLER[_ARG], OTEL_PROPAGATORS and OTEL_RESOURCE_ATTRIBUTES.
 */
export function startTelemetry(env: Env = process.env, overrides: TelemetryOverrides = {}): boolean {
  if (sdk) return true;
  const config = telemetryConfig(env);
  if (!config.enabled) return false;
  sdk = startSdk(config.serviceName, instrumentations(config.exportLogs), overrides);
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
