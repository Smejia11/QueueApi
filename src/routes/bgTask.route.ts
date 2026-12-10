import boom from '@hapi/boom';
import express, { Request } from 'express';
import type { AuthUser } from '../auth/strategies/jwt.strategy';
import { QueueManager, StatesBgTask, TaskOptions } from '../queues/queue-manager';
import { createTaskSchema, taskParamsSchema } from './validations';
import { buildXlsx } from './xlsx';

function requireQueue(manager: QueueManager, queue: string) {
  if (!manager.has(queue))
    // The names of the other queues are not listed: they are internal.
    throw boom.notFound(`Queue ${queue} has no worker`);
}

async function findTask(manager: QueueManager, req: Request) {
  const { id, queue } = await taskParamsSchema.validateAsync(req.params);
  requireQueue(manager, queue);
  const task = await manager.get(queue, id, (req.user as AuthUser).owner);
  if (!task) throw boom.notFound(`Job ${id} not found in queue ${queue}`);
  return task;
}

// Express 5 passes a rejected promise from an async handler to the error middleware,
// so the handlers below need no wrapper.
export function bgTaskRouter(manager: QueueManager) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    // Express 5 leaves req.body undefined when the request has no JSON body; validate it as {}
    // so a missing body is a 400 listing the required fields, as before, not a 500.
    const { queue, taskName, data, options } = await createTaskSchema.validateAsync(req.body ?? {}, {
      abortEarly: false,
    });
    requireQueue(manager, queue);
    const { sub, owner } = req.user as AuthUser;
    const task = await manager.add(
      queue,
      taskName,
      data,
      { _ip: req.ip ?? 'unknown', _requestedBy: sub, _owner: owner },
      options as TaskOptions,
    );
    res.json(task);
  });

  router.get('/:id/:queue/:taskName', async (req, res) => {
    res.json(await findTask(manager, req));
  });

  /** Downloads the job result as .xlsx; expects the worker to return { data: rows[][] }. */
  router.get('/excel/:id/:queue/:taskName', async (req, res) => {
    const task = await findTask(manager, req);
    if (task.state !== StatesBgTask.COMPLETED) return void res.json(task);

    const rows = (task.data as { data?: unknown } | null)?.data;
    if (!Array.isArray(rows) || !rows.every(Array.isArray))
      throw boom.badData('The job result has no tabular data (expected { data: rows[][] })');

    const file = buildXlsx(rows);
    res.setHeader('Content-Disposition', 'attachment; filename=reporte.xlsx');
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(file);
  });

  return router;
}
