import boom from '@hapi/boom';
import ExcelJS from 'exceljs';
import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import { QueueManager, StatesBgTask, TaskOptions } from '../queues/queue-manager';
import { createTaskSchema, taskParamsSchema } from './validations';

const asyncHandler =
  (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) =>
    handler(req, res).catch(next);

function requireQueue(manager: QueueManager, queue: string) {
  if (!manager.has(queue))
    throw boom.notFound(`Queue ${queue} has no worker. Available: ${manager.queueNames().join(', ')}`);
}

async function findTask(manager: QueueManager, req: Request) {
  const { id, queue } = await taskParamsSchema.validateAsync(req.params);
  requireQueue(manager, queue);
  const task = await manager.get(queue, id);
  if (!task) throw boom.notFound(`Job ${id} not found in queue ${queue}`);
  return task;
}

export function bgTaskRouter(manager: QueueManager) {
  const router = express.Router();

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const { queue, taskName, data, options } = await createTaskSchema.validateAsync(req.body, {
        abortEarly: false,
      });
      requireQueue(manager, queue);
      const requestedBy = (req.user as { sub?: unknown } | undefined)?.sub;
      const task = await manager.add(
        queue,
        taskName,
        data,
        {
          _ip: req.ip ?? 'unknown',
          ...(typeof requestedBy === 'string' ? { _requestedBy: requestedBy } : {}),
        },
        options as TaskOptions,
      );
      res.json(task);
    }),
  );

  router.get(
    '/:id/:queue/:taskName',
    asyncHandler(async (req, res) => {
      res.json(await findTask(manager, req));
    }),
  );

  /** Downloads the job result as .xlsx; expects the worker to return { data: rows[][] }. */
  router.get(
    '/excel/:id/:queue/:taskName',
    asyncHandler(async (req, res) => {
      const task = await findTask(manager, req);
      if (task.state !== StatesBgTask.COMPLETED) return void res.json(task);

      const rows = (task.data as { data?: unknown } | null)?.data;
      if (!Array.isArray(rows) || !rows.every(Array.isArray))
        throw boom.badData('The job result has no tabular data (expected { data: rows[][] })');

      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet('Sheet 1').addRows(rows);
      const file = await workbook.xlsx.writeBuffer();
      res.setHeader('Content-Disposition', 'attachment; filename=reporte.xlsx');
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(Buffer.from(file));
    }),
  );

  return router;
}
