import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { SelectedWorkspaceTurn } from '../config/whole-turn-selection.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { RunId } from '../work/types.ts';
import { opaqueId } from '../work/opaque-id.ts';
import type { Redelivery, Request, WorkspaceTurnHost } from './workspace-turn-runtime.ts';

// A new attempt would create a new Work execution and reservation. Until
// the host can restore the original one, keep the job and its claims.
export const workspaceTurnRecovery = 'workspace_turn_reconciliation_required';

let configured: WorkspaceTurnHost | undefined;
let registration = 0;
export function configureWorkspaceTurnHost(host: WorkspaceTurnHost | undefined) {
  configured = host;
  registration++;
}

export function hasWorkspaceTurnHost(model: string | undefined) {
  return configured !== undefined && model?.startsWith('google/') === true;
}

// The queued job pins the exact decision, without storing profile material.
// The accompanying modelUnavailable blocks ordinary preparation on old hosts.
export function workspaceTurnKeyFor(selection: SelectedWorkspaceTurn) {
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
  const pin = workspaceTurnKeyFor(selected);
  if (modelRoute || modelCredential || previous && previous.workspaceTurnKey !== pin) return refused;
  return { ...refused, workspaceTurnKey: pin };
}

// Pin this registration across the lazy import as well as later reads.
function binding() {
  const host = configured;
  return { host, current: () => configured === host, key: workspaceTurnKeyFor };
}

/** One instance per installation state owner. A dropped RPC must not
 * abandon an in-flight receipt. A second caller never joins its outcome. */
export function createWorkspaceTurnRecovery(
  current: (stores: TagStateStores) => boolean, waitUntil: (task: Promise<unknown>) => void,
) {
  const pending = new Set<string>();
  return async (env: PlatformEnv, stores: TagStateStores, runId: string): Promise<boolean> => {
    const installed = binding();
    const host = installed.host;
    const version = registration;
    if (!host?.recovery || typeof runId !== 'string' || !/^run_[0-9a-f]{40}$/.test(runId) || pending.has(runId)) return false;
    const ownerCurrent = () => version === registration && installed.current() && current(stores);
    pending.add(runId);
    let retained = false;
    const task = import('./workspace-recovery.ts')
      .then(runtime => retained && runtime.recoverRegisteredTurn({ env, stores, runId: runId as RunId, ownerCurrent }, host))
      .catch(() => false)
      .finally(() => pending.delete(runId));
    try {
      waitUntil(task);
      retained = true;
    } catch {
      // Without a lifetime for the receipt, never start the operation.
      return false;
    }
    return task;
  };
}

export async function confirmWorkspaceRedelivery(request: Redelivery) {
  const installed = binding();
  const runtime = await import('./workspace-turn-runtime.ts');
  return runtime.confirmWorkspaceRedelivery(installed, request);
}

export async function resumeWorkspaceTurn(request: Request, stopped?: () => Promise<boolean>) {
  const installed = binding();
  const runtime = await import('./workspace-turn-runtime.ts');
  return runtime.resumeWorkspaceTurn(installed, request, stopped);
}
