import supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/http/auth.js';
import { CallSim, createHarness, inboundSms, seedTenant, type Harness } from './harness.js';

const TOKEN = 'cdt_tenant-token-for-tests';

describe('dashboard', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  async function seedActivity() {
    const seeded = await seedTenant(h, { dashboardTokenHash: hashToken(TOKEN), activeAbTest: true, smsTemplateB: 'B: call you right back' });
    const answered = new CallSim(h, '+12065551001');
    await answered.send('call.initiated', 'A', 0);
    await answered.send('call.bridged', 'A', 5);
    await answered.send('call.hangup', 'A', 65, { hangup_cause: 'normal_clearing' });
    const missed = new CallSim(h, '+12065551002', '+12065550101');
    await missed.send('call.initiated', 'A', 0);
    await missed.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    await h.post(inboundSms('+12065551002', 'Can you come Tuesday? <script>alert(1)</script>', { to: '+12065550101' }));
    await h.settle();
    return seeded;
  }

  const get = (path: string) => supertest(h.app.server).get(path);

  it('requires auth: no credentials → 401 with a Basic challenge', async () => {
    await seedTenant(h, { dashboardTokenHash: hashToken(TOKEN) });
    const res = await get('/dashboard');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Basic /);
  });

  it('rejects a wrong token', async () => {
    await seedTenant(h, { dashboardTokenHash: hashToken(TOKEN) });
    expect((await get('/dashboard').set('authorization', 'Bearer nope')).status).toBe(401);
  });

  it('renders channels, answer rate, peak hours, variants and missed threads (Bearer)', async () => {
    await seedActivity();
    const res = await get('/dashboard?days=7').set('authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    const html = res.text;
    expect(html).toContain('Acme Plumbing');
    expect(html).toContain('Google Ads');
    expect(html).toContain('Yard Signs');
    expect(html).toContain('50%'); // 1 answered of 2 connected-or-missed
    expect(html).toContain('Peak call hours');
    expect(html).toContain('Variant A');
    expect(html).toContain('(206) 555-1002'); // missed caller thread
    expect(html).toContain('Can you come Tuesday?');
    expect(html).not.toContain('<script>alert(1)</script>'); // escaped
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Powered by <a href="https://socialdense.agency"');
    expect(html).not.toContain('555-0199'); // owner's private mobile never rendered
  });

  it('accepts Basic auth (password = token) so owners can open it in a browser', async () => {
    await seedActivity();
    const basic = Buffer.from(`owner:${TOKEN}`).toString('base64');
    expect((await get('/dashboard').set('authorization', `Basic ${basic}`)).status).toBe(200);
  });

  it('tenant isolation: a token only ever shows its own tenant', async () => {
    await seedActivity();
    const other = await h.deps.pool.query(
      "insert into tenants (name, forwarding_number, sms_template_a, dashboard_token_hash) values ('Rival HVAC', '+14255550123', 'x', $1) returning id",
      [hashToken('cdt_rival')],
    );
    const res = await get(`/dashboard?tenant=${(await h.deps.pool.query('select id from tenants limit 1')).rows[0].id}`).set('authorization', 'Bearer cdt_rival');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Rival HVAC');
    expect(res.text).not.toContain('Acme Plumbing'); // ?tenant= is ignored for tenant tokens
    expect(other.rows[0].id).toBeDefined();
  });

  it('operator ADMIN_TOKEN can view any tenant via ?tenant=', async () => {
    const { tenant } = await seedActivity();
    expect((await get('/dashboard').set('authorization', 'Bearer admin-test-token')).status).toBe(400);
    const res = await get(`/dashboard?tenant=${tenant.id}`).set('authorization', 'Bearer admin-test-token');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Acme Plumbing');
  });

  it('validates the query string', async () => {
    await seedTenant(h, { dashboardTokenHash: hashToken(TOKEN) });
    expect((await get('/dashboard?days=13').set('authorization', `Bearer ${TOKEN}`)).status).toBe(400);
  });
});

describe('/metrics', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  it('exposes every required series after real traffic', async () => {
    await seedTenant(h);
    const sim = new CallSim(h, '+12065551003');
    await sim.send('call.initiated', 'A', 0);
    await sim.send('call.hangup', 'B', 20, { hangup_cause: 'timeout' });
    const res = await supertest(h.app.server).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    for (const series of [
      'webhook_requests_total{event_type="call.initiated",status="accepted"} 1',
      'webhook_processing_duration_seconds_bucket',
      'calls_total{tenant_id=',
      'missed_call_sms_total{tenant_id=',
      'outcome="sent"} 1',
      'stuck_calls_reconciled_total',
      'dlq_jobs_total',
    ]) {
      expect(res.text).toContain(series);
    }
  });
});
