import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export type SmsOutcome = 'sent' | 'suppressed_opt_out' | 'suppressed_cooldown' | 'skipped_no_caller_id' | 'failed';

/** Known event types are labelled verbatim; anything else collapses to "other" to bound cardinality. */
const KNOWN_EVENTS = new Set([
  'call.initiated',
  'call.answered',
  'call.bridged',
  'call.hangup',
  'message.received',
  'message.sent',
  'message.finalized',
]);

export function eventTypeLabel(eventType: string | undefined): string {
  if (!eventType) return 'unknown';
  return KNOWN_EVENTS.has(eventType) ? eventType : 'other';
}

export function createMetrics(opts: { defaultMetrics?: boolean } = {}) {
  const registry = new Registry();
  if (opts.defaultMetrics ?? true) collectDefaultMetrics({ register: registry });

  return {
    registry,
    webhookRequests: new Counter({
      name: 'webhook_requests_total',
      help: 'Inbound Telnyx webhooks by event type and outcome',
      labelNames: ['event_type', 'status'] as const,
      registers: [registry],
    }),
    webhookDuration: new Histogram({
      name: 'webhook_processing_duration_seconds',
      help: 'Time from request received to 200 OK (verify + persist + enqueue)',
      labelNames: ['event_type'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 1],
      registers: [registry],
    }),
    calls: new Counter({
      name: 'calls_total',
      help: 'Calls reaching a terminal state',
      labelNames: ['tenant_id', 'channel', 'status'] as const,
      registers: [registry],
    }),
    missedCallSms: new Counter({
      name: 'missed_call_sms_total',
      help: 'Missed-call text-back outcomes',
      labelNames: ['tenant_id', 'outcome'] as const,
      registers: [registry],
    }),
    stuckCallsReconciled: new Counter({
      name: 'stuck_calls_reconciled_total',
      help: 'Calls stuck in initiated that the sweeper marked failed',
      registers: [registry],
    }),
    dlqJobs: new Counter({
      name: 'dlq_jobs_total',
      help: 'Jobs that exhausted retries and landed in the dead-letter queue',
      labelNames: ['queue'] as const,
      registers: [registry],
    }),
    telnyxCommands: new Counter({
      name: 'telnyx_commands_total',
      help: 'Telnyx Call Control commands by type and result',
      labelNames: ['command', 'result'] as const,
      registers: [registry],
    }),
    optimizationRecommendations: new Counter({
      name: 'optimization_recommendations_total',
      help: 'Recommendations emitted by the weekly self-audit',
      labelNames: ['code'] as const,
      registers: [registry],
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
