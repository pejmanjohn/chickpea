import { randomUUID } from 'node:crypto';
import { slackTurnSubmissionId } from '../agents/turn-input.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { engineTimingOrigin } from '../sandbox/native/engine-clock.ts';
import { nativeEnginesConfigured, parseEngineRoutes } from '../sandbox/native/engine-routes.ts';
import type { TurnFoldClaim } from './turn-job-types.ts';
import type { PendingTurnJob, TurnJobStoreLogic } from './turn-jobs.ts';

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
  const [{ engineRouteFor }, { EngineTiming }, { engineAdmission }] = await Promise.all([
    import('../agents/engine-route.ts'), import('../sandbox/native/engine-timing.ts'), import('../sandbox/native/engine-prediction.ts'),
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
  const { releasePrediction } = await import('../sandbox/native/engine-prediction.ts');
  await releasePrediction(env, job, effectiveModel(job), stop);
}

export async function releaseStoredAdmission(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, id: string, stop: boolean,
) {
  const job = jobs.runnerView(id).job;
  if (job) await releaseAdmission(env, job, stop);
}

export function discardFolded(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, headId: string, claim: TurnFoldClaim,
  background: (task: Promise<void>) => void,
) {
  if (nativeEnginesConfigured(env)) {
    for (const id of new Set(claim.messages.map(message => message.turnJobId))) {
      if (id === headId) continue;
      background(releaseStoredAdmission(env, jobs, id, false));
    }
  }
  return claim;
}
