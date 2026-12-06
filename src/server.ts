import boom from '@hapi/boom';
import compression from 'compression';
import cors, { CorsOptions } from 'cors';
import express from 'express';
import helmet from 'helmet';
import responseTime from 'response-time';
import { createPassport, TYPES } from './auth';
import { AppConfig } from './config';
import {
  authenticate,
  createErrorHandler,
  createRateLimiter,
  helmetOptions,
  loggerMiddleware,
  notFoundHandler,
  validatePermisionPolicy,
} from './middlewares';
import { QueueManager } from './queues/queue-manager';
import { bgTaskRouter } from './routes/bgTask.route';
import { dashboardRouter } from './routes/dashboard.route';

function corsOptions(allowed: string[]): CorsOptions {
  return {
    origin(origin, callback) {
      if (!origin || allowed.includes(origin)) callback(null, true);
      else callback(boom.forbidden('Origin not allowed'));
    },
  };
}

/** Builds the HTTP app without listening, so tests drive it in-process. */
export function createApp(config: AppConfig, manager: QueueManager): express.Application {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    loggerMiddleware(),
    responseTime(),
    helmet(helmetOptions),
    validatePermisionPolicy,
    cors(corsOptions(config.corsOrigins)),
    compression({ threshold: 100 * 1000 }),
    express.json({ limit: '100kb' }),
  );

  app.get('/', (_req, res) => {
    res.send('Server On');
  });
  // Readiness probe: 503 while Redis is unreachable.
  app.get('/health', async (_req, res) => {
    const redis = await manager.ping();
    res.status(redis ? 200 : 503).json({ status: redis ? 'ok' : 'unavailable', redis });
  });

  const passport = createPassport(config);
  app.use('/api/v1', createRateLimiter(config), authenticate(passport, [TYPES.JWT, TYPES.JWT_EXTERNAL]));
  app.use('/api/v1/bgtask', bgTaskRouter(manager));

  if (config.dashboard) app.use(config.dashboard.path, dashboardRouter(config.dashboard, manager));

  // Error handlers go after every route, or Express never reaches them.
  app.use(notFoundHandler);
  app.use(createErrorHandler(config));
  return app;
}
