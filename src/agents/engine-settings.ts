import { clampThinkingLevel } from '@earendil-works/pi-ai';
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
  return { effort, maxOutputTokens: Math.min(model?.maxTokens ?? ENGINE_MAX_OUTPUT_TOKENS, ENGINE_MAX_OUTPUT_TOKENS) };
}
