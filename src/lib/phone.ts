import { z } from 'zod';

export const E164_REGEX = /^\+[1-9]\d{6,14}$/;

export const e164 = z.string().regex(E164_REGEX, 'must be an E.164 phone number (e.g. +12065551234)');

export function isE164(value: unknown): value is string {
  return typeof value === 'string' && E164_REGEX.test(value);
}

/**
 * Strict normaliser for numbers arriving from Telnyx. We only strip formatting characters;
 * we never guess a country code. Returns null if the result is not valid E.164.
 */
export function normalizeE164(value: string | null | undefined): string | null {
  if (!value) return null;
  const stripped = value.replace(/[\s().-]/g, '');
  return E164_REGEX.test(stripped) ? stripped : null;
}
