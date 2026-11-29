import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import { extractToken, safeEqual } from './auth.js';

/** GET /metrics — Prometheus exposition. Bearer-protected when METRICS_TOKEN is set (it should be in prod). */
export async function metricsRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  app.get('/metrics', async (req, reply) => {
    const required = deps.config.METRICS_TOKEN;
    if (required) {
      const token = extractToken(req.headers.authorization);
      if (!token || !safeEqual(token, required)) return reply.code(401).send('unauthorized');
    }
    return reply
      .header('content-type', deps.metrics.registry.contentType)
      .header('cache-control', 'no-store')
      .send(await deps.metrics.registry.metrics());
  });
}
