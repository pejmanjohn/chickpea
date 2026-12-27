import { engineModel, engineRevision } from '../model-catalog/engines.ts';
import { subscriptionEngines } from './installation-admission.ts';
import { workspaceVendor } from './model-route-record.ts';
import type { ConfigStore } from './store.ts';
import { ModelResolutionError } from './errors.ts';
import type { ModelEffort } from './model-effort.ts';
import { registeredPiProvider } from './pi-provider-registry.ts';
import type {
  AgentModelAttribution,
  AgentModelRole,
  CustomAgentConfig,
  NonChatModelRole,
  ResolvedAssignment,
  WorkspaceInstallation,
  WorkspaceModelDefault,
  WorkspaceModelRole,
  WorkspaceRuntimeContract,
} from './types.ts';
import { isProviderKeyId, type ProviderKeyId } from './provider-key-ids.ts';
import { describeProviderKeySources } from './provider-keys.ts';
import type { SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';
import { loadModelCatalog, resolveActiveCatalogRoute } from '../model-catalog/index.ts';
import { findImageModel, WORKSPACE_PICTURE_ID } from '../model-catalog/image-profiles.ts';
import { pictureCompanion, usablePictureSubscription } from '../images/provider.ts';
import type {
  RuntimePlanCodingModelV1,
  RuntimePlanImageCapabilityV3,
} from '../agents/runtime-plan.ts';
import type { FrozenRuntimeModelRoute } from './runtime-model.ts';
import { providerPrefix } from './model-access.ts';
import { installationFunding, platformFundsProvider } from './platform-funding.ts';
import { priceCatalogFor } from '../usage/pricing/catalog.ts';
import type { UsagePriceRate } from '../usage/pricing/types.ts';
import type { ModelRequestFundingSource } from '../usage/model-requests.ts';

// Accepts `model: null` alongside the stored shape so admin PATCH previews
// (where null means "clear the pin") can be checked without re-shaping.
export type ModelResolvableAgent = Pick<CustomAgentConfig, 'id'> & {
  model?: string | null;
  modelEffort?: ModelEffort | null;
};

export function resolveAgentModel(
  agent: ModelResolvableAgent,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (agent.model) {
    return noteResolvedModel(agent.model);
  }
  const fallbackModel = env.SLACK_TAG_MODEL;
  if (fallbackModel) {
    return noteResolvedModel(fallbackModel);
  }
  throw new ModelResolutionError(
    `No model pinned for agent ${agent.id}. Pin a model in /admin (Agents -> Model), ` +
      'or set SLACK_TAG_MODEL for offline/dev unpinned-agent fallback.',
  );
}

interface ResolvedAgentModelPolicy {
  model: string;
  /** The pin's effort, or the Workspace default's when the Agent follows it. */
  effort?: ModelEffort;
  attribution: AgentModelAttribution;
}

interface WorkspaceModelPolicyReader {
  getModelConnection?: ConfigStore['getModelConnection'];
  getWorkspaceInstallation(workspaceId: string): Promise<WorkspaceInstallation | undefined>;
  getWorkspaceModelDefault(workspaceId: string): Promise<WorkspaceModelDefault | undefined>;
}

/** Share a single selection between policy and routing for one assignment. */
export function assignmentModelReader(config: Pick<ConfigStore, 'getWorkspaceInstallation' | 'getWorkspaceModelDefault' | 'getModelConnection'>) {
  let selected: Awaited<ReturnType<ConfigStore['getModelConnection']>> | undefined;
  const getModelConnection: ConfigStore['getModelConnection'] = async (vendor, env) => {
    if (selected?.vendor !== vendor) selected = await config.getModelConnection(vendor, env);
    return selected;
  };
  return {
    getWorkspaceInstallation: (id: string) => config.getWorkspaceInstallation(id),
    getWorkspaceModelDefault: (id: string) => config.getWorkspaceModelDefault(id),
    getModelConnection,
  };
}

/**
 * The installation's stored catalog judges the model, as it does for Admin
 * readiness and the runtime. This isolate may still hold an older revision it
 * activated earlier. `settings` is undefined only when no installation is known.
 */
export async function resolveModelPolicyForAssignment(
  assignment: ResolvedAssignment,
  reader: WorkspaceModelPolicyReader,
  settings: SettingsStore | undefined,
  env: NodeJS.ProcessEnv = process.env,
  knownInstallation?: WorkspaceInstallation,
  platformEnv?: PlatformEnv,
  selections?: ReturnType<ConfigStore['getModelConnections']>,
): Promise<ResolvedAssignment & { model: string; modelAttribution: AgentModelAttribution }> {
  const installation = knownInstallation ??
    await reader.getWorkspaceInstallation(assignment.workspaceId);
  if (!installation) {
    throw new ModelResolutionError('Workspace model policy is unavailable. Repair Slack setup.');
  }
  const chickpeaContract = installation.runtimeContract === 'chickpea-v1';
  const [workspaceDefault] = await Promise.all([
    chickpeaContract ? reader.getWorkspaceModelDefault(assignment.workspaceId) : undefined,
    chickpeaContract && settings ? loadModelCatalog(settings, platformEnv) : undefined,
  ]);
  const vendor = providerPrefix(assignment.agent.model ?? workspaceDefault?.modelId ?? '');
  let subscription = false;
  if (chickpeaContract && workspaceVendor(vendor)) {
    const { readSelection, selectionFailure, workerSelection } = await import('./model-routing.ts');
    const selection = selections ? (await selections)[vendor]
      : reader.getModelConnection ? await readSelection({ getModelConnection: reader.getModelConnection.bind(reader) }, vendor, platformEnv)
      : settings ? await workerSelection(vendor, platformEnv, settings) : undefined;
    if (selections && !selection) throw await selectionFailure(vendor);
    subscription = selection?.method === 'subscription';
  }
  const resolved = resolveAgentModelPolicy({
    subscription,
    agent: assignment.agent,
    runtimeContract: installation.runtimeContract,
    ...(workspaceDefault ? { workspaceDefault } : {}),
    env,
    ...(platformEnv ? { platformEnv } : {}),
  });
  const { effort: _previousEffort, ...unresolved } = assignment;
  return {
    ...unresolved,
    model: resolved.model,
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    modelAttribution: resolved.attribution,
  };
}

/** Resolve the policy source once, before effective configuration is built. */
export function resolveAgentModelPolicy(input: {
  agent: ModelResolvableAgent & Pick<CustomAgentConfig, 'kind'>;
  runtimeContract: WorkspaceRuntimeContract;
  subscription?: boolean;
  workspaceDefault?: WorkspaceModelDefault;
  env?: NodeJS.ProcessEnv;
  /** The trusted env of the installation, whose active catalog checks the model. */
  platformEnv?: PlatformEnv;
}): ResolvedAgentModelPolicy {
  if (input.runtimeContract === 'legacy') {
    const model = resolveAgentModel(input.agent, input.env);
    return {
      model,
      ...pinnedEffort(input.agent),
      attribution: {
        source: input.agent.model ? 'pinned' : 'legacy_environment',
        providerId: providerPrefix(model),
      },
    };
  }

  if (input.agent.kind === 'system' && input.agent.model) {
    throw new ModelResolutionError('Chickpea cannot use a pinned model. Repair Workspace default.');
  }
  if (input.agent.kind === 'user' && input.agent.model) {
    const model = noteResolvedModel(input.agent.model);
    return {
      model,
      ...pinnedEffort(input.agent),
      attribution: {
        source: 'pinned',
        providerId: providerPrefix(model),
        ...catalogRevisionForModel(model, input.platformEnv, input.subscription),
      },
    };
  }

  const workspaceDefault = input.workspaceDefault;
  if (!workspaceDefault?.modelId) {
    throw new ModelResolutionError(
      'Workspace default is not ready. Choose a model in Settings > Model providers.',
      {
        status: 'provider_setup_required',
        providerId: 'workspace_default',
        path: '/admin/settings/providers',
      },
    );
  }
  const model = noteResolvedModel(workspaceDefault.modelId);
  return {
    model,
    ...(workspaceDefault.effort ? { effort: workspaceDefault.effort } : {}),
    attribution: {
      source: 'workspace_default',
      workspaceDefaultRevision: workspaceDefault.revision,
      providerId: providerPrefix(model),
      ...catalogRevisionForModel(model, input.platformEnv, input.subscription),
    },
  };
}

function pinnedEffort(agent: ModelResolvableAgent): Pick<ResolvedAgentModelPolicy, 'effort'> {
  return agent.model && agent.modelEffort ? { effort: agent.modelEffort } : {};
}

// Warn only from registered model metadata. Curated binding models have a
// context window; a provider prefix alone cannot establish that compaction is off.
const warnedUnboundedCloudflareModels = new Set<string>();
function noteResolvedModel(model: string): string {
  if (!model.startsWith('cloudflare/') || warnedUnboundedCloudflareModels.has(model)) return model;
  const provider = registeredPiProvider('cloudflare');
  if (!provider) return model;
  const metadata = provider.getModels().find((candidate) => candidate.id === model.slice('cloudflare/'.length));
  if (metadata && metadata.contextWindow > 0) return model;
  warnedUnboundedCloudflareModels.add(model);
  console.warn(
    `[chickpea] model ${model} has no declared context window in the registered Workers AI ` +
      'binding provider: auto-compaction is disabled and long DM transcripts grow unbounded.',
  );
  return model;
}

function catalogRevisionForModel(
  model: string,
  platformEnv: PlatformEnv | undefined,
  subscription = false,
): Pick<AgentModelAttribution, 'catalogRevision'> | {} {
  const providerId = providerPrefix(model);
  if (!workspaceVendor(providerId)) return {};
  const revision = subscription
    ? engineModel(subscriptionEngines[providerId], model, platformEnv) && engineRevision(platformEnv)
    : resolveActiveCatalogRoute(model, providerId === 'openai' ? 'openai_api_key' : 'anthropic_api_key', platformEnv)?.snapshot.revision;
  if (revision === undefined) {
    throw new ModelResolutionError(
      `Model ${model} is not supported by the active catalog. Choose another Workspace default.`,
      { status: 'unsupported', providerId, path: '/admin/settings/providers' },
    );
  }
  return { catalogRevision: String(revision) };
}

/* -------------------------------------------------------------------------
 * Model roles beyond chat.
 *
 * `resolveAgentModelForRole` mirrors `resolveAgentModelPolicy`: Agent pin,
 * then Workspace role default, else a typed "unset" result the caller turns
 * into the honesty instruction instead of an adapter auth error. The system
 * Agent rejects a pin exactly as it does for chat.
 * ---------------------------------------------------------------------- */

export type ModelRoleUnsetReason = 'role_unset' | 'credential_missing' | 'funding_not_offered';

export type ModelRoleResolution =
  | { modelId: string; providerId: string; source: 'pinned' | 'workspace_default'; effort?: ModelEffort; workspacePicture?: true }
  | { unset: true; reason: ModelRoleUnsetReason };

export interface ModelRoleReader {
  getModelConnections?: import('./store.ts').ConfigStore['getModelConnections'];
  getModelConnection?: import('./store.ts').ConfigStore['getModelConnection'];
  getWorkspaceModelRole(
    workspaceId: string,
    role: NonChatModelRole,
  ): Promise<WorkspaceModelRole | undefined>;
  getAgentModelRole(
    agentId: string,
    role: NonChatModelRole,
  ): Promise<AgentModelRole | undefined>;
}

export interface ResolveAgentModelForRoleInput {
  /** A frozen key stays on its route. Null denies a key. */
  frozenImageKey?: boolean | null | undefined;
  imageSelection?: ModelRoleReader['getModelConnection'];
  role: NonChatModelRole;
  agent: Pick<CustomAgentConfig, 'id'> & Pick<CustomAgentConfig, 'kind'>;
  /** The Agent's own override row, when one exists. */
  agentRole?: Pick<AgentModelRole, 'modelId'>;
  /** The Workspace default for this role, when one exists. */
  workspaceRole?: Pick<WorkspaceModelRole, 'modelId' | 'effort'>;
  env?: PlatformEnv;
  settings?: SettingsStore;
  /** Seam for tests; production reads the same stored/env provider keys. */
  hasProviderCredential?: (providerId: string) => Promise<boolean>;
}

export async function resolveAgentModelForRole(
  input: ResolveAgentModelForRoleInput,
): Promise<ModelRoleResolution> {
  const pinned = input.agentRole?.modelId;
  if (input.agent.kind === 'system' && pinned) {
    throw new ModelResolutionError(
      `Chickpea cannot use a pinned ${input.role} model. Repair Workspace default.`,
    );
  }
  const resolved = input.agent.kind === 'user' && pinned
    ? { modelId: pinned, source: 'pinned' as const }
    : input.workspaceRole?.modelId
      ? {
          modelId: input.workspaceRole.modelId,
          source: 'workspace_default' as const,
          ...(input.workspaceRole.effort ? { effort: input.workspaceRole.effort } : {}),
        }
      : undefined;
  if (!resolved) return { unset: true, reason: 'role_unset' };
  // A retired image pin must never become a request on the provider's key.
  if (input.role === 'image' && resolved.modelId === 'openai/chatgpt-image') {
    return { unset: true, reason: 'credential_missing' };
  }
  const providerId = providerPrefix(resolved.modelId);
  const image = input.role === 'image' && findImageModel(resolved.modelId);
  // Only the effective picture model changes. A saved key pin survives a
  // switch and the current selection takes precedence over a present key.
  if (image && !input.frozenImageKey && !input.hasProviderCredential && pictureCompanion(input.env)) {
    const missing = { unset: true, reason: 'credential_missing' } as const;
    if (!input.imageSelection && input.frozenImageKey !== null && image.authMethod === 'api_key') {
      // A legacy caller without a selection reader only needs a candidate.
      // Keep its key lookup local. The sender always checks the live route.
      const unavailable = await roleProviderUnavailable(input, resolved.modelId);
      if (!unavailable) return { ...resolved, providerId };
      if (unavailable !== 'credential_missing') return { unset: true, reason: unavailable };
    }
    try {
      const view = input.imageSelection ? await input.imageSelection('openai', input.env) :
        await (await import('./model-routing.ts')).workerSelection('openai', input.env);
      if (view.method === 'subscription') {
        return await usablePictureSubscription(view, input.env)
          ? { ...resolved, modelId: WORKSPACE_PICTURE_ID, providerId, workspacePicture: true } : missing;
      }
      if (!input.imageSelection || input.frozenImageKey === null || view.method !== 'api_key' || !view.usable) return missing;
    } catch { return missing; }
  }
  if (image && image.authMethod === 'subscription') return { unset: true, reason: 'credential_missing' };
  const unavailable = await roleProviderUnavailable(input, resolved.modelId);
  if (unavailable) return { unset: true, reason: unavailable };
  return { ...resolved, providerId };
}

async function roleProviderUnavailable(
  input: ResolveAgentModelForRoleInput,
  modelId: string,
): Promise<ModelProviderUnavailableReason | undefined> {
  const providerId = providerPrefix(modelId);
  if (input.hasProviderCredential) {
    return (await input.hasProviderCredential(providerId)) ? undefined : 'credential_missing';
  }
  return modelProviderUnavailable(
    pricedModelRoute(modelId, input.role === 'image' ? 'image_tokens' : 'standard_input_output'),
    () => defaultProviderCredentialCheck(providerId, input.env, input.settings),
    installationFunding(input.env),
  );
}

/** Read both role rows, then resolve. The store is the only role authority. */
export async function resolveAgentModelRoleFromStore(input: {
  /** A frozen key stays on its route. Null denies a key. */
  frozenImageKey?: boolean | null | undefined;
  role: NonChatModelRole;
  workspaceId: string;
  agent: Pick<CustomAgentConfig, 'id' | 'kind'>;
  reader: ModelRoleReader;
  imageSelection?: ModelRoleReader['getModelConnection'];
  env?: PlatformEnv;
  settings?: SettingsStore;
  hasProviderCredential?: (providerId: string) => Promise<boolean>;
}): Promise<ModelRoleResolution> {
  const [agentRole, workspaceRole] = await Promise.all([
    input.reader.getAgentModelRole(input.agent.id, input.role),
    input.reader.getWorkspaceModelRole(input.workspaceId, input.role),
  ]);
  return resolveAgentModelForRole({
    frozenImageKey: input.frozenImageKey,
    imageSelection: input.imageSelection ?? input.reader.getModelConnection?.bind(input.reader),
    role: input.role,
    agent: input.agent,
    ...(agentRole ? { agentRole } : {}),
    ...(workspaceRole ? { workspaceRole } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
    ...(input.hasProviderCredential
      ? { hasProviderCredential: input.hasProviderCredential }
      : {}),
  });
}

/**
 * The bounded capability shape frozen on the runtime plan. It carries whether
 * the role is filled and whether the resolved model accepts image input, never
 * which model resolved: swapping two models of equal capability must not
 * rotate a live conversation's incarnation.
 */
export function imageCapabilityForResolution(
  resolution: ModelRoleResolution,
): RuntimePlanImageCapabilityV3 {
  if ('unset' in resolution) {
    return { role: 'image', filled: false, acceptsImageInput: false };
  }
  if (resolution.workspacePicture) return workspacePictureCapability();
  const profile = findImageModel(resolution.modelId);
  return {
    role: 'image',
    filled: true,
    // An undeclared capability is an absent capability.
    acceptsImageInput: profile?.input.includes('image') === true,
    ...(profile && profile.maxOutputs < 4
      ? { maxOutputsPerCall: profile.maxOutputs }
      : {}),
    ...(profile?.supportsOutputControls === false
      ? { supportsOutputControls: false }
      : {}),
  };
}

export function workspacePictureCapability(): RuntimePlanImageCapabilityV3 {
  return { role: 'image', filled: true, acceptsImageInput: true, maxOutputsPerCall: 1, supportsOutputControls: false };
}

/** The Agent's own frozen chat route: the coding role's fallback. */
export interface CodingModelAgentRoute {
  model: string;
  runtimeModel: string;
  runtimeModelRoute?: FrozenRuntimeModelRoute;
  effort?: ModelEffort;
}

/** The coding role run on the Agent's own route; `fallback` when it stands in for a model that cannot be used. */
export function codingOnAgentModel(agentRoute: CodingModelAgentRoute, fallback: boolean): RuntimePlanCodingModelV1 {
  return {
    model: agentRoute.model,
    runtimeModel: agentRoute.runtimeModel,
    ...(agentRoute.runtimeModelRoute ? { runtimeModelRoute: agentRoute.runtimeModelRoute } : {}),
    ...(agentRoute.effort ? { effort: agentRoute.effort } : {}),
    attribution: {
      role: 'coding',
      source: 'agent_model',
      providerId: providerPrefix(agentRoute.model),
      fallback,
    },
  };
}

/**
 * Freeze the coding model for one turn. The coding role resolves like the
 * image role (Agent pin, then Workspace default), but an unset role, or a model
 * whose provider cannot be used, runs on the Agent's own frozen chat route
 * instead of disabling coding. Nothing is re-resolved later in the turn: a long
 * coding run keeps one model, and the footer names a stable fact.
 */
export async function resolveCodingModelForPlan(input: {
  workspaceId: string;
  agent: Pick<CustomAgentConfig, 'id' | 'kind'>;
  reader: ModelRoleReader;
  agentRoute: CodingModelAgentRoute;
  /** Resolve a canonical model to its Flue route; throws when it cannot be used. */
  resolveRoute: (canonicalModel: string) => Promise<{
    runtimeModel: string;
    runtimeModelRoute?: FrozenRuntimeModelRoute;
  }>;
}): Promise<RuntimePlanCodingModelV1> {
  const agentModel = (fallback: boolean) => codingOnAgentModel(input.agentRoute, fallback);
  let resolution: ModelRoleResolution;
  try {
    resolution = await resolveAgentModelRoleFromStore({
      role: 'coding',
      workspaceId: input.workspaceId,
      agent: input.agent,
      reader: input.reader,
      // Route resolution below is the credential check for every provider
      // lane (keys, bindings, subscriptions), exactly as for the chat model.
      hasProviderCredential: async () => true,
    });
  } catch {
    // A pin the system Agent may not hold, or an unreadable role row, must
    // not block the turn: coding runs on the Agent's model.
    return agentModel(true);
  }
  if ('unset' in resolution) return agentModel(resolution.reason !== 'role_unset');
  const attribution = {
    role: 'coding' as const,
    source: resolution.source,
    providerId: resolution.providerId,
    fallback: false,
  };
  // The role picks its model and effort together; the Agent's effort never
  // rides on the role's model.
  const roleEffort = resolution.effort ? { effort: resolution.effort } : {};
  if (resolution.modelId === input.agentRoute.model) {
    const { effort: _agentEffort, ...sameModel } = agentModel(false);
    return { ...sameModel, ...roleEffort, attribution };
  }
  try {
    const route = await input.resolveRoute(resolution.modelId);
    return {
      model: resolution.modelId,
      runtimeModel: route.runtimeModel,
      ...(route.runtimeModelRoute ? { runtimeModelRoute: route.runtimeModelRoute } : {}),
      ...roleEffort,
      attribution,
    };
  } catch (error) {
    // An unanswered selection must not silently change the coding model.
    if (error instanceof (await import('./installation-model-access.ts')).ModelSelectionReadError) throw error;
    // Missing key, removed provider, or a model the active catalog no longer
    // serves: fall back silently rather than disabling coding.
    return agentModel(true);
  }
}

export interface PricedModelRoute {
  readonly providerId: ProviderKeyId;
  readonly model: string;
  readonly priceBasis: UsagePriceRate['basis'];
}

export function pricedModelRoute(
  canonicalModel: string,
  priceBasis: UsagePriceRate['basis'],
): PricedModelRoute | undefined {
  const providerId = providerPrefix(canonicalModel);
  if (!isProviderKeyId(providerId)) return undefined;
  return { providerId, model: canonicalModel.slice(providerId.length + 1), priceBasis };
}

export type ModelProviderUnavailableReason = Exclude<ModelRoleUnsetReason, 'role_unset'>;

export async function modelProviderUnavailable(
  route: PricedModelRoute | undefined,
  customerFunded: () => Promise<boolean> | boolean,
  funding: ModelRequestFundingSource | Promise<ModelRequestFundingSource>,
): Promise<ModelProviderUnavailableReason | undefined> {
  if (await funding !== 'platform') {
    return (await customerFunded()) ? undefined : 'credential_missing';
  }
  if (!route || !platformFundsProvider(route.providerId)) return 'funding_not_offered';
  return priceCatalogFor(route.priceBasis, route.providerId, route.model, Date.now()) ? undefined : 'funding_not_offered';
}

// Only a provider with a first-class key lane can serve an image role today.
// Anything else (a binding provider, or a stale row naming a provider this
// build does not know) reads as "no credential", so the role falls back to the
// honesty instruction instead of reaching an adapter that cannot authenticate.
async function defaultProviderCredentialCheck(
  providerId: string,
  env?: PlatformEnv,
  settings?: SettingsStore,
): Promise<boolean> {
  if (!isProviderKeyId(providerId)) return false;
  return (await describeProviderKeySources(env, settings))[providerId] !== 'missing';
}
