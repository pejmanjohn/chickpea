import { engineBound, standaloneEngineDeployment } from '../config/installation-admission.ts';
import { parseModelRoute } from '../config/model-route-record.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { engineTimingOrigin } from '../sandbox/native/engine-clock.ts';
import type { TurnFoldClaim } from './turn-job-types.ts';
import type { PendingTurnJob, TurnJobStoreLogic } from './turn-jobs.ts';

type AdmissionJob = Pick<PendingTurnJob, 'id' | 'turn' | 'assignment' | 'runtimePlan' | 'dispatchEnvelope'> & {
  earlyEngine?: PendingTurnJob['earlyEngine'] | boolean;
};

function effectiveModel({ assignment }: AdmissionJob) {
  return assignment.model ?? (assignment.runtimeContract === 'chickpea-v1' ? undefined : assignment.agent.model);
}

/** Only the atomic assignment of a pending row supplies firstHandoff. A replay never does. */
export async function prepareAtHandoff(
  env: PlatformEnv, job: PendingTurnJob, firstHandoff: boolean, web: boolean,
  instanceId: string | undefined, jobs: Pick<TurnJobStoreLogic, 'queuedBehind'>,
): Promise<void> {
  if (job.assignment.modelRoute?.payer !== 'workspace-subscription' || !standaloneEngineDeployment(env)) return;
  // Snapshot queue order in the same synchronous turn as assignRunner.
  const origin = engineTimingOrigin();
  const queuedBehind = firstHandoff && !web && !!instanceId && jobs.queuedBehind(job.id);
  const { preparePrediction } = await import('../sandbox/native/engine-prediction.ts');
  await preparePrediction(env, job, effectiveModel(job), { firstHandoff, web, instanceId, queuedBehind }, origin);
}

// The assignment stored at enqueue is also the prediction record: only its
// subscription route can prepare at handoff. Never consult today's selection.
function workerOnly(job: AdmissionJob) {
  const { assignment, runtimePlan, dispatchEnvelope } = job;
  if (job.earlyEngine || (dispatchEnvelope?.schemaVersion === 2 && dispatchEnvelope.engineBounds)) return false;
  for (const plan of [runtimePlan, dispatchEnvelope?.initialData]) {
    if (plan?.runtimeModelRoute?.source === 'native_engine' || plan?.modelRoute?.payer === 'workspace-subscription') return false;
  }
  if (assignment.modelRoute?.payer === 'workspace-subscription') return false;
  // Without an engine marker, only legacy standalone jobs could have parked a launch.
  if (assignment.modelUnavailable) return true;
  const model = effectiveModel(job);
  if (!model || !assignment.modelRoute) return false;
  try {
    return parseModelRoute(assignment.modelRoute, model).harness === 'standard';
  } catch {
    // Legacy or inconsistent records cannot rule out a parked launch.
    return false;
  }
}

/** Rebuild the admission reference even after eviction. Never reuse a demand host's submission id. */
export async function releaseAdmission(env: PlatformEnv | undefined, job: AdmissionJob, stop = false): Promise<void> {
  // Hosted never predicts. Only the stored dispatch below can identify a Stop.
  if (!standaloneEngineDeployment(env) || !engineBound(env) || workerOnly(job)) return;
  const { releasePrediction } = await import('../sandbox/native/engine-prediction.ts');
  await releasePrediction(env, job, effectiveModel(job), stop);
}

export async function releaseStoredAdmission(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, id: string, stop: boolean,
) {
  const job = jobs.runnerView(id).job;
  if (stop && job?.earlyEngine && standaloneEngineDeployment(env) && !job.earlyEngine.ordinary && job.runtimePlan) {
    const { releaseEarly } = await import('./early-engine.ts');
    return releaseEarly(env, job.runtimePlan, job.earlyEngine, job.stop?.role === 'stopped' ? 'stop' : 'failed');
  }
  if (job && !standaloneEngineDeployment(env) && job.runtimePlan?.modelRoute?.payer === 'workspace-subscription') {
    const { runtimePlan: plan, dispatchEnvelope, dispatchStartedAt, agentInstanceId } = job;
    const { requireInstallationScope, installationScopeOfObjectName } = await import('../config/installation-scope.ts');
    const installation = requireInstallationScope(env)?.installationId;
    if (!stop || id.startsWith('oauthresume:') || !installation || !dispatchStartedAt || !agentInstanceId || job.earlyEngine ||
        plan.installation?.installationId !== installation || plan.modelRoute?.connection?.installationId !== installation ||
        installationScopeOfObjectName(agentInstanceId)?.installationId !== installation ||
        plan.modelRoute.harness === 'standard' || dispatchEnvelope?.instanceId !== agentInstanceId ||
        dispatchEnvelope.idempotencyKey !== id || !(await import('../config/hosted-engine.ts')).hostedSlackTurn(job.turn)) return;
    const submission = await (await import('../agents/turn-input.ts')).slackTurnSubmissionId(agentInstanceId, id);
    if (job.dispatchReceipt && job.dispatchReceipt.submissionId !== submission) return;
    await (await import('../sandbox/native/engine-host.ts')).stopHostedTurn(env, {
      turnJobId: id, instanceId: agentInstanceId, flueSubmissionId: submission,
      agentId: plan.agentId, apiModel: plan.model.slice(plan.modelRoute.provider.length + 1),
      ...(plan.modelRoute.harness === 'codex' && { engine: plan.modelRoute.harness }),
    }, dispatchStartedAt);
    return;
  }
  if (job) await releaseAdmission(env, job, stop);
}

export function discardFolded(
  env: PlatformEnv, jobs: Pick<TurnJobStoreLogic, 'runnerView'>, headId: string, claim: TurnFoldClaim,
  background: (task: Promise<void>) => void,
) {
  if (engineBound(env)) {
    for (const id of new Set(claim.messages.map(message => message.turnJobId))) {
      if (id === headId) continue;
      background(releaseStoredAdmission(env, jobs, id, false));
    }
  }
  return claim;
}
