import { ConnectionOptions, Job, JobsOptions, Queue, Worker } from 'bullmq';
import { hostname } from 'os';
import { setTimeout as sleep } from 'timers/promises';
import type { Redis } from 'ioredis';
import { AppConfig } from '../config';
import logger from '../logger';
import { TRACE_CONTEXT_KEY, traceEnqueue, traceProcessor, withJobContext } from '../telemetry/bullmq';
import { Processor } from './processors';

export enum StatesBgTask {
  STARTED = 'STARTED',
  PROCESSED = 'PROCESSED',
  DELAYED = 'DELAYED',
  COMPLETED = 'COMPLETED',
  ERROR = 'ERROR',
}

export interface TaskResponse {
  id?: string;
  queue: string;
  taskName: string;
  state: StatesBgTask;
  payload: Record<string, unknown>;
  progress?: number | object | string | boolean;
  attemptsMade: number;
  error?: string;
  data: unknown;
}

/** Server-side metadata stored with the job; keys starting with "_" are reserved and never returned. */
export interface TaskMeta {
  _ip: string;
  /** The token's `sub`. */
  _requestedBy: string;
  /** `<token type>:<sub>`: only this client can read the job. */
  _owner: string;
}

export interface QueueStatus {
  name: string;
  paused: boolean;
  /** Workers connected to Redis for this queue, from every instance of the API. */
  workers: { name: string; address?: string; idleSeconds?: number; ageSeconds?: number }[];
  counts: Record<string, number>;
  status: 'ok' | 'paused' | 'no-workers';
}

export interface WorkersStatus {
  status: 'ok' | 'degraded';
  /** Workers started by this process. */
  local: { queue: string; running: boolean; paused: boolean; concurrency: number }[];
  queues: QueueStatus[];
}

export interface TaskOptions {
  delay?: number;
  priority?: number;
}

const STATES: Record<string, StatesBgTask> = {
  waiting: StatesBgTask.STARTED,
  prioritized: StatesBgTask.STARTED,
  'waiting-children': StatesBgTask.STARTED,
  active: StatesBgTask.PROCESSED,
  // A failed attempt that will be retried waits in "delayed" until its backoff expires.
  delayed: StatesBgTask.DELAYED,
  completed: StatesBgTask.COMPLETED,
  failed: StatesBgTask.ERROR,
};

/** What a client sees when its job failed; the cause is only in the logs. */
export const FAILED_MESSAGE = 'The job failed. Quote the job id to the operators for details.';

function publicPayload(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data ?? {}).filter(([key]) => !key.startsWith('_')));
}

function durationMs(job: Job): number | undefined {
  return job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : undefined;
}

/**
 * Owns one Queue per registered processor, its Worker, and their Redis connections.
 * Queues are created once and reused, not per request.
 */
export class QueueManager {
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  private readonly connection: ConnectionOptions;

  constructor(
    private readonly config: AppConfig,
    private readonly processors: Record<string, Processor>,
  ) {
    // BullMQ needs maxRetriesPerRequest: null so blocking commands survive reconnections.
    this.connection = { ...config.redis, maxRetriesPerRequest: null };
    const { attempts, backoffMs, completedRetentionSeconds, failedRetentionSeconds } = config.jobs;
    const defaultJobOptions: JobsOptions = {
      attempts,
      backoff: { type: 'exponential', delay: backoffMs },
      removeOnComplete: { age: completedRetentionSeconds },
      removeOnFail: { age: failedRetentionSeconds },
    };
    for (const name of Object.keys(processors)) {
      const queue = new Queue(name, {
        connection: this.connection,
        prefix: config.queuePrefix,
        defaultJobOptions,
      });
      // Without a listener a Redis outage surfaces as an unhandled rejection and kills the process.
      queue.on('error', (err) => logger.error({ queue: name, err }, 'queue error'));
      this.queues.set(name, queue);
    }
  }

  startWorkers(): void {
    for (const [name, processor] of Object.entries(this.processors)) {
      const worker = new Worker(name, traceProcessor(name, processor), {
        connection: this.connection,
        prefix: this.config.queuePrefix,
        concurrency: this.config.jobs.concurrency,
        // Shown by queue.getWorkers() and in the dashboard.
        name: `${hostname()}-${process.pid}`,
      });
      // Identifiers and timings only: the job's data and result belong to the client.
      worker.on('active', (job) =>
        withJobContext(job, () =>
          logger.info(
            { queue: name, jobId: job.id, jobName: job.name, attempt: job.attemptsMade + 1 },
            'job started',
          ),
        ),
      );
      worker.on('completed', (job) =>
        withJobContext(job, () =>
          logger.info(
            { queue: name, jobId: job.id, jobName: job.name, durationMs: durationMs(job) },
            'job completed',
          ),
        ),
      );
      worker.on('failed', (job, err) =>
        withJobContext(job, () =>
          logger.warn(
            {
              queue: name,
              jobId: job?.id,
              jobName: job?.name,
              attemptsMade: job?.attemptsMade,
              // finishedOn is only set once no retry is left.
              finalFailure: job?.finishedOn !== undefined,
              err,
            },
            'job attempt failed',
          ),
        ),
      );
      worker.on('stalled', (jobId) => logger.warn({ queue: name, jobId }, 'job stalled'));
      worker.on('error', (err) => logger.error({ queue: name, err }, 'worker error'));
      this.workers.push(worker);
    }
  }

  has(queue: string): boolean {
    return this.queues.has(queue);
  }

  queueNames(): string[] {
    return [...this.queues.keys()];
  }

  private queue(name: string): Queue {
    const queue = this.queues.get(name);
    if (!queue) throw new Error(`Queue ${name} is not registered`);
    return queue;
  }

  async add(
    queueName: string,
    taskName: string,
    data: Record<string, unknown>,
    meta: TaskMeta,
    options: TaskOptions = {},
  ): Promise<TaskResponse> {
    const queue = this.queue(queueName);
    // Metadata goes last so a client can never overwrite it. The trace context
    // (empty when telemetry is off) lets the worker continue this request's trace.
    const job = await traceEnqueue(queueName, taskName, (carrier) =>
      queue.add(taskName, { ...data, ...meta, [TRACE_CONTEXT_KEY]: carrier }, options),
    );
    logger.info({ queue: queueName, jobId: job.id, jobName: taskName }, 'job enqueued');
    return this.toResponse(queueName, job);
  }

  /**
   * The job, or null when it does not exist or belongs to another client: both look
   * the same to the caller, so a client cannot learn which job ids exist.
   */
  async get(queueName: string, id: string, owner: string): Promise<TaskResponse | null> {
    const queue = this.queue(queueName);
    // State first, job second: if the job finishes in between, the response shows
    // an older state with newer data, never COMPLETED without its result.
    const state = await queue.getJobState(id);
    const job = await queue.getJob(id);
    if (!job || job.data?._owner !== owner) return null;
    return this.toResponse(queueName, job, state);
  }

  private async toResponse(queueName: string, job: Job, rawState?: string): Promise<TaskResponse> {
    const state = STATES[rawState ?? (await job.getState())] ?? StatesBgTask.STARTED;
    return {
      id: job.id,
      queue: queueName,
      taskName: job.name,
      state,
      payload: publicPayload(job.data),
      progress: job.progress,
      attemptsMade: job.attemptsMade,
      // The reason can contain internal details (paths, queries, other systems' data):
      // clients get a generic message; the worker logs the real error ("job attempt failed").
      error: job.failedReason ? FAILED_MESSAGE : undefined,
      data: job.returnvalue ?? null,
    };
  }

  /**
   * Readiness: Redis answers within timeoutMs. The timeout matters: with
   * maxRetriesPerRequest: null a command waits for Redis forever.
   */
  async ping(timeoutMs = 1000): Promise<boolean> {
    const [first] = this.queues.values();
    if (!first) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const ping = first.client
      .then((client) => (client as unknown as Redis).ping())
      .then((reply) => reply === 'PONG')
      .catch(() => false);
    try {
      return await Promise.race([ping, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits for running jobs to finish, then closes every connection. */
  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
    await Promise.all(
      [...this.queues.values()].map(async (queue) => {
        // Closing a connection that is still initializing makes BullMQ reject
        // later with "Connection is closed"; give it up to 1 s to become ready.
        await Promise.race([
          queue.waitUntilReady().catch(() => undefined),
          sleep(1000, undefined, { ref: false }),
        ]);
        await queue.close();
      }),
    );
  }

  /** The BullMQ queues, for the dashboard. */
  queueList(): Queue[] {
    return [...this.queues.values()];
  }

  /** What each queue has pending and which workers are consuming it right now. */
  async workersStatus(): Promise<WorkersStatus> {
    const queues = await Promise.all(
      this.queueList().map(async (queue): Promise<QueueStatus> => {
        const [paused, workers, counts] = await Promise.all([
          queue.isPaused(),
          queue.getWorkers(),
          queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized', 'completed', 'failed', 'paused'),
        ]);
        const toNumber = (value?: string) => (value === undefined ? undefined : Number(value));
        return {
          name: queue.name,
          paused,
          workers: workers.map((w) => ({
            // rawname is "<prefix>:<base64 queue>:w:<worker name>"; keep the readable part.
            name: (w.rawname ?? w.name).split(':w:').pop() ?? w.name,
            address: w.addr,
            idleSeconds: toNumber(w.idle),
            ageSeconds: toNumber(w.age),
          })),
          counts,
          status: paused ? 'paused' : workers.length ? 'ok' : 'no-workers',
        };
      }),
    );
    return {
      status: queues.every((queue) => queue.status === 'ok') ? 'ok' : 'degraded',
      local: this.workers.map((worker) => ({
        queue: worker.name,
        running: worker.isRunning(),
        paused: worker.isPaused(),
        concurrency: worker.concurrency,
      })),
      queues,
    };
  }

  /** Test helper: removes every job of every queue. */
  async obliterateAll(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.obliterate({ force: true })));
  }
}
