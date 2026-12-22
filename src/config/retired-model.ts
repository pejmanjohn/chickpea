import { isRevisionedAlias } from '../model-catalog/provider-alias.ts';
import type { FrozenRuntimeModelRoute } from './runtime-model.ts';

/** Historical identities are readable for attribution, never executable. */
export function retiredProvider(id: string) {
  return id === 'chatgpt-plan' || id === 'openai-subscription' || isRevisionedAlias('openaiSubscription', id);
}

type FrozenModel = { model: string; runtimeModel?: string; runtimeModelRoute?: FrozenRuntimeModelRoute };

export function retiredModel(model: FrozenModel): boolean {
  const route = model.runtimeModelRoute;
  return route?.source === 'chatgpt_plan' ||
    route?.source === 'hosted_catalog' && route.lane === 'openai_subscription' ||
    retiredProvider((model.runtimeModel ?? model.model).split('/')[0]!);
}

export function retiredPlan(plan: FrozenModel & { codingWorkspace?: { codingModel?: FrozenModel } }) {
  const coding = plan.codingWorkspace?.codingModel;
  return retiredModel(plan) || !!coding && retiredModel(coding);
}
