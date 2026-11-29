import { and, desc, eq } from 'drizzle-orm';
import { advisoryLock, withTx, type Tx } from '../db/client.js';
import { callLogs, tenants, trackingNumbers, type CallLog, type CallStatus, type Tenant } from '../db/schema.js';
import type { Deps } from '../deps.js';
import { formatUsNumber } from '../lib/sms-compliance.js';
import { decodeClientState, encodeClientState, type CallClientState } from '../lib/telnyx-client.js';
import { normalizeE164 } from '../lib/phone.js';
import { maskPhone } from '../logger.js';
import { enqueue, Q } from '../queue/queues.js';
import { callPayloadSchema, type CallPayload, type TelnyxEvent } from '../telnyx-events.js';

/**
 * Call state machine.
 *
 *   initiated ──► bridged ──► answered* ──(hangup)──► answered (terminal)
 *       │
 *       └──────────(hangup, never connected)────────► missed   (terminal) ──► text-back
 *       └──────────(sweeper, >10 min)───────────────► failed   (terminal)
 *
 * Invariants (enforced here, tested in test/call-state-machine.test.ts):
 *  1. Terminal rows (ended_at set) are immutable — late webhooks are dropped.
 *  2. Non-terminal transitions only move forward in RANK and only for events whose
 *     occurred_at >= last_event_at.
 *  3. All events of one Telnyx call session are serialised by an advisory lock.
 *  4. Commands and SMS jobs are enqueued in the same transaction as the state change.
 */
export const RANK: Record<CallStatus, number> = { initiated: 0, bridged: 1, answered: 2, missed: 3, failed: 3 };

export type CallEventOutcome =
  | 'created'
  | 'duplicate_initiated'
  | 'unknown_number'
  | 'connected'
  | 'answered'
  | 'missed'
  | 'leg_b_initiated'
  | 'ignored_terminal'
  | 'ignored_stale'
  | 'ignored_unknown_call'
  | 'ignored'
  | 'invalid_payload';

type CallRow = CallLog & { tenant: Tenant };

export async function handleCallEvent(deps: Deps, event: TelnyxEvent): Promise<CallEventOutcome> {
  const parsed = callPayloadSchema.safeParse(event.payload);
  if (!parsed.success) {
    deps.logger.warn({ eventId: event.id, eventType: event.event_type }, 'call event payload failed validation');
    return 'invalid_payload';
  }
  const p = parsed.data;
  const at = new Date(event.occurred_at);
  const state = decodeClientState(p.client_state);
  const isLegB = state ? state.l === 'B' : p.direction === 'outgoing';

  return withTx(deps.pool, async (tx) => {
    await advisoryLock(tx, `call:${p.call_session_id}`);

    if (event.event_type === 'call.initiated' && !isLegB) return onInboundCall(deps, tx, p, at);

    const row = await findCall(tx, p, state);
    if (!row) {
      if (event.event_type === 'call.hangup' && !isLegB) return onHangupBeforeInitiated(deps, tx, p, at);
      deps.logger.debug({ eventId: event.id, eventType: event.event_type }, 'event for unknown call ignored');
      return 'ignored_unknown_call';
    }

    if (row.endedAt) {
      deps.logger.info({ callLogId: row.id, eventType: event.event_type }, 'late event for terminal call ignored');
      return 'ignored_terminal';
    }
    if (event.event_type !== 'call.hangup' && at < row.lastEventAt) {
      deps.logger.info({ callLogId: row.id, eventType: event.event_type }, 'stale out-of-order event ignored');
      return 'ignored_stale';
    }

    switch (event.event_type) {
      case 'call.initiated':
        // B-leg created by our transfer.
        await tx.db
          .update(callLogs)
          .set({ forwardCallControlId: p.call_control_id, lastEventAt: maxDate(row.lastEventAt, at) })
          .where(eq(callLogs.id, row.id));
        return 'leg_b_initiated';

      case 'call.answered':
      case 'call.bridged': {
        // Connection signals: call.bridged on either leg, or call.answered on the forwarded leg.
        // call.answered on the caller's leg is NOT proof a human picked up, so it never connects a call.
        const connects = event.event_type === 'call.bridged' || isLegB;
        if (!connects) {
          await tx.db.update(callLogs).set({ lastEventAt: maxDate(row.lastEventAt, at) }).where(eq(callLogs.id, row.id));
          return 'ignored';
        }
        const next: CallStatus = event.event_type === 'call.answered' ? 'answered' : 'bridged';
        await tx.db
          .update(callLogs)
          .set({
            status: RANK[next] > RANK[row.status] ? next : row.status,
            bridgedAt: row.bridgedAt ?? at,
            ringDurationSec: row.ringDurationSec ?? secondsBetween(row.occurredAt, at),
            forwardCallControlId: isLegB ? p.call_control_id : row.forwardCallControlId,
            lastEventAt: maxDate(row.lastEventAt, at),
          })
          .where(eq(callLogs.id, row.id));
        return 'connected';
      }

      case 'call.hangup':
        return onHangup(deps, tx, row, p, at, isLegB);

      default:
        return 'ignored';
    }
  });
}

async function onInboundCall(deps: Deps, tx: Tx, p: CallPayload, at: Date): Promise<CallEventOutcome> {
  const to = normalizeE164(p.to);
  const caller = normalizeE164(p.from) ?? 'anonymous';
  const tracking = to ? await findTrackingNumber(tx, to) : undefined;

  if (!tracking) {
    deps.logger.warn({ to: maskPhone(to) }, 'inbound call to unknown or inactive tracking number; hanging up');
    await enqueue(
      deps.boss,
      Q.callCommands,
      { kind: 'hangup', callControlId: p.call_control_id, commandId: `hangup:${p.call_control_id}`, reason: 'unknown_number' },
      { db: tx.boss, singletonKey: `hangup:${p.call_control_id}` },
    );
    return 'unknown_number';
  }

  const inserted = await tx.db
    .insert(callLogs)
    .values({
      tenantId: tracking.tenant.id,
      trackingNumberId: tracking.id,
      callControlId: p.call_control_id,
      callLegId: p.call_leg_id ?? null,
      callSessionId: p.call_session_id,
      callerNumber: caller,
      sourceChannel: tracking.channelLabel,
      status: 'initiated',
      occurredAt: at,
      lastEventAt: at,
    })
    .onConflictDoNothing({ target: callLogs.callControlId })
    .returning({ id: callLogs.id });

  const created = inserted[0];
  if (!created) return 'duplicate_initiated'; // replay, or a hangup already created the row

  const commandId = `transfer:${p.call_control_id}`;
  await enqueue(
    deps.boss,
    Q.callCommands,
    {
      kind: 'transfer',
      callControlId: p.call_control_id,
      commandId,
      to: tracking.tenant.forwardingNumber,
      // Present the real caller to the owner's phone so they know who is ringing.
      from: caller === 'anonymous' ? tracking.e164Number : caller,
      timeoutSecs: tracking.tenant.ringTimeoutSec,
      clientState: encodeClientState({ c: created.id, l: 'A' }),
      targetLegClientState: encodeClientState({ c: created.id, l: 'B' }),
    },
    { db: tx.boss, singletonKey: commandId },
  );
  deps.logger.info({ callLogId: created.id, caller: maskPhone(caller), channel: tracking.channelLabel }, 'inbound call; transfer queued');
  return 'created';
}

/** Caller hung up so fast that their hangup was processed before call.initiated. Still a lead. */
async function onHangupBeforeInitiated(deps: Deps, tx: Tx, p: CallPayload, at: Date): Promise<CallEventOutcome> {
  const to = normalizeE164(p.to);
  const tracking = to ? await findTrackingNumber(tx, to) : undefined;
  if (!tracking) return 'ignored_unknown_call';
  const startedAt = p.start_time ? new Date(p.start_time) : at;
  const inserted = await tx.db
    .insert(callLogs)
    .values({
      tenantId: tracking.tenant.id,
      trackingNumberId: tracking.id,
      callControlId: p.call_control_id,
      callLegId: p.call_leg_id ?? null,
      callSessionId: p.call_session_id,
      callerNumber: normalizeE164(p.from) ?? 'anonymous',
      sourceChannel: tracking.channelLabel,
      status: 'missed',
      hangupCause: p.hangup_cause ?? null,
      ringDurationSec: secondsBetween(startedAt, at),
      durationSec: 0,
      occurredAt: startedAt,
      endedAt: at,
      lastEventAt: at,
    })
    .onConflictDoNothing({ target: callLogs.callControlId })
    .returning();
  const row = inserted[0];
  if (!row) return 'ignored_terminal';
  tx.afterCommit(() => deps.metrics.calls.inc({ tenant_id: row.tenantId, channel: row.sourceChannel, status: 'missed' }));
  await onMissed(deps, tx, { ...row, tenant: tracking.tenant });
  return 'missed';
}

async function onHangup(deps: Deps, tx: Tx, row: CallRow, p: CallPayload, at: Date, isLegB: boolean): Promise<CallEventOutcome> {
  const connected = row.status === 'bridged' || row.status === 'answered';
  const final: CallStatus = connected ? 'answered' : 'missed';
  await tx.db
    .update(callLogs)
    .set({
      status: final,
      hangupCause: p.hangup_cause ?? null,
      ringDurationSec: connected ? row.ringDurationSec : secondsBetween(row.occurredAt, at),
      durationSec: connected && row.bridgedAt ? secondsBetween(row.bridgedAt, at) : 0,
      endedAt: at,
      lastEventAt: maxDate(row.lastEventAt, at),
    })
    .where(eq(callLogs.id, row.id));
  tx.afterCommit(() => deps.metrics.calls.inc({ tenant_id: row.tenantId, channel: row.sourceChannel, status: final }));

  if (final === 'missed') {
    await onMissed(deps, tx, row);
    if (isLegB) {
      // Forwarded leg gave up (timeout/busy/rejected); the caller's leg is still up. End it cleanly.
      const commandId = `hangup:${row.callControlId}`;
      await enqueue(
        deps.boss,
        Q.callCommands,
        { kind: 'hangup', callControlId: row.callControlId, commandId, reason: 'forward_unanswered' },
        { db: tx.boss, singletonKey: commandId },
      );
    }
  }
  deps.logger.info({ callLogId: row.id, status: final, cause: p.hangup_cause }, 'call ended');
  return final;
}

async function onMissed(deps: Deps, tx: Tx, row: CallRow): Promise<void> {
  await enqueue(deps.boss, Q.missedCallSms, { callLogId: row.id }, { db: tx.boss, singletonKey: `sms:${row.id}` });
  if (row.tenant.alertWebhookUrl) {
    const who = row.callerNumber === 'anonymous' ? 'a withheld number' : formatUsNumber(row.callerNumber);
    await enqueue(
      deps.boss,
      Q.alerts,
      {
        target: row.tenant.alertWebhookUrl,
        alert: {
          kind: 'missed_call',
          tenantId: row.tenantId,
          title: `Missed call — ${row.tenant.name}`,
          lines: [
            `Missed call from ${who} via ${row.sourceChannel}.`,
            row.callerNumber === 'anonymous' ? 'Caller ID withheld — no auto-text possible.' : 'Auto text-back is being sent. Call them back while they are warm.',
          ],
          data: { callLogId: row.id, callerNumber: row.callerNumber, channel: row.sourceChannel },
        },
      },
      { db: tx.boss, singletonKey: `alert:missed:${row.id}` },
    );
  }
}

async function findTrackingNumber(tx: Tx, e164: string) {
  const rows = await tx.db
    .select({ tracking: trackingNumbers, tenant: tenants })
    .from(trackingNumbers)
    .innerJoin(tenants, eq(tenants.id, trackingNumbers.tenantId))
    .where(and(eq(trackingNumbers.e164Number, e164), eq(trackingNumbers.active, true), eq(tenants.active, true)))
    .limit(1);
  const r = rows[0];
  return r ? { ...r.tracking, tenant: r.tenant } : undefined;
}

async function findCall(tx: Tx, p: CallPayload, state: CallClientState | null): Promise<CallRow | undefined> {
  const base = tx.db
    .select({ call: callLogs, tenant: tenants })
    .from(callLogs)
    .innerJoin(tenants, eq(tenants.id, callLogs.tenantId));
  const rows = state
    ? await base.where(eq(callLogs.id, state.c)).limit(1).for('update', { of: callLogs })
    : await base.where(eq(callLogs.callControlId, p.call_control_id)).limit(1).for('update', { of: callLogs });
  let r = rows[0];
  if (!r) {
    const bySession = await tx.db
      .select({ call: callLogs, tenant: tenants })
      .from(callLogs)
      .innerJoin(tenants, eq(tenants.id, callLogs.tenantId))
      .where(eq(callLogs.callSessionId, p.call_session_id))
      .orderBy(desc(callLogs.createdAt))
      .limit(1)
      .for('update', { of: callLogs });
    r = bySession[0];
  }
  return r ? { ...r.call, tenant: r.tenant } : undefined;
}

function secondsBetween(from: Date, to: Date): number {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));
}

function maxDate(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}
