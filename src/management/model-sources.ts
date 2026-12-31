import {
  availableRoleModels,
  chatModelPickerProviders,
  modelRoleChoiceError,
  PLATFORM_MODELS_SOURCE,
  uniqueStrings,
  workspaceModelChoiceRefusal,
  type ChatModelPickerProvider,
} from '../config/model-choices.ts';
import { workspaceGoogleChatModels } from '../slack/workspace-turn-host.ts';
import { resolveModelEfforts } from '../config/model-effort-capability.ts';
import { resolveModelReadiness } from '../config/model-readiness.ts';
import { engineBound, engineEnrolled, subscriptionEngines, workspaceSubscriptionEnabled } from '../config/installation-admission.ts';
import { modelSelection } from '../config/workspace-connection-record.ts';
import { subscriptionFunding } from '../config/platform-funding.ts';
import { workerSelection, workspaceVendor, type Vendor } from '../config/model-routing.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { isProviderKeyId, PROVIDER_KEY_IDS } from '../config/provider-key-ids.ts';
import { listInstallationModelProviders } from '../config/provider-keys.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { loadModelCatalog } from '../model-catalog/index.ts';
import type {
  ManagementModelAccess,
  ManagementModelProviderId,
  ManagementModelSources,
} from './types.ts';

/**
 * Admin's model pickers, provider readiness and choice checks, read for
 * workspace management so both apply one set of rules.
 */
export function createManagementModelSources(input: {
  env: PlatformEnv | undefined;
  settings: SettingsStore;
}): ManagementModelSources {
  const { env, settings } = input;
  return {
    async availability() {
      await loadModelCatalog(settings, env);
      const runtimeProviders = await listInstallationModelProviders(env, settings);
      const read = (vendor: Vendor) => workerSelection(vendor, env, settings).catch(async () => {
        // A cold cache cannot distinguish an enrolled workspace from one
        // using the ordinary catalog. This fallback is only for the picker.
        await workspaceSubscriptionEnabled(env, vendor);
        return engineEnrolled(env, { engine: subscriptionEngines[vendor] }) ? null : modelSelection(vendor, undefined, undefined);
      });
      const selections = deploymentServesManyInstallations(env) && engineBound(env)
        ? { anthropic: await read('anthropic'), openai: await read('openai') } : undefined;
      const subscribed = (id: string) => workspaceVendor(id) && selections?.[id]?.method === 'subscription';
      // Bound the other lists in this response too. Subscription readiness
      // always requires its own strict decision, independent of this fallback.
      const funding = (subscribed('anthropic') || subscribed('openai')) && env ? await subscriptionFunding(env) ?? 'customer' : undefined;
      const googleChat = workspaceGoogleChatModels(env);
      const picker = { settings, env, runtimeProviders, googleChat, ...(funding && { funding }), ...(selections && { selections }) };
      const [providers, image] = await Promise.all([
        chatModelPickerProviders(picker),
        availableRoleModels('image', settings, env, funding),
      ]);
      // Admin's picker leaves out the REST Workers AI provider and refuses a
      // model the active catalog or its provider cannot serve.
      const candidates = uniqueStrings(providers
        .filter(({ id, configured }) => (configured || subscribed(id)) && id !== 'cloudflare-workers-ai')
        .flatMap(({ suggestions }) => suggestions));
      const unavailable = await resolveModelReadiness(picker);
      const method = (id: Vendor) => providers.find(p => p.id === id)?.source === 'workspace_subscription'
        ? 'subscription' as const : 'api_key' as const;
      const ready = await Promise.all(candidates.map(async (id) => !(await unavailable(id))));
      // Use the same selection as the catalog, without another read per model.
      const effortLookup = { settings, env, googleChat, catalogLoaded: true, methods: { openai: method('openai'), anthropic: method('anthropic') } } as const;
      const chat = await Promise.all(candidates.filter((_, index) => ready[index]).map(async (id) => ({
        id,
        efforts: await resolveModelEfforts(id, effortLookup),
      })));
      const access = new Map<ManagementModelProviderId, ManagementModelAccess>();
      for (const provider of providers) {
        const id = managementProviderId(provider.id);
        if (id && workspaceVendor(id) && selections?.[id] === null) continue;
        if (id && (subscribed(id) || id === 'anthropic' && provider.source === 'workspace_subscription')) {
          // A saved key can still look configured when the selected subscription cannot serve a model.
          if (chat.some(model => model.id.startsWith(id + '/'))) access.set(id, id === 'openai' ? 'chatgpt_plan' : 'claude_subscription');
        } else if (id && provider.configured) {
          access.set(id, providerAccess(id, provider));
        }
      }
      // A deployment serving many offers its installations no Workers AI.
      const offered: ManagementModelProviderId[] = deploymentServesManyInstallations(env)
        ? [...PROVIDER_KEY_IDS]
        : [...PROVIDER_KEY_IDS, 'workers-ai'];
      return {
        catalog: { chat, image: image.map(({ id, name }) => ({ id, name })) },
        providers: offered.map((id) => {
          const via = access.get(id);
          return via ? { id, access: via } : { id };
        }),
      };
    },
    async workspaceModelRefusal({ role, model, effort, currentModel }) {
      return workspaceModelChoiceRefusal({
        role,
        modelId: model,
        currentModel,
        effort,
        settings,
        env,
        runtimeProviders: await listInstallationModelProviders(env, settings),
      });
    },
    agentImageModelRefusal: (model) => modelRoleChoiceError({
      settingsStore: settings,
      ...(env ? { platformEnv: env } : {}),
      role: 'image',
      modelId: model,
    }),
  };
}

function managementProviderId(pickerId: string): ManagementModelProviderId | undefined {
  if (pickerId === 'cloudflare' || pickerId === 'cloudflare-workers-ai') return 'workers-ai';
  return isProviderKeyId(pickerId) ? pickerId : undefined;
}

function providerAccess(
  id: ManagementModelProviderId,
  provider: ChatModelPickerProvider,
): ManagementModelAccess {
  if (provider.source === PLATFORM_MODELS_SOURCE) return 'platform';
  if (id === 'workers-ai') return 'workers_ai';
  if (id === 'google' && provider.source === 'workspace_subscription') return 'antigravity_subscription';
  return id === 'openai' && provider.source === 'workspace_subscription' ? 'chatgpt_plan' : 'api_key';
}
