import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { importTelnyxPublicKey, verifyTelnyxSignature } from '../src/lib/telnyx-signature.js';
import { createHarness, envelope, generateSigningKeys, metricValue, signBody, type Harness } from './harness.js';

describe('Ed25519 verifier (unit)', () => {
  const { privateKey, publicKeyBase64 } = generateSigningKeys();
  const publicKey = importTelnyxPublicKey(publicKeyBase64);
  const body = Buffer.from('{"data":{"id":"x"}}');
  const now = 1_800_000_000_000;
  const ts = Math.floor(now / 1000);
  const headers = signBody(privateKey, body.toString(), ts);
  const verify = (over: Partial<Parameters<typeof verifyTelnyxSignature>[0]> = {}) =>
    verifyTelnyxSignature({
      rawBody: body,
      signature: headers['telnyx-signature-ed25519'],
      timestamp: headers['telnyx-timestamp'],
      publicKey,
      toleranceSec: 300,
      nowMs: now,
      ...over,
    });

  it('accepts a valid signature', () => expect(verify()).toEqual({ ok: true }));
  it('rejects a tampered body (one byte)', () =>
    expect(verify({ rawBody: Buffer.from('{"data":{"id":"y"}}') })).toEqual({ ok: false, reason: 'bad_signature' }));
  it('rejects re-serialised JSON (whitespace differs from the wire bytes)', () =>
    expect(verify({ rawBody: Buffer.from('{ "data": { "id": "x" } }') }).ok).toBe(false));
  it('rejects timestamps older than 5 minutes', () =>
    expect(verify({ nowMs: now + 301_000 })).toEqual({ ok: false, reason: 'stale_timestamp' }));
  it('rejects timestamps more than 5 minutes in the future', () =>
    expect(verify({ nowMs: now - 301_000 })).toEqual({ ok: false, reason: 'stale_timestamp' }));
  it('accepts at the tolerance edge', () => expect(verify({ nowMs: now + 300_000 }).ok).toBe(true));
  it('rejects a signed timestamp swapped for another (replay with fresh header)', () =>
    expect(verify({ timestamp: String(ts + 1), nowMs: now }).ok).toBe(false));
  it('rejects missing headers', () => {
    expect(verify({ signature: undefined })).toEqual({ ok: false, reason: 'missing_headers' });
    expect(verify({ timestamp: '' })).toEqual({ ok: false, reason: 'missing_headers' });
  });
  it('rejects a signature from a different key', () => {
    const other = generateSigningKeys();
    const forged = signBody(other.privateKey, body.toString(), ts);
    expect(verify({ signature: forged['telnyx-signature-ed25519'] }).ok).toBe(false);
  });
  it('rejects garbage signatures and timestamps without throwing', () => {
    expect(verify({ signature: 'not-base64!!' }).ok).toBe(false);
    expect(verify({ timestamp: '12abc' })).toEqual({ ok: false, reason: 'malformed_timestamp' });
  });
  it('refuses to load a malformed public key', () => expect(() => importTelnyxPublicKey('c2hvcnQ=')).toThrow(/32 bytes/));
});

describe('POST /webhooks/telnyx security', () => {
  let h: Harness;
  beforeAll(async () => (h = await createHarness()));
  afterAll(async () => h.close());
  beforeEach(async () => h.reset());

  const event = () => envelope('call.initiated', { call_control_id: 'cc-1', call_session_id: 's-1', from: '+12065551111', to: '+12065550100' });

  it('valid signature → 200 and the event is recorded', async () => {
    const res = await h.post(event());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted' });
    const { rows } = await h.deps.pool.query('select count(*)::int as n from processed_webhooks');
    expect(rows[0].n).toBe(1);
  });

  it('tampered body → 401, nothing persisted', async () => {
    const body = JSON.stringify(event());
    const headers = signBody(h.privateKey, body);
    const res = await (await import('supertest'))
      .default(h.app.server)
      .post('/webhooks/telnyx')
      .set(headers)
      .set('content-type', 'application/json')
      .send(body.replace('+12065551111', '+12065559999'));
    expect(res.status).toBe(401);
    const { rows } = await h.deps.pool.query('select count(*)::int as n from processed_webhooks');
    expect(rows[0].n).toBe(0);
    expect(await metricValue(h, 'webhook_requests_total', { status: 'invalid_signature' })).toBe(1);
  });

  it('expired timestamp (> 5 min) → 401', async () => {
    const res = await h.post(event(), { timestampSec: Math.floor(Date.now() / 1000) - 301 });
    expect(res.status).toBe(401);
  });

  it('missing signature headers → 401', async () => {
    const res = await (await import('supertest'))
      .default(h.app.server)
      .post('/webhooks/telnyx')
      .set('content-type', 'application/json')
      .send(JSON.stringify(event()));
    expect(res.status).toBe(401);
  });

  it('signed but schema-invalid payload → 400 (never enqueued)', async () => {
    const res = await h.post({ data: { id: 'x' } });
    expect(res.status).toBe(400);
  });

  it('acks in under 150 ms (verify + dedupe + enqueue)', async () => {
    await h.post(event()); // warm connections/JIT
    const timings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await h.post(event());
      timings.push(performance.now() - t0);
      expect(res.status).toBe(200);
    }
    timings.sort((a, b) => a - b);
    expect(timings[Math.floor(timings.length * 0.9)]).toBeLessThan(150);
  });
});
