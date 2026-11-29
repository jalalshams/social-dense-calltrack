import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/** DER prefix that wraps a raw 32-byte Ed25519 public key into an SPKI structure. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function importTelnyxPublicKey(base64: string): KeyObject {
  const raw = Buffer.from(base64.trim(), 'base64');
  if (raw.length !== 32) {
    throw new Error(`TELNYX_PUBLIC_KEY must decode to 32 bytes, got ${raw.length}`);
  }
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export type SignatureFailure = 'missing_headers' | 'malformed_timestamp' | 'stale_timestamp' | 'bad_signature';
export type SignatureResult = { ok: true } | { ok: false; reason: SignatureFailure };

export interface VerifyInput {
  rawBody: Buffer;
  signature: string | string[] | undefined;
  timestamp: string | string[] | undefined;
  publicKey: KeyObject;
  /** Seconds. Requests further than this from `nowMs` (past or future) are rejected as replays. */
  toleranceSec: number;
  nowMs?: number;
}

/**
 * Telnyx signs `${timestamp}|${rawBody}` with Ed25519. This MUST run against the exact bytes on
 * the wire — re-serialising parsed JSON changes whitespace/key order and breaks verification.
 */
export function verifyTelnyxSignature(input: VerifyInput): SignatureResult {
  const signature = single(input.signature);
  const timestamp = single(input.timestamp);
  if (!signature || !timestamp) return { ok: false, reason: 'missing_headers' };

  if (!/^\d{9,11}$/.test(timestamp)) return { ok: false, reason: 'malformed_timestamp' };
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - Number(timestamp)) > input.toleranceSec) return { ok: false, reason: 'stale_timestamp' };

  const sigBytes = Buffer.from(signature, 'base64');
  if (sigBytes.length !== 64) return { ok: false, reason: 'bad_signature' };

  const message = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), input.rawBody]);
  let valid: boolean;
  try {
    valid = verify(null, message, input.publicKey, sigBytes);
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: 'bad_signature' };
}

function single(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return v && v.trim() !== '' ? v.trim() : undefined;
}
