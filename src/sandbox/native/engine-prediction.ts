import { submissionFields } from '../../observability/engine-log.ts';
import { enginesConfigured, standaloneEngineDeployment } from '../../config/installation-admission.ts';
import { returned } from '../../observability/handoff-timing.ts';
import { randomUUID } from 'node:crypto';
import { frozenEngineModel } from '../../model-catalog/engines.ts';
import { engineRouteFor } from '../../agents/engine-route.ts';
import { deriveSlackTurnInstanceId } from '../../agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../../agents/turn-input.ts';
import { installationOwnershipOf } from '../../config/installation-scope.ts';
import type { PlatformEnv } from '../../config/state-backend.ts';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import type { PendingTurnJob } from '../../slack/turn-jobs.ts';
import type { engineTimingOrigin } from './engine-clock.ts';
import { type EngineRoute } from './engine-routes.ts';
import type { EngineTurnRef } from './engine-contract.ts';
import { engineIds, encodeEngine, decodeEngine, specs } from './engine-spec.ts';
import { engineSandboxId, isOccurrenceRef } from './engine-config.ts';
import { connectEngine } from './engine-connection.ts';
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
  model: string | undefined;
  route: EngineRoute | undefined;
}

type Skip = 'handoff' | 'web' | 'not_head' | 'dispatched' | 'inactive' | 'binding' | 'route' | 'model' | 'owner' | 'reference';

/** A prediction only. The companion owns the deployment cutoff and the Agent still authorizes every step. */
export function engineAdmission(f: EngineAdmissionFacts, env?: PlatformEnv): EngineTurnRef | Skip {
  if (f.firstHandoff !== true) return 'handoff';
  if (f.web !== false) return 'web';
  if (f.pending !== true || f.runnable !== true || f.queuedBehind !== false) return 'not_head';
  if (f.dispatched !== false) return 'dispatched';
  if (f.enabled !== true || f.lifecycle !== 'active') return 'inactive';
  if (f.binding !== true) return 'binding';
  const { route, model, agentId, instanceId, turnJobId, flueSubmissionId } = f;
  if (!agentId || !route || !Object.hasOwn(specs, route.engine)) return 'route';
  const { provider } = specs[route.engine];
  if (!model || !frozenEngineModel(route.engine, model, env)) return 'model';
  if (!f.actor) return 'owner';
  if (!turnJobId || isOccurrenceRef(turnJobId) || !instanceId || !flueSubmissionId) return 'reference';
  return { turnJobId, instanceId, flueSubmissionId, agentId,
    ...encodeEngine(route.engine), apiModel: model.slice(provider.length) };
}

export async function preparePrediction(
  env: PlatformEnv, job: PendingTurnJob, model: string | undefined,
  facts: Pick<EngineAdmissionFacts, 'firstHandoff' | 'web' | 'instanceId' | 'queuedBehind'>,
  origin: ReturnType<typeof engineTimingOrigin>,
) {
  const { agent, agentId } = job.assignment;
  const { instanceId } = facts;
  const turnRef = opaqueTurnRef(job.id);
  let submissionId: string | undefined;
  const record = (outcome: Skip | 'requested' | 'expired') => {
    try {
      console.info({ event: 'chickpea.native_engine.handoff', turnRef, outcome, ...submissionFields(submissionId) });
    } catch { /* Logging cannot interrupt the prepare request. */ }
  };
  if (!standaloneEngineDeployment(env)) return record('binding');
  const cutoff = origin.anchorMs + 15_000;
  const timing = new EngineTiming(origin);
  const finish = timing.start('link', 'prepare', 0);
  const route = model && agentId === agent.id ? engineRouteFor(env, agentId, model) : undefined;
  const predicted = engineAdmission({
    ...facts, pending: job.executor === undefined && !job.handoff && job.attempts === 0,
    runnable: !!instanceId, dispatched: job.dispatchStartedAt !== undefined ||
      !!(job.dispatchEnvelope || job.dispatchReceipt || job.flueSettlement || job.runtimePlan || job.agentInstanceId),
    enabled: agent.enabled, lifecycle: agent.lifecycle, binding: enginesConfigured(env),
    turnJobId: job.id, flueSubmissionId: route && instanceId && facts.firstHandoff && !facts.web
      ? await slackTurnSubmissionId(instanceId, job.id) : undefined,
    agentId, actor: job.turn.actorMembershipId, model, route,
  }, env);
  if (typeof predicted === 'string') return record(predicted);
  submissionId = predicted.flueSubmissionId;
  if (Date.now() >= cutoff) return record('expired');
  const late = Promise.withResolvers<undefined>();
  let dispatched: number | undefined;
  const timer = setTimeout(late.resolve, Math.max(0, cutoff - Date.now()));
  try {
    // A single empty prepare needs neither a demand job nor a reconnecting host.
    const target = connectEngine(env, engineSandboxId(job.id, installationOwnershipOf(env)?.installationId));
    dispatched = timing.now();
    const sent = Date.now();
    const request = target.engineLink({ op: 'prepare', engine: decodeEngine(predicted), turn: predicted, readyBy: cutoff });
    void request.then(() => returned(job.id, 'engine_prepare', sent, Date.now(), true),
      () => returned(job.id, 'engine_prepare', sent, Date.now(), false));
    record('requested');
    const result = await Promise.race([request, late.promise]);
    finish(!result ? 'error' : result.ok ? 'ok' : 'refused');
  } catch {
    finish('error');
  } finally {
    clearTimeout(timer);
    finish('error');
    if (dispatched !== undefined) timing.start('link', 'prepare_dispatch', 0)('ok', undefined, dispatched);
    timing.flush('main', { ...submissionFields(submissionId), turnRef: turnRef!, launchRef: randomUUID() });
  }
}

export async function releasePrediction(
  env: PlatformEnv, job: Pick<PendingTurnJob, 'id' | 'turn' | 'assignment'>, model: string | undefined, stop: boolean,
) {
  const { agentId } = job.assignment;
  const ownerMembershipId = job.turn.actorMembershipId;
  const engine = engineIds.find(id => model?.startsWith(specs[id].provider));
  if (!ownerMembershipId || !engine || !model) return;
  // Even if a new deployment has removed this route, the original assignment
  // still identifies its spare. A release cannot create a container.
  const instanceId = deriveSlackTurnInstanceId(job.turn, job.assignment, installationOwnershipOf(env));
  const [{ engineHost }, flueSubmissionId] = await Promise.all([
    import('./engine-host.ts'), slackTurnSubmissionId(instanceId, job.id),
  ]);
  await engineHost(env, job.id).release({
    unclaimedOnly: !stop,
    turn: {
      turnJobId: job.id, instanceId, flueSubmissionId,
      agentId, ...encodeEngine(engine), apiModel: model.slice(specs[engine].provider.length),
    },
  });
}
