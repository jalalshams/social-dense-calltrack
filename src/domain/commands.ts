import type { Deps } from '../deps.js';
import { TelnyxApiError } from '../lib/telnyx-client.js';
import type { CallCommandJob } from '../queue/queues.js';

/** Executes a queued Telnyx Call Control command. Idempotent via the deterministic command_id. */
export async function executeCallCommand(deps: Deps, job: CallCommandJob): Promise<'ok' | 'call_ended'> {
  try {
    if (job.kind === 'transfer') {
      await deps.telnyx.transfer(job.callControlId, {
        to: job.to,
        from: job.from,
        timeoutSecs: job.timeoutSecs,
        commandId: job.commandId,
        clientState: job.clientState,
        targetLegClientState: job.targetLegClientState,
      });
    } else {
      await deps.telnyx.hangup(job.callControlId, job.commandId);
    }
    deps.metrics.telnyxCommands.inc({ command: job.kind, result: 'ok' });
    return 'ok';
  } catch (err) {
    if (err instanceof TelnyxApiError && err.callAlreadyEnded) {
      // The caller hung up before the command landed. Their hangup webhook drives the state machine.
      deps.metrics.telnyxCommands.inc({ command: job.kind, result: 'call_ended' });
      return 'call_ended';
    }
    deps.metrics.telnyxCommands.inc({ command: job.kind, result: 'error' });
    throw err;
  }
}
