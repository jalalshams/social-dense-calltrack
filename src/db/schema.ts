import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const callStatus = pgEnum('call_status', ['initiated', 'bridged', 'answered', 'missed', 'failed']);
export const smsDirection = pgEnum('sms_direction', ['inbound', 'outbound']);
export const templateVariant = pgEnum('template_variant', ['A', 'B', 'system']);

/** Postgres regex literal mirroring src/lib/phone.ts E164_REGEX. */
const E164_SQL = String.raw`'^\+[1-9][0-9]{6,14}$'`;

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  forwardingNumber: text('forwarding_number').notNull(),
  ringTimeoutSec: integer('ring_timeout_sec').notNull().default(20),
  smsTemplateA: text('sms_template_a').notNull(),
  smsTemplateB: text('sms_template_b'),
  activeAbTest: boolean('active_ab_test').notNull().default(false),
  alertWebhookUrl: text('alert_webhook_url'),
  tenDlcCampaignId: text('ten_dlc_campaign_id'),
  cooldownMinutes: integer('cooldown_minutes').notNull().default(15),
  active: boolean('active').notNull().default(true),
  // --- operational extensions (see docs/ARCHITECTURE.md) ---
  /** IANA zone used for "peak call hours" on the dashboard. */
  timezone: text('timezone').notNull().default('America/Los_Angeles'),
  /** Reply to HELP/INFO. Never falls back to forwarding_number: that is the owner's private mobile. */
  helpMessage: text('help_message'),
  /** sha256 hex of the tenant's dashboard token. The token itself is never stored. */
  dashboardTokenHash: text('dashboard_token_hash').unique(),
  /** Monotonic counter driving deterministic 50/50 A/B alternation. */
  abSequence: bigint('ab_sequence', { mode: 'number' }).notNull().default(0),
  createdAt: createdAt(),
}, (t) => [
  check('tenants_forwarding_e164_ck', sql`${t.forwardingNumber} ~ ${sql.raw(E164_SQL)}`),
  check('tenants_ring_timeout_ck', sql`${t.ringTimeoutSec} between 5 and 60`),
  check('tenants_cooldown_ck', sql`${t.cooldownMinutes} between 0 and 1440`),
]);

export const trackingNumbers = pgTable(
  'tracking_numbers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    e164Number: text('e164_number').notNull().unique(),
    channelLabel: text('channel_label').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    index('tracking_numbers_tenant_idx').on(t.tenantId),
    check('tracking_numbers_e164_ck', sql`${t.e164Number} ~ ${sql.raw(E164_SQL)}`),
  ],
);

export const callLogs = pgTable(
  'call_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    trackingNumberId: uuid('tracking_number_id')
      .notNull()
      .references(() => trackingNumbers.id, { onDelete: 'cascade' }),
    callControlId: text('call_control_id').notNull().unique(),
    callLegId: text('call_leg_id'),
    callerNumber: text('caller_number').notNull(),
    sourceChannel: text('source_channel').notNull(),
    status: callStatus('status').notNull().default('initiated'),
    hangupCause: text('hangup_cause'),
    ringDurationSec: integer('ring_duration_sec'),
    durationSec: integer('duration_sec'),
    /** occurred_at of call.initiated (Telnyx clock). */
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    // --- state-machine extensions ---
    callSessionId: text('call_session_id'),
    /** call_control_id of the forwarded (B) leg, once Telnyx reports it. */
    forwardCallControlId: text('forward_call_control_id'),
    bridgedAt: timestamp('bridged_at', { withTimezone: true }),
    /** Set exactly once, when the call reaches a terminal state. Terminal rows are immutable. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** Highest Telnyx occurred_at applied so far; older non-terminal events are discarded. */
    lastEventAt: timestamp('last_event_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('call_logs_tenant_occurred_idx').on(t.tenantId, t.occurredAt),
    index('call_logs_session_idx').on(t.callSessionId),
    // Withheld caller ID is stored as the literal 'anonymous': the call is still forwarded, never texted.
    check('call_logs_caller_e164_ck', sql`${t.callerNumber} ~ ${sql.raw(E164_SQL)} or ${t.callerNumber} = 'anonymous'`),
    index('call_logs_open_idx').on(t.status, t.occurredAt).where(sql`ended_at is null`),
  ],
);

export const smsEvents = pgTable(
  'sms_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** Null only while an outbound message is queued and not yet accepted by Telnyx. */
    telnyxMessageId: text('telnyx_message_id').unique(),
    direction: smsDirection('direction').notNull(),
    callerNumber: text('caller_number').notNull(),
    trackingNumber: text('tracking_number').notNull(),
    templateVariant: templateVariant('template_variant'),
    body: text('body').notNull(),
    mediaUrls: jsonb('media_urls').$type<string[]>().notNull().default([]),
    deliveryStatus: text('delivery_status').notNull(),
    // --- extensions ---
    /** One missed-call text-back per call: the idempotency key of the SMS worker. */
    callLogId: uuid('call_log_id')
      .unique()
      .references(() => callLogs.id, { onDelete: 'set null' }),
    /** Inbound only: compliance keyword class (stop | start | help), null for a normal reply. */
    keyword: text('keyword'),
    /** Inbound only: variant of the A/B text this reply is attributed to (within 24h). */
    attributedVariant: templateVariant('attributed_variant'),
    attributedSmsId: uuid('attributed_sms_id'),
    /** Outbound system replies: `system:<inbound telnyx id>` so job retries never double-send. */
    idempotencyKey: text('idempotency_key').unique(),
    createdAt: createdAt(),
  },
  (t) => [
    index('sms_events_tenant_caller_idx').on(t.tenantId, t.callerNumber, t.createdAt),
    index('sms_events_tenant_created_idx').on(t.tenantId, t.createdAt),
  ],
);

export const optOuts = pgTable(
  'opt_outs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    phoneNumber: text('phone_number').notNull(),
    optedOutAt: timestamp('opted_out_at', { withTimezone: true }).notNull().defaultNow(),
    sourceKeyword: text('source_keyword').notNull(),
  },
  (t) => [
    unique('opt_outs_tenant_phone_uq').on(t.tenantId, t.phoneNumber),
    check('opt_outs_e164_ck', sql`${t.phoneNumber} ~ ${sql.raw(E164_SQL)}`),
  ],
);

export const processedWebhooks = pgTable('processed_webhooks', {
  eventId: text('event_id').primaryKey(),
  eventType: text('event_type').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const optimizationReports = pgTable(
  'optimization_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    metricsJson: jsonb('metrics_json').notNull(),
    recommendationsJson: jsonb('recommendations_json').notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique('optimization_reports_tenant_period_uq').on(t.tenantId, t.periodStart)],
);

export type Tenant = typeof tenants.$inferSelect;
export type TrackingNumber = typeof trackingNumbers.$inferSelect;
export type CallLog = typeof callLogs.$inferSelect;
export type SmsEvent = typeof smsEvents.$inferSelect;
export type CallStatus = (typeof callStatus.enumValues)[number];
export type Variant = (typeof templateVariant.enumValues)[number];
