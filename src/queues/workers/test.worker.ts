import { Job } from 'bullmq';
import { setTimeout as sleep } from 'timers/promises';

/** Demo worker: simulates 20 s of work and reports progress. */
export default async function testWorker(job: Job) {
  await job.updateProgress(1);
  await sleep(20_000);
  await job.updateProgress(100);
  return { error: false, result: 'completado' };
}
