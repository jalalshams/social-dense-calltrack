import { pino, type LoggerOptions } from 'pino';

/**
 * Redaction is defence in depth: code should never pass secrets or raw payloads to the logger
 * in the first place. These paths catch the common accidents.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["telnyx-signature-ed25519"]',
  'headers.authorization',
  '*.TELNYX_API_KEY',
  '*.TELNYX_PUBLIC_KEY',
  '*.apiKey',
  '*.publicKey',
  '*.token',
  '*.password',
  '*.body',
  '*.text',
  'body',
  'text',
  'payload',
];

export function loggerOptions(level: string): LoggerOptions {
  return {
    level,
    base: { service: 'calltrack' },
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
}

export function createLogger(level: string) {
  return pino(loggerOptions(level));
}

export type Logger = ReturnType<typeof createLogger>;

/** Mask a phone number for logs: +12065551234 -> +1206***1234. PII never hits logs in full. */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return 'unknown';
  if (phone.length <= 8) return '***';
  return `${phone.slice(0, 5)}***${phone.slice(-4)}`;
}
