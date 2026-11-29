import { describe, expect, it } from 'vitest';
import { handleFailover, type FailoverEnv } from '../fallback/failover-worker.js';
import { envelope, generateSigningKeys, signBody } from './harness.js';

const keys = generateSigningKeys();
const env: FailoverEnv = {
  TELNYX_PUBLIC_KEY: keys.publicKeyBase64,
  TELNYX_API_KEY: 'KEY-test',
  OPERATOR_ALERT_URL: 'https://ops.test/alert',
  TELNYX_API_BASE_URL: 'https://api.telnyx.test',
  ROUTES: JSON.stringify({ '+12065550100': { forward: '+14255550199', name: 'Acme Plumbing', alert: 'https://tenant.test/alert' } }),
};

function runtime() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { calls, rt: { fetch: fakeFetch, nowMs: Date.now() } };
}

function signedRequest(event: unknown, opts: { tamper?: boolean; ts?: number } = {}) {
  const body = JSON.stringify(event);
  const headers = signBody(keys.privateKey, body, opts.ts);
  return new Request('https://failover.test/', { method: 'POST', headers, body: opts.tamper ? body.replace('+1206', '+1207') : body });
}

describe('failover worker', () => {
  it('rejects unsigned / tampered / stale requests', async () => {
    const { rt } = runtime();
    const ev = envelope('call.initiated', { direction: 'incoming', call_control_id: 'cc', from: '+12065551234', to: '+12065550100' });
    expect((await handleFailover(new Request('https://f.test/', { method: 'POST', body: '{}' }), env, rt)).status).toBe(401);
    expect((await handleFailover(signedRequest(ev, { tamper: true }), env, rt)).status).toBe(401);
    expect((await handleFailover(signedRequest(ev, { ts: Math.floor(Date.now() / 1000) - 600 }), env, rt)).status).toBe(401);
  });

  it('forwards an inbound call straight to the owner when the primary is down, and alerts the operator', async () => {
    const { rt, calls } = runtime();
    const ev = envelope('call.initiated', { direction: 'incoming', call_control_id: 'v3:abc', from: '+12065551234', to: '+12065550100' });
    const res = await handleFailover(signedRequest(ev), env, rt);
    expect(res.status).toBe(200);
    const transfer = calls.find((c) => c.url.includes('/actions/transfer'))!;
    expect(transfer.url).toBe('https://api.telnyx.test/v2/calls/v3%3Aabc/actions/transfer');
    expect(transfer.body).toMatchObject({ to: '+14255550199', from: '+12065551234', command_id: 'transfer:v3:abc' });
    expect(calls.some((c) => c.url === env.OPERATOR_ALERT_URL)).toBe(true);
  });

  it('a missed forwarded call during the outage alerts the tenant with the caller number — and never texts', async () => {
    const { rt, calls } = runtime();
    const state = Buffer.from(JSON.stringify({ fo: 1, caller: '+12065551234', tracking: '+12065550100' })).toString('base64');
    const res = await handleFailover(signedRequest(envelope('call.hangup', { client_state: state, hangup_cause: 'timeout' })), env, rt);
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.url === 'https://tenant.test/alert' && JSON.stringify(c.body).includes('+12065551234'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/v2/messages'))).toBe(false);
  });

  it('inbound SMS (incl. STOP) is alerted and answered 503 so the primary ingests it later', async () => {
    const { rt, calls } = runtime();
    const ev = envelope('message.received', { id: 'm1', from: { phone_number: '+12065551234' }, to: [{ phone_number: '+12065550100' }], text: 'STOP' });
    const res = await handleFailover(signedRequest(ev), env, rt);
    expect(res.status).toBe(503);
    expect(JSON.stringify(calls[0]!.body)).toContain('OPT-OUT');
  });

  it('a call to an unrouted number is alerted, not transferred', async () => {
    const { rt, calls } = runtime();
    const ev = envelope('call.initiated', { direction: 'incoming', call_control_id: 'cc', from: '+12065551234', to: '+19995550000' });
    const res = await handleFailover(signedRequest(ev), env, rt);
    expect(await res.json()).toEqual({ status: 'unrouted' });
    expect(calls.some((c) => c.url.includes('/actions/transfer'))).toBe(false);
  });
});
