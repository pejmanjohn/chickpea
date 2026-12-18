import { isDeepStrictEqual } from 'node:util';

import {
  getConfigStore, getIdentityStore, getMemoryStateStore, getSlackStateStore, type PlatformEnv,
} from '../config/state-backend.ts';
import type { CustomAgentConfig, McpConnectionConfig } from '../config/types.ts';
import {
  isActiveConnectionActor, projectEffectiveMcpConnections, resolveEffectiveConnectionAccounts,
} from '../connections/runtime.ts';
import type { AgentMemory } from '../memory/types.ts';
import type { EngineReport } from '../sandbox/native/engine-contract.ts';
import { engineHost, type EngineHost } from '../sandbox/native/engine-host.ts';
import { engineRouteFor, engineRouteRefusal, type EngineRoute } from './engine-route.ts';
import { compileMcpConnections, type RuntimePlanV2 } from './runtime-plan.ts';
import { SlackHarnessTurn, slackMemoryCurrent } from './slack-harness.ts';
import { readStagedSlackTurnInput, type SlackTurnInput } from './turn-input.ts';

/**
 * One Slack turn of an Agent whose model steps a native engine answers. Flue
 * keeps the loop and runs every tool. Each launch is for the turn's own
 * requester and its commands are authorized against live state.
 */

/** What a step's authorization reads. */
export interface EngineAuthority {
  staged(turnJobId: string): SlackTurnInput | undefined;
  route(agentId: string, canonicalModel: string): EngineRoute | undefined;
  liveTurnJobId(instanceId: string, submissionId: string): Promise<string | undefined>;
  agent(agentId: string): Promise<Pick<CustomAgentConfig, 'enabled' | 'lifecycle' | 'revision'>>;
  memory(agentId: string): Promise<AgentMemory>;
  activeMember(workspaceId: string, membershipId: string): Promise<boolean>;
  /** The Agent's connections as the member may use them now. */
  connections(workspaceId: string, agentId: string, membershipId: string): Promise<McpConnectionConfig[]>;
}

export function liveEngineAuthority(env: PlatformEnv | undefined): EngineAuthority {
  return {
    staged: (turnJobId) => readStagedSlackTurnInput(turnJobId),
    route: (agentId, canonicalModel) => engineRouteFor(env, agentId, canonicalModel),
    liveTurnJobId: async (instanceId, submissionId) =>
      (await getSlackStateStore(env).matchFlueObservation?.(instanceId, submissionId))?.turnJobId,
    agent: (agentId) => getConfigStore(env).getAgent(agentId),
    memory: (agentId) => getMemoryStateStore(env).getAgentMemory(agentId),
    activeMember: (workspaceId, actorMembershipId) =>
      isActiveConnectionActor({ identity: getIdentityStore(env), workspaceId, actorMembershipId }),
    connections: async (workspaceId, agentId, actorMembershipId) => projectEffectiveMcpConnections(
      await resolveEffectiveConnectionAccounts({ config: getConfigStore(env), workspaceId, agentId, actorMembershipId }),
    ),
  };
}

export interface EngineTurnContext {
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  authority: EngineAuthority;
}

export type EngineStepRefusal =
  | 'not_staged' | 'route_changed' | 'not_owner' | 'turn_ended' | 'agent_changed' | 'memory_changed'
  | 'member_inactive' | 'connection_changed';

/** The first reason the engine may not act for this turn now, if any. */
export async function engineStepRefusal(turn: EngineTurnContext, saved?: AgentMemory): Promise<EngineStepRefusal | undefined> {
  const { authority } = turn;
  const staged = authority.staged(turn.turnJobId);
  if (staged?.submissionId !== turn.submissionId || staged.instanceId !== turn.instanceId) return 'not_staged';
  const plan = staged.runtimePlan;
  const refused = engineRouteRefusal(authority.route(plan.agentId, plan.model), plan);
  // The requester is the route's owner from here on, so the plan names one.
  if (refused || !plan.actorMembershipId) return refused ?? 'not_owner';
  const { workspaceId } = plan.conversation;
  const [live, agent, memory, active, connections] = await Promise.all([
    authority.liveTurnJobId(turn.instanceId, turn.submissionId),
    authority.agent(plan.agentId),
    authority.memory(plan.agentId),
    authority.activeMember(workspaceId, plan.actorMembershipId),
    authority.connections(workspaceId, plan.agentId, plan.actorMembershipId),
  ]);
  if (live !== turn.turnJobId) return 'turn_ended';
  if (!agent.enabled || agent.lifecycle !== 'active' || agent.revision !== plan.configurationRevision?.agent) {
    return 'agent_changed';
  }
  if (!slackMemoryCurrent(plan.memoryEpoch, memory, saved)) return 'memory_changed';
  if (!active) return 'member_inactive';
  // A plan holds only the connections its request selected, so each is compared by id.
  const current = compileMcpConnections(connections);
  if (plan.mcpConnections.some((held) => !isDeepStrictEqual(current.find(({ id }) => id === held.id), held))) {
    return 'connection_changed';
  }
  return undefined;
}

export async function authorizeEngineStep(turn: EngineTurnContext, saved?: AgentMemory): Promise<boolean> {
  const refusal = await engineStepRefusal(turn, saved);
  if (refusal) console.warn({ event: 'chickpea.native_engine.step_refused', refusal });
  return refusal === undefined;
}

export interface EngineTurn {
  readonly harness: Pick<SlackHarnessTurn, 'step'>;
  /** The Worker's own count of the step's model request, once. */
  takeReport(): EngineReport | undefined;
  /** Stops and erases the engine's session and ends its grant. Never throws. */
  close(): Promise<void>;
}

export interface OpenEngineTurn {
  env: PlatformEnv | undefined;
  plan: RuntimePlanV2;
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  host?: EngineHost;
  authority?: EngineAuthority;
}

export function openEngineTurn(input: OpenEngineTurn): EngineTurn {
  const { plan, turnJobId, instanceId, submissionId } = input;
  const authority = input.authority ?? liveEngineAuthority(input.env);
  const host = input.host ?? engineHost(input.env, plan.agentId);
  const route = () => authority.route(plan.agentId, plan.model);
  // A requester the engine will refuse wakes no container.
  if (!engineRouteRefusal(route(), plan)) host.prepare();
  let launches = 0;
  const harness = new SlackHarnessTurn({
    turnJobId,
    tools: 'mounted',
    reserved: /^cp_/,
    authorize: (saved) => authorizeEngineStep({ turnJobId, instanceId, submissionId, authority }, saved),
    open(expiresAt, reason) {
      const current = route();
      // A message folded into the turn could come from another requester.
      const denied = launches >= 3 || (launches > 0 && reason !== 'memory' && reason !== 'file_check');
      const refusal = denied ? 'relaunch' : engineRouteRefusal(current, plan);
      if (refusal || !current) {
        console.warn({ event: 'chickpea.native_engine.launch_refused', refusal });
        throw new Error('The engine launch was refused.');
      }
      launches++;
      return host.open({
        turnJobId, instanceId, flueSubmissionId: submissionId, agentId: plan.agentId,
        ownerMembershipId: current.ownerMembershipId, apiModel: plan.model.slice('anthropic/'.length),
      }, expiresAt);
    },
  });
  return {
    harness,
    takeReport: () => host.takeReport(),
    async close() {
      const started = Date.now();
      try {
        await harness.close();
      } catch {
        // The answer, if any, is already Flue's. The session ends by its own deadline, and the grant ends now.
        console.warn({ event: 'chickpea.native_engine.cleanup_unconfirmed' });
      }
      const sessionMs = Date.now() - started;
      const released = await host.release();
      if (!released) console.warn({ event: 'chickpea.native_engine.cleanup_unconfirmed' });
      console.log({ event: 'chickpea.native_engine.closed', sessionMs, releaseMs: Date.now() - started - sessionMs, released });
    },
  };
}
