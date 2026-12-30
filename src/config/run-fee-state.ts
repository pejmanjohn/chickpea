import type { ModelRequestPurpose } from '../usage/model-requests.ts';
import type { FeeRun, RunKind } from '../usage/run-fees.ts';
import {
  admitRunTask,
  observeFeeDecision,
  platformFundingConfigured,
  platformFundingRefusalError,
  postRunFee,
  type FeeObserver,
  type FeePost,
  type PlatformFundingRefusal,
} from './platform-funding.ts';

/** One fee state per admitted attempt. Construction never posts a fee. */
export function createRunFees({ installationId, runKind, purpose, runId, agentId, observe }: {
  installationId: string | undefined;
  runKind: RunKind | undefined;
  purpose: ModelRequestPurpose;
  runId: string;
  agentId: string | null;
  observe?: FeeObserver;
}) {
  return installationId && runKind && purpose === 'reply' && platformFundingConfigured()
    ? new RunFees(runKind, { installationId, runId, agentId }, runKind === 'interactive' ? observe : undefined)
    : undefined;
}

class RunFees {
  readonly #kind: RunKind;
  readonly #observe: FeeObserver | undefined;
  readonly #run: Omit<FeePost, 'tier'>;
  #taskFee: 'unposted' | Promise<void> | 'posted' | { readonly refused: PlatformFundingRefusal } = 'unposted';
  #admission: Promise<void> | undefined;
  /** Set by the attempt's sandbox, the one place that knows which repository credentials minted. */
  repositoryShell = false;

  constructor(kind: RunKind, run: Omit<FeePost, 'tier'>, observe: FeeObserver | undefined) {
    this.#observe = observe;
    this.#kind = kind;
    this.#run = run;
  }

  get feeRun(): FeeRun {
    return this.#kind === 'scheduled'
      ? { kind: 'scheduled' }
      : { kind: 'interactive', repositoryShell: this.repositoryShell };
  }

  /** Throws the refusal once the task is refused, by the attempt's one admission or by its post. */
  throwIfRefused(): void {
    const fee = this.#taskFee;
    if (typeof fee === 'object' && 'refused' in fee) throw platformFundingRefusalError(fee.refused);
  }

  /** A routine is a task from its start, so it is admitted as one before its first request. */
  async beforeRequest(): Promise<void> {
    if (this.#kind === 'scheduled') await this.requireTaskAdmitted();
    else this.throwIfRefused();
  }

  /** Parallel calls await the same admission in flight, so the host is asked once. */
  async requireTaskAdmitted(): Promise<void> {
    this.#admission ??= this.#admitTask();
    await this.#admission;
    this.throwIfRefused();
  }

  async #admitTask(): Promise<void> {
    const admission = await admitRunTask(this.#run, this.#observe);
    if (admission !== 'admitted') this.#taskFee = { refused: admission };
  }

  chatFee?: ReturnType<typeof postRunFee>;
  postChatFee() {
    this.chatFee ??= postRunFee({ ...this.#run, tier: 'chat' });
  }

  /** One post per run; a refusal is only recorded, and the proxy throws it before the next request. */
  postTaskFee(): Promise<void> {
    if (this.#taskFee === 'unposted') this.#taskFee = this.#postTaskFee();
    return this.#taskFee instanceof Promise ? this.#taskFee : Promise.resolve();
  }

  async #postTaskFee(): Promise<void> {
    const outcome = await postRunFee({ ...this.#run, tier: 'task' });
    this.#taskFee = outcome.kind === 'refused'
      ? { refused: outcome.cause ? { kind: 'credits_exhausted', cause: outcome.cause } : { kind: 'credits_exhausted' } }
      : outcome.kind === 'unanswered' ? 'unposted' : 'posted';
    if (this.#observe) {
      const { kind } = outcome;
      observeFeeDecision(this.#observe, 'task',
        kind === 'posted' || kind === 'duplicate' || kind === 'not_applicable' || kind === 'refused' || kind === 'unanswered'
          ? kind : 'malformed');
    }
  }
}
