/**
 * A2P 10DLC / CTIA keyword handling. Matching is on the whole message (trimmed, case-insensitive,
 * trailing punctuation ignored) — "please stop calling me" is a reply, not an opt-out keyword.
 */
const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'OPT OUT', 'REVOKE']);
const START_KEYWORDS = new Set(['START', 'UNSTOP']);
const HELP_KEYWORDS = new Set(['HELP', 'INFO']);

export type KeywordClass = 'stop' | 'start' | 'help';

export function classifyKeyword(text: string | null | undefined): KeywordClass | null {
  if (!text) return null;
  const normalized = text
    .trim()
    .replace(/[.!?,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
  if (STOP_KEYWORDS.has(normalized)) return 'stop';
  if (START_KEYWORDS.has(normalized)) return 'start';
  if (HELP_KEYWORDS.has(normalized)) return 'help';
  return null;
}

export const OPT_OUT_FOOTER = 'Reply STOP to opt out.';

/** Ensures every outbound marketing-adjacent text tells the recipient how to opt out. */
export function ensureOptOutFooter(body: string): string {
  const trimmed = body.trim();
  if (/\b(reply|text)\s+stop\b/i.test(trimmed)) return trimmed;
  return `${trimmed} ${OPT_OUT_FOOTER}`;
}

export interface TemplateVars {
  businessName: string;
  trackingNumber: string;
}

/** `{{business_name}}` and `{{tracking_number}}` are the only placeholders; unknown ones are left as-is. */
export function renderTemplate(template: string, vars: TemplateVars): string {
  return template
    .replace(/\{\{\s*business_name\s*\}\}/gi, vars.businessName)
    .replace(/\{\{\s*tracking_number\s*\}\}/gi, formatUsNumber(vars.trackingNumber));
}

export function optOutConfirmation(businessName: string): string {
  return `${businessName}: You have been unsubscribed and will receive no further messages. Reply START to resubscribe.`;
}

export function optInConfirmation(businessName: string): string {
  return `${businessName}: You have been resubscribed to messages. Msg & data rates may apply. Reply HELP for help, STOP to opt out.`;
}

export function helpReply(businessName: string, trackingNumber: string, custom: string | null): string {
  if (custom && custom.trim() !== '') return ensureOptOutFooter(custom);
  return `${businessName}: For help, call ${formatUsNumber(trackingNumber)}. Msg & data rates may apply. ${OPT_OUT_FOOTER}`;
}

export function formatUsNumber(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}
