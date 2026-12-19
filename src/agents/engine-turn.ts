import { isDeepStrictEqual } from 'node:util';

import {
  getConfigStore, getIdentityStore, getMemoryStateStore, getSlackStateStore, type PlatformEnv,
} from '../config/state-backend.ts';
import type { CustomAgentConfig, McpConnectionConfig } from '../config/types.ts';
import {
  isActiveConnectionActor, projectEffectiveMcpConnections, resolveEffectiveConnectionAccounts,
} from '../connections/runtime.ts';
import type { AgentMemory } from '../memory/types.ts';
import type { EngineRoute } from '../sandbox/native/engine-config.ts';
import type { EngineReport } from '../sandbox/native/engine-contract.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { engineHost, MainTiming, type EngineHost } from '../sandbox/native/engine-host.ts';
import { engineRouteFor, engineRouteRefusal } from './engine-route.ts';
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
  onStateRead?(): void;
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
  // Count live authority reads at invocation, including a synchronous failure.
  const read = <T>(run: () => T) => { turn.onStateRead?.(); return run(); };
  const member = plan.actorMembershipId;
  const [live, agent, memory, active, connections] = await Promise.all([
    read(() => authority.liveTurnJobId(turn.instanceId, turn.submissionId)),
    read(() => authority.agent(plan.agentId)),
    read(() => authority.memory(plan.agentId)),
    read(() => authority.activeMember(workspaceId, member)),
    read(() => authority.connections(workspaceId, plan.agentId, member)),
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
  beginStep?(): void;
  readonly harness: Pick<SlackHarnessTurn, 'step'>;
  /** The Worker's own count of the step's model request, once. */
  takeReport(): EngineReport | undefined;
  /** Ends the grant. A pending draft requires confirmed revocation at operation exit. */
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
  const timing = new MainTiming();
  let launches = 0;
  let releasing: Promise<boolean> | undefined;
  const release = () => releasing ??= host.release();
  const harness = new SlackHarnessTurn({
    turnJobId,
    tools: 'mounted',
    reserved: /^cp_/,
    async afterErase(completed, fileCheck) {
      // These tools can leave pending work in file-delivery-completion.
      // Keep the erased grant for one authorized repair until operation exit.
      if (!fileCheck && completed.some(({ name }) =>
        ['write', 'edit', 'bash', 'post_artifact', 'complete_file_delivery'].includes(name))) return;
      if (!await release()) throw new Error('Engine revocation unconfirmed.');
    },
    async authorize(saved, phase) {
      if (phase === 'answer') timing.answer = timing.start('close', 'answer_to_flue');
      const finish = timing.start('link', `authorize_${phase}`);
      let count = 0;
      try {
        const allowed = await authorizeEngineStep({
          turnJobId, instanceId, submissionId, authority, onStateRead: () => { count++; },
        }, saved);
        finish(allowed ? 'ok' : 'refused', count);
        return allowed;
      } catch (error) {
        finish('error', count);
        throw error;
      }
    },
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
      }, expiresAt, timing);
    },
  });
  return {
    harness: {
      async step(...args) {
        try {
          const step = await harness.step(...args);
          timing.answer?.();
          return step;
        } catch (error) {
          timing.answer?.('error');
          throw error;
        } finally {
          delete timing.answer;
        }
      },
    },
    beginStep() {
      timing.firstLink = timing.start('link', 'step_to_link');
    },
    takeReport: () => host.takeReport(),
    async close() {
      const started = Date.now();
      const pendingDraft = !releasing && harness.hasAnswer;
      try {
        await harness.close();
      } catch {
        // An interrupted step still needs revocation even if Stop or erase failed.
        console.warn({ event: 'chickpea.native_engine.cleanup_unconfirmed' });
      }
      const sessionMs = Date.now() - started;
      let released = false;
      try {
        released = await release();
      } finally {
        timing.firstLink?.('refused');
        timing.flush('main', { turnRef: opaqueTurnRef(turnJobId)!, launchRef: timing.launchRef });
      }
      if (!released) console.warn({ event: 'chickpea.native_engine.cleanup_unconfirmed' });
      console.log({ event: 'chickpea.native_engine.closed', sessionMs, releaseMs: Date.now() - started - sessionMs, released });
      if (pendingDraft && !released) throw new Error('Engine revocation unconfirmed.');
    },
  };
}
