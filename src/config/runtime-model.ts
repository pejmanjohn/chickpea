import { pins } from '../sandbox/native/engine-routes.ts';
import { isCloudflareTarget } from './runtime-target.ts';
import { planDependencies } from '../chatgpt-plan/connection.ts';
import { bindChatgptPlanProvider, CHATGPT_PLAN_PROVIDER, registerChatgptPlanModel } from '../chatgpt-plan/provider.ts';
import { createHash } from 'node:crypto';

import { resolveOpenAiAuthMethod } from './openai-auth.ts';
import {
  RuntimeModelReadinessError,
  providerSetupRequired,
  requireNoDeploymentModelKeys,
} from './installation-model-access.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { providerPrefix } from './model-access.ts';
import { installationFunding, platformFundsProvider } from './platform-funding.ts';
import { isProviderKeyId, type ProviderKeyId } from './provider-key-ids.ts';
import { resolveProviderApiKey } from './provider-keys.ts';
import type { SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';
import {
  bindOpenAiSubscriptionProvider,
  isOpenAiSubscriptionProviderId,
  openAiSubscriptionModelSpecifier,
  registerCapturedOpenAiSubscriptionProvider,
} from '../openai-subscription/provider.ts';
import { OpenAiSubscriptionError } from '../openai-subscription/errors.ts';
import { requireOpenAiSubscriptionAvailable } from '../openai-subscription/availability.ts';
import {
  canonicalCompatibilityModel,
  isInternalCompatibilityProvider,
  registerCapturedModelCompatibilityProvider,
} from '../model-compat/provider.ts';
import { resolveApiKeyModelSpecifier } from '../model-compat/routing.ts';
import {
  activeModelCatalogSnapshot,
  loadModelCatalog,
  materializeCatalogModel,
  resolveActiveCatalogRoute,
  type ModelCatalogLoadResult,
} from '../model-catalog/index.ts';
import { revisionedAlias } from '../model-catalog/provider-alias.ts';
import type {
  CompiledModelProfileId,
  ModelAuthLane,
  ModelCatalogEntry,
} from '../model-catalog/types.ts';
import type { ModelCredentialAttribution } from './types.ts';
import type { RunExecutionRouteInput } from '../work/types.ts';
import {
  ensureOpenRouterRuntimeModel,
  freezeOpenRouterRuntimeModelRoute,
  frozenOpenRouterRuntimeModel,
  registerFrozenOpenRouterRuntimeModelRoute,
  type FrozenOpenRouterLiveModelRoute,
} from './openrouter-runtime-model.ts';
import {
  ProviderModelsUnavailableError,
  ProviderUnreachableError,
} from './provider-models.ts';

export type { FrozenOpenRouterLiveModelRoute };
export { RuntimeModelReadinessError };

export type ProviderAuthRoute = 'openai_api_key' | 'openai_subscription';

export interface ResolvedRuntimeModel {
  /** Internal Flue model specifier. Never persist it as profile configuration. */
  model: string;
  /** Safe billing-lane fact for traces and product audit state. */
  providerAuthRoute?: ProviderAuthRoute;
}

/** Safe model-route facts carried across the Flue creation boundary. */
export type FrozenRuntimeModelRoute =
  | FrozenHostedCatalogModelRoute
  | FrozenOpenRouterLiveModelRoute
  | { source: 'chatgpt_plan' }
  | { source: 'native_engine'; engine: keyof typeof pins };

export interface FrozenHostedCatalogModelRoute {
  source: 'hosted_catalog';
  revision: number;
  sha256: string;
  lane: ModelAuthLane;
  profile: CompiledModelProfileId;
  displayName?: string;
  contextWindow?: number;
  maxTokens?: number;
}

export type SafeRuntimeModelRouteEvidence = Omit<
  RunExecutionRouteInput,
  'executionId' | 'recordedAt'
>;

/**
 * Resolve only the installation-owned OpenAI billing authority. This shares
 * the exact authority reader used by `resolveRuntimeModel`; it does not bind a
 * provider, touch either credential lane, or manufacture an alternate model
 * resolver.
 */
export async function resolveProviderAuthRoute(
  canonicalModel: string,
  settings: SettingsStore,
): Promise<ProviderAuthRoute | undefined> {
  if (providerPrefix(canonicalModel) !== 'openai') return undefined;
  return (await resolveOpenAiAuthMethod(settings)) === 'api_key'
    ? 'openai_api_key'
    : 'openai_subscription';
}

/** Build a secret-free immutable route projection from `env`'s installation's active catalog. */
export function safeRuntimeModelRouteEvidence(
  canonicalModel: string,
  providerAuthRoute: ProviderAuthRoute | undefined,
  credential?: ModelCredentialAttribution,
  env?: PlatformEnv,
): SafeRuntimeModelRouteEvidence {
  const lane = providerAuthRoute ?? (
    providerPrefix(canonicalModel) === 'anthropic' ? 'anthropic_api_key' : undefined
  );
  const route = lane ? resolveActiveCatalogRoute(canonicalModel, lane, env) : undefined;
  const snapshot = activeModelCatalogSnapshot(env);
  const entry = lane
    ? snapshot.entries.find((candidate) => candidate.id === canonicalModel)
    : undefined;
  const compiledProfile = lane && entry ? entry.lanes[lane] : undefined;
  return {
    ...(providerAuthRoute ? { providerAuthRoute } : {}),
    ...(route && compiledProfile
      ? {
          catalogSource: route.snapshot.source,
          catalogRevision: String(route.snapshot.revision),
          catalogDigest: /^[a-f0-9]{64}$/.test(route.snapshot.sha256)
            ? route.snapshot.sha256
            : createHash('sha256').update(route.snapshot.sha256).digest('hex'),
          compiledProfile,
        }
      : {}),
    ...(credential
      ? {
          modelCredentialRef: credential.credentialRefId,
          modelCredentialVersion: credential.version,
        }
      : {}),
  };
}

/**
 * Freeze only code-reviewed catalog inputs needed to recreate a hosted alias
 * in a cold isolate, from `env`'s installation's active catalog.
 */
export function freezeRuntimeModelRoute(
  canonicalModel: string,
  providerAuthRoute: ProviderAuthRoute | undefined,
  env?: PlatformEnv,
): FrozenRuntimeModelRoute | undefined {
  if (providerPrefix(canonicalModel) === 'openrouter') {
    return freezeOpenRouterRuntimeModelRoute(canonicalModel);
  }
  if (isCloudflareTarget() && providerPrefix(canonicalModel) === 'openai' && providerAuthRoute === 'openai_subscription') return { source: 'chatgpt_plan' };
  const lane = authLaneForCanonicalModel(canonicalModel, providerAuthRoute);
  if (!lane) return undefined;
  const route = resolveActiveCatalogRoute(canonicalModel, lane, env);
  if (!route || route.source !== 'catalog' || route.snapshot.source !== 'hosted') return undefined;
  const entry = route.snapshot.entries.find((candidate) => candidate.id === canonicalModel);
  const profile = entry?.lanes[lane];
  if (!entry || !profile) throw new Error('Hosted runtime model route is incomplete.');
  return {
    source: 'hosted_catalog',
    revision: route.snapshot.revision,
    sha256: route.snapshot.sha256,
    lane,
    profile,
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.maxTokens ? { maxTokens: entry.maxTokens } : {}),
  };
}

/** Validate and synchronously register one frozen hosted alias before useModel(). */
export function registerFrozenRuntimeModelRoute(
  canonicalModel: string,
  runtimeModel: string,
  route: FrozenRuntimeModelRoute | undefined,
): void {
  if (!route) return;
  if (route.source === 'chatgpt_plan' || route.source === 'native_engine') return validateFrozenRuntimeModelRoute(canonicalModel, runtimeModel, route);
  if (route.source === 'openrouter_live_catalog') {
    registerFrozenOpenRouterRuntimeModelRoute(canonicalModel, runtimeModel, route);
    return;
  }
  const { model, aliases } = materializeFrozenRuntimeModelRoute(
    canonicalModel,
    runtimeModel,
    route,
  );
  if (route.lane === 'openai_subscription') {
    registerCapturedOpenAiSubscriptionProvider({
      revision: route.revision,
      sha256: route.sha256,
      models: [model],
    });
    return;
  }
  const provider = route.lane === 'openai_api_key' ? 'openai' : 'anthropic';
  const registered = registerCapturedModelCompatibilityProvider({
    provider,
    revision: route.revision,
    sha256: route.sha256,
    models: [model],
  });
  if (registered?.providerId !== aliases.providerId) {
    throw new Error('Frozen compatibility model route could not be registered.');
  }
}

/**
 * The part of a frozen route that addresses a Flue incarnation. OpenRouter's
 * live metadata (prices, limits, names) changes on its own; hashing it would
 * rotate every thread on that model to a new incarnation. A continuing
 * instance keeps rendering the route frozen on its first turn.
 */
export function frozenRuntimeModelRouteIdentity(
  route: FrozenRuntimeModelRoute,
): FrozenRuntimeModelRoute | { source: 'openrouter_live_catalog' } {
  return route.source === 'openrouter_live_catalog' ? { source: route.source } : route;
}

export function validateFrozenRuntimeModelRoute(
  canonicalModel: string,
  runtimeModel: string,
  route: FrozenRuntimeModelRoute | undefined,
): void {
  if (!route) return;
  if (route.source === 'chatgpt_plan') {
    if (!canonicalModel.startsWith('openai/') || runtimeModel !== `${CHATGPT_PLAN_PROVIDER}/${canonicalModel.slice(7)}`) throw new Error('ChatGPT model route does not match.');
    registerChatgptPlanModel(canonicalModel.slice(7));
    return;
  }
  if (route.source === 'openrouter_live_catalog') {
    frozenOpenRouterRuntimeModel(canonicalModel, runtimeModel, route);
    return;
  }
  if (route.source === 'native_engine') {
    if (!pins[route.engine].pattern.test(canonicalModel) || runtimeModel !== `${route.engine}/${canonicalModel.split('/')[1]}`) throw new Error('Engine model route does not match.');
    return;
  }
  materializeFrozenRuntimeModelRoute(canonicalModel, runtimeModel, route);
}

function materializeFrozenRuntimeModelRoute(
  canonicalModel: string,
  runtimeModel: string,
  route: FrozenHostedCatalogModelRoute,
) {
  const entry: ModelCatalogEntry = {
    id: canonicalModel as ModelCatalogEntry['id'],
    lanes: { [route.lane]: route.profile },
    ...(route.displayName ? { displayName: route.displayName } : {}),
    ...(route.contextWindow ? { contextWindow: route.contextWindow } : {}),
    ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}),
  };
  const model = materializeCatalogModel(entry, route.lane);
  const family = route.lane === 'openai_subscription'
    ? 'openaiSubscription'
    : route.lane === 'openai_api_key'
      ? 'openaiPlatform'
      : 'anthropic';
  const aliases = revisionedAlias(family, route.revision, route.sha256);
  if (runtimeModel !== `${aliases.providerId}/${model.id}`) {
    throw new Error('Frozen runtime model route does not match its internal specifier.');
  }
  return { model, aliases };
}

interface RuntimeModelDependencies {
  settings: SettingsStore;
  env?: PlatformEnv;
  resolveOpenAiAuthorization?: typeof resolveOpenAiAuthMethod;
  /**
   * The readiness of the selected key-backed provider. It binds nothing: the
   * key reaches a model call only through the run's model access.
   */
  requireProviderKey?: (
    id: ProviderKeyId,
    env: PlatformEnv | undefined,
    settings: SettingsStore,
  ) => Promise<void>;
  bindSubscription?: typeof bindOpenAiSubscriptionProvider;
  loadCatalog?: (settings: SettingsStore, env?: PlatformEnv) => Promise<ModelCatalogLoadResult>;
  resolveProviderKey?: typeof resolveProviderApiKey;
}

/**
 * Resolve the one billing lane immediately before Flue constructs an Agent.
 * Subscription selection never reads the Platform API key; any subscription
 * failure escapes directly and cannot cross lanes. A deployment serving many
 * installations offers only the customer-keyed lanes.
 */
export async function resolveRuntimeModel(
  _agentId: string,
  canonicalModel: string,
  dependencies: RuntimeModelDependencies,
): Promise<ResolvedRuntimeModel> {
  const providerId = providerPrefix(canonicalModel);
  if (providerId === CHATGPT_PLAN_PROVIDER || isOpenAiSubscriptionProviderId(providerId)) {
    throw new OpenAiSubscriptionError('unsupported_model');
  }
  if (isInternalCompatibilityProvider(providerId)) {
    throw new Error('Internal model providers cannot be selected in profiles.');
  }
  const hosted = deploymentServesManyInstallations(dependencies.env);
  if (hosted) {
    requireNoDeploymentModelKeys(dependencies.env);
    if (!isProviderKeyId(providerId)) throw providerNotOffered(providerId);
  }
  const openAiAuthorization = providerId === 'openai'
    ? await (dependencies.resolveOpenAiAuthorization ?? resolveOpenAiAuthMethod)(
        dependencies.settings,
      )
    : undefined;
  if (openAiAuthorization === 'subscription' && hosted) throw providerNotOffered('openai-subscription');
  if (openAiAuthorization === 'subscription' && isCloudflareTarget()) {
    const modelId = canonicalModel.slice('openai/'.length);
    await bindChatgptPlanProvider(planDependencies(dependencies.env, dependencies.settings), modelId);
    return { model: `${CHATGPT_PLAN_PROVIDER}/${modelId}`, providerAuthRoute: 'openai_subscription' };
  }
  if (openAiAuthorization === 'subscription') {
    // This target check precedes catalog refresh and credential binding so a
    // stored Node selection cannot cause Cloudflare auth or model egress.
    requireOpenAiSubscriptionAvailable();
  }
  const keyProvider: ProviderKeyId | undefined = providerId === 'openai'
    ? ((openAiAuthorization ?? 'api_key') === 'api_key' ? 'openai' : undefined)
    : isProviderKeyId(providerId) ? providerId : undefined;
  const catalog = (dependencies.loadCatalog ?? loadModelCatalog)(dependencies.settings, dependencies.env);
  const key = keyProvider ? requireProviderKey(keyProvider, dependencies) : undefined;
  key?.catch(() => undefined);
  await catalog;
  if (providerId === 'anthropic') {
    const model = resolveApiKeyModelSpecifier(canonicalModel, 'anthropic', dependencies.env);
    await key;
    return { model };
  }
  if (providerId !== 'openai') {
    if (key) {
      await key;
      if (providerId === 'openrouter' && !dependencies.requireProviderKey) {
        let available: boolean;
        try {
          available = await ensureOpenRouterRuntimeModel(
            canonicalModel,
            dependencies.env,
            dependencies.settings,
          );
        } catch (error) {
          if (
            error instanceof ProviderModelsUnavailableError ||
            error instanceof ProviderUnreachableError
          ) {
            throw new RuntimeModelReadinessError(
              'provider_setup_required',
              'openrouter',
              'OpenRouter model availability could not be refreshed. Try again.',
              true,
            );
          }
          throw error;
        }
        if (!available) {
          throw new RuntimeModelReadinessError(
            'unsupported',
            'openrouter',
            `OpenRouter no longer lists ${canonicalModel.slice('openrouter/'.length)}.`,
          );
        }
      }
    }
    return { model: canonicalModel };
  }

  const authorization = openAiAuthorization ?? 'api_key';
  if (authorization === 'api_key') {
    const model = resolveApiKeyModelSpecifier(canonicalModel, 'openai', dependencies.env);
    await key;
    return { model, providerAuthRoute: 'openai_api_key' };
  }

  // Reject malformed model ids before touching credentials. The provider then
  // validates safe ids against the account-scoped cached or live catalog.
  const modelId = canonicalModel.slice('openai/'.length);
  const route = resolveActiveCatalogRoute(canonicalModel, 'openai_subscription', dependencies.env);
  if (!route) throw new OpenAiSubscriptionError('unsupported_model');
  const internalModel = openAiSubscriptionModelSpecifier(modelId, route);
  await (dependencies.bindSubscription ?? bindOpenAiSubscriptionProvider)({
    settings: dependencies.settings,
    modelId,
    route,
  });
  return {
    model: internalModel,
    providerAuthRoute: 'openai_subscription',
  };
}

export function canonicalRuntimeModel(model: string): string {
  const separator = model.indexOf('/');
  const providerId = separator > 0 ? model.slice(0, separator) : model;
  const canonical = providerId === CHATGPT_PLAN_PROVIDER || isOpenAiSubscriptionProviderId(providerId)
    ? `openai/${model.slice(separator + 1)}`
    : model;
  return canonicalCompatibilityModel(canonical);
}

function authLaneForCanonicalModel(
  canonicalModel: string,
  providerAuthRoute: ProviderAuthRoute | undefined,
): ModelAuthLane | undefined {
  const provider = providerPrefix(canonicalModel);
  if (provider === 'anthropic') return 'anthropic_api_key';
  if (provider !== 'openai') return undefined;
  return providerAuthRoute === 'openai_subscription'
    ? 'openai_subscription'
    : 'openai_api_key';
}

async function requireProviderKey(
  providerId: ProviderKeyId,
  dependencies: RuntimeModelDependencies,
): Promise<void> {
  // Chickpea's own key serves a platform-funded installation's requests.
  if (await installationFunding(dependencies.env) === 'platform') {
    if (platformFundsProvider(providerId)) return;
    throw new RuntimeModelReadinessError(
      'unsupported',
      providerId,
      `Model provider ${providerId} is not offered on Chickpea's models (funding_not_offered).`,
    );
  }
  if (dependencies.requireProviderKey) {
    await dependencies.requireProviderKey(providerId, dependencies.env, dependencies.settings);
    return;
  }
  // The installation's own key sources, in the resolver's order, without
  // probing the vendor or invoking a model.
  const key = await (dependencies.resolveProviderKey ?? resolveProviderApiKey)(
    providerId,
    dependencies.env,
    dependencies.settings,
  );
  if (!key.apiKey) throw providerSetupRequired(providerId);
}

function providerNotOffered(providerId: string): RuntimeModelReadinessError {
  return new RuntimeModelReadinessError(
    'unsupported',
    providerId,
    `Model provider ${providerId} is not offered on a deployment serving many installations.`,
  );
}
