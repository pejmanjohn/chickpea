import { engineEnrollment, enginesConfigured } from '../config/installation-admission.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { engineTimingOrigin } from '../sandbox/native/engine-clock.ts';
import { parseEngineRoutes } from '../sandbox/native/engine-routes.ts';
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
  config: Pick<import('../config/store.ts').ConfigStore, 'getAgentFunding'>,
): Promise<void> {
  if (!(engineEnrollment(env)?.routes ?? parseEngineRoutes(env.CHICKPEA_NATIVE_ENGINES)).some(route => route.agentId === job.assignment.agentId)) return;
  // Snapshot queue order in the same synchronous turn as assignRunner.
  const origin = engineTimingOrigin();
  const queuedBehind = firstHandoff && !web && !!instanceId && jobs.queuedBehind(job.id);
  const funding = await config.getAgentFunding(job.assignment.agentId);
  if (funding.kind !== 'engine' || funding.ownerMembershipId !== job.assignment.agent.creatorMembershipId ||
      funding.modelPin !== effectiveModel(job)) return;
  const { preparePrediction } = await import('../sandbox/native/engine-prediction.ts');
  await preparePrediction(env, job, effectiveModel(job), { firstHandoff, web, instanceId, queuedBehind }, origin);
}

/** Rebuild the admission reference even after eviction. Never reuse a demand host's submission id. */
export async function releaseAdmission(env: PlatformEnv | undefined, job: AdmissionJob, stop = false): Promise<void> {
  if (!enginesConfigured(env)) return;
  const { releasePrediction } = await import('../sandbox/native/engine-prediction.ts');
  await releasePrediction(env, job, effectiveModel(job), stop);
}

export async function releaseStoredAdmission(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, id: string, stop: boolean,
) {
  const job = jobs.runnerView(id).job;
  if (stop && job?.earlyEngine && !job.earlyEngine.ordinary && job.runtimePlan) {
    const { releaseEarly } = await import('./early-engine.ts');
    return releaseEarly(env, job.runtimePlan, job.earlyEngine, job.stop?.role === 'stopped' ? 'stop' : 'failed');
  }
  if (job) await releaseAdmission(env, job, stop);
}

export function discardFolded(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, headId: string, claim: TurnFoldClaim,
  background: (task: Promise<void>) => void,
) {
  if (enginesConfigured(env)) {
    for (const id of new Set(claim.messages.map(message => message.turnJobId))) {
      if (id === headId) continue;
      background(releaseStoredAdmission(env, jobs, id, false));
    }
  }
  return claim;
}
