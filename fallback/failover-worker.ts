/**
 * Calltrack failover — Cloudflare Worker for Telnyx `webhook_failover_url`.
 *
 * Telnyx calls this ONLY when the primary webhook URL (the VPS) fails. It is deliberately
 * stateless and dumb: its single job is that no caller hits dead air and no lead is silently lost.
 *
 *   call.initiated (inbound)  → transfer straight to the tenant's mobile (from ROUTES) + operator alert
 *   call.hangup (forward leg) → if unanswered, alert operator + tenant with the caller's number
 *   message.received          → alert operator, then answer 503 so Telnyx redelivers to the
 *                               primary once it recovers (STOP must reach the opt-out table)
 *
 * It never sends a text-back: without the database it cannot check opt-outs or cooldowns, and
 * compliance beats convenience. Uses only Web Platform APIs (Web Crypto Ed25519, fetch).
 *
 * Env (wrangler secrets / vars):
 *   TELNYX_PUBLIC_KEY   Base64 Ed25519 public key (same as the primary)
 *   TELNYX_API_KEY      Telnyx API key (secret)
 *   ROUTES              JSON: {"+12065550100": {"forward": "+14255550199", "name": "Acme Plumbing", "alert": "https://..."}}
 *   OPERATOR_ALERT_URL  JSON-webhook URL for the operator (Social Dense)
 *   TELNYX_API_BASE_URL optional, default https://api.telnyx.com
 */

export interface FailoverEnv {
  TELNYX_PUBLIC_KEY: string;
  TELNYX_API_KEY: string;
  ROUTES: string;
  OPERATOR_ALERT_URL?: string;
  TELNYX_API_BASE_URL?: string;
}

interface Route {
  forward: string;
  name: string;
  alert?: string;
}

export interface FailoverRuntime {
  fetch: typeof fetch;
  nowMs: number;
}

const TOLERANCE_SEC = 300;
const E164 = /^\+[1-9]\d{6,14}$/;

export async function handleFailover(request: Request, env: FailoverEnv, rt: FailoverRuntime): Promise<Response> {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });

  const raw = new Uint8Array(await request.arrayBuffer());
  const signature = request.headers.get('telnyx-signature-ed25519');
  const timestamp = request.headers.get('telnyx-timestamp');
  if (!(await verify(raw, signature, timestamp, env.TELNYX_PUBLIC_KEY, rt.nowMs))) {
    return new Response('invalid signature', { status: 401 });
  }

  let event: { data?: { id?: string; event_type?: string; payload?: Record<string, unknown> } };
  try {
    event = JSON.parse(new TextDecoder().decode(raw)) as typeof event;
  } catch {
    return new Response('invalid json', { status: 400 });
  }
  const type = event.data?.event_type ?? '';
  const p = event.data?.payload ?? {};
  const routes = parseRoutes(env.ROUTES);
  const base = env.TELNYX_API_BASE_URL ?? 'https://api.telnyx.com';

  const alert = async (url: string | undefined, title: string, lines: string[]) => {
    if (!url) return;
    try {
      await rt.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'failover', title, lines, text: `${title}\n${lines.join('\n')}`, sentAt: new Date(rt.nowMs).toISOString() }),
      });
    } catch {
      /* alerting is best effort; never block the call path */
    }
  };

  if (type === 'call.initiated' && p.direction === 'incoming') {
    const to = String(p.to ?? '');
    const from = String(p.from ?? '');
    const callControlId = String(p.call_control_id ?? '');
    const route = routes[to];
    if (!route || !callControlId) {
      await alert(env.OPERATOR_ALERT_URL, 'Calltrack FAILOVER: call to unrouted number', [`To ${to}. Primary is down and no failover route exists.`]);
      return Response.json({ status: 'unrouted' });
    }
    const res = await rt.fetch(`${base}/v2/calls/${encodeURIComponent(callControlId)}/actions/transfer`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        to: route.forward,
        from: E164.test(from) ? from : to,
        timeout_secs: 20,
        // Same id scheme as the primary, so if both ever act on one call Telnyx de-duplicates.
        command_id: `transfer:${callControlId}`,
        target_leg_client_state: b64(JSON.stringify({ fo: 1, caller: from, tracking: to })),
      }),
    });
    await alert(env.OPERATOR_ALERT_URL, 'Calltrack FAILOVER active: primary unreachable', [
      `Forwarded a call for ${route.name} directly (transfer ${res.ok ? 'ok' : `failed ${res.status}`}).`,
      'Calls are still reaching owners, but tracking and text-backs are paused until the VPS recovers.',
    ]);
    return Response.json({ status: res.ok ? 'transferred' : 'transfer_failed' });
  }

  if (type === 'call.hangup') {
    const state = parseState(p.client_state);
    const cause = String(p.hangup_cause ?? '');
    const unanswered = ['timeout', 'busy', 'call_rejected', 'no_answer', 'originator_cancel', 'unallocated_number'].includes(cause);
    if (state?.fo && unanswered) {
      const route = routes[state.tracking];
      const lines = [`Missed call from ${state.caller} (${cause}) while the primary was down. No auto-text was sent — please call them back.`];
      await alert(route?.alert, `Missed call — ${route?.name ?? state.tracking}`, lines);
      await alert(env.OPERATOR_ALERT_URL, `Calltrack FAILOVER: missed call for ${route?.name ?? state.tracking}`, lines);
    }
    return Response.json({ status: 'noted' });
  }

  if (type === 'message.received') {
    const from = (p.from as { phone_number?: string } | undefined)?.phone_number ?? 'unknown';
    const text = String(p.text ?? '');
    const isStop = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt out|optout|revoke)[.!?\s]*$/i.test(text);
    await alert(env.OPERATOR_ALERT_URL, `Calltrack FAILOVER: inbound text${isStop ? ' — OPT-OUT' : ''}`, [
      `From ${from}${isStop ? ' — this is an opt-out keyword.' : ''}`,
      'Returned 503 so Telnyx redelivers to the primary when it recovers.',
    ]);
    // Not acknowledged on purpose: the primary must ingest it (opt-outs, lead threads).
    return new Response('deferred to primary', { status: 503, headers: { 'retry-after': '60' } });
  }

  return Response.json({ status: 'ignored' });
}

async function verify(body: Uint8Array, signature: string | null, timestamp: string | null, publicKeyB64: string, nowMs: number): Promise<boolean> {
  if (!signature || !timestamp || !/^\d{9,11}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > TOLERANCE_SEC) return false;
  try {
    const key = await crypto.subtle.importKey('raw', fromB64(publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    const prefix = new TextEncoder().encode(`${timestamp}|`);
    const message = new Uint8Array(prefix.length + body.length);
    message.set(prefix, 0);
    message.set(body, prefix.length);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64(signature), message);
  } catch {
    return false;
  }
}

function parseRoutes(json: string): Record<string, Route> {
  try {
    return JSON.parse(json) as Record<string, Route>;
  } catch {
    return {};
  }
}

function parseState(value: unknown): { fo: number; caller: string; tracking: string } | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return JSON.parse(atob(value)) as { fo: number; caller: string; tracking: string };
  } catch {
    return null;
  }
}

function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.trim());
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64(s: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

export default {
  fetch(request: Request, env: FailoverEnv): Promise<Response> {
    return handleFailover(request, env, { fetch: (...args) => fetch(...args), nowMs: Date.now() });
  },
};
