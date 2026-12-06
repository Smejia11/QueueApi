import { ConnectionOptions, Job, JobsOptions, Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { AppConfig } from '../config';
import logger from '../logger';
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
  _requestedBy?: string;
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

function publicPayload(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data ?? {}).filter(([key]) => !key.startsWith('_')));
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
      const worker = new Worker(name, processor, {
        connection: this.connection,
        prefix: this.config.queuePrefix,
        concurrency: this.config.jobs.concurrency,
      });
      worker.on('failed', (job, err) =>
        logger.warn(
          { queue: name, jobId: job?.id, attemptsMade: job?.attemptsMade, err },
          'job attempt failed',
        ),
      );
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
    // Metadata goes last so a client can never overwrite it.
    const job = await this.queue(queueName).add(taskName, { ...data, ...meta }, options);
    return this.toResponse(queueName, job);
  }

  async get(queueName: string, id: string): Promise<TaskResponse | null> {
    const queue = this.queue(queueName);
    // State first, job second: if the job finishes in between, the response shows
    // an older state with newer data, never COMPLETED without its result.
    const state = await queue.getJobState(id);
    const job = await queue.getJob(id);
    return job ? this.toResponse(queueName, job, state) : null;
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
      error: job.failedReason || undefined,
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
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
  }

  /** Test helper: removes every job of every queue. */
  async obliterateAll(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.obliterate({ force: true })));
  }
}
