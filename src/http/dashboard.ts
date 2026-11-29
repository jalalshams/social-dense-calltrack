import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { tenants } from '../db/schema.js';
import type { Deps } from '../deps.js';
import { loadDashboard, type DashboardData } from '../domain/dashboard-data.js';
import { formatUsNumber } from '../lib/sms-compliance.js';
import { extractToken, hashToken, safeEqual } from './auth.js';

const querySchema = z.object({
  days: z.coerce.number().int().refine((d) => [7, 30, 90].includes(d)).default(30),
  tenant: z.uuid().optional(),
});

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};

/** GET /dashboard — read-only, per-tenant, server-rendered. Zero client JS. */
export async function dashboardRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  app.get('/dashboard', async (req, reply) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).headers(SECURITY_HEADERS).send('Bad query');
    const { days } = parsed.data;

    const token = extractToken(req.headers.authorization);
    if (!token) return challenge(reply);

    let tenantId: string | undefined;
    if (deps.config.ADMIN_TOKEN && safeEqual(token, deps.config.ADMIN_TOKEN)) {
      tenantId = parsed.data.tenant; // operator may view any tenant
      if (!tenantId) return reply.code(400).headers(SECURITY_HEADERS).send('Operator access requires ?tenant=<uuid>');
    } else {
      const [t] = await deps.db.select({ id: tenants.id }).from(tenants).where(eq(tenants.dashboardTokenHash, hashToken(token))).limit(1);
      tenantId = t?.id;
    }
    if (!tenantId) return challenge(reply);

    const data = await loadDashboard(deps, tenantId, days);
    if (!data) return reply.code(404).headers(SECURITY_HEADERS).send('Tenant not found');
    return reply.code(200).headers(SECURITY_HEADERS).type('text/html; charset=utf-8').send(renderDashboard(data, deps.now()));
  });
}

function challenge(reply: FastifyReply) {
  return reply
    .code(401)
    .headers({ ...SECURITY_HEADERS, 'www-authenticate': 'Basic realm="Calltrack dashboard", charset="UTF-8"' })
    .send('Authentication required');
}

// ------------------------------------------------------------------ rendering

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function renderDashboard(d: DashboardData, now: Date): string {
  const tz = d.tenant.timezone;
  const dt = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const hourLabel = (h: number) => (h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`);
  const maxHour = Math.max(1, ...d.hours);
  const peak = d.hours.indexOf(Math.max(...d.hours));
  const maxChannel = Math.max(1, ...d.channels.map((c) => c.total));
  const abVisible = d.variants.some((v) => v.sends > 0) || d.tenant.activeAbTest;

  const ranges = [7, 30, 90]
    .map((n) => `<a href="?days=${n}" class="${n === d.days ? 'on' : ''}" ${n === d.days ? 'aria-current="page"' : ''}>${n}d</a>`)
    .join('');

  const kpis = [
    ['Calls', String(d.totals.total), `last ${d.days} days`],
    ['Answered', pct(d.totals.answerRate), `${d.totals.answered} answered · ${d.totals.missed} missed`],
    ['Missed', String(d.totals.missed), d.totals.missed ? `${d.textBacks.sent} texted back automatically` : 'none — great'],
    ['Peak hour', d.totals.total ? hourLabel(peak) : '—', d.totals.total ? `${d.hours[peak]} calls in that hour` : 'no calls yet'],
  ]
    .map(([k, v, s]) => `<div class="kpi"><div class="k">${k}</div><div class="v">${esc(v)}</div><div class="s">${esc(s)}</div></div>`)
    .join('');

  const channelRows = d.channels.length
    ? d.channels
        .map(
          (c) => `<tr>
            <th scope="row">${esc(c.channel)}</th>
            <td class="bar"><span style="width:${Math.round((c.total / maxChannel) * 100)}%"><i style="width:${c.total ? Math.round((c.answered / c.total) * 100) : 0}%"></i></span></td>
            <td class="num">${c.total}</td><td class="num">${c.answered}</td><td class="num ${c.missedRate > 0.3 ? 'warn' : ''}">${c.missed}</td>
          </tr>`,
        )
        .join('')
    : `<tr><td colspan="5" class="empty">No calls in this period.</td></tr>`;

  const hours = d.hours
    .map(
      (n, h) =>
        `<div class="h${h === peak && n > 0 ? ' peak' : ''}" title="${hourLabel(h)}: ${n} call${n === 1 ? '' : 's'}"><span style="height:${Math.round((n / maxHour) * 100)}%"></span><em>${h % 3 === 0 ? hourLabel(h) : ''}</em></div>`,
    )
    .join('');

  const variants = d.variants
    .map(
      (v) => `<tr><th scope="row">Variant ${v.variant}</th><td class="num">${v.sends}</td><td class="num">${v.replies}</td>
        <td class="num">${pct(v.replyRate)}</td><td class="num ${v.optOutRate > 0.05 ? 'warn' : ''}">${v.optOuts} (${pct(v.optOutRate)})</td></tr>`,
    )
    .join('');

  const threads = d.threads.length
    ? d.threads
        .map((t) => {
          const who = t.caller === 'anonymous' ? 'Withheld number' : formatUsNumber(t.caller);
          const sms = t.optedOut
            ? '<span class="tag mute">opted out</span>'
            : t.sms
              ? `<span class="tag">${t.sms.variant ? `text ${esc(t.sms.variant)} · ` : ''}${esc(t.sms.status)}</span>`
              : t.caller === 'anonymous'
                ? '<span class="tag mute">no caller ID</span>'
                : '<span class="tag mute">not texted (cooldown)</span>';
          const replies = t.replies.length
            ? `<ol class="replies">${t.replies
                .map(
                  (r) =>
                    `<li><time>${esc(dt.format(r.at))}</time> ${r.keyword ? `<b>${esc(r.keyword.toUpperCase())}</b>` : esc(r.body)}${r.media.length ? ` <span class="tag">${r.media.length} attachment${r.media.length > 1 ? 's' : ''}</span>` : ''}</li>`,
                )
                .join('')}</ol>`
            : '<p class="noreply">No reply yet — worth a call back.</p>';
          return `<li class="thread"><div class="th"><strong>${esc(who)}</strong><span>${esc(t.channel)}</span><time>${esc(dt.format(t.occurredAt))}</time>${sms}</div>${replies}</li>`;
        })
        .join('')
    : '<li class="empty">No missed calls in this period.</li>';

  const recs = d.latestReport?.recommendations.length
    ? `<section aria-labelledby="recs"><h2 id="recs">This week's recommendations</h2><ul class="recs">${d.latestReport.recommendations
        .map((r) => `<li class="${esc(r.severity)}">${esc(r.message)}</li>`)
        .join('')}</ul></section>`
    : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(d.tenant.name)} — Calls</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1b1d1f;--mute:#62676d;--line:#e4e4df;--accent:#0f6e5a;--accent-2:#cfe8e0;--warn:#a1430c;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#121416;--card:#1a1d20;--ink:#eceef0;--mute:#9aa1a8;--line:#2a2e33;--accent:#4cc3a3;--accent-2:#1f3b34;--warn:#f0a36d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink)}
main{max-width:1040px;margin:0 auto;padding:28px 20px 48px}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:end;justify-content:space-between;margin-bottom:20px}
h1{font-size:22px;margin:0;letter-spacing:-.01em}h1 small{display:block;font-size:13px;font-weight:400;color:var(--mute)}
h2{font-size:14px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);margin:0 0 12px}
nav a{display:inline-block;padding:6px 12px;border:1px solid var(--line);color:var(--ink);text-decoration:none;font-size:13px}
nav a:first-child{border-radius:6px 0 0 6px}nav a:last-child{border-radius:0 6px 6px 0}nav a+a{border-left:0}
nav a.on{background:var(--ink);color:var(--bg);border-color:var(--ink)}nav a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:12px;margin-bottom:12px}
.kpi,section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
section{margin-top:12px}.k{font-size:13px;color:var(--mute)}.v{font-size:30px;font-weight:650;letter-spacing:-.02em;font-variant-numeric:tabular-nums}.s{font-size:13px;color:var(--mute)}
.grid{display:grid;grid-template-columns:3fr 2fr;gap:12px}@media (max-width:820px){.grid{grid-template-columns:1fr}}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;font-weight:400}
thead th{font-size:12px;color:var(--mute);text-transform:uppercase;letter-spacing:.05em}tbody th{font-weight:550}
.num{text-align:right;white-space:nowrap}.warn{color:var(--warn);font-weight:600}
td.bar{width:40%}td.bar span{display:block;height:10px;background:var(--accent-2);border-radius:5px;overflow:hidden}td.bar i{display:block;height:100%;background:var(--accent)}
.hours{display:grid;grid-template-columns:repeat(24,1fr);gap:3px;height:140px;align-items:end;padding-bottom:18px}
.h{position:relative;height:100%;display:flex;align-items:end}.h span{display:block;width:100%;min-height:2px;background:var(--accent-2);border-radius:3px 3px 0 0}
.h.peak span{background:var(--accent)}.h em{position:absolute;bottom:-18px;left:0;font-size:11px;font-style:normal;color:var(--mute)}
.legend{font-size:12px;color:var(--mute);margin-top:8px}.legend b{display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--accent);vertical-align:-1px;margin:0 4px 0 10px}.legend b.l{background:var(--accent-2)}
ul,ol{margin:0;padding:0;list-style:none}.thread{padding:12px 0;border-bottom:1px solid var(--line)}.thread:last-child{border-bottom:0}
.th{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:baseline}.th span,.th time,.replies time{color:var(--mute);font-size:13px}
.tag{font-size:12px;padding:2px 8px;border-radius:999px;background:var(--accent-2);color:var(--ink)}.tag.mute{background:transparent;border:1px solid var(--line);color:var(--mute)}
.replies{margin-top:6px;padding-left:12px;border-left:2px solid var(--accent)}.replies li{margin:4px 0}.noreply{margin:6px 0 0;color:var(--warn);font-size:13px}
.recs li{padding:8px 0 8px 14px;border-left:3px solid var(--accent);margin-bottom:8px}.recs li.warning{border-color:#c7861a}.recs li.critical{border-color:var(--warn)}
.empty{color:var(--mute);padding:12px 0}footer{margin-top:28px;font-size:12px;color:var(--mute);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
footer a{color:var(--mute)}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
</style></head>
<body><main>
<header><h1>${esc(d.tenant.name)}<small>Call tracking &amp; missed-call text-back · times in ${esc(tz)}</small></h1><nav aria-label="Date range">${ranges}</nav></header>
<div class="kpis">${kpis}</div>
${recs}
<div class="grid">
<section aria-labelledby="ch"><h2 id="ch">Calls by channel</h2>
<table><thead><tr><th>Channel</th><th><span class="sr">Share</span></th><th class="num">Calls</th><th class="num">Answered</th><th class="num">Missed</th></tr></thead><tbody>${channelRows}</tbody></table>
<p class="legend"><b></b>answered<b class="l"></b>total</p></section>
<section aria-labelledby="pk"><h2 id="pk">Peak call hours</h2><div class="hours" role="img" aria-label="Calls per hour of day; busiest hour ${d.totals.total ? hourLabel(peak) : 'n/a'}">${hours}</div></section>
</div>
${
  abVisible
    ? `<section aria-labelledby="ab"><h2 id="ab">Text-back variants ${d.tenant.activeAbTest ? '<span class="tag">A/B test running</span>' : '<span class="tag mute">A/B test paused</span>'}</h2>
<table><thead><tr><th>Variant</th><th class="num">Sent</th><th class="num">Replied</th><th class="num">Reply rate</th><th class="num">Opt-outs</th></tr></thead><tbody>${variants}</tbody></table></section>`
    : ''
}
<section aria-labelledby="th"><h2 id="th">Missed-call threads</h2><ul>${threads}</ul></section>
<footer><span>Updated ${esc(dt.format(now))} · read-only</span><span>Powered by <a href="https://socialdense.agency" rel="noopener">Social Dense</a></span></footer>
</main></body></html>`;
}
