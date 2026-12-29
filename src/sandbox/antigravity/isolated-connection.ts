import { AntigravityCleanupFailure, boundedCleanup } from './acp.ts';
import { MAX_TURN_FRAMES, readGuestFrame, writeHostFrame } from './isolated-frames.ts';
import type { IsolatedTurnAccess, IsolatedTurnRequest } from './isolated-runner.ts';
import { CONNECTION_CLOSE_MS } from './turn-limits.ts';

/** A fresh authenticated connection bound to this assignment. No retries
 * or redirects. Limit each response to MAX_CALLBACK_BYTES while reading.
 * On close, interrupt outstanding I/O and verify termination of the whole
 * runtime within CONNECTION_CLOSE_MS. Stop the process independently if a
 * graceful close would exhaust that budget. Quarantine an unconfirmed
 * runtime and reject close. */
export interface IsolatedConnection {
  send(frame: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
}

function unavailable(): never {
  throw new Error('Antigravity connection unavailable.');
}

/** Use only as the execution port of isolatedAntigravityRunner. The host
 * still validates the final report against its approved answer. */
export async function executeIsolatedTurn(
  request: IsolatedTurnRequest, access: IsolatedTurnAccess, connection: IsolatedConnection,
) {
  const { signal } = access;
  async function run() {
    // The assignment's previous check may predate provisioning.
    if (signal.aborted || await access.authorize() !== true || signal.aborted) return unavailable();
    const { id } = request.descriptor;
    let next = writeHostFrame(id, 0, { kind: 'execute', request });
    for (let sequence = 0; ; sequence++) {
      if (signal.aborted) return unavailable();
      const bytes = await connection.send(next, signal);
      if (signal.aborted) return unavailable();
      const reply = readGuestFrame(bytes, id, sequence);
      if (reply.kind === 'complete') return reply.answer;
      if (reply.kind === 'cleanup_failed') throw new AntigravityCleanupFailure();
      if (reply.kind === 'failed' || sequence + 1 === MAX_TURN_FRAMES) return unavailable();
      const value = reply.kind === 'authorize'
        ? await access.authorize()
        : await access.exchange(reply.message, signal);
      if (signal.aborted || (reply.kind === 'authorize' && value !== true)) return unavailable();
      next = writeHostFrame(id, sequence + 1, { kind: 'respond', value });
    }
  }

  // An assignment can end while waiting on transport or host I/O. Start
  // teardown immediately, even if the pending operation ignores its signal.
  const revoked = Promise.withResolvers<never>();
  const cancel = () => revoked.reject(new Error('Assignment ended.'));
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([run(), revoked.promise]);
  } catch (error) {
    if (error instanceof AntigravityCleanupFailure) throw error;
    return unavailable();
  } finally {
    signal.removeEventListener('abort', cancel);
    try {
      await boundedCleanup(connection.close(), CONNECTION_CLOSE_MS);
    } catch {
      throw new AntigravityCleanupFailure();
    }
  }
}
