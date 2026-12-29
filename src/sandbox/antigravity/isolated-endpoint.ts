import { AntigravityCleanupFailure, boundedCleanup, type AcpChannel } from './acp.ts';
import { readHostFrame, writeGuestFrame } from './isolated-frames.ts';
import { runIsolatedAntigravityTurn } from './isolated-turn.ts';

type GuestBody = Parameters<typeof writeGuestFrame>[2];

function failure() {
  return new Error('Isolated Antigravity endpoint unavailable.');
}

/** One endpoint per disposable guest. The supervisor bounds incoming bytes,
 * binds the connection to this assignment and verifies exit after close. */
export function createIsolatedEndpoint(input: {
  signal: AbortSignal;
  launch(signal: AbortSignal): Promise<AcpChannel>;
}) {
  const stop = new AbortController();
  const signal = AbortSignal.any([input.signal, stop.signal]);
  let id: string | undefined;
  let sequence = 0;
  let output: PromiseWithResolvers<GuestBody> | undefined;
  let callback: PromiseWithResolvers<unknown> | undefined;
  let done = Promise.resolve();
  let closing: Promise<void> | undefined;

  function close() {
    if (!closing) {
      // Allow ACP's one-second cancellation and four-second cleanup
      // within the connection's 5.5-second shutdown budget.
      closing = boundedCleanup(done, 5_250);
      signal.removeEventListener('abort', revoke);
      stop.abort();
      callback?.reject(failure());
      output?.resolve({ kind: 'failed' });
    }
    return closing;
  }

  function revoke() {
    // Retain any cleanup failure for the supervisor awaiting close().
    void close().catch(() => undefined);
  }
  signal.addEventListener('abort', revoke, { once: true });

  async function ask(body: GuestBody, active: AbortSignal) {
    if (!output || callback || signal.aborted || active.aborted) {
      revoke();
      throw failure();
    }
    const pending = callback = Promise.withResolvers<unknown>();
    // The lifetime listener must survive each individual callback.
    if (active !== signal) active.addEventListener('abort', revoke, { once: true });
    try {
      output.resolve(body);
      return await pending.promise;
    } finally {
      if (active !== signal) active.removeEventListener('abort', revoke);
    }
  }

  async function run(request: unknown) {
    const deadline = setTimeout(revoke, 120_000);
    try {
      const answer = await runIsolatedAntigravityTurn(request, {
        signal, launch: active => input.launch(active),
        async authorize() { return await ask({ kind: 'authorize' }, signal) === true; },
        exchange(message, active) { return ask({ kind: 'exchange', message }, active); },
      });
      output?.resolve({ kind: 'complete', answer });
    } catch (error) {
      if (error instanceof AntigravityCleanupFailure) {
        output?.resolve({ kind: 'cleanup_failed' });
        throw error;
      }
      output?.resolve({ kind: 'failed' });
    } finally {
      clearTimeout(deadline);
      if (callback) revoke();
    }
  }

  async function receive(bytes: Uint8Array) {
    try {
      if (signal.aborted || output) throw failure();
      const frame = readHostFrame(bytes, sequence);
      const slot = output = Promise.withResolvers<GuestBody>();
      // Install the response slot before starting or resuming the guest.
      if (frame.kind === 'execute') {
        if (id !== undefined) throw failure();
        id = frame.id;
        done = Promise.resolve().then(() => run(frame.request));
        void done.catch(() => undefined);
      } else {
        if (frame.id !== id || !callback) throw failure();
        callback.resolve(frame.value);
        callback = undefined;
      }
      const body = await slot.promise;
      if (signal.aborted) throw failure();
      output = undefined;
      return writeGuestFrame(frame.id, sequence++, body);
    } catch {
      await close();
      throw failure();
    }
  }

  return { receive, close };
}
