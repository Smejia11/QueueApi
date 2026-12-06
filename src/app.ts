import { loadConfig } from './config';
import logger from './logger';
import { processors } from './queues/processors';
import { QueueManager } from './queues/queue-manager';
import { createApp } from './server';

const config = loadConfig();
const manager = new QueueManager(config, processors);
manager.startWorkers();

const server = createApp(config, manager).listen(config.port, () => {
  logger.info(
    `queue api (${config.env}) listening on port ${config.port}; queues: ${manager.queueNames().join(', ')}`,
  );
});

let closing = false;
/** Stops taking requests, lets running jobs finish, closes Redis, then exits. */
async function shutdown(code: number) {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(code), 30_000).unref();
  server.close();
  await manager.close().catch((err) => logger.error({ err }, 'error while closing queues'));
  process.exit(code);
}

process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception, shutting down');
  void shutdown(1);
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled rejection, shutting down');
  void shutdown(1);
});
