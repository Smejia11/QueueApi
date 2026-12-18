// Imported first by app.ts: starts OpenTelemetry (when OTEL_ENABLED=true) before any
// instrumented module (http, express, ioredis, pino) is loaded.
import { startTelemetry } from './telemetry';

startTelemetry();
