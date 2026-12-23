import { isDeepStrictEqual } from 'node:util';

import { compileMcpConnections, type RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import { slackTenantInstructions } from '../../src/agents/shared-prefix-layout.ts';
import { compileTestRunPlan } from '../../src/agents/test-run-plan.ts';
import { installationOwnershipOf } from '../../src/config/installation-scope.ts';
import { mcpToolDeclaredRead } from '../../src/config/mcp-tool-policy.ts';
import { getConfigStore, getIdentityStore, getMemoryStateStore, type PlatformEnv } from '../../src/config/state-backend.ts';
import { isActiveConnectionActor, projectEffectiveMcpConnections, resolveEffectiveConnectionAccounts } from '../../src/connections/runtime.ts';
import { practicePlanDigest } from '../../src/management/mcp-v5/test-runs.ts';
import { agentMemoryPromptBlock } from '../../src/memory/runtime.ts';
import { TestRunUsageRecorder } from '../../src/usage/test-run-usage.ts';
import type { HostedInstallation } from './installation-objects.ts';
import { AGENT, MCP_ACCOUNT, WORKSPACE, type TestRunLane } from './test-run-lane.ts';
import { startRequest } from './test-runs.ts';

export const ORDER_READ = `mcp__${MCP_ACCOUNT}__lookup_order`;
export const NATIVE_READ = 'read_1_lookup_order';
// Codex 0.177.1 in the offline sandbox, SHA-256 of the two JSON-encoded skills and permissions text parts.
export const CODEX_CONTEXT_DIGEST = 'c937a23f82cd9c2d1574a2b5674d62174628855a753aa09a280b69504af2b07c';

export async function practiceAuthorized(plan: RuntimePlanV2, memoryBlock?: string, env?: PlatformEnv): Promise<boolean> {
  const { actorMembershipId, agentId } = plan;
  if (!actorMembershipId || !plan.configurationRevision || plan.conversation.workspaceId !== WORKSPACE) return false;
  const actor = { workspaceId: WORKSPACE, actorMembershipId };
  if (!await isActiveConnectionActor({ ...actor, identity: getIdentityStore(env) })) return false;
  const config = getConfigStore(env);
  const agent = await config.getAgent(agentId);
  const memory = await getMemoryStateStore(env).getAgentMemory(agentId);
  if (!agent.enabled || agent.lifecycle !== 'active' || agent.revision !== plan.configurationRevision.agent ||
      memory.revision + 1 !== plan.memoryEpoch ||
      (memoryBlock !== undefined && memoryBlock !== agentMemoryPromptBlock(memory.body))) return false;
  const servers = projectEffectiveMcpConnections(await resolveEffectiveConnectionAccounts({ ...actor, config, agentId }));
  return plan.mcpConnections.every((grant) => {
    const server = servers.find(({ id }) => id === grant.id);
    if (!server || !grant.allowedTools.every((tool) =>
      server.allowedTools.includes(tool) && mcpToolDeclaredRead(server, tool))) return false;
    const [current] = compileMcpConnections([{ ...server, allowedTools: grant.allowedTools }]);
    return isDeepStrictEqual(grant, current);
  });
}

export async function privateQuestion(
  installation: Pick<HostedInstallation, 'env' | 'organizationId'>,
  lane: Pick<TestRunLane, 'actorMembershipId' | 'parts'>,
  model: string,
  question: string,
  practiceId?: string,
) {
  const { actorMembershipId } = lane;
  const agent = await getConfigStore(installation.env).getAgent(AGENT.id);
  const memory = await getMemoryStateStore(installation.env).getAgentMemory(agent.id);
  const request = startRequest(installation, {
    actorMembershipId, agentId: agent.id, question, ...(practiceId ? { practiceId } : {}),
  });
  const { testRunId, coordinateToken } = request.run;
  const { connections, assignment, imageCapability } = await lane.parts();
  const selected = {
    workspaceId: WORKSPACE, channelId: assignment.channelId, agentId: agent.id, agent: { ...agent, skills: [] },
    model,
  };
  const runtimePlan = compileTestRunPlan({
    assignment: selected, runtimeModel: model, connections: connections.filter(({ account }) => account.id === MCP_ACCOUNT),
    imageCapability, websiteLogins: [], webSearch: false, sandboxUnavailableFallback: false,
  }, {
    workspaceId: WORKSPACE, actorMembershipId, testRunId, coordinateToken,
    installation: installationOwnershipOf(installation.env)!,
    instructions: slackTenantInstructions(selected), memoryEpoch: memory.revision + 1,
  });
  const memoryBlock = agentMemoryPromptBlock(memory.body);
  return {
    run: {
      ...request.run, planDigest: practicePlanDigest(runtimePlan),
      usage: TestRunUsageRecorder.admission({
        testRunId, startedAt: Date.now(), workspaceId: WORKSPACE, agentId: agent.id, agentLabel: agent.name,
        requesterMembershipId: actorMembershipId, requestedModel: model, credentialRefId: null,
        credentialVersion: null, platformEnv: installation.env,
      }),
    },
    initialData: { ...request.initialData, runtimePlan, ...(memoryBlock ? { memoryBlock } : {}) },
  };
}
