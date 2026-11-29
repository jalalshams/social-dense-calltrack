import { randomUUID } from 'node:crypto';
import { fetch, type Dispatcher } from 'undici';
import type { Logger } from '../logger.js';

export class TelnyxApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'TelnyxApiError';
  }

  /** Telnyx 90018 / 422 "call has already ended": the command is moot, not a failure to retry. */
  get callAlreadyEnded(): boolean {
    return this.code === '90018' || (this.status === 422 && /already ended|not active/i.test(this.message));
  }
}

export interface TransferCommand {
  to: string;
  from: string;
  timeoutSecs: number;
  commandId: string;
  clientState?: string;
  targetLegClientState?: string;
}

export interface SendMessageInput {
  from: string;
  to: string;
  text: string;
}

export interface TelnyxClientOptions {
  apiKey: string | undefined;
  baseUrl: string;
  messagingProfileId?: string | undefined;
  dryRun: boolean;
  dispatcher?: Dispatcher | undefined;
  logger: Logger;
  timeoutMs?: number;
}

/**
 * Thin, dependency-free Telnyx v2 client. Every Call Control command carries a deterministic
 * `command_id` so Telnyx de-duplicates our retries.
 */
export class TelnyxClient {
  constructor(private readonly opts: TelnyxClientOptions) {}

  async transfer(callControlId: string, cmd: TransferCommand): Promise<void> {
    await this.post(`/v2/calls/${encodeURIComponent(callControlId)}/actions/transfer`, {
      to: cmd.to,
      from: cmd.from,
      timeout_secs: cmd.timeoutSecs,
      command_id: cmd.commandId,
      ...(cmd.clientState ? { client_state: cmd.clientState } : {}),
      ...(cmd.targetLegClientState ? { target_leg_client_state: cmd.targetLegClientState } : {}),
    });
  }

  async hangup(callControlId: string, commandId: string): Promise<void> {
    await this.post(`/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`, { command_id: commandId });
  }

  async sendMessage(input: SendMessageInput): Promise<{ id: string }> {
    const res = await this.post('/v2/messages', {
      from: input.from,
      to: input.to,
      text: input.text,
      ...(this.opts.messagingProfileId ? { messaging_profile_id: this.opts.messagingProfileId } : {}),
    });
    const id = (res as { data?: { id?: unknown } } | undefined)?.data?.id;
    if (typeof id !== 'string') throw new TelnyxApiError('Telnyx message response missing data.id', 502, undefined);
    return { id };
  }

  private async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    if (this.opts.dryRun) {
      // Never logs the body: it can contain message text and phone numbers.
      this.opts.logger.info({ telnyxPath: path.replace(/calls\/[^/]+/, 'calls/:id') }, 'telnyx dry-run command');
      return { data: { id: `dryrun-${randomUUID()}` } };
    }
    const res = await fetch(new URL(path, this.opts.baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.opts.apiKey ?? ''}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 8_000),
      ...(this.opts.dispatcher ? { dispatcher: this.opts.dispatcher } : {}),
    });
    const text = await res.text();
    const json = safeJson(text);
    if (!res.ok) {
      const first = (json as { errors?: Array<{ code?: unknown; detail?: unknown; title?: unknown }> } | undefined)?.errors?.[0];
      const code = first?.code !== undefined ? String(first.code) : undefined;
      const detail = String(first?.detail ?? first?.title ?? `HTTP ${res.status}`);
      throw new TelnyxApiError(`Telnyx ${path.split('/').slice(0, 3).join('/')} failed: ${detail}`, res.status, code);
    }
    return json;
  }
}

function safeJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** client_state travels through Telnyx as Base64. We keep it tiny: call log id + leg. */
export interface CallClientState {
  c: string;
  l: 'A' | 'B';
}

export function encodeClientState(state: CallClientState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

export function decodeClientState(value: string | null | undefined): CallClientState | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Partial<CallClientState>;
    const isUuid = typeof parsed.c === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.c);
    if (isUuid && (parsed.l === 'A' || parsed.l === 'B')) return { c: parsed.c as string, l: parsed.l };
  } catch {
    /* not ours */
  }
  return null;
}
