import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import express from 'express';
import { DashboardConfig } from '../config';
import { basicAuth } from '../middlewares/basic-auth.middleware';
import { QueueManager } from '../queues/queue-manager';

/**
 * Operators' area, behind HTTP Basic auth:
 *   GET {path}/queues   bull-board UI (read-only unless DASHBOARD_READ_ONLY=false)
 *   GET {path}/workers  JSON: connected workers and job counts per queue; 503 if degraded
 */
export function dashboardRouter(config: DashboardConfig, manager: QueueManager) {
  const router = express.Router();
  router.use(...basicAuth(config.user, config.password));

  router.get('/workers', async (_req, res, next) => {
    try {
      const status = await manager.workersStatus();
      res.status(status.status === 'ok' ? 200 : 503).json(status);
    } catch (error) {
      next(error);
    }
  });

  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(`${config.path}/queues`);
  createBullBoard({
    queues: manager
      .queueList()
      .map(
        (queue) =>
          new BullMQAdapter(queue, { readOnlyMode: config.readOnly, allowRetries: !config.readOnly }),
      ),
    serverAdapter,
    options: { uiConfig: { boardTitle: 'Queue API' } },
  });
  router.use('/queues', serverAdapter.getRouter());

  return router;
}
