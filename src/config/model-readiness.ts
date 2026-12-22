import { planDependencies, planStatus } from '../chatgpt-plan/connection.ts';
import { loadModelCatalog, resolveActiveCatalogRoute } from '../model-catalog/index.ts';
import { getOpenAiSubscriptionAuthorizationStatus } from '../openai-subscription/device-auth.ts';
import type { ModelRequestFundingSource } from '../usage/model-requests.ts';
import { isGeminiModelId } from './gemini-models.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import {
  modelProviderUnavailable,
  pricedModelRoute,
  type ModelProviderUnavailableReason,
} from './model-policy.ts';
import { resolveOpenAiAuthMethod } from './openai-auth.ts';
import { installationFunding } from './platform-funding.ts';
import { listInstallationModelProviders, type ProviderKeySource } from './provider-keys.ts';
import { getWorkersAiEnabled } from './provider-models.ts';
import type { RuntimeModelProvider } from './providers.ts';
import type { SettingsStore } from './settings-store.ts';
import { isCloudflareTarget, type PlatformEnv } from './state-backend.ts';

export const PLATFORM_NOT_OFFERED_TEXT = "Not available on Chickpea's models. Choose another model.";

export type ModelUnavailable =
  | { unavailable: 'model_unsupported'; message: string }
  | { unavailable: ModelProviderUnavailableReason };

/** Why one model cannot serve a turn now, or nothing when it can. */
export type ModelReadiness = (modelId: string, purpose?: 'practice') => Promise<ModelUnavailable | undefined>;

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
  /** A picker can share its read. Null rules out Claude if the read failed. */
  anthropicSelection?: import('./model-routing.ts').ModelConnection | null;
}): Promise<ModelReadiness> {
  const { settings, env } = input;
  await loadModelCatalog(settings, env);
  // Start alongside the provider reads. Subscription routes use their own
  // bounded funding decision and never wait on this fallback.
  const funding = input.funding ?? installationFunding(env);
  if (funding instanceof Promise) void funding.catch(() => {});
  const [openAiAuthMethod, workersAiEnabled, openAiSubscription, runtimeProviders] = await Promise.all([
    resolveOpenAiAuthMethod(settings),
    getWorkersAiEnabled(settings),
    chatSubscriptionStatus(settings, env),
    input.runtimeProviders ?? listInstallationModelProviders(env, settings),
  ]);
  const provider = { runtimeProviders, platformEnv: env, openAiAuthMethod, workersAiEnabled, openAiSubscription };
  // On Cloudflare the subscription status is the plan's, which lists the plan's models.
  const planModels = isCloudflareTarget() && 'models' in openAiSubscription
    ? openAiSubscription.models
    : undefined;
  const { workspaceVendor, resolveModelRoute, workerSelection, readSelection } = await import('./model-routing.ts');
  const selections = new Map<string, ReturnType<typeof workerSelection>>();
  return async (modelId, purpose) => {
    const vendor = modelId.split('/')[0]!;
    if (vendor === 'anthropic' && input.anthropicSelection === null) return { unavailable: 'credential_missing' };
    if (workspaceVendor(vendor)) {
      let read = selections.get(vendor);
      if (!read) {
        const selected = vendor === 'anthropic' && input.anthropicSelection
          ? Promise.resolve(input.anthropicSelection) : workerSelection(vendor, env, settings);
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
        view.method === 'subscription' ? undefined : await funding, purpose ? undefined : 'choice');
      if (!route) return { unavailable: 'credential_missing' };
      if (route.harness !== 'standard') return undefined;
    }
    const message = await activeCatalogCompatibilityError(modelId, openAiAuthMethod, settings, env, planModels);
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
  openAiAuthMethod: 'api_key' | 'subscription';
  workersAiEnabled: boolean;
  openAiSubscription: Awaited<ReturnType<typeof chatSubscriptionStatus>>;
}): boolean {
  const provider = input.runtimeProviders.find(({ id }) => id === providerId);
  const workersAiReady = providerId !== 'cloudflare' ||
    (input.workersAiEnabled && workersAiStatus(input.platformEnv) !== 'missing');
  const providerReady = providerId === 'openai' && input.openAiAuthMethod === 'subscription'
    ? openAiSubscriptionIsReady(input.openAiSubscription)
    : Boolean(provider?.configured);
  return providerReady && workersAiReady;
}

export async function activeCatalogCompatibilityError(
  model: string | null | undefined,
  method: 'api_key' | 'subscription',
  store: SettingsStore, env?: PlatformEnv,
  /** The ChatGPT plan's models, when the caller already read them for this request. */
  knownPlanModels?: ReadonlyArray<{ id: string }>,
): Promise<string | undefined> {
  if (!model) return undefined;
  if (model.startsWith('openai/') && method === 'subscription' && isCloudflareTarget()) {
    const planModels = knownPlanModels ?? (await planStatus(planDependencies(env, store))).models;
    return planModels.some(item => `openai/${item.id}` === model) ? undefined : 'Choose a model available to the connected ChatGPT account.';
  }
  if (model.startsWith('openai/')) {
    const lane = method === 'subscription' ? 'openai_subscription' : 'openai_api_key';
    if (resolveActiveCatalogRoute(model, lane, env)) return undefined;
    return method === 'subscription'
      ? 'The selected ChatGPT subscription does not support this OpenAI model.'
      : 'The active OpenAI API-key catalog does not support this model.';
  }
  if (model.startsWith('anthropic/') &&
      !resolveActiveCatalogRoute(model, 'anthropic_api_key', env)) {
    return 'The active Anthropic API-key catalog does not support this model.';
  }
  if (model.startsWith('google/') && !isGeminiModelId(model.slice('google/'.length))) {
    return GEMINI_UNSUPPORTED_TEXT;
  }
  return undefined;
}

const GEMINI_UNSUPPORTED_TEXT =
  'Chickpea does not offer this Gemini model. Choose Gemini 4 Argon, Gemini 3.8 Flash, or Gemini 3.5 Flash-Lite.';

export async function chatSubscriptionStatus(store: SettingsStore, env?: PlatformEnv) {
  return isCloudflareTarget() ? planStatus(planDependencies(env, store)) : getOpenAiSubscriptionAuthorizationStatus(store);
}

export function openAiSubscriptionIsReady(
  status: Awaited<ReturnType<typeof chatSubscriptionStatus>>,
): boolean {
  return status.state === 'connected' ||
    status.state === 'account_change_confirmation_required' ||
    (status.state === 'authorizing' && 'accountFingerprint' in status && Boolean(status.accountFingerprint));
}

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
