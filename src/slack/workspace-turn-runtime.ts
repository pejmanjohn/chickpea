import { selectWorkspaceTurn, type SelectedWorkspaceTurn, type WorkspaceTurnReader, type WorkspaceTurnRoute } from '../config/whole-turn-selection.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-bridge.ts';
import {
  WholeTurnFailure, workspaceTurnTarget, createWorkspaceTurnDriver, confirmWorkspaceReply,
  type WholeTurnHost, type WholeTurnInput, type WholeTurnRunner, type WholeTurnTarget,
} from './whole-turn-driver.ts';
import { prepareWorkspaceTurn } from './workspace-turn.ts';
import { workspaceSlackReaders, type WorkspaceReadPolicy } from './workspace-turn-readers.ts';

type Prepared = Awaited<ReturnType<typeof prepareWorkspaceTurn>>;
type Input = WholeTurnInput<WorkspaceTurnRoute>;
export type Request = Pick<Parameters<typeof prepareWorkspaceTurn>[0], 'env' | 'turn' | 'assignment' | 'memoryEpoch'>;
export type WorkspaceReadContext = Pick<Request, 'env' | 'turn' | 'assignment'> & Pick<Prepared, 'plan' | 'route' | 'current'> &
  Pick<Input, 'execution' | 'turnId'> & { signal?: AbortSignal };
type Context = WorkspaceReadContext & {
  slackReaders(policy: WorkspaceReadPolicy): ApprovedReadCatalog;
};

/** Installed once by a host with an isolated runner. Neither opening the
 * catalog nor binding a target may start a session. The host must check
 * live Slack authority, Stop and the Work fence on every operation. Check
 * these atomically with claiming the invocation, and revoke the grant and
 * stop its runner on a stored Stop even when no observer is attached.
 * A lost observer alone must never cancel an execution. */
export interface WorkspaceTurnHost {
  read: WorkspaceTurnReader;
  catalog(context: Context): Promise<ApprovedReadCatalog>;
  connect(context: Context, input: Input, target: WholeTurnTarget, catalog: ApprovedReadCatalog):
    Promise<{ host: WholeTurnHost; runner: WholeTurnRunner }>;
  /** Delivery only. Verify the original settled reply and render, current
   * requester, speaker, Stop, destination and new Work delivery lease.
   * Never issue an execution grant or start a runner here. */
  confirmRedelivery?(request: Redelivery & { selected: SelectedWorkspaceTurn }): Promise<boolean>;
}

export type Redelivery = Omit<Request, 'memoryEpoch'> & {
  turnId: string;
  execution: Input['execution'];
  approvedOutput: string;
  renderedPayload: string;
};

type Binding = {
  host: WorkspaceTurnHost | undefined;
  current(): boolean;
  key(selection: SelectedWorkspaceTurn): string;
};

async function pinnedSelection(binding: Binding, { env, assignment, turn }: Omit<Request, 'memoryEpoch'>) {
  const { host, key } = binding;
  const { workspaceTurnKey, modelUnavailable, ...plain } = assignment;
  const { workspaceId, model, effort } = plain;
  if (!host || !binding.current() || !workspaceTurnKey || modelUnavailable !== true || !model || !turn.speaker ||
      turn.speaker.kind === 'unavailable' || !turn.actorMembershipId || workspaceId !== turn.workspaceId ||
      assignment.channelId !== turn.channelId || plain.modelRoute || plain.modelCredential || plain.modelProblem) {
    throw new WholeTurnFailure('refused');
  }
  const selected = await selectWorkspaceTurn(env, host.read, { workspaceId, model, ...(effort && { effort }) });
  if (!binding.current() || selected?.kind !== 'subscription' || key(selected) !== workspaceTurnKey) {
    throw new WholeTurnFailure('authority');
  }
  return { host, selected, plain };
}

export async function confirmWorkspaceRedelivery(binding: Binding, request: Redelivery) {
  const { host, selected } = await pinnedSelection(binding, request);
  return await host.confirmRedelivery?.({ ...request, selected }) === true && binding.current();
}

/** Reconstruct from the current trusted selection, never from a credential
 * or an ordinary held plan. The projection lives only for this observation. */
export async function resumeWorkspaceTurn(
  binding: Binding, { env, assignment, turn, memoryEpoch }: Request,
  stopped: () => Promise<boolean> = async () => false,
) {
  const { host, selected, plain } = await pinnedSelection(binding, { env, assignment, turn });
  const prepared = await prepareWorkspaceTurn({ env, read: host.read, selected, assignment: plain, turn, memoryEpoch });
  let confirm: (() => Promise<void>) | undefined;
  let revoke: (() => Promise<void>) | undefined;
  const current = async () => binding.current() && await prepared.current() && binding.current();
  return {
    plan: prepared.plan, route: prepared.route, current,
    async stopIfRequested() {
      if (!await stopped()) return false;
      await revoke?.();
      return true;
    },
    async confirmDelivery() {
      if (!confirm || !await current()) throw new WholeTurnFailure('authority');
      await confirm();
    },
    async execute({ message, turnId, execution, ...observer }: Omit<Input, 'requestedModel' | 'route' | 'conversationKey' | 'dispatchAllowed'>) {
      const request: WorkspaceReadContext = {
        env, assignment, turn, plan: prepared.plan, route: prepared.route, current, turnId, execution,
        ...(observer.observationSignal && { signal: observer.observationSignal }),
      };
      const context: Context = { ...request, slackReaders: policy => workspaceSlackReaders(request, policy) };
      observer.observationSignal?.throwIfAborted();
      if (!await current()) throw new WholeTurnFailure('authority');
      const catalog = await host.catalog(context);
      const input = prepared.input({ message, turnId, execution }, catalog);
      const target = workspaceTurnTarget(input);
      const ports = await host.connect(context, input, target, catalog);
      const authorized = confirmWorkspaceReply(ports.host, input);
      const driver = createWorkspaceTurnDriver(ports.host, ports.runner);
      revoke = () => driver.stop(target);
      const result = await driver.execute({
        ...observer, ...input, dispatchAllowed: async () => await current() && !await stopped(),
      });
      if (!await current()) throw new WholeTurnFailure('authority');
      confirm = authorized;
      return result;
    },
  };
}
