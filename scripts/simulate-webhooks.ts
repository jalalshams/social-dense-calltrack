/**
 * End-to-end smoke test against the RUNNING stack (docker compose up).
 * Generates Ed25519-signed Telnyx payloads with SIMULATOR_PRIVATE_KEY (from `npm run keys:dev`),
 * fires realistic call/SMS scenarios at /webhooks/telnyx, then verifies Postgres rows and /metrics.
 *
 *   npm run simulate                       # default http://localhost:3100
 *   npm run simulate -- --url https://calltrack.example.com
 *
 * Exit code 0 = every check passed. Safe to re-run: each run uses fresh caller numbers.
 */
import { createPrivateKey, randomInt, randomUUID, sign } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values } = parseArgs({ options: { url: { type: 'string' } } });
const BASE = (values.url ?? `http://localhost:${process.env.APP_PORT ?? 3100}`).replace(/\/$/, '');
const PRIV = process.env.SIMULATOR_PRIVATE_KEY;
const DB_URL = process.env.DATABASE_URL;
if (!PRIV || !DB_URL) {
  console.error('SIMULATOR_PRIVATE_KEY and DATABASE_URL must be set — run `npm run keys:dev` first.');
  process.exit(1);
}
const privateKey = createPrivateKey({ key: Buffer.from(PRIV, 'base64'), format: 'der', type: 'pkcs8' });
const pool = new pg.Pool({ connectionString: DB_URL, max: 2 });

const TRACKING = '+12065550100';
const TRACKING_SIGNS = '+12065550102';
const FORWARD = '+14255550199';
const rand = () => `+1206${randomInt(200, 999)}${String(randomInt(0, 9999)).padStart(4, '0')}`;

// ------------------------------------------------------------- plumbing

async function fire(event: unknown, opts: { tamper?: boolean } = {}) {
  const body = JSON.stringify(event);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString('base64');
  const res = await fetch(`${BASE}/webhooks/telnyx`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': ts },
    body: opts.tamper ? body.replace('+1', '+9') : body,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { status?: string } };
}

const evt = (type: string, payload: Record<string, unknown>, at = new Date(), id = randomUUID()) => ({
  data: { record_type: 'event', id, event_type: type, occurred_at: at.toISOString(), payload },
  meta: { attempt: 1 },
});

function call(from: string, to = TRACKING) {
  const legA = `v3:sim-A-${randomUUID()}`;
  const legB = `v3:sim-B-${randomUUID()}`;
  const session = randomUUID();
  const t0 = Date.now() - 120_000;
  const at = (s: number) => new Date(t0 + s * 1000);
  const a = (type: string, s: number, extra: Record<string, unknown> = {}) =>
    evt(type, { call_control_id: legA, call_leg_id: legA, call_session_id: session, direction: 'incoming', from, to, ...extra }, at(s));
  // Leg B has no client_state here (dry-run never sees Telnyx echo it); the service falls back to call_session_id.
  const b = (type: string, s: number, extra: Record<string, unknown> = {}) =>
    evt(type, { call_control_id: legB, call_leg_id: legB, call_session_id: session, direction: 'outgoing', from, to: FORWARD, ...extra }, at(s));
  return { legA, a, b };
}

const sms = (from: string, text: string, media: string[] = []) =>
  evt('message.received', {
    id: randomUUID(),
    direction: 'inbound',
    type: media.length ? 'MMS' : 'SMS',
    from: { phone_number: from },
    to: [{ phone_number: TRACKING }],
    text,
    media: media.map((url) => ({ url, content_type: 'image/jpeg' })),
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(label: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const v = await fn();
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`timed out waiting for: ${label}`);
}
const one = async <T>(sql: string, params: unknown[]) => (await pool.query(sql, params)).rows[0] as T | undefined;

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
async function check(name: string, fn: () => Promise<string>) {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// ------------------------------------------------------------- scenarios

async function ensureDemoTenant() {
  const existing = await one<{ id: string }>('select tenant_id as id from tracking_numbers where e164_number = $1', [TRACKING]);
  if (existing) return existing.id;
  const t = await one<{ id: string }>(
    `insert into tenants (name, forwarding_number, sms_template_a, sms_template_b, active_ab_test)
     values ('Demo Plumbing Co', $1, 'Sorry we missed your call at {{business_name}}! We will call you right back.',
             'Hi from {{business_name}} — reply with what you need and a good time.', true) returning id`,
    [FORWARD],
  );
  await pool.query(
    `insert into tracking_numbers (tenant_id, e164_number, channel_label) values ($1, $2, 'Google Ads'), ($1, '+12065550101', 'Website'), ($1, $3, 'Yard Signs')`,
    [t!.id, TRACKING, TRACKING_SIGNS],
  );
  return t!.id;
}

async function main() {
  const health = await fetch(`${BASE}/readyz`).catch(() => null);
  if (!health?.ok) throw new Error(`${BASE}/readyz is not ready — is the stack up? (docker compose up -d --build)`);
  const tenantId = await ensureDemoTenant();
  console.log(`\nSimulating against ${BASE}  (tenant ${tenantId})\n`);

  await check('Tampered body is rejected with 401', async () => {
    const r = await fire(evt('call.initiated', { call_control_id: 'x', call_session_id: 'x', from: rand(), to: TRACKING }), { tamper: true });
    assert(r.status === 401, `expected 401, got ${r.status}`);
    return '401 invalid_signature';
  });

  const answeredCaller = rand();
  await check('Answered call: initiated → bridged → hangup = answered, no SMS', async () => {
    const c = call(answeredCaller);
    await fire(c.a('call.initiated', 0));
    await waitFor('call row', () => one('select id from call_logs where call_control_id = $1', [c.legA]));
    await fire(c.b('call.initiated', 1));
    await fire(c.b('call.answered', 7));
    await fire(c.a('call.bridged', 7));
    await fire(c.b('call.hangup', 187, { hangup_cause: 'normal_clearing' }));
    const row = await waitFor('answered', () =>
      one<{ status: string; duration_sec: number }>("select status, duration_sec from call_logs where call_control_id = $1 and ended_at is not null", [c.legA]),
    );
    assert(row.status === 'answered', `status ${row.status}`);
    const n = await one<{ n: number }>("select count(*)::int as n from sms_events where caller_number = $1 and direction = 'outbound'", [answeredCaller]);
    assert(n!.n === 0, `expected 0 SMS, got ${n!.n}`);
    return `answered, ${row.duration_sec}s talk time`;
  });

  const missedCaller = rand();
  let missedHangup: ReturnType<typeof evt> | undefined;
  await check('Missed call: forward leg times out = missed + text-back', async () => {
    const c = call(missedCaller, TRACKING_SIGNS);
    await fire(c.a('call.initiated', 0));
    await waitFor('call row', () => one('select id from call_logs where call_control_id = $1', [c.legA]));
    await fire(c.b('call.initiated', 1));
    missedHangup = c.b('call.hangup', 21, { hangup_cause: 'timeout' });
    await fire(missedHangup);
    const s = await waitFor('text-back', () =>
      one<{ template_variant: string; delivery_status: string; body: string }>(
        "select template_variant, delivery_status, body from sms_events where caller_number = $1 and direction = 'outbound' and delivery_status = 'sent'",
        [missedCaller],
      ),
    );
    assert(/Reply STOP to opt out\./.test(s.body), 'opt-out footer missing');
    return `variant ${s.template_variant}, ${s.delivery_status}`;
  });

  await check('Replayed hangup webhook is de-duplicated (still one SMS)', async () => {
    assert(missedHangup, 'previous scenario failed');
    const r = await fire(missedHangup);
    assert(r.body.status === 'duplicate', `expected duplicate, got ${r.body.status}`);
    await sleep(1500);
    const n = await one<{ n: number }>("select count(*)::int as n from sms_events where caller_number = $1 and direction = 'outbound'", [missedCaller]);
    assert(n!.n === 1, `expected 1 SMS, got ${n!.n}`);
    return 'duplicate acknowledged, 1 SMS';
  });

  await check('Second missed call within cooldown sends no second SMS', async () => {
    const c = call(missedCaller);
    await fire(c.a('call.initiated', 0));
    await waitFor('call row', () => one('select id from call_logs where call_control_id = $1', [c.legA]));
    await fire(c.a('call.hangup', 6, { hangup_cause: 'originator_cancel' }));
    await waitFor('missed', () => one("select id from call_logs where call_control_id = $1 and status = 'missed'", [c.legA]));
    await sleep(1500);
    const n = await one<{ n: number }>("select count(*)::int as n from sms_events where caller_number = $1 and direction = 'outbound'", [missedCaller]);
    assert(n!.n === 1, `expected 1 SMS, got ${n!.n}`);
    return 'suppressed by cooldown';
  });

  await check('Caller MMS reply is logged with media + attributed to its variant', async () => {
    await fire(sms(missedCaller, 'Water heater is leaking, can you come today?', ['https://example.com/leak.jpg']));
    const r = await waitFor('inbound', () =>
      one<{ attributed_variant: string; media_urls: string[] }>("select attributed_variant, media_urls from sms_events where caller_number = $1 and direction = 'inbound'", [missedCaller]),
    );
    assert(r.media_urls.length === 1, 'media missing');
    assert(r.attributed_variant, 'not attributed');
    return `attributed to ${r.attributed_variant}, 1 attachment`;
  });

  const stopCaller = rand();
  await check('STOP → opt-out recorded → next missed call sends ZERO texts', async () => {
    await fire(sms(stopCaller, 'STOP'));
    await waitFor('opt-out', () => one('select id from opt_outs where phone_number = $1', [stopCaller]));
    const c = call(stopCaller);
    await fire(c.a('call.initiated', 0));
    await waitFor('call row', () => one('select id from call_logs where call_control_id = $1', [c.legA]));
    await fire(c.b('call.hangup', 20, { hangup_cause: 'timeout' }));
    await waitFor('missed', () => one("select id from call_logs where call_control_id = $1 and status = 'missed'", [c.legA]));
    await sleep(1500);
    const n = await one<{ n: number }>(
      "select count(*)::int as n from sms_events where caller_number = $1 and direction = 'outbound' and template_variant in ('A','B')",
      [stopCaller],
    );
    assert(n!.n === 0, `expected 0 text-backs, got ${n!.n}`);
    return 'opt-out honoured';
  });

  await check('/metrics exposes the telephony series', async () => {
    const token = process.env.METRICS_TOKEN;
    const res = await fetch(`${BASE}/metrics`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
    assert(res.ok, `/metrics returned ${res.status}`);
    const text = await res.text();
    for (const s of ['webhook_requests_total', 'webhook_processing_duration_seconds', 'calls_total', 'missed_call_sms_total', 'stuck_calls_reconciled_total', 'dlq_jobs_total']) {
      assert(text.includes(s), `missing ${s}`);
    }
    assert(/missed_call_sms_total\{[^}]*outcome="suppressed_opt_out"/.test(text), 'no suppressed_opt_out sample');
    assert(/webhook_requests_total\{[^}]*status="invalid_signature"/.test(text), 'no invalid_signature sample');
    return 'all 6 series present';
  });

  await pool.end();
  const width = Math.max(...results.map((r) => r.name.length));
  for (const r of results) console.log(`${r.ok ? '  PASS' : '  FAIL'}  ${r.name.padEnd(width)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed${failed ? '' : ' ✓'}\n`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
