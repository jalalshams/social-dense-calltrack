import { z } from 'zod';

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO-8601 timestamp');

/** Envelope common to every Telnyx v2 webhook. Payload shape is validated per event type later. */
export const telnyxEnvelopeSchema = z.object({
  data: z.object({
    id: z.string().min(1).max(128),
    event_type: z.string().min(1).max(64),
    occurred_at: isoDate,
    record_type: z.string().optional(),
    payload: z.record(z.string(), z.unknown()),
  }),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export type TelnyxEvent = z.infer<typeof telnyxEnvelopeSchema>['data'];

export const callPayloadSchema = z.object({
  call_control_id: z.string().min(1),
  call_leg_id: z.string().optional(),
  call_session_id: z.string().min(1),
  connection_id: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  direction: z.enum(['incoming', 'outgoing']).optional(),
  state: z.string().optional(),
  client_state: z.string().nullish(),
  hangup_cause: z.string().nullish(),
  hangup_source: z.string().nullish(),
  sip_hangup_cause: z.string().nullish(),
  start_time: isoDate.nullish(),
  end_time: isoDate.nullish(),
});

export type CallPayload = z.infer<typeof callPayloadSchema>;

const phoneRef = z.object({ phone_number: z.string(), status: z.string().optional() });

export const messagePayloadSchema = z.object({
  id: z.string().min(1),
  direction: z.enum(['inbound', 'outbound']).optional(),
  type: z.string().optional(),
  from: phoneRef,
  to: z.array(phoneRef).min(1),
  text: z.string().nullish(),
  media: z.array(z.object({ url: z.string(), content_type: z.string().nullish() })).nullish(),
});

export type MessagePayload = z.infer<typeof messagePayloadSchema>;

export const deliveryPayloadSchema = z.object({
  id: z.string().min(1),
  to: z.array(phoneRef).min(1),
});

export const CALL_EVENTS = new Set(['call.initiated', 'call.answered', 'call.bridged', 'call.hangup']);
export const DELIVERY_EVENTS = new Set(['message.sent', 'message.finalized']);
