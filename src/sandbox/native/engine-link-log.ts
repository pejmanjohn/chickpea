import { AsyncLocalStorage } from 'node:async_hooks';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { submissionFields, submissionRefFields } from '../../observability/engine-log.ts';
import { isSandboxDisconnect } from '../reconnect.ts';
import { clock } from './engine-clock.ts';
import type { EngineLinkCall, EngineLinkRefusal, EngineLinkResult } from './engine-contract.ts';

// Polls carry no turn job ID and a wake by ID can lose the object's name.
// Hash the platform address once per stub or object, never a request field.
export function linkReference(address: string, stub?: object) {
  try {
    // DurableObjectStub.id and ctx.id are the same address. In-process
    // adapters without a platform ID can still use their local name.
    return opaqueTurnRef(stub && 'id' in stub ? String(stub.id) : address);
  } catch { return undefined; }
}

const refusals: ReadonlySet<EngineLinkRefusal> = new Set([
  'capacity', 'busy', 'no_grant', 'expired', 'lost', 'unavailable', 'launch_limit',
]);
export function closedReason(reason: EngineLinkRefusal) {
  return refusals.has(reason) ? reason : 'unavailable';
}

function operation(call: EngineLinkCall) {
  const op = call?.op;
  switch (op) {
    case 'prepare': return call.probe === true ? 'probe' : 'prepare';
    case 'claim': case 'render': case 'release': return op;
    case 'exchange': {
      const kind = call.request?.command?.kind;
      switch (kind) {
        case 'attach': case 'poll': case 'permit': case 'result': case 'stop': case 'erase': return kind;
      }
    }
  }
  return 'unknown';
}

function classify(error: unknown) {
  if (error && typeof error === 'object') {
    if ('overloaded' in error && error.overloaded === true) return 'overloaded';
    if ('name' in error && error.name === 'AbortError') return 'abort';
  }
  return isSandboxDisconnect(error) ? 'retryable_disconnect' : 'other';
}

// Workers Logs can capture the exception independently of the invocation log.
// Keep retry semantics and fixed local diagnostics, never the original stack,
// cause, validation issues, arbitrary error name or platform message.
export function companionFailure(error: unknown): Error {
  try {
    switch (classify(error)) {
      case 'overloaded': return Object.assign(new Error('Companion overloaded.'), { overloaded: true });
      case 'abort': return Object.assign(new Error('Companion aborted.'), { name: 'AbortError' });
      case 'retryable_disconnect': return Object.assign(new Error('Companion disconnected.'), { retryable: true });
    }
    const message = error instanceof Error ? error.message : undefined;
    switch (message) {
      case 'Wrong owner.': case 'Wrong engine address.': case 'Invalid engine instance.':
      case 'Invalid engine monthly hours.': case 'The grant ended before its usage was stored.':
        return new Error(message);
    }
  } catch { /* Even reading a thrown value can fail. */ }
  return new Error('Companion failed.');
}

// Preserve synchronous throws as well as asynchronous rejection and alarm retries.
export function companionCall<T>(work: () => Promise<T>): Promise<T> {
  try { return work().catch(error => { throw companionFailure(error); }); }
  catch (error) { throw companionFailure(error); }
}

type Work = () => Promise<EngineLinkResult>;
type Companion = { flueSubmissionRef?: string; stage: 'verify' | 'route' | 'pop' | 'take' | 'boot'; takeAttempt?: 1 | 2 };
type Main = { flueSubmissionRef?: string; stage: 'preflight' | 'scope' | 'rpc' | 'reply'; attempt: number; stub: 'fresh' | 'reused' };
const current = new AsyncLocalStorage<Companion>();
export function linkSubmission(refs?: { flueSubmissionRef?: string }) {
  return submissionRefFields(refs?.flueSubmissionRef ?? current.getStore()?.flueSubmissionRef);
}

export function linkStage(stage: 'route' | 'pop' | 'boot' | 'take', attempt?: 1 | 2) {
  const link = current.getStore();
  if (link) {
    link.stage = stage;
    if (attempt) link.takeAttempt = attempt;
  }
}

// Observe the original promise without inserting a wait, replacing a thrown
// value, or putting telemetry on the wire or in durable state.
function observe(turnRef: string | undefined, call: EngineLinkCall, context: Main | Companion, work: Work) {
  const main = 'stub' in context;
  const start = clock();
  let label: ReturnType<typeof operation> = 'unknown';
  try { label = operation(call); } catch { /* An invalid call still goes through verification. */ }
  try {
    if (call && 'turn' in call) Object.assign(context, submissionFields(call.turn?.flueSubmissionId));
    else if (call?.op === 'exchange' && call.release) Object.assign(context, submissionFields(call.release.turn.flueSubmissionId));
  } catch { /* Unverified input. */ }
  const fields = { ...submissionRefFields(context.flueSubmissionRef), process: main ? 'main' : 'companion', turnRef, operation: label };
  if (!main) {
    try { console.log({ event: 'chickpea.native_engine.link_entry', ...fields }); } catch { /* Best effort. */ }
  }
  const finish = (result?: EngineLinkResult, error?: unknown) => {
    try {
      const outcome = result === undefined ? { outcome: 'threw', errorClass: classify(error) } :
        result.ok ? { outcome: 'returned' } :
          { outcome: 'refused', reason: closedReason(result.reason) };
      console.log({ event: main ? 'chickpea.native_engine.link_attempt' : 'chickpea.native_engine.link_exit',
        ...fields, ...context, elapsedMs: Math.max(0, Math.round(clock() - start)), ...outcome });
    } catch { /* Logging must never reject a link. */ }
  };
  try {
    const result = work();
    void result.then(value => finish(value), error => finish(undefined, error));
    return result;
  } catch (error) {
    finish(undefined, error);
    throw error;
  }
}

// Reconnect and the independent cleanup retry replay the same call object.
// Count at dispatch, so overlapping attempts keep their own number.
const attempts = new WeakMap<EngineLinkCall, number>();
export function traceMainLink(turnRef: string | undefined, call: EngineLinkCall, reused: boolean, work: (state: Main) => Promise<EngineLinkResult>, submissionId?: string) {
  const attempt = (attempts.get(call) ?? 0) + 1;
  if (call && typeof call === 'object') attempts.set(call, attempt);
  const state: Main = { ...submissionFields(submissionId), stage: 'preflight', attempt, stub: reused ? 'reused' : 'fresh' };
  return observe(turnRef, call, state, () => work(state));
}

export function traceCompanionLink(turnRef: string | undefined, call: EngineLinkCall, work: Work, ref?: string) {
  const state: Companion = { ...submissionRefFields(ref), stage: 'verify' };
  return observe(turnRef, call, state, () => current.run(state, work));
}
