import { createHash, createHmac, randomUUID } from 'node:crypto';

import { compileMcpConnections, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import {
  activeConnectionMembership, connectionActorMatches, projectEffectiveConnectionAccounts,
  projectEffectiveMcpConnections,
} from '../connections/runtime.ts';
import type { AgentMemory } from '../memory/types.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { CustomAgentConfig, McpConnectionConfig } from './types.ts';

export interface EngineAuthorityRequest {
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  agentId: string;
  agentRevision: number | undefined;
  workspaceId: string;
  actorMembershipId: string;
  selected: { id: string; digest: string }[];
  memoryEpoch: number;
  saved?: { nonce: string; digest: string };
}

export type EngineAuthorityDecision =
  | 'allowed' | 'not_staged' | 'route_changed' | 'not_owner' | 'turn_ended'
  | 'agent_changed' | 'memory_changed' | 'member_inactive' | 'connection_changed';

// Plan records contain JSON values. Object insertion order is immaterial, array order is not.
function connectionDigest(connection: RuntimePlanV2['mcpConnections'][number]) {
  const canonical = JSON.stringify(connection, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function memoryDigest(memory: AgentMemory, nonce: string) {
  return createHmac('sha256', nonce).update(JSON.stringify([memory.agentId, memory.revision, memory.body])).digest('hex');
}

export function engineAuthorityRequest(
  turn: Pick<EngineAuthorityRequest, 'turnJobId' | 'instanceId' | 'submissionId'>,
  plan: RuntimePlanV2,
  actorMembershipId: string,
  saved?: AgentMemory,
): EngineAuthorityRequest {
  // Only the harness can supply a confirmed save. Never send its text or a stable fingerprint.
  const nonce = saved && randomUUID();
  return {
    turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.submissionId,
    workspaceId: plan.conversation.workspaceId, actorMembershipId,
    agentId: plan.agentId, agentRevision: plan.configurationRevision?.agent,
    selected: plan.mcpConnections.map(connection => ({ id: connection.id, digest: connectionDigest(connection) })),
    memoryEpoch: plan.memoryEpoch,
    ...(saved && nonce ? { saved: { nonce, digest: memoryDigest(saved, nonce) } } : {}),
  };
}

interface EngineSnapshot {
  liveTurnJobId: string | undefined;
  agent: Pick<CustomAgentConfig, 'enabled' | 'lifecycle' | 'revision'>;
  memory: AgentMemory;
  activeMember: boolean;
  connections: McpConnectionConfig[];
}

export function decideEngineAuthority(request: EngineAuthorityRequest, snapshot: EngineSnapshot): EngineAuthorityDecision {
  if (snapshot.liveTurnJobId !== request.turnJobId) return 'turn_ended';
  const { agent, memory } = snapshot;
  if (!agent.enabled || agent.lifecycle !== 'active' || agent.revision !== request.agentRevision) return 'agent_changed';
  // Same rule as slackMemoryCurrent, with the entire confirmed save represented by its witness.
  const { saved, memoryEpoch } = request;
  if (saved
    ? memory.revision !== memoryEpoch || memoryDigest(memory, saved.nonce) !== saved.digest
    : memory.revision + 1 !== memoryEpoch) return 'memory_changed';
  if (!snapshot.activeMember) return 'member_inactive';
  const current = compileMcpConnections(snapshot.connections);
  for (const held of request.selected) {
    const live = current.find(connection => connection.id === held.id);
    if (!live || connectionDigest(live) !== held.digest) return 'connection_changed';
  }
  return 'allowed';
}

/** All reads run in one synchronous turn of the state owner, without a public port or self-RPC. */
export function checkEngineAuthority(stores: TagStateStores, request: EngineAuthorityRequest): EngineAuthorityDecision {
  const { turnJobs, config, identity, memory } = stores;
  const { instanceId, submissionId, turnJobId, workspaceId, actorMembershipId, agentId } = request;
  const liveTurnJobId = turnJobs.matchFlueObservation(instanceId, submissionId)?.turnJobId;
  if (!liveTurnJobId || liveTurnJobId !== turnJobId) return 'turn_ended';
  // A recorded stop can precede delivery, while the observation still matches.
  const { job } = turnJobs.runnerView(turnJobId);
  if (!job || job.stop?.role === 'stopped') return 'turn_ended';

  const membership = activeConnectionMembership(workspaceId, identity.getOrganization(),
    identity.getMembership(actorMembershipId), identity.getMembershipAccessOverlay(actorMembershipId));
  const user = membership && identity.getUser(membership.userId);
  const activeMember = Boolean(membership && user && user.slackTeamId === workspaceId &&
    connectionActorMatches(actorMembershipId, membership,
      identity.resolveSlackIdentity(workspaceId, user.slackUserId, membership.organizationId)));
  const accounts = projectEffectiveConnectionAccounts(
    config.listConnectionAccounts(workspaceId), config.listAgentConnectionBindings(agentId), actorMembershipId,
  );
  return decideEngineAuthority(request, {
    liveTurnJobId, agent: config.getAgent(agentId), memory: memory.getAgentMemory(agentId),
    activeMember, connections: projectEffectiveMcpConnections(accounts),
  });
}
