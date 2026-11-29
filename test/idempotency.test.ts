import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CallSim, createHarness, messagesTo, metricValue, seedTenant, type Harness } from './harness.js';

const CALLER = '+12065552222';

async function missedCall(h: Harness, from = CALLER) {
  const sim = new CallSim(h, from);
  await sim.send('call.initiated', 'A', 0);
  await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
  return sim;
}

describe('idempotency & cooldown', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  it('replaying the exact same call.hangup webhook (same data.id) sends ONE SMS', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    const hangup = sim.event('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    const first = await h.post(hangup);
    const second = await h.post(hangup);
    const third = await h.post(hangup);
    await h.settle();
    expect(first.body.status).toBe('accepted');
    expect(second.body.status).toBe('duplicate');
    expect(third.body.status).toBe('duplicate');
    expect(messagesTo(h, CALLER)).toHaveLength(1);
    expect(await metricValue(h, 'webhook_requests_total', { event_type: 'call.hangup', status: 'duplicate' })).toBe(2);
  });

  it('a hangup re-sent with a NEW event id is absorbed by the state machine — still ONE SMS', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    await sim.send('call.hangup', 'A', 21, { hangup_cause: 'normal_clearing' });
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('concurrent delivery of the same webhook (race) still yields one row and one SMS', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    const hangup = sim.event('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    const results = await Promise.all(Array.from({ length: 5 }, () => h.post(hangup)));
    await h.settle();
    expect(results.filter((r) => r.body.status === 'accepted')).toHaveLength(1);
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('two separate missed calls from the same caller within 15 minutes send ONE SMS', async () => {
    const { tenant } = await seedTenant(h);
    await missedCall(h);
    await missedCall(h);
    expect(messagesTo(h, CALLER)).toHaveLength(1);
    const { rows } = await h.deps.pool.query("select status from call_logs order by created_at");
    expect(rows.map((r) => r.status)).toEqual(['missed', 'missed']); // both calls are still logged
    expect(await metricValue(h, 'missed_call_sms_total', { tenant_id: tenant.id, outcome: 'suppressed_cooldown' })).toBe(1);
  });

  it('cooldown is per caller: a different caller is texted', async () => {
    await seedTenant(h);
    await missedCall(h, CALLER);
    await missedCall(h, '+12065553333');
    expect(messagesTo(h, CALLER)).toHaveLength(1);
    expect(messagesTo(h, '+12065553333')).toHaveLength(1);
  });

  it('after the cooldown window the same caller is texted again', async () => {
    await seedTenant(h, { cooldownMinutes: 15 });
    await missedCall(h);
    await h.deps.pool.query("update sms_events set created_at = now() - interval '16 minutes'");
    await missedCall(h);
    expect(messagesTo(h, CALLER)).toHaveLength(2);
  });

  it('a transient Telnyx messaging failure is retried and the SMS is sent exactly once', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    h.failTelnyx(2); // the leg-A hangup command and the first SMS attempt fail
    await h.post(sim.event('call.hangup', 'B', 20, { hangup_cause: 'timeout' }));
    await h.settle();
    // missed-call-sms retryDelay is 5s with backoff; force the retry window to elapse.
    await h.deps.pool.query("update pgboss.job set start_after = now() where name = 'missed-call-sms' and state = 'retry'");
    await new Promise((r) => setTimeout(r, 1500));
    await h.settle();
    expect(messagesTo(h, CALLER)).toHaveLength(1);
    const { rows } = await h.deps.pool.query("select delivery_status, telnyx_message_id from sms_events where direction = 'outbound'");
    expect(rows).toHaveLength(1);
    expect(rows[0].delivery_status).toBe('sent');
  });

  it('delivery receipts update status and never regress it', async () => {
    await seedTenant(h);
    await missedCall(h);
    const { rows } = await h.deps.pool.query("select telnyx_message_id from sms_events where direction = 'outbound'");
    const id = rows[0].telnyx_message_id as string;
    const receipt = (type: string, status: string) =>
      ({ data: { record_type: 'event', id: crypto.randomUUID(), event_type: type, occurred_at: new Date().toISOString(), payload: { id, to: [{ phone_number: CALLER, status }] } } });
    await h.post(receipt('message.finalized', 'delivered'));
    await h.settle();
    await h.post(receipt('message.sent', 'sent')); // late, lower-rank receipt
    await h.settle();
    const after = await h.deps.pool.query('select delivery_status from sms_events where telnyx_message_id = $1', [id]);
    expect(after.rows[0].delivery_status).toBe('delivered');
  });
});
