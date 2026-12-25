import { CoreError } from '../core-error.ts';
import type { ChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import type { CodingWorkerBinding } from './coding-worker-binding.ts';
import type { NativeCodingWorker } from './coding-worker-route.ts';
import { CodingWorkerFailedError, type CodingWorkerReceipt, type NativeProgress } from './coding-worker-client.ts';

type Usage = ChickpeaResponseMetadata['usage'];

export type NativeOutcome =
  | { state: 'completed'; text: string; reportedUsage?: Usage }
  | { state: 'failed' | 'interrupted' | 'unknown' };

export interface NativeTurn {
  outcome: Promise<NativeOutcome>;
  steer(message: string): Promise<void>;
  interrupt(): Promise<void>;
}

export interface NativeWorkerHost {
  authorize: NativeCodingWorker['authorize'];
  /** Atomically reserve an unused job name. The reservation must survive the host. */
  reserve(instanceId: string): Promise<boolean>;
  /** Revoke the job's authority and confirm its process tree can no longer write. */
  endExecution(instanceId: string): Promise<boolean>;
  /** Only the host can account for requests the harness discarded during steering. */
  measuredUsage?(instanceId: string): Promise<Usage | undefined>;
  launch(input: {
    instanceId: string;
    binding: CodingWorkerBinding;
    message: string;
    progress: (status: NativeProgress) => void;
  }): Promise<NativeTurn>;
}

class StoppedBeforeLaunch extends CoreError {}
type JobOutcome = NativeOutcome | { state: 'not_dispatched' };

interface Job {
  receipt: CodingWorkerReceipt;
  turn: Promise<NativeTurn>;
  outcome: Promise<JobOutcome>;
  settled: boolean;
  stopping?: Promise<void>;
  guidance: Map<string, Promise<void>>;
  observers: Set<(status: NativeProgress) => void>;
}

/** One supervisor per host turn. A coordinator can disconnect without owning the process. */
export function createNativeCodingWorker(host: NativeWorkerHost): NativeCodingWorker {
  const jobs = new Map<string, Job>();
  const lookup = (id: string, submissionId: string) => {
    const job = jobs.get(id);
    if (!job || job.receipt.submissionId !== submissionId) throw new Error('Native task unavailable.');
    return job;
  };

  function launch(instanceId: string, binding: CodingWorkerBinding, message: string): Job {
    const observers = new Set<(status: NativeProgress) => void>();
    const receipt = { submissionId: instanceId, uid: crypto.randomUUID(), acceptedAt: new Date().toISOString() };
    let admitted = false;
    const turn = host.reserve(instanceId).then((reserved) => {
      if (!reserved) throw new Error('An earlier native task may still be running.');
      if (job.stopping) throw new StoppedBeforeLaunch('Native task stopped before launch.');
      admitted = true;
      return host.launch({
        instanceId, binding, message,
        progress(status) {
          for (const publish of observers) publish(status);
        },
      });
    });
    const job: Job = {
      receipt, turn, observers, settled: false, guidance: new Map(),
      outcome: turn.then((run) => run.outcome)
        .catch((error): JobOutcome => ({ state: error instanceof StoppedBeforeLaunch ? 'not_dispatched' : 'unknown' }))
        .then(async (outcome): Promise<JobOutcome> => {
          // A terminal harness event can precede the exit of its shell commands.
          if (admitted && !(await host.endExecution(instanceId).catch(() => false))) return { state: 'unknown' };
          job.settled = outcome.state !== 'unknown';
          return outcome;
        }),
    };
    jobs.set(instanceId, job);
    return job;
  }

  function interrupt(job: Job) {
    return job.stopping ??= job.turn.then(async (run) => {
      if (!job.settled) await run.interrupt();
    });
  }

  return {
    authorize: (binding, turnId) => host.authorize(binding, turnId),
    client: {
      handle: (id) => ({
        async dispatch({ message, initialData }) {
          const job = jobs.get(id) ?? launch(id, initialData, message);
          await job.turn;
          return job.receipt;
        },
        async steer(submissionId, key, message) {
          const job = lookup(id, submissionId);
          const turn = await job.turn;
          if (job.settled || job.stopping) throw new Error('Native task no longer accepts guidance.');
          const sent = job.guidance.get(key) ?? turn.steer(message);
          job.guidance.set(key, sent);
          await sent;
          return job.receipt;
        },
        async abort() {
          const job = jobs.get(id);
          if (job) await interrupt(job);
        },
      }),
      async observe({ instanceId, receipt, signal, onProgress }) {
        const job = lookup(instanceId, receipt.submissionId);
        if (job.receipt.uid !== receipt.uid) throw new Error('Invalid native task receipt.');
        job.observers.add(onProgress);
        try {
          const result = await untilAborted(job.outcome, signal);
          if (result.state === 'unknown') throw new Error('Native task settlement unknown.');
          if (result.state !== 'completed' || job.stopping) throw new CodingWorkerFailedError();
          const usage = host.measuredUsage
            ? await untilAborted(host.measuredUsage(instanceId).catch(() => undefined), signal)
            : undefined;
          signal.throwIfAborted();
          if (job.stopping) throw new CodingWorkerFailedError();
          return { text: result.text, ...(usage ? { usage } : {}) };
        } finally {
          job.observers.delete(onProgress);
        }
      },
      async settled({ instanceId, submissionId }) {
        const job = lookup(instanceId, submissionId);
        return job.settled || !!job.stopping;
      },
    },
    async stop(id, signal) {
      const job = jobs.get(id);
      if (!job) return await untilAborted(host.reserve(id), signal) ? 'not_dispatched' : 'unconfirmed';
      void interrupt(job).catch(() => undefined);
      const result = await untilAborted(job.outcome, signal);
      if (result.state === 'not_dispatched') return 'not_dispatched';
      if (result.state === 'unknown') return 'unconfirmed';
      return result.state === 'interrupted' ? 'stopped' : 'finished';
    },
  };
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
