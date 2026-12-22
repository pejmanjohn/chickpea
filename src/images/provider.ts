import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { ModelConnection } from '../config/model-routing.ts';
import { engineBound, InstallationNotAdmittedError } from '../config/installation-admission.ts';
import { installationModelAccessGrant, RuntimeModelReadinessError } from '../config/installation-model-access.ts';
import { ModelAccessError, sendImageRequest, type ModelAccessGrant } from '../config/model-access.ts';
import { ModelCredentialRevisionError } from '../config/model-credential-refs.ts';
import { modelProviderUnavailable, pricedModelRoute } from '../config/model-policy.ts';
import {
  CreditsExhaustedError,
  DailyLimitError,
  installationFunding,
  PlatformFundingUnavailableError,
} from '../config/platform-funding.ts';
import { describeProviderKeySources } from '../config/provider-keys.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { findImageModel, WORKSPACE_PICTURE_ID, type ImageModelProfile } from '../model-catalog/image-profiles.ts';
import { openAiSubscriptionAvailable } from '../openai-subscription/availability.ts';
import { getOpenAiSubscriptionAuthorizationStatus } from '../openai-subscription/device-auth.ts';
import { OpenAiSubscriptionError } from '../openai-subscription/errors.ts';
import { createOpenAiSubscriptionImagesClient } from '../openai-subscription/images-client.ts';
import {
  createOpenAiImagesClient,
  type ImageCallResult,
  type ImageRequestSender,
  type OpenAiImagesClient,
} from './openai-images-client.ts';

export type ImageProviderResolution =
  | { ok: true; profile: ImageModelProfile; client: OpenAiImagesClient }
  | { ok: false; reason: 'unsupported' | 'unknown-model' | 'misconfigured'; detail: string };

export interface ImageProviderOptions {
  pictureSubject?: () => import('../config/engine-authority.ts').PictureAuthority['subject'] | undefined;
  toolSelections?: import('../config/model-route-record.ts').FrozenToolSelections | undefined;
  /** Test seam; production callers take the catalog endpoint and global fetch. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function pictureCompanion(env?: PlatformEnv): env is PlatformEnv {
  return isCloudflareTarget() && !deploymentServesManyInstallations(env) && engineBound(env);
}

export async function usablePictureSubscription(view: ModelConnection, env: PlatformEnv) {
  return !deploymentServesManyInstallations(env) && view.vendor === 'openai' && view.method === 'subscription' && view.usable && !!view.revision &&
    !!view.installationId && !!view.workspaceId && !!view.generation && !!view.accessRevision &&
    view.ref === 'workspace_subscription.openai.access' && view.endpointPolicyId === 'openai.subscription.v1' &&
    !!view.expiresAt && view.expiresAt > Date.now() &&
    (await import('../config/model-routing.ts')).routeFor('openai', 'workspace-subscription', env)?.harness === 'codex';
}

// A picker pass must not combine both methods if the selection changes mid-read.
export async function pictureSelection(env?: PlatformEnv): Promise<ModelConnection | null | undefined> {
  if (!pictureCompanion(env)) return undefined;
  try { return await (await import('../config/model-routing.ts')).workerSelection('openai', env); }
  catch { return null; }
}

/** Read-only readiness for one concrete profile; it never decrypts a bearer. */
export async function imageModelProfileReady(
  profile: ImageModelProfile,
  env?: PlatformEnv,
  store?: SettingsStore,
  funding?: 'customer' | 'platform',
  selection?: ModelConnection | null,
): Promise<boolean> {
  if (pictureCompanion(env)) {
    const view = selection === undefined ? await pictureSelection(env) : selection;
    if (!view) return false;
    if (profile.id === WORKSPACE_PICTURE_ID) return usablePictureSubscription(view, env);
    if (view.method !== 'api_key' || !view.usable) return false;
  }
  if (profile.authMethod === 'subscription') {
    if (profile.id === WORKSPACE_PICTURE_ID || !openAiSubscriptionAvailable() || !store) return false;
    return (await getOpenAiSubscriptionAuthorizationStatus(store)).state === 'connected';
  }
  const unavailable = await modelProviderUnavailable(
    pricedModelRoute(profile.id, 'image_tokens'),
    async () => (await describeProviderKeySources(env, store))[profile.provider] !== 'missing',
    funding ?? installationFunding(env),
  );
  return unavailable === undefined;
}

/**
 * Maps a catalog image model id to a client bound to the workspace credential.
 * OpenAI is the only adapter in v1; every other provider resolves to a typed
 * `unsupported` result rather than an adapter error at call time.
 */
export async function resolveImageProvider(
  modelId: string,
  env?: PlatformEnv,
  store?: SettingsStore,
  options: ImageProviderOptions = {},
): Promise<ImageProviderResolution> {
  const providerId = modelId.split('/')[0] ?? '';
  if (providerId !== 'openai') {
    return { ok: false, reason: 'unsupported', detail: 'unsupported_image_provider' };
  }
  const profile = findImageModel(modelId);
  if (!profile) {
    return { ok: false, reason: 'unknown-model', detail: 'unknown_image_model' };
  }
  const workspace = profile.id === WORKSPACE_PICTURE_ID;
  if (!workspace && profile.authMethod === 'subscription' && !openAiSubscriptionAvailable()) {
    return { ok: false, reason: 'misconfigured', detail: 'unsupported_runtime' };
  }
  const { resolveModelRoute, stateModelRoute, toolModelRoute, workerSelection } = await import('../config/model-routing.ts');
  const selections = options.toolSelections;
  const missing = { ok: false, reason: 'misconfigured', detail: 'missing_api_key' } as const;
  let route;
  // A workspace picture pin must never fall through to a key or the older client.
  if (workspace && (selections?.openai || !pictureCompanion(env))) return missing;
  if ((workspace || profile.authMethod === 'api_key') && !selections?.openai && pictureCompanion(env)) {
    // A null frozen choice denies keys. Only a fresh affirmative subscription
    // read and the state owner's per-request grant can authorize a picture.
    let view: ModelConnection;
    try { view = await workerSelection('openai', env); }
    catch (error) {
      if (selections) return missing;
      throw error;
    }
    if (view.method === 'subscription') {
      if (!await usablePictureSubscription(view, env)) return missing;
      const subject = options.pictureSubject?.();
      if (!subject) return missing;
      const { workspacePictureClient } = await import('./workspace-picture.ts');
      const client = workspacePictureClient(profile, env, view, subject);
      return { ok: true, profile: client.profile, client };
    }
    if (workspace || selections) return missing;
    route = await resolveModelRoute(modelId, { getModelConnection: async () => view }, env);
  } else {
    route = selections && profile.authMethod === 'api_key' ? await toolModelRoute(providerId, selections, env) : await stateModelRoute(modelId, env);
  }
  if (route?.harness !== 'standard') return { ok: false, reason: 'misconfigured', detail: 'missing_api_key' };
  if (profile.authMethod === 'subscription') {
    if (!store) {
      return { ok: false, reason: 'misconfigured', detail: 'subscription_not_connected' };
    }
    const status = await getOpenAiSubscriptionAuthorizationStatus(store);
    if (status.state !== 'connected') {
      return { ok: false, reason: 'misconfigured', detail: 'subscription_not_connected' };
    }
    try {
      return {
        ok: true,
        profile,
        client: createOpenAiSubscriptionImagesClient({
          profile,
          settings: store,
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        }),
      };
    } catch (err) {
      return {
        ok: false,
        reason: 'misconfigured',
        detail: err instanceof OpenAiSubscriptionError && err.code === 'unsupported_runtime'
          ? 'unsupported_runtime'
          : 'subscription_not_connected',
      };
    }
  }

  let grant: ModelAccessGrant | undefined;
  try {
    grant = await installationModelAccessGrant('openai', env, 'image-generation', store, route);
  } catch (err) {
    const refused = refusal(err);
    if (refused) return { ok: false, reason: 'misconfigured', detail: refused.detail };
    throw err;
  }
  if (!grant) {
    // No credential, no request: the role resolves as unset upstream and the
    // honesty instruction applies instead of a provider auth failure.
    return { ok: false, reason: 'misconfigured', detail: 'missing_api_key' };
  }
  const request = {
    grant,
    env,
    model: profile.model,
    ...(selections ? { modelRoute: route } : {}),
    defaultBaseUrl: options.baseUrl ?? profile.baseUrl,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
  const send: ImageRequestSender = async (call) => {
    try {
      return await sendImageRequest(request, call);
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
  };
  return { ok: true, profile, client: createOpenAiImagesClient({ profile, send }) };
}

function refusal(err: unknown): Extract<ImageCallResult, { ok: false }> | undefined {
  if (err instanceof ModelAccessError) return { ok: false, reason: 'misconfigured', detail: err.code };
  if (err instanceof ModelCredentialRevisionError) return { ok: false, reason: 'misconfigured', detail: 'credential_changed' };
  if (err instanceof RuntimeModelReadinessError) return { ok: false, reason: 'misconfigured', detail: 'missing_api_key' };
  if (
    err instanceof CreditsExhaustedError ||
    err instanceof DailyLimitError ||
    err instanceof PlatformFundingUnavailableError ||
    err instanceof InstallationNotAdmittedError
  ) return { ok: false, reason: 'unreachable', detail: err.code };
  return undefined;
}
