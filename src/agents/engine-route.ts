import { CoreError } from '../core-error.ts';
import { standaloneEngineDeployment } from '../config/installation-admission.ts';
import { installedEngines, validateFrozenRoute } from '../config/model-routing.ts';
export { useOfflineEngineLaneForTests } from '../config/model-routing.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { pins } from '../sandbox/native/engine-routes.ts';
import type { FrozenRuntimeModelRoute, ResolvedRuntimeModel } from '../config/runtime-model.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { parseEngineRoutes, type EngineRoute } from '../sandbox/native/engine-config.ts';
import type { SlackRunPresentation } from '../slack/run-presentations.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

export type FrozenEngineRoute = Extract<FrozenRuntimeModelRoute, { source: 'native_engine' }>;
type Unavailable = 'invalid_variable' | 'model_mismatch';

export function engineRouteFor(env: PlatformEnv | undefined, _agentId: string, canonicalModel: string): EngineRoute | undefined {
  if (!standaloneEngineDeployment(env)) return;
  const routes = installedEngines(env);
  if (env?.CHICKPEA_NATIVE_ENGINES && !parseEngineRoutes(env.CHICKPEA_NATIVE_ENGINES).length) return unavailable('invalid_variable');
  return routes.find(r => pins[r.engine].pattern.test(canonicalModel) &&
    !!resolveActiveCatalogRoute(canonicalModel, pins[r.engine].lane, env));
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

export function liveEngineModel(
  env: PlatformEnv | undefined,
  plan: Pick<RuntimePlanV2, 'modelRoute' | 'model'>,
): ResolvedRuntimeModel {
  if (!standaloneEngineDeployment(env)) return { model: plan.model };
  const route = installedEngines(env).find(r => r.engine === plan.modelRoute?.harness && pins[r.engine].pattern.test(plan.model));
  return { model: route ? engineRuntimeModel(route, plan.model).runtimeModel : plan.model };
}

export function engineRouteRefusal(
  route: EngineRoute | undefined,
  plan: Pick<RuntimePlanV2, 'runtimeModelRoute'>,
): 'route_changed' | undefined {
  const frozen = plan.runtimeModelRoute;
  if (!route || frozen?.source !== 'native_engine' || route.engine !== frozen.engine) return 'route_changed';
}

export function failureDelivered(presentation: SlackRunPresentation | undefined) {
  if (presentation?.schemaVersion !== 3) return false;
  const receipt = presentation.terminalDelivery;
  return receipt.state === 'intended' && receipt.result === 'failure' && receipt.operation.certainty === 'acknowledged';
}

export class EngineReplyRefused extends CoreError {
  constructor() { super('The native engine does not answer this request.'); }
}

export function engineAccess(env: PlatformEnv | undefined, plan: RuntimePlanV2, runId: string) {
  if (!standaloneEngineDeployment(env)) throw new EngineReplyRefused();
  const frozen = plan.modelRoute;
  const route = installedEngines(env).find(r => r.engine === frozen?.harness && pins[r.engine].pattern.test(plan.model));
  if (!route || engineRouteRefusal(route, plan) || !frozen?.connection || frozen.harness !== route.engine ||
      !validateFrozenRoute(frozen, env) || plan.modelCredential ||
      plan.runtimeModel !== engineRuntimeModel(route, plan.model).runtimeModel) throw new EngineReplyRefused();
  return { env, engineModel: plan.runtimeModel, agentId: plan.agentId, runId, runKind: 'interactive' as const };
}
