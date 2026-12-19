import { randomUUID } from 'node:crypto';
import { deriveSlackTurnInstanceId } from '../agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../agents/turn-input.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { engineTimingOrigin } from '../sandbox/native/engine-clock.ts';
import { nativeEnginesConfigured, parseEngineRoutes, type EngineRoute } from '../sandbox/native/engine-routes.ts';
import type { EngineTurnRef } from '../sandbox/native/engine-contract.ts';
import type { TurnFoldClaim } from './turn-job-types.ts';
import type { PendingTurnJob, TurnJobStoreLogic } from './turn-jobs.ts';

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

type AdmissionJob = Pick<PendingTurnJob, 'id' | 'turn' | 'assignment'>;

function effectiveModel({ assignment }: AdmissionJob) {
  return assignment.model ?? (assignment.runtimeContract === 'chickpea-v1' ? undefined : assignment.agent.model);
}

/** Only the atomic assignment of a pending row supplies firstHandoff. A replay never does. */
export async function prepareAtHandoff(
  env: PlatformEnv, job: PendingTurnJob, firstHandoff: boolean, web: boolean,
  instanceId: string | undefined, jobs: Pick<TurnJobStoreLogic, 'queuedBehind'>,
): Promise<void> {
  if (!nativeEnginesConfigured(env) || !firstHandoff || web || !instanceId) return;
  const cutoff = Date.now() + 15_000;
  const origin = engineTimingOrigin();
  const { agent, agentId } = job.assignment;
  const model = effectiveModel(job);
  // Do not add even a synchronous queue read for ordinary Agents.
  if (!parseEngineRoutes(env.CHICKPEA_NATIVE_ENGINES).some(route => route.agentId === agentId)) return;
  const queuedBehind = jobs.queuedBehind(job.id);
  const [{ engineRouteFor }, { EngineTiming }] = await Promise.all([
    import('../agents/engine-route.ts'), import('../sandbox/native/engine-timing.ts'),
  ]);
  const timing = new EngineTiming(origin);
  const finish = timing.start('link', 'prepare', 0);
  const route = model && agentId === agent.id ? engineRouteFor(env, agentId, model) : undefined;
  const predicted = engineAdmission({
    firstHandoff, web, pending: job.executor === undefined && !job.handoff && job.attempts === 0,
    runnable: !!instanceId, queuedBehind, dispatched: job.dispatchStartedAt !== undefined ||
      !!(job.dispatchEnvelope || job.dispatchReceipt || job.flueSettlement || job.runtimePlan || job.agentInstanceId),
    enabled: agent.enabled, lifecycle: agent.lifecycle, binding: nativeEnginesConfigured(env),
    turnJobId: job.id, instanceId, flueSubmissionId: route ? await slackTurnSubmissionId(instanceId, job.id) : undefined,
    agentId, actor: job.turn.actorMembershipId, creator: agent.creatorMembershipId, model, route,
  });
  if (typeof predicted === 'string') return;
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(late.resolve, Math.max(0, cutoff - Date.now()));
  try {
    const { engineHost } = await import('../sandbox/native/engine-host.ts');
    if (Date.now() >= cutoff) return;
    const result = await Promise.race([engineHost(env, job.id).prepare(predicted, cutoff), late.promise]);
    finish(!result ? 'error' : result.ok ? 'ok' : 'refused');
  } finally {
    clearTimeout(timer);
    finish('error');
    timing.flush('main', { turnRef: opaqueTurnRef(job.id)!, launchRef: randomUUID() });
  }
}

/** Rebuild the admission reference even after eviction. Never reuse a demand host's submission id. */
export async function releaseAdmission(env: PlatformEnv | undefined, job: AdmissionJob, stop = false): Promise<void> {
  if (!nativeEnginesConfigured(env)) return;
  const { agentId, agent } = job.assignment;
  const ownerMembershipId = job.turn.actorMembershipId;
  const model = effectiveModel(job);
  if (!ownerMembershipId || ownerMembershipId !== agent.creatorMembershipId || !model?.startsWith('anthropic/')) return;
  // Even if a new deployment has removed this route, the original assignment
  // still identifies its spare. A release cannot create a container.
  const instanceId = deriveSlackTurnInstanceId(job.turn, job.assignment, undefined);
  const { engineHost } = await import('../sandbox/native/engine-host.ts');
  await engineHost(env, job.id).release({
    unclaimedOnly: !stop,
    turn: {
      turnJobId: job.id, instanceId, flueSubmissionId: await slackTurnSubmissionId(instanceId, job.id),
      agentId, ownerMembershipId, apiModel: model.slice('anthropic/'.length),
    },
  });
}

export async function releaseStoredAdmission(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, id: string, stop: boolean,
) {
  const job = jobs.runnerView(id).job;
  if (job) await releaseAdmission(env, job, stop);
}

export function discardFolded(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, headId: string, claim: TurnFoldClaim,
) {
  if (nativeEnginesConfigured(env)) {
    for (const id of new Set(claim.messages.map(message => message.turnJobId))) {
      if (id === headId) continue;
      void releaseStoredAdmission(env, jobs, id, false).catch(() => undefined);
    }
  }
  return claim;
}
