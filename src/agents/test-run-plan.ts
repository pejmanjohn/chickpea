/**
 * A test run's plan (V5): the Agent a direct message from the caller runs,
 * from the parts `resolveAgentRunPlan` resolves for them, narrowed to reads
 * and to writes the service can check without making. Its repositories and
 * coding workspace are the Agent's own, reached read-only
 * (runtimePlanRepositoryAccess).
 * Only admission compiles one, so nothing at Worker startup imports this.
 */
import { compileRuntimePlan, RUNTIME_PLAN_SCHEMA_VERSION, type RuntimePlanV2 } from './runtime-plan.ts';
import type { AgentRunPlanParts } from './run-plan-resolution.ts';
import type { InstallationOwnership } from '../config/installation-scope.ts';
import { mcpToolDeclaredRead } from '../config/mcp-tool-policy.ts';
import { MANAGED_CONNECTOR_CATALOG, practiceUse } from '../connections/catalog/index.ts';
import type { EffectiveConnectionAccount } from '../connections/types.ts';
import { opaqueId } from '../work/admission.ts';

export interface TestRunConversation {
  workspaceId: string;
  /** The caller: the run uses the connections their own direct message would. */
  actorMembershipId: string;
  /** Names the run's continuity, so each run starts an empty transcript. */
  testRunId: string;
  /** 26 base32 characters, never the card's run token. */
  coordinateToken: string;
  installation?: InstallationOwnership;
  /** Complete, already-layered model instruction text, as a direct message's. */
  instructions: string;
  memoryEpoch: number;
}

export function compileTestRunPlan(parts: AgentRunPlanParts, test: TestRunConversation): RuntimePlanV2 {
  const { handoffContext: _handoff, threadGuest: _guest, ...assignment } = parts.assignment;
  return compileRuntimePlan({
    assignment,
    ...(test.installation ? { installation: test.installation } : {}),
    instructions: test.instructions,
    memoryEpoch: test.memoryEpoch,
    runtimeModel: parts.runtimeModel,
    ...(parts.runtimeModelRoute ? { runtimeModelRoute: parts.runtimeModelRoute } : {}),
    ...(parts.codingWorkspace ? { codingWorkspace: true, codingModel: parts.codingWorkspace.codingModel } : {}),
    webSearch: parts.webSearch,
    effectiveConnections: parts.connections.flatMap(practiceOnly),
    ...(parts.teamReconnects ? { teamReconnects: parts.teamReconnects } : {}),
    ...(parts.personalReconnects ? { personalReconnects: parts.personalReconnects } : {}),
  }, {
    schemaVersion: RUNTIME_PLAN_SCHEMA_VERSION,
    actorMembershipId: test.actorMembershipId,
    conversation: {
      workspaceId: test.workspaceId,
      channelId: `test_${test.coordinateToken}`,
      threadTs: 'test',
      surface: 'test',
      continuityKey: opaqueId('agent', `test:${test.testRunId}`),
    },
  });
}

/** The caller's connections a test run cannot use at all; a run leaves each out and lists it with its fix. */
export function untestableConnections(connections: readonly EffectiveConnectionAccount[]): EffectiveConnectionAccount[] {
  return connections.filter((connection) => practiceOnly(connection).length === 0);
}

/** The connections a test run may use less of than a real run would, those it cannot use at all included. */
export function limitedConnections(connections: readonly EffectiveConnectionAccount[]): EffectiveConnectionAccount[] {
  return connections.filter((connection) => {
    const [kept] = practiceOnly(connection);
    const { policy } = connection;
    if (!kept) return true;
    if (policy.kind === 'mcp') return kept.policy.kind === 'mcp' && kept.policy.allowedTools.length < policy.allowedTools.length;
    if (policy.kind === 'managed') return kept.policy.kind === 'managed' && kept.policy.allowedCapabilities.length < policy.allowedCapabilities.length;
    return policy.allowedMethods.some((method) => method !== 'GET' && method !== 'HEAD');
  });
}

/**
 * A connection as a test run may use it, or none when it has nothing that
 * reads or checks. An MCP tool counts when a person marked it a read, or no
 * one marked it and its server says it only reads (mcpToolDeclaredRead); the
 * run checks that again at every call. A managed capability counts when it
 * reads, or writes with a check (practiceUse), which the run calls only as a
 * check. An API connection keeps its methods; on a test run its egress scopes
 * and `connection_request` allow only GET and HEAD.
 */
function practiceOnly(connection: EffectiveConnectionAccount): EffectiveConnectionAccount[] {
  const { policy } = connection;
  if (policy.kind === 'mcp') {
    const allowedTools = policy.allowedTools.filter((tool) => mcpToolDeclaredRead(policy, tool));
    return allowedTools.length > 0 ? [{ ...connection, policy: { ...policy, allowedTools } }] : [];
  }
  if (policy.kind === 'managed') {
    const allowedCapabilities = policy.allowedCapabilities
      .filter((id) => practiceUse(MANAGED_CONNECTOR_CATALOG.capability(id)) !== undefined);
    return allowedCapabilities.length > 0 ? [{ ...connection, policy: { ...policy, allowedCapabilities } }] : [];
  }
  return [connection];
}
