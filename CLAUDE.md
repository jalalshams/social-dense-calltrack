# CLAUDE.md — Social Dense Calltrack

Missed-call text-back + call-tracking microservice (Telnyx). Internal Social Dense product, not a
client website: the studio-level CLAUDE.md phase gates do not apply to work inside this folder.
This file is the contract for any agent or human changing this repo.

## What this service is (and refuses to become)

One deterministic service: inbound call on a tracking number → forward to the owner's mobile →
log the CDR by channel → if unanswered, text the caller back → handle replies and 10DLC keywords →
tell the owner. **No AI voice bots, no CRM, no new paid SaaS.** A feature that needs one is a
different product. Push back on scope creep the same way the studio manual does (§13).

## Architectural invariants — never break these

1. **Signature before parsing.** `/webhooks/telnyx` verifies Ed25519 over the *raw bytes*
   (`{timestamp}|{raw_body}`) before `JSON.parse`. Never add a global JSON parser to that scope.
2. **Fast ack.** The webhook handler does exactly: verify → Zod envelope → one transaction
   (insert `processed_webhooks` + enqueue) → 200. Business logic lives in workers. Budget 150 ms
   (asserted in `test/signature.test.ts`).
3. **Transactional outbox.** Any job enqueued as a consequence of a DB write is sent with
   `{ db: tx.boss }` inside the same `withTx`. Never `boss.send` after a commit for state-driven jobs.
4. **Call state is monotonic.** Terminal rows (`ended_at` set) are immutable. Non-terminal
   transitions only go up `RANK` and only for `occurred_at >= last_event_at`. Every event of a call
   session runs under `pg_advisory_xact_lock('call:<session>')`. See `src/domain/calls.ts`.
5. **Only `call.bridged` (either leg) or `call.answered` on the forwarded leg means a human
   answered.** `call.answered` on the caller's leg does not.
6. **Deterministic `command_id`** on every Call Control command: `transfer:<ccid>`, `hangup:<ccid>`.
7. **Opt-out is checked on every send attempt**, including retries of a queued row. STOP always
   wins, even for inactive tenants. Compliance replies (STOP/START/HELP) are the only texts that
   bypass the opt-out check, and STOP confirms exactly once.
8. **Every outbound A/B text gets `Reply STOP to opt out.`** via `ensureOptOutFooter`.
9. **One text-back per call** (`sms_events.call_log_id` unique) and **one per caller per cooldown**
   (checked under `pg_advisory_xact_lock('sms:<tenant>:<caller>')`).
10. **Never log secrets or full phone numbers.** Use `maskPhone()`. Never log message bodies or raw
    payloads. Never put `forwarding_number` (owner's private mobile) in any text to a caller.
11. **The self-audit recommends; it does not act** — except the single safety brake (auto-pause an
    A/B test whose variant drives >2x opt-outs). No code path may rewrite templates, timeouts or
    numbers automatically.
12. **No module singletons.** Everything flows through `Deps` (`src/deps.ts`) so tests build their own.

## Testing rules

- `npm test` runs Vitest against a **real Postgres 16** (`docker-compose.test.yml`, port 5434,
  auto-started by `test/global-setup.ts`). Do not replace it with pg-mem or mocks: advisory locks,
  unique constraints and the outbox are the guarantees under test.
- Telnyx and alert endpoints are mocked with **undici `MockAgent`** passed as `dispatcher` — never
  monkey-patch `fetch`, never hit the network (`disableNetConnect`).
- Drive calls through `CallSim` (`test/harness.ts`) so tests exercise the real webhook route,
  signature check, queue and workers. Call domain functions directly only for pure rules.
- `harness.settle()` drains pg-boss until quiet. Never use bare `setTimeout` waits unless a test is
  explicitly about retry backoff.
- Before declaring work done: `npm run typecheck && npm run lint && npm test` — all green.

## Incident & bug-fix protocol (the repository self-improvement loop)

Every bug fix or production incident, without exception:
1. **Write the failing regression test first** — reproduce with `CallSim` or a unit test.
2. Fix the code until it passes; run the full suite.
3. **Append an entry to `docs/LEARNINGS.md`** (newest first): date, symptom, root cause, the
   invariant or test that now guards it. If the lesson changes an invariant, update this file too.
4. If it touched compliance (opt-outs, keywords, footers), say so explicitly in the entry.

A fix without a regression test and a LEARNINGS entry is not done.

## Layout

```
src/http/        Fastify routes (webhooks, health, dashboard, metrics)
src/domain/      calls (state machine) · sms (text-back, inbound, keywords) · sweeper · audit · commands
src/queue/       pg-boss queues, retry policy, worker registration, DLQ handler
src/lib/         telnyx-signature · telnyx-client · sms-compliance · alerts · phone
src/db/          Drizzle schema, withTx/advisoryLock, migrator  →  drizzle/ (generated SQL)
fallback/        Cloudflare Worker for Telnyx webhook_failover_url
observability/   Prometheus + Grafana provisioning
scripts/         migrate · seed-tenant · dev-keys · simulate-webhooks
```

## Schema changes

Edit `src/db/schema.ts` → `npm run db:generate` → commit the new `drizzle/*.sql`. Never edit an
applied migration. Migrations run on boot (`RUN_MIGRATIONS_ON_BOOT`).
