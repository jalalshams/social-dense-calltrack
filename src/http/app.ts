import Fastify, { type FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import { loggerOptions } from '../logger.js';
import { dashboardRoutes } from './dashboard.js';
import { metricsRoutes } from './metrics-route.js';
import { webhookRoutes } from './webhooks.js';

export interface AppState {
  /** Flipped by the shutdown handler so /readyz drains traffic before the process exits. */
  shuttingDown: boolean;
}

export async function buildApp(deps: Deps, state: AppState = { shuttingDown: false }): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.config.NODE_ENV === 'test' ? false : loggerOptions(deps.config.LOG_LEVEL),
    trustProxy: true,
    return503OnClosing: true,
    forceCloseConnections: 'idle',
    requestIdHeader: 'x-request-id',
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    if (state.shuttingDown) return reply.code(503).send({ status: 'shutting_down' });
    try {
      await deps.pool.query('select 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'database_unavailable' });
    }
  });

  await app.register(async (scope) => webhookRoutes(scope, deps));
  await app.register(async (scope) => metricsRoutes(scope, deps));
  await app.register(async (scope) => dashboardRoutes(scope, deps));

  return app;
}
