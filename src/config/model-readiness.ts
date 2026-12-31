import { workspaceGoogleChatModels } from '../slack/workspace-turn-host.ts';
import { engineModel } from '../model-catalog/engines.ts';
import { loadModelCatalog, resolveActiveCatalogRoute } from '../model-catalog/index.ts';
import type { ModelRequestFundingSource } from '../usage/model-requests.ts';
import { isGeminiModelId, LEGACY_GEMINI_MODEL, OFFERED_GEMINI_MODELS } from './gemini-models.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import {
  modelProviderUnavailable,
  pricedModelRoute,
  type ModelProviderUnavailableReason,
} from './model-policy.ts';
import { installationFunding } from './platform-funding.ts';
import type { ModelEffort } from './model-effort.ts';
import { listInstallationModelProviders, type ProviderKeySource } from './provider-keys.ts';
import { getWorkersAiEnabled } from './provider-models.ts';
import type { RuntimeModelProvider } from './providers.ts';
import type { SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

export const PLATFORM_NOT_OFFERED_TEXT = "Not available on Chickpea's models. Choose another model.";

export type ModelUnavailable =
  | { unavailable: 'model_unsupported'; message: string }
  | { unavailable: ModelProviderUnavailableReason };

/** Why one model cannot serve a turn now, or nothing when it can. */
export type ModelReadiness = (modelId: string, purpose?: 'practice' | 'choice', effort?: ModelEffort) => Promise<ModelUnavailable | undefined>;

/**
 * Everything one request's readiness answers share, the funding read included.
 * The active catalog must serve the model, and on Chickpea's models it needs a
 * price, else its provider must be ready.
 */
export async function resolveModelReadiness(input: {
  settings: SettingsStore;
  env: PlatformEnv | undefined;
  runtimeProviders?: RuntimeModelProvider[] | Promise<RuntimeModelProvider[]>;
  funding?: ModelRequestFundingSource;
  googleChat?: ReturnType<typeof workspaceGoogleChatModels>;
  /** A picker can share its read. Null rules out a provider if the read failed. */
  selections?: Partial<Record<import('./model-routing.ts').Vendor, import('./model-routing.ts').ModelConnection | null>>;
}): Promise<ModelReadiness> {
  const { settings, env } = input;
  await loadModelCatalog(settings, env);
  // Start alongside the provider reads. Subscription routes use their own
  // bounded funding decision and never wait on this fallback.
  const funding = input.funding ?? installationFunding(env);
  if (funding instanceof Promise) void funding.catch(() => {});
  const [workersAiEnabled, runtimeProviders] = await Promise.all([
    getWorkersAiEnabled(settings),
    input.runtimeProviders ?? listInstallationModelProviders(env, settings),
  ]);
  const provider = { runtimeProviders, platformEnv: env, workersAiEnabled };
  const { workspaceVendor, resolveModelRoute, workerSelection, readSelection } = await import('./model-routing.ts');
  const selections = new Map<string, ReturnType<typeof workerSelection>>();
  let google = input.googleChat;
  return async (modelId, purpose, effort) => {
    if (purpose === 'choice' && modelId === LEGACY_GEMINI_MODEL) {
      return { unavailable: 'model_unsupported', message: GEMINI_UNSUPPORTED_TEXT };
    }
    const vendor = modelId.split('/')[0]!;
    if (vendor === 'google') {
      const group = await (google ??= workspaceGoogleChatModels(env));
      if (group) {
        if (!group.configured || purpose === 'practice' || input.funding === 'platform') return { unavailable: 'credential_missing' };
        if (!group.suggestions.includes(modelId)) return { unavailable: 'model_unsupported', message: 'Choose a model available through the connected subscription.' };
        if (effort && effort !== 'low') return { unavailable: 'model_unsupported', message: 'Use Low effort for Gemini Neon.' };
        return;
      }
    }
    if (workspaceVendor(vendor)) {
      const selection = input.selections?.[vendor];
      if (selection === null) return { unavailable: 'credential_missing' };
      let read = selections.get(vendor);
      if (!read) {
        const selected = selection ? Promise.resolve(selection) : workerSelection(vendor, env, settings);
        read = selected.then(async view => {
          if (view.method !== 'subscription' || !view.revision || env?.TAG_STATE) return view;
          const { getConfigStore } = await import('./state-backend.ts');
          const live = await readSelection(getConfigStore(env), vendor, env);
          return live.method === 'subscription' && live.revision === view.revision ? live : view;
        });
        selections.set(vendor, read);
      }
      const view = await read;
      const route = await resolveModelRoute(modelId, { getModelConnection: async () => view }, env, undefined,
        view.method === 'subscription' ? undefined : await funding, purpose === 'practice' ? undefined : 'choice');
      if (!route) return { unavailable: 'credential_missing' };
      if (route.harness !== 'standard') return undefined;
    }
    const message = await activeCatalogCompatibilityError(modelId, 'api_key', settings, env);
    if (message) return { unavailable: 'model_unsupported', message };
    const providerId = modelId.slice(0, modelId.indexOf('/'));
    const unavailable = await modelProviderUnavailable(
      pricedModelRoute(modelId, 'standard_input_output'),
      () => chatModelProviderReady(providerId, provider),
      funding,
    );
    return unavailable ? { unavailable } : undefined;
  };
}

/** A chat-model provider can serve a turn now: the chat default's own health rule. */
export function chatModelProviderReady(providerId: string, input: {
  runtimeProviders: RuntimeModelProvider[];
  platformEnv: PlatformEnv | undefined;
  workersAiEnabled: boolean;
}): boolean {
  const provider = input.runtimeProviders.find(({ id }) => id === providerId);
  const workersAiReady = providerId !== 'cloudflare' ||
    (input.workersAiEnabled && workersAiStatus(input.platformEnv) !== 'missing');
  return Boolean(provider?.configured) && workersAiReady;
}

export async function activeCatalogCompatibilityError(
  model: string | null | undefined,
  method: 'api_key' | 'subscription',
  _store: SettingsStore, env?: PlatformEnv,
): Promise<string | undefined> {
  if (!model) return undefined;
  if (method === 'subscription') {
    if (model.startsWith('openai/')) return engineModel('codex', model, env)
      ? undefined : 'The selected ChatGPT subscription does not support this OpenAI model.';
    if (model.startsWith('anthropic/')) return engineModel('claude-code', model, env)
      ? undefined : 'Choose a model available through the connected subscription.';
  }
  if (model.startsWith('openai/') && !resolveActiveCatalogRoute(model, 'openai_api_key', env)) {
    return 'The active OpenAI API-key catalog does not support this model.';
  }
  if (model.startsWith('anthropic/') && !resolveActiveCatalogRoute(model, 'anthropic_api_key', env)) {
    return 'The active Anthropic API-key catalog does not support this model.';
  }
  if (model.startsWith('google/') && !isGeminiModelId(model.slice('google/'.length))) {
    return GEMINI_UNSUPPORTED_TEXT;
  }
  return undefined;
}

export const GEMINI_UNSUPPORTED_TEXT =
  'Chickpea does not offer this Gemini model. Choose ' +
  new Intl.ListFormat('en', { type: 'disjunction' }).format(Object.values(OFFERED_GEMINI_MODELS).map(({ name }) => name)) + '.';

export function workersAiStatus(env: PlatformEnv | undefined): ProviderKeySource {
  // Deployment-funded: not offered to an installation of a deployment serving many.
  if (deploymentServesManyInstallations(env)) return 'missing';
  if (hasWorkersAiBinding(env)) {
    return 'env';
  }
  return process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID ? 'env' : 'missing';
}

function hasWorkersAiBinding(env: PlatformEnv | undefined): boolean {
  const ai = env?.AI;
  return Boolean(ai && typeof ai === 'object' && typeof (ai as { models?: unknown }).models === 'function');
}
