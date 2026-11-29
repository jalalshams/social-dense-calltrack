# Social Dense Calltrack

**Missed-call text-back and call tracking for local service businesses.** One small, deterministic
TypeScript service on Telnyx + Postgres: every call to a tracking number is forwarded to the
owner's mobile and logged by marketing channel. When nobody picks up, the caller gets a compliant
text within seconds, and the owner gets the lead.

No AI voice bot, no CRM, no Redis, no paid SaaS beyond the phone carrier.

```
Fastify 5 · TypeScript · Node 22 · PostgreSQL 16 · Drizzle ORM · pg-boss 12 (queue + cron on Postgres)
prom-client · Prometheus · Grafana · Pino · Docker Compose · Cloudflare Worker (failover)
```

---

## How a call flows

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller
    participant T as Telnyx
    participant W as /webhooks/telnyx
    participant DB as Postgres (+ pg-boss)
    participant K as Workers
    participant O as Owner's mobile

    C->>T: dials tracking number (e.g. "Google Ads" line)
    T->>W: call.initiated (Ed25519-signed)
    W->>W: verify signature on raw bytes, check timestamp is under 5 min old
    W->>DB: one transaction: insert processed_webhooks(data.id) + enqueue job
    W-->>T: 200 OK (under 150 ms)
    DB->>K: telnyx-events job
    K->>DB: call_logs row = initiated, enqueue transfer (outbox)
    K->>T: transfer(to=owner, timeout=ring_timeout_sec, command_id="transfer:<ccid>")
    T->>O: rings owner's mobile (leg B)

    alt Owner answers
        T->>W: call.answered / call.bridged
        K->>DB: status = bridged / answered
        T->>W: call.hangup
        K->>DB: status = answered (terminal), duration logged
    else No answer / busy / rejected / caller gives up
        T->>W: call.hangup (leg B: timeout)
        K->>DB: status = missed (terminal), enqueue SMS + owner alert + hangup leg A
        K->>DB: lock caller, check opt_outs, check cooldown, pick A/B variant
        K->>T: send SMS "... Reply STOP to opt out."
        T->>C: text-back
        C->>T: replies (text / photo)
        T->>W: message.received
        K->>DB: log reply, credit it to the A/B variant (within 24h)
        K->>O: lead alert (webhook / Telegram / email)
    end
```

### The guarantees

| Guarantee | How |
|---|---|
| Forged or replayed webhooks are rejected | Ed25519 over `{timestamp}\|{raw body}` before JSON parsing. Requests more than 5 minutes off are rejected (`401`). |
| Telnyx never times out on us | The handler only verifies, de-duplicates, enqueues and acks. All logic runs in pg-boss workers. p90 is asserted under 150 ms in tests. |
| No lost or duplicated work | `processed_webhooks` de-duplicates. Jobs are enqueued **in the same transaction** as the state change (transactional outbox). |
| A late webhook can't corrupt a call | Monotonic state machine keyed on `occurred_at`. Finished calls are immutable. A per-call-session advisory lock serialises events. |
| No spam | One text per missed call (`sms_events.call_log_id` unique). One text per caller per `cooldown_minutes`, checked under a per-caller lock. |
| A2P 10DLC compliance | Opt-outs are checked on every send attempt. STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT (plus OPT OUT/REVOKE) opt the caller out with exactly one confirmation. START/UNSTOP opts them back in. HELP/INFO replies. The STOP footer is added automatically. |
| Idempotent carrier commands | Every Call Control command carries a deterministic `command_id`. |
| Self-healing | Docker healthchecks + `restart: unless-stopped`. Graceful SIGTERM drain. A stuck-call sweeper runs every 5 min. Dead-lettered jobs page the operator. Cloudflare failover Worker. |
| Bounded self-improvement | A weekly audit gives rule-based recommendations. Its only automatic action is a safety brake: pausing an A/B test that drives opt-outs. |

---

## Local setup

Prerequisites: Node 22+, Docker Desktop.

```powershell
npm ci
npm run keys:dev            # creates .env with a dev Ed25519 keypair + admin/metrics tokens
docker compose up -d --build --wait
npm run seed -- --demo      # demo tenant + prints its dashboard token (shown once)
npm run simulate            # signed webhooks → verifies DB rows and /metrics (8 checks)
```

| URL | What |
|---|---|
| http://localhost:3100/dashboard | Tenant dashboard. In the browser prompt, any username works; the password is the dashboard token. |
| http://localhost:3100/dashboard?tenant=&lt;uuid&gt; | Operator view (Bearer `ADMIN_TOKEN`) |
| http://localhost:3100/metrics | Prometheus metrics (Bearer `METRICS_TOKEN`) |
| http://localhost:3100/healthz, /readyz | Liveness / readiness (`/readyz` checks Postgres, returns 503 while draining) |
| http://localhost:3200 | Grafana. The "Calltrack — Telephony" dashboard is provisioned and set as home. Login comes from `.env`. |
| http://localhost:9090 | Prometheus |

`TELNYX_DRY_RUN=true` (the default in `.env.example`) logs Telnyx commands instead of calling the
API, so the whole loop runs locally without a Telnyx account. `make help` lists shortcuts.

### Tests

```powershell
npm run typecheck; npm run lint; npm test
```

The tests run against a **real Postgres 16**. `docker-compose.test.yml` on port 5434 is booted
automatically. Telnyx and the alert endpoints are mocked with undici `MockAgent`. The suite has
102 tests covering crypto, the state machine, out-of-order events, idempotency, cooldowns, 10DLC,
the sweeper, the DLQ, A/B, the weekly audit, the dashboard, metrics and the failover worker.

---

## Going live (per tenant)

1. **Telnyx:** buy one number per marketing channel. Create a **Call Control Application** and a
   **Messaging Profile**, both with webhook URL `https://<host>/webhooks/telnyx` and failover URL
   = the Cloudflare Worker (below). Assign the numbers to both.
2. **10DLC:** register the brand and campaign, link the numbers, and store the campaign ID in
   `tenants.ten_dlc_campaign_id`. Don't send texts before the campaign is approved.
3. **`.env`:** set the real `TELNYX_API_KEY` and the portal's `TELNYX_PUBLIC_KEY`,
   `TELNYX_DRY_RUN=false`, `OPERATOR_ALERT_URL`, strong `ADMIN_TOKEN`/`METRICS_TOKEN`/Grafana
   password, and copy `METRICS_TOKEN` into `observability/prometheus/metrics_token`.
   - If the Messaging Profile's built-in STOP auto-reply is on, set `SEND_KEYWORD_REPLIES=false`
     so callers don't get two confirmations.
4. **Tenant:**
   ```powershell
   npm run seed -- --name "Acme Plumbing" --forward +14255550199 --number "+12065550100=Google Ads" --number "+12065550101=Yard Signs" --alert telegram:123456789
   ```
   Templates support `{{business_name}}` and `{{tracking_number}}`. Add `--template-b "…" --ab` to
   start an A/B test.
5. Put TLS in front (Caddy, Cloudflare Tunnel or nginx). Only the app port should be public.
   Postgres, Prometheus and Grafana are bound to `127.0.0.1` by design.

**Voicemail caveat:** if the owner's carrier voicemail answers before `ring_timeout_sec`, the call
counts as answered and no text goes out. Keep `ring_timeout_sec` (default 20) below the carrier's
voicemail pickup time, which is usually 20–25 s.

---

## Failover Worker

`fallback/failover-worker.ts` is a standalone Cloudflare Worker for Telnyx's
`webhook_failover_url`. Telnyx only calls it when the VPS is unreachable. It has no dependencies,
uses Web Crypto Ed25519, and makes the free Workers plan more than enough.

| Event while the primary is down | Failover behaviour |
|---|---|
| Inbound call | Verifies the signature and transfers straight to the owner using a static `ROUTES` map. Uses the same `command_id` scheme as the primary. Alerts the operator. |
| Forwarded leg unanswered | Alerts the tenant and the operator with the caller's number ("please call back"). **Never texts:** without the DB it can't check opt-outs or cooldowns. |
| Inbound SMS (including STOP) | Alerts the operator, then answers `503` so Telnyx redelivers to the primary after recovery. Opt-outs must land in `opt_outs`. Confirm Telnyx's webhook retry policy for your account. |

```powershell
cd fallback
npx wrangler secret put TELNYX_API_KEY
npx wrangler secret put TELNYX_PUBLIC_KEY
npx wrangler secret put ROUTES
npx wrangler secret put OPERATOR_ALERT_URL
npx wrangler deploy
```

`ROUTES` is JSON:
`{"+12065550100":{"forward":"+14255550199","name":"Acme Plumbing","alert":"https://hooks…"}}`.

---

## Observability

| Metric | Labels | Use |
|---|---|---|
| `webhook_requests_total` | `event_type`, `status` (`accepted`, `duplicate`, `invalid_signature`, `invalid_payload`) | Ingress health. A spike in `invalid_signature` means a wrong key or an attack. |
| `webhook_processing_duration_seconds` | `event_type` | Ack latency against the 150 ms budget |
| `calls_total` | `tenant_id`, `channel`, `status` | Answered/missed by channel, which is the client's ROI story |
| `missed_call_sms_total` | `tenant_id`, `outcome` (`sent`, `suppressed_opt_out`, `suppressed_cooldown`, `skipped_no_caller_id`, `failed`) | Text-back funnel and compliance evidence |
| `stuck_calls_reconciled_total` | — | Lost-webhook detector |
| `dlq_jobs_total` | `queue` | Anything that exhausted its retries |
| `telnyx_commands_total`, `optimization_recommendations_total` | — | Carrier command health, audit output |

Logs are Pino JSON with redaction. Phone numbers are masked (`+1206***1234`), and message bodies,
signatures and API keys are never logged.

---

## Weekly self-audit (Sundays 00:00 UTC)

The audit runs per tenant, stores a row in `optimization_reports`, and sends a digest to the
tenant's alert target.

| Rule | Trigger | Action |
|---|---|---|
| Ring-timeout tuning | ≥5 missed calls and more than 30% of missed callers hang up before `ring_timeout_sec − 3s` | Recommends a lower timeout, based on the median early hangup |
| Copy / opt-out guard | Opt-out rate above 5% | Flags the template. **Auto-pauses the A/B test** if one variant drives more than 2x the opt-outs (the only automatic action) |
| A/B winner | Each variant has ≥20 sends (28-day window) and one has a ≥15% relative reply lift | Recommends promoting the winner. A human promotes it. |
| Dead channel | An active tracking number older than 14 days with 0 calls in 14 days | Flags the ad, sign or listing to check |

---

## Unit economics (per tenant, US, Telnyx list prices — check current pricing)

| Item | Typical | Note |
|---|---|---|
| Local number | ~$1/mo each | 3 channels ≈ $3/mo |
| Inbound + forwarded minutes | ~$0.002 + ~$0.005/min | 300 calls × 3 min ≈ $6/mo |
| SMS out/in + carrier fees | ~$0.004 + ~$0.003 carrier fee | 100 text-backs + replies ≈ $1.50/mo |
| 10DLC | one-time brand fee + ~$2–10/mo campaign | passed through |
| Infra | 1 small VPS (~$6–12/mo) runs **many** tenants; Worker is free | Postgres is the only stateful dependency |

**Marginal cost ≈ $10–20 per tenant per month** before 10DLC. Priced at $99–$199/month, or bundled
into the Growth retainer (studio manual §17), gross margin is above 85%. The pitch is the
dashboard: *"1 in 4 calls from your Google Ads line went unanswered; 60% of those callers texted
back within an hour."*

---

## Repo map

```
src/http/        webhooks · dashboard · metrics · health        src/domain/   calls · sms · sweeper · audit · commands
src/queue/       queues, retry policy, workers, DLQ             src/lib/      signature · telnyx client · compliance · alerts
src/db/          Drizzle schema, withTx, migrator → drizzle/    fallback/     Cloudflare failover Worker
observability/   Prometheus + Grafana provisioning              scripts/      keys:dev · seed · simulate · migrate
test/            Vitest suites + CallSim harness                docs/         LEARNINGS.md (incident log)
```

Contributing rules (invariants, the test-first bug-fix protocol, LEARNINGS entries) are in
[CLAUDE.md](CLAUDE.md).

---

<sub>Powered by [Social Dense](https://socialdense.agency)</sub>
