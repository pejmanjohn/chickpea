import { randomUUID } from 'node:crypto';
import { engineRouteFor } from '../../agents/engine-route.ts';
import { deriveSlackTurnInstanceId } from '../../agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../../agents/turn-input.ts';
import { installationOwnershipOf } from '../../config/installation-scope.ts';
import type { PlatformEnv } from '../../config/state-backend.ts';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import type { PendingTurnJob } from '../../slack/turn-jobs.ts';
import type { engineTimingOrigin } from './engine-clock.ts';
import { nativeEnginesConfigured, type EngineRoute } from './engine-routes.ts';
import type { EngineTurnRef } from './engine-contract.ts';
import { engineHost } from './engine-host.ts';
import { EngineTiming } from './engine-timing.ts';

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

export async function preparePrediction(
  env: PlatformEnv, job: PendingTurnJob, model: string | undefined,
  facts: Pick<EngineAdmissionFacts, 'firstHandoff' | 'web' | 'instanceId' | 'queuedBehind'>,
  origin: ReturnType<typeof engineTimingOrigin>,
) {
  const { agent, agentId } = job.assignment;
  const { instanceId } = facts;
  const turnRef = opaqueTurnRef(job.id);
  const record = (outcome: Skip | 'requested' | 'expired') => {
    try {
      console.info({ event: 'chickpea.native_engine.handoff', turnRef, outcome });
    } catch { /* Logging cannot interrupt the prepare request. */ }
  };
  const cutoff = origin.anchorMs + 15_000;
  const timing = new EngineTiming(origin);
  const finish = timing.start('link', 'prepare', 0);
  const route = model && agentId === agent.id ? engineRouteFor(env, agentId, model) : undefined;
  const predicted = engineAdmission({
    ...facts, pending: job.executor === undefined && !job.handoff && job.attempts === 0,
    runnable: !!instanceId, dispatched: job.dispatchStartedAt !== undefined ||
      !!(job.dispatchEnvelope || job.dispatchReceipt || job.flueSettlement || job.runtimePlan || job.agentInstanceId),
    enabled: agent.enabled, lifecycle: agent.lifecycle, binding: nativeEnginesConfigured(env),
    turnJobId: job.id, flueSubmissionId: route && instanceId && facts.firstHandoff && !facts.web
      ? await slackTurnSubmissionId(instanceId, job.id) : undefined,
    agentId, actor: job.turn.actorMembershipId, creator: agent.creatorMembershipId, model, route,
  });
  if (typeof predicted === 'string') return record(predicted);
  if (Date.now() >= cutoff) return record('expired');
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(late.resolve, Math.max(0, cutoff - Date.now()));
  try {
    const request = engineHost(env, job.id).prepare(predicted, cutoff);
    record('requested');
    const result = await Promise.race([request, late.promise]);
    finish(!result ? 'error' : result.ok ? 'ok' : 'refused');
  } finally {
    clearTimeout(timer);
    finish('error');
    timing.flush('main', { turnRef: turnRef!, launchRef: randomUUID() });
  }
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
