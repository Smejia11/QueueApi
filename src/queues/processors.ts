import { Job } from 'bullmq';
import testWorker from './workers/test.worker';

export type Processor = (job: Job) => Promise<unknown>;

/**
 * One entry per queue: the API only accepts jobs for queues listed here, so a
 * job can never wait forever in a queue nobody consumes.
 */
export const processors: Record<string, Processor> = {
  testQueue: testWorker,
};
