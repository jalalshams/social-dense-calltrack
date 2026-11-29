import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepStuckCalls } from '../src/domain/sweeper.js';
import { enqueue, Q } from '../src/queue/queues.js';
import { CallSim, OPERATOR_URL, createHarness, metricValue, seedTenant, type Harness } from './harness.js';

describe('self-healing', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  async function insertCall(trackingId: string, tenantId: string, minutesAgo: number, status = 'initiated') {
    const { rows } = await h.deps.pool.query(
      `insert into call_logs (tenant_id, tracking_number_id, call_control_id, caller_number, source_channel, status, occurred_at, last_event_at, ended_at)
       values ($1, $2, $3, '+12065557777', 'Google Ads', $4::call_status, now() - make_interval(mins => $5), now() - make_interval(mins => $5),
               case when $4::call_status in ('missed','answered','failed') then now() else null end)
       returning id`,
      [tenantId, trackingId, `cc-${crypto.randomUUID()}`, status, minutesAgo],
    );
    return rows[0].id as string;
  }

  it('sweeper marks calls stuck in initiated > 10 min as failed and leaves everything else alone', async () => {
    const { tenant, google } = await seedTenant(h);
    const stuck = await insertCall(google.id, tenant.id, 11);
    const fresh = await insertCall(google.id, tenant.id, 9);
    const done = await insertCall(google.id, tenant.id, 30, 'answered');

    expect(await sweepStuckCalls(h.deps)).toBe(1);
    const { rows } = await h.deps.pool.query('select id, status, hangup_cause, ended_at from call_logs');
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[stuck]).toMatchObject({ status: 'failed', hangup_cause: 'sweeper_timeout' });
    expect(byId[stuck].ended_at).not.toBeNull();
    expect(byId[fresh].status).toBe('initiated');
    expect(byId[done].status).toBe('answered');
    expect(await metricValue(h, 'stuck_calls_reconciled_total')).toBe(1);

    await h.settle();
    expect(h.alertRequests.some((a) => a.path === new URL(OPERATOR_URL).pathname && (a.body as { kind?: string }).kind === 'operator_stuck_calls')).toBe(true);
    expect(await sweepStuckCalls(h.deps)).toBe(0); // idempotent
  });

  it('a swept call is terminal: its late webhooks are ignored', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, '+12065558888');
    await sim.send('call.initiated', 'A', 0);
    h.setNow(new Date(Date.now() + 11 * 60_000));
    expect(await sweepStuckCalls(h.deps)).toBe(1);
    h.setNow(null);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    const { rows } = await h.deps.pool.query('select status from call_logs');
    expect(rows[0].status).toBe('failed');
    expect(h.telnyxRequests.filter((r) => r.path === '/v2/messages')).toHaveLength(0);
  });

  it('the sweep and weekly-audit crons are registered with pg-boss', async () => {
    const { rows } = await h.deps.pool.query('select name, cron, timezone from pgboss.schedule order by name');
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'stuck-call-sweep', cron: '*/5 * * * *' }),
        expect.objectContaining({ name: 'weekly-audit', cron: '0 0 * * 0' }),
      ]),
    );
  });

  it('a job that exhausts its retries lands in the DLQ, is counted, and pages the operator', async () => {
    // Tenant alert endpoint is down; the operator endpoint (same mock host) we re-enable before DLQ handling.
    h.failAlerts(true);
    await enqueue(
      h.deps.boss,
      Q.alerts,
      { target: 'https://alerts.test/tenant', alert: { kind: 'missed_call', title: 't', lines: [] } },
      { retryLimit: 0 },
    );
    await h.deps.boss.drain(Q.alerts, { timeoutSeconds: 10 });
    h.failAlerts(false);
    await h.settle();
    expect(await metricValue(h, 'dlq_jobs_total', { queue: 'alerts' })).toBe(1);
    expect(h.alertRequests.some((a) => (a.body as { kind?: string }).kind === 'operator_dlq')).toBe(true);
  });

  it('/healthz is liveness only; /readyz checks Postgres', async () => {
    const supertest = (await import('supertest')).default;
    expect((await supertest(h.app.server).get('/healthz')).status).toBe(200);
    const ready = await supertest(h.app.server).get('/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ready' });
  });
});
