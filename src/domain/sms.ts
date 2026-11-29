import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { advisoryLock, withTx } from '../db/client.js';
import { callLogs, optOuts, smsEvents, tenants, trackingNumbers, type Tenant, type Variant } from '../db/schema.js';
import type { Deps } from '../deps.js';
import {
  classifyKeyword,
  ensureOptOutFooter,
  formatUsNumber,
  helpReply,
  optInConfirmation,
  optOutConfirmation,
  renderTemplate,
} from '../lib/sms-compliance.js';
import { normalizeE164 } from '../lib/phone.js';
import { maskPhone } from '../logger.js';
import type { SmsOutcome } from '../metrics.js';
import { enqueue, Q, type JobPayloads } from '../queue/queues.js';
import { deliveryPayloadSchema, messagePayloadSchema, type TelnyxEvent } from '../telnyx-events.js';

/** Replies within this window after an A/B text are credited to that variant. */
export const ATTRIBUTION_WINDOW_HOURS = 24;

const callerLock = (tenantId: string, phone: string) => `sms:${tenantId}:${phone}`;

export type MissedCallSmsResult = SmsOutcome | 'already_sent' | 'not_applicable';

/**
 * Missed-call text-back. Two phases so the network call never runs inside a DB transaction:
 *   1. (tx, caller-locked) opt-out check → cooldown check → pick variant → insert `queued` row
 *   2. send via Telnyx → record message id
 * The sms_events.call_log_id unique key makes retries resume the same row instead of re-deciding.
 */
export async function sendMissedCallSms(
  deps: Deps,
  job: JobPayloads[typeof Q.missedCallSms],
  attempt: { isFinalAttempt: boolean },
): Promise<MissedCallSmsResult> {
  const decision = await withTx(deps.pool, async (tx) => {
    const [row] = await tx.db
      .select({ call: callLogs, tenant: tenants, trackingNumber: trackingNumbers.e164Number })
      .from(callLogs)
      .innerJoin(tenants, eq(tenants.id, callLogs.tenantId))
      .innerJoin(trackingNumbers, eq(trackingNumbers.id, callLogs.trackingNumberId))
      .where(eq(callLogs.id, job.callLogId))
      .limit(1);
    if (!row || row.call.status !== 'missed' || !row.tenant.active) return { kind: 'done' as const, outcome: 'not_applicable' as const };

    const { call, tenant } = row;
    const caller = call.callerNumber;
    const outcome = (o: SmsOutcome) => {
      tx.afterCommit(() => deps.metrics.missedCallSms.inc({ tenant_id: tenant.id, outcome: o }));
      return { kind: 'done' as const, outcome: o };
    };
    if (caller === 'anonymous') return outcome('skipped_no_caller_id');

    await advisoryLock(tx, callerLock(tenant.id, caller));

    const [existing] = await tx.db.select().from(smsEvents).where(eq(smsEvents.callLogId, call.id)).limit(1);
    if (existing?.telnyxMessageId) return { kind: 'done' as const, outcome: 'already_sent' as const };

    // 10DLC: opt-out is checked on every attempt, including retries of an already-queued row.
    const [optedOut] = await tx.db
      .select({ id: optOuts.id })
      .from(optOuts)
      .where(and(eq(optOuts.tenantId, tenant.id), eq(optOuts.phoneNumber, caller)))
      .limit(1);
    if (optedOut) {
      if (existing) await tx.db.update(smsEvents).set({ deliveryStatus: 'suppressed_opt_out' }).where(eq(smsEvents.id, existing.id));
      return outcome('suppressed_opt_out');
    }

    if (existing) {
      return { kind: 'send' as const, smsId: existing.id, body: existing.body, from: existing.trackingNumber, to: caller, tenantId: tenant.id };
    }

    if (tenant.cooldownMinutes > 0) {
      const [recent] = await tx.db
        .select({ id: smsEvents.id })
        .from(smsEvents)
        .where(
          and(
            eq(smsEvents.tenantId, tenant.id),
            eq(smsEvents.callerNumber, caller),
            eq(smsEvents.direction, 'outbound'),
            inArray(smsEvents.templateVariant, ['A', 'B']),
            inArray(smsEvents.deliveryStatus, ['queued', 'sent', 'delivered', 'delivery_unconfirmed']),
            gt(smsEvents.createdAt, sql`now() - make_interval(mins => ${tenant.cooldownMinutes})`),
          ),
        )
        .limit(1);
      if (recent) return outcome('suppressed_cooldown');
    }

    const variant = await pickVariant(tx.db, tenant);
    const template = variant === 'B' && tenant.smsTemplateB ? tenant.smsTemplateB : tenant.smsTemplateA;
    const body = ensureOptOutFooter(renderTemplate(template, { businessName: tenant.name, trackingNumber: row.trackingNumber }));

    const [inserted] = await tx.db
      .insert(smsEvents)
      .values({
        tenantId: tenant.id,
        direction: 'outbound',
        callerNumber: caller,
        trackingNumber: row.trackingNumber,
        templateVariant: variant,
        body,
        deliveryStatus: 'queued',
        callLogId: call.id,
      })
      .returning({ id: smsEvents.id });
    return { kind: 'send' as const, smsId: inserted!.id, body, from: row.trackingNumber, to: caller, tenantId: tenant.id };
  });

  if (decision.kind === 'done') return decision.outcome;

  try {
    const { id } = await deps.telnyx.sendMessage({ from: decision.from, to: decision.to, text: decision.body });
    await deps.db.update(smsEvents).set({ telnyxMessageId: id, deliveryStatus: 'sent' }).where(eq(smsEvents.id, decision.smsId));
    deps.metrics.missedCallSms.inc({ tenant_id: decision.tenantId, outcome: 'sent' });
    deps.logger.info({ smsId: decision.smsId, to: maskPhone(decision.to) }, 'missed-call text-back sent');
    return 'sent';
  } catch (err) {
    if (attempt.isFinalAttempt) {
      await deps.db.update(smsEvents).set({ deliveryStatus: 'failed' }).where(eq(smsEvents.id, decision.smsId));
      deps.metrics.missedCallSms.inc({ tenant_id: decision.tenantId, outcome: 'failed' });
    }
    throw err;
  }
}

/**
 * Deterministic 50/50: an atomic per-tenant counter, even → A, odd → B.
 * Concurrency-safe (row lock on UPDATE) and reproducible in tests, unlike Math.random().
 */
async function pickVariant(db: Deps['db'], tenant: Tenant): Promise<Variant> {
  if (!tenant.activeAbTest || !tenant.smsTemplateB) return 'A';
  const [r] = await db
    .update(tenants)
    .set({ abSequence: sql`${tenants.abSequence} + 1` })
    .where(eq(tenants.id, tenant.id))
    .returning({ seq: tenants.abSequence });
  return (r!.seq - 1) % 2 === 0 ? 'A' : 'B';
}

export type InboundOutcome = 'duplicate' | 'unknown_number' | 'opted_out' | 'already_opted_out' | 'opted_in' | 'help' | 'reply' | 'invalid_payload';

export async function handleInboundMessage(deps: Deps, event: TelnyxEvent): Promise<InboundOutcome> {
  const parsed = messagePayloadSchema.safeParse(event.payload);
  if (!parsed.success) return 'invalid_payload';
  const p = parsed.data;
  const from = normalizeE164(p.from.phone_number);
  const to = normalizeE164(p.to[0]?.phone_number);
  if (!from || !to) return 'invalid_payload';

  return withTx(deps.pool, async (tx) => {
    const [tracking] = await tx.db
      .select({ tenant: tenants, number: trackingNumbers.e164Number })
      .from(trackingNumbers)
      .innerJoin(tenants, eq(tenants.id, trackingNumbers.tenantId))
      .where(eq(trackingNumbers.e164Number, to))
      .limit(1);
    // Keyword compliance applies even to inactive tenants/numbers — a STOP must always be honoured.
    if (!tracking) {
      deps.logger.warn({ to: maskPhone(to) }, 'inbound SMS to unknown number');
      return 'unknown_number';
    }
    const { tenant } = tracking;
    await advisoryLock(tx, callerLock(tenant.id, from));

    const text = p.text ?? '';
    const keyword = classifyKeyword(text);
    const receivedAt = new Date(event.occurred_at);

    const [attributedTo] = await tx.db
      .select({ id: smsEvents.id, variant: smsEvents.templateVariant })
      .from(smsEvents)
      .where(
        and(
          eq(smsEvents.tenantId, tenant.id),
          eq(smsEvents.callerNumber, from),
          eq(smsEvents.direction, 'outbound'),
          inArray(smsEvents.templateVariant, ['A', 'B']),
          ne(smsEvents.deliveryStatus, 'failed'),
          gt(smsEvents.createdAt, new Date(receivedAt.getTime() - ATTRIBUTION_WINDOW_HOURS * 3_600_000)),
        ),
      )
      .orderBy(desc(smsEvents.createdAt))
      .limit(1);

    const inserted = await tx.db
      .insert(smsEvents)
      .values({
        tenantId: tenant.id,
        telnyxMessageId: p.id,
        direction: 'inbound',
        callerNumber: from,
        trackingNumber: to,
        templateVariant: null,
        body: text,
        mediaUrls: (p.media ?? []).map((m) => m.url),
        deliveryStatus: 'received',
        keyword,
        attributedVariant: attributedTo?.variant ?? null,
        attributedSmsId: attributedTo?.id ?? null,
      })
      .onConflictDoNothing({ target: smsEvents.telnyxMessageId })
      .returning({ id: smsEvents.id });
    if (!inserted[0]) return 'duplicate';

    const reply = (body: string, kw: string) =>
      deps.config.SEND_KEYWORD_REPLIES
        ? enqueue(deps.boss, Q.systemSms, { tenantId: tenant.id, to: from, from: to, body, inboundMessageId: p.id, keyword: kw }, { db: tx.boss, singletonKey: `sys:${p.id}` })
        : Promise.resolve(null);

    if (keyword === 'stop') {
      const created = await tx.db
        .insert(optOuts)
        .values({ tenantId: tenant.id, phoneNumber: from, sourceKeyword: text.trim().toUpperCase().slice(0, 32) })
        .onConflictDoNothing({ target: [optOuts.tenantId, optOuts.phoneNumber] })
        .returning({ id: optOuts.id });
      // Exactly one confirmation per opt-out: a repeated STOP gets no further texts.
      if (!created[0]) return 'already_opted_out';
      await reply(optOutConfirmation(tenant.name), 'stop');
      deps.logger.info({ tenantId: tenant.id, from: maskPhone(from) }, 'caller opted out');
      return 'opted_out';
    }

    if (keyword === 'start') {
      const removed = await tx.db
        .delete(optOuts)
        .where(and(eq(optOuts.tenantId, tenant.id), eq(optOuts.phoneNumber, from)))
        .returning({ id: optOuts.id });
      if (removed[0]) await reply(optInConfirmation(tenant.name), 'start');
      return 'opted_in';
    }

    if (keyword === 'help') {
      await reply(helpReply(tenant.name, to, tenant.helpMessage), 'help');
      return 'help';
    }

    if (tenant.alertWebhookUrl) {
      const media = (p.media ?? []).map((m) => m.url);
      await enqueue(
        deps.boss,
        Q.alerts,
        {
          target: tenant.alertWebhookUrl,
          alert: {
            kind: 'inbound_reply',
            tenantId: tenant.id,
            title: `New text from ${formatUsNumber(from)} — ${tenant.name}`,
            lines: [text || '(no text)', ...media.map((u) => `Attachment: ${u}`)],
            data: { from, to, mediaUrls: media, attributedVariant: attributedTo?.variant ?? null },
          },
        },
        { db: tx.boss, singletonKey: `alert:reply:${p.id}` },
      );
    }
    return 'reply';
  });
}

/** Compliance replies (STOP/START/HELP confirmations). Bypass opt-out by design: they ARE the opt-out. */
export async function sendSystemSms(deps: Deps, job: JobPayloads[typeof Q.systemSms]): Promise<'sent' | 'already_sent'> {
  const key = `system:${job.inboundMessageId}`;
  await deps.db
    .insert(smsEvents)
    .values({
      tenantId: job.tenantId,
      direction: 'outbound',
      callerNumber: job.to,
      trackingNumber: job.from,
      templateVariant: 'system',
      body: job.body,
      deliveryStatus: 'queued',
      keyword: job.keyword,
      idempotencyKey: key,
    })
    .onConflictDoNothing({ target: smsEvents.idempotencyKey });
  const [row] = await deps.db.select().from(smsEvents).where(eq(smsEvents.idempotencyKey, key)).limit(1);
  if (!row || row.telnyxMessageId) return 'already_sent';
  const { id } = await deps.telnyx.sendMessage({ from: job.from, to: job.to, text: job.body });
  await deps.db.update(smsEvents).set({ telnyxMessageId: id, deliveryStatus: 'sent' }).where(eq(smsEvents.id, row.id));
  return 'sent';
}

const DELIVERY_RANK: Record<string, number> = {
  queued: 0,
  sending: 1,
  sent: 2,
  delivered: 3,
  delivery_failed: 3,
  sending_failed: 3,
  delivery_unconfirmed: 3,
  failed: 3,
};

/** message.sent / message.finalized → sms_events.delivery_status (never regresses). */
export async function handleDeliveryStatus(deps: Deps, event: TelnyxEvent, deferrals: number): Promise<'updated' | 'deferred' | 'ignored'> {
  const parsed = deliveryPayloadSchema.safeParse(event.payload);
  if (!parsed.success) return 'ignored';
  const status = parsed.data.to[0]?.status;
  if (!status) return 'ignored';
  const [row] = await deps.db
    .select({ id: smsEvents.id, deliveryStatus: smsEvents.deliveryStatus })
    .from(smsEvents)
    .where(eq(smsEvents.telnyxMessageId, parsed.data.id))
    .limit(1);
  if (!row) {
    // The webhook can beat our own UPDATE that stores the message id. Re-check a few times, then give up quietly.
    if (deferrals < 3) {
      await enqueue(deps.boss, Q.telnyxEvents, { event, deferrals: deferrals + 1 }, { startAfter: 10 });
      return 'deferred';
    }
    return 'ignored';
  }
  if ((DELIVERY_RANK[status] ?? 2) < (DELIVERY_RANK[row.deliveryStatus] ?? 0)) return 'ignored';
  await deps.db.update(smsEvents).set({ deliveryStatus: status }).where(eq(smsEvents.id, row.id));
  return 'updated';
}
