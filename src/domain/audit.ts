import { eq } from 'drizzle-orm';
import { optimizationReports, tenants, type Tenant, type Variant } from '../db/schema.js';
import type { Deps } from '../deps.js';
import { enqueue, Q } from '../queue/queues.js';

/**
 * Bounded self-improvement: deterministic rules over last week's data. The engine RECOMMENDS;
 * the only automatic action it may take is the safety brake (pausing an A/B test that is
 * driving opt-outs). It never rewrites copy, numbers, or timeouts on its own.
 */
export const AUDIT = {
  periodDays: 7,
  /** A/B needs more data than a week gives a small business, so its evidence window is longer. */
  abWindowDays: 28,
  deadChannelDays: 14,
  minMissedSample: 5,
  earlyHangupShare: 0.3,
  earlyHangupMarginSec: 3,
  optOutRateMax: 0.05,
  optOutVariantRatio: 2,
  abMinSendsPerVariant: 20,
  abMinRelativeLift: 0.15,
} as const;

export interface VariantStats {
  sends: number;
  replies: number;
  optOuts: number;
  replyRate: number;
  optOutRate: number;
}

export interface AuditMetrics {
  periodStart: string;
  periodEnd: string;
  calls: { total: number; answered: number; missed: number; failed: number; missedRate: number };
  byChannel: Array<{ channel: string; total: number; answered: number; missed: number }>;
  missed: { total: number; earlyHangups: number; earlyHangupShare: number; earlyRingDurations: number[] };
  sms: { sent: number; optOuts: number; optOutRate: number };
  variantsPeriod: Record<'A' | 'B', VariantStats>;
  variantsAbWindow: Record<'A' | 'B', VariantStats>;
  deadChannels: Array<{ trackingNumberId: string; number: string; label: string }>;
}

export type RecommendationCode = 'RING_TIMEOUT_TOO_LONG' | 'OPT_OUT_RATE_HIGH' | 'AB_TEST_AUTO_PAUSED' | 'AB_WINNER' | 'DEAD_CHANNEL';

export interface Recommendation {
  code: RecommendationCode;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  data: Record<string, unknown>;
  /** Present only when the engine already acted (the opt-out safety brake). */
  actionTaken?: 'paused_ab_test';
}

const DAY = 86_400_000;
const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);

export function buildRecommendations(
  tenant: Pick<Tenant, 'ringTimeoutSec' | 'activeAbTest' | 'smsTemplateB'>,
  m: AuditMetrics,
): { recommendations: Recommendation[]; pauseAbTest: boolean } {
  const recs: Recommendation[] = [];
  let pauseAbTest = false;

  // 1. Ring-timeout tuning
  if (m.missed.total >= AUDIT.minMissedSample && m.missed.earlyHangupShare > AUDIT.earlyHangupShare) {
    const median = medianOf(m.missed.earlyRingDurations);
    const suggested = Math.max(8, Math.min(tenant.ringTimeoutSec - AUDIT.earlyHangupMarginSec, Math.floor(median)));
    recs.push({
      code: 'RING_TIMEOUT_TOO_LONG',
      severity: 'warning',
      message:
        `${pct(m.missed.earlyHangupShare)} of missed callers hung up before ${tenant.ringTimeoutSec - AUDIT.earlyHangupMarginSec}s ` +
        `(median ${Math.round(median)}s). Lower ring_timeout_sec from ${tenant.ringTimeoutSec} to ~${suggested} so the forward ` +
        `gives up — and the text-back fires — before callers do.`,
      data: { current: tenant.ringTimeoutSec, suggested, share: m.missed.earlyHangupShare, medianSec: median },
    });
  }

  // 2. Copy / opt-out guard (+ the one automatic safety brake)
  if (m.sms.sent > 0 && m.sms.optOutRate > AUDIT.optOutRateMax) {
    recs.push({
      code: 'OPT_OUT_RATE_HIGH',
      severity: 'critical',
      message: `Opt-out rate ${pct(m.sms.optOutRate)} exceeds ${pct(AUDIT.optOutRateMax)}. The text-back copy reads as too aggressive — soften it and lead with the business name.`,
      data: { optOutRate: m.sms.optOutRate, optOuts: m.sms.optOuts, sent: m.sms.sent },
    });
    if (tenant.activeAbTest && tenant.smsTemplateB) {
      const offender = dominantOptOutVariant(m.variantsPeriod);
      if (offender) {
        pauseAbTest = true;
        const other = offender === 'A' ? 'B' : 'A';
        recs.push({
          code: 'AB_TEST_AUTO_PAUSED',
          severity: 'critical',
          message: `Variant ${offender} drove more than ${AUDIT.optOutVariantRatio}x the opt-outs of variant ${other}. The A/B test was paused automatically; all texts now use template A until you review.`,
          data: { offender, variants: m.variantsPeriod },
          actionTaken: 'paused_ab_test',
        });
      }
    }
  }

  // 3. A/B winner promotion (recommendation only — a human promotes)
  if (tenant.activeAbTest && tenant.smsTemplateB && !pauseAbTest) {
    const { A, B } = m.variantsAbWindow;
    if (A.sends >= AUDIT.abMinSendsPerVariant && B.sends >= AUDIT.abMinSendsPerVariant) {
      const [winner, loser] = A.replyRate >= B.replyRate ? (['A', 'B'] as const) : (['B', 'A'] as const);
      const w = m.variantsAbWindow[winner].replyRate;
      const l = m.variantsAbWindow[loser].replyRate;
      const lift = l === 0 ? (w > 0 ? Infinity : 0) : (w - l) / l;
      if (lift >= AUDIT.abMinRelativeLift) {
        recs.push({
          code: 'AB_WINNER',
          severity: 'info',
          message: `Variant ${winner} replies at ${pct(w)} vs ${pct(l)} for ${loser} (${Number.isFinite(lift) ? `+${pct(lift)}` : 'only variant with replies'}) over ${AUDIT.abWindowDays} days. Promote ${winner} to template A and start a new challenger.`,
          data: { winner, loser, lift: Number.isFinite(lift) ? lift : null, variants: m.variantsAbWindow },
        });
      }
    }
  }

  // 4. Dead-channel detection
  for (const c of m.deadChannels) {
    recs.push({
      code: 'DEAD_CHANNEL',
      severity: 'warning',
      message: `Tracking number ${c.number} ("${c.label}") had zero calls in ${AUDIT.deadChannelDays} days. Check the ad, sign, or listing it is placed on.`,
      data: c,
    });
  }

  return { recommendations: recs, pauseAbTest };
}

function dominantOptOutVariant(v: Record<'A' | 'B', VariantStats>): Variant | null {
  const check = (x: 'A' | 'B', y: 'A' | 'B') => {
    const a = v[x];
    const b = v[y];
    if (a.optOuts === 0 || a.sends === 0) return false;
    // With zero opt-outs on the other side a ratio is undefined; require a pattern (>=2), not a single event.
    if (b.optOuts === 0) return a.optOuts >= 2;
    return a.optOutRate > AUDIT.optOutVariantRatio * b.optOutRate;
  };
  if (check('A', 'B')) return 'A';
  if (check('B', 'A')) return 'B';
  return null;
}

export async function collectAuditMetrics(deps: Deps, tenantId: string, periodEnd: Date): Promise<AuditMetrics> {
  const periodStart = new Date(periodEnd.getTime() - AUDIT.periodDays * DAY);
  const abStart = new Date(periodEnd.getTime() - AUDIT.abWindowDays * DAY);
  const deadSince = new Date(periodEnd.getTime() - AUDIT.deadChannelDays * DAY);
  const q = <T>(text: string, values: unknown[]) => deps.pool.query(text, values).then((r) => r.rows as T[]);

  const [tenant] = await q<{ ring_timeout_sec: number }>('select ring_timeout_sec from tenants where id = $1', [tenantId]);
  const early = (tenant?.ring_timeout_sec ?? 20) - AUDIT.earlyHangupMarginSec;

  const byStatus = await q<{ channel: string; status: string; n: string }>(
    `select source_channel as channel, status::text, count(*) as n from call_logs
      where tenant_id = $1 and occurred_at >= $2 and occurred_at < $3 group by 1, 2`,
    [tenantId, periodStart, periodEnd],
  );
  const missedDurations = await q<{ ring_duration_sec: number | null }>(
    `select ring_duration_sec from call_logs where tenant_id = $1 and status = 'missed' and occurred_at >= $2 and occurred_at < $3`,
    [tenantId, periodStart, periodEnd],
  );
  const variantStats = async (from: Date): Promise<Record<'A' | 'B', VariantStats>> => {
    const rows = await q<{ variant: 'A' | 'B'; sends: string; replies: string; opt_outs: string }>(
      `select v.variant::text as variant,
         (select count(*) from sms_events o where o.tenant_id = $1 and o.direction = 'outbound' and o.template_variant = v.variant
            and o.delivery_status not in ('queued', 'failed', 'suppressed_opt_out') and o.created_at >= $2 and o.created_at < $3) as sends,
         (select count(distinct i.attributed_sms_id) from sms_events i where i.tenant_id = $1 and i.direction = 'inbound'
            and i.attributed_variant = v.variant and i.keyword is null and i.created_at >= $2 and i.created_at < $3) as replies,
         (select count(distinct i.attributed_sms_id) from sms_events i where i.tenant_id = $1 and i.direction = 'inbound'
            and i.attributed_variant = v.variant and i.keyword = 'stop' and i.created_at >= $2 and i.created_at < $3) as opt_outs
       from (values ('A'::template_variant), ('B'::template_variant)) as v(variant)`,
      [tenantId, from, periodEnd],
    );
    const out = {} as Record<'A' | 'B', VariantStats>;
    for (const r of rows) {
      const sends = Number(r.sends);
      const replies = Number(r.replies);
      const optOuts = Number(r.opt_outs);
      out[r.variant] = { sends, replies, optOuts, replyRate: ratio(replies, sends), optOutRate: ratio(optOuts, sends) };
    }
    return out;
  };
  const [smsTotals] = await q<{ sent: string; opt_outs: string }>(
    `select
       (select count(*) from sms_events where tenant_id = $1 and direction = 'outbound' and template_variant in ('A', 'B')
          and delivery_status not in ('queued', 'failed', 'suppressed_opt_out') and created_at >= $2 and created_at < $3) as sent,
       (select count(distinct caller_number) from sms_events where tenant_id = $1 and direction = 'inbound' and keyword = 'stop'
          and created_at >= $2 and created_at < $3) as opt_outs`,
    [tenantId, periodStart, periodEnd],
  );
  const dead = await q<{ id: string; e164_number: string; channel_label: string }>(
    `select t.id, t.e164_number, t.channel_label from tracking_numbers t
      where t.tenant_id = $1 and t.active and t.created_at < $2
        and not exists (select 1 from call_logs c where c.tracking_number_id = t.id and c.occurred_at >= $2 and c.occurred_at < $3)
      order by t.channel_label`,
    [tenantId, deadSince, periodEnd],
  );

  const channels = new Map<string, { channel: string; total: number; answered: number; missed: number }>();
  const totals = { total: 0, answered: 0, missed: 0, failed: 0 };
  for (const r of byStatus) {
    const n = Number(r.n);
    const c = channels.get(r.channel) ?? { channel: r.channel, total: 0, answered: 0, missed: 0 };
    c.total += n;
    totals.total += n;
    if (r.status === 'answered') {
      c.answered += n;
      totals.answered += n;
    }
    if (r.status === 'missed') {
      c.missed += n;
      totals.missed += n;
    }
    if (r.status === 'failed') totals.failed += n;
    channels.set(r.channel, c);
  }
  const earlyDurations = missedDurations
    .map((r) => r.ring_duration_sec)
    .filter((d): d is number => d !== null && d < early)
    .sort((a, b) => a - b);
  const sent = Number(smsTotals?.sent ?? 0);
  const optOuts = Number(smsTotals?.opt_outs ?? 0);

  return {
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    calls: { ...totals, missedRate: ratio(totals.missed, totals.answered + totals.missed) },
    byChannel: [...channels.values()].sort((a, b) => b.total - a.total),
    missed: {
      total: missedDurations.length,
      earlyHangups: earlyDurations.length,
      earlyHangupShare: ratio(earlyDurations.length, missedDurations.length),
      earlyRingDurations: earlyDurations,
    },
    sms: { sent, optOuts, optOutRate: ratio(optOuts, sent) },
    variantsPeriod: await variantStats(periodStart),
    variantsAbWindow: await variantStats(abStart),
    deadChannels: dead.map((d) => ({ trackingNumberId: d.id, number: d.e164_number, label: d.channel_label })),
  };
}

export async function runTenantAudit(deps: Deps, tenantId: string, periodEnd: Date) {
  const [tenant] = await deps.db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return null;
  const metrics = await collectAuditMetrics(deps, tenantId, periodEnd);
  const { recommendations, pauseAbTest } = buildRecommendations(tenant, metrics);

  if (pauseAbTest) {
    await deps.db.update(tenants).set({ activeAbTest: false }).where(eq(tenants.id, tenantId));
    deps.logger.warn({ tenantId }, 'self-audit paused A/B test (opt-out safety brake)');
  }

  const periodStart = new Date(metrics.periodStart);
  const [report] = await deps.db
    .insert(optimizationReports)
    .values({ tenantId, periodStart, periodEnd, metricsJson: metrics, recommendationsJson: recommendations })
    .onConflictDoUpdate({
      target: [optimizationReports.tenantId, optimizationReports.periodStart],
      set: { periodEnd, metricsJson: metrics, recommendationsJson: recommendations, createdAt: new Date() },
    })
    .returning();
  for (const r of recommendations) deps.metrics.optimizationRecommendations.inc({ code: r.code });

  if (tenant.alertWebhookUrl) {
    await enqueue(
      deps.boss,
      Q.alerts,
      {
        target: tenant.alertWebhookUrl,
        alert: {
          kind: 'weekly_digest',
          tenantId,
          title: `Weekly call report — ${tenant.name}`,
          lines: [
            `${metrics.calls.total} calls · ${metrics.calls.answered} answered · ${metrics.calls.missed} missed (${pct(metrics.calls.missedRate)} missed rate)`,
            `${metrics.sms.sent} text-backs sent · ${metrics.sms.optOuts} opt-outs`,
            ...(recommendations.length ? recommendations.map((r) => `• ${r.message}`) : ['• No changes recommended this week.']),
          ],
          data: { reportId: report?.id, metrics, recommendations },
        },
      },
      { singletonKey: `digest:${tenantId}:${metrics.periodStart}` },
    );
  }
  return { report, metrics, recommendations };
}

/** Sunday 00:00 UTC fan-out: one job per active tenant so one bad tenant can't fail the rest. */
export async function runWeeklyAudit(deps: Deps): Promise<number> {
  const now = deps.now();
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const active = await deps.db.select({ id: tenants.id }).from(tenants).where(eq(tenants.active, true));
  for (const t of active) {
    await enqueue(deps.boss, Q.tenantAudit, { tenantId: t.id, periodEnd: periodEnd.toISOString() }, { singletonKey: `${t.id}:${periodEnd.toISOString()}` });
  }
  return active.length;
}

function medianOf(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function pct(x: number): string {
  return `${Math.round(x * 1000) / 10}%`;
}
