## Evidencia de validación de OpenTelemetry

Esta sección documenta una prueba local de la integración de OpenTelemetry en QueueApi. Las capturas muestran la generación de un trabajo por HTTP, su procesamiento con BullMQ, la exposición de métricas a Prometheus y la visualización de trazas distribuidas en Jaeger.

### 1. Métricas de BullMQ en Prometheus

![Métricas de QueueApi en Prometheus](docs/observability/images/01-prometheus-metrics.webp)

La consulta `queue_api_jobs_completed_total` devuelve una serie con valor `1` para `service_name="queue-api"`, `messaging_system="bullmq"`, `messaging_destination_name="testQueue"` y `messaging_operation_name="process"`. La métrica `queue_api_jobs_active` aparece en `0` después del procesamiento. Esto demuestra que el SDK exportó las métricas por OTLP, el Collector las recibió y Prometheus las expuso para consulta.

### 2. Encolado de un trabajo desde Postman

![Encolado de un trabajo desde Postman](docs/observability/images/02-postman-enqueue-response.webp)

La solicitud `POST /api/v1/bgtask` usa autenticación Bearer y devuelve `200 OK` junto con el identificador del trabajo y la cola `testQueue`. La respuesta inicial muestra el trabajo aceptado por la API y el estado de procesamiento observado en esa captura. La credencial aparece enmascarada.

### 3. Consulta del trabajo completado

![Trabajo completado en Postman](docs/observability/images/03-postman-job-completed.webp)

La consulta del recurso del trabajo devuelve `200 OK` y `state: COMPLETED`, con `progress: 100` y `attemptsMade: 1`. Esto confirma que el worker de BullMQ ejecutó el trabajo y que la API permite consultar su resultado.

### 4. Estado operativo de los workers

![Estado de los workers en Postman](docs/observability/images/04-postman-workers-status.webp)

La ruta `GET /admin/workers` devuelve `200 OK` mediante HTTP Basic Auth. La respuesta muestra la cola `testQueue`, el estado `ok`, los contadores de trabajos y la disponibilidad del worker. La contraseña está enmascarada en la captura.

### 5. Búsqueda de trazas en Jaeger

![Búsqueda de trazas en Jaeger](docs/observability/images/05-jaeger-trace-search.webp)

Jaeger encuentra el servicio `queue-api` y muestra cuatro trazas capturadas. Entre las operaciones visibles aparece `POST /api/v1/bgtask`, además de consultas de estado y administración de workers. La traza de encolado tiene una duración cercana a 20 segundos, consistente con el tiempo simulado por el worker de demostración.

### 6. Detalle de una traza distribuida

![Detalle de la traza en Jaeger](docs/observability/images/06-jaeger-trace-detail.webp)

El detalle de `POST /api/v1/bgtask` muestra nueve spans y una duración aproximada de `20.04 s`. En el árbol se observa el span HTTP de entrada, el handler, el span productor `send testQueue`, las operaciones Redis instrumentadas y el span consumidor `process testQueue`. La relación jerárquica confirma que el contexto de traza propagado con el trabajo BullMQ permite seguir el recorrido desde la petición HTTP hasta el procesamiento asíncrono.

### Resultado de la prueba

| Componente | Evidencia | Resultado observado |
| --- | --- | --- |
| OpenTelemetry SDK | Métricas y spans de `queue-api` | Generación de telemetría confirmada |
| OTLP / Collector | Serie recibida y exportada a Prometheus | Pipeline de métricas operativo |
| BullMQ | Trabajo `testQueue` | `COMPLETED`, progreso `100` |
| Prometheus | `queue_api_jobs_completed_total` | Valor observado: `1` en la serie capturada |
| Jaeger | Traza `POST /api/v1/bgtask` | 9 spans, duración aproximada de `20.04 s` |

**Alcance:** estas capturas documentan una validación local de desarrollo. No constituyen por sí solas una prueba de carga ni una certificación de preparación para producción. La configuración, cardinalidad, retención, muestreo, seguridad y disponibilidad del Collector y de los backends deben revisarse antes de desplegar en producción.
