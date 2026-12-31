import { workspaceGoogleChatModels } from '../slack/workspace-turn-host.ts';
import { loadModelCatalog, resolveActiveCatalogRoute } from '../model-catalog/index.ts';
import { getBuiltinModel } from '../model-catalog/pi-builtin-models.ts';
import { engineModel } from '../model-catalog/engines.ts';
import { subscriptionEngines } from './installation-admission.ts';
import { providerPrefix } from './model-access.ts';
import { modelEffortsFor, type ModelEffort } from './model-effort.ts';
import { openRouterModelEfforts } from './openrouter-runtime-model.ts';
import { isProviderKeyId, type ProviderKeyId } from './provider-key-ids.ts';
import type { SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';
import type { ModelConnection, Vendor } from './model-routing.ts';
import { thinkingLevelForModel } from './workers-ai-models.ts';

export interface ModelEffortDependencies {
  settings: SettingsStore;
  env?: PlatformEnv | undefined;
  /** The caller already loaded the stored catalog for this request, so a lookup need not. */
  catalogLoaded?: true;
  /** Share the picker's selection instead of reading it again for each row. */
  methods?: Partial<Record<Vendor, ModelConnection['method']>>;
  googleChat?: ReturnType<typeof workspaceGoogleChatModels>;
  /** The coding role keeps its ordinary Google route independently of chat. */
  coding?: boolean;
}

/**
 * The efforts a canonical `provider/model` accepts, read from the metadata its
 * runtime lane routes with. It binds no credential and calls no model; only
 * OpenRouter may read the public model list the Admin already caches.
 */
export async function resolveModelEfforts(
  canonicalModel: string,
  dependencies: ModelEffortDependencies,
): Promise<ModelEffort[]> {
  // Curated GLM models run with thinking forced off whatever is selected.
  if (thinkingLevelForModel(canonicalModel) === 'off') return [];
  const provider = providerPrefix(canonicalModel);
  const modelId = canonicalModel.slice(provider.length + 1);
  if (isProviderKeyId(provider)) return keyProviderEfforts(provider, canonicalModel, dependencies);
  switch (provider) {
    case 'cloudflare': {
      // Flue's binding provider sends xhigh and max as high.
      const model = getBuiltinModel('cloudflare-workers-ai', modelId);
      return model ? modelEffortsFor(model, 'high') : [];
    }
    case 'cloudflare-workers-ai': {
      const model = getBuiltinModel('cloudflare-workers-ai', modelId);
      return model ? modelEffortsFor(model) : [];
    }
    default:
      return [];
  }
}

async function keyProviderEfforts(
  provider: ProviderKeyId,
  canonicalModel: string,
  dependencies: ModelEffortDependencies,
): Promise<ModelEffort[]> {
  switch (provider) {
    case 'anthropic':
    case 'openai': {
      const { settings, env } = dependencies;
      if (!dependencies.catalogLoaded) await loadModelCatalog(settings, env);
      const shared = dependencies.methods?.[provider];
      const method = shared === undefined
        ? (await (await import('./model-routing.ts')).workerSelection(provider, env, settings)).method
        : shared;
      if (!method) throw (await import('./installation-model-access.ts')).providerSetupRequired(provider, true);
      if (method === 'subscription') return [...(engineModel(subscriptionEngines[provider], canonicalModel, env)?.efforts ?? [])];
      const route = resolveActiveCatalogRoute(canonicalModel, provider === 'openai' ? 'openai_api_key' : 'anthropic_api_key', env);
      return route ? modelEffortsFor(route.model) : [];
    }
    case 'openrouter':
      return openRouterModelEfforts(canonicalModel, dependencies.env, dependencies.settings);
    case 'google': {
      const group = dependencies.coding ? undefined : await (dependencies.googleChat ?? workspaceGoogleChatModels(dependencies.env));
      if (group) return group.suggestions.includes(canonicalModel) ? ['low'] : [];
      const model = getBuiltinModel('google', canonicalModel.slice('google/'.length));
      return model ? modelEffortsFor(model) : [];
    }
  }
}

export type ModelEffortRejection = 'effort_not_supported' | 'effort_requires_model';
export type ModelEffortChoice = { code: ModelEffortRejection; message: string } | undefined;

/** Why a named effort cannot ride with `model`; every write path checks here. */
export async function modelEffortChoiceError(
  model: string | undefined,
  effort: ModelEffort,
  dependencies: ModelEffortDependencies,
): Promise<ModelEffortChoice> {
  if (!model) {
    return { code: 'effort_requires_model', message: 'Choose a model before choosing an effort.' };
  }
  if ((await resolveModelEfforts(model, dependencies)).includes(effort)) return undefined;
  return { code: 'effort_not_supported', message: `${model} does not support ${effort} effort.` };
}
