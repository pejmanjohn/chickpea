import { randomUUID } from 'node:crypto';
import type {
  WholeTurnAnswer, WholeTurnReceipt, WholeTurnRunner, WholeTurnTarget,
} from '../../slack/whole-turn-driver.ts';
import { AntigravityCleanupFailure, boundedCleanup, runAntigravityTurn, type AcpChannel } from './acp.ts';
import { openReadBridge, openReadCatalog, type ApprovedRead, type ApprovedReadCatalog } from './read-bridge.ts';

/** The host creates one assignment per execution. It has to outlive the
 * observer. A replacement runner cannot infer the absence of a prior send. */
interface Assignment {
  target: WholeTurnTarget;
  /** Atomically consume the durable launch grant for this exact message,
   * execution and fence before spawning. Never infer a fresh grant on restart. */
  claim(target: WholeTurnTarget, message: string, receipt: WholeTurnReceipt): Promise<boolean>;
  /** Require the latest observer fence, including on a Stop after revocation. */
  current(target: WholeTurnTarget, operation: 'observe' | 'stop'): Promise<boolean>;
  /** Live authority for the execution, independent of the observer's lease. */
  authorized(): Promise<boolean>;
  /** Revoked by the host on expiry, Stop or any change of owner or profile. */
  signal: AbortSignal;
  launch(signal: AbortSignal): Promise<AcpChannel>;
}

type Reads = { read?: Omit<ApprovedRead, 'signal' | 'authorize'>; catalog?: never }
  | { catalog: ApprovedReadCatalog; read?: never };

function unavailable(): never {
  throw new Error('Antigravity execution unavailable.');
}

async function waitForAnswer<T>(pending: Promise<T>, signal?: AbortSignal) {
  if (!signal) return pending;
  signal.throwIfAborted();
  const detached = Promise.withResolvers<never>();
  const detach = () => detached.reject(new Error('Detached observer.'));
  signal.addEventListener('abort', detach, { once: true });
  try {
    return await Promise.race([pending, detached.promise]);
  } finally {
    signal.removeEventListener('abort', detach);
  }
}

export function antigravityRunner(assignment: Assignment & Reads): WholeTurnRunner {
  const { key, digest, runnerId, profileGeneration, fence } = assignment.target;
  const address = { key, digest, runnerId, profileGeneration };
  const receipt = Object.freeze({ ...address, receiptId: randomUUID() });
  const stopped = new AbortController();
  const signal = AbortSignal.any([stopped.signal, assignment.signal]);
  let claimed = false;
  let pending: Promise<WholeTurnAnswer> | undefined;

  function matches(target: Omit<WholeTurnTarget, 'fence'>) {
    return key === target.key && digest === target.digest && runnerId === target.runnerId &&
      profileGeneration === target.profileGeneration;
  }

  async function check(target: WholeTurnTarget, operation: 'observe' | 'stop') {
    if (!matches(target) || !Number.isSafeInteger(target.fence) || target.fence < fence ||
        await assignment.current(target, operation) !== true ||
        (operation === 'observe' && signal.aborted)) unavailable();
  }

  async function authorize() {
    return !signal.aborted && await assignment.authorized() === true && !signal.aborted;
  }

  async function execute(message: string) {
    if (!await authorize()) unavailable();
    const read = assignment.catalog
      ? await openReadCatalog(assignment.catalog, { signal, authorize })
      : assignment.read && await openReadBridge({ ...assignment.read, signal, authorize });
    let channel: AcpChannel;
    try {
      if (!await authorize()) unavailable();
      channel = await assignment.launch(signal);
    } catch {
      await read?.close();
      return unavailable();
    }
    return runAntigravityTurn({ channel, message, signal, authorize, ...(read ? { read } : {}) });
  }

  return {
    async start(target, message) {
      if (claimed || signal.aborted || !matches(target) || target.fence !== fence) unavailable();
      claimed = true;
      if (await assignment.claim(target, message, receipt) !== true || signal.aborted) unavailable();
      pending = execute(message);
      // No observer may be attached at the instant the process fails.
      pending.catch(() => undefined);
      return receipt;
    },
    async lookup(target) {
      await check(target, 'observe');
      return pending ? receipt : undefined;
    },
    async observe(target, value, observationSignal) {
      if (!pending || !matches(value) || value.receiptId !== receipt.receiptId) unavailable();
      await check(target, 'observe');
      const answer = await waitForAnswer(pending, observationSignal);
      await check(target, 'observe');
      observationSignal?.throwIfAborted();
      return structuredClone(answer);
    },
    async stop(target) {
      await check(target, 'stop');
      stopped.abort();
      // The supervisor also verifies process teardown independently.
      if (pending) await boundedCleanup(pending.catch(error => {
        if (error instanceof AntigravityCleanupFailure) throw error;
      }), 6_000);
    },
  };
}
