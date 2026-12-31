import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { SelectedWorkspaceTurn } from '../config/whole-turn-selection.ts';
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

export async function workspaceGoogleChatModels(env: PlatformEnv | undefined) {
  const host = configured;
  if (!host) return;
  const version = registration;
  const { googleChatModels } = await import('../config/workspace-chat-models.ts');
  return googleChatModels(env, host.read, () => version === registration);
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

// Keep this read separate from the installation owner. Ordinary routing
// and management reads must not load recovery or the reply runners.
export function workspaceRecoveryHost() {
  const host = configured;
  const version = registration;
  if (host?.recovery) return { host, current: () => registration === version && configured === host };
}

export function workspaceInvocationHost() {
  const host = configured;
  const version = registration;
  if (host?.invocation) return { host, current: () => registration === version && configured === host };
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
