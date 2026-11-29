import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import supertest from 'supertest';
import { MockAgent } from 'undici';
import { createDeps } from '../src/bootstrap.js';
import { loadConfig } from '../src/config.js';
import { schema } from '../src/db/client.js';
import type { Deps } from '../src/deps.js';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { registerWorkers } from '../src/queue/workers.js';

export const TELNYX_BASE = 'https://api.telnyx.test';
export const ALERTS_BASE = 'https://alerts.test';
export const OPERATOR_URL = `${ALERTS_BASE}/operator`;
export const TENANT_ALERT_URL = `${ALERTS_BASE}/tenant`;

export function generateSigningKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPublic = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { privateKey, publicKeyBase64: rawPublic.toString('base64') };
}

export function signBody(privateKey: KeyObject, body: string, timestampSec = Math.floor(Date.now() / 1000)) {
  const signature = sign(null, Buffer.from(`${timestampSec}|${body}`, 'utf8'), privateKey).toString('base64');
  return { 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': String(timestampSec) };
}

export interface RecordedRequest {
  path: string;
  body: Record<string, unknown>;
}

export interface Harness {
  deps: Deps;
  app: FastifyInstance;
  privateKey: KeyObject;
  telnyxRequests: RecordedRequest[];
  alertRequests: RecordedRequest[];
  /** Make the next N Telnyx API calls fail with HTTP 500. */
  failTelnyx(n: number): void;
  /** Make every request to the operator/tenant alert endpoint fail. */
  failAlerts(on: boolean): void;
  setNow(date: Date | null): void;
  post(event: unknown, opts?: { timestampSec?: number; headers?: Record<string, string> }): Promise<supertest.Response>;
  settle(): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const { privateKey, publicKeyBase64 } = generateSigningKeys();
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    TELNYX_API_KEY: 'KEY-test-not-real',
    TELNYX_PUBLIC_KEY: publicKeyBase64,
    TELNYX_API_BASE_URL: TELNYX_BASE,
    OPERATOR_ALERT_URL: OPERATOR_URL,
    RUN_MIGRATIONS_ON_BOOT: 'false',
    ADMIN_TOKEN: 'admin-test-token',
  });

  const telnyxRequests: RecordedRequest[] = [];
  const alertRequests: RecordedRequest[] = [];
  let telnyxFailures = 0;
  let alertsFailing = false;

  const agent = new MockAgent();
  agent.disableNetConnect();
  agent
    .get(TELNYX_BASE)
    .intercept({ path: () => true, method: 'POST' })
    .reply<object>((opts) => {
      const body = JSON.parse(String(opts.body ?? '{}')) as Record<string, unknown>;
      if (telnyxFailures > 0) {
        telnyxFailures--;
        return { statusCode: 500, data: { errors: [{ code: '10001', detail: 'simulated outage' }] } };
      }
      telnyxRequests.push({ path: opts.path, body });
      return { statusCode: 200, data: { data: { id: `msg-${randomUUID()}`, result: 'ok' } } };
    })
    .persist();
  agent
    .get(ALERTS_BASE)
    .intercept({ path: () => true, method: 'POST' })
    .reply<object>((opts) => {
      if (alertsFailing) return { statusCode: 503, data: { error: 'down' } };
      alertRequests.push({ path: opts.path, body: JSON.parse(String(opts.body ?? '{}')) as Record<string, unknown> });
      return { statusCode: 200, data: { ok: true } };
    })
    .persist();

  let fixedNow: Date | null = null;
  const deps = await createDeps(config, {
    dispatcher: agent,
    logger: createLogger('silent'),
    defaultMetrics: false,
    now: () => fixedNow ?? new Date(),
  });
  await registerWorkers(deps, { pollingIntervalSeconds: 0.5 });
  const app = await buildApp(deps);
  await app.ready();

  const harness: Harness = {
    deps,
    app,
    privateKey,
    telnyxRequests,
    alertRequests,
    failTelnyx: (n) => (telnyxFailures = n),
    failAlerts: (on) => (alertsFailing = on),
    setNow: (d) => (fixedNow = d),
    async post(event, opts = {}) {
      const body = JSON.stringify(event);
      const headers = { ...signBody(privateKey, body, opts.timestampSec), ...(opts.headers ?? {}) };
      return supertest(app.server).post('/webhooks/telnyx').set(headers).set('content-type', 'application/json').send(body);
    },
    async settle() {
      // Keep draining until a full pass processes nothing: jobs spawn jobs (event → command → ...).
      for (let i = 0; i < 10; i++) {
        const r = await deps.boss.drain({ timeoutSeconds: 20 });
        if (r.processed === 0 && r.failed === 0) return;
      }
    },
    async reset() {
      await deps.pool.query(
        'truncate table optimization_reports, opt_outs, sms_events, call_logs, tracking_numbers, tenants, processed_webhooks restart identity cascade',
      );
      await deps.boss.deleteAllJobs();
      telnyxRequests.length = 0;
      alertRequests.length = 0;
      telnyxFailures = 0;
      alertsFailing = false;
      fixedNow = null;
      deps.metrics.registry.resetMetrics();
    },
    async close() {
      await app.close();
      await deps.boss.stop({ graceful: false, timeout: 2000 });
      await deps.pool.end();
      await agent.close();
    },
  };
  return harness;
}

// ---------------------------------------------------------------- fixtures

export const TRACKING_GOOGLE = '+12065550100';
export const TRACKING_SIGNS = '+12065550101';
export const OWNER_MOBILE = '+14255550199';

export async function seedTenant(h: Harness, overrides: Partial<typeof schema.tenants.$inferInsert> = {}) {
  const [tenant] = await h.deps.db
    .insert(schema.tenants)
    .values({
      name: 'Acme Plumbing',
      forwardingNumber: OWNER_MOBILE,
      smsTemplateA: 'Sorry we missed your call at {{business_name}}! How can we help?',
      alertWebhookUrl: TENANT_ALERT_URL,
      ...overrides,
    })
    .returning();
  const numbers = await h.deps.db
    .insert(schema.trackingNumbers)
    .values([
      { tenantId: tenant!.id, e164Number: TRACKING_GOOGLE, channelLabel: 'Google Ads' },
      { tenantId: tenant!.id, e164Number: TRACKING_SIGNS, channelLabel: 'Yard Signs' },
    ])
    .returning();
  return { tenant: tenant!, google: numbers[0]!, signs: numbers[1]! };
}

export function envelope(eventType: string, payload: Record<string, unknown>, opts: { id?: string; occurredAt?: Date } = {}) {
  return {
    data: {
      record_type: 'event',
      id: opts.id ?? randomUUID(),
      event_type: eventType,
      occurred_at: (opts.occurredAt ?? new Date()).toISOString(),
      payload,
    },
    meta: { attempt: 1, delivered_to: 'https://calltrack.test/webhooks/telnyx' },
  };
}

/**
 * Drives one Telnyx call the way the real platform does: leg A (caller → tracking number),
 * our transfer creates leg B (→ owner's mobile) whose webhooks carry our target_leg_client_state.
 */
export class CallSim {
  readonly legA = `v3:legA-${randomUUID()}`;
  readonly legB = `v3:legB-${randomUUID()}`;
  readonly session = randomUUID();
  private readonly base = Date.now() - 5 * 60_000;

  constructor(
    private readonly h: Harness,
    readonly from: string,
    readonly to: string = TRACKING_GOOGLE,
  ) {}

  at(offsetSec: number): Date {
    return new Date(this.base + offsetSec * 1000);
  }

  event(type: string, leg: 'A' | 'B', offsetSec: number, extra: Record<string, unknown> = {}, id?: string) {
    const transfer = this.transferBody();
    const payload =
      leg === 'A'
        ? {
            call_control_id: this.legA,
            call_leg_id: `leg-${this.legA}`,
            call_session_id: this.session,
            direction: 'incoming',
            from: this.from,
            to: this.to,
            client_state: (transfer?.client_state as string | undefined) ?? null,
          }
        : {
            call_control_id: this.legB,
            call_leg_id: `leg-${this.legB}`,
            call_session_id: this.session,
            direction: 'outgoing',
            from: this.from,
            to: OWNER_MOBILE,
            client_state: (transfer?.target_leg_client_state as string | undefined) ?? null,
          };
    return envelope(type, { ...payload, ...extra }, { occurredAt: this.at(offsetSec), ...(id ? { id } : {}) });
  }

  async send(type: string, leg: 'A' | 'B', offsetSec: number, extra: Record<string, unknown> = {}) {
    const res = await this.h.post(this.event(type, leg, offsetSec, extra));
    if (res.status !== 200) throw new Error(`webhook ${type} returned ${res.status}`);
    await this.h.settle();
    return res;
  }

  transferBody(): Record<string, unknown> | undefined {
    return this.h.telnyxRequests.find((r) => r.path === `/v2/calls/${encodeURIComponent(this.legA)}/actions/transfer`)?.body;
  }
}

export function inboundSms(from: string, text: string, opts: { to?: string; media?: string[]; id?: string; occurredAt?: Date } = {}) {
  return envelope(
    'message.received',
    {
      id: opts.id ?? randomUUID(),
      direction: 'inbound',
      type: opts.media?.length ? 'MMS' : 'SMS',
      from: { phone_number: from },
      to: [{ phone_number: opts.to ?? TRACKING_GOOGLE }],
      text,
      media: (opts.media ?? []).map((url) => ({ url, content_type: 'image/jpeg' })),
    },
    opts.occurredAt ? { occurredAt: opts.occurredAt } : {},
  );
}

export const messagesTo = (h: Harness, to: string) => h.telnyxRequests.filter((r) => r.path === '/v2/messages' && r.body.to === to);

export async function metricValue(h: Harness, name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = (await h.deps.metrics.registry.getMetricsAsJSON()).find((m) => m.name === name);
  if (!metric) return 0;
  return metric.values
    .filter((v) => Object.entries(labels).every(([k, val]) => String((v.labels as Record<string, unknown>)[k]) === val))
    .filter((v) => !('metricName' in v) || v.metricName === name || v.metricName === undefined)
    .reduce((sum, v) => sum + v.value, 0);
}
