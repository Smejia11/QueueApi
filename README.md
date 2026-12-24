# Queue API

[![CI](https://github.com/Smejia11/QueueApi/actions/workflows/ci.yml/badge.svg)](https://github.com/Smejia11/QueueApi/actions/workflows/ci.yml)

API en **Express + TypeScript** para mover trabajo lento fuera de la petición HTTP. El cliente encola una tarea y recibe un id de inmediato. Un worker de **BullMQ** la procesa en segundo plano, con reintentos y backoff exponencial. El cliente consulta su estado o descarga el resultado en Excel.

```
POST /api/v1/bgtask ──► Redis (BullMQ) ──► worker ──► resultado
        ▲                                                  │
        └──── GET /api/v1/bgtask/:id/:queue/:taskName ◄────┘
```

## Qué hace

| Tema | Implementación |
| --- | --- |
| Colas | Una cola de BullMQ por worker registrado en `src/queues/processors.ts`. Una cola sin worker responde 404, así ningún trabajo queda esperando para siempre. |
| Resiliencia | `JOB_ATTEMPTS` intentos con backoff exponencial (`JOB_BACKOFF_MS`, se duplica en cada intento). Los trabajos completados y fallidos expiran solos (`removeOnComplete` / `removeOnFail`). |
| Estado | Se lee de BullMQ (`getState`): `STARTED`, `PROCESSED`, `DELAYED` (programado o esperando reintento), `COMPLETED` o `ERROR`. También devuelve progreso e intentos. Si el trabajo falla, el cliente recibe un mensaje genérico; el motivo real solo queda en los logs (puede contener detalles internos). |
| Autenticación | Passport con dos estrategias JWT: tokens internos y de servicios externos. El algoritmo está fijado por configuración (solo HMAC), los secretos se validan al arrancar y el emisor (`iss`) y la audiencia (`aud`) se comprueban si se configuran. |
| Datos del trabajo | Se guardan tal como llegan. El servidor agrega `_ip`, `_requestedBy` (el `sub` del token) y `_owner` (`<tipo de token>:<sub>`); el token no se guarda en Redis y esos campos no se devuelven. |
| Autorización | Cada cliente ve solo sus propios trabajos: consultar o descargar el trabajo de otro cliente responde 404, igual que un id que no existe, así no se puede saber qué ids existen. El cliente es el `sub` del token, que es obligatorio (sin `sub`: 401); un token interno y uno de servicios con el mismo `sub` son clientes distintos. |
| Validación | Joi; responde 400 con la lista de errores (`details`). JSON mal formado: 400. `queue`, `taskName` e `id` (en el cuerpo y en la URL) se validan contra una allowlist con [`express-validator-regex-timeout-sm`](https://github.com/Smejia11/express-validator-regex-timeout-sm) dentro de una regla de Joi (`src/routes/safe-pattern.ts`): longitud máxima antes de la regex, coincidencia completa, límite de tiempo con fallo cerrado y mensajes que nunca repiten el valor. |
| Seguridad | Helmet, `Permissions-Policy`, CORS con lista blanca (403), rate limiting en `/api/v1`, cuerpo de hasta 100 KB. |
| Dashboard | [bull-board](https://github.com/felixmosh/bull-board) en `/admin/queues` y estado de los workers en `/admin/workers`, detrás de HTTP Basic. Solo lectura por defecto. |
| Observabilidad | OpenTelemetry opcional (`OTEL_ENABLED`): trazas HTTP → cola → worker en un solo trace, métricas y logs correlacionados por OTLP. Ver [Observabilidad](#observabilidad-opentelemetry). |
| Operación | `GET /health` hace ping a Redis con timeout (200 o 503). Ante SIGTERM deja de aceptar peticiones, espera los trabajos en curso y cierra Redis. Logs JSON sin `Authorization`. Cada respuesta lleva `X-Request-Id`: se acepta el del cliente solo si cumple la allowlist `[A-Za-z0-9._:-]+` de hasta 128 caracteres (la misma de ApiGateway, validada con `express-validator-regex-timeout-sm`); si no, se genera un UUID. |

## Uso

Requisitos: Node.js 22+ y Redis.

```bash
npm ci
cp .env.example .env
docker run -d -p 6379:6379 redis:7-alpine   # si no tienes Redis
npm run dev
```

Con Docker:

```bash
docker build -t queue-api .
docker run -p 9091:9091 -e REDIS_HOST=host.docker.internal \
  -e JWT_SECRET=... -e JWT_SECRET_SERVICES=... queue-api
```

### Encolar

```bash
curl -X POST http://localhost:9091/api/v1/bgtask \
  -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" \
  -d '{
        "queue": "testQueue",
        "taskName": "sendWelcomeEmail",
        "data": { "to": "user@example.com" },
        "options": { "delay": 0, "priority": 1 }
      }'
```

```json
{ "id": "1", "queue": "testQueue", "taskName": "sendWelcomeEmail", "state": "STARTED",
  "payload": { "to": "user@example.com" }, "progress": 0, "attemptsMade": 0, "data": null }
```

`options` es opcional: `delay` en ms (hasta 7 días) y `priority` (1 es la más alta). Las claves de `data` no pueden empezar con `_`.

### Consultar

```bash
curl http://localhost:9091/api/v1/bgtask/1/testQueue/sendWelcomeEmail -H "Authorization: Bearer <JWT>"
```

### Descargar en Excel

`GET /api/v1/bgtask/excel/:id/:queue/:taskName`. Si el trabajo terminó y su worker devolvió `{ data: filas[][] }`, responde un `.xlsx`. Si aún no termina, devuelve el estado en JSON. Si el resultado no es tabular, responde 422.

### Agregar un worker

```ts
// src/queues/processors.ts
export const processors: Record<string, Processor> = {
  testQueue: testWorker,
  reports: async (job) => ({ data: await buildRows(job.data) }),
};
```

La clave es el nombre de la cola que el cliente envía en `queue`. Si el worker lanza un error, BullMQ lo reintenta.

## Dashboard de operación

Se activa definiendo `DASHBOARD_USER` y `DASHBOARD_PASSWORD` (mínimo 12 caracteres). Sin ellos no se monta y responde 404.

| Ruta | Qué muestra |
| --- | --- |
| `GET /admin/queues` | bull-board: trabajos por estado, detalle, progreso y errores de cada cola. |
| `GET /admin/workers` | JSON con los workers conectados a Redis por cola (de todas las instancias), conteo de trabajos y estado general. Responde **503** si una cola está pausada o no tiene workers, así que sirve como chequeo de monitoreo. |

```bash
curl -u ops:$DASHBOARD_PASSWORD http://localhost:9091/admin/workers
```

```json
{
  "status": "ok",
  "local": [{ "queue": "testQueue", "running": true, "paused": false, "concurrency": 8 }],
  "queues": [{
    "name": "testQueue", "paused": false, "status": "ok",
    "workers": [{ "name": "api-7f9c-1", "address": "10.0.0.12:46806", "idleSeconds": 0, "ageSeconds": 3600 }],
    "counts": { "waiting": 0, "active": 3, "delayed": 0, "prioritized": 0, "completed": 12, "failed": 1, "paused": 0 }
  }]
}
```

Seguridad:

- Credenciales propias del dashboard; un JWT de la API no da acceso.
- Comparación en tiempo constante.
- Tras 10 intentos fallidos en 15 minutos la IP recibe 429. Los accesos correctos no cuentan, así que el refresco de la UI no bloquea la sesión.
- Respuestas con `Cache-Control: no-store`.
- **Solo lectura** por defecto: reintentar, promover o limpiar trabajos desde la UI requiere `DASHBOARD_READ_ONLY=false`.
- HTTP Basic envía las credenciales en cada petición: en producción, sirve el dashboard solo por HTTPS.

## Observabilidad (OpenTelemetry)

Trazas, métricas y (opcionalmente) logs con [OpenTelemetry](https://opentelemetry.io/), sin depender de ningún proveedor: la API exporta OTLP y el destino (Jaeger, Grafana Tempo, un SaaS…) se decide en el Collector. **Está apagado por defecto** (`OTEL_ENABLED=false`): la API funciona igual sin Collector.

```
 cliente ──HTTP──► Express API ─────────────── span SERVER  "POST /api/v1/bgtask"
                       │                                     │
                   QueueManager.add ────────── span PRODUCER "send <cola>"
                       │   traceparent → job.data._otel      │
                       ▼                                     │ (mismo trace)
                 Redis / BullMQ  ◄──── spans CLIENT de ioredis (evalsha, …)
                       │                                     │
                   BullMQ Worker  ─────────── span CONSUMER "process <cola>" (uno por intento)
                       │
                       ▼   OTLP sobre HTTP (http/protobuf o http/json)
            OpenTelemetry Collector ──► Jaeger / Grafana Tempo (trazas)
                                    ──► Prometheus (métricas)
                                    ──► Loki ──► Grafana (logs)
```

### Qué se instrumenta

| Señal | Origen | Detalle |
| --- | --- | --- |
| HTTP | `@opentelemetry/instrumentation-http` + `-express` | Span `SERVER` nombrado con la **plantilla de la ruta** (`GET /api/v1/bgtask/:id/:queue/:taskName`), con `http.request.method`, `http.route`, `http.response.status_code` y `error.type`. No se guardan cabeceras (ni `Authorization` ni cookies) ni cuerpos. `GET /health` no se traza (ruido de las sondas). Los middlewares (helmet, cors…) no generan spans propios. |
| Redis | `@opentelemetry/instrumentation-ioredis` | Solo comandos dentro de una petición o de un trabajo (`requireParentSpan`), para no trazar el sondeo constante de BullMQ. `db.statement` lleva solo el nombre del comando: los argumentos contienen los datos del trabajo. |
| BullMQ | `src/telemetry/bullmq.ts` (manual) | Span `PRODUCER` `send <cola>` al encolar y span `CONSUMER` `process <cola>` por cada intento, hijo del productor. Atributos: `messaging.system=bullmq`, `messaging.destination.name`, `messaging.message.id` (id del trabajo), `messaging.bullmq.job.name`, `messaging.bullmq.job.attempt`, y en fallos `error.type`, la excepción y `queue_api.job.final_failure`. El payload nunca se copia a los spans. |
| Métricas | SDK + `src/telemetry/bullmq.ts` | `http.server.request.duration` (por `http.route`, no por URL), `messaging.client.sent.messages`, `messaging.process.duration` (s), `queue_api.jobs.completed`, `queue_api.jobs.failed` y `queue_api.jobs.active`. Atributos acotados: sistema, cola (solo colas registradas), operación, `error.type` y `queue_api.job.final_failure`; nunca `taskName`, ids ni datos del cliente. |
| Logs | Pino (`src/logger.ts`) | Cada registro escrito dentro de un span activo lleva `trace_id`, `span_id` y `trace_flags`. Con OTel apagado los logs quedan igual que antes. Con `OTEL_LOGS_EXPORTER=otlp` se exportan también por OTLP (instrumentación de Pino), además de stdout. Cada trabajo deja `job enqueued`, `job started`, `job completed` (con `durationMs`) y `job attempt failed` (con `finalFailure`), con `queue`, `jobId` y `jobName`; nunca sus datos ni su resultado. |

### Propagación del contexto a los workers

La instrumentación de Redis ve comandos, no trabajos: por sí sola no une la petición que encola con el worker que procesa. Por eso:

1. `QueueManager.add` abre el span `send <cola>` e inyecta el contexto W3C (`traceparent`, `tracestate`) en la clave reservada `_otel` de `job.data`. Como los demás metadatos del servidor (`_ip`, `_owner`…), va después de los datos del cliente (no se puede suplantar) y nunca se devuelve en la API. Con OTel apagado se guarda `{}`.
2. El worker envuelve cada procesador (`traceProcessor`): extrae `_otel` y ejecuta el intento dentro del span `process <cola>`, hijo del productor. Los logs y los comandos de Redis del procesador quedan en ese span.
3. Cada reintento es un span `process` más bajo el mismo productor, con su número de intento; los fallidos quedan en estado `ERROR`.

Limitaciones:

- Se usa relación padre-hijo (un solo trace por petición) en lugar de *span links*. Un trabajo retrasado o reintentado horas después alarga la duración aparente del trace.
- Los trabajos creados fuera de `QueueManager.add` (por ejemplo, desde otro servicio o con un cliente de BullMQ directo) no traen `_otel`: su span `process` empieza un trace nuevo. Un reintento manual desde el dashboard reutiliza el contexto original.
- Los eventos de BullMQ fuera del procesador (`stalled`, movimiento a `failed` tras el último intento) no generan spans.
- BullMQ trae su propia interfaz de telemetría (`telemetry`, paquete `bullmq-otel`); no se usa para no depender de un paquete externo más y para controlar qué atributos se registran. Migrar a ella es posible sin cambiar el resto.

### Arrancar en local con el Collector

```bash
docker compose -f docker-compose.otel.yml up -d   # Collector, Jaeger, Prometheus, Loki, Grafana y Redis
```

```bash
OTEL_ENABLED=true npm run dev                      # o ponlo en .env
```

Envía un trabajo (ver [Encolar](#encolar)) y abre:

- **Jaeger** en http://localhost:16686: servicio `queue-api`. Para usar **Grafana Tempo**, cambia el exportador `otlp/jaeger` de `observability/otel-collector.yaml` por el endpoint OTLP de Tempo; la API no cambia.
- **Prometheus** en http://localhost:9090, por ejemplo `histogram_quantile(0.95, sum by (le, http_route) (rate(http_server_request_duration_seconds_bucket[5m])))` o `sum by (messaging_destination_name) (rate(queue_api_jobs_failed_total[5m]))`. Los nombres llevan `_` en lugar de `.` y sufijos de unidad, según la conversión de Prometheus.

- **Grafana** en http://localhost:3000: los logs, ver [Logs en Grafana y Loki](#logs-en-grafana-y-loki).

En producción, apunta `OTEL_EXPORTER_OTLP_ENDPOINT` a tu Collector y pon las credenciales del backend (si las hay) en `OTEL_EXPORTER_OTLP_HEADERS` como secreto de la plataforma.

### Logs en Grafana y Loki

```
Pino ──► stdout
     └─► OTLP ──► Collector ──► Loki ──► Grafana
```

La exportación de logs está apagada por defecto. Actívala en `.env` y reinicia la API:

```bash
OTEL_ENABLED=true
OTEL_LOGS_EXPORTER=otlp
```

Encola un trabajo y abre http://localhost:3000 → **Dashboards** → **Queue API: logs**: registros por nivel, trabajos encolados, completados y fallidos, y los avisos y errores. Para buscar por tu cuenta, usa **Explore** con Loki:

| Quiero ver | Consulta (LogQL) |
| --- | --- |
| Todo | `{service_name="queue-api"}` |
| Avisos y errores | `{service_name="queue-api"} \| detected_level=~"warn\|error\|fatal"` |
| Un trabajo | `{service_name="queue-api"} \| jobId="42"` |
| Una petición con su trabajo | `{service_name="queue-api"} \| trace_id="<trace_id>"` |
| Trabajos de más de 5 s | `{service_name="queue-api"} \|= "job completed" \| durationMs > 5000` |

Un registro con `trace_id` tiene el enlace **Open in Jaeger**, y desde un span de Jaeger en Grafana se vuelve a sus logs.

- La única etiqueta indexada es `service_name` (y `deployment.environment.name` si la defines en `OTEL_RESOURCE_ATTRIBUTES`). `trace_id` y `jobId` tienen demasiados valores para ser etiquetas: van como *structured metadata* y se filtran después de `|`.
- Los logs se guardan 7 días en el volumen `loki-data` (`retention_period` en `observability/loki.yaml`). `docker compose -f docker-compose.otel.yml down -v` los borra.
- Es un montaje **solo para local**: Grafana entra sin contraseña y Loki no tiene autenticación, por eso ambos escuchan solo en `127.0.0.1`.

### Ejemplo: traza HTTP (ilustrativo)

```
GET /api/v1/bgtask/:id/:queue/:taskName        SERVER  12 ms  http.response.status_code=200
├─ router - /api/v1/bgtask                     INTERNAL
│  └─ request handler - /:id/:queue/:taskName  INTERNAL
├─ evalsha                                     CLIENT  db.system=redis (getJobState)
└─ hgetall                                     CLIENT  db.system=redis (getJob)
```

### Ejemplo: traza distribuida de BullMQ con un reintento (ilustrativo)

```
POST /api/v1/bgtask                  SERVER    trace 4bf92f35…  http.route=/api/v1/bgtask
└─ send reports                      PRODUCER  messaging.message.id=42
   ├─ evalsha                        CLIENT    (Queue.add)
   ├─ process reports                CONSUMER  attempt=1  ERROR  error.type=TypeError  final_failure=false
   └─ process reports                CONSUMER  attempt=2  OK
```

Y en los logs del worker y de la petición, el mismo `trace_id`:

```json
{"level":30,"msg":"POST / 200","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","trace_flags":"01", "...": "..."}
```

### Solución de problemas

| Síntoma | Causa probable |
| --- | --- |
| No llega nada | `OTEL_ENABLED` no es `true`, o `OTEL_SDK_DISABLED=true`. Con `OTEL_LOG_LEVEL=debug` el SDK muestra qué instrumentaciones aplicó y los errores de exportación. |
| Errores `ECONNREFUSED` al exportar | El Collector no escucha en `OTEL_EXPORTER_OTLP_ENDPOINT`. El puerto OTLP/HTTP es 4318 (no 4317, que es gRPC). La API sigue funcionando; solo se pierde la telemetría. |
| Spans HTTP sin `http.route` o sin spans de Redis | El SDK arrancó tarde: `import './instrumentation'` debe ser la primera línea de `src/app.ts`. Si arrancas otro punto de entrada, usa `node --require ./DeployPackage/instrumentation.js …`. |
| El span `process` está en otro trace | El trabajo no se encoló con `QueueManager.add` (no trae `_otel`), o el productor tenía OTel apagado. |
| Logs sin `trace_id` | El log se escribió fuera de una petición o de un trabajo (arranque, `job stalled`, errores de conexión). Es lo esperado. |
| Grafana no muestra logs | `OTEL_LOGS_EXPORTER` sigue en `none` (el valor por defecto). Con `otlp`, los registros llegan en lotes: espera unos segundos. |
| Demasiadas trazas | Muestreo: `OTEL_TRACES_SAMPLER=parentbased_traceidratio` y `OTEL_TRACES_SAMPLER_ARG=0.1`. |
| Al apagar se pierden spans | El cierre (SIGTERM) espera los trabajos en curso y luego vacía la telemetría hasta 5 s; un apagado forzado (SIGKILL) no da tiempo. |

### Evidencia de validación local

Las siguientes capturas documentan una ejecución local de QueueApi con OpenTelemetry activado. Muestran el flujo HTTP → BullMQ → worker, la exportación de métricas a Prometheus y la inspección de trazas distribuidas en Jaeger.

> Las imágenes deben estar en `docs/observability/images/`. Esta rama incluye los enlaces Markdown; los archivos binarios todavía deben añadirse al repositorio para que GitHub pueda renderizarlos.

#### 1. Métricas de BullMQ en Prometheus

![QueueApi metrics in Prometheus](docs/observability/images/01-prometheus-metrics.webp)

La consulta `queue_api_jobs_completed_total` devuelve una serie para `service_name="queue-api"`, `messaging_system="bullmq"`, `messaging_destination_name="testQueue"` y `messaging_operation_name="process"`, con valor observado de `1`. La consulta `queue_api_jobs_active` muestra `0` después de finalizar el trabajo. Esto demuestra que el SDK exportó métricas por OTLP, el Collector las recibió y Prometheus las expuso para consulta.

#### 2. Encolado de un trabajo desde Postman

![Enqueue job response in Postman](docs/observability/images/02-postman-enqueue-response.webp)

La petición autenticada `POST /api/v1/bgtask` devuelve `200 OK` e incluye el identificador del trabajo (`4`), la cola `testQueue` y el nombre de tarea `sendWelcomeEmail`. El token aparece enmascarado en la captura.

#### 3. Consulta del trabajo completado

![Completed job in Postman](docs/observability/images/03-postman-job-completed.webp)

La consulta del trabajo devuelve `200 OK` y `state: COMPLETED`, con progreso `100` y `attemptsMade: 1`. Esto confirma que BullMQ ejecutó el trabajo y que QueueApi permite consultar su resultado.

#### 4. Estado operativo de los workers

![BullMQ workers status in Postman](docs/observability/images/04-postman-workers-status.webp)

La ruta `GET /admin/workers` responde `200 OK` mediante HTTP Basic Auth. La respuesta muestra la cola `testQueue`, estado `ok`, contadores y workers conectados. La contraseña aparece enmascarada.

#### 5. Búsqueda de trazas en Jaeger

![QueueApi traces in Jaeger](docs/observability/images/05-jaeger-trace-search.webp)

Jaeger identifica el servicio `queue-api` y muestra cuatro trazas en el intervalo capturado. Se observan operaciones HTTP como `POST /api/v1/bgtask` y consultas de estado y administración. Las trazas de creación de trabajos duran aproximadamente 20 segundos, coherentes con la duración simulada por el worker de demostración.

#### 6. Detalle de la traza distribuida

![Distributed trace detail in Jaeger](docs/observability/images/06-jaeger-trace-detail.webp)

El detalle de `POST /api/v1/bgtask` muestra nueve spans y una duración aproximada de `20.04 s`. El árbol presenta el span HTTP de entrada, el handler, el span productor `send testQueue`, operaciones Redis instrumentadas y el span consumidor `process testQueue`. La jerarquía permite inspeccionar el recorrido desde la petición HTTP hasta el procesamiento asíncrono de BullMQ.

#### Resultado observado

| Componente | Evidencia | Resultado |
| --- | --- | --- |
| OpenTelemetry SDK | Métricas y spans de `queue-api` | Generación de telemetría observada |
| OTLP / Collector | Métricas visibles en Prometheus | Pipeline de métricas operativo |
| BullMQ | Trabajo de `testQueue` | `COMPLETED`, progreso `100` |
| Prometheus | `queue_api_jobs_completed_total` | Valor observado: `1` en la serie capturada |
| Jaeger | Traza `POST /api/v1/bgtask` | 9 spans, duración aproximada de `20.04 s` |

**Alcance de la evidencia:** estas capturas corresponden a una validación local de desarrollo. No son una prueba de carga ni una certificación de preparación para producción. Antes de un despliegue real deben revisarse muestreo, cardinalidad, retención, protección de atributos, disponibilidad y seguridad del Collector y de los backends.

## Configuración

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `NODE_ENV` | `prod` | `dev`/`uat` muestran la traza en errores 500. |
| `PORT` | `9091` | Puerto HTTP. |
| `CORS_ORIGINS` | vacío | Orígenes de navegador permitidos, separados por coma. |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | `900000` / `100` | Ventana y límite por cliente. |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_DB` / `REDIS_PASSWORD` | `127.0.0.1` / `6379` / `0` / — | Conexión a Redis. |
| `QUEUE_PREFIX` | `bull` | Prefijo de las claves en Redis. |
| `JOB_ATTEMPTS` / `JOB_BACKOFF_MS` | `3` / `1000` | Intentos y primer retardo del backoff exponencial. |
| `JOB_COMPLETED_RETENTION_SECONDS` / `JOB_FAILED_RETENTION_SECONDS` | 1 día / 7 días | Cuánto se guardan los trabajos terminados. |
| `WORKER_CONCURRENCY` | `8` | Trabajos simultáneos por worker. |
| `JWT_SECRET` / `JWT_SECRET_SERVICES` | — | **Obligatorios y distintos entre sí.** Mínimo 32 bytes con `HS256`, 48 con `HS384` y 64 con `HS512` (RFC 7518). El proceso no arranca si faltan, son cortos o son iguales. Genera uno con `openssl rand -base64 48`. |
| `JWT_ALGORITHM` / `JWT_ALGORITHM_SERVICES` | `HS256` | Algoritmo aceptado: `HS256`, `HS384` o `HS512`. Cualquier otro valor (incluido `none`) impide arrancar. |
| `JWT_ISSUER` / `JWT_ISSUER_SERVICES` | — | Opcional. Si se define, el token debe traer ese `iss`. |
| `JWT_AUDIENCE` / `JWT_AUDIENCE_SERVICES` | — | Opcional. Si se define, el token debe traer ese `aud`. |
| `DASHBOARD_USER` / `DASHBOARD_PASSWORD` | — | Activan el dashboard (contraseña de 12+ caracteres). |
| `DASHBOARD_PATH` | `/admin` | Prefijo de las rutas del dashboard. |
| `DASHBOARD_READ_ONLY` | `true` | `false` permite acciones sobre los trabajos desde la UI. |
| `OTEL_ENABLED` | `false` | Activa OpenTelemetry. Sin esto no se carga el SDK ni se necesita Collector. |
| `OTEL_SERVICE_NAME` | `queue-api` | Nombre del servicio en las trazas y métricas. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` (SDK) | Dirección del Collector. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | `http/protobuf` o `http/json`. `grpc` no está soportado (ver abajo). |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | Credenciales del backend (`clave=valor,…`). Solo como secreto, nunca en archivos del repositorio. |
| `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER` | `otlp` | `otlp`, `console` o `none`. |
| `OTEL_LOGS_EXPORTER` | `none` | `otlp` exporta también los logs de Pino. Con `none` los logs solo van a stdout (con `trace_id`). |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | Muestreo estándar del SDK. |

También se respetan `OTEL_PROPAGATORS` (`tracecontext`, `baggage` o `none`), `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_<SEÑAL>_*`, `OTEL_BSP_*`, `OTEL_METRIC_EXPORT_INTERVAL`/`_TIMEOUT` y `OTEL_LOG_LEVEL` ([especificación](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/)).

El SDK se arma en `src/telemetry/index.ts` con los paquetes base (`sdk-trace`, `sdk-metrics`, `sdk-logs`) en lugar de `@opentelemetry/sdk-node`, que instala siempre los exportadores gRPC y con ellos `@grpc/grpc-js` y `protobufjs` (con una vulnerabilidad reportada por Snyk, CVE-2026-144580, sin versión corregida en la rama 7.x). Por eso OTLP va solo por HTTP: un Collector acepta ambos protocolos, así que en la práctica no se pierde nada. Los propagadores B3 tampoco están incluidos.

## Pruebas

```bash
npm test            # 71 pruebas (node:test + Supertest) contra Redis real
npm run lint
npm run typecheck
```

Las pruebas levantan workers reales y usan un prefijo de Redis distinto por ejecución. Cubren:

- autenticación (401) y validación (400), incluidos nombres de cola, tarea e id fuera de la allowlist, sin repetir el valor en la respuesta
- cola sin worker (404)
- un trabajo que falla dos veces y se completa al tercer intento
- un trabajo que agota sus intentos y queda en `ERROR` con el motivo
- exportación a `.xlsx` (generada sin dependencias externas: XML + zip con `fflate`)
- CORS, cabeceras y rate limiting (429)
- `/health` con Redis caído
- dashboard: credenciales, bloqueo tras intentos fallidos, modo solo lectura y estado de workers (activos, pausados o ausentes)
- OpenTelemetry, con exportadores en memoria (sin Collector): modo apagado, inicio único, spans HTTP con la plantilla de la ruta y sin credenciales, propagación petición → `send` → `process` (también en reintentos), métricas con atributos acotados, `trace_id`/`span_id` en Pino y vaciado de la telemetría al apagar

En GitHub Actions corren con un contenedor de Redis en Node 22 y 24, y otro job construye la imagen Docker. Los workflows tienen token de solo lectura, acciones fijadas por SHA y límite de tiempo; CodeQL analiza el código y los workflows, y Dependabot propone actualizaciones de npm, de las acciones y de la imagen base de Docker (con 7 días de espera para versiones nuevas).

## Licencia

MIT
