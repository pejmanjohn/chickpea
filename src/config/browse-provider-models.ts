import { planDependencies, resolvePlanSession } from '../chatgpt-plan/connection.ts';
import { activeModelCatalogSnapshot, resolveActiveCatalogRoute } from '../model-catalog/index.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { activeCatalogModels, chatModelName } from './model-choices.ts';
import { resolveOpenAiAuthMethod } from './openai-auth.ts';
import { installationFunding } from './platform-funding.ts';
import type { ProviderKeyId } from './provider-key-ids.ts';
import { listProviderModels, type AdminProviderId, type ProviderModel } from './provider-models.ts';
import type { SettingsStore } from './settings-store.ts';
import { isCloudflareTarget, type PlatformEnv } from './state-backend.ts';

/**
 * How Admin lists a key-backed provider's models: the active catalog lane
 * that filters the list, when one does, and whether a credits installation
 * sees only the models Chickpea's models serve instead.
 */
const PROVIDER_MODEL_LISTS: Record<
  ProviderKeyId,
  { catalogLane?: 'anthropic_api_key' | 'openai_api_key'; creditsListServedModels: boolean }
> = {
  anthropic: { catalogLane: 'anthropic_api_key', creditsListServedModels: true },
  openai: { catalogLane: 'openai_api_key', creditsListServedModels: true },
  // Its favorites editor searches the whole public list.
  openrouter: { creditsListServedModels: false },
  google: { creditsListServedModels: true },
};

export async function browseProviderModels(
  id: AdminProviderId, settingsStore: SettingsStore, platformEnv: PlatformEnv | undefined,
  options: { refresh: boolean; refreshCatalog(force: boolean): Promise<unknown>; served(): Promise<readonly string[]> },
): Promise<{ provider: AdminProviderId; models: ProviderModel[]; cached: boolean; source?: string }> {
  const { catalogLane, creditsListServedModels } = id === 'workers-ai'
    ? { catalogLane: undefined, creditsListServedModels: false }
    : PROVIDER_MODEL_LISTS[id];
  const funding = creditsListServedModels ? await installationFunding(platformEnv) : undefined;
  if (funding === 'platform') {
    const served = await options.served();
    return { provider: id, models: served.map((model) => ({ id: model.slice(id.length + 1) })), cached: true };
  }
  if (id === 'openai' && !deploymentServesManyInstallations(platformEnv) &&
      await resolveOpenAiAuthMethod(settingsStore) === 'subscription') {
    if (isCloudflareTarget()) {
      const bundle = await resolvePlanSession(planDependencies(platformEnv, settingsStore));
      return { provider: id, models: bundle.models.map(model => ({ id: model.id, display_name: model.name })), cached: true };
    }
    await options.refreshCatalog(options.refresh);
    const snapshot = activeModelCatalogSnapshot(platformEnv);
    return {
      provider: id,
      models: activeCatalogModels('openai_subscription', platformEnv).map((model) => ({ id: model.id })),
      cached: true,
      source: snapshot.source,
    };
  }
  if (catalogLane) {
    await options.refreshCatalog(options.refresh);
  }
  const result = await listProviderModels(id, {
    store: settingsStore,
    refresh: options.refresh,
    ...(platformEnv !== undefined ? { env: platformEnv } : {}),
  });
  const models = catalogLane
    ? result.models.flatMap((model) => {
        const specifier = `${id}/${model.id}`;
        if (resolveActiveCatalogRoute(specifier, catalogLane, platformEnv) === undefined) return [];
        const name = chatModelName(specifier, platformEnv) ?? model.display_name;
        return [name ? { ...model, display_name: name } : model];
      })
    : result.models;
  return { provider: id, models, cached: result.cached };
}
