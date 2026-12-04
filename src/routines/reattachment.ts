/**
 * Whether live access still admits a dispatched run as it was dispatched,
 * checked when an observer reattaches and again just before its result
 * posts. Loaded on first use (routines/execution.ts, routines/recovery.ts).
 */
import { parseRoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import {
  compileApiConnections,
  compileManagedConnections,
  compileMcpConnections,
  type RuntimePlanV2,
} from '../agents/runtime-plan.ts';
import {
  projectEffectiveApiConnections,
  projectEffectiveManagedConnections,
  projectEffectiveMcpConnections,
} from '../connections/runtime.ts';
import type { EffectiveConnectionAccount } from '../connections/types.ts';
import { routineAccessMatches, RoutineRuntimeError, type RoutineRuntimeAccess } from './runtime.ts';
import type { RoutineAgentDispatchEnvelope, RoutineRun } from './types.ts';

/**
 * The run's Agent, its access hash (attribution and privacy fence), and every
 * connection its plan mounted, granted at least as widely as when it was
 * dispatched. Anything else fails closed as `access_denied`.
 */
export function assertRoutineReattachmentAttribution(
  run: RoutineRun,
  envelope: RoutineAgentDispatchEnvelope,
  access: RoutineRuntimeAccess,
): void {
  const runtimePlan = parseRoutineExecutionInitialData(envelope.initialData).runtimePlan;
  const admittedAgentId = runtimePlan.agentId;
  if (
    !run.resolvedAgentId ||
    !run.resolvedAccessHash ||
    run.resolvedAgentId !== admittedAgentId ||
    access.config.agentId !== admittedAgentId ||
    !routineAccessMatches(access, run.resolvedAccessHash, runtimePlan.modelAttribution?.catalogRevision) ||
    (access.effectiveConnections !== undefined && !frozenConnectionsPermitted(runtimePlan, access.effectiveConnections))
  ) {
    throw new RoutineRuntimeError(
      'access_denied',
      'Channel access changed while the routine was running.',
    );
  }
}

/** The connections a plan mounts from its effective connection accounts, compiled as a plan compiles them. */
export function compileEffectiveConnections(effective: readonly EffectiveConnectionAccount[]) {
  return {
    mcpConnections: compileMcpConnections(projectEffectiveMcpConnections(effective)),
    apiConnections: compileApiConnections(projectEffectiveApiConnections(effective)),
    managedConnections: compileManagedConnections(projectEffectiveManagedConnections(effective)),
  };
}

/**
 * Whether every connection a frozen plan mounted is still granted at least as
 * widely by `effective`. A connection that is gone or points elsewhere, or
 * that lost a tool, an argument value, a host, a path, a method, a
 * capability, a resource or an OAuth scope, is not; one that gained any of
 * them still is.
 */
export function frozenConnectionsPermitted(
  plan: Pick<RuntimePlanV2, 'mcpConnections' | 'apiConnections' | 'managedConnections'>,
  effective: readonly EffectiveConnectionAccount[],
): boolean {
  if (!plan.mcpConnections.length && !plan.apiConnections.length && !plan.managedConnections?.length) return true;
  const live = compileEffectiveConnections(effective);
  const mcp = new Map(live.mcpConnections.map((connection) => [connection.id, connection]));
  const api = new Map(live.apiConnections.map((connection) => [connection.id, connection]));
  const managed = new Map(live.managedConnections.map((connection) => [connection.id, connection]));
  return plan.mcpConnections.every((frozen) => {
    const now = mcp.get(frozen.id);
    return !!now && frozen.url === now.url && frozen.transport === now.transport && frozen.authMode === now.authMode &&
      within(frozen.allowedTools, now.allowedTools) &&
      scopesWithin(scopes(frozen.oauthScope), scopes(now.oauthScope)) &&
      limitsWithin(frozen.toolArgumentConstraints, now.toolArgumentConstraints, frozen.allowedTools);
  }) && plan.apiConnections.every((frozen) => {
    const now = api.get(frozen.id);
    return !!now && frozen.authMode === now.authMode && frozen.oauthProvider === now.oauthProvider &&
      frozen.oauthGrant === now.oauthGrant &&
      within(frozen.allowedHosts, now.allowedHosts) &&
      (now.pathPrefixes.length === 0 || (frozen.pathPrefixes.length > 0 && within(frozen.pathPrefixes, now.pathPrefixes))) &&
      within(frozen.allowedMethods, now.allowedMethods) &&
      scopesWithin(frozen.oauthScopes ?? [], now.oauthScopes ?? []);
  }) && (plan.managedConnections ?? []).every((frozen) => {
    const now = managed.get(frozen.id);
    return !!now && frozen.providerId === now.providerId && frozen.adapterId === now.adapterId &&
      frozen.toolkit === now.toolkit && within(frozen.allowedCapabilities, now.allowedCapabilities) &&
      limitsWithin(
        { resources: limitingResources(frozen.resourceConstraints) },
        { resources: limitingResources(now.resourceConstraints) },
        ['resources'],
      );
  });
}

function within(frozen: readonly string[] | undefined, now: readonly string[] | undefined): boolean {
  return (frozen ?? []).every((value) => (now ?? []).includes(value));
}

function scopesWithin(frozen: readonly string[], now: readonly string[]): boolean {
  return (frozen.length === 0) === (now.length === 0) && within(frozen, now);
}

function scopes(scope: string | undefined): string[] {
  return scope?.split(/\s+/).filter(Boolean) ?? [];
}

/**
 * Each limit `now` sets on a key the plan used, the plan already set at least
 * as narrowly: a limit added, or a limit that lost a value, narrows it.
 */
function limitsWithin(
  frozen: Record<string, Record<string, string[]> | undefined> | undefined,
  now: Record<string, Record<string, string[]> | undefined> | undefined,
  keys: readonly string[],
): boolean {
  return keys.every((key) => Object.entries(now?.[key] ?? {}).every(([field, values]) => {
    const limited = frozen?.[key]?.[field];
    return limited !== undefined && within(limited, values);
  }));
}

/** A managed resource key with no handles does not limit it (intersectManagedResourceConstraints). */
function limitingResources(constraints: Record<string, string[]> | undefined): Record<string, string[]> {
  return Object.fromEntries(Object.entries(constraints ?? {}).filter(([, handles]) => handles.length > 0));
}
