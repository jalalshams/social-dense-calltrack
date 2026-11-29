import type { JobWithMetadata } from 'pg-boss';
import type { Deps } from '../deps.js';
import { runTenantAudit, runWeeklyAudit } from '../domain/audit.js';
import { executeCallCommand } from '../domain/commands.js';
import { processTelnyxEvent } from '../domain/events.js';
import { sendMissedCallSms, sendSystemSms } from '../domain/sms.js';
import { sweepStuckCalls } from '../domain/sweeper.js';
import { ensureQueues, Q, type JobPayloads, type QueueName } from './queues.js';

export const SCHEDULES = {
  stuckCallSweep: '*/5 * * * *',
  weeklyAudit: '0 0 * * 0',
} as const;

export interface WorkerOptions {
  pollingIntervalSeconds?: number;
}

/**
 * Registers every worker. Each handler processes one job at a time (batchSize 1) so one poison
 * job cannot fail its neighbours; parallelism comes from localConcurrency.
 */
export async function registerWorkers(deps: Deps, opts: WorkerOptions = {}): Promise<void> {
  const { boss } = deps;
  await ensureQueues(boss);
  const polling = { pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2, notifyPollingIntervalSeconds: 10 };

  const work = async <N extends QueueName>(
    name: N,
    concurrency: number,
    handler: (data: JobPayloads[N], job: JobWithMetadata<JobPayloads[N]>) => Promise<unknown>,
  ) => {
    const options = { ...polling, batchSize: 1, localConcurrency: concurrency, includeMetadata: true } as const;
    await boss.work<JobPayloads[N], unknown, typeof options>(
      name,
      options,
      async (jobs: JobWithMetadata<JobPayloads[N]>[]) => {
        for (const job of jobs) {
          try {
            await handler(job.data, job);
          } catch (err) {
            deps.logger.error(
              { queue: name, jobId: job.id, retryCount: job.retryCount, retryLimit: job.retryLimit, err: errSummary(err) },
              'job failed',
            );
            throw err;
          }
        }
      },
    );
  };

  await work(Q.telnyxEvents, 4, (d) => processTelnyxEvent(deps, d.event, d.deferrals ?? 0));
  await work(Q.callCommands, 4, (d) => executeCallCommand(deps, d));
  await work(Q.missedCallSms, 2, (d, job) => sendMissedCallSms(deps, d, { isFinalAttempt: job.retryCount >= job.retryLimit }));
  await work(Q.systemSms, 2, (d) => sendSystemSms(deps, d));
  await work(Q.alerts, 2, (d) => deps.alerts.send(d.target, d.alert));
  await work(Q.stuckCallSweep, 1, () => sweepStuckCalls(deps));
  await work(Q.weeklyAudit, 1, () => runWeeklyAudit(deps));
  await work(Q.tenantAudit, 1, (d) => runTenantAudit(deps, d.tenantId, new Date(d.periodEnd)));
  await work(Q.deadLetter, 1, (d, job) => handleDeadLetter(deps, d, job.sourceName ?? 'unknown'));

  await boss.schedule(Q.stuckCallSweep, SCHEDULES.stuckCallSweep, {}, { tz: 'UTC' });
  await boss.schedule(Q.weeklyAudit, SCHEDULES.weeklyAudit, {}, { tz: 'UTC' });
}

/**
 * A job exhausted its retries. Count it and page the operator directly (not via the alerts queue,
 * so a broken alert target can never loop back into the DLQ).
 */
export async function handleDeadLetter(deps: Deps, data: Record<string, unknown>, sourceQueue: string): Promise<void> {
  deps.metrics.dlqJobs.inc({ queue: sourceQueue });
  deps.logger.error({ sourceQueue }, 'job dead-lettered after exhausting retries');
  if (!deps.config.OPERATOR_ALERT_URL) return;
  try {
    await deps.alerts.send(deps.config.OPERATOR_ALERT_URL, {
      kind: 'operator_dlq',
      title: `Calltrack DLQ: job from "${sourceQueue}" exhausted retries`,
      lines: [
        `A ${sourceQueue} job failed every retry and was dead-lettered.`,
        sourceQueue === Q.missedCallSms ? 'A missed caller may not have received their text-back.' : 'Inspect logs and the pgboss.job table.',
      ],
      data: { sourceQueue, keys: Object.keys(data) },
    });
  } catch (err) {
    deps.logger.error({ err: errSummary(err) }, 'operator DLQ alert failed');
  }
}

function errSummary(err: unknown) {
  return err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) };
}
