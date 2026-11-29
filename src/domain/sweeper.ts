import { and, eq, isNull, lt } from 'drizzle-orm';
import { callLogs } from '../db/schema.js';
import type { Deps } from '../deps.js';
import { enqueue, Q } from '../queue/queues.js';

export const STUCK_AFTER_MINUTES = 10;

/**
 * Self-healing: a call that never left `initiated` means we lost webhooks (outage, Telnyx incident,
 * transfer command never landed). Close it as `failed` so dashboards and metrics stay truthful.
 */
export async function sweepStuckCalls(deps: Deps): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - STUCK_AFTER_MINUTES * 60_000);
  const swept = await deps.db
    .update(callLogs)
    .set({ status: 'failed', hangupCause: 'sweeper_timeout', endedAt: deps.now(), lastEventAt: deps.now() })
    .where(and(eq(callLogs.status, 'initiated'), isNull(callLogs.endedAt), lt(callLogs.occurredAt, cutoff)))
    .returning({ id: callLogs.id, tenantId: callLogs.tenantId, channel: callLogs.sourceChannel });

  if (swept.length === 0) return 0;
  deps.metrics.stuckCallsReconciled.inc(swept.length);
  for (const c of swept) deps.metrics.calls.inc({ tenant_id: c.tenantId, channel: c.channel, status: 'failed' });
  deps.logger.warn({ count: swept.length }, 'stuck calls reconciled to failed');

  if (deps.config.OPERATOR_ALERT_URL) {
    await enqueue(deps.boss, Q.alerts, {
      target: deps.config.OPERATOR_ALERT_URL,
      alert: {
        kind: 'operator_stuck_calls',
        title: `Calltrack: ${swept.length} stuck call(s) reconciled`,
        lines: [
          `${swept.length} call(s) sat in "initiated" for over ${STUCK_AFTER_MINUTES} minutes and were marked failed.`,
          'Likely cause: missed webhooks or a transfer command that never reached Telnyx. Check /metrics and the DLQ.',
        ],
        data: { callLogIds: swept.map((s) => s.id) },
      },
    });
  }
  return swept.length;
}
