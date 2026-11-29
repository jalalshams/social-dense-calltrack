# LEARNINGS

Append-only log. **Newest first.** Every bug fix or incident adds an entry (see `CLAUDE.md` →
"Incident & bug-fix protocol"). Format:

```
## YYYY-MM-DD — short title
- **Symptom:** what was observed
- **Root cause:** why
- **Guard:** the test / invariant that now prevents it (file:test name)
- **Compliance impact:** none | describe
```

---

## 2026-11-29 — Design decisions captured at v1.0 build

These are not incidents; they are the non-obvious calls made while building v1.0, recorded so a
future change does not undo them by accident.

- **`call.answered` on the caller's leg is not an answer.** Telnyx may answer the A-leg to bridge a
  transfer. Treating that as "human picked up" would silently suppress every text-back. Only
  `call.bridged` (either leg) or `call.answered` on the forwarded leg connects a call.
  Guard: `test/call-state-machine.test.ts` → "call.answered on the CALLER's leg alone…".
- **Hangup can be processed before `call.initiated`.** Workers run concurrently; a caller who hangs
  up in under a second can produce this order. The hangup creates the row as `missed` and the late
  `initiated` becomes a no-op (no transfer of a finished call). Guard: "hangup processed before
  call.initiated still creates a missed lead".
- **Withheld caller ID** is stored as the literal `anonymous` (DB CHECK allows it on `call_logs`
  only). The call is forwarded and logged, never texted. Guard: "withheld caller ID…".
- **Delivery receipts can beat our own UPDATE** that stores the Telnyx message id. The handler
  re-queues the receipt (max 3 deferrals) instead of dropping it or dead-lettering it.
- **Repeated STOP sends no second confirmation**; carriers penalise confirmation spam.
  Compliance impact: yes — by design. Guard: `test/compliance.test.ts` → "a repeated STOP…".
- **A/B alternation uses an atomic per-tenant counter**, not `Math.random()`: deterministic,
  concurrency-safe, and testable. Guard: "alternates A/B 50/50 deterministically".
- **Known limitation — carrier voicemail.** If the owner's mobile voicemail answers before
  `ring_timeout_sec`, Telnyx sees the forwarded leg answered and the call counts as answered (no
  text-back). Keep `ring_timeout_sec` below the carrier's voicemail pickup (typically 20–25 s);
  the default is 20. Answering-machine detection is out of scope for v1.
