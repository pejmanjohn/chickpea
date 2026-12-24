import { bindEngineEnv, engineEnv } from './installation-admission.ts';
import type { ModelConnection, Vendor } from './model-routing.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { retireWebConversationsOf, webConversationIsRetired } from '../web-chat/retire.ts';
import { isRecord } from '../security/content-validation.ts';
import { SettingsStoreLogic } from './settings-store.ts';
import type { GatewayWorkspaceBinding } from '../slack/gateway/protocol.ts';
import { GATEWAY_CLAIM_SETTING, GATEWAY_BINDING_SETTING } from '../slack/gateway/settings.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../slack/gateway/identity.ts';
import {
  AgentConnectionCredentialConflictError,
  AgentRevisionConflictError,
  AgentExistsError,
  AgentStillReferencedError,
  ChannelRevisionConflictError,
  ConnectionAccountAlreadyBoundError,
  ConnectionAccountRevisionConflictError,
  ManagedRemoteAccountAlreadyUsedError,
  ManagedSignInGroupConflictError,
  ModelRoleRevisionConflictError,
  ReservedAgentIdentityError,
  UnknownAgentError,
  WorkspaceModelDefaultRevisionConflictError,
} from './errors.ts';
import {
  createChickpeaAgent,
  seededAgents,
  seededAgentChannelGrants,
  SEED_CLOUDFLARE_MODEL_PIN,
  isSeedCloudflareModelPin,
  seededWorkspaceModelDefault,
} from './seed.ts';
import {
  type AgentChannelReference,
  type ActivateChickpeaCutoverInput,
  type AgentChannelGrant,
  type AgentChannelGrantInput,
  type AgentModelRole,
  type AgentModelRoleInput,
  type AgentConnectionBinding,
  type AgentConnectionBindingInput,
  type AgentOwnedConnection,
  type AgentOwnedConnectionInput,
  type AgentReferenceSummary,
  type AgentScheduleReference,
  type AgentScheduleReferenceInput,
  type AgentPresenceBase,
  type AgentSlackPresence,
  type UserGroupPresence,
  type AgentThreadRoute,
  type AgentThreadRouteInput,
  type AgentCreateInput,
  type ApiConnectionConfig,
  type ChannelConfig,
  type ChickpeaCutoverActivation,
  type ChickpeaCutoverModelClassification,
  type ChickpeaCutoverPreflight,
  type CustomAgentConfig,
  type McpConnectionConfig,
  type WebsiteLoginGrant,
  type ConnectionAccount,
  type ConnectionAccountInput,
  type ConnectionAccountPolicy,
  type EnsureWorkspaceInstallationInput,
  type PrepareChickpeaCutoverInput,
  type RollbackChickpeaCutoverInput,
  type SlackPublicContextEntry,
  type SlackPublicContextEntryInput,
  type SlackPublicContextFile,
  type SlackPublicContextFileRef,
  type SlackPublicContextImage,
  type RecentSlackPublicContextInput,
  type RecentSlackAgentRepliesInput,
  type RecentSlackAgentReply,
  MAX_SLACK_PUBLIC_HANDOFF_MESSAGES,
  type NonChatModelRole,
  type WorkspaceModelDefault,
  type WorkspaceModelDefaultInput,
  type WorkspaceModelRole,
  type WorkspaceModelRoleInput,
  isNonChatModelRole,
  type WorkspaceInstallation,
  type WorkspaceInstallationPatch,
  MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY,
  MAX_MANAGED_RESOURCE_LABEL_NAME,
  type ManagedBindingResourceConstraints,
  type ManagedBindingResourceLabel,
  type ManagedBindingResourceLabels,
  type SignInGroupChange,
  type SignInReferenceRelease,
} from './types.ts';
import {
  MANAGED_SIGN_IN_PERSON,
  MANAGED_SIGN_IN_SIGNER,
  sameSignInGroup,
  withSignInGroupPolicy,
} from './sign-in-group.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import { keySlotFamily, normalizeKeySending } from '../connections/key-sending.ts';
import { isCustomSignIn, withoutStaleSignInServer } from './api-oauth-custom-policy.ts';
import { connectionAccountSecretEnvVarName, deploymentSecretOverride } from './secret-keys.ts';
import { NOTION_ID_PATTERN } from '../connections/notion-pages.ts';
import { promisify } from '../state/async-facade.ts';
import { openStateDb } from '../state/node-state-db.ts';
import { schemaInstallRequired, type SqlParam, type StateDb } from '../state/state-db.ts';
import { addColumnIfMissing, tableColumns, tableExists } from '../state/schema-links.ts';
import { agentModelEffortAfterPatch, isModelEffort, type ModelEffort } from './model-effort.ts';
import { canonicalMcpServerUrl, sameMcpServerUrl } from './mcp-url.ts';
import { MemoryStoreLogic } from '../memory/store.ts';
import { isEventTriggerId } from '../routines/ids.ts';
import { normalizeAgentHandle } from '../slack/agent-presence/handles.ts';
import { attachedAgentApp, normalizeAgentAppPresence } from '../slack/agent-apps/index.ts';
import { type AgentAppBot, agentAppBots } from '../slack/agent-app-bots.ts';
import {
  isDefaultAgentAvatarSeed,
  nextDefaultAgentAvatarSeed,
} from '../slack/agent-presence/default-avatar-pool.ts';
import {
  CHICKPEA_AGENT_ID,
  reservedAgentIdentityField,
} from './agent-id.ts';
import {
  type AgentConnectionCredentialRequirements,
  type AgentConnectionCredentialResets,
  newAgentCredentialIncarnation,
  newConnectionCredentialRef,
  reconcileApiCredentialRefs,
  reconcileMcpCredentialRefs,
  validAgentCredentialIncarnation,
  validConnectionCredentialRef,
} from './connection-credential-binding.ts';
import CONFIG_STORAGE_CONTRACT from './storage-contract.json' with { type: 'json' };
import type { AgentPendingSetupRead, AgentPendingSetupWrite, StoredAgentPendingSetup } from './agent-pending-setup.ts';
import type {
  AgentRecipeCreateKey,
  AgentRecipeCreateRecord,
  AgentRecipeCreateResult,
  CreateAgentFromRecipeInput,
} from './agent-recipe-store.ts';

export interface ConfigSeed {
  agents: readonly AgentCreateInput[];
  grants?: readonly AgentChannelGrantInput[];
  channels?: readonly ChannelConfig[];
}

const DEFAULT_SEED: ConfigSeed = {
  agents: seededAgents,
  grants: seededAgentChannelGrants,
};

const SEED_META_KEY = 'config_seeded_v1';
const SCHEMA_VERSION_KEY = 'schema_version';
const SCHEMA_MARKER_KEY = 'schema_marker';

/**
 * Config state deliberately has no upgrade path from the pre-Agent ledger.
 * Keep both an exact version and an unambiguous marker so a legacy numeric
 * version can never be mistaken for this clean-slate schema.
 */
export const CONFIG_SCHEMA_VERSION = CONFIG_STORAGE_CONTRACT.schemaVersion;
export const CONFIG_SCHEMA_MARKER = CONFIG_STORAGE_CONTRACT.schemaMarker;
export const CONFIG_CHICKPEA_EXTENSION_MIGRATION = '2026-08-23-chickpea-system-agent-v1';
export const CONFIG_CHICKPEA_ROUTING_MIGRATION = '2026-08-24-chickpea-routing-retry-v1';
export const CONFIG_CHICKPEA_CUTOVER_MIGRATION = '2026-08-24-chickpea-cutover-v1';
export const CONFIG_MODEL_ROLE_MIGRATION = '2026-09-11-model-roles-v1';
export const CONFIG_CONNECTION_CREDENTIAL_BINDING_MIGRATION =
  '2026-10-11-agent-connection-credential-binding-v1';

/**
 * Secrets that releases before v0.1.34 kept under an Agent's ID, which a later
 * Agent reusing that ID would inherit there:
 * `mcp.<agent>.<connection>.{bearer,header.<name>,oauth.<record>}` and
 * `connector.<agent>.<connection>.{credential,oauth.<record>}`. Agent IDs never
 * contain a dot; connection IDs and header names saved through the management
 * API may.
 */
const LEGACY_AGENT_SECRET_KEY =
  /^(?:mcp\.[^.]+\..+\.(?:bearer|header\..+|oauth\.[^.]+)|connector\.[^.]+\..+\.(?:credential|oauth\.[^.]+))$/;
/**
 * Keys of the same shape that this release still reads: current Agent secrets
 * (`<lane>.<agent>.credential.<ref>.*`) and connection-account OAuth records.
 */
const CURRENT_SECRET_KEY =
  /^(?:mcp|connector)\.(?:[^.]+\.credential\.connection_[0-9a-f]{32}\.|connection_[^.]*\.account\.oauth\.)/;

/**
 * A stored JSON array column; a missing, malformed, or non-array value reads
 * as empty. `isItem`, when given, drops entries that do not fit.
 */
function parseJsonArray<T>(raw: string | null | undefined, isItem?: (value: unknown) => value is T): T[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return isItem ? parsed.filter(isItem) : (parsed as T[]);
  } catch {
    return [];
  }
}

function requiredConnectionArray<T>(raw: unknown, agentId: string, lane: string): T[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? ''));
    if (Array.isArray(parsed)) return parsed as T[];
  } catch {}
  throw new Error(`Agent ${agentId} has invalid ${lane} connection configuration`);
}

const MAX_STORED_SLACK_PUBLIC_CONTEXT_ROWS = 200;
const SLACK_PUBLIC_CONTEXT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const SLACK_PUBLIC_CONTEXT_PRUNE_INTERVAL_MS = 60_000;
const UNUSED_DISCONNECT_RETRY_MS = 15 * 60_000;

interface AgentRow {
  id: string;
  revision: number;
  credential_incarnation?: string | null;
  name: string;
  instructions: string;
  enabled: number;
  model: string | null;
  model_effort?: string | null;
  skills_json: string;
  mcp_servers_json: string;
  api_connections_json?: string | null;
  repositories_json?: string | null;
  website_logins_json?: string | null;
  description?: string | null;
  lifecycle?: string | null;
  creator_membership_id?: string | null;
  edit_policy?: string | null;
  unplaced_dm_access?: string | null;
  configuration_generation?: number | null;
  slack_presence_json?: string | null;
  archived_at?: number | null;
  agent_kind?: string | null;
}

interface WorkspaceInstallationRow {
  workspace_id: string;
  revision: number;
  transport_mode: string;
  runtime_contract?: string | null;
  default_agent_id: string;
  team_id: string | null;
  app_id: string | null;
  bot_user_id: string | null;
  gateway_binding_id: string | null;
  health: string;
  health_detail: string | null;
  created_at: number;
  updated_at: number;
}

interface AgentChannelGrantRow {
  workspace_id: string;
  channel_id: string;
  agent_id: string;
  revision: number;
  status: string;
  created_by_membership_id: string;
  channel_label: string | null;
  channel_is_private: number | null;
  created_at: number;
  updated_at: number;
}

interface AgentThreadRouteRow {
  workspace_id: string;
  channel_id: string;
  thread_ts: string;
  agent_id: string;
  agent_generation: number;
  owner_incarnation?: number | null;
  transfer_message_ts?: string | null;
  previous_agent_id?: string | null;
  handoff_context_json?: string | null;
  revision: number;
  updated_at: number;
}

interface WorkspaceModelDefaultRow {
  workspace_id: string;
  model_id: string | null;
  effort?: string | null;
  revision: number;
  provenance: string;
  last_changed_by_membership_id: string | null;
  created_at: number;
  updated_at: number;
}

interface WorkspaceModelRoleRow {
  workspace_id: string;
  role: string;
  model_id: string | null;
  effort?: string | null;
  revision: number;
  last_changed_by_membership_id: string | null;
  created_at: number;
  updated_at: number;
}

interface AgentModelRoleRow {
  agent_id: string;
  role: string;
  model_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface ChickpeaCutoverRow {
  workspace_id: string;
  state: string;
  model_classification: string;
  starter_agent_id: string | null;
  starter_agent_generation: number | null;
  prepared_default_revision: number;
  prepared_at: number;
  activated_at: number | null;
  rolled_back_at: number | null;
  route_backfill_count: number;
  starter_pin_cleared: number;
}

interface SlackPublicContextRow {
  workspace_id: string;
  channel_id: string;
  root_ts: string;
  message_ts: string;
  role: string;
  text: string;
  agent_id: string | null;
  content_version_ts: string | null;
  author_kind?: string | null;
  author_id?: string | null;
  author_name?: string | null;
  files_json?: string | null;
  images_json?: string | null;
  file_refs_json?: string | null;
  gap_before_ts?: string | null;
  public_reply?: string | null;
  reply_to_ts?: string | null;
  updated_at: number;
}

interface ConnectionAccountRow {
  id: string;
  workspace_id: string;
  revision: number;
  owner_kind: string;
  owner_membership_id: string | null;
  created_by_membership_id: string;
  provider_id: string;
  label: string;
  purpose: string | null;
  identity_json: string | null;
  policy_json: string;
  secret_ref_id: string;
  lifecycle: string;
  created_at: number;
  updated_at: number;
}

interface AgentConnectionBindingRow {
  agent_id: string;
  connection_account_id: string;
  provider_id: string;
  allowed_capabilities_json: string;
  resource_constraints_json: string;
  resource_labels_json?: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface AgentScheduleReferenceRow {
  schedule_id: string;
  agent_id: string;
  workspace_id: string;
  channel_id: string;
  destination_kind?: string;
  destination_binding_digest?: string | null;
  created_by_membership_id: string;
  runs_as_membership_id: string;
  authority_receipt_id: string;
  required_connection_account_ids_json: string;
  bound_routine_version?: number | null;
  connection_pause_account_ids_json: string;
  connection_pause_preserves_state: number;
  state: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface AgentArchiveSnapshotRow {
  agent_id: string;
  channel_grants_json: string;
  paused_schedule_ids_json: string;
  created_at: number;
}

interface ChannelRow {
  workspace_id: string;
  channel_id: string;
  revision?: number;
  label: string | null;
  lifecycle: string;
}

/**
 * PATCH shape: `model: null` clears a pinned model; omitting it keeps the pin.
 * A changed model without `modelEffort` clears the effort.
 */
export type ConfigAgentPatch = Partial<
  Omit<CustomAgentConfig, 'id' | 'revision' | 'model' | 'modelEffort' | 'credentialIncarnation'>
> & {
  model?: string | null;
  modelEffort?: ModelEffort | null;
  /** Safe caller hint: force a new namespace after remove-and-readd in one PATCH. */
  credentialResets?: AgentConnectionCredentialResets;
  /** Internal CAS fence for a setup that was issued against one connection incarnation. */
  credentialRequirements?: AgentConnectionCredentialRequirements;
};

/** Server-generated identity persisted before a recoverable Agent creation begins. */
export interface AgentCreationFence {
  credentialIncarnation: string;
}

/** One role override in an Agent PATCH. `modelId: null` clears the override. */
export interface AgentModelRolePatch {
  role: NonChatModelRole;
  modelId: string | null;
}

export type OAuthReauthorizationTarget =
  | {
      lane: 'mcp';
      agentId: string;
      connectionId: string;
      credentialRef?: string;
      serverUrl: string;
      expectedRevision?: number;
    }
  | {
      lane: 'api';
      agentId: string;
      connectionId: string;
      credentialRef?: string;
      provider: 'google';
      expectedRevision?: number;
    };

/** One API connection's credential incarnation, as an Admin credential save bound it. */
export interface ApiCredentialTarget {
  agentId: string;
  connectionId: string;
  credentialRef: string;
}

/**
 * Public async config store — the interface every consumer (routes, channel,
 * agent) is written against. The Node backend answers from local SQLite (the
 * awaits resolve immediately); the Cloudflare backend proxies each call to a
 * Durable Object over RPC. Domain errors (UnknownAgentError & co.) are part of
 * the contract on both backends.
 */
export interface ConfigStore {
  getModelConnections(env?: import('./state-backend.ts').PlatformEnv): Promise<Partial<Record<Vendor, ModelConnection>>>;
  getModelConnection(vendor: Vendor, env?: import('./state-backend.ts').PlatformEnv): Promise<ModelConnection>;
  /** Internal inventory. User-facing callers must use listUserAgents. */
  listAgents(): Promise<CustomAgentConfig[]>;
  listUserAgents(): Promise<CustomAgentConfig[]>;
  /** The bots of this installation's Agent apps (agentAppBots), without reading each Agent's whole config. */
  listAgentAppBots(): Promise<AgentAppBot[]>;
  getAgent(agentId: string): Promise<CustomAgentConfig>;
  /**
   * What the person was to ask the Agent first, as its creation carried it.
   * Kept apart from the Agent's config: no edit, revision, recipe or archive
   * touches it. Null for an Agent created without one or before it was kept.
   */
  getAgentFirstAsk(agentId: string): Promise<string | null>;
  /**
   * A recipe's setup that waits on the Agent, kept apart from the Agent's
   * config: no edit names it, and the archive clears it. None for an Agent
   * created before it was kept, and for a record this build does not read.
   * These four are new store methods with no fallback: a store on older code
   * rejects the call, and nothing runs.
   */
  getAgentPendingSetup(agentId: string): Promise<AgentPendingSetupRead>;
  /** Replaces the record while the Agent is at `expectedRevision` and no start is unresolved; a write only takes away. */
  updateAgentPendingSetup(
    agentId: string,
    pendingSetup: StoredAgentPendingSetup | null,
    expectedRevision: number,
  ): Promise<AgentPendingSetupWrite>;
  getAgentRecipeCreate(key: AgentRecipeCreateKey): Promise<AgentRecipeCreateRecord | null>;
  /** One transaction: the Agent, its pending setup and the request's replay record, or the record a repeat finds. It writes nothing for a request past its expiry. */
  createAgentFromRecipe(input: CreateAgentFromRecipeInput): Promise<AgentRecipeCreateResult>;
  materializeChickpeaAgent(): Promise<CustomAgentConfig>;
  createAgent(
    agent: AgentCreateInput,
    creationFence?: AgentCreationFence,
    firstAsk?: string,
  ): Promise<CustomAgentConfig>;
  updateAgent(agentId: string, patch: ConfigAgentPatch, expectedRevision?: number): Promise<CustomAgentConfig>;
  markOAuthReauthorizationRequired(target: OAuthReauthorizationTarget): Promise<boolean>;
  /**
   * Marks a pending credential API connection ready once Admin stored its
   * credential. It compares the connection's credential and status, not a
   * caller's revision, so the parallel credential writes of one Admin save
   * never conflict with each other's marks.
   */
  markApiCredentialReady(target: ApiCredentialTarget): Promise<boolean>;
  deleteAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<boolean>;
  deleteAgentWithMemory(
    agentId: string,
    idempotencyKey: string,
    expectedRevision: number,
    expectedCredentialIncarnation: string,
  ): Promise<boolean>;
  archiveAgent(
    agentId: string,
    options?: {
      replacementDefaultAgentId?: string;
      expectedRevision?: number;
      expectedCredentialIncarnation?: string;
    },
  ): Promise<CustomAgentConfig>;
  restoreAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<CustomAgentConfig>;
  ensureWorkspaceInstallation(input: EnsureWorkspaceInstallationInput): Promise<WorkspaceInstallation>;
  retainGatewayInstallation(input: RetainGatewayInstallationInput): Promise<boolean>;
  refreshGatewayClaimSetup(input: RefreshGatewayClaimSetupInput): Promise<boolean>;
  getWorkspaceInstallation(workspaceId: string): Promise<WorkspaceInstallation | undefined>;
  listWorkspaceInstallations(): Promise<WorkspaceInstallation[]>;
  updateWorkspaceInstallation(
    workspaceId: string,
    patch: WorkspaceInstallationPatch,
    expectedRevision?: number,
  ): Promise<WorkspaceInstallation>;
  setWorkspaceDefaultAgent(
    workspaceId: string,
    agentId: string,
    expectedRevision?: number,
  ): Promise<WorkspaceInstallation>;
  getWorkspaceModelDefault(workspaceId: string): Promise<WorkspaceModelDefault | undefined>;
  putWorkspaceModelDefault(
    input: WorkspaceModelDefaultInput,
    expectedRevision?: number,
  ): Promise<WorkspaceModelDefault>;
  getWorkspaceModelRole(
    workspaceId: string,
    role: NonChatModelRole,
  ): Promise<WorkspaceModelRole | undefined>;
  putWorkspaceModelRole(
    input: WorkspaceModelRoleInput,
    expectedRevision?: number,
  ): Promise<WorkspaceModelRole>;
  getAgentModelRole(
    agentId: string,
    role: NonChatModelRole,
  ): Promise<AgentModelRole | undefined>;
  putAgentModelRole(
    input: AgentModelRoleInput,
    expectedRevision?: number,
  ): Promise<AgentModelRole>;
  updateAgentWithModelRoles(
    agentId: string,
    patch: ConfigAgentPatch,
    roles: readonly AgentModelRolePatch[],
    expectedRevision?: number,
  ): Promise<CustomAgentConfig>;
  prepareChickpeaCutover(input: PrepareChickpeaCutoverInput): Promise<ChickpeaCutoverPreflight>;
  preflightChickpeaCutover(workspaceId: string): Promise<ChickpeaCutoverPreflight>;
  activateChickpeaCutover(input: ActivateChickpeaCutoverInput): Promise<ChickpeaCutoverActivation>;
  rollbackChickpeaCutover(input: RollbackChickpeaCutoverInput): Promise<ChickpeaCutoverPreflight>;
  listAgentChannelGrants(workspaceId?: string, channelId?: string): Promise<AgentChannelGrant[]>;
  putAgentChannelGrant(
    input: AgentChannelGrantInput,
    expectedRevision?: number,
  ): Promise<AgentChannelGrant>;
  deleteAgentChannelGrant(workspaceId: string, channelId: string, agentId: string): Promise<boolean>;
  getAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<AgentThreadRoute | undefined>;
  putAgentThreadRoute(
    input: AgentThreadRouteInput,
    expectedRevision?: number,
  ): Promise<AgentThreadRoute>;
  deleteAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<boolean>;
  listSlackPublicContext(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<SlackPublicContextEntry[]>;
  listRecentSlackPublicContext(input: RecentSlackPublicContextInput): Promise<SlackPublicContextEntry[]>;
  /** Each Agent's newest reply in one channel since a time, across its threads still within retention. */
  listRecentSlackAgentReplies(input: RecentSlackAgentRepliesInput): Promise<RecentSlackAgentReply[]>;
  putSlackPublicContext(input: SlackPublicContextEntryInput): Promise<SlackPublicContextEntry>;
  /** Insert rows read from Slack that the record lacks; existing rows win. Returns rows added. */
  seedSlackPublicContext(inputs: SlackPublicContextEntryInput[]): Promise<number>;
  deleteSlackPublicContextMessage(
    workspaceId: string,
    channelId: string,
    rootTs: string,
    messageTs: string,
  ): Promise<boolean>;
  deleteSlackPublicContextRoot(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<number>;
  listConnectionAccounts(workspaceId: string): Promise<ConnectionAccount[]>;
  putConnectionAccount(
    input: ConnectionAccountInput,
    expectedRevision?: number,
  ): Promise<ConnectionAccount>;
  createAgentOwnedConnection(input: AgentOwnedConnectionInput): Promise<AgentOwnedConnection>;
  beginUnusedDisconnect(id: string, revision: number): Promise<ConnectionAccount | undefined>;
  finishUnusedDisconnect(id: string, revision: number, lifecycle: ConnectionAccount['lifecycle']): Promise<ConnectionAccount>;
  saveManagedSelection(
    account: ConnectionAccount, expected: AgentConnectionBinding, next: AgentConnectionBindingInput,
  ): Promise<AgentOwnedConnection | undefined>;
  /** The only way to change a sign-in group's shared fields or add an account to it. */
  applySignInGroup(change: SignInGroupChange): Promise<ConnectionAccount[]>;
  /** Revoke this account when another live account shares its remote account; otherwise change nothing. */
  releaseSignInReference(input: {
    connectionAccountId: string;
    expectedRevision: number;
  }): Promise<SignInReferenceRelease>;
  listAgentConnectionBindings(agentId: string): Promise<AgentConnectionBinding[]>;
  getAgentConnectionBindingForAccount(
    connectionAccountId: string,
  ): Promise<AgentConnectionBinding | undefined>;
  putAgentConnectionBinding(input: AgentConnectionBindingInput): Promise<AgentConnectionBinding>;
  /** Compare the binding and, for account edits, its revision in the same transaction. */
  putAgentConnectionBindingIfUnchanged(
    expected: AgentConnectionBinding,
    next: AgentConnectionBindingInput,
    expectedAccountRevision?: number,
  ): Promise<AgentConnectionBinding | undefined>;
  listAgentScheduleReferences(agentId: string): Promise<AgentScheduleReference[]>;
  summarizeAdoptionInventory(): Promise<AdoptionInventorySummary>;
  getAgentScheduleReference(scheduleId: string): Promise<AgentScheduleReference | undefined>;
  putAgentScheduleReference(
    input: AgentScheduleReferenceInput,
    expectedRevision?: number,
  ): Promise<AgentScheduleReference>;
  retireAgentScheduleReference(scheduleId: string): Promise<boolean>;
  listChannels(): Promise<ChannelConfig[]>;
  getChannel(workspaceId: string, channelId: string): Promise<ChannelConfig | undefined>;
  putChannel(channel: ChannelConfig, expectedRevision?: number): Promise<ChannelConfig>;
  /**
   * Record a Slack Channel's current display name on the rows that already
   * cache it (the Channel and its Agent grants). Labels are display metadata,
   * so revisions stay unchanged. Returns whether any stored label changed.
   */
  refreshChannelLabel(workspaceId: string, channelId: string, label: string): Promise<boolean>;
  getAgentReferences(agentId: string): Promise<AgentReferenceSummary>;
  /** Node backend only (closes the SQLite handle); absent on RPC proxies. */
  close?(): void;
}

export interface AdoptionInventorySummary {
  workspaceCount: number;
  userAgentCount: number;
  readyConnectionCount: number;
  enabledScheduleCount: number;
}

/**
 * Target-neutral config store logic over the StateDb mini-interface: the
 * single source of the schema, migrations, seeding, and every query. The Node
 * backend runs it over `node:sqlite`; the Cloudflare Durable Object runs the
 * same class over `ctx.storage.sql`. Methods are synchronous — both backends
 * execute SQL synchronously — and the async public interface wraps them.
 */
export interface RetainGatewayInstallationInput {
  expectedClaim: string;
  binding: GatewayWorkspaceBinding;
  setup?: { setupId: string; setupRevision: number };
  now: number;
}

export interface RefreshGatewayClaimSetupInput {
  expectedClaim: string;
  setupId: string;
  setupRevision: number;
  now: number;
}

/** Routine changes made inside the Agent transaction. */
export interface AgentRoutineDeletion {
  deleteAgentRoutines(agentId: string): void;
  /** Drops what waits to start its triggers' runs, for an Agent that is being archived. */
  dropAgentEvents(agentId: string): void;
  /** Removes the routines the Agent's unresolved recipe start staged and never activated; returns their IDs. */
  deleteAgentWaitingRoutines(agentId: string): string[];
}

export const SCHEDULE_AGENT_NOT_AVAILABLE = 'The schedule Agent is not available to this member.';

export class ConfigStoreLogic {
  async getModelConnections(env?: import('./state-backend.ts').PlatformEnv) {
    const answers: Partial<Record<Vendor, ModelConnection>> = {};
    for (const vendor of ['anthropic', 'openai'] as const) {
      try { answers[vendor] = await this.getModelConnection(vendor, env); }
      catch { /* Only a turn needing this vendor should retry. */ }
    }
    return answers;
  }

  async getModelConnection(vendor: Vendor, env?: import('./state-backend.ts').PlatformEnv): Promise<ModelConnection> {
    const { modelSelection, readConnectionInTransaction, setting } = await import('./workspace-connection-record.ts');
    const db = this.sharedTransactionDb();
    const settings = new SettingsStoreLogic(db);
    return this.db.transaction(() => {
      const [raw, legacy] = settings.getSettings([setting(vendor), 'provider.' + vendor + '.authMethod']);
      const choice = modelSelection(vendor, raw, legacy);
      if (choice.method !== 'subscription' || !choice.revision || choice.state === 'retired') return choice;
      const store = { db: this.db, env: engineEnv(this.db) ?? env ?? process.env, settings, identity: new IdentityStoreLogic(db) };
      try {
        const { envelope: _, ...binding } = readConnectionInTransaction(store, vendor);
        return binding;
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid_connection_scope') return choice;
        throw error;
      }
    });
  }

  private readonly legacyChannelBehaviorColumns: boolean;
  private slackPublicContextPrunedAt = Number.NEGATIVE_INFINITY;

  constructor(
    /** Read by the recipe side, which loads on first use (agent-recipe-store.ts). */
    readonly db: StateDb,
    private readonly agentRoutines: (db: StateDb) => AgentRoutineDeletion,
    seed: ConfigSeed = DEFAULT_SEED,
  ) {
    const install = schemaInstallRequired(db);
    if (install) {
      this.installConfigSchema();
      this.installAgentConnectionBindingMigrations();
      this.installAgentScheduleReferenceMigrations();
      // Existing installs already carry the extension marker. Their column
      // upgrades must run after the marker-guarded table creation path too.
      addColumnIfMissing(this.db, 'config_slack_public_context', 'content_version_ts', 'TEXT');
      // Thread-record authorship: additive and nullable, so older code that
      // never reads them keeps working (an app row reads as a human row there).
      for (const column of ['author_kind', 'author_id', 'author_name', 'files_json', 'images_json', 'gap_before_ts', 'file_refs_json', 'public_reply', 'reply_to_ts']) {
        addColumnIfMissing(this.db, 'config_slack_public_context', column, 'TEXT');
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS config_slack_public_context_message_idx
        ON config_slack_public_context(workspace_id, channel_id, message_ts)`);
      this.installSlackPublicContextDeletions();
      // Additive: older code never reads the column, so no schema-version bump.
      if (tableExists(this.db, 'config_agents')) {
        addColumnIfMissing(
          this.db,
          'config_agents',
          'website_logins_json',
          "TEXT NOT NULL DEFAULT '[]'",
        );
        // Additive and nullable: an Agent created before it reads null.
        addColumnIfMissing(this.db, 'config_agents', 'first_ask', 'TEXT');
        addColumnIfMissing(this.db, 'config_agents', 'unplaced_dm_access', 'TEXT');
        // A recipe's setup that waits on the Agent (agent-pending-setup.ts). No
        // Agent edit names it, so an edit from any build leaves it as stored.
        addColumnIfMissing(this.db, 'config_agents', 'pending_setup_json', 'TEXT');
      }
    }
    // Column presence, read from the schema cache rather than by scanning
    // sqlite_master: this runs on every construction, including attach.
    const channelColumns = new Set(
      this.db.all('PRAGMA table_info(config_channels)').map((column) => String(column.name)),
    );
    this.legacyChannelBehaviorColumns = channelColumns.has('participation_mode') &&
      channelColumns.has('additional_instructions');
    if (install) {
      this.seedOnce(seed);
      this.migrateLegacyAgentAvatars();
    }
  }

  routinesInTransaction(): AgentRoutineDeletion | undefined {
    // Standalone config stores can precede installation of the routine tables.
    if (schemaInstallRequired(this.db) && !tableExists(this.db, 'routines')) return undefined;
    return this.agentRoutines(this.sharedTransactionDb());
  }

  private sharedTransactionDb(): StateDb {
    return bindEngineEnv<StateDb>({
      schema: 'attach',
      run: this.db.run.bind(this.db), get: this.db.get.bind(this.db),
      all: this.db.all.bind(this.db), exec: this.db.exec.bind(this.db),
      transaction: (fn) => fn(),
    }, engineEnv(this.db));
  }

  /** Called only after a setup POST validates the current capability. Preserve
   * the claim while renewing its fence after a failed own-app attempt or a new
   * setup link. Both the claim and the still-uninstalled setup must be current. */
  refreshGatewayClaimSetup(input: RefreshGatewayClaimSetupInput): boolean {
    return this.db.transaction(() => {
      const db = this.sharedTransactionDb();
      const settings = new SettingsStoreLogic(db, () => input.now);
      if (settings.getSetting(GATEWAY_CLAIM_SETTING) !== input.expectedClaim ||
          settings.getSetting(GATEWAY_BINDING_SETTING)) return false;
      const claim = JSON.parse(input.expectedClaim);
      const setup = new IdentityStoreLogic(db, { now: () => input.now }).getSlackSetupTransaction(input.setupId);
      if (!setup || setup.state !== 'awaiting_app_creation' || setup.expiresAt <= input.now ||
          setup.revision !== input.setupRevision || claim.setupId !== setup.id ||
          !Number.isSafeInteger(claim.setupRevision) || claim.setupRevision > setup.revision) return false;
      return settings.applySettingsPatch({
        expected: { key: GATEWAY_CLAIM_SETTING, value: input.expectedClaim },
        set: [{ key: GATEWAY_CLAIM_SETTING, value: JSON.stringify({ ...claim, setupRevision: setup.revision }) }],
      });
    });
  }

  /** All three stores live in TAG_STATE. Keep the claim fence and the Owner /
   * workspace writes in one synchronous transaction, including rollback. */
  retainGatewayInstallation(input: RetainGatewayInstallationInput): boolean {
    return this.db.transaction(() => {
      // These stores are already installed on this database. Nested operations
      // join this transaction; errors escape to its sole rollback boundary.
      const db = this.sharedTransactionDb();
      const settings = new SettingsStoreLogic(db, () => input.now);
      if (settings.getSetting(GATEWAY_CLAIM_SETTING) !== input.expectedClaim) return false;
      const deployment = settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING);
      if (!deployment || JSON.parse(deployment).deploymentId !== input.binding.deploymentId) {
        throw new Error('Gateway binding belongs to another deployment.');
      }
      const config = new ConfigStoreLogic(db, this.agentRoutines);
      const { binding, setup } = input;
      const different = config.listWorkspaceInstallations().find((row) => row.workspaceId !== binding.workspaceId);
      if (different) throw new Error(`This Chickpea deployment is already connected to Slack workspace ${different.workspaceId}.`);
      if (setup) new IdentityStoreLogic(db, { now: () => input.now }).recordSharedSlackInstallation({
        setupId: setup.setupId, expectedRevision: setup.setupRevision,
        appId: binding.appId, clientId: binding.clientId, bindingId: binding.bindingId,
        slackTeamId: binding.workspaceId, installerSlackUserId: binding.installerSlackUserId,
        botUserId: binding.botUserId,
      });
      const current = config.ensureWorkspaceInstallation({
        workspaceId: binding.workspaceId, transportMode: 'gateway', teamId: binding.workspaceId,
        appId: binding.appId, botUserId: binding.botUserId, gatewayBindingId: binding.bindingId,
      });
      config.updateWorkspaceInstallation(binding.workspaceId, {
        transportMode: 'gateway', teamId: binding.workspaceId, appId: binding.appId,
        botUserId: binding.botUserId, gatewayBindingId: binding.bindingId, health: 'healthy', healthDetail: null,
      }, current.revision);
      settings.applySettingsPatch({
        expected: { key: GATEWAY_CLAIM_SETTING, value: input.expectedClaim },
        set: [{ key: GATEWAY_BINDING_SETTING, value: JSON.stringify(binding) }],
        delete: [GATEWAY_CLAIM_SETTING],
      });
      return true;
    });
  }

  ensureWorkspaceInstallation(input: EnsureWorkspaceInstallationInput): WorkspaceInstallation {
    const existing = this.getWorkspaceInstallation(input.workspaceId);
    if (existing) return existing;
    const installed = this.listWorkspaceInstallations();
    if (installed.length > 0) {
      throw new Error(
        `This Chickpea deployment is already connected to Slack workspace ${installed[0]!.workspaceId}.`,
      );
    }
    // New installations are created on the chickpea-v1 contract: the Chickpea
    // system principal is the installation default and answers DMs and base
    // mentions until the person creates their first teammate. 'legacy' remains
    // only for compatibility installs that predate the system principal.
    const runtimeContract = input.runtimeContract ?? 'chickpea-v1';
    const now = Date.now();
    return this.db.transaction(() => {
      if (runtimeContract === 'chickpea-v1') this.materializeChickpeaAgent();
      const defaultAgentId = input.defaultAgentId ??
        (runtimeContract === 'chickpea-v1' ? CHICKPEA_AGENT_ID : this.requireFirstActiveAgent().id);
      const defaultAgent = defaultAgentId === CHICKPEA_AGENT_ID && runtimeContract === 'chickpea-v1'
        ? this.requireActiveAgent(defaultAgentId)
        : this.requireActiveUserAgent(defaultAgentId);
      const bootstrapModel = defaultAgent.model ??
        (runtimeContract === 'chickpea-v1' && input.keylessModelDefault !== false
          ? seededWorkspaceModelDefault()
          : undefined);
      this.db.run(
        `INSERT INTO config_workspace_installations (
          workspace_id, revision, transport_mode, runtime_contract, default_agent_id, team_id,
          app_id, bot_user_id, gateway_binding_id, health, health_detail,
          created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
        input.workspaceId,
        input.transportMode,
        runtimeContract,
        defaultAgentId,
        input.teamId ?? null,
        input.appId ?? null,
        input.botUserId ?? null,
        input.gatewayBindingId ?? null,
        now,
        now,
      );
      this.insertWorkspaceModelDefault({
        workspaceId: input.workspaceId,
        ...(bootstrapModel ? { modelId: bootstrapModel } : {}),
        provenance: bootstrapModel ? 'installation_bootstrap' : 'migration_pending',
      }, now);
      this.prepareCutoverRow(input.workspaceId, now);
      if (runtimeContract === 'chickpea-v1') {
        const cleared = this.clearProvenStarterPin(input.workspaceId);
        this.db.run(
          `UPDATE config_chickpea_cutovers
           SET state = 'activated', activated_at = ?, rolled_back_at = NULL,
               starter_pin_cleared = ?
           WHERE workspace_id = ?`,
          now,
          cleared ? 1 : 0,
          input.workspaceId,
        );
      }
      return this.getWorkspaceInstallation(input.workspaceId)!;
    });
  }

  getWorkspaceInstallation(workspaceId: string): WorkspaceInstallation | undefined {
    const row = this.db.get(
      'SELECT * FROM config_workspace_installations WHERE workspace_id = ?',
      workspaceId,
    );
    if (!row) return undefined;
    // Every Slack event and turn reads this record, so it carries the one fact that spares them reading the Agents.
    const apps = this.db.get(
      `SELECT EXISTS (SELECT 1 FROM config_agents WHERE agent_kind = 'user' AND slack_presence_json LIKE '%"app"%') AS present`,
    ) as { present: number } | undefined;
    return { ...rowToWorkspaceInstallation(row as unknown as WorkspaceInstallationRow), agentApps: Number(apps?.present) === 1 };
  }

  listWorkspaceInstallations(): WorkspaceInstallation[] {
    return this.db
      .all('SELECT * FROM config_workspace_installations ORDER BY workspace_id')
      .map((row) => rowToWorkspaceInstallation(row as unknown as WorkspaceInstallationRow));
  }

  updateWorkspaceInstallation(
    workspaceId: string,
    patch: WorkspaceInstallationPatch,
    expectedRevision?: number,
  ): WorkspaceInstallation {
    const current = this.getWorkspaceInstallation(workspaceId);
    if (!current) throw new Error(`Unknown workspace installation ${workspaceId}`);
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new Error(
        `Workspace installation ${workspaceId} changed (expected revision ${requiredRevision}, actual ${current.revision})`,
      );
    }
    const updated = this.db.run(
      `UPDATE config_workspace_installations
       SET transport_mode = ?, runtime_contract = ?, team_id = ?, app_id = ?, bot_user_id = ?,
           gateway_binding_id = ?, health = ?, health_detail = ?,
           revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND revision = ?`,
      patch.transportMode ?? current.transportMode,
      patch.runtimeContract ?? current.runtimeContract,
      patch.teamId === undefined ? current.teamId ?? null : patch.teamId,
      patch.appId === undefined ? current.appId ?? null : patch.appId,
      patch.botUserId === undefined ? current.botUserId ?? null : patch.botUserId,
      patch.gatewayBindingId === undefined
        ? current.gatewayBindingId ?? null
        : patch.gatewayBindingId,
      patch.health ?? current.health,
      patch.healthDetail === undefined ? current.healthDetail ?? null : patch.healthDetail,
      Date.now(),
      workspaceId,
      current.revision,
    );
    if (updated.changes !== 1) throw new Error(`Workspace installation ${workspaceId} changed`);
    return this.getWorkspaceInstallation(workspaceId)!;
  }

  getWorkspaceModelDefault(workspaceId: string): WorkspaceModelDefault | undefined {
    const row = this.db.get(
      'SELECT * FROM config_workspace_model_defaults WHERE workspace_id = ?',
      workspaceId,
    );
    return row
      ? rowToWorkspaceModelDefault(row as unknown as WorkspaceModelDefaultRow)
      : undefined;
  }

  putWorkspaceModelDefault(
    input: WorkspaceModelDefaultInput,
    expectedRevision?: number,
  ): WorkspaceModelDefault {
    const current = this.getWorkspaceModelDefault(input.workspaceId);
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new WorkspaceModelDefaultRevisionConflictError(
          input.workspaceId,
          expectedRevision,
          0,
        );
      }
      this.insertWorkspaceModelDefault(input, Date.now());
      return this.getWorkspaceModelDefault(input.workspaceId)!;
    }
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new WorkspaceModelDefaultRevisionConflictError(
        input.workspaceId,
        requiredRevision,
        current.revision,
      );
    }
    const updated = this.db.run(
      `UPDATE config_workspace_model_defaults
       SET model_id = ?, effort = ?, provenance = ?, last_changed_by_membership_id = ?,
           revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND revision = ?`,
      input.modelId ?? null,
      input.modelId ? input.effort ?? null : null,
      input.provenance,
      input.lastChangedByMembershipId ?? null,
      Date.now(),
      input.workspaceId,
      current.revision,
    );
    if (updated.changes !== 1) {
      const actual = this.getWorkspaceModelDefault(input.workspaceId)?.revision ?? 0;
      throw new WorkspaceModelDefaultRevisionConflictError(
        input.workspaceId,
        current.revision,
        actual,
      );
    }
    return this.getWorkspaceModelDefault(input.workspaceId)!;
  }

  getWorkspaceModelRole(
    workspaceId: string,
    role: NonChatModelRole,
  ): WorkspaceModelRole | undefined {
    const row = this.db.get(
      'SELECT * FROM config_workspace_model_roles WHERE workspace_id = ? AND role = ?',
      workspaceId,
      role,
    );
    return row
      ? rowToWorkspaceModelRole(row as unknown as WorkspaceModelRoleRow)
      : undefined;
  }

  putWorkspaceModelRole(
    input: WorkspaceModelRoleInput,
    expectedRevision?: number,
  ): WorkspaceModelRole {
    requireNonChatModelRole(input.role);
    const current = this.getWorkspaceModelRole(input.workspaceId, input.role);
    const at = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new ModelRoleRevisionConflictError(
          'workspace',
          input.workspaceId,
          input.role,
          expectedRevision,
          0,
        );
      }
      this.db.run(
        `INSERT INTO config_workspace_model_roles (
          workspace_id, role, model_id, effort, revision,
          last_changed_by_membership_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
        input.workspaceId,
        input.role,
        input.modelId ?? null,
        workspaceRoleEffort(input),
        input.lastChangedByMembershipId ?? null,
        at,
        at,
      );
      return this.getWorkspaceModelRole(input.workspaceId, input.role)!;
    }
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new ModelRoleRevisionConflictError(
        'workspace',
        input.workspaceId,
        input.role,
        requiredRevision,
        current.revision,
      );
    }
    const updated = this.db.run(
      `UPDATE config_workspace_model_roles
       SET model_id = ?, effort = ?, last_changed_by_membership_id = ?,
           revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND role = ? AND revision = ?`,
      input.modelId ?? null,
      workspaceRoleEffort(input),
      input.lastChangedByMembershipId ?? null,
      at,
      input.workspaceId,
      input.role,
      current.revision,
    );
    if (updated.changes !== 1) {
      const actual = this.getWorkspaceModelRole(input.workspaceId, input.role)?.revision ?? 0;
      throw new ModelRoleRevisionConflictError(
        'workspace',
        input.workspaceId,
        input.role,
        current.revision,
        actual,
      );
    }
    return this.getWorkspaceModelRole(input.workspaceId, input.role)!;
  }

  getAgentModelRole(agentId: string, role: NonChatModelRole): AgentModelRole | undefined {
    const row = this.db.get(
      'SELECT * FROM config_agent_model_roles WHERE agent_id = ? AND role = ?',
      agentId,
      role,
    );
    return row ? rowToAgentModelRole(row as unknown as AgentModelRoleRow) : undefined;
  }

  putAgentModelRole(
    input: AgentModelRoleInput,
    expectedRevision?: number,
  ): AgentModelRole {
    requireNonChatModelRole(input.role);
    const current = this.getAgentModelRole(input.agentId, input.role);
    const at = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new ModelRoleRevisionConflictError(
          'agent',
          input.agentId,
          input.role,
          expectedRevision,
          0,
        );
      }
      this.db.run(
        `INSERT INTO config_agent_model_roles (
          agent_id, role, model_id, revision, created_at, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?)`,
        input.agentId,
        input.role,
        input.modelId ?? null,
        at,
        at,
      );
      return this.getAgentModelRole(input.agentId, input.role)!;
    }
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new ModelRoleRevisionConflictError(
        'agent',
        input.agentId,
        input.role,
        requiredRevision,
        current.revision,
      );
    }
    const updated = this.db.run(
      `UPDATE config_agent_model_roles
       SET model_id = ?, revision = revision + 1, updated_at = ?
       WHERE agent_id = ? AND role = ? AND revision = ?`,
      input.modelId ?? null,
      at,
      input.agentId,
      input.role,
      current.revision,
    );
    if (updated.changes !== 1) {
      const actual = this.getAgentModelRole(input.agentId, input.role)?.revision ?? 0;
      throw new ModelRoleRevisionConflictError(
        'agent',
        input.agentId,
        input.role,
        current.revision,
        actual,
      );
    }
    return this.getAgentModelRole(input.agentId, input.role)!;
  }

  /**
   * One Agent PATCH that touches both the Agent row and its role rows commits
   * as a unit: a role-row failure (unknown role, revision conflict) must not
   * leave `config_agents` already updated with a stale override beside it.
   */
  updateAgentWithModelRoles(
    agentId: string,
    patch: ConfigAgentPatch,
    roles: readonly AgentModelRolePatch[],
    expectedRevision?: number,
  ): CustomAgentConfig {
    if (roles.length === 0) return this.updateAgent(agentId, patch, expectedRevision);
    return this.db.transaction(() => {
      const updated = this.updateAgent(agentId, patch, expectedRevision);
      for (const role of roles) {
        this.putAgentModelRole({
          agentId,
          role: role.role,
          ...(role.modelId ? { modelId: role.modelId } : {}),
        });
      }
      return updated;
    });
  }

  prepareChickpeaCutover(input: PrepareChickpeaCutoverInput): ChickpeaCutoverPreflight {
    const installation = this.getWorkspaceInstallation(input.workspaceId);
    if (!installation) throw new Error(`Unknown workspace installation ${input.workspaceId}`);
    if (!this.cutoverRow(input.workspaceId)) this.prepareCutoverRow(input.workspaceId, Date.now());
    const currentDefault = this.getWorkspaceModelDefault(input.workspaceId);
    const legacyEnvironmentModel = normalizedModelSpecifier(input.legacyEnvironmentModel);
    const cutover = this.requireCutoverRow(input.workspaceId);
    if (
      installation.runtimeContract === 'legacy' &&
      cutover.model_classification === 'model_missing' &&
      !currentDefault?.modelId &&
      legacyEnvironmentModel
    ) {
      this.db.transaction(() => {
        const at = Date.now();
        const revision = currentDefault?.revision ?? 0;
        if (currentDefault) {
          const updated = this.db.run(
            `UPDATE config_workspace_model_defaults
             SET model_id = ?, provenance = 'migrated_environment', revision = revision + 1,
                 last_changed_by_membership_id = NULL, updated_at = ?
             WHERE workspace_id = ? AND revision = ?`,
            legacyEnvironmentModel,
            at,
            input.workspaceId,
            revision,
          );
          if (updated.changes !== 1) throw new Error('Workspace default changed during cutover preparation');
        } else {
          this.insertWorkspaceModelDefault({
            workspaceId: input.workspaceId,
            modelId: legacyEnvironmentModel,
            provenance: 'migrated_environment',
          }, at);
        }
        const preparedDefault = this.getWorkspaceModelDefault(input.workspaceId)!;
        this.db.run(
          `UPDATE config_chickpea_cutovers
           SET model_classification = 'environment_default',
               prepared_default_revision = ?, prepared_at = ?
           WHERE workspace_id = ?`,
          preparedDefault.revision,
          at,
          input.workspaceId,
        );
      });
    }
    return this.preflightChickpeaCutover(input.workspaceId);
  }

  preflightChickpeaCutover(workspaceId: string): ChickpeaCutoverPreflight {
    const installation = this.getWorkspaceInstallation(workspaceId);
    if (!installation) throw new Error(`Unknown workspace installation ${workspaceId}`);
    if (!this.cutoverRow(workspaceId)) this.prepareCutoverRow(workspaceId, Date.now());
    const cutover = this.requireCutoverRow(workspaceId);
    const workspaceDefault = this.getWorkspaceModelDefault(workspaceId);
    const agents = this.listAgents();
    const userAgents = agents.filter(({ kind }) => kind === 'user');
    const systemAgents = agents.filter(({ kind }) => kind === 'system');
    const validChickpeaPrincipalCount = systemAgents.filter(
      ({ id }) => id === CHICKPEA_AGENT_ID,
    ).length;
    const collisions: ChickpeaCutoverPreflight['collisions'] = userAgents.flatMap((agent) => {
      const field = reservedAgentIdentityField({
        id: agent.id,
        name: agent.name,
        ...(agent.slackPresence
          ? { handle: agent.slackPresence.requestedHandle || agent.slackPresence.normalizedHandle }
          : {}),
      });
      return field ? [{ agentId: agent.id, field }] : [];
    });
    if (systemAgents.length !== validChickpeaPrincipalCount || validChickpeaPrincipalCount > 1) {
      for (const agent of systemAgents.filter(({ id }) => id !== CHICKPEA_AGENT_ID)) {
        collisions.push({ agentId: agent.id, field: 'system_principal' });
      }
    }
    const routeCount = Number(this.db.get(
      'SELECT COUNT(*) AS count FROM config_agent_thread_routes WHERE workspace_id = ?',
      workspaceId,
    )?.count ?? 0);
    const routeBackfillCount = Number(this.db.get(
      `SELECT COUNT(*) AS count FROM config_agent_thread_routes
       WHERE workspace_id = ? AND (owner_incarnation IS NULL OR owner_incarnation < 1)`,
      workspaceId,
    )?.count ?? 0);
    const starter = cutover.starter_agent_id
      ? userAgents.find(({ id }) => id === cutover.starter_agent_id)
      : undefined;
    const starterGeneration = Number(cutover.starter_agent_generation ?? 0);
    const starterPinClearCount = starter &&
      isSeedCloudflareModelPin(starter.model) &&
      Number(starter.configurationGeneration ?? 1) === starterGeneration
      ? 1
      : 0;
    const uncertainStarterPinCount = userAgents.some((agent) =>
      agent.id === 'agent_default' &&
      isSeedCloudflareModelPin(agent.model) &&
      !this.isUntouchedCloudflareStarter(agent)
    ) ? 1 : 0;
    const blockers: ChickpeaCutoverPreflight['blockers'] = [];
    if (!workspaceDefault?.modelId) blockers.push('workspace_default_missing');
    if (collisions.some(({ field }) => field !== 'system_principal')) {
      blockers.push('reserved_identity_collision');
    }
    const validSystemShape = systemAgents.length === validChickpeaPrincipalCount &&
      validChickpeaPrincipalCount <= 1;
    if (!validSystemShape) blockers.push('system_principal_invalid');
    return {
      workspaceId,
      state: cutoverState(cutover.state),
      runtimeContract: installation.runtimeContract,
      installationRevision: installation.revision,
      ...(workspaceDefault?.modelId ? { defaultModelId: workspaceDefault.modelId } : {}),
      defaultRevision: workspaceDefault?.revision ?? 0,
      defaultProvenance: workspaceDefault?.provenance ?? 'migration_pending',
      modelClassification: cutoverClassification(cutover.model_classification),
      systemPrincipalCount: systemAgents.length,
      validChickpeaPrincipalCount,
      routeCount,
      routeBackfillCount,
      pinnedAgentCount: userAgents.filter(({ model }) => Boolean(model)).length - starterPinClearCount,
      inheritingAgentCount: userAgents.filter(({ model }) => !model).length + starterPinClearCount,
      starterPinClearCount,
      uncertainStarterPinCount,
      collisions,
      blockers,
    };
  }

  activateChickpeaCutover(input: ActivateChickpeaCutoverInput): ChickpeaCutoverActivation {
    const current = this.getWorkspaceInstallation(input.workspaceId);
    if (!current) throw new Error(`Unknown workspace installation ${input.workspaceId}`);
    const existingCutover = this.cutoverRow(input.workspaceId);
    if (current.runtimeContract === 'chickpea-v1' && existingCutover?.activated_at) {
      return this.cutoverActivation(input.workspaceId, existingCutover);
    }
    const preflight = this.preflightChickpeaCutover(input.workspaceId);
    if (current.revision !== input.expectedInstallationRevision) {
      throw new Error(
        `Workspace installation ${input.workspaceId} changed (expected revision ${input.expectedInstallationRevision}, actual ${current.revision})`,
      );
    }
    if (preflight.defaultRevision !== input.expectedDefaultRevision) {
      throw new WorkspaceModelDefaultRevisionConflictError(
        input.workspaceId,
        input.expectedDefaultRevision,
        preflight.defaultRevision,
      );
    }
    if (!input.defaultReady || preflight.blockers.length > 0) {
      throw new Error(`Chickpea cutover preflight failed: ${[
        ...preflight.blockers,
        ...(!input.defaultReady ? ['workspace_default_not_ready'] : []),
      ].join(', ')}`);
    }
    return this.db.transaction(() => {
      const installation = this.getWorkspaceInstallation(input.workspaceId)!;
      const workspaceDefault = this.getWorkspaceModelDefault(input.workspaceId);
      if (installation.revision !== input.expectedInstallationRevision) {
        throw new Error(`Workspace installation ${input.workspaceId} changed during activation`);
      }
      if (workspaceDefault?.revision !== input.expectedDefaultRevision) {
        throw new WorkspaceModelDefaultRevisionConflictError(
          input.workspaceId,
          input.expectedDefaultRevision,
          workspaceDefault?.revision ?? 0,
        );
      }
      this.materializeChickpeaAgent();
      const routeBackfillCount = this.db.run(
        `UPDATE config_agent_thread_routes SET owner_incarnation = 1
         WHERE workspace_id = ? AND (owner_incarnation IS NULL OR owner_incarnation < 1)`,
        input.workspaceId,
      ).changes;
      const starterPinCleared = this.clearProvenStarterPin(input.workspaceId);
      const updated = this.db.run(
        `UPDATE config_workspace_installations
         SET runtime_contract = 'chickpea-v1', revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND revision = ? AND runtime_contract = 'legacy'`,
        Date.now(),
        input.workspaceId,
        input.expectedInstallationRevision,
      );
      if (updated.changes !== 1) throw new Error('Workspace contract changed during activation');
      const activatedAt = Date.now();
      this.db.run(
        `UPDATE config_chickpea_cutovers
         SET state = 'activated', activated_at = ?, rolled_back_at = NULL,
             route_backfill_count = ?, starter_pin_cleared = ?
         WHERE workspace_id = ?`,
        activatedAt,
        routeBackfillCount,
        starterPinCleared ? 1 : 0,
        input.workspaceId,
      );
      return this.cutoverActivation(input.workspaceId, this.requireCutoverRow(input.workspaceId));
    });
  }

  rollbackChickpeaCutover(input: RollbackChickpeaCutoverInput): ChickpeaCutoverPreflight {
    const current = this.getWorkspaceInstallation(input.workspaceId);
    if (!current) throw new Error(`Unknown workspace installation ${input.workspaceId}`);
    if (current.runtimeContract === 'legacy') return this.preflightChickpeaCutover(input.workspaceId);
    if (current.revision !== input.expectedInstallationRevision) {
      throw new Error(
        `Workspace installation ${input.workspaceId} changed (expected revision ${input.expectedInstallationRevision}, actual ${current.revision})`,
      );
    }
    this.db.transaction(() => {
      const restoredStarterPin = this.restoreCutoverStarterPin(input.workspaceId);
      const updated = this.db.run(
        `UPDATE config_workspace_installations
         SET runtime_contract = 'legacy', revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND revision = ? AND runtime_contract = 'chickpea-v1'`,
        Date.now(),
        input.workspaceId,
        input.expectedInstallationRevision,
      );
      if (updated.changes !== 1) throw new Error('Workspace contract changed during rollback');
      this.db.run(
        `UPDATE config_chickpea_cutovers
         SET state = 'rolled_back', rolled_back_at = ?,
             starter_pin_cleared = CASE WHEN ? = 1 THEN 0 ELSE starter_pin_cleared END
         WHERE workspace_id = ?`,
        Date.now(),
        restoredStarterPin ? 1 : 0,
        input.workspaceId,
      );
    });
    return this.preflightChickpeaCutover(input.workspaceId);
  }

  setWorkspaceDefaultAgent(
    workspaceId: string,
    agentId: string,
    expectedRevision?: number,
  ): WorkspaceInstallation {
    const current = this.getWorkspaceInstallation(workspaceId);
    if (!current) throw new Error(`Unknown workspace installation ${workspaceId}`);
    this.requireActiveUserAgent(agentId);
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new Error(
        `Workspace installation ${workspaceId} changed (expected revision ${requiredRevision}, actual ${current.revision})`,
      );
    }
    const updated = this.db.run(
      `UPDATE config_workspace_installations
       SET default_agent_id = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND revision = ?`,
      agentId,
      Date.now(),
      workspaceId,
      current.revision,
    );
    if (updated.changes !== 1) throw new Error(`Workspace installation ${workspaceId} changed`);
    return this.getWorkspaceInstallation(workspaceId)!;
  }

  archiveAgent(
    agentId: string,
    options: {
      replacementDefaultAgentId?: string;
      expectedRevision?: number;
      expectedCredentialIncarnation?: string;
    } = {},
  ): CustomAgentConfig {
    const current = this.getAgent(agentId);
    this.requireMutableUserAgent(current);
    if (!current.credentialIncarnation) throw new Error(`Agent ${agentId} has no credential incarnation`);
    const currentCredentialIncarnation = current.credentialIncarnation;
    if (options.expectedCredentialIncarnation !== undefined &&
        currentCredentialIncarnation !== options.expectedCredentialIncarnation) {
      throw new AgentRevisionConflictError(
        agentId,
        options.expectedRevision ?? current.revision,
        current.revision,
      );
    }
    // Archive is an idempotent desired-state operation. In particular, never
    // replace the original snapshot with an empty one on a delivery retry.
    if (current.lifecycle === 'archived') return current;
    const requiredRevision = options.expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new AgentRevisionConflictError(agentId, requiredRevision, current.revision);
    }
    const installations = this.listWorkspaceInstallations().filter(
      (installation) => installation.defaultAgentId === agentId,
    );
    if (installations.length > 0 && !options.replacementDefaultAgentId) {
      throw new Error(`Archiving ${agentId} requires a replacement default Agent`);
    }
    if (options.replacementDefaultAgentId) {
      this.requireActiveUserAgent(options.replacementDefaultAgentId);
    }
    return this.db.transaction(() => {
      for (const installation of installations) {
        this.setWorkspaceDefaultAgent(
          installation.workspaceId,
          options.replacementDefaultAgentId!,
          installation.revision,
        );
      }
      const now = Date.now();
      // An unresolved start of a recipe's schedules is cancelled, never
      // finished: the routines it staged go before the snapshot is taken, so a
      // restore brings back neither them nor the setup that waited.
      this.cancelRecipeStart(agentId);
      this.routinesInTransaction()?.dropAgentEvents(agentId);
      const channelGrants = this.db.all(
        `SELECT * FROM config_agent_channel_grants
         WHERE agent_id = ?
         ORDER BY workspace_id, channel_id, agent_id`,
        agentId,
      ) as unknown as AgentChannelGrantRow[];
      const pausedScheduleIds = this.db
        .all(
          `SELECT schedule_id FROM config_agent_schedule_references
           WHERE agent_id = ? AND (
             state = 'active' OR (
               state = 'needs_attention' AND connection_pause_account_ids_json <> '[]' AND
               connection_pause_preserves_state = 0
             )
           )
           ORDER BY schedule_id`,
          agentId,
        )
        .map((row) => String(row.schedule_id));
      this.db.run(
        `INSERT INTO config_agent_archive_snapshots (
          agent_id, channel_grants_json, paused_schedule_ids_json, created_at
        ) VALUES (?, ?, ?, ?)`,
        agentId,
        JSON.stringify(channelGrants),
        JSON.stringify(pausedScheduleIds),
        now,
      );
      const updated = this.db.run(
        `UPDATE config_agents
         SET lifecycle = 'archived', enabled = 0, archived_at = ?,
             pending_setup_json = NULL,
             configuration_generation = configuration_generation + 1,
             revision = revision + 1
         WHERE id = ? AND revision = ? AND credential_incarnation = ?`,
        now,
        agentId,
        current.revision,
        currentCredentialIncarnation,
      );
      if (updated.changes !== 1) {
        throw new AgentRevisionConflictError(agentId, current.revision, this.getAgent(agentId).revision);
      }
      this.db.run('DELETE FROM config_agent_channel_grants WHERE agent_id = ?', agentId);
      this.db.run(
        `UPDATE config_agent_schedule_references
         SET state = 'paused', revision = revision + 1, updated_at = ?
         WHERE agent_id = ? AND (
           state = 'active' OR (
             state = 'needs_attention' AND connection_pause_account_ids_json <> '[]' AND
             connection_pause_preserves_state = 0
           )
         )`,
        now,
        agentId,
      );
      return this.getAgent(agentId);
    });
  }

  restoreAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): CustomAgentConfig {
    const current = this.getAgent(agentId);
    this.requireMutableUserAgent(current);
    if (!current.credentialIncarnation) throw new Error(`Agent ${agentId} has no credential incarnation`);
    const currentCredentialIncarnation = current.credentialIncarnation;
    if (expectedCredentialIncarnation !== undefined &&
        currentCredentialIncarnation !== expectedCredentialIncarnation) {
      throw new AgentRevisionConflictError(
        agentId,
        expectedRevision ?? current.revision,
        current.revision,
      );
    }
    // Restoring an already-active Agent is also idempotent and must not bump
    // its configuration generation on a retry.
    if (current.lifecycle !== 'archived') return current;
    const requiredRevision = expectedRevision ?? current.revision;
    if (requiredRevision !== current.revision) {
      throw new AgentRevisionConflictError(agentId, requiredRevision, current.revision);
    }
    return this.db.transaction(() => {
      const snapshot = this.db.get(
        'SELECT * FROM config_agent_archive_snapshots WHERE agent_id = ?',
        agentId,
      ) as unknown as AgentArchiveSnapshotRow | undefined;
      if (!snapshot) {
        throw new Error(
          `Agent ${agentId} has no archive snapshot; use a fresh Agent-first deployment`,
        );
      }
      const channelGrants = parseArchiveChannelGrants(snapshot.channel_grants_json, agentId);
      const pausedScheduleIds = parseArchiveScheduleIds(snapshot.paused_schedule_ids_json, agentId);
      // A store on code older than the pending setup archives without
      // clearing it. A restore here clears it then, with what its start staged.
      this.cancelRecipeStart(agentId);
      const updated = this.db.run(
        `UPDATE config_agents
         SET lifecycle = 'active', enabled = 1, archived_at = NULL,
             pending_setup_json = NULL,
             configuration_generation = configuration_generation + 1,
             revision = revision + 1
         WHERE id = ? AND revision = ? AND credential_incarnation = ?`,
        agentId,
        current.revision,
        currentCredentialIncarnation,
      );
      if (updated.changes !== 1) throw new Error(`Agent ${agentId} changed`);
      for (const grant of channelGrants) {
        this.db.run(
          `INSERT INTO config_agent_channel_grants (
            workspace_id, channel_id, agent_id, revision, status,
            created_by_membership_id, channel_label, channel_is_private,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          grant.workspace_id,
          grant.channel_id,
          grant.agent_id,
          grant.revision,
          grant.status,
          grant.created_by_membership_id,
          grant.channel_label,
          grant.channel_is_private,
          grant.created_at,
          grant.updated_at,
        );
      }
      const now = Date.now();
      for (const scheduleId of pausedScheduleIds) {
        if (!this.getAgentScheduleReference(scheduleId)) continue;
        this.db.run(
          `UPDATE config_agent_schedule_references
           SET state = CASE
                 WHEN connection_pause_account_ids_json = '[]' THEN 'active'
                 ELSE 'needs_attention'
               END,
               revision = revision + 1, updated_at = ?
           WHERE schedule_id = ? AND agent_id = ? AND state = 'paused'`,
          now,
          scheduleId,
          agentId,
        );
      }
      this.db.run('DELETE FROM config_agent_archive_snapshots WHERE agent_id = ?', agentId);
      return this.getAgent(agentId);
    });
  }

  listAgentChannelGrants(workspaceId?: string, channelId?: string): AgentChannelGrant[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(workspaceId);
    }
    if (channelId) {
      clauses.push('channel_id = ?');
      params.push(channelId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .all(
        `SELECT * FROM config_agent_channel_grants${where}
         ORDER BY workspace_id, channel_id, agent_id`,
        ...params,
      )
      .map((row) => rowToAgentChannelGrant(row as unknown as AgentChannelGrantRow));
  }

  putAgentChannelGrant(
    input: AgentChannelGrantInput,
    expectedRevision?: number,
  ): AgentChannelGrant {
    if (input.status === 'pending') {
      const agent = this.getAgent(input.agentId);
      this.requireMutableUserAgent(agent);
      if (agent.lifecycle === 'archived') {
        throw new Error(`Agent ${input.agentId} is not active`);
      }
    } else {
      this.requireActiveUserAgent(input.agentId);
    }
    const current = this.db.get(
      `SELECT * FROM config_agent_channel_grants
       WHERE workspace_id = ? AND channel_id = ? AND agent_id = ?`,
      input.workspaceId,
      input.channelId,
      input.agentId,
    ) as unknown as AgentChannelGrantRow | undefined;
    const now = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new Error(`Agent Channel grant changed (expected revision ${expectedRevision}, actual 0)`);
      }
      this.db.run(
        `INSERT INTO config_agent_channel_grants (
          workspace_id, channel_id, agent_id, revision, status,
          created_by_membership_id, channel_label, channel_is_private,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        input.workspaceId,
        input.channelId,
        input.agentId,
        input.status,
        input.createdByMembershipId,
        input.channelLabel ?? null,
        input.channelIsPrivate === undefined ? null : input.channelIsPrivate ? 1 : 0,
        now,
        now,
      );
    } else {
      const requiredRevision = expectedRevision ?? Number(current.revision);
      if (requiredRevision !== Number(current.revision)) {
        throw new Error(
          `Agent Channel grant changed (expected revision ${requiredRevision}, actual ${current.revision})`,
        );
      }
      this.db.run(
        `UPDATE config_agent_channel_grants
         SET status = ?, created_by_membership_id = ?, channel_label = ?,
             channel_is_private = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND channel_id = ? AND agent_id = ? AND revision = ?`,
        input.status,
        input.createdByMembershipId,
        input.channelLabel ?? null,
        input.channelIsPrivate === undefined ? null : input.channelIsPrivate ? 1 : 0,
        now,
        input.workspaceId,
        input.channelId,
        input.agentId,
        current.revision,
      );
    }
    return this.listAgentChannelGrants(input.workspaceId, input.channelId).find(
      (grant) => grant.agentId === input.agentId,
    )!;
  }

  deleteAgentChannelGrant(workspaceId: string, channelId: string, agentId: string): boolean {
    return this.db.run(
      `DELETE FROM config_agent_channel_grants
       WHERE workspace_id = ? AND channel_id = ? AND agent_id = ?`,
      workspaceId,
      channelId,
      agentId,
    ).changes === 1;
  }

  getAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): AgentThreadRoute | undefined {
    const row = this.db.get(
      `SELECT * FROM config_agent_thread_routes
       WHERE workspace_id = ? AND channel_id = ? AND thread_ts = ?`,
      workspaceId,
      channelId,
      threadTs,
    );
    return row ? rowToAgentThreadRoute(row as unknown as AgentThreadRouteRow) : undefined;
  }

  putAgentThreadRoute(input: AgentThreadRouteInput, expectedRevision?: number): AgentThreadRoute {
    this.requireActiveAgent(input.agentId);
    const current = this.getAgentThreadRoute(input.workspaceId, input.channelId, input.threadTs);
    const now = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new Error(`Agent thread route changed (expected revision ${expectedRevision}, actual 0)`);
      }
      this.db.run(
        `INSERT INTO config_agent_thread_routes (
          workspace_id, channel_id, thread_ts, agent_id, agent_generation,
          owner_incarnation, transfer_message_ts, previous_agent_id,
          handoff_context_json, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        input.workspaceId,
        input.channelId,
        input.threadTs,
        input.agentId,
        input.agentGeneration,
        input.ownerIncarnation ?? 1,
        input.handoff?.transferMessageTs ?? null,
        input.handoff?.previousAgentId ?? null,
        input.handoff?.context === undefined ? null : JSON.stringify(input.handoff.context),
        now,
      );
    } else {
      const requiredRevision = expectedRevision ?? current.revision;
      if (requiredRevision !== current.revision) {
        throw new Error(
          `Agent thread route changed (expected revision ${requiredRevision}, actual ${current.revision})`,
        );
      }
      const updated = this.db.run(
        `UPDATE config_agent_thread_routes
         SET agent_id = ?, agent_generation = ?, owner_incarnation = ?,
             transfer_message_ts = ?, previous_agent_id = ?, handoff_context_json = ?,
             revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND channel_id = ? AND thread_ts = ? AND revision = ?`,
        input.agentId,
        input.agentGeneration,
        input.ownerIncarnation ?? current.ownerIncarnation,
        input.handoff?.transferMessageTs ?? current.handoff?.transferMessageTs ?? null,
        input.handoff?.previousAgentId ?? current.handoff?.previousAgentId ?? null,
        input.handoff?.context !== undefined
          ? JSON.stringify(input.handoff.context)
          : current.handoff
            ? current.handoff.context === undefined
              ? null
              : JSON.stringify(current.handoff.context)
            : null,
        now,
        input.workspaceId,
        input.channelId,
        input.threadTs,
        current.revision,
      );
      if (updated.changes !== 1) throw new Error('Agent thread route changed');
    }
    return this.getAgentThreadRoute(input.workspaceId, input.channelId, input.threadTs)!;
  }

  deleteAgentThreadRoute(workspaceId: string, channelId: string, threadTs: string): boolean {
    return this.db.transaction(() => {
      this.deleteSlackPublicContextRoot(workspaceId, channelId, threadTs);
      return this.db.run(
        `DELETE FROM config_agent_thread_routes
         WHERE workspace_id = ? AND channel_id = ? AND thread_ts = ?`,
        workspaceId,
        channelId,
        threadTs,
      ).changes === 1;
    });
  }

  // Older readers select every context row. Keep only the key and original
  // activity time of deleted messages, outside the record those readers see.
  private installSlackPublicContextDeletions(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_slack_public_context_deletions (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        root_ts TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, channel_id, root_ts, message_ts)
      )`,
    );
    this.db.transaction(() => {
      if (tableColumns(this.db, 'config_slack_public_context').has('deleted')) {
        this.db.run(
          `-- contract: Preserve earlier inline deletions as keys before removing their blank context rows.
           INSERT OR IGNORE INTO config_slack_public_context_deletions
           SELECT workspace_id, channel_id, root_ts, message_ts, updated_at
           FROM config_slack_public_context WHERE deleted = 1`,
        );
      }
      // Slack identifies a message within its channel, even when the deletion
      // arrived without a thread. An older writer may have learned its parent.
      this.db.run(
        `-- contract: Remove replays of exactly the unplaced public deletions from either writer.
         DELETE FROM config_slack_public_context
         WHERE root_ts <> '' AND (workspace_id, channel_id, message_ts) IN (
           SELECT workspace_id, channel_id, message_ts FROM config_slack_public_context_deletions
           WHERE root_ts = '' AND channel_id GLOB 'C*'
           UNION ALL
           SELECT workspace_id, channel_id, message_ts FROM config_slack_public_context
           WHERE root_ts = '' AND channel_id GLOB 'C*' AND public_reply = 'withdrawn'
         )`,
      );
      // A build unaware of fences could have accepted a replay in the meantime.
      this.db.run(
        `-- contract: Remove only exact fenced messages, including replays accepted by an older writer.
         DELETE FROM config_slack_public_context
         WHERE (workspace_id, channel_id, root_ts, message_ts) IN (
           SELECT workspace_id, channel_id, root_ts, message_ts FROM config_slack_public_context_deletions
         )`,
      );
    });
  }

  listSlackPublicContext(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): SlackPublicContextEntry[] {
    const now = Date.now();
    this.pruneExpiredSlackPublicContext(now);
    const rows = this.db.all(
      `SELECT * FROM config_slack_public_context
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ?
         AND public_reply IS NOT 'withdrawn'
       ORDER BY CAST(message_ts AS REAL), message_ts`,
      workspaceId,
      channelId,
      rootTs,
    ) as unknown as SlackPublicContextRow[];
    // The sweep is throttled; an expired thread is never read in between.
    const cutoff = now - SLACK_PUBLIC_CONTEXT_RETENTION_MS;
    if (!rows.some((row) => Number(row.updated_at) >= cutoff)) return [];
    return rows.map(rowToSlackPublicContext);
  }

  listRecentSlackPublicContext(input: RecentSlackPublicContextInput): SlackPublicContextEntry[] {
    const watermark = Number(input.beforeMessageTs);
    if (!Number.isFinite(watermark) || !Number.isFinite(input.limit) || input.limit <= 0) return [];
    const limit = Math.min(Math.floor(input.limit), MAX_SLACK_PUBLIC_HANDOFF_MESSAGES);
    const now = Date.now();
    this.pruneExpiredSlackPublicContext(now);
    // Only threads still within retention, as the throttled sweep may lag.
    return this.db.all(
      `SELECT * FROM config_slack_public_context
       WHERE workspace_id = ? AND channel_id = ? AND role = 'agent' AND agent_id = ?
         AND CAST(message_ts AS REAL) <= ?
         AND root_ts IN (
           SELECT root_ts FROM config_slack_public_context
           WHERE workspace_id = ? AND channel_id = ?
           GROUP BY root_ts HAVING MAX(updated_at) >= ?
         )
       ORDER BY CAST(message_ts AS REAL) DESC, message_ts DESC LIMIT ?`,
      input.workspaceId,
      input.channelId,
      input.agentId,
      watermark,
      input.workspaceId,
      input.channelId,
      now - SLACK_PUBLIC_CONTEXT_RETENTION_MS,
      limit,
    ).map((row) => rowToSlackPublicContext(row as unknown as SlackPublicContextRow));
  }

  listRecentSlackAgentReplies(input: RecentSlackAgentRepliesInput): RecentSlackAgentReply[] {
    const since = Number(input.sinceMessageTs);
    if (!Number.isFinite(since)) return [];
    const now = Date.now();
    this.pruneExpiredSlackPublicContext(now);
    // SQLite returns message_ts from the row holding each group's maximum.
    return this.db.all(
      `SELECT agent_id, message_ts, MAX(CAST(message_ts AS REAL)) AS newest
       FROM config_slack_public_context
       WHERE workspace_id = ? AND channel_id = ? AND role = 'agent' AND agent_id IS NOT NULL
         AND CAST(message_ts AS REAL) >= ?
         AND root_ts IN (
           SELECT root_ts FROM config_slack_public_context
           WHERE workspace_id = ? AND channel_id = ?
           GROUP BY root_ts HAVING MAX(updated_at) >= ?
         )
       GROUP BY agent_id
       ORDER BY newest DESC`,
      input.workspaceId,
      input.channelId,
      since,
      input.workspaceId,
      input.channelId,
      now - SLACK_PUBLIC_CONTEXT_RETENTION_MS,
    ).map((row) => ({ agentId: String(row.agent_id), messageTs: String(row.message_ts) }));
  }

  putSlackPublicContext(input: SlackPublicContextEntryInput): SlackPublicContextEntry {
    const row = validatedSlackPublicContextRow(input);
    if (this.retiredWebConversation(input)) throw new Error('channel_not_found');
    const withdrawn = this.withdrawnBeforeThreadKnown(input);
    if (withdrawn) return withdrawn;
    if (input.agentId) this.getAgent(input.agentId);
    const now = Date.now();
    // Only a write that names an Agent replaces an Agent's row. Slack sends an
    // install's own app each post it made under an Agent's name back as a bot
    // message with no author user, which reads as an app's; that copy must not
    // relabel the message. The Agent's own edits come through the delivery path.
    // A delivery takes the row even from a copy that already carries Slack's
    // edit: Slack's events for a post can all land before its delivery's write.
    const write = this.db.run(
      `INSERT INTO config_slack_public_context (
        workspace_id, channel_id, root_ts, message_ts, role, text, agent_id, content_version_ts,
        author_kind, author_id, author_name, files_json, images_json, file_refs_json, gap_before_ts, public_reply, reply_to_ts, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM config_slack_public_context_deletions
        WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?
      )
      ON CONFLICT(workspace_id, channel_id, root_ts, message_ts) DO UPDATE SET
        role = excluded.role,
        text = excluded.text,
        agent_id = excluded.agent_id,
        content_version_ts = excluded.content_version_ts,
        author_kind = COALESCE(excluded.author_kind, config_slack_public_context.author_kind),
        author_id = COALESCE(excluded.author_id, config_slack_public_context.author_id),
        author_name = COALESCE(excluded.author_name, config_slack_public_context.author_name),
        files_json = COALESCE(excluded.files_json, config_slack_public_context.files_json),
        images_json = COALESCE(excluded.images_json, config_slack_public_context.images_json),
        file_refs_json = COALESCE(excluded.file_refs_json, config_slack_public_context.file_refs_json),
        gap_before_ts = COALESCE(config_slack_public_context.gap_before_ts, excluded.gap_before_ts),
        public_reply = excluded.public_reply,
        reply_to_ts = COALESCE(excluded.reply_to_ts, config_slack_public_context.reply_to_ts),
        updated_at = excluded.updated_at
      WHERE config_slack_public_context.public_reply IS NOT 'withdrawn' AND
        (config_slack_public_context.role <> 'agent' OR excluded.role = 'agent') AND
        (excluded.role = 'agent' OR config_slack_public_context.content_version_ts IS NULL OR
         (excluded.content_version_ts IS NOT NULL AND
          CAST(excluded.content_version_ts AS REAL) >= CAST(config_slack_public_context.content_version_ts AS REAL)))`,
      ...slackPublicContextValues(input, row),
      now,
      input.workspaceId, input.channelId, input.rootTs, input.messageTs,
    );
    if (!write.changes) {
      const { workspaceId, channelId, rootTs, messageTs } = input;
      const deleted = this.db.get(
        `SELECT updated_at FROM config_slack_public_context_deletions
         WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?`,
        workspaceId, channelId, rootTs, messageTs,
      );
      if (deleted) {
        this.pruneExpiredSlackPublicContext(now);
        return { workspaceId, channelId, rootTs, messageTs, role: 'human', text: '', updatedAt: Number(deleted.updated_at) };
      }
    }
    // Retention is root-scoped: one recent message keeps the bounded public
    // handoff ledger for that root intact, while a root with no activity for
    // 30 days is removed as a unit. The write above makes the current root
    // active before this opportunistic sweep runs.
    this.pruneExpiredSlackPublicContext(now);
    this.trimSlackPublicContextRoot(input.workspaceId, input.channelId, input.rootTs);
    const stored = this.db.get(
      `SELECT * FROM config_slack_public_context
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?`,
      input.workspaceId,
      input.channelId,
      input.rootTs,
      input.messageTs,
    );
    if (!stored) throw new Error('Slack public context was not stored');
    return rowToSlackPublicContext(stored as unknown as SlackPublicContextRow);
  }

  /**
   * Rows an Agent read from Slack before the record held them, such as the
   * alert at a thread's root. A row the record already has is left alone: it
   * may carry a newer edit or an Agent attribution a Slack read cannot.
   * Agent rows are never seeded: only the delivery path can name their
   * Agent. Invalid rows are skipped, never fatal.
   */
  seedSlackPublicContext(inputs: SlackPublicContextEntryInput[]): number {
    if (inputs.length === 0) return 0;
    if (inputs.length > MAX_STORED_SLACK_PUBLIC_CONTEXT_ROWS) {
      throw new Error('Slack public context seed exceeds the thread record bound');
    }
    const now = Date.now();
    return this.db.transaction(() => {
      let added = 0;
      const roots = new Set<string>();
      for (const input of inputs) {
        if (input.role === 'agent' || this.retiredWebConversation(input) || this.withdrawnBeforeThreadKnown(input)) continue;
        let row;
        try { row = validatedSlackPublicContextRow(input); } catch { continue; }
        added += this.db.run(
          `INSERT INTO config_slack_public_context (
            workspace_id, channel_id, root_ts, message_ts, role, text, agent_id, content_version_ts,
            author_kind, author_id, author_name, files_json, images_json, file_refs_json, gap_before_ts, public_reply, reply_to_ts, updated_at
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM config_slack_public_context_deletions
            WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?
          )
          ON CONFLICT(workspace_id, channel_id, root_ts, message_ts) DO NOTHING`,
          ...slackPublicContextValues(input, row),
          now,
          input.workspaceId, input.channelId, input.rootTs, input.messageTs,
        ).changes;
        roots.add(JSON.stringify([input.workspaceId, input.channelId, input.rootTs]));
      }
      if (added === 0) return 0;
      for (const root of roots) {
        const [workspaceId, channelId, rootTs] = JSON.parse(root) as [string, string, string];
        this.trimSlackPublicContextRoot(workspaceId, channelId, rootTs);
      }
      return added;
    });
  }

  /** A retired web conversation's thread record takes no late write: what it held is kept as a DM thread's is. */
  private retiredWebConversation(input: Pick<SlackPublicContextEntryInput, 'workspaceId' | 'channelId'>): boolean {
    return isWebConversationId(input.channelId) && webConversationIsRetired(this.db, input.workspaceId, input.channelId);
  }

  /** Keep the newest rows of one thread within the bound; the root row always stays. */
  private trimSlackPublicContextRoot(
    workspaceId: string, channelId: string, rootTs: string,
    table: 'config_slack_public_context' | 'config_slack_public_context_deletions' = 'config_slack_public_context',
  ): void {
    const rootStored = Boolean(this.db.get(
      `SELECT 1 AS present FROM ${table}
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = root_ts`,
      workspaceId,
      channelId,
      rootTs,
    ));
    this.db.run(
      `DELETE FROM ${table}
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts <> root_ts
         AND message_ts NOT IN (
           SELECT message_ts FROM ${table}
           WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts <> root_ts
           ORDER BY CAST(message_ts AS REAL) DESC, message_ts DESC
           LIMIT ?
         )`,
      workspaceId,
      channelId,
      rootTs,
      workspaceId,
      channelId,
      rootTs,
      MAX_STORED_SLACK_PUBLIC_CONTEXT_ROWS - (rootStored ? 1 : 0),
    );
  }

  /**
   * The 30-day sweep scans every thread, so it runs at most once a minute
   * per store rather than on every read and write. A thread therefore lives
   * up to a minute past its expiry; nothing depends on the exact moment.
   */
  private pruneExpiredSlackPublicContext(now: number): void {
    if (now - this.slackPublicContextPrunedAt < SLACK_PUBLIC_CONTEXT_PRUNE_INTERVAL_MS) return;
    this.slackPublicContextPrunedAt = now;
    // A recent visible row keeps every fence on that thread. If the
    // last message was removed, its timestamp still bounds the replay window.
    this.db.run(
      `DELETE FROM config_slack_public_context_deletions
       WHERE (workspace_id, channel_id, root_ts) IN (
         SELECT workspace_id, channel_id, root_ts FROM config_slack_public_context_deletions
         GROUP BY workspace_id, channel_id, root_ts HAVING MAX(updated_at) < ?
       ) AND NOT EXISTS (
         SELECT 1 FROM config_slack_public_context AS live
         WHERE live.workspace_id = config_slack_public_context_deletions.workspace_id
           AND live.channel_id = config_slack_public_context_deletions.channel_id
           AND live.root_ts = config_slack_public_context_deletions.root_ts AND live.updated_at >= ?
       )`,
      now - SLACK_PUBLIC_CONTEXT_RETENTION_MS, now - SLACK_PUBLIC_CONTEXT_RETENTION_MS,
    );
    this.db.run(
      `DELETE FROM config_slack_public_context
       WHERE (workspace_id, channel_id, root_ts) IN (
         SELECT workspace_id, channel_id, root_ts
         FROM config_slack_public_context
         GROUP BY workspace_id, channel_id, root_ts
         HAVING MAX(updated_at) < ?
       )`,
      now - SLACK_PUBLIC_CONTEXT_RETENTION_MS,
    );
  }

  private withdrawnBeforeThreadKnown(input: SlackPublicContextEntryInput): SlackPublicContextEntry | undefined {
    if (!input.channelId.startsWith('C')) return;
    const { workspaceId, channelId, messageTs } = input;
    const marker = this.db.get(
      `WITH markers AS (
         SELECT message_ts, updated_at FROM config_slack_public_context_deletions
         WHERE workspace_id = ? AND channel_id = ? AND root_ts = ''
         UNION ALL
         SELECT message_ts, updated_at FROM config_slack_public_context
         WHERE workspace_id = ? AND channel_id = ? AND root_ts = '' AND public_reply = 'withdrawn'
       )
       SELECT message_ts, updated_at FROM markers WHERE message_ts = ? OR CAST(? AS REAL) <= (
         SELECT CAST(message_ts AS REAL) FROM markers ORDER BY CAST(message_ts AS REAL) DESC LIMIT 1 OFFSET ?
       ) ORDER BY message_ts = ? DESC LIMIT 1`,
      workspaceId, channelId, workspaceId, channelId, messageTs, messageTs, MAX_STORED_SLACK_PUBLIC_CONTEXT_ROWS - 1, messageTs,
    );
    if (!marker) return;
    if (marker.message_ts === messageTs) {
      this.db.run(
        `DELETE FROM config_slack_public_context
         WHERE workspace_id = ? AND channel_id = ? AND message_ts = ? AND root_ts <> ''`,
        workspaceId, channelId, messageTs,
      );
    } else if (this.db.get(
      'SELECT 1 FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?',
      workspaceId, channelId, input.rootTs, messageTs,
    )) return; // The conservative cutoff alone must never hide an existing message.
    return { workspaceId, channelId, rootTs: input.rootTs, messageTs, role: 'human', text: '', updatedAt: Number(marker.updated_at) };
  }

  deleteSlackPublicContextMessage(
    workspaceId: string,
    channelId: string,
    rootTs: string,
    messageTs: string,
  ): boolean {
    return this.db.transaction(() => {
      const isPublic = channelId.startsWith('C');
      const parent = isPublic && rootTs === messageTs ? this.db.get(
        'SELECT root_ts FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND message_ts = ?',
        workspaceId, channelId, messageTs,
      ) : undefined;
      const thread = parent ? String(parent.root_ts) : rootTs;
      const key = [workspaceId, channelId, thread, messageTs];
      const row = this.db.get(
        'SELECT updated_at FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?',
        ...key,
      );
      if (!row && (!isPublic || this.db.get(
        'SELECT 1 FROM config_slack_public_context_deletions WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?',
        ...key,
      ))) return false;
      const recorded = row?.updated_at ?? this.db.get(
        'SELECT MAX(updated_at) AS at FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND root_ts = ?',
        workspaceId, channelId, thread,
      )?.at;
      // A Slack deletion can arrive before the message, without its thread timestamp.
      if (recorded == null && !this.db.get(
        "SELECT 1 FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND root_ts > '' LIMIT 1",
        workspaceId, channelId,
      )) return false;
      const root = recorded == null ? '' : thread;
      this.db.run(
        `INSERT OR REPLACE INTO config_slack_public_context_deletions
          (workspace_id, channel_id, root_ts, message_ts, updated_at) VALUES (?, ?, ?, ?, ?)`,
        workspaceId, channelId, root, messageTs, recorded == null ? Date.now() : Number(recorded),
      );
      if (row) this.db.run(
        'DELETE FROM config_slack_public_context WHERE workspace_id = ? AND channel_id = ? AND root_ts = ? AND message_ts = ?',
        ...key,
      );
      this.trimSlackPublicContextRoot(workspaceId, channelId, root, 'config_slack_public_context_deletions');
      return true;
    });
  }

  deleteSlackPublicContextRoot(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): number {
    this.db.run(
      `DELETE FROM config_slack_public_context_deletions
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ?`,
      workspaceId, channelId, rootTs,
    );
    return this.db.run(
      `DELETE FROM config_slack_public_context
       WHERE workspace_id = ? AND channel_id = ? AND root_ts = ?`,
      workspaceId,
      channelId,
      rootTs,
    ).changes;
  }

  listConnectionAccounts(workspaceId: string): ConnectionAccount[] {
    return this.db
      .all('SELECT * FROM config_connection_accounts WHERE workspace_id = ? ORDER BY id', workspaceId)
      .map((row) => rowToConnectionAccount(row as unknown as ConnectionAccountRow));
  }

  putConnectionAccount(
    submitted: ConnectionAccountInput,
    expectedRevision?: number,
  ): ConnectionAccount {
    validateConnectionAccountInput(submitted);
    const input = submitted.policy.kind === 'mcp'
      ? { ...submitted, policy: { ...submitted.policy, url: canonicalMcpServerUrl(submitted.policy.url) } }
      : submitted;
    // Only applySignInGroup adds an account to a sign-in group or changes the
    // fields its members share; one member may still change its own fields.
    if (input.policy.kind === 'managed' && input.lifecycle !== 'revoked') {
      const adapterId = input.policy.adapterId.trim().toLowerCase();
      const holders = this.liveManagedAccounts(adapterId, input.policy.accountRef);
      if (holders.length > 0 && holders.every(({ id }) => id !== input.id)) {
        throw new ManagedRemoteAccountAlreadyUsedError(adapterId, input.policy.accountRef);
      }
    }
    const row = this.db.get(
      'SELECT * FROM config_connection_accounts WHERE id = ?',
      input.id,
    ) as unknown as ConnectionAccountRow | undefined;
    const current = row && rowToConnectionAccount(row);
    if (current?.policy.kind === 'managed' && current.lifecycle !== 'revoked' &&
        input.lifecycle !== 'revoked') {
      const adapterId = current.policy.adapterId.trim().toLowerCase();
      const siblings = this.liveManagedAccounts(adapterId, current.policy.accountRef)
        .filter(({ id }) => id !== current.id);
      if (siblings.some((sibling) => !sameSignInGroup(sibling, input))) {
        throw new ManagedSignInGroupConflictError(adapterId, current.policy.accountRef);
      }
    }
    return this.writeConnectionAccount(input, expectedRevision);
  }

  private writeConnectionAccount(
    submitted: ConnectionAccountInput,
    expectedRevision?: number,
  ): ConnectionAccount {
    const normalized = withKeySendingItsLegacyFieldsSay(withoutStaleAttention(submitted));
    const input = { ...normalized, policy: withoutStaleSignInServer(normalized.policy) };
    const current = this.db.get(
      'SELECT * FROM config_connection_accounts WHERE id = ?',
      input.id,
    ) as unknown as ConnectionAccountRow | undefined;
    if (current && this.disconnectReserved(input.id)) {
      throw new ConnectionAccountRevisionConflictError(input.id, expectedRevision ?? 0, current.revision);
    }
    refuseV2SlotsUnderEnvOverride(input, current && rowToConnectionAccount(current).policy);
    const now = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new ConnectionAccountRevisionConflictError(input.id, expectedRevision, 0);
      }
      this.db.run(
        `INSERT INTO config_connection_accounts (
          id, workspace_id, revision, owner_kind, owner_membership_id, created_by_membership_id,
          provider_id, label, purpose, identity_json, policy_json, secret_ref_id, lifecycle,
          created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.workspaceId,
        input.ownerKind,
        input.ownerMembershipId ?? null,
        input.createdByMembershipId,
        input.providerId,
        input.label,
        input.purpose ?? null,
        input.identity ? JSON.stringify(input.identity) : null,
        JSON.stringify(input.policy),
        input.secretRefId,
        input.lifecycle,
        now,
        now,
      );
    } else {
      if (
        current.workspace_id !== input.workspaceId ||
        current.owner_kind !== input.ownerKind ||
        (current.owner_membership_id ?? undefined) !== input.ownerMembershipId ||
        current.created_by_membership_id !== input.createdByMembershipId ||
        current.provider_id !== input.providerId ||
        current.secret_ref_id !== input.secretRefId
      ) {
        throw new Error('Connection account ownership and secret reference are immutable');
      }
      const requiredRevision = expectedRevision ?? Number(current.revision);
      if (requiredRevision !== Number(current.revision)) {
        throw new ConnectionAccountRevisionConflictError(
          input.id,
          requiredRevision,
          Number(current.revision),
        );
      }
      this.db.run(
        `UPDATE config_connection_accounts
         SET label = ?, purpose = ?, identity_json = ?, policy_json = ?, lifecycle = ?,
             revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`,
        input.label,
        input.purpose ?? null,
        input.identity ? JSON.stringify(input.identity) : null,
        JSON.stringify(input.policy),
        input.lifecycle,
        now,
        input.id,
        current.revision,
      );
    }
    return this.listConnectionAccounts(input.workspaceId).find((account) => account.id === input.id)!;
  }

  /** Every non-revoked managed account holding one remote account, in any workspace. */
  private liveManagedAccounts(normalizedAdapterId: string, accountRef: string): ConnectionAccount[] {
    return this.db.all(
      `SELECT * FROM config_connection_accounts
       WHERE lifecycle <> 'revoked'
         AND json_extract(policy_json, '$.kind') = 'managed'
         AND lower(trim(json_extract(policy_json, '$.adapterId'))) = ?
         AND json_extract(policy_json, '$.accountRef') = ?
       ORDER BY id`,
      normalizedAdapterId,
      accountRef,
    ).map((row) => rowToConnectionAccount(row as unknown as ConnectionAccountRow));
  }

  createAgentOwnedConnection(input: AgentOwnedConnectionInput): AgentOwnedConnection {
    requireMatchingInitialBinding(input);
    return this.db.transaction(() => {
      const account = this.putConnectionAccount(input.account, 0);
      const binding = this.putAgentConnectionBindingRow(input.binding);
      return { account, binding };
    });
  }

  private disconnectReserved(id: string): boolean {
    return Boolean(this.db.get('SELECT 1 FROM config_meta WHERE key = ?', 'unused_disconnect:' + id));
  }

  /** Reserve an unattached account before any remote revocation or secret deletion. */
  beginUnusedDisconnect(id: string, revision: number): ConnectionAccount | undefined {
    return this.db.transaction(() => {
      if (this.getAgentConnectionBindingForAccount(id)) return undefined;
      const row = this.db.get('SELECT * FROM config_connection_accounts WHERE id = ?', id) as unknown as ConnectionAccountRow | undefined;
      if (!row || row.revision !== revision || row.lifecycle === 'revoked') return undefined;
      // If a Worker died, only a newly confirmed removal may take over. The old
      // revision can no longer finish and ordinary edits and binds stay fenced.
      if (this.disconnectReserved(id)) {
        if (row.lifecycle !== 'needs_attention' || Date.now() - row.updated_at < UNUSED_DISCONNECT_RETRY_MS) return undefined;
        this.db.run('DELETE FROM config_meta WHERE key = ?', 'unused_disconnect:' + id);
      }
      const account = rowToConnectionAccount(row);
      const reserved = this.putConnectionAccount({ ...account, lifecycle: 'needs_attention' }, revision);
      this.db.run('INSERT INTO config_meta (key, value) VALUES (?, ?)', 'unused_disconnect:' + id, String(reserved.revision));
      return reserved;
    });
  }

  /** Release the fence and change state together. A failed write keeps the fence. */
  finishUnusedDisconnect(id: string, revision: number, lifecycle: ConnectionAccount['lifecycle']): ConnectionAccount {
    return this.db.transaction(() => {
      const row = this.db.get('SELECT * FROM config_connection_accounts WHERE id = ?', id) as unknown as ConnectionAccountRow | undefined;
      if (!row || row.revision !== revision || !this.db.run(
        'DELETE FROM config_meta WHERE key = ? AND value = ?', 'unused_disconnect:' + id, String(revision),
      ).changes) throw new ConnectionAccountRevisionConflictError(id, revision, row?.revision ?? 0);
      return this.writeConnectionAccount({ ...rowToConnectionAccount(row), lifecycle }, revision);
    });
  }

  /** The provider can take seconds to answer. Commit both limits only if neither side moved. */
  saveManagedSelection(
    account: ConnectionAccount, expected: AgentConnectionBinding, next: AgentConnectionBindingInput,
  ): AgentOwnedConnection | undefined {
    return this.db.transaction(() => {
      const current = this.getAgentConnectionBindingForAccount(account.id);
      if (!current || account.policy.kind !== 'managed' || expected.connectionAccountId !== account.id ||
          next.connectionAccountId !== account.id || next.agentId !== expected.agentId ||
          !sameAgentConnectionBinding(current, expected)) return undefined;
      const agent = this.getAgent(current.agentId);
      if (!agent.enabled || agent.lifecycle === 'archived') return undefined;
      const row = this.db.get('SELECT revision FROM config_connection_accounts WHERE id = ?', account.id);
      if (Number(row?.revision) !== account.revision) return undefined;
      return {
        account: this.putConnectionAccount(account, account.revision),
        binding: this.putAgentConnectionBindingRow({ ...current, resourceConstraints: next.resourceConstraints ?? {} }),
      };
    });
  }

  applySignInGroup(change: SignInGroupChange): ConnectionAccount[] {
    const adapterId = change.adapterId.trim().toLowerCase();
    const conflict = () => new ManagedSignInGroupConflictError(adapterId, change.accountRef);
    return this.db.transaction(() => {
      const members = this.liveManagedAccounts(adapterId, change.accountRef);
      const requested = new Map(change.members.map((member) => [member.connectionAccountId, member]));
      if (members.length === 0 || requested.size !== change.members.length ||
          requested.size !== members.length || members.some(({ id }) => !requested.has(id))) {
        throw conflict();
      }
      for (const member of members) {
        const { expectedRevision } = requested.get(member.id)!;
        if (member.revision !== expectedRevision) {
          throw new ConnectionAccountRevisionConflictError(member.id, expectedRevision, member.revision);
        }
      }
      if (change.shared.accountRef !== change.accountRef &&
          this.liveManagedAccounts(adapterId, change.shared.accountRef).length > 0) {
        throw new ManagedRemoteAccountAlreadyUsedError(adapterId, change.shared.accountRef);
      }
      for (const member of members) {
        if (member.policy.kind !== 'managed') throw conflict();
        const allowedCapabilities = requested.get(member.id)!.allowedCapabilities;
        const next: ConnectionAccountInput = {
          ...member,
          policy: withSignInGroupPolicy(
            allowedCapabilities
              ? { ...member.policy, allowedCapabilities: [...allowedCapabilities] }
              : member.policy,
            change.shared,
          ),
          lifecycle: change.lifecycle ?? member.lifecycle,
        };
        validateConnectionAccountInput(next);
        this.writeConnectionAccount(next, member.revision);
      }
      if (change.join) {
        const { account } = change.join;
        requireMatchingInitialBinding(change.join);
        validateConnectionAccountInput(account);
        if (account.policy.kind !== 'managed' || account.lifecycle === 'revoked' ||
            account.policy.accountRef !== change.shared.accountRef ||
            MANAGED_CONNECTOR_CATALOG.connector(account.policy.toolkit)?.sharedSignIn !== true) {
          throw new ManagedRemoteAccountAlreadyUsedError(adapterId, change.shared.accountRef);
        }
        // A disconnect holds its row at needs_attention until the remote account
        // is deleted; a join in that window would adopt a sign-in that is going away.
        if (members.some((member) => member.lifecycle !== 'ready')) throw conflict();
        this.writeConnectionAccount(account, 0);
        this.putAgentConnectionBindingRow(change.join.binding);
      }
      const group = this.liveManagedAccounts(adapterId, change.shared.accountRef);
      if (group.length !== members.length + (change.join ? 1 : 0) ||
          group.some((account) => !sameSignInGroup(account, group[0]!))) {
        throw conflict();
      }
      return group;
    });
  }

  releaseSignInReference(input: {
    connectionAccountId: string;
    expectedRevision: number;
  }): SignInReferenceRelease {
    return this.db.transaction(() => {
      const row = this.db.get(
        'SELECT * FROM config_connection_accounts WHERE id = ?',
        input.connectionAccountId,
      ) as unknown as ConnectionAccountRow | undefined;
      if (!row) throw new Error(`Unknown connection account ${input.connectionAccountId}`);
      const account = rowToConnectionAccount(row);
      if (account.revision !== input.expectedRevision) {
        throw new ConnectionAccountRevisionConflictError(account.id, input.expectedRevision, account.revision);
      }
      if (account.policy.kind !== 'managed' || account.lifecycle === 'revoked') {
        throw new Error('Only a live managed connection account holds a sign-in');
      }
      const holders = this.liveManagedAccounts(
        account.policy.adapterId.trim().toLowerCase(),
        account.policy.accountRef,
      );
      if (holders.every(({ id }) => id === account.id)) return { kind: 'last_reference' as const };
      // A sibling keeps the remote sign-in. This transaction ends the reservation.
      this.db.run('DELETE FROM config_meta WHERE key = ? AND value = ?', 'unused_disconnect:' + account.id, String(account.revision));
      return {
        kind: 'released' as const,
        account: this.writeConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision),
      };
    });
  }

  listAgentConnectionBindings(agentId: string): AgentConnectionBinding[] {
    return this.db
      .all('SELECT * FROM config_agent_connection_bindings WHERE agent_id = ? ORDER BY connection_account_id', agentId)
      .map((row) => rowToAgentConnectionBinding(row as unknown as AgentConnectionBindingRow));
  }

  getAgentConnectionBindingForAccount(
    connectionAccountId: string,
  ): AgentConnectionBinding | undefined {
    const row = this.db.get(
      'SELECT * FROM config_agent_connection_bindings WHERE connection_account_id = ?',
      connectionAccountId,
    ) as unknown as AgentConnectionBindingRow | undefined;
    return row ? rowToAgentConnectionBinding(row) : undefined;
  }

  putAgentConnectionBinding(input: AgentConnectionBindingInput): AgentConnectionBinding {
    return this.db.transaction(() => this.putAgentConnectionBindingRow(input));
  }

  putAgentConnectionBindingIfUnchanged(
    expected: AgentConnectionBinding,
    next: AgentConnectionBindingInput,
    expectedAccountRevision?: number,
  ): AgentConnectionBinding | undefined {
    if (next.connectionAccountId !== expected.connectionAccountId) {
      throw new Error('A binding is compared and written for one connection account');
    }
    return this.db.transaction(() => {
      if (expectedAccountRevision !== undefined) {
        const account = this.db.get('SELECT revision FROM config_connection_accounts WHERE id = ?', expected.connectionAccountId);
        if (Number(account?.revision) !== expectedAccountRevision) return undefined;
      }
      const current = this.getAgentConnectionBindingForAccount(expected.connectionAccountId);
      return current && sameAgentConnectionBinding(current, expected)
        ? this.putAgentConnectionBindingRow(next)
        : undefined;
    });
  }

  private putAgentConnectionBindingRow(input: AgentConnectionBindingInput): AgentConnectionBinding {
    this.requireActiveUserAgent(input.agentId);
    const account = this.db.get(
      'SELECT provider_id, workspace_id, lifecycle, revision FROM config_connection_accounts WHERE id = ?',
      input.connectionAccountId,
    );
    if (!account) throw new Error(`Unknown connection account ${input.connectionAccountId}`);
    if (String(account.provider_id) !== input.providerId) {
      throw new Error(`Connection account ${input.connectionAccountId} does not use ${input.providerId}`);
    }
    const installation = this.listWorkspaceInstallations()[0];
    if (installation && installation.workspaceId !== String(account.workspace_id)) {
      throw new Error(
        `Connection account ${input.connectionAccountId} belongs to workspace ` +
        `${String(account.workspace_id)}, not ${installation.workspaceId}`,
      );
    }
    const existing = this.getAgentConnectionBindingForAccount(input.connectionAccountId);
    if (!existing && (account.lifecycle === 'revoked' || this.disconnectReserved(input.connectionAccountId))) {
      throw new Error('An unavailable connection account cannot be attached to an Agent.');
    }
    if (existing && existing.agentId !== input.agentId) {
      throw new ConnectionAccountAlreadyBoundError(input.connectionAccountId, existing.agentId);
    }
    const now = Date.now();
    const resourceConstraints = normalizeBindingResourceConstraints(input.resourceConstraints);
    const resourceLabels = normalizeBindingResourceLabels(input.resourceLabels, resourceConstraints);
    try {
      this.db.run(
        `INSERT INTO config_agent_connection_bindings (
          agent_id, connection_account_id, provider_id, allowed_capabilities_json,
          resource_constraints_json, resource_labels_json, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, connection_account_id) DO UPDATE SET
          provider_id = excluded.provider_id,
          allowed_capabilities_json = excluded.allowed_capabilities_json,
          resource_constraints_json = excluded.resource_constraints_json,
          resource_labels_json = excluded.resource_labels_json,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
        input.agentId,
        input.connectionAccountId,
        input.providerId,
        JSON.stringify([...new Set(input.allowedCapabilities)]),
        JSON.stringify(resourceConstraints),
        Object.keys(resourceLabels).length > 0 ? JSON.stringify(resourceLabels) : null,
        input.enabled ? 1 : 0,
        now,
        now,
      );
    } catch (error) {
      const winner = this.getAgentConnectionBindingForAccount(input.connectionAccountId);
      if (winner && winner.agentId !== input.agentId) {
        throw new ConnectionAccountAlreadyBoundError(input.connectionAccountId, winner.agentId);
      }
      throw error;
    }
    return this.getAgentConnectionBindingForAccount(input.connectionAccountId)!;
  }

  listAgentScheduleReferences(agentId: string): AgentScheduleReference[] {
    return this.db
      .all('SELECT * FROM config_agent_schedule_references WHERE agent_id = ? ORDER BY schedule_id', agentId)
      .map((row) => rowToAgentScheduleReference(row as unknown as AgentScheduleReferenceRow));
  }

  getAgentScheduleReference(scheduleId: string): AgentScheduleReference | undefined {
    const row = this.db.get(
      'SELECT * FROM config_agent_schedule_references WHERE schedule_id = ?',
      scheduleId,
    ) as unknown as AgentScheduleReferenceRow | undefined;
    return row ? rowToAgentScheduleReference(row) : undefined;
  }

  putAgentScheduleReference(
    input: AgentScheduleReferenceInput,
    expectedRevision?: number,
  ): AgentScheduleReference {
    const destination = normalizeScheduleReferenceDestination(input);
    const current = this.db.get(
      'SELECT * FROM config_agent_schedule_references WHERE schedule_id = ?',
      input.scheduleId,
    ) as unknown as AgentScheduleReferenceRow | undefined;
    if (current && String(current.agent_id) === input.agentId) {
      // Provider reconciliation and other lifecycle maintenance must be able to
      // update an existing schedule while its user Agent is archived. Creating
      // or moving a schedule still requires an active user-configured Agent,
      // and the product-owned Chickpea Agent can never own scheduled work.
      this.requireMutableUserAgent(this.getAgent(input.agentId));
    } else {
      this.requireActiveUserAgent(input.agentId);
    }
    const now = Date.now();
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new Error(`Agent schedule reference changed (expected revision ${expectedRevision}, actual 0)`);
      }
      this.db.run(
        `INSERT INTO config_agent_schedule_references (
          schedule_id, agent_id, workspace_id, channel_id, destination_kind,
          destination_binding_digest, created_by_membership_id,
          runs_as_membership_id, authority_receipt_id,
          required_connection_account_ids_json, connection_pause_account_ids_json,
          connection_pause_preserves_state, bound_routine_version, state, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        input.scheduleId,
        input.agentId,
        input.workspaceId,
        input.channelId,
        destination.kind,
        destination.bindingDigest,
        input.createdByMembershipId,
        input.runsAsMembershipId,
        input.authorityReceiptId,
        JSON.stringify(input.requiredConnectionAccountIds),
        JSON.stringify(input.connectionPauseAccountIds ?? []),
        input.connectionPausePreservesState ? 1 : 0,
        input.boundRoutineVersion ?? null,
        input.state,
        now,
        now,
      );
    } else {
      const requiredRevision = expectedRevision ?? Number(current.revision);
      if (requiredRevision !== Number(current.revision)) {
        throw new Error(
          `Agent schedule reference changed (expected revision ${requiredRevision}, actual ${current.revision})`,
        );
      }
      if (input.createdByMembershipId !== current.created_by_membership_id) {
        throw new Error('A schedule creator is immutable');
      }
      if (
        (input.runsAsMembershipId !== current.runs_as_membership_id ||
          input.agentId !== current.agent_id) &&
        input.authorityReceiptId === current.authority_receipt_id
      ) {
        throw new Error('Schedule authority reassignment requires a new receipt');
      }
      if (
        destination.kind !== (current.destination_kind ?? 'channel') ||
        destination.bindingDigest !== (current.destination_binding_digest ?? null)
      ) {
        throw new Error('A schedule destination binding is immutable');
      }
      if (
        destination.kind === 'direct_thread' &&
        (input.workspaceId !== current.workspace_id || input.channelId !== current.channel_id)
      ) {
        throw new Error('A direct schedule destination is immutable');
      }
      this.db.run(
        `UPDATE config_agent_schedule_references
         SET agent_id = ?, workspace_id = ?, channel_id = ?, destination_kind = ?,
             destination_binding_digest = ?, created_by_membership_id = ?,
             runs_as_membership_id = ?, authority_receipt_id = ?,
             required_connection_account_ids_json = ?, connection_pause_account_ids_json = ?,
             connection_pause_preserves_state = ?, bound_routine_version = ?, state = ?,
             revision = revision + 1, updated_at = ?
         WHERE schedule_id = ? AND revision = ?`,
        input.agentId,
        input.workspaceId,
        input.channelId,
        destination.kind,
        destination.bindingDigest,
        input.createdByMembershipId,
        input.runsAsMembershipId,
        input.authorityReceiptId,
        JSON.stringify(input.requiredConnectionAccountIds),
        JSON.stringify(input.connectionPauseAccountIds ?? []),
        input.connectionPausePreservesState ? 1 : 0,
        input.boundRoutineVersion ?? null,
        input.state,
        now,
        input.scheduleId,
        current.revision,
      );
    }
    return this.listAgentScheduleReferences(input.agentId).find(
      (reference) => reference.scheduleId === input.scheduleId,
    )!;
  }

  retireAgentScheduleReference(scheduleId: string): boolean {
    const result = this.db.run(
      `UPDATE config_agent_schedule_references
       SET state = 'archived', revision = revision + 1, updated_at = ?
       WHERE schedule_id = ? AND state <> 'archived'`,
      Date.now(),
      scheduleId,
    );
    return result.changes === 1;
  }

  listAgents(): CustomAgentConfig[] {
    return this.db
      .all('SELECT * FROM config_agents ORDER BY id')
      .map((row) => rowToAgent(row as unknown as AgentRow));
  }

  listAgentAppBots(): AgentAppBot[] {
    return agentAppBots(this.db
      .all("SELECT id, name, slack_presence_json FROM config_agents WHERE agent_kind = 'user' ORDER BY id")
      .map((row) => {
        const { id, name, slack_presence_json } = row as unknown as Pick<AgentRow, 'id' | 'name' | 'slack_presence_json'>;
        return { id, slackPresence: parseAgentSlackPresence(slack_presence_json, id, name) };
      }));
  }

  listUserAgents(): CustomAgentConfig[] {
    return this.db
      .all("SELECT * FROM config_agents WHERE agent_kind = 'user' ORDER BY id")
      .map((row) => rowToAgent(row as unknown as AgentRow));
  }

  summarizeAdoptionInventory(): AdoptionInventorySummary {
    const workspaces = this.listWorkspaceInstallations()
      .filter(({ health }) => health !== 'revoked');
    const agents = this.listUserAgents();
    return {
      workspaceCount: workspaces.length,
      userAgentCount: agents.length,
      readyConnectionCount: workspaces.flatMap(({ workspaceId }) =>
        this.listConnectionAccounts(workspaceId)
      ).filter(({ lifecycle }) => lifecycle === 'ready').length,
      enabledScheduleCount: agents.flatMap(({ id }) =>
        this.listAgentScheduleReferences(id)
      ).filter(({ scheduleId, state }) => state === 'active' && !isEventTriggerId(scheduleId)).length,
    };
  }

  getAgent(agentId: string): CustomAgentConfig {
    const row = this.db.get('SELECT * FROM config_agents WHERE id = ?', agentId);
    if (!row) {
      throw new UnknownAgentError(agentId);
    }
    return rowToAgent(row as unknown as AgentRow);
  }

  getAgentFirstAsk(agentId: string): string | null {
    const row = this.db.get('SELECT first_ask FROM config_agents WHERE id = ?', agentId);
    if (!row) throw new UnknownAgentError(agentId);
    return typeof row.first_ask === 'string' ? storedFirstAsk(row.first_ask) ?? null : null;
  }

  materializeChickpeaAgent(): CustomAgentConfig {
    const existing = this.db.get('SELECT * FROM config_agents WHERE id = ?', CHICKPEA_AGENT_ID);
    if (existing) {
      const agent = rowToAgent(existing as unknown as AgentRow);
      if (agent.kind !== 'system') {
        throw new Error('The Chickpea system identity is already claimed by a user Agent');
      }
      return agent;
    }
    const chickpea = createChickpeaAgent();
    const inserted = this.insertAgent(chickpea, { allowSystem: true });
    if (inserted.changes !== 1) throw new Error('Chickpea was not materialized');
    return this.getAgent(CHICKPEA_AGENT_ID);
  }

  createAgent(
    agent: AgentCreateInput,
    creationFence?: AgentCreationFence,
    firstAsk?: string,
  ): CustomAgentConfig {
    validateUserAgent(agent);
    if (creationFence &&
        !validAgentCredentialIncarnation(creationFence.credentialIncarnation)) {
      throw new Error('Agent creation credential incarnation is invalid');
    }
    const ask = storedFirstAsk(firstAsk);
    let inserted;
    try {
      inserted = this.db.transaction(() => this.insertAgent(agent, {
        ...(creationFence
          ? { credentialIncarnation: creationFence.credentialIncarnation }
          : {}),
        ...(ask ? { firstAsk: ask } : {}),
      }));
    } catch (err) {
      if (isConstraintViolation(err)) {
        throw new AgentExistsError(agent.id);
      }
      throw err;
    }
    if (inserted.changes !== 1) {
      throw new Error(`Agent ${agent.id} was not created`);
    }
    return this.getAgent(agent.id);
  }

  /** In the caller's transaction (agent-recipe-store.ts): a recipe's Agent and its pending setup, as one row. */
  insertRecipeAgent(agent: AgentCreateInput, pendingSetup: string | null, creationFence?: AgentCreationFence): void {
    validateUserAgent(agent);
    if (creationFence && !validAgentCredentialIncarnation(creationFence.credentialIncarnation)) {
      throw new Error('Agent creation credential incarnation is invalid');
    }
    const inserted = this.insertAgent(agent, {
      ...(creationFence ? { credentialIncarnation: creationFence.credentialIncarnation } : {}),
      pendingSetup,
    });
    if (inserted.changes !== 1) throw new Error(`Agent ${agent.id} was not created`);
  }

  // The recipe side loads on first use (agent-recipe-store.ts), as the routine store's day posts do.
  async getAgentPendingSetup(agentId: string): Promise<AgentPendingSetupRead> {
    return (await import('./agent-recipe-store.ts')).getAgentPendingSetup(this, agentId);
  }

  async updateAgentPendingSetup(
    agentId: string,
    pendingSetup: StoredAgentPendingSetup | null,
    expectedRevision: number,
  ): Promise<AgentPendingSetupWrite> {
    return (await import('./agent-recipe-store.ts')).updateAgentPendingSetup(this, agentId, pendingSetup, expectedRevision);
  }

  async getAgentRecipeCreate(key: AgentRecipeCreateKey): Promise<AgentRecipeCreateRecord | null> {
    return (await import('./agent-recipe-store.ts')).getAgentRecipeCreate(this, key);
  }

  async createAgentFromRecipe(input: CreateAgentFromRecipeInput): Promise<AgentRecipeCreateResult> {
    return (await import('./agent-recipe-store.ts')).createAgentFromRecipe(this, input);
  }

  updateAgent(agentId: string, patch: ConfigAgentPatch, expectedRevision?: number): CustomAgentConfig {
    const current = this.getAgent(agentId);
    this.requireMutableUserAgent(current);
    if (!current.credentialIncarnation) throw new Error(`Agent ${agentId} has no credential incarnation`);
    const currentCredentialIncarnation = current.credentialIncarnation;
    const actualRevision = current.revision;
    const requiredRevision = expectedRevision ?? actualRevision;
    if (requiredRevision !== actualRevision) {
      throw new AgentRevisionConflictError(agentId, requiredRevision, actualRevision);
    }
    const model = patch.model === undefined ? (current.model ?? null) : patch.model;
    const modelEffort = agentModelEffortAfterPatch(current, patch);
    const { credentialRequirements, credentialResets, ...persistedPatch } = patch;
    if (credentialRequirements?.agent !== undefined &&
        currentCredentialIncarnation !== credentialRequirements.agent) {
      throw new AgentRevisionConflictError(agentId, requiredRevision, actualRevision);
    }
    for (const [connectionId, credentialRef] of Object.entries(credentialRequirements?.mcp ?? {})) {
      if (current.mcpServers.find(({ id }) => id === connectionId)?.credentialRef !== credentialRef) {
        throw new AgentConnectionCredentialConflictError(agentId, 'mcp', connectionId);
      }
    }
    for (const [connectionId, credentialRef] of Object.entries(credentialRequirements?.api ?? {})) {
      if (current.apiConnections.find(({ id }) => id === connectionId)?.credentialRef !== credentialRef) {
        throw new AgentConnectionCredentialConflictError(agentId, 'api', connectionId);
      }
    }
    const next = { ...current, ...persistedPatch, id: agentId };
    next.mcpServers = reconcileMcpCredentialRefs(
      current.mcpServers,
      next.mcpServers,
      new Set(credentialResets?.mcp ?? []),
    );
    next.apiConnections = reconcileApiCredentialRefs(
      current.apiConnections,
      next.apiConnections,
      new Set(credentialResets?.api ?? []),
    );
    const previousAvatar = current.slackPresence?.avatar;
    const presence = next.slackPresence;
    if (presence) {
      let avatar = { ...presence.avatar };
      if (avatar.kind === 'generated' && !isDefaultAgentAvatarSeed(avatar.seed ?? '')) {
        avatar = {
          kind: 'generated',
          revision: Math.max(avatar.revision, (previousAvatar?.revision ?? 0) + 1),
          seed: this.nextAgentAvatarSeed(agentId),
        };
      }
      const history = [...(previousAvatar?.generatedSeedHistory ?? [])];
      if (previousAvatar?.kind === 'generated' &&
          (avatar.kind !== 'generated' || avatar.seed !== previousAvatar.seed)) {
        if (avatar.revision <= previousAvatar.revision) {
          throw new Error('A changed avatar requires a new immutable revision');
        }
        history.push({
          throughRevision: previousAvatar.revision,
          seed: previousAvatar.seed ?? agentId,
        });
      }
      next.slackPresence = {
        ...presence,
        avatar: { ...avatar, ...(history.length ? { generatedSeedHistory: history } : {}) },
      };
    }
    // A disabled Agent keeps its Channel grants; routing treats it as
    // unavailable until it is enabled again.
    validateUserAgent(next);
    const write = this.db.run(
      `UPDATE config_agents
       SET name = ?, description = ?, instructions = ?, enabled = ?, lifecycle = ?,
           creator_membership_id = ?, edit_policy = ?, unplaced_dm_access = ?,
           configuration_generation = ?, slack_presence_json = ?, archived_at = ?, model = ?,
           model_effort = ?,
           skills_json = ?, mcp_servers_json = ?, api_connections_json = ?, repositories_json = ?,
           website_logins_json = ?, revision = revision + 1
       WHERE id = ? AND revision = ? AND credential_incarnation = ?`,
      next.name,
      next.description ?? null,
      next.instructions,
      next.enabled ? 1 : 0,
      next.lifecycle ?? (next.enabled ? 'active' : 'archived'),
      next.creatorMembershipId ?? null,
      next.editPolicy ?? 'creator_and_admins',
      next.unplacedDmAccess ?? null,
      (current.configurationGeneration ?? 1) + 1,
      JSON.stringify(next.slackPresence ?? defaultAgentSlackPresence(next.id, next.name)),
      next.archivedAt ?? null,
      model,
      modelEffort ?? null,
      JSON.stringify(next.skills),
      JSON.stringify(next.mcpServers),
      JSON.stringify(next.apiConnections),
      JSON.stringify(next.repositories),
      JSON.stringify(next.websiteLogins ?? []),
      agentId,
      requiredRevision,
      currentCredentialIncarnation,
    );
    if (write.changes !== 1) {
      const latest = this.getAgent(agentId);
      throw new AgentRevisionConflictError(agentId, requiredRevision, latest.revision);
    }
    const updated = this.getAgent(agentId);
    if (updated.revision !== requiredRevision + 1 ||
        updated.credentialIncarnation !== currentCredentialIncarnation) {
      throw new AgentRevisionConflictError(agentId, requiredRevision, updated.revision);
    }
    return updated;
  }

  markOAuthReauthorizationRequired(target: OAuthReauthorizationTarget): boolean {
    const agent = this.getAgent(target.agentId);
    if (target.expectedRevision !== undefined && agent.revision !== target.expectedRevision) {
      return false;
    }
    if (target.lane === 'mcp') {
      const index = agent.mcpServers.findIndex(
        (connection) =>
          connection.id === target.connectionId &&
          target.credentialRef !== undefined &&
          connection.credentialRef === target.credentialRef &&
          connection.authMode === 'oauth' &&
          sameMcpServerUrl(connection.url, target.serverUrl),
      );
      if (index < 0) return false;
      const mcpServers = agent.mcpServers.slice();
      const { identity: _identity, ...connection } = mcpServers[index]!;
      mcpServers[index] = {
        ...connection,
        lifecycleStatus: 'pending',
        statusText: 'Reconnect required',
      };
      return this.db.run(
        'UPDATE config_agents SET mcp_servers_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
        JSON.stringify(mcpServers),
        target.agentId,
        agent.revision,
      ).changes === 1;
    }

    const index = agent.apiConnections.findIndex(
      (connection) =>
        connection.id === target.connectionId &&
        target.credentialRef !== undefined &&
        connection.credentialRef === target.credentialRef &&
        connection.authMode === 'oauth' &&
        connection.oauthProvider === target.provider,
    );
    if (index < 0) return false;
    const apiConnections = agent.apiConnections.slice();
    const { identity: _identity, ...connection } = apiConnections[index]!;
    apiConnections[index] = {
      ...connection,
      lifecycleStatus: 'pending',
      statusText: 'Reconnect required',
    };
    return this.db.run(
      'UPDATE config_agents SET api_connections_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
      JSON.stringify(apiConnections),
      target.agentId,
      agent.revision,
    ).changes === 1;
  }

  markApiCredentialReady(target: ApiCredentialTarget): boolean {
    const agent = this.getAgent(target.agentId);
    const index = agent.apiConnections.findIndex(
      (connection) =>
        connection.id === target.connectionId &&
        connection.credentialRef === target.credentialRef &&
        connection.authMode !== 'oauth' &&
        connection.lifecycleStatus === 'pending',
    );
    if (index < 0) return false;
    const apiConnections = agent.apiConnections.slice();
    apiConnections[index] = {
      ...apiConnections[index]!,
      lifecycleStatus: 'ready',
      statusText: 'Connected',
      readyRevision: agent.revision + 1,
    };
    return this.db.run(
      'UPDATE config_agents SET api_connections_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
      JSON.stringify(apiConnections),
      target.agentId,
      agent.revision,
    ).changes === 1;
  }

  deleteAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): boolean {
    return this.db.transaction(() => {
      const current = this.getAgent(agentId);
      this.requireMutableUserAgent(current);
      if (!current.credentialIncarnation) throw new Error(`Agent ${agentId} has no credential incarnation`);
      const currentCredentialIncarnation = current.credentialIncarnation;
      const requiredRevision = expectedRevision ?? current.revision;
      if (requiredRevision !== current.revision ||
          (expectedCredentialIncarnation !== undefined &&
            currentCredentialIncarnation !== expectedCredentialIncarnation)) {
        throw new AgentRevisionConflictError(agentId, requiredRevision, current.revision);
      }
      this.requireAgentHasNoBlockingReferences(agentId);
      this.deleteRevokedAgentConnectionBindings(agentId);
      this.deleteAgentThreadRoutes(agentId);
      this.deleteAgentSchedules(agentId);
      // A deleted Agent's web conversations end with it, deleted in this transaction.
      retireWebConversationsOf(this.db, { agentId }, Date.now());
      const deleted = this.db.run(
        'DELETE FROM config_agents WHERE id = ? AND revision = ? AND credential_incarnation = ?',
        agentId,
        requiredRevision,
        currentCredentialIncarnation,
      );
      if (deleted.changes === 1) return true;
      const actual = this.getAgent(agentId).revision;
      throw new AgentRevisionConflictError(agentId, requiredRevision, actual);
    });
  }

  deleteAgentWithMemory(
    agentId: string,
    idempotencyKey: string,
    expectedRevision: number,
    expectedCredentialIncarnation: string,
    memory: MemoryStoreLogic = new MemoryStoreLogic(this.db),
  ): boolean {
    return this.db.transaction(() => {
      const replay = this.db.get(
        `SELECT agent_id, credential_incarnation
         FROM config_agent_deletion_receipts WHERE idempotency_key = ?`,
        idempotencyKey,
      );
      if (replay) {
        if (replay.agent_id !== agentId) {
          throw new Error('Agent deletion idempotency key belongs to another Agent.');
        }
        if (replay.credential_incarnation !== expectedCredentialIncarnation) {
          const replacement = this.getAgent(agentId);
          throw new AgentRevisionConflictError(agentId, expectedRevision, replacement.revision);
        }
        return true;
      }
      const current = this.getAgent(agentId);
      this.requireMutableUserAgent(current);
      if (current.revision !== expectedRevision ||
          current.credentialIncarnation !== expectedCredentialIncarnation) {
        throw new AgentRevisionConflictError(agentId, expectedRevision, current.revision);
      }
      this.requireAgentHasNoBlockingReferences(agentId);
      this.deleteRevokedAgentConnectionBindings(agentId);
      this.deleteAgentThreadRoutes(agentId);
      this.deleteAgentSchedules(agentId);
      // A deleted Agent's web conversations end with it, deleted in this transaction.
      retireWebConversationsOf(this.db, { agentId }, Date.now());
      const deleted = this.db.run(
        'DELETE FROM config_agents WHERE id = ? AND revision = ? AND credential_incarnation = ?',
        agentId,
        expectedRevision,
        expectedCredentialIncarnation,
      );
      if (deleted.changes !== 1) {
        const actual = this.getAgent(agentId).revision;
        throw new AgentRevisionConflictError(agentId, expectedRevision, actual);
      }
      memory.deleteAgentMemoryRows(agentId);
      this.db.run(
        `INSERT INTO config_agent_deletion_receipts (
          idempotency_key, workspace_id, agent_id, credential_incarnation, deleted_at
         ) VALUES (?, ?, ?, ?, ?)`,
        idempotencyKey, '*', agentId, expectedCredentialIncarnation, Date.now(),
      );
      return true;
    });
  }

  listChannels(): ChannelConfig[] {
    return this.db
      .all('SELECT * FROM config_channels ORDER BY workspace_id, channel_id')
      .map((row) => rowToChannel(row as unknown as ChannelRow));
  }

  getChannel(workspaceId: string, channelId: string): ChannelConfig | undefined {
    const row = this.db.get(
      'SELECT * FROM config_channels WHERE workspace_id = ? AND channel_id = ?',
      workspaceId,
      channelId,
    );
    return row ? rowToChannel(row as unknown as ChannelRow) : undefined;
  }

  putChannel(channel: ChannelConfig, expectedRevision?: number): ChannelConfig {
    this.putChannelRow(channel, expectedRevision);
    return this.getChannel(channel.workspaceId, channel.channelId) as ChannelConfig;
  }

  refreshChannelLabel(workspaceId: string, channelId: string, label: string): boolean {
    const name = label.trim();
    if (!name) return false;
    return this.db.transaction(() => {
      const channel = this.db.run(
        `UPDATE config_channels SET label = ?
         WHERE workspace_id = ? AND channel_id = ? AND label IS NOT ?`,
        name,
        workspaceId,
        channelId,
        name,
      );
      const grants = this.db.run(
        `UPDATE config_agent_channel_grants SET channel_label = ?
         WHERE workspace_id = ? AND channel_id = ? AND channel_label IS NOT ?`,
        name,
        workspaceId,
        channelId,
        name,
      );
      return Number(channel.changes) + Number(grants.changes) > 0;
    });
  }

  private putChannelRow(channel: ChannelConfig, expectedRevision?: number): void {
    const current = this.getChannel(channel.workspaceId, channel.channelId);
    if (!current) {
      if (expectedRevision !== undefined && expectedRevision !== 0) {
        throw new ChannelRevisionConflictError(
          channel.workspaceId, channel.channelId, expectedRevision, 0,
        );
      }
      if (this.legacyChannelBehaviorColumns) {
        // Prelaunch disposable deployments may have received the Agent-first
        // marker just before Channel behavior columns were removed. Keep
        // their now-inert NOT NULL column satisfied without reintroducing it
        // to the current Channel model or fresh schema.
        this.db.run(
          `INSERT INTO config_channels (
            workspace_id, channel_id, revision, label, additional_instructions,
            participation_mode, lifecycle
          ) VALUES (?, ?, 1, ?, NULL, 'mention_only', ?)`,
          channel.workspaceId,
          channel.channelId,
          channel.label ?? null,
          channel.lifecycle,
        );
      } else {
        this.db.run(
          `INSERT INTO config_channels (
            workspace_id, channel_id, revision, label, lifecycle
          ) VALUES (?, ?, 1, ?, ?)`,
          channel.workspaceId,
          channel.channelId,
          channel.label ?? null,
          channel.lifecycle,
        );
      }
      return;
    }
    const actualRevision = current.revision ?? 1;
    if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
      throw new ChannelRevisionConflictError(
        channel.workspaceId, channel.channelId, expectedRevision, actualRevision,
      );
    }
    const updated = this.legacyChannelBehaviorColumns
      ? this.db.run(
          `UPDATE config_channels
           SET label = ?, additional_instructions = NULL,
               participation_mode = 'mention_only', lifecycle = ?,
               revision = revision + 1
           WHERE workspace_id = ? AND channel_id = ? AND revision = ?`,
          channel.label ?? null,
          channel.lifecycle,
          channel.workspaceId,
          channel.channelId,
          actualRevision,
        )
      : this.db.run(
          `UPDATE config_channels
           SET label = ?, lifecycle = ?,
               revision = revision + 1
           WHERE workspace_id = ? AND channel_id = ? AND revision = ?`,
          channel.label ?? null,
          channel.lifecycle,
          channel.workspaceId,
          channel.channelId,
          actualRevision,
        );
    if (updated.changes !== 1) {
      const latest = this.getChannel(channel.workspaceId, channel.channelId)?.revision ?? 0;
      throw new ChannelRevisionConflictError(
        channel.workspaceId, channel.channelId, actualRevision, latest,
      );
    }
  }

  getAgentReferences(agentId: string): AgentReferenceSummary {
    this.getAgent(agentId);
    const channels = new Map<string, AgentChannelReference>();
    for (const { workspaceId, channelId } of this.listAgentChannelGrants().filter(
      (grant) => grant.agentId === agentId,
    )) {
      channels.set(`${workspaceId}\u0000${channelId}`, { workspaceId, channelId });
    }
    return {
      agentId,
      channelGrants: [...channels.values()],
    };
  }

  private requireAgentHasNoBlockingReferences(agentId: string): void {
    const references = this.getAgentReferences(agentId);
    const blockers = [
      ...references.channelGrants.map((ref) => `${ref.workspaceId}/${ref.channelId}`),
    ];
    if (blockers.length > 0) {
      throw new AgentStillReferencedError(agentId, blockers.join(', '));
    }
  }

  /** A deleted Agent's threads fall back to ordinary routing; each route's public context goes with it. */
  private deleteAgentThreadRoutes(agentId: string): void {
    const routes = this.db.all(
      'SELECT workspace_id, channel_id, thread_ts FROM config_agent_thread_routes WHERE agent_id = ?',
      agentId,
    );
    for (const route of routes) {
      this.deleteSlackPublicContextRoot(String(route.workspace_id), String(route.channel_id), String(route.thread_ts));
    }
    this.db.run('DELETE FROM config_agent_thread_routes WHERE agent_id = ?', agentId);
  }

  /** In the caller's transaction: removes the routines the Agent's unresolved recipe start staged. The record is the caller's to clear. */
  private cancelRecipeStart(agentId: string): void {
    this.routinesInTransaction()?.deleteAgentWaitingRoutines(agentId);
  }

  /**
   * A deleted Agent's live routines go with it, so no live routine is ever left
   * without a schedule reference. Their body-free revisions, runs and audit
   * stay, since Scheduled work and Usage still read them.
   */
  private deleteAgentSchedules(agentId: string): void {
    // The routines an unresolved start of a recipe's schedules staged hold no reference, and go first.
    this.cancelRecipeStart(agentId);
    const routines = this.routinesInTransaction();
    if (routines) {
      routines.deleteAgentRoutines(agentId);
      const live = this.db.get(
        `SELECT r.id FROM routines r
         JOIN config_agent_schedule_references s ON s.schedule_id = r.id
         WHERE s.agent_id = ? AND r.deleted_at IS NULL
         LIMIT 1`,
        agentId,
      );
      if (live) throw new Error(`Agent ${agentId} still has live routine ${String(live.id)}`);
    }
    this.db.run('DELETE FROM config_agent_schedule_references WHERE agent_id = ?', agentId);
  }

  private deleteRevokedAgentConnectionBindings(agentId: string): void {
    const active = this.db.get(
      `SELECT b.connection_account_id
       FROM config_agent_connection_bindings b
       JOIN config_connection_accounts a ON a.id = b.connection_account_id
       WHERE b.agent_id = ? AND a.lifecycle <> 'revoked'
       ORDER BY b.connection_account_id
       LIMIT 1`,
      agentId,
    );
    if (active) {
      throw new AgentStillReferencedError(
        agentId,
        `connection ${String(active.connection_account_id)}`,
      );
    }
    this.db.run('DELETE FROM config_agent_connection_bindings WHERE agent_id = ?', agentId);
  }

  private installAgentPlatformSchema(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_workspace_installations (
        workspace_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        transport_mode TEXT NOT NULL,
        runtime_contract TEXT NOT NULL DEFAULT 'legacy'
          CHECK (runtime_contract IN ('legacy', 'chickpea-v1')),
        default_agent_id TEXT NOT NULL,
        team_id TEXT,
        app_id TEXT,
        bot_user_id TEXT,
        gateway_binding_id TEXT,
        health TEXT NOT NULL,
        health_detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (default_agent_id) REFERENCES config_agents(id)
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_channel_grants (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_by_membership_id TEXT NOT NULL,
        channel_label TEXT,
        channel_is_private INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, channel_id, agent_id),
        FOREIGN KEY (agent_id) REFERENCES config_agents(id)
      )`,
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS config_agent_channel_grants_agent_idx ON config_agent_channel_grants(agent_id)',
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_thread_routes (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_generation INTEGER NOT NULL,
        owner_incarnation INTEGER NOT NULL DEFAULT 1 CHECK (owner_incarnation > 0),
        transfer_message_ts TEXT,
        previous_agent_id TEXT,
        handoff_context_json TEXT,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, channel_id, thread_ts),
        FOREIGN KEY (agent_id) REFERENCES config_agents(id)
      )`,
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS config_agent_thread_routes_agent_idx ON config_agent_thread_routes(agent_id)',
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_connection_accounts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_membership_id TEXT,
        created_by_membership_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        label TEXT NOT NULL,
        purpose TEXT,
        identity_json TEXT,
        policy_json TEXT NOT NULL,
        secret_ref_id TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS config_connection_accounts_workspace_idx ON config_connection_accounts(workspace_id)',
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_connection_bindings (
        agent_id TEXT NOT NULL,
        connection_account_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        allowed_capabilities_json TEXT NOT NULL,
        resource_constraints_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resource_labels_json TEXT,
        PRIMARY KEY (agent_id, connection_account_id),
        FOREIGN KEY (agent_id) REFERENCES config_agents(id),
        FOREIGN KEY (connection_account_id) REFERENCES config_connection_accounts(id)
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_schedule_references (
        schedule_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        destination_kind TEXT NOT NULL DEFAULT 'channel',
        destination_binding_digest TEXT,
        created_by_membership_id TEXT NOT NULL,
        runs_as_membership_id TEXT NOT NULL,
        authority_receipt_id TEXT NOT NULL,
        required_connection_account_ids_json TEXT NOT NULL,
        connection_pause_account_ids_json TEXT NOT NULL DEFAULT '[]',
        connection_pause_preserves_state INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (agent_id) REFERENCES config_agents(id)
      )`,
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS config_agent_schedule_references_agent_idx ON config_agent_schedule_references(agent_id)',
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_archive_snapshots (
        agent_id TEXT PRIMARY KEY,
        channel_grants_json TEXT NOT NULL,
        paused_schedule_ids_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (agent_id) REFERENCES config_agents(id) ON DELETE CASCADE
      )`,
    );
  }

  private requireFirstActiveAgent(): CustomAgentConfig {
    const agent = this.listUserAgents().find(
      (candidate) => candidate.lifecycle !== 'archived' && candidate.enabled,
    );
    if (!agent) throw new Error('A workspace installation requires an active Agent');
    return agent;
  }

  private requireActiveAgent(agentId: string): CustomAgentConfig {
    const agent = this.getAgent(agentId);
    if (!agent.enabled || agent.lifecycle === 'archived') {
      throw new Error(`Agent ${agentId} is not active`);
    }
    return agent;
  }

  private requireActiveUserAgent(agentId: string): CustomAgentConfig {
    const agent = this.requireActiveAgent(agentId);
    if (agent.kind !== 'user') {
      throw new Error(`The ${agent.name} system Agent cannot receive user-configured capabilities`);
    }
    return agent;
  }

  private requireMutableUserAgent(agent: CustomAgentConfig): void {
    if (agent.kind === 'system') {
      throw new Error(`The ${agent.name} system Agent is product-owned and cannot be changed`);
    }
  }

  private insertWorkspaceModelDefault(
    input: WorkspaceModelDefaultInput,
    at: number,
  ): void {
    this.db.run(
      `INSERT INTO config_workspace_model_defaults (
        workspace_id, model_id, effort, revision, provenance,
        last_changed_by_membership_id, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      input.workspaceId,
      input.modelId ?? null,
      input.modelId ? input.effort ?? null : null,
      input.provenance,
      input.lastChangedByMembershipId ?? null,
      at,
      at,
    );
  }

  private cutoverRow(workspaceId: string): ChickpeaCutoverRow | undefined {
    return this.db.get(
      'SELECT * FROM config_chickpea_cutovers WHERE workspace_id = ?',
      workspaceId,
    ) as unknown as ChickpeaCutoverRow | undefined;
  }

  private requireCutoverRow(workspaceId: string): ChickpeaCutoverRow {
    const row = this.cutoverRow(workspaceId);
    if (!row) throw new Error(`Chickpea cutover is not prepared for ${workspaceId}`);
    return row;
  }

  private prepareCutoverRow(workspaceId: string, at: number): void {
    if (this.cutoverRow(workspaceId)) return;
    const installation = this.getWorkspaceInstallation(workspaceId);
    if (!installation) throw new Error(`Unknown workspace installation ${workspaceId}`);
    const defaultAgent = this.getAgent(installation.defaultAgentId);
    const workspaceDefault = this.getWorkspaceModelDefault(workspaceId);
    const untouchedStarter = this.isUntouchedCloudflareStarter(defaultAgent);
    const classification: ChickpeaCutoverModelClassification = untouchedStarter
      ? 'untouched_cloudflare_starter'
      : defaultAgent.model
        ? 'explicit_agent_pin'
        : workspaceDefault?.provenance === 'migrated_environment'
          ? 'environment_default'
          : 'model_missing';
    this.db.run(
      `INSERT OR IGNORE INTO config_chickpea_cutovers (
        workspace_id, state, model_classification, starter_agent_id,
        starter_agent_generation, prepared_default_revision, prepared_at,
        activated_at, rolled_back_at, route_backfill_count, starter_pin_cleared
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0)`,
      workspaceId,
      installation.runtimeContract === 'chickpea-v1' ? 'activated' : 'prepared',
      classification,
      untouchedStarter ? defaultAgent.id : null,
      untouchedStarter ? Number(defaultAgent.configurationGeneration ?? 1) : null,
      workspaceDefault?.revision ?? 0,
      at,
      installation.runtimeContract === 'chickpea-v1' ? at : null,
    );
  }

  private isUntouchedCloudflareStarter(agent: CustomAgentConfig): boolean {
    return Boolean(this.db.get('SELECT 1 AS present FROM config_meta WHERE key = ?', SEED_META_KEY)) &&
      agent.kind === 'user' &&
      agent.id === 'agent_default' &&
      Number(agent.configurationGeneration ?? 1) === 1 &&
      isSeedCloudflareModelPin(agent.model);
  }

  private clearProvenStarterPin(workspaceId: string): boolean {
    const cutover = this.requireCutoverRow(workspaceId);
    if (!cutover.starter_agent_id || cutover.starter_agent_generation == null) return false;
    const agent = this.getAgent(cutover.starter_agent_id);
    const pinnedModel = agent.model;
    if (
      agent.kind !== 'user' ||
      pinnedModel === undefined ||
      !isSeedCloudflareModelPin(pinnedModel) ||
      Number(agent.configurationGeneration ?? 1) !== Number(cutover.starter_agent_generation)
    ) return false;
    const updated = this.db.run(
      `UPDATE config_agents
       SET model = NULL, model_effort = NULL, revision = revision + 1,
           configuration_generation = configuration_generation + 1
       WHERE id = ? AND model = ? AND configuration_generation = ?`,
      agent.id,
      pinnedModel,
      Number(cutover.starter_agent_generation),
    );
    if (updated.changes !== 1) return false;
    this.db.run(
      `UPDATE config_chickpea_cutovers
       SET starter_agent_generation = starter_agent_generation + 1
       WHERE workspace_id = ?`,
      workspaceId,
    );
    return true;
  }

  private restoreCutoverStarterPin(workspaceId: string): boolean {
    const cutover = this.requireCutoverRow(workspaceId);
    if (
      !cutover.starter_pin_cleared ||
      !cutover.starter_agent_id ||
      cutover.starter_agent_generation == null
    ) return false;
    const agent = this.getAgent(cutover.starter_agent_id);
    if (
      agent.kind !== 'user' ||
      agent.model ||
      Number(agent.configurationGeneration ?? 1) !== Number(cutover.starter_agent_generation)
    ) return false;
    const updated = this.db.run(
      `UPDATE config_agents
       SET model = ?, revision = revision + 1,
           configuration_generation = configuration_generation + 1
       WHERE id = ? AND model IS NULL AND configuration_generation = ?`,
      SEED_CLOUDFLARE_MODEL_PIN,
      agent.id,
      Number(cutover.starter_agent_generation),
    );
    if (updated.changes !== 1) return false;
    this.db.run(
      `UPDATE config_chickpea_cutovers
       SET starter_agent_generation = starter_agent_generation + 1
       WHERE workspace_id = ?`,
      workspaceId,
    );
    return true;
  }

  private cutoverActivation(
    workspaceId: string,
    cutover: ChickpeaCutoverRow,
  ): ChickpeaCutoverActivation {
    const installation = this.getWorkspaceInstallation(workspaceId);
    const workspaceDefault = this.getWorkspaceModelDefault(workspaceId);
    if (!installation || !workspaceDefault || !cutover.activated_at) {
      throw new Error(`Chickpea cutover activation evidence is incomplete for ${workspaceId}`);
    }
    return {
      workspaceId,
      runtimeContract: installation.runtimeContract,
      installationRevision: installation.revision,
      defaultRevision: workspaceDefault.revision,
      systemAgentId: CHICKPEA_AGENT_ID,
      routeCount: Number(this.db.get(
        'SELECT COUNT(*) AS count FROM config_agent_thread_routes WHERE workspace_id = ?',
        workspaceId,
      )?.count ?? 0),
      routeBackfillCount: Number(cutover.route_backfill_count),
      starterPinCleared: Boolean(cutover.starter_pin_cleared),
      starterPinPreserved: Boolean(cutover.starter_agent_id) && !Boolean(cutover.starter_pin_cleared),
      activatedAt: Number(cutover.activated_at),
    };
  }

  private seedOnce(seed: ConfigSeed): void {
    const seeded = this.db.get('SELECT value FROM config_meta WHERE key = ?', SEED_META_KEY);
    if (seeded) return;

    // Seed rows and the seeded marker commit atomically: a crash mid-seed must
    // not leave a half-seeded DB that the marker then stamps as complete.
    this.db.transaction(() => {
      const agentCount = countRows(this.db, 'config_agents');
      const grantCount = countRows(this.db, 'config_agent_channel_grants');
      if (agentCount === 0 && grantCount === 0) {
        for (const agent of seed.agents) {
          this.insertAgent(agent);
        }
        for (const channel of seed.channels ?? []) {
          this.putChannelRow(channel);
        }
        for (const grant of seed.grants ?? []) {
          this.getAgent(grant.agentId);
          if (!this.getChannel(grant.workspaceId, grant.channelId)) {
            this.putChannelRow(channelFromSeedGrant(grant));
          }
          this.putAgentChannelGrant(grant);
        }
      }
      this.db.run(
        'INSERT INTO config_meta (key, value) VALUES (?, ?)',
        SEED_META_KEY,
        new Date().toISOString(),
      );
    });
  }

  private insertAgent(
    agent: AgentCreateInput,
    options: { allowSystem?: boolean; credentialIncarnation?: string; firstAsk?: string; pendingSetup?: string | null } = {},
  ): { changes: number } {
    const kind = agent.kind ?? 'user';
    if (kind === 'system' && !options.allowSystem) {
      throw new Error('System Agents can only be materialized through the Stage 2 gate');
    }
    let presence = agent.slackPresence ?? defaultAgentSlackPresence(agent.id, agent.name);
    if (kind === 'user' && presence.avatar.kind === 'generated' &&
        !isDefaultAgentAvatarSeed(presence.avatar.seed ?? '')) {
      presence = {
        ...presence,
        avatar: {
          kind: 'generated',
          revision: 1,
          seed: this.nextAgentAvatarSeed(agent.id),
        },
      };
    }
    const mcpServers = reconcileMcpCredentialRefs([], agent.mcpServers ?? []);
    const apiConnections = reconcileApiCredentialRefs([], agent.apiConnections ?? []);
    return this.db.run(
      `INSERT INTO config_agents (
        id, agent_kind, revision, credential_incarnation,
        name, description, instructions, enabled, lifecycle,
        creator_membership_id, edit_policy, unplaced_dm_access, configuration_generation,
        slack_presence_json, archived_at, model, model_effort,
        skills_json, mcp_servers_json, api_connections_json, repositories_json,
        website_logins_json, first_ask, pending_setup_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      agent.id,
      kind,
      1,
      options.credentialIncarnation ?? newAgentCredentialIncarnation(),
      agent.name,
      agent.description ?? null,
      agent.instructions,
      agent.enabled ? 1 : 0,
      agent.lifecycle ?? (agent.enabled ? 'active' : 'archived'),
      agent.creatorMembershipId ?? null,
      agent.editPolicy ?? 'creator_and_admins',
      agent.unplacedDmAccess ?? null,
      agent.configurationGeneration ?? 1,
      kind === 'system'
        ? 'null'
        : JSON.stringify(presence),
      agent.archivedAt ?? null,
      agent.model ?? null,
      agent.model ? agent.modelEffort ?? null : null,
      JSON.stringify(agent.skills ?? []),
      JSON.stringify(mcpServers),
      JSON.stringify(apiConnections),
      JSON.stringify(agent.repositories ?? []),
      JSON.stringify(agent.websiteLogins ?? []),
      options.firstAsk ?? null,
      options.pendingSetup ?? null,
    );
  }

  private nextAgentAvatarSeed(nonce: string): string {
    return nextDefaultAgentAvatarSeed(this.listUserAgents().flatMap((agent) => {
      const avatar = agent.slackPresence?.avatar;
      return avatar?.kind === 'generated' && isDefaultAgentAvatarSeed(avatar.seed ?? '')
        ? [avatar.seed!] : [];
    }), nonce);
  }

  private migrateLegacyAgentAvatars(): void {
    if (!tableExists(this.db, 'config_agents')) return;
    this.db.transaction(() => {
      for (const agent of this.listUserAgents()) {
        const avatar = agent.slackPresence?.avatar;
        if (avatar?.kind === 'generated' && !isDefaultAgentAvatarSeed(avatar.seed ?? '')) {
          // Persist a new selection and revision together. Dropping the old URL
          // makes presentation use this installation's public asset endpoint;
          // gateway publication can subsequently mirror those exact bytes.
          const revision = avatar.revision + 1;
          if (!Number.isSafeInteger(revision)) throw new Error('Avatar revision is exhausted');
          const presence: AgentSlackPresence = {
            ...agent.slackPresence!,
            avatar: {
              kind: 'generated',
              revision,
              seed: this.nextAgentAvatarSeed(agent.id),
              generatedSeedHistory: [
                ...(avatar.generatedSeedHistory ?? []),
                { throughRevision: avatar.revision, seed: avatar.seed ?? agent.id },
              ],
            },
          };
          // A cosmetic upgrade must not invalidate behavior generations or
          // change the proven provenance of an untouched starter model pin.
          this.db.run(
            'UPDATE config_agents SET slack_presence_json = ?, revision = revision + 1 WHERE id = ?',
            JSON.stringify(presence), agent.id,
          );
        }
      }
    });
  }

  private installConfigSchema(): void {
    // Check and install under the same write transaction. Besides making the
    // marker atomic with every table, this closes the two-process bootstrap
    // race: the process that acquires the lock second observes the first one's
    // completed marker instead of attempting a duplicate CREATE.
    this.db.transaction(() => {
      const metaExists = Boolean(this.db.get(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'config_meta'",
      ));
      const existingConfigTables = this.db.all(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'config_%'
         ORDER BY name`,
      );
      if (metaExists) {
        const version = this.db.get(
          'SELECT value FROM config_meta WHERE key = ?',
          SCHEMA_VERSION_KEY,
        )?.value;
        const marker = this.db.get(
          'SELECT value FROM config_meta WHERE key = ?',
          SCHEMA_MARKER_KEY,
        )?.value;
        if (
          String(version ?? '') !== String(CONFIG_SCHEMA_VERSION) ||
          marker !== CONFIG_SCHEMA_MARKER
        ) {
          throw incompatibleConfigSchemaError();
        }
        this.installChickpeaExtensions();
        return;
      }
      if (existingConfigTables.length > 0) throw incompatibleConfigSchemaError();

      this.db.exec(
        `CREATE TABLE config_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
      );
      // `credential_incarnation DEFAULT ''` here and on deletion receipts: after
      // a rollback, an earlier release inserts both without the column. The
      // next start gives such an Agent a real incarnation.
      this.db.exec(
        `CREATE TABLE config_agents (
        id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL DEFAULT 'user' CHECK (agent_kind IN ('user', 'system')),
        revision INTEGER NOT NULL,
        credential_incarnation TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        description TEXT,
        instructions TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        lifecycle TEXT NOT NULL,
        creator_membership_id TEXT,
        edit_policy TEXT NOT NULL,
        configuration_generation INTEGER NOT NULL,
        slack_presence_json TEXT NOT NULL,
        archived_at INTEGER,
        model TEXT,
        skills_json TEXT NOT NULL,
        mcp_servers_json TEXT NOT NULL,
        api_connections_json TEXT NOT NULL,
        repositories_json TEXT NOT NULL
        )`,
      );
      this.db.exec(
        `CREATE TABLE config_channels (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        label TEXT,
        lifecycle TEXT NOT NULL,
        PRIMARY KEY (workspace_id, channel_id)
        )`,
      );
      this.db.exec(
        `CREATE TABLE config_agent_deletion_receipts (
        idempotency_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        credential_incarnation TEXT NOT NULL DEFAULT '',
        deleted_at INTEGER NOT NULL
        )`,
      );
      this.installAgentPlatformSchema();
      this.installChickpeaExtensions();
      this.db.run(
        'INSERT INTO config_meta (key, value) VALUES (?, ?)',
        SCHEMA_VERSION_KEY,
        String(CONFIG_SCHEMA_VERSION),
      );
      this.db.run(
        'INSERT INTO config_meta (key, value) VALUES (?, ?)',
        SCHEMA_MARKER_KEY,
        CONFIG_SCHEMA_MARKER,
      );
    });
  }

  private installAgentConnectionBindingMigrations(): void {
    const bindingTable = this.db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'config_agent_connection_bindings'",
    );
    if (!bindingTable) return;
    const bindingColumns = new Set(
      this.db.all('PRAGMA table_info(config_agent_connection_bindings)')
        .map((column) => String(column.name)),
    );
    this.db.transaction(() => {
      if (!bindingColumns.has('resource_constraints_json')) {
        this.db.exec(
          "ALTER TABLE config_agent_connection_bindings ADD COLUMN resource_constraints_json TEXT NOT NULL DEFAULT '{}'",
        );
      }
      if (!bindingColumns.has('resource_labels_json')) {
        this.db.exec('ALTER TABLE config_agent_connection_bindings ADD COLUMN resource_labels_json TEXT');
      }
      const duplicate = this.db.get(
        `SELECT connection_account_id, GROUP_CONCAT(agent_id) AS agent_ids,
                COUNT(*) AS binding_count
         FROM config_agent_connection_bindings
         GROUP BY connection_account_id
         HAVING COUNT(*) > 1
         ORDER BY connection_account_id
         LIMIT 1`,
      );
      if (duplicate) {
        throw new Error(
          `Connection binding ownership preflight failed: account ` +
          `${String(duplicate.connection_account_id)} is bound to multiple Agents ` +
          `(${String(duplicate.agent_ids)}). Remove the duplicate bindings before startup; ` +
          `Chickpea will not choose an owner automatically.`,
        );
      }
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS config_agent_connection_bindings_account_uidx
         ON config_agent_connection_bindings(connection_account_id)`,
      );
    });
  }

  private installAgentScheduleReferenceMigrations(): void {
    const scheduleTable = this.db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'config_agent_schedule_references'",
    );
    if (!scheduleTable) return;
    const scheduleColumns = new Set(
      this.db.all('PRAGMA table_info(config_agent_schedule_references)')
        .map((column) => String(column.name)),
    );
    if (!scheduleColumns.has('bound_routine_version')) {
      this.db.exec('ALTER TABLE config_agent_schedule_references ADD COLUMN bound_routine_version INTEGER');
    }
    if (!scheduleColumns.has('connection_pause_account_ids_json')) {
      this.db.exec(
        "ALTER TABLE config_agent_schedule_references ADD COLUMN connection_pause_account_ids_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!scheduleColumns.has('connection_pause_preserves_state')) {
      this.db.exec(
        'ALTER TABLE config_agent_schedule_references ADD COLUMN connection_pause_preserves_state INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!scheduleColumns.has('destination_kind')) {
      this.db.exec(
        "ALTER TABLE config_agent_schedule_references ADD COLUMN destination_kind TEXT NOT NULL DEFAULT 'channel'",
      );
    }
    if (!scheduleColumns.has('destination_binding_digest')) {
      this.db.exec(
        'ALTER TABLE config_agent_schedule_references ADD COLUMN destination_binding_digest TEXT',
      );
    }
  }
  private installChickpeaExtensions(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_migrations (
        id TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      )`,
    );
    this.installChickpeaRoutingExtensions();
    this.installModelRoleExtensions();
    // Create's replay record for a recipe (agent-recipe-store.ts). It names an
    // Agent and no recipe, and outlives the Agent's deletion and archive.
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_recipe_creates (
        workspace_id TEXT NOT NULL,
        membership_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, membership_id, request_id)
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS config_agent_recipe_creates_expiry_idx
       ON config_agent_recipe_creates(expires_at)`,
    );
    this.installConnectionCredentialBindingMigration();
    this.removeLegacyAgentSecrets();
    this.refillMissingConnectionCredentialRefs();
    if (this.db.get(
      'SELECT 1 AS present FROM config_migrations WHERE id = ?',
      CONFIG_CHICKPEA_EXTENSION_MIGRATION,
    )) {
      this.installChickpeaCutoverExtensions();
      this.installModelEffortColumns();
      return;
    }

    if (tableExists(this.db, 'config_agents')) {
      addColumnIfMissing(
        this.db,
        'config_agents',
        'agent_kind',
        `TEXT NOT NULL DEFAULT 'user'
         CHECK (agent_kind IN ('user', 'system'))`,
      );
    }
    if (tableExists(this.db, 'config_workspace_installations')) {
      addColumnIfMissing(
        this.db,
        'config_workspace_installations',
        'runtime_contract',
        `TEXT NOT NULL DEFAULT 'legacy'
         CHECK (runtime_contract IN ('legacy', 'chickpea-v1'))`,
      );
    }
    if (tableExists(this.db, 'config_agent_thread_routes')) {
      addColumnIfMissing(
        this.db,
        'config_agent_thread_routes',
        'owner_incarnation',
        `INTEGER NOT NULL DEFAULT 1
         CHECK (owner_incarnation > 0)`,
      );
    }

    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_workspace_model_defaults (
        workspace_id TEXT PRIMARY KEY,
        model_id TEXT,
        revision INTEGER NOT NULL CHECK (revision > 0),
        provenance TEXT NOT NULL,
        last_changed_by_membership_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_slack_public_context (
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        root_ts TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('human', 'agent')),
        text TEXT NOT NULL,
        agent_id TEXT,
        content_version_ts TEXT,
        author_kind TEXT,
        author_id TEXT,
        author_name TEXT,
        files_json TEXT,
        images_json TEXT,
        file_refs_json TEXT,
        gap_before_ts TEXT,
        public_reply TEXT,
        reply_to_ts TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, channel_id, root_ts, message_ts)
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS config_slack_public_context_root_idx
       ON config_slack_public_context(workspace_id, channel_id, root_ts, updated_at)`,
    );

    if (tableExists(this.db, 'config_workspace_installations') &&
        tableExists(this.db, 'config_agents')) {
      const installations = this.db.all(
        `SELECT installation.workspace_id, installation.created_at,
                installation.updated_at, agent.model
         FROM config_workspace_installations installation
         LEFT JOIN config_agents agent ON agent.id = installation.default_agent_id
         ORDER BY installation.workspace_id`,
      );
      for (const installation of installations) {
        const modelId = typeof installation.model === 'string' && installation.model.trim()
          ? installation.model
          : null;
        this.db.run(
          `INSERT OR IGNORE INTO config_workspace_model_defaults (
            workspace_id, model_id, revision, provenance,
            last_changed_by_membership_id, created_at, updated_at
          ) VALUES (?, ?, 1, ?, NULL, ?, ?)`,
          String(installation.workspace_id),
          modelId,
          modelId ? 'migrated_agent' : 'migration_pending',
          Number(installation.created_at),
          Number(installation.updated_at),
        );
      }
    }
    this.db.run(
      'INSERT INTO config_migrations (id, applied_at) VALUES (?, ?)',
      CONFIG_CHICKPEA_EXTENSION_MIGRATION,
      Date.now(),
    );
    this.installChickpeaCutoverExtensions();
    this.installModelEffortColumns();
  }

  /** Runs after every table it extends exists, on fresh and upgraded stores alike. */
  private installModelEffortColumns(): void {
    for (const [table, column] of [
      ['config_agents', 'model_effort'],
      ['config_workspace_model_defaults', 'effort'],
      ['config_workspace_model_roles', 'effort'],
    ] as const) {
      if (tableExists(this.db, table)) addColumnIfMissing(this.db, table, column, 'TEXT');
    }
  }

  private installConnectionCredentialBindingMigration(): void {
    if (tableExists(this.db, 'config_agents')) {
      addColumnIfMissing(
        this.db,
        'config_agents',
        'credential_incarnation',
        "TEXT NOT NULL DEFAULT ''",
      );
      for (const row of this.db.all(
        'SELECT id, credential_incarnation FROM config_agents ORDER BY id',
      )) {
        if (!validAgentCredentialIncarnation(String(row.credential_incarnation ?? ''))) {
          this.db.run(
            'UPDATE config_agents SET credential_incarnation = ? WHERE id = ?',
            newAgentCredentialIncarnation(),
            String(row.id),
          );
        }
      }
    }
    if (tableExists(this.db, 'config_agent_deletion_receipts')) {
      addColumnIfMissing(
        this.db,
        'config_agent_deletion_receipts',
        'credential_incarnation',
        "TEXT NOT NULL DEFAULT ''",
      );
    }
    if (this.db.get(
      'SELECT 1 AS present FROM config_migrations WHERE id = ?',
      CONFIG_CONNECTION_CREDENTIAL_BINDING_MIGRATION,
    )) return;
    if (tableExists(this.db, 'config_agents')) {
      const rows = this.db.all(
        'SELECT id, mcp_servers_json, api_connections_json FROM config_agents ORDER BY id',
      );
      for (const row of rows) {
        const mcpServers = requiredConnectionArray<McpConnectionConfig>(
          row.mcp_servers_json,
          String(row.id),
          'MCP',
        );
        const apiConnections = requiredConnectionArray<ApiConnectionConfig>(
          row.api_connections_json,
          String(row.id),
          'API',
        );
        const boundMcp = reconcileMcpCredentialRefs([], mcpServers);
        const boundApi = reconcileApiCredentialRefs([], apiConnections);
        this.db.run(
          'UPDATE config_agents SET mcp_servers_json = ?, api_connections_json = ? WHERE id = ?',
          JSON.stringify(boundMcp),
          JSON.stringify(boundApi),
          String(row.id),
        );
      }
    }
    this.db.run(
      'INSERT INTO config_migrations (id, applied_at) VALUES (?, ?)',
      CONFIG_CONNECTION_CREDENTIAL_BINDING_MIGRATION,
      Date.now(),
    );
  }

  /**
   * Deletes every legacy Agent secret, on every start: this release never
   * reads them, and after a rollback an earlier release writes them again and
   * keeps them when it deletes the Agent. Matching keys rather than Agents
   * covers Agents that no longer exist.
   */
  private removeLegacyAgentSecrets(): void {
    if (!tableExists(this.db, 'app_settings')) return;
    for (const setting of this.db.all(
      "SELECT key FROM app_settings WHERE key GLOB 'mcp.*' OR key GLOB 'connector.*' ORDER BY key",
    )) {
      const key = String(setting.key);
      if (LEGACY_AGENT_SECRET_KEY.test(key) && !CURRENT_SECRET_KEY.test(key)) {
        this.db.run('DELETE FROM app_settings WHERE key = ?', key);
      }
    }
  }

  /**
   * An earlier release's Admin saves an Agent's connections without their
   * credential references. Like the incarnation refill, this runs on every
   * start: each such connection gets a new reference and reads as having no
   * secret until one is entered again.
   */
  private refillMissingConnectionCredentialRefs(): void {
    if (!tableExists(this.db, 'config_agents')) return;
    const lacksRef = (connection: unknown): connection is object =>
      typeof connection === 'object' && connection !== null &&
      !validConnectionCredentialRef((connection as { credentialRef?: string }).credentialRef);
    for (const row of this.db.all(
      `SELECT id, mcp_servers_json, api_connections_json FROM config_agents
       WHERE mcp_servers_json <> '[]' OR api_connections_json <> '[]'
       ORDER BY id`,
    )) {
      for (const column of ['mcp_servers_json', 'api_connections_json'] as const) {
        const connections = parseJsonArray<unknown>(row[column] as string | null);
        if (!connections.some(lacksRef)) continue;
        this.db.run(
          `UPDATE config_agents SET ${column} = ? WHERE id = ?`,
          JSON.stringify(connections.map((connection) => lacksRef(connection)
            ? { ...connection, credentialRef: newConnectionCredentialRef() }
            : connection)),
          String(row.id),
        );
      }
    }
  }

  private installChickpeaRoutingExtensions(): void {
    if (this.db.get(
      'SELECT 1 AS present FROM config_migrations WHERE id = ?',
      CONFIG_CHICKPEA_ROUTING_MIGRATION,
    )) return;
    if (tableExists(this.db, 'config_agent_thread_routes')) {
      for (const [column, declaration] of [
        ['transfer_message_ts', 'TEXT'],
        ['previous_agent_id', 'TEXT'],
        ['handoff_context_json', 'TEXT'],
      ] as const) {
        addColumnIfMissing(this.db, 'config_agent_thread_routes', column, declaration);
      }
    }
    this.db.run(
      'INSERT INTO config_migrations (id, applied_at) VALUES (?, ?)',
      CONFIG_CHICKPEA_ROUTING_MIGRATION,
      Date.now(),
    );
  }

  /**
   * Additive, migration-id-gated role tables. Non-chat model roles (image
   * today) live here; the chat role keeps `config_workspace_model_defaults`
   * and `config_agents.model`. No CONFIG_SCHEMA_VERSION bump: older code
   * simply never reads these tables.
   *
   * `config_agent_model_roles` carries no foreign key on purpose. Deleting an
   * Agent leaves its role row behind as an inert orphan, matching how thread
   * routes and schedule references behave today; a later Agent cannot reuse
   * the id, so the orphan is never resolved by accident.
   *
   * `role` is unconstrained in SQL so a later role is a code change only.
   */
  private installModelRoleExtensions(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_workspace_model_roles (
        workspace_id TEXT NOT NULL,
        role TEXT NOT NULL,
        model_id TEXT,
        revision INTEGER NOT NULL CHECK (revision > 0),
        last_changed_by_membership_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, role)
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_agent_model_roles (
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL,
        model_id TEXT,
        revision INTEGER NOT NULL CHECK (revision > 0),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, role)
      )`,
    );
    if (this.db.get(
      'SELECT 1 AS present FROM config_migrations WHERE id = ?',
      CONFIG_MODEL_ROLE_MIGRATION,
    )) return;
    this.db.run(
      'INSERT INTO config_migrations (id, applied_at) VALUES (?, ?)',
      CONFIG_MODEL_ROLE_MIGRATION,
      Date.now(),
    );
  }

  private installChickpeaCutoverExtensions(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS config_chickpea_cutovers (
        workspace_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'activated', 'rolled_back')),
        model_classification TEXT NOT NULL CHECK (model_classification IN (
          'untouched_cloudflare_starter', 'explicit_agent_pin',
          'environment_default', 'model_missing'
        )),
        starter_agent_id TEXT,
        starter_agent_generation INTEGER,
        prepared_default_revision INTEGER NOT NULL,
        prepared_at INTEGER NOT NULL,
        activated_at INTEGER,
        rolled_back_at INTEGER,
        route_backfill_count INTEGER NOT NULL DEFAULT 0,
        starter_pin_cleared INTEGER NOT NULL DEFAULT 0 CHECK (starter_pin_cleared IN (0, 1))
      )`,
    );
    if (this.db.get(
      'SELECT 1 AS present FROM config_migrations WHERE id = ?',
      CONFIG_CHICKPEA_CUTOVER_MIGRATION,
    )) return;
    if (tableExists(this.db, 'config_workspace_installations')) {
      for (const installation of this.listWorkspaceInstallations()) {
        this.prepareCutoverRow(installation.workspaceId, Date.now());
      }
    }
    this.db.run(
      'INSERT INTO config_migrations (id, applied_at) VALUES (?, ?)',
      CONFIG_CHICKPEA_CUTOVER_MIGRATION,
      Date.now(),
    );
  }
}

function incompatibleConfigSchemaError(): Error {
  return new Error(
    'TAG_STATE contains incompatible pre-Agent config state; use a fresh deployment.',
  );
}

function parseArchiveChannelGrants(value: string, agentId: string): AgentChannelGrantRow[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw invalidArchiveSnapshotError(agentId);
  for (const grant of parsed) {
    if (
      !grant ||
      typeof grant !== 'object' ||
      (grant as { agent_id?: unknown }).agent_id !== agentId
    ) {
      throw invalidArchiveSnapshotError(agentId);
    }
  }
  return parsed as AgentChannelGrantRow[];
}

function parseArchiveScheduleIds(value: string, agentId: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw invalidArchiveSnapshotError(agentId);
  }
  return parsed;
}

function invalidArchiveSnapshotError(agentId: string): Error {
  return new Error(`Agent ${agentId} has an invalid archive snapshot`);
}

function validateUserAgent(agent: {
  id: string;
  name: string;
  kind?: 'user' | 'system';
  slackPresence?: AgentSlackPresence;
}): void {
  if (agent.kind === 'system') {
    throw new Error('System Agents can only be materialized through the Stage 2 gate');
  }
  const field = reservedAgentIdentityField({
    id: agent.id,
    name: agent.name,
    ...(agent.slackPresence
      ? { handle: agent.slackPresence.requestedHandle || agent.slackPresence.normalizedHandle }
      : {}),
  });
  if (field) throw new ReservedAgentIdentityError(field);
}

/**
 * Node backend: the target-neutral logic over a file-backed (or `:memory:`)
 * `node:sqlite` database, wrapped in the async public interface. Schema,
 * migrations, and seeding run synchronously in the constructor — a constructed
 * store is fully initialized, exactly as before the async refactor.
 */
export interface SqliteConfigStore extends ConfigStore {
  close(): void;
}

export class SqliteConfigStore {
  constructor(
    path: string,
    agentRoutines: (db: StateDb) => AgentRoutineDeletion,
    seed: ConfigSeed = DEFAULT_SEED,
  ) {
    const db = openStateDb(path);
    try {
      // Selection is available even when this is the first store opened on a new Node database.
      new SettingsStoreLogic(db);
      // The Proxy facade drops the `implements` compile check, so this typed
      // binding is the conformance assertion that keeps it: a logic method that
      // stops matching ConfigStore fails typecheck here.
      const _conforms: ConfigStore = promisify(new ConfigStoreLogic(db, agentRoutines, seed), {
        close: () => db.close(),
      });
      return _conforms as unknown as SqliteConfigStore;
    } catch (error) {
      db.close();
      throw error;
    }
  }
}

// Only UNIQUE/PRIMARY KEY violations mean "this agent id is taken". Mapping the
// whole SQLITE_CONSTRAINT family here once turned a NOT NULL violation (stale
// dev schema) into a misleading agent_exists 409 — any other constraint error
// must surface as a real failure, not a duplicate id.
function isConstraintViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const errcode = (err as { errcode?: number }).errcode;
  if (typeof errcode === 'number') {
    // SQLITE_CONSTRAINT_PRIMARYKEY (1555) / SQLITE_CONSTRAINT_UNIQUE (2067)
    return errcode === 1555 || errcode === 2067;
  }
  return (
    err.message.includes('UNIQUE constraint failed') ||
    err.message.includes('PRIMARY KEY constraint failed')
  );
}

function normalizedModelSpecifier(value: string | undefined): string | undefined {
  const model = value?.trim();
  if (!model || !/^[^/]+\/.+$/.test(model)) return undefined;
  return model;
}

function cutoverClassification(value: string): ChickpeaCutoverModelClassification {
  if (
    value === 'untouched_cloudflare_starter' ||
    value === 'explicit_agent_pin' ||
    value === 'environment_default'
  ) return value;
  return 'model_missing';
}

function cutoverState(value: string): ChickpeaCutoverPreflight['state'] {
  if (value === 'activated' || value === 'rolled_back') return value;
  return 'prepared';
}

function rowToAgent(row: AgentRow): CustomAgentConfig {
  const kind = row.agent_kind === 'system' ? 'system' : 'user';
  return {
    id: row.id,
    kind,
    revision: Number(row.revision ?? 1),
    credentialIncarnation: String(row.credential_incarnation ?? ''),
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    instructions: row.instructions,
    enabled: Boolean(row.enabled),
    lifecycle: (row.lifecycle === 'draft' ||
    row.lifecycle === 'needs_attention' ||
    row.lifecycle === 'archived'
      ? row.lifecycle
      : 'active'),
    ...(row.creator_membership_id ? { creatorMembershipId: row.creator_membership_id } : {}),
    editPolicy:
      row.edit_policy === 'all_workspace_members'
        ? 'all_workspace_members'
        : 'creator_and_admins',
    ...(row.unplaced_dm_access === 'creator_only' || row.unplaced_dm_access === 'creator_and_admins'
      ? { unplacedDmAccess: row.unplaced_dm_access }
      : {}),
    configurationGeneration: Number(row.configuration_generation ?? 1),
    ...(kind === 'user'
      ? { slackPresence: parseAgentSlackPresence(row.slack_presence_json, row.id, row.name) }
      : {}),
    ...(row.archived_at !== null && row.archived_at !== undefined
      ? { archivedAt: Number(row.archived_at) }
      : {}),
    ...(row.model ? { model: row.model } : {}),
    // An unknown stored effort (a newer release's level) reads as unset.
    ...(row.model && isModelEffort(row.model_effort) ? { modelEffort: row.model_effort } : {}),
    skills: JSON.parse(row.skills_json) as CustomAgentConfig['skills'],
    mcpServers: JSON.parse(row.mcp_servers_json) as CustomAgentConfig['mcpServers'],
    apiConnections: parseJsonArray<CustomAgentConfig['apiConnections'][number]>(row.api_connections_json),
    repositories: parseJsonArray<CustomAgentConfig['repositories'][number]>(row.repositories_json),
    websiteLogins: parseJsonArray<WebsiteLoginGrant>(row.website_logins_json),
  };
}

function defaultAgentSlackPresence(agentId: string, name: string): AgentPresenceBase {
  const normalizedHandle = normalizeAgentHandle(name || agentId);
  return {
    requestedHandle: normalizedHandle,
    normalizedHandle,
    desiredState: 'unpublished',
    health: 'unpublished',
    avatar: {
      kind: 'generated',
      revision: 1,
      seed: agentId,
    },
  };
}

function parseAgentSlackPresence(
  raw: string | null | undefined,
  agentId: string,
  name: string,
): AgentSlackPresence {
  try {
    const parsed = JSON.parse(raw ?? '{}') as Partial<AgentSlackPresence> | null;
    const fallback = defaultAgentSlackPresence(agentId, name);
    if (!parsed || typeof parsed !== 'object') return fallback;
    const avatar = { ...fallback.avatar, ...(parsed.avatar ?? {}) };
    if (parsed.kind === 'agent_app') {
      if (!parsed.app) return fallback;
      return normalizeAgentAppPresence({ ...fallback, ...parsed, kind: 'agent_app', app: parsed.app, avatar });
    }
    // A user group never carries a released group, and holds only an app record that is not live.
    const { app, released: _released, ...group } = parsed as Omit<Partial<UserGroupPresence>, 'app'> & { app?: unknown; released?: unknown };
    const attached = attachedAgentApp(app);
    if (app !== undefined && !attached) logDroppedAttachedApp(agentId, app);
    return { ...fallback, ...group, avatar, ...(attached ? { app: attached } : {}) };
  } catch {
    return defaultAgentSlackPresence(agentId, name);
  }
}

/**
 * A user group's stored app record that this build cannot keep: a live one, which only an `agent_app` presence
 * holds, or one that is no lifecycle record. The next write-back of the presence erases it, so the operator gets
 * the app ID it named.
 */
function logDroppedAttachedApp(agentId: string, app: unknown): void {
  const record = app && typeof app === 'object' ? app as { state?: unknown; app?: { appId?: unknown } } : undefined;
  console.warn(JSON.stringify({
    event: 'chickpea.agent_app.attached_record_dropped',
    agentId,
    state: typeof record?.state === 'string' ? record.state : null,
    appId: typeof record?.app?.appId === 'string' ? record.app.appId : null,
  }));
}

function rowToWorkspaceInstallation(row: WorkspaceInstallationRow): WorkspaceInstallation {
  return {
    workspaceId: row.workspace_id,
    revision: Number(row.revision),
    transportMode: row.transport_mode === 'gateway' ? 'gateway' : 'direct',
    runtimeContract: row.runtime_contract === 'chickpea-v1' ? 'chickpea-v1' : 'legacy',
    defaultAgentId: row.default_agent_id,
    ...(row.team_id ? { teamId: row.team_id } : {}),
    ...(row.app_id ? { appId: row.app_id } : {}),
    ...(row.bot_user_id ? { botUserId: row.bot_user_id } : {}),
    ...(row.gateway_binding_id ? { gatewayBindingId: row.gateway_binding_id } : {}),
    health:
      row.health === 'healthy' || row.health === 'needs_attention' || row.health === 'revoked'
        ? row.health
        : 'pending',
    ...(row.health_detail ? { healthDetail: row.health_detail } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToAgentChannelGrant(row: AgentChannelGrantRow): AgentChannelGrant {
  return {
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    agentId: row.agent_id,
    revision: Number(row.revision),
    status:
      row.status === 'active' || row.status === 'needs_attention'
        ? row.status
        : 'pending',
    createdByMembershipId: row.created_by_membership_id,
    ...(row.channel_label ? { channelLabel: row.channel_label } : {}),
    ...(row.channel_is_private !== null
      ? { channelIsPrivate: Boolean(row.channel_is_private) }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToAgentThreadRoute(row: AgentThreadRouteRow): AgentThreadRoute {
  const handoff = row.transfer_message_ts && row.previous_agent_id
    ? {
        transferMessageTs: row.transfer_message_ts,
        previousAgentId: row.previous_agent_id,
        ...(row.handoff_context_json
          ? { context: parseAgentThreadHandoffContext(row.handoff_context_json) }
          : {}),
      }
    : undefined;
  return {
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    threadTs: row.thread_ts,
    agentId: row.agent_id,
    agentGeneration: Number(row.agent_generation),
    ownerIncarnation: Number(row.owner_incarnation ?? 1),
    ...(handoff ? { handoff } : {}),
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
  };
}

function parseAgentThreadHandoffContext(
  raw: string,
): NonNullable<NonNullable<AgentThreadRoute['handoff']>['context']> {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((candidate) => {
      if (!candidate || typeof candidate !== 'object') return [];
      const entry = candidate as Record<string, unknown>;
      if (
        typeof entry.messageTs !== 'string' ||
        (entry.role !== 'human' && entry.role !== 'agent' && entry.role !== 'app') ||
        typeof entry.text !== 'string' ||
        (entry.role === 'agent') !== (typeof entry.agentId === 'string')
      ) return [];
      return [{
        messageTs: entry.messageTs,
        role: entry.role,
        text: entry.text,
        ...(typeof entry.agentId === 'string' ? { agentId: entry.agentId } : {}),
      }];
    });
  } catch {
    return [];
  }
}

function rowToWorkspaceModelDefault(row: WorkspaceModelDefaultRow): WorkspaceModelDefault {
  const provenance =
    row.provenance === 'installation_bootstrap' ||
    row.provenance === 'migrated_agent' ||
    row.provenance === 'migrated_environment' ||
    row.provenance === 'admin_selected'
      ? row.provenance
      : 'migration_pending';
  return {
    workspaceId: row.workspace_id,
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.model_id && isModelEffort(row.effort) ? { effort: row.effort } : {}),
    revision: Number(row.revision),
    provenance,
    ...(row.last_changed_by_membership_id
      ? { lastChangedByMembershipId: row.last_changed_by_membership_id }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToWorkspaceModelRole(row: WorkspaceModelRoleRow): WorkspaceModelRole {
  const role = requireNonChatModelRole(row.role);
  return {
    workspaceId: row.workspace_id,
    role,
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(role === 'coding' && row.model_id && isModelEffort(row.effort) ? { effort: row.effort } : {}),
    revision: Number(row.revision),
    ...(row.last_changed_by_membership_id
      ? { lastChangedByMembershipId: row.last_changed_by_membership_id }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToAgentModelRole(row: AgentModelRoleRow): AgentModelRole {
  return {
    agentId: row.agent_id,
    role: requireNonChatModelRole(row.role),
    ...(row.model_id ? { modelId: row.model_id } : {}),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function workspaceRoleEffort(input: WorkspaceModelRoleInput): ModelEffort | null {
  return input.role === 'coding' && input.modelId ? input.effort ?? null : null;
}

function requireNonChatModelRole(role: string): NonChatModelRole {
  if (!isNonChatModelRole(role)) {
    throw new Error(`Unsupported model role ${role}`);
  }
  return role;
}

function rowToSlackPublicContext(row: SlackPublicContextRow): SlackPublicContextEntry {
  const files = parseSlackPublicContextFiles(row.files_json);
  const images = parseSlackPublicContextImages(row.images_json);
  const fileRefs = parseSlackPublicContextFileRefs(row.file_refs_json);
  return {
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    rootTs: row.root_ts,
    messageTs: row.message_ts,
    role: row.role === 'agent' ? 'agent' : row.author_kind === 'app' ? 'app' : 'human',
    text: row.text,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.author_id ? { authorId: row.author_id } : {}),
    ...(row.author_name ? { authorName: row.author_name } : {}),
    ...(files.length ? { files } : {}),
    ...(images.length ? { images } : {}),
    ...(fileRefs.length ? { fileRefs } : {}),
    ...(row.gap_before_ts ? { gapBeforeTs: row.gap_before_ts } : {}),
    ...(row.public_reply === 'yes' && !row.content_version_ts ? { publicReply: true as const } : {}),
    ...(row.reply_to_ts && row.role === 'agent' ? { replyToTs: row.reply_to_ts } : {}),
    ...(row.content_version_ts ? { contentVersionTs: row.content_version_ts } : {}),
    updatedAt: Number(row.updated_at),
  };
}

const MAX_SLACK_PUBLIC_CONTEXT_FILES = 10;
const MAX_SLACK_PUBLIC_CONTEXT_AUTHOR_CHARS = 120;

interface ValidatedSlackPublicContextRow {
  /** Stored role: the column's CHECK allows only these two. */
  role: 'human' | 'agent';
  authorKind: 'person' | 'app' | 'agent';
  filesJson: string | null;
  imagesJson: string | null;
  fileRefsJson: string | null;
}

function validatedSlackPublicContextRow(
  input: SlackPublicContextEntryInput,
): ValidatedSlackPublicContextRow {
  const files = (input.files ?? []).slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES);
  if (!input.text.trim() && files.length === 0) throw new Error('Slack public context text is required');
  if ((input.role === 'agent') !== Boolean(input.agentId)) {
    throw new Error('Slack public Agent context requires exactly one Agent identity');
  }
  if (input.role === 'app' && !input.authorName?.trim() && !input.authorId?.trim()) {
    throw new Error('Slack public app context requires an author');
  }
  for (const value of [input.authorId, input.authorName]) {
    if (value !== undefined && value.length > MAX_SLACK_PUBLIC_CONTEXT_AUTHOR_CHARS) {
      throw new Error('Slack public context author is too long');
    }
  }
  return {
    role: input.role === 'agent' ? 'agent' : 'human',
    authorKind: input.role === 'app' ? 'app' : input.role === 'agent' ? 'agent' : 'person',
    // Absent means "no information" and keeps a stored listing; an explicit
    // empty list (an edit that removed every file) replaces it.
    filesJson: input.files === undefined ? null : JSON.stringify(files),
    imagesJson: input.images === undefined
      ? null
      : JSON.stringify(input.images.slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES)),
    fileRefsJson: input.fileRefs === undefined
      ? null
      : JSON.stringify(input.fileRefs.slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES)),
  };
}

function slackPublicContextValues(
  input: SlackPublicContextEntryInput,
  row: ValidatedSlackPublicContextRow,
): SqlParam[] {
  return [
    input.workspaceId,
    input.channelId,
    input.rootTs,
    input.messageTs,
    row.role,
    input.text,
    input.agentId ?? null,
    input.contentVersionTs ?? null,
    row.authorKind,
    input.authorId ?? null,
    input.authorName ?? null,
    row.filesJson,
    row.imagesJson,
    row.fileRefsJson,
    input.gapBeforeTs ?? null,
    input.publicReply && !input.contentVersionTs && input.role === 'human' ? 'yes' : null,
    input.role === 'agent' ? input.replyToTs ?? null : null,
  ];
}

function parseSlackPublicContextFiles(value: string | null | undefined): SlackPublicContextFile[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((file) => {
      if (!file || typeof file !== 'object' || typeof (file as { name?: unknown }).name !== 'string') return [];
      const { name, type, sizeBytes } = file as { name: string; type?: unknown; sizeBytes?: unknown };
      return [{
        name,
        ...(typeof type === 'string' ? { type } : {}),
        ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      }];
    }).slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES);
  } catch {
    return [];
  }
}

function parseSlackPublicContextImages(value: string | null | undefined): SlackPublicContextImage[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((image) => {
      if (!image || typeof image !== 'object') return [];
      const { id, name, mimeType, sizeBytes } = image as Record<string, unknown>;
      if (typeof id !== 'string' || typeof name !== 'string' || typeof mimeType !== 'string') return [];
      return [{ id, name, mimeType, ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}) }];
    }).slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES);
  } catch {
    return [];
  }
}

function parseSlackPublicContextFileRefs(value: string | null | undefined): SlackPublicContextFileRef[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((file) => {
      if (!file || typeof file !== 'object') return [];
      const { id, name, mimeType, sizeBytes } = file as Record<string, unknown>;
      if (typeof id !== 'string' || typeof name !== 'string') return [];
      return [{
        id,
        name,
        ...(typeof mimeType === 'string' ? { mimeType } : {}),
        ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      }];
    }).slice(0, MAX_SLACK_PUBLIC_CONTEXT_FILES);
  } catch {
    return [];
  }
}

function requireMatchingInitialBinding(input: AgentOwnedConnectionInput): void {
  if (
    input.binding.connectionAccountId !== input.account.id ||
    input.binding.providerId !== input.account.providerId
  ) {
    throw new Error('Connection account and initial binding identity must match');
  }
}

/**
 * Every account write passes here, so a stored policy never holds
 * `keySending` or `hostPaths` beside legacy fields that no longer say what
 * they stand for (connections/key-sending.ts). Only Admin's switch to a
 * sign-in is meant to drop them; any other drop leaves a key no build reads,
 * so it is logged.
 */
function withKeySendingItsLegacyFieldsSay(input: ConnectionAccountInput): ConnectionAccountInput {
  const policy = normalizeKeySending(input.policy);
  if (policy === input.policy) return input;
  if (policy.kind !== 'managed' && policy.authMode !== 'oauth') {
    console.warn(JSON.stringify({ event: 'chickpea.key_sending.dropped', connectionAccountId: input.id, lifecycle: input.lifecycle }));
  }
  return { ...input, policy };
}

/**
 * A policy may not move into the v2 slots while the environment overrides the
 * account's legacy slot: a build before those slots would send the override
 * under the legacy fields. A row already there may still be written, so it
 * can be turned off or removed.
 */
function refuseV2SlotsUnderEnvOverride(input: ConnectionAccountInput, stored: ConnectionAccountPolicy | undefined): void {
  const inV2 = (policy: ConnectionAccountPolicy | undefined) =>
    policy !== undefined && policy.kind !== 'managed' && keySlotFamily(policy) === 'v2';
  if (!inV2(input.policy) || inV2(stored)) return;
  if (deploymentSecretOverride(connectionAccountSecretEnvVarName(input.secretRefId), undefined) !== undefined) {
    throw new Error(`Connection account ${input.id} has its key in the deployment environment, so it can only send one key the legacy way.`);
  }
}

/** `attention` says why an account needs attention, so no other lifecycle's write keeps it. */
function withoutStaleAttention(input: ConnectionAccountInput): ConnectionAccountInput {
  const { policy } = input;
  if (input.lifecycle === 'needs_attention' || policy.kind === 'managed' || policy.attention === undefined) return input;
  const kept = { ...policy };
  delete kept.attention;
  return { ...input, policy: kept };
}

function validateConnectionAccountInput(input: ConnectionAccountInput): void {
  if (!input.id.trim() || !input.workspaceId.trim() || !input.providerId.trim()) {
    throw new Error('Connection account identity is incomplete');
  }
  if (!input.createdByMembershipId.trim() || !input.secretRefId.trim()) {
    throw new Error('Connection account authority is incomplete');
  }
  if (input.ownerKind === 'member' && !input.ownerMembershipId?.trim()) {
    throw new Error('Personal connection accounts require an owner membership');
  }
  if (input.ownerKind === 'team' && input.ownerMembershipId !== undefined) {
    throw new Error('Team connection accounts cannot have a personal owner');
  }
  if (!input.label.trim() || input.label.length > 160) {
    throw new Error('Connection account label is invalid');
  }
  const oauthAttemptId = 'oauthAttemptId' in input.policy
    ? input.policy.oauthAttemptId
    : undefined;
  if (oauthAttemptId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        .test(oauthAttemptId)) {
    throw new Error('Connection account OAuth attempt is invalid');
  }
  if (input.policy.kind === 'api') {
    if (input.policy.allowedHosts.length === 0 || input.policy.allowedMethods.length === 0) {
      throw new Error('API connection account policy is incomplete');
    }
    if (input.policy.authMode === 'oauth' && !input.policy.oauthProvider) {
      throw new Error('OAuth API connection account requires a provider');
    }
    // The write rules check what a write names, so a stored row stays writable when they tighten.
    if (isCustomSignIn(input.policy) && !input.policy.oauthServer) {
      throw new Error('A custom OAuth API connection account requires its authorization server');
    }
  } else if (input.policy.kind === 'mcp' && !input.policy.url.trim()) {
    throw new Error('MCP connection account policy is incomplete');
  } else if (input.policy.kind === 'managed') {
    const idPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/;
    const capabilities = input.policy.allowedCapabilities;
    if (
      !idPattern.test(input.policy.adapterId) ||
      !idPattern.test(input.policy.toolkit) ||
      !input.policy.principalRef.trim() || input.policy.principalRef.length > 256 ||
      !input.policy.accountRef.trim() || input.policy.accountRef.length > 256 ||
      capabilities.length === 0 || capabilities.length > 128 ||
      new Set(capabilities).size !== capabilities.length ||
      capabilities.some((capability) =>
        !capability.trim() || capability.length > 256 || capability !== capability.trim()
      )
    ) {
      throw new Error('Managed connection account policy is incomplete');
    }
    if (input.policy.resourceConstraints && Object.values(input.policy.resourceConstraints).some(
      (selections) => !Array.isArray(selections) ||
        selections.length > MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY ||
        selections.some((selection) => selection.currencyCode !== undefined &&
          !/^[A-Z]{3}$/.test(selection.currencyCode)),
    )) {
      throw new Error('Managed connection account resource constraints are invalid');
    }
    const grantSummary = input.policy.grantSummary;
    if (grantSummary && (
      typeof grantSummary.truncated !== 'boolean' ||
      !Array.isArray(grantSummary.items) || grantSummary.items.length > 20 ||
      grantSummary.items.some((item) =>
        !item || (item.type !== 'page' && item.type !== 'database') ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 240 ||
        (item.id !== undefined && (typeof item.id !== 'string' || !NOTION_ID_PATTERN.test(item.id))))
    )) {
      throw new Error('Managed connection grant summary is invalid');
    }
    const signIn = input.policy.signIn;
    if (signIn !== undefined && (
      !signIn || typeof signIn !== 'object' ||
      Object.keys(signIn).some((key) => key !== 'person' && key !== 'accessLane' && key !== 'signedBy') ||
      (signIn.accessLane !== 'read' && signIn.accessLane !== 'write') ||
      (signIn.person !== undefined &&
        (typeof signIn.person !== 'string' || !MANAGED_SIGN_IN_PERSON.test(signIn.person))) ||
      (signIn.signedBy !== undefined &&
        (typeof signIn.signedBy !== 'string' || !MANAGED_SIGN_IN_SIGNER.test(signIn.signedBy)))
    )) {
      throw new Error('Managed connection sign-in is invalid');
    }
  }
}

function rowToConnectionAccount(row: ConnectionAccountRow): ConnectionAccount {
  let identity: ConnectionAccount['identity'];
  if (row.identity_json) {
    try {
      const parsed = JSON.parse(row.identity_json) as ConnectionAccount['identity'];
      if (parsed && typeof parsed === 'object') identity = parsed;
    } catch {
      // Invalid non-secret provider metadata is omitted; secret lookup stays fenced.
    }
  }
  const policy = JSON.parse(row.policy_json) as ConnectionAccount['policy'];
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    revision: Number(row.revision),
    ownerKind: row.owner_kind === 'member' ? 'member' : 'team',
    ...(row.owner_membership_id ? { ownerMembershipId: row.owner_membership_id } : {}),
    createdByMembershipId: row.created_by_membership_id,
    providerId: row.provider_id,
    label: row.label,
    ...(row.purpose ? { purpose: row.purpose } : {}),
    ...(identity ? { identity } : {}),
    policy,
    secretRefId: row.secret_ref_id,
    lifecycle:
      row.lifecycle === 'ready' || row.lifecycle === 'needs_attention' || row.lifecycle === 'revoked'
        ? row.lifecycle
        : 'pending',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToAgentConnectionBinding(row: AgentConnectionBindingRow): AgentConnectionBinding {
  let allowedCapabilities: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_capabilities_json) as unknown;
    if (Array.isArray(parsed)) {
      allowedCapabilities = parsed.filter((value): value is string => typeof value === 'string');
    }
  } catch {
    allowedCapabilities = [];
  }
  const resourceConstraints = parseBindingResourceConstraints(
    row.resource_constraints_json,
    row.connection_account_id,
  );
  const resourceLabels = parseBindingResourceLabels(
    row.resource_labels_json,
    resourceConstraints,
    row.connection_account_id,
  );
  return {
    agentId: row.agent_id,
    connectionAccountId: row.connection_account_id,
    providerId: row.provider_id,
    allowedCapabilities,
    resourceConstraints,
    ...(Object.keys(resourceLabels).length > 0 ? { resourceLabels } : {}),
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Whether two reads saw the same binding. Timestamps do not count, since two writes in one millisecond share them. */
function sameAgentConnectionBinding(left: AgentConnectionBinding, right: AgentConnectionBinding): boolean {
  return left.agentId === right.agentId && left.providerId === right.providerId &&
    left.enabled === right.enabled &&
    JSON.stringify(left.allowedCapabilities) === JSON.stringify(right.allowedCapabilities) &&
    JSON.stringify(left.resourceConstraints ?? {}) === JSON.stringify(right.resourceConstraints ?? {}) &&
    JSON.stringify(left.resourceLabels ?? {}) === JSON.stringify(right.resourceLabels ?? {});
}

function normalizeBindingResourceConstraints(
  value: AgentConnectionBinding['resourceConstraints'],
): NonNullable<AgentConnectionBinding['resourceConstraints']> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length > 32) {
    throw new Error('Connection binding resource constraints are invalid');
  }
  const normalized: NonNullable<AgentConnectionBinding['resourceConstraints']> = {};
  for (const [key, handles] of Object.entries(value)) {
    if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(key) || !Array.isArray(handles) ||
        handles.length > 256 || new Set(handles).size !== handles.length ||
        handles.some((handle) =>
          typeof handle !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(handle)
        )) {
      throw new Error('Connection binding resource constraints are invalid');
    }
    normalized[key] = [...handles];
  }
  return normalized;
}

/**
 * A map that cannot be read must not read as no limit. No connector has a
 * resource key named `unreadable`, so the binding keeps no managed capability.
 */
function parseBindingResourceConstraints(
  raw: string | null | undefined,
  connectionAccountId: string,
): NonNullable<AgentConnectionBinding['resourceConstraints']> {
  try {
    return normalizeBindingResourceConstraints(JSON.parse(raw ?? '{}') as never);
  } catch {
    console.warn(JSON.stringify({
      event: 'chickpea.managed_connection.binding_constraints_unreadable',
      connectionAccountId,
    }));
    return { unreadable: [] };
  }
}

function normalizeBindingResourceLabels(
  value: AgentConnectionBinding['resourceLabels'],
  constraints: ManagedBindingResourceConstraints,
): ManagedBindingResourceLabels {
  if (value === undefined) return {};
  const invalid = () => new Error('Connection binding resource labels are invalid');
  if (!isRecord(value) || Object.keys(value).length > 32) throw invalid();
  const normalized: ManagedBindingResourceLabels = {};
  for (const [key, labels] of Object.entries(value)) {
    if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(key) || !isRecord(labels) ||
        Object.keys(labels).length > MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY) {
      throw invalid();
    }
    const entries = new Set(constraints[key] ?? []);
    const kept: Record<string, ManagedBindingResourceLabel> = {};
    for (const [entry, label] of Object.entries(labels)) {
      const parsed = parseBindingResourceLabel(label);
      if (!parsed) throw invalid();
      if (entries.has(entry)) kept[entry] = parsed;
    }
    if (Object.keys(kept).length > 0) normalized[key] = kept;
  }
  return normalized;
}

function parseBindingResourceLabel(value: unknown): ManagedBindingResourceLabel | undefined {
  if (!isRecord(value) || Object.keys(value).some((key) =>
    !['name', 'mimeType', 'byAgent', 'checkedAt', 'unavailable'].includes(key))) {
    return undefined;
  }
  const { name, mimeType, byAgent, checkedAt, unavailable } = value;
  if (typeof name !== 'string' || name.length < 1 || name.length > MAX_MANAGED_RESOURCE_LABEL_NAME ||
      mimeType !== undefined && (typeof mimeType !== 'string' || mimeType.length < 1 || mimeType.length > 255) ||
      byAgent !== undefined && byAgent !== true ||
      checkedAt !== undefined && (!Number.isSafeInteger(checkedAt) || (checkedAt as number) < 0) ||
      unavailable !== undefined && unavailable !== true) {
    return undefined;
  }
  return {
    name,
    ...(mimeType !== undefined ? { mimeType: mimeType as string } : {}),
    ...(byAgent ? { byAgent: true as const } : {}),
    ...(checkedAt !== undefined ? { checkedAt: checkedAt as number } : {}),
    ...(unavailable ? { unavailable: true as const } : {}),
  };
}

/** Labels only name things, so ones that cannot be read are dropped rather than refusing the binding. */
function parseBindingResourceLabels(
  raw: string | null | undefined,
  constraints: ManagedBindingResourceConstraints,
  connectionAccountId: string,
): ManagedBindingResourceLabels {
  if (raw === null || raw === undefined) return {};
  try {
    return normalizeBindingResourceLabels(JSON.parse(raw) as never, constraints);
  } catch {
    console.warn(JSON.stringify({
      event: 'chickpea.managed_connection.binding_labels_unreadable',
      connectionAccountId,
    }));
    return {};
  }
}

function rowToAgentScheduleReference(row: AgentScheduleReferenceRow): AgentScheduleReference {
  let requiredConnectionAccountIds: string[] = [];
  try {
    const parsed = JSON.parse(row.required_connection_account_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      requiredConnectionAccountIds = parsed.filter((value): value is string => typeof value === 'string');
    }
  } catch {
    requiredConnectionAccountIds = [];
  }
  let connectionPauseAccountIds: string[] = [];
  try {
    const parsed = JSON.parse(row.connection_pause_account_ids_json ?? '[]') as unknown;
    if (Array.isArray(parsed)) {
      connectionPauseAccountIds = parsed.filter(
        (value): value is string => typeof value === 'string',
      );
    }
  } catch {
    connectionPauseAccountIds = [];
  }
  return {
    scheduleId: row.schedule_id,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    destinationKind: row.destination_kind === 'direct_thread' ? 'direct_thread' : 'channel',
    destinationBindingDigest: row.destination_binding_digest ?? null,
    createdByMembershipId: row.created_by_membership_id,
    runsAsMembershipId: row.runs_as_membership_id,
    authorityReceiptId: row.authority_receipt_id,
    requiredConnectionAccountIds,
    ...(row.bound_routine_version != null ? { boundRoutineVersion: Number(row.bound_routine_version) } : {}),
    ...(connectionPauseAccountIds.length > 0 ? { connectionPauseAccountIds } : {}),
    ...(connectionPauseAccountIds.length > 0 && Number(row.connection_pause_preserves_state) === 1
      ? { connectionPausePreservesState: true }
      : {}),
    state:
      row.state === 'paused' || row.state === 'needs_attention' || row.state === 'archived'
        ? row.state
        : 'active',
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function normalizeScheduleReferenceDestination(input: AgentScheduleReferenceInput): {
  kind: AgentScheduleReference['destinationKind'];
  bindingDigest: string | null;
} {
  const kind = input.destinationKind ?? 'channel';
  const bindingDigest = input.destinationBindingDigest ?? null;
  if (kind === 'channel') {
    if (bindingDigest !== null) throw new Error('A Channel schedule cannot have a destination binding');
    return { kind, bindingDigest };
  }
  if (!/^[a-f0-9]{64}$/.test(bindingDigest ?? '')) {
    throw new Error('A direct schedule requires a valid destination binding');
  }
  return { kind, bindingDigest };
}

function rowToChannel(row: ChannelRow): ChannelConfig {
  return {
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    revision: Number(row.revision ?? 1),
    ...(row.label ? { label: row.label } : {}),
    lifecycle: row.lifecycle === 'archived' ? 'archived' : 'active',
  };
}

function defaultChannelConfig(workspaceId: string, channelId: string): ChannelConfig {
  return {
    workspaceId,
    channelId,
    lifecycle: 'active',
  };
}

function channelFromSeedGrant(grant: AgentChannelGrantInput): ChannelConfig {
  return {
    ...defaultChannelConfig(grant.workspaceId, grant.channelId),
    ...(grant.channelLabel ? { label: grant.channelLabel } : {}),
  };
}

function countRows(db: StateDb, table: string): number {
  const row = db.get(`SELECT COUNT(*) AS count FROM ${table}`) as { count: number } | undefined;
  return row?.count ?? 0;
}

const AGENT_FIRST_ASK_MAX = 200; // code points, as the MCP schemas count
/**
 * A creation's first ask as stored and read: control and direction-override
 * characters become spaces, so what a card shows is what a test turn sends,
 * and blank text is no ask. It is later sent to the Agent's model as data.
 */
function storedFirstAsk(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ').trim();
  if (!text) return undefined;
  if ([...text].length > AGENT_FIRST_ASK_MAX) throw new Error('An Agent\'s first ask is at most 200 characters.');
  return text;
}
