import * as v from 'valibot';

import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { FrozenRuntimeModelRoute, ResolvedRuntimeModel } from '../config/runtime-model.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { nativeEnginesConfigured } from '../sandbox/egress-outbound.ts';
import { sandboxBindingInstalled } from '../sandbox/select.ts';
import { opaqueId } from '../work/admission.ts';
import type { AgentRunPlanRequest } from './run-plan-resolution.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

/**
 * Which Agents answer through a native engine instead of Pi. The lane-only
 * variable CHICKPEA_NATIVE_ENGINES names them; the owner is the member whose
 * token pays. This module loads only where native engines are configured
 * (the variable and the token) or to recheck a native plan, and a broken
 * variable means Pi for every Agent, never a failed turn.
 */

export type FrozenEngineRoute = Extract<FrozenRuntimeModelRoute, { source: 'native_engine' }>;
export type NativeEngineId = FrozenEngineRoute['engine'];
export interface EngineRoute {
  readonly agentId: string;
  readonly engine: NativeEngineId;
  readonly ownerMembershipId: string;
}
export type EngineSandboxId = string & { readonly __engineSandbox: unique symbol };

type Unavailable = 'invalid_variable' | 'not_cloudflare' | 'many_installations' | 'no_sandbox' | 'model_not_anthropic';

const text = v.pipe(v.string(), v.nonEmpty());
const engineRoutes = v.pipe(
  v.array(v.strictObject({ agentId: text, engine: v.picklist(['claude-code'] satisfies NativeEngineId[]), ownerMembershipId: text })),
  // A second entry for one Agent would leave its engine or its paying owner ambiguous.
  v.check((routes) => new Set(routes.map(({ agentId }) => agentId)).size === routes.length),
);

/** The variable's routes. Anything invalid, including an Agent named twice, gives none. */
export function parseEngineRoutes(raw: unknown): readonly EngineRoute[] {
  try {
    const parsed = v.safeParse(engineRoutes, typeof raw === 'string' ? JSON.parse(raw) : raw);
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
}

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
  // Without the token there are no engines, as for the model-host handler.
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
  return sandboxBindingInstalled(env) ? undefined : 'no_sandbox';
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

/** One engine Sandbox per Agent. Workspace Sandbox ids never take this prefix. */
export function engineSandboxId(agentId: string): EngineSandboxId {
  return opaqueId('engine', agentId) as EngineSandboxId;
}
