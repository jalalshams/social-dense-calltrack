import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { classifyKeyword, ensureOptOutFooter } from '../src/lib/sms-compliance.js';
import { CallSim, TRACKING_GOOGLE, createHarness, inboundSms, messagesTo, metricValue, seedTenant, type Harness } from './harness.js';

const CALLER = '+12065554444';

async function missedCall(h: Harness, from = CALLER) {
  const sim = new CallSim(h, from);
  await sim.send('call.initiated', 'A', 0);
  await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
}

async function text(h: Harness, from: string, body: string, opts: Parameters<typeof inboundSms>[2] = {}) {
  const res = await h.post(inboundSms(from, body, opts));
  expect(res.status).toBe(200);
  await h.settle();
}

describe('keyword classifier (unit)', () => {
  it.each(['STOP', 'stop', '  Stop  ', 'Stop.', 'STOPALL', 'unsubscribe', 'Cancel', 'END', 'quit', 'opt out', 'REVOKE'])('%j → stop', (t) =>
    expect(classifyKeyword(t)).toBe('stop'));
  it.each(['START', 'unstop'])('%j → start', (t) => expect(classifyKeyword(t)).toBe('start'));
  it.each(['HELP', 'info'])('%j → help', (t) => expect(classifyKeyword(t)).toBe('help'));
  it.each(['please stop calling', 'stopping by later', 'end of day works', 'help me fix my sink', '', null])('%j → normal reply', (t) =>
    expect(classifyKeyword(t)).toBeNull());

  it('appends the opt-out footer only when missing', () => {
    expect(ensureOptOutFooter('Hi there!')).toBe('Hi there! Reply STOP to opt out.');
    expect(ensureOptOutFooter('Hi! Reply STOP to unsubscribe.')).toBe('Hi! Reply STOP to unsubscribe.');
    expect(ensureOptOutFooter('Hi! Text STOP to opt out')).toBe('Hi! Text STOP to opt out');
    expect(ensureOptOutFooter("Don't stop believing")).toBe("Don't stop believing Reply STOP to opt out.");
  });
});

describe('A2P 10DLC compliance', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  it('STOP → opt_outs row + one confirmation → next missed call triggers ZERO outbound SMS', async () => {
    const { tenant } = await seedTenant(h);
    await missedCall(h);
    expect(messagesTo(h, CALLER)).toHaveLength(1);

    await text(h, CALLER, 'STOP');
    const { rows } = await h.deps.pool.query('select * from opt_outs where tenant_id = $1', [tenant.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ phone_number: CALLER, source_keyword: 'STOP' });

    const afterStop = messagesTo(h, CALLER);
    expect(afterStop).toHaveLength(2);
    expect(afterStop[1]!.body.text).toMatch(/unsubscribed/i);
    expect(afterStop[1]!.body.from).toBe(TRACKING_GOOGLE);

    // Expire the cooldown so ONLY the opt-out can be the reason for suppression.
    await h.deps.pool.query("update sms_events set created_at = now() - interval '1 day'");
    await missedCall(h);
    expect(messagesTo(h, CALLER)).toHaveLength(2);
    expect(await metricValue(h, 'missed_call_sms_total', { tenant_id: tenant.id, outcome: 'suppressed_opt_out' })).toBe(1);
  });

  it('a repeated STOP sends no second confirmation', async () => {
    await seedTenant(h);
    await text(h, CALLER, 'stop');
    await text(h, CALLER, 'UNSUBSCRIBE');
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('START clears the opt-out (with confirmation) and text-backs resume', async () => {
    const { tenant } = await seedTenant(h);
    await text(h, CALLER, 'STOP');
    await text(h, CALLER, 'Start');
    const { rows } = await h.deps.pool.query('select * from opt_outs where tenant_id = $1', [tenant.id]);
    expect(rows).toHaveLength(0);
    const msgs = messagesTo(h, CALLER);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]!.body.text).toMatch(/resubscribed/i);
    await missedCall(h);
    expect(messagesTo(h, CALLER)).toHaveLength(3);
  });

  it('opt-outs are per tenant: STOP to one business does not silence another', async () => {
    await seedTenant(h);
    await text(h, CALLER, 'STOP');
    const other = await h.deps.pool.query(
      "insert into tenants (name, forwarding_number, sms_template_a) values ('Other Co', '+14255550111', 'Sorry we missed you!') returning id",
    );
    await h.deps.pool.query("insert into tracking_numbers (tenant_id, e164_number, channel_label) values ($1, '+12065550300', 'Website')", [
      other.rows[0].id,
    ]);
    const sim = new CallSim(h, CALLER, '+12065550300');
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    expect(messagesTo(h, CALLER).filter((m) => m.body.from === '+12065550300')).toHaveLength(1);
  });

  it('HELP replies with tenant support info — never the private forwarding number', async () => {
    await seedTenant(h);
    await text(h, CALLER, 'HELP');
    const [reply] = messagesTo(h, CALLER);
    expect(reply!.body.text).toContain('Acme Plumbing');
    expect(reply!.body.text).toContain('(206) 555-0100');
    expect(reply!.body.text).not.toContain('555-0199');
    expect(reply!.body.text).toContain('Reply STOP to opt out.');
  });

  it('a custom tenant help message is used (and gets the opt-out footer)', async () => {
    await seedTenant(h, { helpMessage: 'Acme Plumbing: call us 7am-7pm at (206) 555-0100.' });
    await text(h, CALLER, 'info');
    expect(messagesTo(h, CALLER)[0]!.body.text).toBe('Acme Plumbing: call us 7am-7pm at (206) 555-0100. Reply STOP to opt out.');
  });

  it('normal replies (incl. MMS) are logged and forwarded to the owner as a lead alert', async () => {
    await seedTenant(h);
    await missedCall(h);
    await text(h, CALLER, 'Hi, my water heater is leaking', { media: ['https://media.telnyx.test/photo.jpg'] });
    const { rows } = await h.deps.pool.query("select * from sms_events where direction = 'inbound'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ body: 'Hi, my water heater is leaking', keyword: null, media_urls: ['https://media.telnyx.test/photo.jpg'] });
    const lead = h.alertRequests.find((a) => (a.body as { kind?: string }).kind === 'inbound_reply');
    expect(lead).toBeDefined();
    expect(JSON.stringify(lead!.body)).toContain('photo.jpg');
    // no auto-reply to normal messages
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('inbound SMS replays are de-duplicated by Telnyx message id', async () => {
    await seedTenant(h);
    const msg = inboundSms(CALLER, 'STOP');
    await h.post(msg);
    await h.post({ ...msg, data: { ...msg.data, id: crypto.randomUUID() } }); // same message, new event id
    await h.settle();
    const { rows } = await h.deps.pool.query("select count(*)::int as n from sms_events where direction = 'inbound'");
    expect(rows[0].n).toBe(1);
    expect(messagesTo(h, CALLER)).toHaveLength(1);
  });

  it('every outbound missed-call text carries the opt-out footer even if the template omits it', async () => {
    await seedTenant(h, { smsTemplateA: 'Missed you! Call back anytime.' });
    await missedCall(h);
    expect(messagesTo(h, CALLER)[0]!.body.text).toBe('Missed you! Call back anytime. Reply STOP to opt out.');
  });
});
