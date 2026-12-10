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

## Pruebas

```bash
npm test            # 53 pruebas (node:test + Supertest) contra Redis real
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

En GitHub Actions corren con un contenedor de Redis en Node 22 y 24, y otro job construye la imagen Docker. Los workflows tienen token de solo lectura, acciones fijadas por SHA y límite de tiempo; CodeQL analiza el código y los workflows, y Dependabot propone actualizaciones de npm, de las acciones y de la imagen base de Docker (con 7 días de espera para versiones nuevas).

## Licencia

MIT
