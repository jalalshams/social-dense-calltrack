import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AUDIT, buildRecommendations, runTenantAudit, runWeeklyAudit, type AuditMetrics, type VariantStats } from '../src/domain/audit.js';
import { CallSim, TRACKING_GOOGLE, createHarness, inboundSms, messagesTo, seedTenant, type Harness } from './harness.js';

const v = (sends: number, replies: number, optOuts: number): VariantStats => ({
  sends,
  replies,
  optOuts,
  replyRate: sends ? replies / sends : 0,
  optOutRate: sends ? optOuts / sends : 0,
});

function metrics(over: Partial<AuditMetrics> = {}): AuditMetrics {
  return {
    periodStart: '2026-11-22T00:00:00.000Z',
    periodEnd: '2026-11-29T00:00:00.000Z',
    calls: { total: 0, answered: 0, missed: 0, failed: 0, missedRate: 0 },
    byChannel: [],
    missed: { total: 0, earlyHangups: 0, earlyHangupShare: 0, earlyRingDurations: [] },
    sms: { sent: 0, optOuts: 0, optOutRate: 0 },
    variantsPeriod: { A: v(0, 0, 0), B: v(0, 0, 0) },
    variantsAbWindow: { A: v(0, 0, 0), B: v(0, 0, 0) },
    deadChannels: [],
    ...over,
  };
}

const tenant = { ringTimeoutSec: 20, activeAbTest: true, smsTemplateB: 'B copy' };
const codes = (r: ReturnType<typeof buildRecommendations>) => r.recommendations.map((x) => x.code);

describe('recommendation rules (pure)', () => {
  it('quiet week → no recommendations', () => expect(buildRecommendations(tenant, metrics()).recommendations).toEqual([]));

  it('ring timeout: >30% of missed callers hung up before timeout-3s → recommend lowering', () => {
    const r = buildRecommendations(tenant, metrics({ missed: { total: 10, earlyHangups: 4, earlyHangupShare: 0.4, earlyRingDurations: [8, 9, 11, 12] } }));
    expect(codes(r)).toEqual(['RING_TIMEOUT_TOO_LONG']);
    expect(r.recommendations[0]!.data).toMatchObject({ current: 20, suggested: 10 });
  });

  it('ring timeout: exactly 30% or a tiny sample does not trigger', () => {
    expect(codes(buildRecommendations(tenant, metrics({ missed: { total: 10, earlyHangups: 3, earlyHangupShare: 0.3, earlyRingDurations: [5, 6, 7] } })))).toEqual([]);
    expect(codes(buildRecommendations(tenant, metrics({ missed: { total: 3, earlyHangups: 3, earlyHangupShare: 1, earlyRingDurations: [5, 6, 7] } })))).toEqual([]);
  });

  it('opt-out > 5% flags copy; variant with >2x opt-outs auto-pauses the A/B test', () => {
    const r = buildRecommendations(
      tenant,
      metrics({ sms: { sent: 40, optOuts: 5, optOutRate: 0.125 }, variantsPeriod: { A: v(20, 3, 1), B: v(20, 2, 4) } }),
    );
    expect(codes(r)).toEqual(['OPT_OUT_RATE_HIGH', 'AB_TEST_AUTO_PAUSED']);
    expect(r.pauseAbTest).toBe(true);
    expect(r.recommendations[1]).toMatchObject({ actionTaken: 'paused_ab_test', data: { offender: 'B' } });
  });

  it('opt-out > 5% with balanced variants flags copy but does NOT pause', () => {
    const r = buildRecommendations(tenant, metrics({ sms: { sent: 40, optOuts: 4, optOutRate: 0.1 }, variantsPeriod: { A: v(20, 3, 2), B: v(20, 2, 2) } }));
    expect(codes(r)).toEqual(['OPT_OUT_RATE_HIGH']);
    expect(r.pauseAbTest).toBe(false);
  });

  it('a single opt-out against zero is noise, not a pattern', () => {
    const r = buildRecommendations(tenant, metrics({ sms: { sent: 10, optOuts: 1, optOutRate: 0.1 }, variantsPeriod: { A: v(5, 0, 1), B: v(5, 0, 0) } }));
    expect(r.pauseAbTest).toBe(false);
  });

  it('A/B winner: >=20 sends each and >=15% relative lift → recommend promotion', () => {
    const r = buildRecommendations(tenant, metrics({ variantsAbWindow: { A: v(25, 5, 0), B: v(25, 8, 0) } }));
    expect(codes(r)).toEqual(['AB_WINNER']);
    expect(r.recommendations[0]!.data).toMatchObject({ winner: 'B', loser: 'A' });
    expect(r.pauseAbTest).toBe(false); // promotion is never automatic
  });

  it('A/B winner needs enough data and enough lift', () => {
    expect(codes(buildRecommendations(tenant, metrics({ variantsAbWindow: { A: v(19, 2, 0), B: v(30, 9, 0) } })))).toEqual([]);
    // 20% vs 22% = +10% relative: below the 15% bar
    expect(codes(buildRecommendations(tenant, metrics({ variantsAbWindow: { A: v(50, 10, 0), B: v(50, 11, 0) } })))).toEqual([]);
    // no A/B running → no winner recommendation
    expect(codes(buildRecommendations({ ...tenant, activeAbTest: false }, metrics({ variantsAbWindow: { A: v(25, 5, 0), B: v(25, 9, 0) } })))).toEqual([]);
  });

  it('dead channels are each flagged', () => {
    const r = buildRecommendations(tenant, metrics({ deadChannels: [{ trackingNumberId: 'x', number: '+12065550101', label: 'Yard Signs' }] }));
    expect(codes(r)).toEqual(['DEAD_CHANNEL']);
    expect(r.recommendations[0]!.message).toContain('Yard Signs');
  });
});

describe('A/B router + weekly audit (integration)', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  const callers = ['+12065550001', '+12065550002', '+12065550003', '+12065550004'];

  async function missedCall(from: string) {
    const sim = new CallSim(h, from);
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
  }

  it('alternates A/B 50/50 deterministically and tags sms_events.template_variant', async () => {
    await seedTenant(h, { activeAbTest: true, smsTemplateA: 'A: sorry we missed you', smsTemplateB: 'B: we will call you right back' });
    for (const c of callers) await missedCall(c);
    const { rows } = await h.deps.pool.query("select caller_number, template_variant from sms_events where direction = 'outbound' order by created_at");
    expect(rows.map((r) => r.template_variant)).toEqual(['A', 'B', 'A', 'B']);
    expect(messagesTo(h, callers[1]!)[0]!.body.text).toBe('B: we will call you right back Reply STOP to opt out.');
  });

  it('uses template A only when the A/B test is off or B is missing', async () => {
    await seedTenant(h, { activeAbTest: true, smsTemplateB: null });
    for (const c of callers.slice(0, 2)) await missedCall(c);
    const { rows } = await h.deps.pool.query("select template_variant from sms_events where direction = 'outbound'");
    expect(rows.map((r) => r.template_variant)).toEqual(['A', 'A']);
  });

  it('attributes replies within 24h to the variant that prompted them, and not after', async () => {
    await seedTenant(h, { activeAbTest: true, smsTemplateB: 'B copy' });
    await missedCall(callers[0]!); // A
    await missedCall(callers[1]!); // B
    await h.post(inboundSms(callers[1]!, 'yes please call me'));
    await h.settle();
    await h.deps.pool.query("update sms_events set created_at = now() - interval '25 hours' where caller_number = $1", [callers[0]]);
    await h.post(inboundSms(callers[0]!, 'sorry, late reply'));
    await h.settle();
    const { rows } = await h.deps.pool.query("select caller_number, attributed_variant from sms_events where direction = 'inbound'");
    const by = Object.fromEntries(rows.map((r) => [r.caller_number, r.attributed_variant]));
    expect(by[callers[1]!]).toBe('B');
    expect(by[callers[0]!]).toBeNull();
  });

  it('weekly audit persists an optimization_report, auto-pauses a harmful A/B test, flags dead channels, sends the digest', async () => {
    const { tenant: t, google, signs } = await seedTenant(h, { activeAbTest: true, smsTemplateB: 'B copy' });
    await h.deps.pool.query("update tracking_numbers set created_at = now() - interval '60 days'");
    const periodEnd = new Date();

    // 10 missed calls on Google Ads, 6 abandoned after ~8s (ring timeout 20 → early threshold 17s)
    for (let i = 0; i < 10; i++) {
      const ring = i < 6 ? 8 : 20;
      const { rows } = await h.deps.pool.query(
        `insert into call_logs (tenant_id, tracking_number_id, call_control_id, caller_number, source_channel, status, ring_duration_sec, occurred_at, last_event_at, ended_at)
         values ($1, $2, $3, $4, 'Google Ads', 'missed', $5, now() - interval '2 days', now() - interval '2 days', now() - interval '2 days') returning id`,
        [t.id, google.id, `cc-${i}`, `+120655510${String(i).padStart(2, '0')}`, ring],
      );
      // texts alternate A/B; B's recipients opt out much more
      const variant = i % 2 === 0 ? 'A' : 'B';
      const sms = await h.deps.pool.query(
        `insert into sms_events (tenant_id, direction, caller_number, tracking_number, template_variant, body, delivery_status, call_log_id, telnyx_message_id, created_at)
         values ($1, 'outbound', $2, $3, $4, 'x', 'delivered', $5, $6, now() - interval '2 days') returning id`,
        [t.id, `+120655510${String(i).padStart(2, '0')}`, TRACKING_GOOGLE, variant, rows[0].id, `out-${i}`],
      );
      if (variant === 'B' && i < 7) {
        await h.deps.pool.query(
          `insert into sms_events (tenant_id, direction, caller_number, tracking_number, body, delivery_status, keyword, attributed_variant, attributed_sms_id, telnyx_message_id, created_at)
           values ($1, 'inbound', $2, $3, 'STOP', 'received', 'stop', 'B', $4, $5, now() - interval '1 day')`,
          [t.id, `+120655510${String(i).padStart(2, '0')}`, TRACKING_GOOGLE, sms.rows[0].id, `in-${i}`],
        );
      }
    }

    const result = await runTenantAudit(h.deps, t.id, periodEnd);
    const got = result!.recommendations.map((r) => r.code);
    expect(got).toEqual(expect.arrayContaining(['RING_TIMEOUT_TOO_LONG', 'OPT_OUT_RATE_HIGH', 'AB_TEST_AUTO_PAUSED', 'DEAD_CHANNEL']));
    expect(result!.metrics.calls).toMatchObject({ total: 10, missed: 10 });
    expect(result!.metrics.missed).toMatchObject({ total: 10, earlyHangups: 6 });
    expect(result!.metrics.variantsPeriod.B).toMatchObject({ sends: 5, optOuts: 3 });
    expect(result!.metrics.deadChannels.map((d) => d.trackingNumberId)).toEqual([signs.id]);

    const { rows: reports } = await h.deps.pool.query('select * from optimization_reports where tenant_id = $1', [t.id]);
    expect(reports).toHaveLength(1);
    const { rows: tenants } = await h.deps.pool.query('select active_ab_test from tenants where id = $1', [t.id]);
    expect(tenants[0].active_ab_test).toBe(false);

    await h.settle();
    const digest = h.alertRequests.find((a) => (a.body as { kind?: string }).kind === 'weekly_digest');
    expect(digest).toBeDefined();

    // Re-running the same period upserts instead of duplicating.
    await runTenantAudit(h.deps, t.id, periodEnd);
    const again = await h.deps.pool.query('select count(*)::int as n from optimization_reports');
    expect(again.rows[0].n).toBe(1);
  });

  it('weekly cron fans out one audit per active tenant at Sunday 00:00 UTC boundaries', async () => {
    await seedTenant(h);
    await h.deps.pool.query("insert into tenants (name, forwarding_number, sms_template_a, active) values ('Paused Co', '+14255550112', 'x', false)");
    h.setNow(new Date('2026-11-29T00:00:30Z')); // a Sunday
    expect(await runWeeklyAudit(h.deps)).toBe(1);
    await h.settle();
    h.setNow(null);
    const { rows } = await h.deps.pool.query('select period_start, period_end from optimization_reports');
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].period_end).toISOString()).toBe('2026-11-29T00:00:00.000Z');
    expect(new Date(rows[0].period_start).toISOString()).toBe('2026-11-22T00:00:00.000Z');
    expect(AUDIT.periodDays).toBe(7);
  });
});
