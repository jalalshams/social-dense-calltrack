import type { FastifyInstance } from 'fastify';
import { withTx } from '../db/client.js';
import { processedWebhooks } from '../db/schema.js';
import type { Deps } from '../deps.js';
import { verifyTelnyxSignature } from '../lib/telnyx-signature.js';
import { eventTypeLabel } from '../metrics.js';
import { enqueue, Q } from '../queue/queues.js';
import { telnyxEnvelopeSchema } from '../telnyx-events.js';

/**
 * POST /webhooks/telnyx — the hot path. Budget: < 150 ms.
 *   1. Verify Ed25519 over the raw bytes (before any JSON parsing).
 *   2. Validate the envelope with Zod.
 *   3. In ONE transaction: insert data.id into processed_webhooks (dedupe) + enqueue the job.
 *   4. 200 OK. All business logic runs in workers.
 */
export async function webhookRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  // Encapsulated: this plugin's JSON parser keeps the raw Buffer; the rest of the app is unaffected.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/webhooks/telnyx', async (req, reply) => {
    const stop = deps.metrics.webhookDuration.startTimer();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    const sig = verifyTelnyxSignature({
      rawBody: raw,
      signature: req.headers['telnyx-signature-ed25519'],
      timestamp: req.headers['telnyx-timestamp'],
      publicKey: deps.telnyxPublicKey,
      toleranceSec: deps.config.WEBHOOK_TOLERANCE_SEC,
      nowMs: deps.now().getTime(),
    });
    if (!sig.ok) {
      deps.metrics.webhookRequests.inc({ event_type: 'unknown', status: 'invalid_signature' });
      req.log.warn({ reason: sig.reason }, 'webhook rejected: signature');
      stop({ event_type: 'unknown' });
      return reply.code(401).send({ error: 'invalid_signature' });
    }

    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      deps.metrics.webhookRequests.inc({ event_type: 'unknown', status: 'invalid_payload' });
      stop({ event_type: 'unknown' });
      return reply.code(400).send({ error: 'invalid_json' });
    }
    const parsed = telnyxEnvelopeSchema.safeParse(json);
    if (!parsed.success) {
      deps.metrics.webhookRequests.inc({ event_type: 'unknown', status: 'invalid_payload' });
      req.log.warn({ issues: parsed.error.issues.map((i) => i.path.join('.')) }, 'webhook rejected: schema');
      stop({ event_type: 'unknown' });
      return reply.code(400).send({ error: 'invalid_payload' });
    }

    const event = parsed.data.data;
    const label = eventTypeLabel(event.event_type);
    const fresh = await withTx(deps.pool, async (tx) => {
      const inserted = await tx.db
        .insert(processedWebhooks)
        .values({ eventId: event.id, eventType: event.event_type, occurredAt: new Date(event.occurred_at) })
        .onConflictDoNothing({ target: processedWebhooks.eventId })
        .returning({ id: processedWebhooks.eventId });
      if (!inserted[0]) return false;
      await enqueue(deps.boss, Q.telnyxEvents, { event }, { db: tx.boss });
      return true;
    });

    deps.metrics.webhookRequests.inc({ event_type: label, status: fresh ? 'accepted' : 'duplicate' });
    stop({ event_type: label });
    return reply.code(200).send({ status: fresh ? 'accepted' : 'duplicate' });
  });
}
