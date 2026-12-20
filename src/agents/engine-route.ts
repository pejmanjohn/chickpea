import { engineEnrollment, enginesConfigured } from '../config/installation-admission.ts';
import { pins } from '../sandbox/native/engine-routes.ts';
import { deploymentRoute, turnPayer, type TurnPayer } from '../slack/turn-payer.ts';
import type { AgentFunding } from '../config/agent-funding.ts';
import type { FrozenRuntimeModelRoute, ResolvedRuntimeModel } from '../config/runtime-model.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { parseEngineRoutes, type EngineRoute } from '../sandbox/native/engine-config.ts';
import type { AgentRunPlanRequest } from './run-plan-resolution.ts';
import type { SlackRunPresentation } from '../slack/run-presentations.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

export type FrozenEngineRoute = Extract<FrozenRuntimeModelRoute, { source: 'native_engine' }>;
type Unavailable = 'invalid_variable' | 'model_mismatch';

/**
 * Tests only. The Node target is not Cloudflare, and its Agent side has no
 * platform env, so an offline lane names the env its engine routes read.
 */
let offlineLane: PlatformEnv | undefined;

export function useOfflineEngineLaneForTests(env: PlatformEnv | undefined): void {
  if (isCloudflareTarget()) throw new Error('The offline engine lane is for tests.');
  offlineLane = env;
}

/** The Agent's engine on this deployment, if the variable names it and the deployment can run one. */
export function engineRouteFor(given: PlatformEnv | undefined, agentId: string, canonicalModel: string): EngineRoute | undefined {
  const env = given ?? offlineLane;
  if (!enginesConfigured(env)) return undefined;
  const routes = engineEnrollment(env)?.routes ?? parseEngineRoutes(env?.CHICKPEA_NATIVE_ENGINES);
  if (routes.length === 0) return unavailable('invalid_variable');
  const route = deploymentRoute(env, agentId);
  return !route || pins[route.engine].pattern.test(canonicalModel) ? route : unavailable('model_mismatch');
}

let reported = false;

/** One content-free line per isolate, so a misconfigured lane is visible without flooding its logs. */
function unavailable(reason: Unavailable): undefined {
  if (!reported) {
    reported = true;
    console.error({ event: 'chickpea.native_engine.unavailable', reason });
  }
  return undefined;
}

export function engineRuntimeModel(
  route: EngineRoute,
  canonicalModel: string,
): { runtimeModel: string; runtimeModelRoute: FrozenEngineRoute } {
  return {
    runtimeModel: `${route.engine}/${canonicalModel.split('/')[1]}`,
    runtimeModelRoute: { source: 'native_engine', engine: route.engine },
  };
}

/**
 * What a Slack turn's plan resolution takes for an engine's Agent: the engine
 * model, so no provider key is resolved. Only a scheduled execution opts
 * out of the usual coding workspace decision.
 */
export function engineRunPlanOptions(
  env: PlatformEnv | undefined,
  agentId: string,
  funding: AgentFunding,
  actor: string | undefined,
): Pick<AgentRunPlanRequest, 'resolvedModel'> {
  const payer = turnPayer(env, agentId, funding);
  if (!payer || actor !== payer.ownerMembershipId) return refuseReply('not_owner');
  if (funding.kind !== 'engine' || !payer.route) return refuseReply(payer.reason ?? 'funding');
  return {
    resolvedModel: engineRuntimeModel(payer.route, funding.modelPin),
  };
}

/**
 * The model a native plan's Agent would run as now. The render compares it
 * with the frozen one, so a variable changed after admission fails the turn
 * instead of moving it to another engine or to Pi. Without a route the Agent
 * would run its own model.
 */
export function liveEngineModel(
  env: PlatformEnv | undefined,
  plan: Pick<RuntimePlanV2, 'agentId' | 'model'>,
): ResolvedRuntimeModel {
  const route = engineRouteFor(env, plan.agentId, plan.model);
  return { model: route ? engineRuntimeModel(route, plan.model).runtimeModel : plan.model };
}

/**
 * Why a native plan may not use its Agent's engine now, as far as the variable
 * and the plan alone decide: the route no longer names this engine for the
 * Agent, or the requester is not the member whose token pays.
 */
export function engineRouteRefusal(
  route: EngineRoute | undefined,
  plan: Pick<RuntimePlanV2, 'runtimeModelRoute' | 'actorMembershipId'>,
): 'route_changed' | 'not_owner' | undefined {
  const frozen = plan.runtimeModelRoute;
  if (!route || frozen?.source !== 'native_engine' || route.engine !== frozen.engine) return 'route_changed';
  return plan.actorMembershipId === route.ownerMembershipId ? undefined : 'not_owner';
}

type Refusal = NonNullable<TurnPayer['reason']> | 'route_changed' | 'not_owner';

function logRefusal(reason: Refusal) {
  console.warn({ event: 'chickpea.native_engine.reply_refused', reason });
}

export class EngineReplyRefused extends Error {
  constructor(readonly reason: Refusal) {
    super('The native engine does not answer this request.');
    logRefusal(reason);
  }
}

function refuseReply(reason: Refusal): never {
  throw new EngineReplyRefused(reason);
}

function frozenRefusal(payer: TurnPayer | undefined, plan: RuntimePlanV2): Refusal | undefined {
  if (!payer?.route || !payer.choice) return payer?.reason ?? 'route_changed';
  const refusal = engineRouteRefusal(payer.route, plan);
  if (refusal) return refusal;
  // Later edits keep the frozen plan. A new funding choice, even a switch back, retires it.
  const { modelPin, agentRevision } = payer.choice;
  const frozenRevision = plan.configurationRevision?.agent;
  if (plan.modelCredential || plan.runtimeModel !== engineRuntimeModel(payer.route, modelPin).runtimeModel ||
      plan.model !== modelPin || !frozenRevision || frozenRevision < agentRevision) return 'route_changed';
}

export function failureDelivered(presentation: SlackRunPresentation | undefined) {
  if (presentation?.schemaVersion !== 3) return false;
  const receipt = presentation.terminalDelivery;
  return receipt.state === 'intended' && receipt.result === 'failure' && receipt.operation.certainty === 'acknowledged';
}

export function blockedRetry(payer: TurnPayer, plan: RuntimePlanV2, modelRepairText: string) {
  const reason = frozenRefusal(payer, plan);
  if (!reason) return;
  logRefusal(reason);
  return { modelRepairText };
}

export function engineAccess(env: PlatformEnv | undefined, plan: RuntimePlanV2, funding: AgentFunding, runId: string) {
  const reason = frozenRefusal(turnPayer(env, plan.agentId, funding), plan);
  if (reason) return refuseReply(reason);
  return { env, ownerMembershipId: plan.actorMembershipId, engineModel: plan.runtimeModel!, agentId: plan.agentId, runId, runKind: 'interactive' as const };
}
