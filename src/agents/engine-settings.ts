import { adjustMaxTokensForThinking } from '@earendil-works/pi-ai/api/simple-options';
import { MODEL_EFFORTS, type ModelEffort } from '../config/effort-levels.ts';
import { requireEngineModel } from '../model-catalog/engines.ts';
import { ENGINE_MAX_OUTPUT_TOKENS } from '../sandbox/native/practice-worker.ts';
import type { EngineRoute } from '../sandbox/native/engine-routes.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

function nearest(requested: ModelEffort, efforts: readonly ModelEffort[]) {
  const index = MODEL_EFFORTS.indexOf(requested);
  for (let distance = 0; distance < MODEL_EFFORTS.length; distance++) {
    for (const i of [index + distance, index - distance]) {
      const level = MODEL_EFFORTS[i];
      if (level && efforts.includes(level)) return level;
    }
  }
  throw new Error('Engine model has no supported effort.');
}

export function engineSettings(plan: Pick<RuntimePlanV2, 'model' | 'effort'>, engine: EngineRoute['engine'], env?: PlatformEnv) {
  const model = requireEngineModel(engine, plan.model, env);
  const requested = plan.effort ?? 'medium';
  if (engine === 'codex') {
    const clientWindow = model.clientWindow ?? model.contextWindow;
    // A released companion refuses this field, and already uses these windows. Its driver's fallback goes with this line.
    const known = plan.model === 'openai/gpt-6.1-sol' || plan.model === 'openai/gpt-6.1-terra' ? 500_000 : 272_000;
    return { effort: nearest(requested, model.efforts), ...(clientWindow !== known && { clientWindow }) };
  }
  const effort = model.efforts.includes(requested) ? requested :
    requested === 'xhigh' || requested === 'max' ? 'high' : nearest(requested, model.efforts);
  const maxOutputTokens = Math.min(model.maxTokens, ENGINE_MAX_OUTPUT_TOKENS);
  if (model.thinking !== 'budget') return { effort, maxOutputTokens };
  const { thinkingBudget } = adjustMaxTokensForThinking(undefined, maxOutputTokens, requested);
  return { effort, maxOutputTokens, maxThinkingTokens: thinkingBudget };
}
