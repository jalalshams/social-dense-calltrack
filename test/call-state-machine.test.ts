import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decodeClientState } from '../src/lib/telnyx-client.js';
import {
  CallSim,
  OWNER_MOBILE,
  TENANT_ALERT_URL,
  TRACKING_GOOGLE,
  createHarness,
  messagesTo,
  metricValue,
  seedTenant,
  type Harness,
} from './harness.js';

const CALLER = '+12065551234';

async function callRow(h: Harness, sim: CallSim) {
  const { rows } = await h.deps.pool.query('select * from call_logs where call_control_id = $1', [sim.legA]);
  return rows[0];
}

describe('call state machine', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  it('call.initiated → transfer (deterministic command_id) → bridged → hangup = answered, no SMS', async () => {
    const { tenant } = await seedTenant(h, { ringTimeoutSec: 18 });
    const sim = new CallSim(h, CALLER);

    await sim.send('call.initiated', 'A', 0);
    const transfer = sim.transferBody();
    expect(transfer).toMatchObject({ to: OWNER_MOBILE, from: CALLER, timeout_secs: 18, command_id: `transfer:${sim.legA}` });
    expect(decodeClientState(transfer!.target_leg_client_state as string)).toMatchObject({ l: 'B' });
    expect((await callRow(h, sim)).status).toBe('initiated');
    expect((await callRow(h, sim)).source_channel).toBe('Google Ads');

    await sim.send('call.initiated', 'B', 1);
    await sim.send('call.answered', 'B', 6);
    await sim.send('call.bridged', 'A', 6);
    expect((await callRow(h, sim)).status).toBe('answered');
    await sim.send('call.hangup', 'B', 96, { hangup_cause: 'normal_clearing' });
    await sim.send('call.hangup', 'A', 96, { hangup_cause: 'normal_clearing' });

    const row = await callRow(h, sim);
    expect(row).toMatchObject({ status: 'answered', ring_duration_sec: 6, duration_sec: 90, hangup_cause: 'normal_clearing' });
    expect(row.ended_at).not.toBeNull();
    expect(row.forward_call_control_id).toBe(sim.legB);
    expect(messagesTo(h, CALLER)).toHaveLength(0);
    expect(await metricValue(h, 'calls_total', { tenant_id: tenant.id, channel: 'Google Ads', status: 'answered' })).toBe(1);
  });

  it('bridged-only (no call.answered) then hangup is still answered', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.bridged', 'A', 4);
    expect((await callRow(h, sim)).status).toBe('bridged');
    await sim.send('call.hangup', 'A', 30, { hangup_cause: 'normal_clearing' });
    expect((await callRow(h, sim)).status).toBe('answered');
    expect(messagesTo(h, CALLER)).toHaveLength(0);
  });

  it('transfer → leg B hangup with no answer (timeout) = missed: SMS sent, caller leg hung up, owner alerted', async () => {
    const { tenant } = await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.initiated', 'B', 1);
    await sim.send('call.hangup', 'B', 21, { hangup_cause: 'timeout' });

    const row = await callRow(h, sim);
    expect(row).toMatchObject({ status: 'missed', hangup_cause: 'timeout', ring_duration_sec: 21, duration_sec: 0 });

    const sms = messagesTo(h, CALLER);
    expect(sms).toHaveLength(1);
    expect(sms[0]!.body).toMatchObject({ from: TRACKING_GOOGLE, to: CALLER });
    expect(sms[0]!.body.text).toBe('Sorry we missed your call at Acme Plumbing! How can we help? Reply STOP to opt out.');

    const hangups = h.telnyxRequests.filter((r) => r.path.endsWith('/actions/hangup'));
    expect(hangups).toHaveLength(1);
    expect(hangups[0]!.path).toContain(encodeURIComponent(sim.legA));
    expect(hangups[0]!.body).toEqual({ command_id: `hangup:${sim.legA}` });

    const { rows: smsRows } = await h.deps.pool.query("select * from sms_events where direction = 'outbound'");
    expect(smsRows).toHaveLength(1);
    expect(smsRows[0]).toMatchObject({ template_variant: 'A', delivery_status: 'sent', call_log_id: row.id });
    expect(smsRows[0].telnyx_message_id).toMatch(/^msg-/);

    expect(h.alertRequests.filter((a) => a.path === new URL(TENANT_ALERT_URL).pathname)).toHaveLength(1);
    expect(await metricValue(h, 'missed_call_sms_total', { tenant_id: tenant.id, outcome: 'sent' })).toBe(1);
    expect(await metricValue(h, 'calls_total', { status: 'missed' })).toBe(1);
  });

  it.each(['busy', 'call_rejected', 'unallocated_number'])('leg B hangup cause %s = missed', async (cause) => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 3, { hangup_cause: cause });
    expect((await callRow(h, sim)).status).toBe('missed');
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('caller hangs up before the owner answers = missed, no extra hangup command needed', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'A', 7, { hangup_cause: 'originator_cancel', hangup_source: 'caller' });
    const row = await callRow(h, sim);
    expect(row).toMatchObject({ status: 'missed', ring_duration_sec: 7 });
    expect(messagesTo(h, CALLER)).toHaveLength(1);
    expect(h.telnyxRequests.filter((r) => r.path.endsWith('/actions/hangup'))).toHaveLength(0);
  });

  it('delayed call.answered arriving AFTER call.hangup does not overwrite the final state', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    // Telnyx delivers a stale answered (occurred earlier, delivered later).
    await sim.send('call.answered', 'B', 19);
    await sim.send('call.bridged', 'A', 19);
    const row = await callRow(h, sim);
    expect(row.status).toBe('missed');
    expect(row.bridged_at).toBeNull();
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('stale non-terminal events (older occurred_at) never regress state', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.answered', 'B', 5);
    await sim.send('call.bridged', 'A', 3); // older than last applied event
    const row = await callRow(h, sim);
    expect(row.status).toBe('answered');
    expect(new Date(row.last_event_at).getTime()).toBe(sim.at(5).getTime());
  });

  it("call.answered on the CALLER's leg alone is not treated as a human answer", async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.answered', 'A', 1);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    expect((await callRow(h, sim)).status).toBe('missed');
  });

  it('hangup processed before call.initiated still creates a missed lead (and the late initiated is a no-op)', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER);
    await sim.send('call.hangup', 'A', 2, { hangup_cause: 'originator_cancel', start_time: sim.at(0).toISOString() });
    await sim.send('call.initiated', 'A', 0);
    const row = await callRow(h, sim);
    expect(row).toMatchObject({ status: 'missed', ring_duration_sec: 2 });
    expect(sim.transferBody()).toBeUndefined(); // never transfer a call that is already over
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('call to an unknown tracking number is hung up and not logged', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, CALLER, '+12065550999');
    await sim.send('call.initiated', 'A', 0);
    expect(await callRow(h, sim)).toBeUndefined();
    expect(h.telnyxRequests.filter((r) => r.path.endsWith('/actions/hangup'))).toHaveLength(1);
  });

  it('withheld caller ID: forwarded and logged as anonymous, never texted', async () => {
    const { tenant } = await seedTenant(h);
    const sim = new CallSim(h, 'anonymous');
    await sim.send('call.initiated', 'A', 0);
    expect(sim.transferBody()).toMatchObject({ from: TRACKING_GOOGLE });
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    expect((await callRow(h, sim)).caller_number).toBe('anonymous');
    expect(h.telnyxRequests.filter((r) => r.path === '/v2/messages')).toHaveLength(0);
    expect(await metricValue(h, 'missed_call_sms_total', { tenant_id: tenant.id, outcome: 'skipped_no_caller_id' })).toBe(1);
  });

  it('a transfer command that fails transiently is retried with the SAME command_id', async () => {
    await seedTenant(h);
    h.failTelnyx(1);
    const sim = new CallSim(h, CALLER);
    await h.post(sim.event('call.initiated', 'A', 0));
    // first attempt fails (500), pg-boss retries after ~1s backoff
    await new Promise((r) => setTimeout(r, 3500));
    await h.settle();
    const transfers = h.telnyxRequests.filter((r) => r.path.endsWith('/actions/transfer'));
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.body.command_id).toBe(`transfer:${sim.legA}`);
    expect(await metricValue(h, 'telnyx_commands_total', { command: 'transfer', result: 'error' })).toBe(1);
  });
});
