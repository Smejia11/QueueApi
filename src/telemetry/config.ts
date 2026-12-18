export type Env = Record<string, string | undefined>;

export interface TelemetryConfig {
  /** OTEL_ENABLED: off unless explicitly turned on, so the API runs without a collector. */
  enabled: boolean;
  serviceName: string;
  /** Whether Pino records are also exported as OpenTelemetry logs (OTEL_LOGS_EXPORTER). */
  exportLogs: boolean;
}

const TRUE = new Set(['true', '1', 'yes', 'on']);

/**
 * Reads the switches this app owns. Everything else (endpoint, protocol, headers,
 * exporters, sampler, resource attributes) is read by the OpenTelemetry SDK itself
 * from the standard OTEL_* variables, so no collector address or credential lives here.
 */
export function telemetryConfig(env: Env = process.env): TelemetryConfig {
  const enabled = TRUE.has((env.OTEL_ENABLED ?? '').trim().toLowerCase()) && env.OTEL_SDK_DISABLED !== 'true';
  const logs = (env.OTEL_LOGS_EXPORTER ?? 'none')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item && item !== 'none');
  return {
    enabled,
    serviceName: env.OTEL_SERVICE_NAME || 'queue-api',
    exportLogs: logs.length > 0,
  };
}
