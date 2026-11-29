import type { Deps } from '../deps.js';
import { CALL_EVENTS, DELIVERY_EVENTS, type TelnyxEvent } from '../telnyx-events.js';
import { handleCallEvent } from './calls.js';
import { handleDeliveryStatus, handleInboundMessage } from './sms.js';

/** Routes one verified, de-duplicated Telnyx event to its handler. Runs inside a pg-boss worker. */
export async function processTelnyxEvent(deps: Deps, event: TelnyxEvent, deferrals = 0): Promise<string> {
  if (CALL_EVENTS.has(event.event_type)) return handleCallEvent(deps, event);
  if (event.event_type === 'message.received') return handleInboundMessage(deps, event);
  if (DELIVERY_EVENTS.has(event.event_type)) return handleDeliveryStatus(deps, event, deferrals);
  return 'ignored_event_type';
}
