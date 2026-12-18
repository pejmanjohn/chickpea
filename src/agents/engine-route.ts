import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { FrozenRuntimeModelRoute, ResolvedRuntimeModel } from '../config/runtime-model.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { nativeEnginesConfigured, parseEngineRoutes, type EngineRoute } from '../sandbox/native/engine-config.ts';
export { engineSandboxId, parseEngineRoutes, type EngineRoute, type EngineSandboxId, type NativeEngineId } from '../sandbox/native/engine-config.ts';
import type { AgentRunPlanRequest } from './run-plan-resolution.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

export type FrozenEngineRoute = Extract<FrozenRuntimeModelRoute, { source: 'native_engine' }>;
type Unavailable = 'invalid_variable' | 'not_cloudflare' | 'many_installations' | 'model_not_anthropic';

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
  if (!nativeEnginesConfigured(env)) return undefined;
  const routes = parseEngineRoutes(env?.CHICKPEA_NATIVE_ENGINES);
  if (routes.length === 0) return unavailable('invalid_variable');
  const blocked = deploymentBlock(env);
  if (blocked) return unavailable(blocked);
  const route = routes.find((candidate) => candidate.agentId === agentId);
  if (!route) return undefined;
  return /^anthropic\/./.test(canonicalModel) ? route : unavailable('model_not_anthropic');
}

function deploymentBlock(env: PlatformEnv | undefined): Unavailable | undefined {
  if (!isCloudflareTarget() && !offlineLane) return 'not_cloudflare';
  try {
    if (deploymentServesManyInstallations(env)) return 'many_installations';
  } catch {
    return 'many_installations';
  }
  return undefined;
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
    runtimeModel: `${route.engine}/${canonicalModel.slice('anthropic/'.length)}`,
    runtimeModelRoute: { source: 'native_engine', engine: route.engine },
  };
}

/**
 * What a Slack turn's plan resolution takes for an engine's Agent: the engine
 * model, so no provider key is resolved, and no coding workspace, so no coding
 * worker inherits the engine route.
 */
export function engineRunPlanOptions(
  env: PlatformEnv | undefined,
  agentId: string,
  canonicalModel: string,
): Pick<AgentRunPlanRequest, 'resolvedModel' | 'decideCodingWorkspace'> | undefined {
  const route = engineRouteFor(env, agentId, canonicalModel);
  return route && {
    resolvedModel: engineRuntimeModel(route, canonicalModel),
    decideCodingWorkspace: async () => ({ capability: 'unavailable', unavailableFallback: false }),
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
