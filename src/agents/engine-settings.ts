import { clampThinkingLevel, type Model } from '@earendil-works/pi-ai';
import { adjustMaxTokensForThinking } from '@earendil-works/pi-ai/api/simple-options';
import { isModelEffort, type ModelEffort } from '../config/model-effort.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { ENGINE_MAX_OUTPUT_TOKENS } from '../sandbox/native/practice-worker.ts';
import { pins, type EngineRoute } from '../sandbox/native/engine-routes.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

export function engineSettings(plan: Pick<RuntimePlanV2, 'model' | 'effort'>, engine: EngineRoute['engine'], env?: PlatformEnv) {
  const model = resolveActiveCatalogRoute(plan.model, pins[engine].lane, env)?.model;
  const requested = plan.effort ?? 'medium';
  if (engine === 'codex') {
    const level = model ? clampThinkingLevel(model, requested) : requested;
    return { effort: isModelEffort(level) && level !== 'max' ? level : 'xhigh' as const };
  }
  // Pi's adaptive Anthropic path maps an unmapped extended level to high.
  const mapped = model?.thinkingLevelMap?.[requested];
  const effort: ModelEffort = isModelEffort(mapped) ? mapped :
    requested === 'xhigh' || requested === 'max' ? 'high' : requested;
  const maxOutputTokens = Math.min(model?.maxTokens ?? ENGINE_MAX_OUTPUT_TOKENS, ENGINE_MAX_OUTPUT_TOKENS);
  // Pi selects budget thinking unless the route explicitly requests adaptive thinking.
  // Claude Code can omit effort in budget mode. Bind the same limit we give the client.
  const claude = model as Model<'anthropic-messages'> | undefined;
  if (claude?.compat?.forceAdaptiveThinking === true) return { effort, maxOutputTokens };
  const { thinkingBudget } = adjustMaxTokensForThinking(undefined, maxOutputTokens, requested);
  return { effort, maxOutputTokens, maxThinkingTokens: thinkingBudget };
}
