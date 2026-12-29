import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { SelectedWorkspaceTurn, WorkspaceTurnReader, WorkspaceTurnRoute } from '../config/whole-turn-selection.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-bridge.ts';
import { opaqueId } from '../work/opaque-id.ts';
import type { WholeTurnHost, WholeTurnInput, WholeTurnRunner, WholeTurnTarget } from './whole-turn-driver.ts';
import type { prepareWorkspaceTurn } from './workspace-turn.ts';

type Prepared = Awaited<ReturnType<typeof prepareWorkspaceTurn>>;
type Input = WholeTurnInput<WorkspaceTurnRoute>;
type Request = Pick<Parameters<typeof prepareWorkspaceTurn>[0], 'env' | 'turn' | 'assignment' | 'memoryEpoch'>;
type Context = Pick<Request, 'env' | 'turn' | 'assignment'> & Pick<Prepared, 'plan' | 'route' | 'current'> &
  Pick<Input, 'execution' | 'turnId'> & { signal?: AbortSignal };

/** Installed once by a host with an isolated runner. Neither opening the
 * catalog nor binding a target may start a session. The host must check
 * live Slack authority, Stop and the Work fence on every operation. Check
 * these atomically with claiming the invocation, and revoke the grant and
 * stop its runner on a stored Stop even when no observer is attached.
 * A lost observer alone must never cancel an execution. */
interface WorkspaceTurnHost {
  read: WorkspaceTurnReader;
  catalog(context: Context): Promise<ApprovedReadCatalog>;
  connect(context: Context, input: Input, target: WholeTurnTarget, catalog: ApprovedReadCatalog):
    Promise<{ host: WholeTurnHost; runner: WholeTurnRunner }>;
  /** Delivery only. Verify the original settled reply and render, current
   * requester, speaker, Stop, destination and new Work delivery lease.
   * Never issue an execution grant or start a runner here. */
  confirmRedelivery?(request: Redelivery & { selected: SelectedWorkspaceTurn }): Promise<boolean>;
}

type Redelivery = Omit<Request, 'memoryEpoch'> & {
  turnId: string;
  execution: Input['execution'];
  approvedOutput: string;
  renderedPayload: string;
};

// A new attempt would create a new Work execution and reservation. Until
// the host can restore the original one, keep the job and its claims.
export const workspaceTurnRecovery = 'workspace_turn_reconciliation_required';

let configured: WorkspaceTurnHost | undefined;
export function configureWorkspaceTurnHost(host: WorkspaceTurnHost | undefined) {
  configured = host;
}

export function hasWorkspaceTurnHost(model: string | undefined) {
  return configured !== undefined && model?.startsWith('google/') === true;
}

// The queued job pins the exact decision, without storing profile material.
// The accompanying modelUnavailable blocks ordinary preparation on old hosts.
function key(selection: SelectedWorkspaceTurn) {
  return opaqueId('workspace_turn_v1', JSON.stringify(selection));
}

/** Undefined keeps the ordinary route. An unsuccessful read is a refusal,
 * as is a change of payer or profile while promoting a candidate message. */
export async function admitWorkspaceTurn(
  assignment: ResolvedAssignment, env: PlatformEnv | undefined, previous?: ResolvedAssignment,
): Promise<ResolvedAssignment | undefined> {
  const host = configured;
  const { model, effort, workspaceId } = assignment;
  if (!previous?.workspaceTurnKey && !hasWorkspaceTurnHost(model)) return;
  const { modelRoute, modelCredential, workspaceTurnKey, ...rest } = assignment;
  const refused = { ...rest, modelUnavailable: true as const };
  if (!host || !env || !model || workspaceTurnKey !== undefined || assignment.modelUnavailable || assignment.modelProblem) return refused;
  const { selectWorkspaceTurn } = await import('../config/whole-turn-selection.ts');
  const selected = await selectWorkspaceTurn(env, host.read, { workspaceId, model, ...(effort && { effort }) });
  if (!selected || configured !== host || previous?.modelUnavailable && !previous.workspaceTurnKey) return refused;
  if (selected.kind === 'ordinary') return previous?.workspaceTurnKey ? refused : undefined;
  const pin = key(selected);
  if (modelRoute || modelCredential || previous && previous.workspaceTurnKey !== pin) return refused;
  return { ...refused, workspaceTurnKey: pin };
}

async function pinnedSelection({ env, assignment, turn }: Omit<Request, 'memoryEpoch'>) {
  const host = configured;
  const { workspaceTurnKey, modelUnavailable, ...plain } = assignment;
  const { workspaceId, model, effort } = plain;
  const { WholeTurnFailure } = await import('./whole-turn-driver.ts');
  if (!host || !workspaceTurnKey || modelUnavailable !== true || !model || !turn.speaker ||
      turn.speaker.kind === 'unavailable' || !turn.actorMembershipId || workspaceId !== turn.workspaceId ||
      assignment.channelId !== turn.channelId || plain.modelRoute || plain.modelCredential || plain.modelProblem) {
    throw new WholeTurnFailure('refused');
  }
  const { selectWorkspaceTurn } = await import('../config/whole-turn-selection.ts');
  const selected = await selectWorkspaceTurn(env, host.read, { workspaceId, model, ...(effort && { effort }) });
  if (configured !== host || selected?.kind !== 'subscription' || key(selected) !== workspaceTurnKey) {
    throw new WholeTurnFailure('authority');
  }
  return { host, selected, plain };
}

export async function confirmWorkspaceRedelivery(request: Redelivery) {
  const { host, selected } = await pinnedSelection(request);
  return await host.confirmRedelivery?.({ ...request, selected }) === true && configured === host;
}

/** Reconstruct from the current trusted selection, never from a credential
 * or an ordinary held plan. The projection lives only for this observation. */
export async function resumeWorkspaceTurn(
  { env, assignment, turn, memoryEpoch }: Request,
  stopped: () => Promise<boolean> = async () => false,
) {
  const { host, selected, plain } = await pinnedSelection({ env, assignment, turn });
  const { WholeTurnFailure, workspaceTurnTarget, createWorkspaceTurnDriver, confirmWorkspaceReply } = await import('./whole-turn-driver.ts');
  const { prepareWorkspaceTurn } = await import('./workspace-turn.ts');
  const prepared = await prepareWorkspaceTurn({ env, read: host.read, selected, assignment: plain, turn, memoryEpoch });
  let confirm: (() => Promise<void>) | undefined;
  let revoke: (() => Promise<void>) | undefined;
  const current = async () => configured === host && await prepared.current() && configured === host;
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
      const context: Context = {
        env, assignment, turn, plan: prepared.plan, route: prepared.route, current, turnId, execution,
        ...(observer.observationSignal && { signal: observer.observationSignal }),
      };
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
