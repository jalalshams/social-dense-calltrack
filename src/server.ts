import { createDeps } from './bootstrap.js';
import { loadConfig } from './config.js';
import { buildApp, type AppState } from './http/app.js';
import { createLogger } from './logger.js';
import { registerWorkers } from './queue/workers.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const deps = await createDeps(config, { logger });
  const state: AppState = { shuttingDown: false };
  const app = await buildApp(deps, state);

  if (config.WORKERS_ENABLED) await registerWorkers(deps, { pollingIntervalSeconds: 1 });
  await app.listen({ host: config.HOST, port: config.PORT });
  logger.info({ port: config.PORT, workers: config.WORKERS_ENABLED, dryRun: config.TELNYX_DRY_RUN }, 'calltrack started');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    state.shuttingDown = true;
    logger.info({ signal }, 'shutdown: draining');
    const force = setTimeout(() => {
      logger.error('shutdown: timeout exceeded, forcing exit');
      process.exit(1);
    }, config.SHUTDOWN_TIMEOUT_MS);
    force.unref();
    try {
      await app.close(); // stop accepting, drain in-flight requests
      await deps.boss.stop({ graceful: true, timeout: Math.max(1000, config.SHUTDOWN_TIMEOUT_MS - 5000) }); // let workers finish
      await deps.pool.end();
      logger.info('shutdown: clean');
      process.exit(0);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'shutdown: error');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ reason: reason instanceof Error ? reason.message : String(reason) }, 'unhandled rejection');
  });
}

main().catch((err: unknown) => {
  // Config errors list variable names only, never values.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
