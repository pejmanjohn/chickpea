/**
 * The main Worker's side of the secret egress: the guarded MCP fetch's last
 * hop when the Worker has a SECRET_EGRESS binding (Chickpea Cloud, and the
 * Amber and Cobalt lanes). Loaded only then.
 *
 * Requests that come close together, as one MCP client's do, share one
 * session, so they count as one call on the binding. A session closes once
 * nothing has used it for a while, and one that failed is never used again.
 * A session lives as long as the request that opened it, or for a Durable
 * Object as long as the object; a later request that finds it gone opens
 * another, since nothing was sent on it.
 *
 * An AbortSignal can't cross the binding, so the request's signal is kept
 * here. Before the answer, an abort stops the wait and cancels the answer's
 * body when it comes; after, it ends the body. Ending the body ends the
 * request upstream.
 *
 * Every failure is a TypeError, as fetch's own is, with one fixed message:
 * never the URL, the runtime's message or a cause.
 */
import {
  secretEgressFailureIn,
  secretEgressFailureMessage,
  type SecretEgressBinding,
  type SecretEgressInit,
  type SecretEgressSession,
} from './contract.ts';

/** How long a session stays open with nothing in flight: longer than a model takes between tool calls. */
export const SECRET_EGRESS_SESSION_IDLE_MS = 60_000;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
/** workerd's refusal of a stub kept from a request that has ended. It refuses before anything is sent. */
const FROM_ENDED_REQUEST = /^Cannot perform I\/O on behalf of a different request\b/;

interface Held {
  session: Promise<SecretEgressSession>;
  /** Requests in flight and bodies still open. */
  users: number;
  idle?: ReturnType<typeof setTimeout> | undefined;
}

export function createSecretEgressFetch(
  binding: SecretEgressBinding,
  idleMs = SECRET_EGRESS_SESSION_IDLE_MS,
): (request: Request) => Promise<Response> {
  let current: Held | undefined;
  const acquire = (): Held => {
    const held = current ??= { session: Promise.resolve().then(() => binding.open()), users: 0 };
    clearTimeout(held.idle);
    held.idle = undefined;
    held.users += 1;
    return held;
  };
  const release = (held: Held): void => {
    held.users -= 1;
    if (held.users > 0) return;
    if (held !== current) {
      close(held);
      return;
    }
    held.idle = setTimeout(() => {
      if (current !== held || held.users > 0) return;
      current = undefined;
      close(held);
    }, idleMs);
    (held.idle as { unref?: () => void }).unref?.();
  };

  return async (request) => {
    const { signal } = request;
    signal.throwIfAborted();
    const init = await initOf(request);
    let held = acquire();
    let releaseNow = true;
    const send = async (): Promise<Response> => {
      try {
        return await (await held.session).send(request.url, init);
      } catch (error) {
        // An aborted request is over: its session was released already, and nothing more is sent for it.
        if (signal.aborted || !(error instanceof Error && FROM_ENDED_REQUEST.test(error.message))) throw error;
        if (current === held) current = undefined;
        release(held);
        held = acquire();
        return (await held.session).send(request.url, init);
      }
    };
    try {
      const response = await unlessAborted(send(), signal);
      if (response.body === null || NULL_BODY_STATUSES.has(response.status)) return response;
      releaseNow = false;
      return withBodyEnding(response, signal, (failed) => {
        // A body that broke without an abort may be the session's own failure: the next request opens another.
        if (failed && current === held) current = undefined;
        release(held);
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const failure = error instanceof Error ? secretEgressFailureIn(error.message) : undefined;
      // Not the egress's own answer: the session itself failed, so the next request opens another.
      if (failure === undefined && current === held) current = undefined;
      throw new TypeError(secretEgressFailureMessage(failure ?? 'unavailable'));
    } finally {
      if (releaseNow) release(held);
    }
  };
}

function close(held: Held): void {
  // A session from an ended request refuses even this; it is gone already.
  void held.session.then((session) => (session as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.()).catch(() => undefined);
}

async function initOf(request: Request): Promise<SecretEgressInit> {
  return {
    method: request.method,
    headers: [...request.headers],
    ...(request.body === null ? {} : { body: await request.arrayBuffer() }),
  };
}

function unlessAborted(answer: Promise<Response>, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
      void answer.then((response) => response.body?.cancel().catch(() => undefined), () => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** The answer with a body that ends the upstream request when it is cancelled or the signal aborts, and says when it is done. */
function withBodyEnding(response: Response, signal: AbortSignal, ended: (failed: boolean) => void): Response {
  const reader = response.body!.getReader();
  let open = true;
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  const finish = (failed = false) => {
    if (!open) return;
    open = false;
    signal.removeEventListener('abort', onAbort);
    ended(failed);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch {
        finish(!signal.aborted);
        controller.error(signal.aborted ? signal.reason : new TypeError(secretEgressFailureMessage('other')));
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
