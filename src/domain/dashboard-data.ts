import type { Deps } from '../deps.js';
import type { Recommendation } from './audit.js';

export interface DashboardData {
  tenant: { id: string; name: string; timezone: string; activeAbTest: boolean; ringTimeoutSec: number };
  days: number;
  totals: { total: number; answered: number; missed: number; failed: number; inProgress: number; answerRate: number };
  channels: Array<{ channel: string; total: number; answered: number; missed: number; missedRate: number }>;
  hours: number[]; // 24 buckets, tenant-local
  variants: Array<{ variant: 'A' | 'B'; sends: number; replies: number; optOuts: number; replyRate: number; optOutRate: number }>;
  /** notTexted: missed calls with no text-back (cooldown, opt-out, withheld ID, or still queued). */
  textBacks: { sent: number; notTexted: number };
  threads: Array<{
    callId: string;
    occurredAt: Date;
    caller: string;
    channel: string;
    ringSec: number | null;
    sms: { variant: string | null; status: string } | null;
    replies: Array<{ at: Date; body: string; media: string[]; keyword: string | null }>;
    optedOut: boolean;
  }>;
  latestReport: { periodEnd: Date; recommendations: Recommendation[] } | null;
}

const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);

/** Read-only aggregates for one tenant. Every query is tenant-scoped by parameter, never by string. */
export async function loadDashboard(deps: Deps, tenantId: string, days: number): Promise<DashboardData | null> {
  const q = <T>(text: string, values: unknown[]) => deps.pool.query(text, values).then((r) => r.rows as T[]);
  const [tenant] = await q<{ id: string; name: string; timezone: string; active_ab_test: boolean; ring_timeout_sec: number }>(
    'select id, name, timezone, active_ab_test, ring_timeout_sec from tenants where id = $1',
    [tenantId],
  );
  if (!tenant) return null;
  const since = new Date(deps.now().getTime() - days * 86_400_000);

  const [statusRows, channelRows, hourRows, variantRows, smsRows, threadRows, reportRows] = await Promise.all([
    q<{ status: string; n: string }>(
      'select status::text, count(*) as n from call_logs where tenant_id = $1 and occurred_at >= $2 group by 1',
      [tenantId, since],
    ),
    q<{ channel: string; total: string; answered: string; missed: string }>(
      `select source_channel as channel, count(*) as total,
              count(*) filter (where status = 'answered') as answered,
              count(*) filter (where status = 'missed') as missed
         from call_logs where tenant_id = $1 and occurred_at >= $2 group by 1 order by 2 desc`,
      [tenantId, since],
    ),
    q<{ hour: number; n: string }>(
      `select extract(hour from occurred_at at time zone $3)::int as hour, count(*) as n
         from call_logs where tenant_id = $1 and occurred_at >= $2 group by 1`,
      [tenantId, since, tenant.timezone],
    ),
    q<{ variant: 'A' | 'B'; sends: string; replies: string; opt_outs: string }>(
      `select v.variant::text as variant,
         (select count(*) from sms_events o where o.tenant_id = $1 and o.direction = 'outbound' and o.template_variant = v.variant
            and o.delivery_status not in ('queued', 'failed', 'suppressed_opt_out') and o.created_at >= $2) as sends,
         (select count(distinct i.attributed_sms_id) from sms_events i where i.tenant_id = $1 and i.direction = 'inbound'
            and i.attributed_variant = v.variant and i.keyword is null and i.created_at >= $2) as replies,
         (select count(distinct i.attributed_sms_id) from sms_events i where i.tenant_id = $1 and i.direction = 'inbound'
            and i.attributed_variant = v.variant and i.keyword = 'stop' and i.created_at >= $2) as opt_outs
       from (values ('A'::template_variant), ('B'::template_variant)) as v(variant)`,
      [tenantId, since],
    ),
    q<{ sent: string; missed_unsent: string }>(
      `select
         (select count(*) from sms_events where tenant_id = $1 and direction = 'outbound' and template_variant in ('A','B')
            and delivery_status not in ('queued','failed','suppressed_opt_out') and created_at >= $2) as sent,
         (select count(*) from call_logs c where c.tenant_id = $1 and c.status = 'missed' and c.occurred_at >= $2
            and not exists (select 1 from sms_events s where s.call_log_id = c.id and s.delivery_status not in ('queued','failed','suppressed_opt_out'))) as missed_unsent`,
      [tenantId, since],
    ),
    q<{
      id: string;
      occurred_at: Date;
      caller_number: string;
      source_channel: string;
      ring_duration_sec: number | null;
      sms_variant: string | null;
      sms_status: string | null;
      opted_out: boolean;
      replies: Array<{ at: string; body: string; media: string[]; keyword: string | null }> | null;
    }>(
      `select c.id, c.occurred_at, c.caller_number, c.source_channel, c.ring_duration_sec,
              s.template_variant::text as sms_variant, s.delivery_status as sms_status,
              exists (select 1 from opt_outs o where o.tenant_id = c.tenant_id and o.phone_number = c.caller_number) as opted_out,
              (select json_agg(json_build_object('at', i.created_at, 'body', i.body, 'media', i.media_urls, 'keyword', i.keyword) order by i.created_at)
                 from sms_events i where i.tenant_id = c.tenant_id and i.direction = 'inbound' and i.caller_number = c.caller_number
                  and i.created_at >= c.occurred_at and i.created_at < c.occurred_at + interval '7 days') as replies
         from call_logs c left join sms_events s on s.call_log_id = c.id
        where c.tenant_id = $1 and c.status = 'missed' and c.occurred_at >= $2
        order by c.occurred_at desc limit 25`,
      [tenantId, since],
    ),
    q<{ period_end: Date; recommendations_json: Recommendation[] }>(
      'select period_end, recommendations_json from optimization_reports where tenant_id = $1 order by period_end desc limit 1',
      [tenantId],
    ),
  ]);

  const count = (s: string) => Number(statusRows.find((r) => r.status === s)?.n ?? 0);
  const answered = count('answered');
  const missed = count('missed');
  const hours = Array.from({ length: 24 }, () => 0);
  for (const r of hourRows) hours[r.hour] = Number(r.n);
  const suppressed = Number(smsRows[0]?.missed_unsent ?? 0);

  return {
    tenant: {
      id: tenant.id,
      name: tenant.name,
      timezone: tenant.timezone,
      activeAbTest: tenant.active_ab_test,
      ringTimeoutSec: tenant.ring_timeout_sec,
    },
    days,
    totals: {
      total: statusRows.reduce((s, r) => s + Number(r.n), 0),
      answered,
      missed,
      failed: count('failed'),
      inProgress: count('initiated') + count('bridged'),
      answerRate: ratio(answered, answered + missed),
    },
    channels: channelRows.map((r) => ({
      channel: r.channel,
      total: Number(r.total),
      answered: Number(r.answered),
      missed: Number(r.missed),
      missedRate: ratio(Number(r.missed), Number(r.answered) + Number(r.missed)),
    })),
    hours,
    variants: variantRows.map((r) => {
      const sends = Number(r.sends);
      return {
        variant: r.variant,
        sends,
        replies: Number(r.replies),
        optOuts: Number(r.opt_outs),
        replyRate: ratio(Number(r.replies), sends),
        optOutRate: ratio(Number(r.opt_outs), sends),
      };
    }),
    textBacks: { sent: Number(smsRows[0]?.sent ?? 0), notTexted: suppressed },
    threads: threadRows.map((r) => ({
      callId: r.id,
      occurredAt: new Date(r.occurred_at),
      caller: r.caller_number,
      channel: r.source_channel,
      ringSec: r.ring_duration_sec,
      sms: r.sms_status ? { variant: r.sms_variant, status: r.sms_status } : null,
      replies: (r.replies ?? []).map((x) => ({ at: new Date(x.at), body: x.body, media: x.media ?? [], keyword: x.keyword })),
      optedOut: r.opted_out,
    })),
    latestReport: reportRows[0] ? { periodEnd: new Date(reportRows[0].period_end), recommendations: reportRows[0].recommendations_json } : null,
  };
}
