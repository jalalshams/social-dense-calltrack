import { PgBoss, type Db as BossDb, type Queue, type SendOptions } from 'pg-boss';
import type { Alert } from '../lib/alerts.js';
import type { TelnyxEvent } from '../telnyx-events.js';

export const Q = {
  telnyxEvents: 'telnyx-events',
  callCommands: 'call-commands',
  missedCallSms: 'missed-call-sms',
  systemSms: 'system-sms',
  alerts: 'alerts',
  stuckCallSweep: 'stuck-call-sweep',
  weeklyAudit: 'weekly-audit',
  tenantAudit: 'tenant-audit',
  deadLetter: 'dead-letter',
} as const;

export type QueueName = (typeof Q)[keyof typeof Q];

export type CallCommandJob =
  | {
      kind: 'transfer';
      callControlId: string;
      commandId: string;
      to: string;
      from: string;
      timeoutSecs: number;
      clientState: string;
      targetLegClientState: string;
    }
  | { kind: 'hangup'; callControlId: string; commandId: string; reason: string };

export interface JobPayloads {
  [Q.telnyxEvents]: { event: TelnyxEvent; deferrals?: number };
  [Q.callCommands]: CallCommandJob;
  [Q.missedCallSms]: { callLogId: string };
  [Q.systemSms]: { tenantId: string; to: string; from: string; body: string; inboundMessageId: string; keyword: string };
  [Q.alerts]: { target: string; alert: Alert };
  [Q.stuckCallSweep]: Record<string, never>;
  [Q.weeklyAudit]: Record<string, never>;
  [Q.tenantAudit]: { tenantId: string; periodEnd: string };
  [Q.deadLetter]: Record<string, unknown>;
}

/**
 * Retry policy per queue. Everything except the DLQ itself dead-letters into Q.deadLetter,
 * whose worker raises an operator alert and bumps dlq_jobs_total{queue}.
 */
const QUEUE_CONFIG: Record<QueueName, Omit<Queue, 'name'>> = {
  [Q.telnyxEvents]: { retryLimit: 6, retryDelay: 1, retryBackoff: true, retryDelayMax: 60, deleteAfterSeconds: 86_400, notify: true },
  // Latency-critical: a caller is listening to ringback while this runs.
  [Q.callCommands]: { retryLimit: 4, retryDelay: 1, retryBackoff: true, retryDelayMax: 5, expireInSeconds: 30, notify: true },
  [Q.missedCallSms]: { retryLimit: 5, retryDelay: 5, retryBackoff: true, retryDelayMax: 300, notify: true },
  [Q.systemSms]: { retryLimit: 5, retryDelay: 5, retryBackoff: true, retryDelayMax: 300, notify: true },
  [Q.alerts]: { retryLimit: 6, retryDelay: 10, retryBackoff: true, retryDelayMax: 900 },
  [Q.stuckCallSweep]: { retryLimit: 2, retryDelay: 30, policy: 'singleton' },
  [Q.weeklyAudit]: { retryLimit: 3, retryDelay: 300 },
  [Q.tenantAudit]: { retryLimit: 3, retryDelay: 120 },
  [Q.deadLetter]: { retryLimit: 3, retryDelay: 30, retentionSeconds: 30 * 86_400 },
};

export function createBoss(connectionString: string, schema = 'pgboss'): PgBoss {
  return new PgBoss({ connectionString, schema, useListenNotify: true, max: 5 });
}

export async function ensureQueues(boss: PgBoss): Promise<void> {
  // DLQ first: other queues reference it.
  await boss.createQueue(Q.deadLetter, QUEUE_CONFIG[Q.deadLetter]);
  for (const name of Object.values(Q)) {
    if (name === Q.deadLetter) continue;
    await boss.createQueue(name, { ...QUEUE_CONFIG[name], deadLetter: Q.deadLetter });
  }
}

/** Typed send. Pass `db` (from withTx) to make the enqueue part of the caller's transaction. */
export async function enqueue<N extends QueueName>(
  boss: PgBoss,
  name: N,
  data: JobPayloads[N],
  options: SendOptions & { db?: BossDb } = {},
): Promise<string | null> {
  return boss.send(name, data as object, options);
}
