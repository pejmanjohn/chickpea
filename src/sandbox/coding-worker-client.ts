import type { ActivityStatus } from '../activity/semantic.ts';
import type { ChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import type { CodingWorkerBinding } from './coding-worker-binding.ts';

export type NativeProgress = 'bash' | 'edit';

export interface CodingWorkerReceipt {
  submissionId: string;
  acceptedAt: string;
  uid: string;
}

export interface CodingWorkerReply {
  text: string;
  usage?: ChickpeaResponseMetadata['usage'];
  returnedModel?: ChickpeaResponseMetadata['returnedModel'];
}

export { CodingWorkerFailedError } from './coding-worker-error.ts';

/** One worker instance, as the tool drives it. */
export interface CodingWorkerHandle {
  dispatch(request: {
    message: string;
    initialData: CodingWorkerBinding;
    idempotencyKey: string;
  }): Promise<CodingWorkerReceipt>;
  steer?(submissionId: string, key: string, message: string): Promise<CodingWorkerReceipt>;
  abort(): Promise<void>;
}

/**
 * How the tool reaches coding workers. Production dispatches with Flue's
 * `init()` and observes with the bounded reader: never Flue's long-poll
 * `read()`, which nests cross-object subrequests on Cloudflare until the
 * platform rejects them (see ../slack/bounded-agent-observation.ts).
 */
export interface CodingWorkerClient {
  handle(instanceId: string): CodingWorkerHandle;
  observe(input: {
    instanceId: string;
    receipt: CodingWorkerReceipt;
    onProgress: (status: ActivityStatus | NativeProgress) => void;
    signal: AbortSignal;
  }): Promise<CodingWorkerReply>;
  /** Whether the submission has settled, from one read that never waits. */
  settled(input: { instanceId: string; submissionId: string }): Promise<boolean>;
}
