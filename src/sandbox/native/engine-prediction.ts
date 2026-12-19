import { deriveSlackTurnInstanceId } from '../../agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../../agents/turn-input.ts';
import { installationOwnershipOf } from '../../config/installation-scope.ts';
import type { PlatformEnv } from '../../config/state-backend.ts';
import type { PendingTurnJob } from '../../slack/turn-jobs.ts';
import type { EngineRoute } from './engine-routes.ts';
import type { EngineTurnRef } from './engine-contract.ts';
import { engineHost } from './engine-host.ts';

export interface EngineAdmissionFacts {
  firstHandoff: boolean;
  web: boolean;
  pending: boolean;
  runnable: boolean;
  queuedBehind: boolean;
  dispatched: boolean;
  enabled: boolean;
  lifecycle: string | undefined;
  binding: boolean;
  turnJobId: string;
  instanceId: string | undefined;
  flueSubmissionId: string | undefined;
  agentId: string;
  actor: string | undefined;
  creator: string | undefined;
  model: string | undefined;
  route: EngineRoute | undefined;
}

type Skip = 'handoff' | 'web' | 'not_head' | 'dispatched' | 'inactive' | 'binding' | 'route' | 'model' | 'owner' | 'reference';

/** A prediction only. The companion owns the deployment cutoff and the Agent still authorizes every step. */
export function engineAdmission(f: EngineAdmissionFacts): EngineTurnRef | Skip {
  if (f.firstHandoff !== true) return 'handoff';
  if (f.web !== false) return 'web';
  if (f.pending !== true || f.runnable !== true || f.queuedBehind !== false) return 'not_head';
  if (f.dispatched !== false) return 'dispatched';
  if (f.enabled !== true || f.lifecycle !== 'active') return 'inactive';
  if (f.binding !== true) return 'binding';
  const { route, model, agentId, instanceId, turnJobId, flueSubmissionId } = f;
  if (!agentId || route?.agentId !== agentId || route.engine !== 'claude-code') return 'route';
  if (!model || !/^anthropic\/[a-zA-Z0-9._-]+$/.test(model)) return 'model';
  if (!f.actor || f.actor !== f.creator || f.actor !== route.ownerMembershipId) return 'owner';
  if (!turnJobId || !instanceId || !flueSubmissionId) return 'reference';
  return { turnJobId, instanceId, flueSubmissionId, agentId, ownerMembershipId: f.actor, apiModel: model.slice('anthropic/'.length) };
}

export async function releasePrediction(
  env: PlatformEnv, job: Pick<PendingTurnJob, 'id' | 'turn' | 'assignment'>, model: string | undefined, stop: boolean,
) {
  const { agentId, agent } = job.assignment;
  const ownerMembershipId = job.turn.actorMembershipId;
  if (!ownerMembershipId || ownerMembershipId !== agent.creatorMembershipId || !model?.startsWith('anthropic/')) return;
  // Even if a new deployment has removed this route, the original assignment
  // still identifies its spare. A release cannot create a container.
  const instanceId = deriveSlackTurnInstanceId(job.turn, job.assignment, installationOwnershipOf(env));
  await engineHost(env, job.id).release({
    unclaimedOnly: !stop,
    turn: {
      turnJobId: job.id, instanceId, flueSubmissionId: await slackTurnSubmissionId(instanceId, job.id),
      agentId, ownerMembershipId, apiModel: model.slice('anthropic/'.length),
    },
  });
}
