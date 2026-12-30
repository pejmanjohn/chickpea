import type { ModelEffort } from './model-effort.ts';
import type { SignInGroupPolicy } from './sign-in-group.ts';

/**
 * An Agent-attached skill: a named playbook the Agent can load on demand.
 * `name` must satisfy Flue's `defineSkill` rule (`^[a-z0-9]+(?:-[a-z0-9]+)*$`,
 * ≤64) and is unique per Agent; `instructions` is the SKILL.md body Flue
 * surfaces only after the model activates the skill (progressive disclosure).
 * Only `enabled` skills are materialized at turn time.
 */
export interface SkillConfig {
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  /** Stable provenance for a copied built-in suggestion; absent for custom/imported skills. */
  suggestedSkillId?: string;
  /** Origin of the imported snapshot; retained when its local copy is edited. */
  importSource?: {
    repository: string;
    commit: string;
    path: string;
    contentSha256: string;
  };
}

/**
 * Metadata for a single tool discovered on an MCP server's last successful test.
 * Truncated to keep the Agent row bounded (name ≤120, title ≤160, desc ≤400).
 * Policy only — never a secret.
 */
export interface McpToolInputSchemaProjection {
  propertyNames: string[];
  accountFields: Array<{ name: 'ad_account_id' | 'account_id'; type: 'string'; required: boolean }>;
  ambiguous: boolean;
  fingerprint: string;
}

export interface McpConnectionToolInfo {
  name: string;
  title?: string;
  description?: string;
  /** Server declaration captured during discovery; absent means undeclared. */
  readOnlyHint?: boolean;
  /** Bounded account-scope evidence from the provider's discovered input schema. */
  inputSchema?: McpToolInputSchemaProjection;
}

/** Owner-reviewed effects and optional exact input restrictions. */
export interface McpToolPolicy {
  /** Legacy descriptive effect metadata; selected tools grant access. Not a read-only permission. */
  effect: 'read' | 'write';
  argumentConstraints?: Record<string, string[]> | undefined;
}

/** Non-secret account labels returned by a provider identity probe. */
export interface McpConnectionIdentity {
  workspaceName?: string;
  accountName?: string;
}

/**
 * One typed key of a connection and where it goes: a header, with an
 * optional text before the key, or a query parameter. The label names it on
 * the forms; it is never the key.
 */
export type KeyPart = { label: string } & ({ header: string; prefix?: string } | { query: string });

/**
 * How a connection sends a key its legacy fields can't describe. Absent: the
 * one key as the legacy fields say. `parts` holds 1 to 4 keys, each to its own
 * header or query parameter. `server_url` (MCP only) is a server URL the
 * person pastes, which holds the secret. Its keys live in the account's `.key.N`
 * slots, never in `.credential` (connections/key-sending.ts).
 */
export type KeySending =
  | { kind: 'parts'; parts: KeyPart[] }
  | { kind: 'server_url' };

/** An API host with the path prefixes its key may go to on that host. */
export interface ApiHostPaths {
  host: string;
  pathPrefixes: string[];
}

/**
 * An Agent-attached remote MCP server ("Connection"): tools added by URL that
 * join the Agent's toolset at the `slack-thread.ts` seam. This is POLICY ONLY —
 * bearer tokens and header values live in the settings store by reference
 * (`headerNames` carries the names, never the values) and never touch this row,
 * snapshots, or API responses. The security invariant is `approved ∩ discovered`:
 * only tools in `allowedTools` that are still in `discoveredTools` are exposed.
 */
export interface McpConnectionConfig {
  id: string;
  /** Server-owned namespace binding static secrets to this policy incarnation. */
  credentialRef?: string;
  displayName: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  authMode: 'none' | 'bearer' | 'oauth';
  headerNames: string[];
  /** Agent-owned connection credential projection for one custom MCP header. */
  credentialHeaderName?: string;
  /** Safe, non-secret prefix prepended to the connection credential. */
  credentialValuePrefix?: string;
  /** The connector remains usable when no credential is stored. */
  credentialOptional?: boolean;
  keySending?: KeySending;
  enabled: boolean;
  lifecycleStatus: 'pending' | 'ready' | 'failed';
  statusText: string;
  discoveredTools: McpConnectionToolInfo[];
  /** Reviewed connectors never grant newly discovered tools automatically. */
  toolAccessMode?: 'auto' | 'review';
  toolPolicies?: Record<string, McpToolPolicy>;
  allowedTools: string[];
  /** OAuth scopes are connection policy, never credentials. */
  oauthScope?: string;
  /** Internal account OAuth generation used to fence in-flight tool calls. */
  oauthAttemptId?: string;
  lastCheckedAt?: number;
  toolsListed?: McpToolsListed;
  identity?: McpConnectionIdentity;
  /**
   * Policy-only back-reference to the connector-preset catalog used to create
   * this connection; enables badge rendering and "reset to preset".
   */
  presetId?: string;
  /** Plain-text notes on using this connection, which the Agent that owns it reads as a skill. */
  guide?: string;
}

/** Absent or `google`: Google's fixed sign-in. `custom`: the server `oauthServer` names. */
export type ApiOAuthProviderKind = 'google' | 'custom';

export type ApiOAuthGrant = 'authorization_code' | 'client_credentials';

/** A custom sign-in's server: an issuer or its endpoints, never both. Audience and resource are token-request extras. */
export interface ApiOAuthServer {
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  audience?: string;
  resource?: string;
}

/**
 * An Agent-attached API credential-connection policy. This record contains
 * allowlisted request metadata only — the credential value lives in the
 * settings store by reference and never touches this row, snapshots, or API
 * responses.
 */
export interface ApiConnectionConfig {
  id: string;
  /** Server-owned namespace binding static secrets to this policy incarnation. */
  credentialRef?: string;
  displayName: string;
  allowedHosts: string[];
  pathPrefixes: string[];
  headerName: string;
  headerValuePrefix?: string;
  keySending?: KeySending;
  /** Each host with its own path prefixes, in place of the hosts × prefixes product. */
  hostPaths?: ApiHostPaths[];
  allowedMethods: string[];
  enabled: boolean;
  /** Missing on legacy rows; credential means a static write-only secret. */
  authMode?: 'credential' | 'oauth';
  oauthProvider?: ApiOAuthProviderKind;
  /** Exact provider scopes are policy and safe to expose; tokens are not. */
  oauthScopes?: string[];
  oauthAppType?: 'workspace-internal' | 'external';
  oauthServer?: ApiOAuthServer;
  oauthGrant?: ApiOAuthGrant;
  lifecycleStatus?: 'pending' | 'ready' | 'failed';
  statusText?: string;
  /**
   * The Agent revision an Admin credential save created when it marked this
   * connection ready. The other credential writes of that save accept it.
   */
  readyRevision?: number;
  identity?: McpConnectionIdentity;
  presetId?: string;
  /** Plain-text notes on using this connection, which the Agent that owns it reads as a skill. */
  guide?: string;
}

export interface RepositoryGrant {
  id: string;
  installationId: number | null;
  accountLogin: string;
  fullName: string;
  allRepos?: boolean;
  enabled: boolean;
}

/**
 * One Agent's use of a stored website login. `check` lets the Agent sign in
 * and read; `act` also lets it submit changes. The login's secrets never ride
 * on the grant: only its id does.
 */
export interface WebsiteLoginGrant {
  loginId: string;
  level: 'check' | 'act';
  enabled: boolean;
}

export type OpenAiAuthMethod = 'api_key' | 'subscription';

/** Internal credential-store coordinate for the single customer-owned Slack app. */
export const WORKSPACE_SLACK_INSTALLATION_ID = 'workspace_slack_installation';

/** Credential-store coordinate of an installation's bot when a host owns the shared app. */
export const HOSTED_SLACK_INSTALLATION_ID = 'hosted_slack_installation';

export interface AgentChannelReference {
  workspaceId: string;
  channelId: string;
}

export interface AgentReferenceSummary {
  agentId: string;
  channelGrants: AgentChannelReference[];
}

export type AgentLifecycle = 'draft' | 'active' | 'needs_attention' | 'archived';
export type AgentKind = 'user' | 'system';
export type AgentEditPolicy = 'creator_and_admins' | 'all_workspace_members';
/** Who may DM a user Agent while it is in no Channel; an Agent without one is `creator_only`. */
export type AgentUnplacedDmAccess = 'creator_only' | 'creator_and_admins';
export type AgentPresenceDesiredState = 'unpublished' | 'active' | 'disabled';
export type AgentPresenceHealth =
  | 'unpublished'
  | 'pending'
  | 'healthy'
  | 'needs_attention';

export interface AgentAvatarRevision {
  kind: 'generated' | 'uploaded';
  revision: number;
  /** Stable seed for generated art; absent after a user replaces the image. */
  seed?: string;
  /** Immutable public asset used for future Slack messages. */
  url?: string;
  /** Prior generated selections, in revision order, for immutable asset URLs. */
  generatedSeedHistory?: Array<{ throughRevision: number; seed: string }>;
}

export interface AgentPresenceBase {
  requestedHandle: string;
  normalizedHandle: string;
  desiredState: AgentPresenceDesiredState;
  health: AgentPresenceHealth;
  avatar: AgentAvatarRevision;
  errorCode?: string;
  errorDetail?: string;
  handleSuggestions?: string[];
  observedAt?: number;
}

/**
 * Durable evidence recorded immediately before a non-idempotent
 * `usergroups.create` call. Slack has no idempotency key for that API, so a
 * retry may adopt a matching group only when its immutable preflight facts
 * prove that it was created by the ambiguous attempt.
 */
export interface PendingUserGroupCreate {
  name: string;
  handle: string;
  description: string;
  startedAt: number;
}

/**
 * Why a user-group presence has no group: the Agent waits for its own Slack
 * app and is not in Slack yet. Stored as the presence's `errorCode`, as a
 * Slack plan without user groups stores `paid_plan_required`.
 */
export const AWAITING_OWN_APP = 'awaiting_own_app';

/**
 * An Agent addressed through a Slack user group. Stored JSON without `kind` is this shape.
 * `app` is an app lifecycle record attached while the group still holds the
 * handle: an app being created or waiting for Allow, or one that was removed
 * after the group took the handle back. It never derives the group's
 * `desiredState` or `health`, and it is never live: once the app holds the
 * handle the presence is an `AgentAppPresence`, so the type admits no live
 * record here, and the read boundary drops a stored one with an operator line.
 */
export interface UserGroupPresence extends AgentPresenceBase {
  kind?: 'user_group';
  userGroupId?: string;
  pendingCreate?: PendingUserGroupCreate;
  app?: AttachedAgentApp;
}

/** The Slack app Chickpea created for one Agent, without its secrets. */
export interface AgentAppRecord {
  appId: string;
  clientId: string;
}

export type AgentAppIcon = 'agent_avatar' | 'default_avatar' | 'not_set';

/** Where the sequence picks up after an Owner chooses Try again. */
export type AgentAppResume = 'releasing_handle' | 'creating' | 'created' | 'icon_set' | 'uninstalling';

export type AgentAppAttention =
  | 'handle_release_failed'
  | 'ambiguous_create'
  | 'create_refused'
  | 'slack_busy'
  | 'urls_refused'
  | 'config_token_needed'
  | 'app_removed'
  | 'uninstall_failed';

/** One Owner's open Allow link: a digest of its nonce and when it expires. */
export interface AgentAppConsent {
  nonceDigest: string;
  expiresAt: number;
}

/**
 * How far moving the handle from the user group to the live app has got.
 * Absent means `done`, so a record stored before the switch was tracked reads as finished.
 */
export type AgentAppSwitchProgress = 'live' | 'group_pending' | 'bring_in_pending' | 'owner_told' | 'done';

/**
 * Why bringing a live app to match its Agent stopped: no usable configuration
 * token; Slack refused the definition's content (`update_refused`), refused
 * something else, or kept not answering (`update_failed`); the app is gone at
 * Slack (`app_not_found`, written only by an earlier build: the app's removal
 * is committed instead now); or the app's own record would not let Chickpea
 * touch it. It holds for the Agent as it was then, so the app is tried again
 * once the Agent changes, a token is pasted, or an Owner asks; an update that
 * did not go through is also tried again once it is a day old. A missing
 * token holds whatever the Agent becomes: only a token, or an Owner asking,
 * can change that.
 */
export type AgentAppFollowRefusal = AgentAppFollowAttention | 'app_not_found' | 'record_refused';

/** The refusals an Owner can act on, shown beside a live app that keeps answering. */
export type AgentAppFollowAttention = 'config_token_needed' | 'update_refused' | 'update_failed';

/** One Agent as its app in Slack shows it: the fingerprint of the definition Chickpea makes for it, and its avatar revision. */
export interface AgentAppFollowTarget {
  manifestFingerprint: string;
  avatarRevision: number;
}

/**
 * What the app in Slack was last brought to match: the definition, once
 * Slack took it, and the avatar revision whose picture it set; a refusal
 * with the target it was refused for; and the number of the job row that
 * last ran it, where arming its next job starts counting. An app recorded
 * without it, or without a field, is brought to match on the next run.
 */
export interface AgentAppFollows {
  manifestFingerprint?: string;
  avatarRevision?: number;
  refused?: AgentAppFollowTarget & { reason: AgentAppFollowRefusal; at: number };
  row?: number;
}

export type AgentAppLifecycle =
  | { state: 'releasing_handle'; at: number; startedBy: string }
  /** Written before the create call, which has no idempotency key. */
  | { state: 'creating'; at: number; startedBy: string; manifestFingerprint: string }
  | { state: 'created'; at: number; startedBy: string; app: AgentAppRecord }
  | { state: 'urls_set'; at: number; startedBy: string; app: AgentAppRecord; follows?: AgentAppFollows }
  | { state: 'icon_set'; at: number; startedBy: string; app: AgentAppRecord; icon: AgentAppIcon; follows?: AgentAppFollows }
  | {
      state: 'awaiting_consent';
      at: number;
      startedBy: string;
      app: AgentAppRecord;
      icon: AgentAppIcon;
      follows?: AgentAppFollows;
      /**
       * The "ready, choose Allow" message, posted only when no press sent the Owner's browser to Slack's Allow screen
       * (a Try again pressed in Slack). Nothing reads it.
       */
      allowDm?: { channelId: string; ts: string };
      /** One unexpired nonce per Owner, keyed by that Owner's Slack user ID. */
      consents?: Readonly<Record<string, AgentAppConsent>>;
    }
  | {
      state: 'active';
      at: number;
      app: AgentAppRecord;
      icon: AgentAppIcon;
      botUserId: string;
      installedAt: number;
      installedBy: string;
      switchProgress?: AgentAppSwitchProgress;
      /** The switch finished without the Owner's result message: Slack refused it, or every try failed. */
      ownerNotTold?: true;
      follows?: AgentAppFollows;
    }
  | { state: 'uninstalling'; at: number; startedBy: string; app: AgentAppRecord; botUserId?: string; next: 'uninstall' | 'delete' }
  | {
      state: 'needs_attention';
      at: number;
      startedBy: string;
      reason: AgentAppAttention;
      resume: AgentAppResume;
      app?: AgentAppRecord;
      icon?: AgentAppIcon;
      botUserId?: string;
    };

/**
 * An Agent with its own Slack app. `app` is the source of truth; the base's
 * `desiredState` and `health` are derived from it on every read, so no stored
 * flag can disagree with the lifecycle.
 */
export interface AgentAppPresence extends AgentPresenceBase {
  kind: 'agent_app';
  app: AgentAppLifecycle;
  /**
   * The user group that held the handle, and its state before the start.
   * Retire re-enables the group; an undone start restores that state, which
   * older records lack. `answers` is true while the group is still enabled
   * and its ID still routes to this Agent; absent means false.
   * `enableRefused` marks a removed app whose group Slack refused to turn
   * back on, the Owner told: nothing turns it on again until an Owner asks.
   */
  released?: {
    userGroupId: string;
    desiredState?: AgentPresenceDesiredState;
    health?: AgentPresenceHealth;
    answers?: boolean;
    enableRefused?: true;
  };
  userGroupId?: never;
  pendingCreate?: never;
}

/** Desired and observed Slack address state owned directly by an Agent. */
export type AgentSlackPresence = UserGroupPresence | AgentAppPresence;

export type ActiveAgentApp = Extract<AgentAppLifecycle, { state: 'active' }>;

/** An app record a user group holds the handle beside: any state but live. */
export type AttachedAgentApp = Exclude<AgentAppLifecycle, ActiveAgentApp>;

/** The Agent's app lifecycle record, whether the app holds the handle or is attached to its user group. */
export function appRecordOf(presence: AgentSlackPresence | undefined): AgentAppLifecycle | undefined {
  return presence?.app;
}

/** The user group whose ID routes to this Agent: its own, or the released one while it still answers. */
export function answeringUserGroupId(presence: AgentSlackPresence | undefined): string | undefined {
  if (presence?.kind !== 'agent_app') return presence?.userGroupId;
  return presence.released?.answers === true ? presence.released.userGroupId : undefined;
}

/** An Agent whose own Slack app is installed and answering. */
export function agentAppIsLive(
  presence: AgentSlackPresence | undefined,
): presence is AgentAppPresence & { app: ActiveAgentApp } {
  return presence?.kind === 'agent_app' && presence.app.state === 'active';
}

export interface CustomAgentConfig {
  id: string;
  /** System Agents are product-owned and never appear in user-Agent administration. */
  kind: AgentKind;
  /** Durable optimistic-concurrency token. Persisted agents always expose it. */
  revision: number;
  /** Internal immutable fence for write-only connection credential operations. */
  credentialIncarnation?: string;
  name: string;
  description?: string;
  instructions: string;
  enabled: boolean;
  /** New Agent-platform lifecycle. Optional only while legacy call sites move. */
  lifecycle?: AgentLifecycle;
  creatorMembershipId?: string;
  editPolicy?: AgentEditPolicy;
  unplacedDmAccess?: AgentUnplacedDmAccess;
  configurationGeneration?: number;
  slackPresence?: AgentSlackPresence;
  archivedAt?: number;
  model?: string;
  /** Effort pinned with `model`; absent when unset or when the Agent follows the Workspace default. */
  modelEffort?: ModelEffort;
  skills: SkillConfig[];
  mcpServers: McpConnectionConfig[];
  apiConnections: ApiConnectionConfig[];
  repositories: RepositoryGrant[];
  /**
   * Website sign-in grants. The config store always materializes this (rows
   * persisted before the field read as []), but Agents frozen into thread or
   * routine snapshots before it existed deserialize without it, so readers
   * treat a missing value as [].
   */
  websiteLogins?: WebsiteLoginGrant[];
}

export function unplacedDmAccessOf(agent: Pick<CustomAgentConfig, 'unplacedDmAccess'>): AgentUnplacedDmAccess {
  return agent.unplacedDmAccess ?? 'creator_only';
}

export type SlackTransportMode = 'direct' | 'gateway';
export type InstallationHealth = 'pending' | 'healthy' | 'needs_attention' | 'revoked';
export type WorkspaceRuntimeContract = 'legacy' | 'chickpea-v1';

export type WorkspaceModelDefaultProvenance =
  | 'installation_bootstrap'
  | 'migrated_agent'
  | 'migrated_environment'
  | 'migration_pending'
  | 'admin_selected';

/** Live Workspace model policy. Provider readiness is derived, not persisted here. */
export interface WorkspaceModelDefault {
  workspaceId: string;
  /** Missing while migration or installation requires an administrator to choose a model. */
  modelId?: string;
  effort?: ModelEffort;
  revision: number;
  provenance: WorkspaceModelDefaultProvenance;
  lastChangedByMembershipId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceModelDefaultInput {
  workspaceId: string;
  modelId?: string;
  effort?: ModelEffort;
  provenance: WorkspaceModelDefaultProvenance;
  lastChangedByMembershipId?: string;
}

/**
 * Model roles. `chat` is the conversational model and keeps its existing
 * storage (`config_workspace_model_defaults` and `config_agents.model`); every
 * other role lives in the additive role tables. Adding a role here is a
 * configuration change plus an adapter, never a new settings concept.
 */
export const MODEL_ROLES = ['chat', 'image', 'coding'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

/** Roles stored in the additive role tables. `chat` is deliberately excluded. */
export const NON_CHAT_MODEL_ROLES = ['image', 'coding'] as const;
export type NonChatModelRole = (typeof NON_CHAT_MODEL_ROLES)[number];

export function isNonChatModelRole(value: string): value is NonChatModelRole {
  return (NON_CHAT_MODEL_ROLES as readonly string[]).includes(value);
}

/** One Workspace-wide default for a non-chat role. One revision per role row. */
export interface WorkspaceModelRole {
  workspaceId: string;
  role: NonChatModelRole;
  /** Absent means the role is unset; the Agent gets no capability for it. */
  modelId?: string;
  /** Only the coding role carries an effort. */
  effort?: ModelEffort;
  revision: number;
  lastChangedByMembershipId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceModelRoleInput {
  workspaceId: string;
  role: NonChatModelRole;
  modelId?: string;
  effort?: ModelEffort;
  lastChangedByMembershipId?: string;
}

/** One Agent's override for a non-chat role. Absent `modelId` clears it. */
export interface AgentModelRole {
  agentId: string;
  role: NonChatModelRole;
  modelId?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentModelRoleInput {
  agentId: string;
  role: NonChatModelRole;
  modelId?: string;
}

export type ChickpeaCutoverModelClassification =
  | 'untouched_cloudflare_starter'
  | 'explicit_agent_pin'
  | 'environment_default'
  | 'model_missing';

export type ChickpeaCutoverState = 'prepared' | 'activated' | 'rolled_back';

/** Non-secret Stage 1 evidence. Provider health is joined at the operator boundary. */
export interface ChickpeaCutoverPreflight {
  workspaceId: string;
  state: ChickpeaCutoverState;
  runtimeContract: WorkspaceRuntimeContract;
  installationRevision: number;
  defaultModelId?: string;
  defaultRevision: number;
  defaultProvenance: WorkspaceModelDefaultProvenance;
  modelClassification: ChickpeaCutoverModelClassification;
  systemPrincipalCount: number;
  validChickpeaPrincipalCount: number;
  routeCount: number;
  routeBackfillCount: number;
  pinnedAgentCount: number;
  inheritingAgentCount: number;
  starterPinClearCount: number;
  uncertainStarterPinCount: number;
  collisions: Array<{
    agentId: string;
    field: 'id' | 'name' | 'handle' | 'system_principal';
  }>;
  blockers: Array<
    | 'workspace_default_missing'
    | 'reserved_identity_collision'
    | 'system_principal_invalid'
  >;
}

export interface PrepareChickpeaCutoverInput {
  workspaceId: string;
  /** Captured once during Stage 1; never consulted by activated runtime policy. */
  legacyEnvironmentModel?: string;
}

export interface ActivateChickpeaCutoverInput {
  workspaceId: string;
  expectedInstallationRevision: number;
  expectedDefaultRevision: number;
  /** Static catalog and credential preflight result from the trusted operator boundary. */
  defaultReady: boolean;
}

export interface ChickpeaCutoverActivation {
  workspaceId: string;
  runtimeContract: WorkspaceRuntimeContract;
  installationRevision: number;
  defaultRevision: number;
  systemAgentId: string;
  routeCount: number;
  routeBackfillCount: number;
  starterPinCleared: boolean;
  starterPinPreserved: boolean;
  activatedAt: number;
}

export interface RollbackChickpeaCutoverInput {
  workspaceId: string;
  expectedInstallationRevision: number;
}

/** One Slack installation per deployed workspace; never a user-facing identity. */
export interface WorkspaceInstallation {
  workspaceId: string;
  revision: number;
  transportMode: SlackTransportMode;
  runtimeContract: WorkspaceRuntimeContract;
  defaultAgentId: string;
  teamId?: string;
  appId?: string;
  botUserId?: string;
  gatewayBindingId?: string;
  health: InstallationHealth;
  healthDetail?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Whether any Agent here has a Slack app record: worked out by the store on
   * each single read, never stored. A store on older code leaves it out,
   * which a reader takes as "maybe", so it still reads the Agents' app bots.
   */
  agentApps?: boolean;
}

export interface EnsureWorkspaceInstallationInput {
  workspaceId: string;
  transportMode: SlackTransportMode;
  defaultAgentId?: string;
  teamId?: string;
  appId?: string;
  botUserId?: string;
  gatewayBindingId?: string;
  /** Defaults to chickpea-v1. 'legacy' exists only for compatibility installs. */
  runtimeContract?: WorkspaceRuntimeContract;
  /**
   * False when the deployment cannot run the keyless first-run model (it has
   * no Workers AI binding): the Workspace default then starts unset, as on
   * Node, until someone chooses a model. Unset keeps the target's rule.
   */
  keylessModelDefault?: boolean;
}

export interface WorkspaceInstallationPatch {
  transportMode?: SlackTransportMode;
  /** Internal rollout gate; Admin never writes this directly. */
  runtimeContract?: WorkspaceRuntimeContract;
  teamId?: string | null;
  appId?: string | null;
  botUserId?: string | null;
  gatewayBindingId?: string | null;
  health?: InstallationHealth;
  healthDetail?: string | null;
}

export type AgentChannelGrantStatus = 'pending' | 'active' | 'needs_attention';

/** A Channel grants reach to many Agents and carries no behavior of its own. */
export interface AgentChannelGrant {
  workspaceId: string;
  channelId: string;
  agentId: string;
  revision: number;
  status: AgentChannelGrantStatus;
  createdByMembershipId: string;
  channelLabel?: string;
  channelIsPrivate?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type AgentChannelGrantInput = Omit<
  AgentChannelGrant,
  'revision' | 'createdAt' | 'updatedAt'
>;

export interface AgentThreadRoute {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  agentId: string;
  agentGeneration: number;
  /** Positive tenure counter for this owner within the Slack root. */
  ownerIncarnation: number;
  /** Frozen retry receipt for the message that most recently changed owners. */
  handoff?: AgentThreadHandoff;
  revision: number;
  updatedAt: number;
}

export interface AgentThreadHandoff {
  transferMessageTs: string;
  previousAgentId: string;
  /** Undefined until the bounded legacy fallback has been attempted. */
  context?: Array<{
    messageTs: string;
    role: SlackPublicContextRole;
    text: string;
    agentId?: string;
  }>;
}

export type AgentThreadRouteInput = Omit<
  AgentThreadRoute,
  'revision' | 'updatedAt' | 'ownerIncarnation'
> & {
  /** Optional only during the Stage 1 compatibility window; defaults to 1. */
  ownerIncarnation?: number;
};

/**
 * Who wrote a thread-record row: a person, one of this installation's
 * Chickpea Agents, or another app (alert bots, webhooks, other AI agents).
 */
export type SlackPublicContextRole = 'human' | 'agent' | 'app';

/** An image file of a recorded message, for the host's image inventory only. */
export interface SlackPublicContextImage {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface SlackPublicContextFileRef {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** A file shared with a recorded message: label, type, size. Never contents. */
export interface SlackPublicContextFile {
  name: string;
  type?: string;
  sizeBytes?: number;
}

/**
 * The thread record: bounded Slack-visible messages of a thread an Agent is
 * part of, kept in the deployment's own state and never private runtime
 * state. 200 rows per thread; a thread is dropped after 30 days without
 * activity; Slack edits and deletes are applied.
 */
export interface SlackPublicContextEntry {
  workspaceId: string;
  channelId: string;
  rootTs: string;
  messageTs: string;
  role: SlackPublicContextRole;
  text: string;
  agentId?: string;
  /** A confirmed reply from a whole-turn job, outside the Agent's Flue transcript. */
  wholeTurn?: true;
  /** Slack user id of a person, or the bot/app id of an app. */
  authorId?: string;
  /** Posting name of an app or Agent row. People's names are resolved at read time. */
  authorName?: string;
  files?: SlackPublicContextFile[];
  /**
   * Image files of the message, host-side only: the thread image inventory
   * rebuilds its handles from these when a turn reads the record instead of
   * Slack. Never rendered into model-facing text.
   */
  images?: SlackPublicContextImage[];
  /** The message's other files, host-side only, as `images`. Never rendered into model-facing text. */
  fileRefs?: SlackPublicContextFileRef[];
  /**
   * Set on a thread's root row when the record was seeded from a read that
   * could not reach every reply: replies older than this timestamp (after
   * the root) may be missing from the record.
   */
  gapBeforeTs?: string;
  /** Slack timestamp of an edit; excludes later revisions from an earlier turn. */
  contentVersionTs?: string;
  updatedAt: number;
}

export type SlackPublicContextEntryInput = Omit<SlackPublicContextEntry, 'updatedAt'>;

export const MAX_SLACK_PUBLIC_HANDOFF_MESSAGES = 20;

export interface RecentSlackPublicContextInput {
  workspaceId: string;
  channelId: string;
  agentId: string;
  beforeMessageTs: string;
  limit: number;
}

/** One DM channel's Agent replies since a time, newest per Agent. */
export interface RecentSlackAgentRepliesInput {
  workspaceId: string;
  channelId: string;
  /** Slack ts: only replies at or after it count. */
  sinceMessageTs: string;
}

export interface RecentSlackAgentReply {
  agentId: string;
  /** The Agent's newest reply in the channel. */
  messageTs: string;
}

export type ConnectionAccountOwnerKind = 'team' | 'member';
export type ConnectionAccountLifecycle = 'pending' | 'ready' | 'needs_attention' | 'revoked';

/**
 * The one request that shows an API connection's key works: a read on the
 * connection's first host. A check sends it only while it still fits the
 * connection (connections/connection-check.ts).
 */
export interface ApiConnectionCheckRequest {
  method: 'GET' | 'HEAD';
  /** A path on the connection's first host, starting with `/`. */
  path: string;
}

/**
 * Server-owned: why the key in an account's secret slot is not in use yet. A
 * person typed it on the setup page, the Slack Add key form or Admin, and its
 * check did not answer 2xx, so the account stays not ready and no Agent sends
 * it. A check that answers 2xx, or an edit that moves where the key goes,
 * removes it.
 */
export interface PendingConnectionKey {
  /** The check's connection reason code (connections/connection-reason.ts). */
  code: string;
  /** The reason's sentence a person reads, which Admin and the connection's status show. */
  summary: string;
  checkedAt: number;
}

/** Why Chickpea turned a connection off; the sentences are in connections/health-view.ts. */
export type ConnectionAttentionCode =
  | 'key_rejected' | 'needs_sign_in' | 'sign_in_expired' | 'sign_in_app_changed' | 'sign_in_failed'
  | 'switched_to_sign_in' | 'key_missing' | 'oauth_client_rejected' | 'sign_in_not_renewable';

/** Server-owned: why an account is `needs_attention`; the store drops it with any other lifecycle. */
export interface ConnectionAttention {
  code: ConnectionAttentionCode;
  /** The HTTP status that confirmed it. */
  status?: number;
  at: number;
}

/**
 * Server-owned, MCP only: Chickpea's last tool listing. `total` counts the
 * usable tools in the pages fetched; `more`: a cursor remained.
 */
export interface McpToolsListed {
  at: number;
  total: number;
  more?: true;
}

/** Non-secret API policy owned by one Agent-scoped connection account. */
export interface ConnectionAccountApiPolicy {
  kind: 'api';
  allowedHosts: string[];
  pathPrefixes: string[];
  headerName: string;
  headerValuePrefix?: string;
  /** Absent: the one key as headerName and headerValuePrefix say. */
  keySending?: KeySending;
  /**
   * Each host with its own path prefixes. When present, allowedHosts and
   * pathPrefixes hold its exact legacy projection: its hosts and the union of
   * its prefixes.
   */
  hostPaths?: ApiHostPaths[];
  allowedMethods: string[];
  authMode: 'credential' | 'oauth';
  oauthProvider?: ApiOAuthProviderKind;
  oauthScopes?: string[];
  oauthAppType?: 'workspace-internal' | 'external';
  /** Custom sign-ins only. Absent grant: authorization_code. */
  oauthServer?: ApiOAuthServer;
  oauthGrant?: ApiOAuthGrant;
  /** Internal generation token for the currently authorized OAuth attempt; a custom sign-in's token needs it to match. */
  oauthAttemptId?: string;
  presetId?: string;
  /** Plain-text notes on using this connection, which the Agent that owns it reads as a skill. */
  guide?: string;
  /**
   * Server-owned: the path a saved key was last checked against, which every
   * later check without its own path sends. Absent on connections saved before
   * it existed, which are checked at their first host and path prefix.
   */
  checkRequest?: ApiConnectionCheckRequest;
  pendingKey?: PendingConnectionKey;
  attention?: ConnectionAttention;
}

/** Non-secret MCP policy owned by one Agent-scoped connection account. */
export interface ConnectionAccountMcpPolicy {
  kind: 'mcp';
  url: string;
  transport: 'streamable-http' | 'sse';
  authMode: 'none' | 'bearer' | 'oauth';
  headerNames: string[];
  /** Header that receives this account's single write-only credential. */
  credentialHeaderName?: string;
  credentialValuePrefix?: string;
  /** The connector remains usable when no credential is stored. */
  credentialOptional?: boolean;
  /** Absent: the one key as authMode and the credential header fields say. */
  keySending?: KeySending;
  discoveredTools: McpConnectionToolInfo[];
  toolAccessMode?: 'auto' | 'review';
  toolPolicies?: Record<string, McpToolPolicy>;
  allowedTools: string[];
  oauthScope?: string;
  /** Internal generation token for the currently authorized OAuth attempt. */
  oauthAttemptId?: string;
  presetId?: string;
  /** Plain-text notes on using this connection, which the Agent that owns it reads as a skill. */
  guide?: string;
  pendingKey?: PendingConnectionKey;
  attention?: ConnectionAttention;
  toolsListed?: McpToolsListed;
}

/**
 * Non-secret policy for an account whose OAuth tokens and API execution are
 * delegated to a managed connector provider. Chickpea still owns account
 * selection, Agent capability ceilings, and invocation authorization.
 */
export interface ManagedResourceSelection {
  /** Opaque Chickpea identifier safe to expose in a runtime plan. */
  handle: string;
  /** Provider identifier kept in execution-only policy. */
  providerRef: string;
  /** Display-safe Admin label. */
  label: string;
  /** Structured Google Ads billing currency; never inferred from the display label. */
  currencyCode?: string;
}

export type ManagedAccountResourceConstraints = Record<
  string,
  ManagedResourceSelection[]
>;

export type ManagedBindingResourceConstraints = Record<string, string[]>;

/**
 * Whether the store could not read a binding's constraints, which it then
 * reads as `{ unreadable: [] }`. A writer refuses such a binding: saving it
 * back would erase the stored map.
 */
export function resourceConstraintsUnreadable(binding: Pick<AgentConnectionBinding, 'resourceConstraints'>): boolean {
  return binding.resourceConstraints !== undefined && 'unreadable' in binding.resourceConstraints;
}

/** Durable upper bound shared by account ceilings, Agent bindings, and Admin discovery. */
export const MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY = 256;

/** What Chickpea knows about one entry of a binding's resource constraints. Never authority. */
export interface ManagedBindingResourceLabel {
  name: string;
  mimeType?: string;
  /** The Agent created it, and it joined the Agent's choice then. */
  byAgent?: true;
  checkedAt?: number;
  /** The connected account could not open it when last checked. */
  unavailable?: true;
}

/** Labels by resource-constraint key, then by the entry they describe. */
export type ManagedBindingResourceLabels = Record<string, Record<string, ManagedBindingResourceLabel>>;

export const MAX_MANAGED_RESOURCE_LABEL_NAME = 240;

export interface ManagedProviderGrantSummary {
  /**
   * Display-only provider-grant evidence; never used as a local authorization
   * list. `id` (a canonical Notion id) lets a view show only an Agent's pages.
   */
  items: Array<{ id?: string; type: 'page' | 'database'; label: string }>;
  truncated: boolean;
}

/** Who signed in to the provider and under which Composio auth-config lane. Never a name or email. */
export interface ManagedSignIn {
  /** `notion:<workspace id>:<user id>` from Notion, else `member:<membership id>` of the signer. Notion only. */
  person?: string;
  accessLane: 'read' | 'write';
  /** The membership id of the member who completed this sign-in. Absent on sign-ins recorded before it existed. */
  signedBy?: string;
}

export interface ConnectionAccountManagedPolicy {
  kind: 'managed';
  /** Connector infrastructure adapter, for example `composio`. */
  adapterId: string;
  /** Provider-local toolkit identifier, for example `gmail`. */
  toolkit: string;
  /** Opaque remote principal used to isolate this account at the adapter. */
  principalRef: string;
  /** Exact opaque remote account to pin on every invocation. */
  accountRef: string;
  /** Stable Chickpea capability names, never raw provider tool slugs. */
  allowedCapabilities: string[];
  /** Account-level resource maximum. Provider references stay execution-only. */
  resourceConstraints?: ManagedAccountResourceConstraints;
  /** Safe summary of the provider-enforced grant, such as Notion's page picker. */
  grantSummary?: ManagedProviderGrantSummary;
  /** Recorded at sign-in and on every rotation. Absent on accounts connected before it existed. */
  signIn?: ManagedSignIn;
  /** Common generation-token shape used by generic connection policy handling. */
  oauthAttemptId?: string;
  /** Installation provider revision that last validated this exact account. */
  providerGeneration?: number;
  /** One-way project fingerprint. It is safe metadata, never a credential. */
  providerLineage?: string;
}

export type ConnectionAccountPolicy =
  | ConnectionAccountApiPolicy
  | ConnectionAccountMcpPolicy
  | ConnectionAccountManagedPolicy;

/**
 * Agent-scoped connection record. Its durable binding is the ownership record.
 * Native secret material stays behind secretRefId; managed policies keep that
 * local slot empty.
 */
export interface ConnectionAccount {
  id: string;
  workspaceId: string;
  revision: number;
  ownerKind: ConnectionAccountOwnerKind;
  /** Required for personal accounts and absent for team accounts. */
  ownerMembershipId?: string;
  /** The member who may manage a team account alongside Chickpea Admins. */
  createdByMembershipId: string;
  providerId: string;
  label: string;
  purpose?: string;
  identity?: McpConnectionIdentity;
  policy: ConnectionAccountPolicy;
  secretRefId: string;
  lifecycle: ConnectionAccountLifecycle;
  createdAt: number;
  updatedAt: number;
}

export type ConnectionAccountInput = Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>;

export interface AgentConnectionBinding {
  agentId: string;
  connectionAccountId: string;
  providerId: string;
  /** Empty means every capability allowed by the account policy. */
  allowedCapabilities: string[];
  /** Chickpea-local resource handles that may only narrow the account maximum. */
  resourceConstraints?: ManagedBindingResourceConstraints;
  /** Names for constraint entries; a write keeps only those whose entry it keeps. */
  resourceLabels?: ManagedBindingResourceLabels;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type AgentConnectionBindingInput = Omit<
  AgentConnectionBinding,
  'createdAt' | 'updatedAt'
>;

export interface AgentOwnedConnectionInput {
  account: ConnectionAccountInput;
  binding: AgentConnectionBindingInput;
}

export interface AgentOwnedConnection {
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
}

/**
 * One atomic change to a sign-in group: the live managed accounts that share
 * one remote account. `members` must be exactly the live accounts holding
 * `adapterId` and `accountRef`, each at its current revision.
 */
export interface SignInGroupChange {
  adapterId: string;
  accountRef: string;
  members: ReadonlyArray<{
    connectionAccountId: string;
    expectedRevision: number;
    /** A new capability ceiling for this member only. */
    allowedCapabilities?: string[];
  }>;
  /** Every shared policy field, written to all members. A field absent here is removed. */
  shared: SignInGroupPolicy;
  lifecycle?: 'pending' | 'ready' | 'needs_attention';
  /** A new account and binding for another Agent, joining the group as changed. Every member must already be ready. */
  join?: AgentOwnedConnectionInput;
}

export type SignInReferenceRelease =
  | { kind: 'released'; account: ConnectionAccount }
  | { kind: 'last_reference' };

export type AgentScheduleState = 'active' | 'paused' | 'needs_attention' | 'archived';

/** Cross-domain authority reference; the routine engine owns execution details. */
export interface AgentScheduleReference {
  scheduleId: string;
  agentId: string;
  workspaceId: string;
  channelId: string;
  destinationKind: 'channel' | 'direct_thread';
  /** Internal consistency checksum. Never expose it as an authority credential. */
  destinationBindingDigest: string | null;
  createdByMembershipId: string;
  /** The current trusted actor whose personal accounts and authority are used. */
  runsAsMembershipId: string;
  /** Changes only through an explicit authority assignment receipt. */
  authorityReceiptId: string;
  requiredConnectionAccountIds: string[];
  /** Routine revision whose account requirements were last bound by a save. */
  boundRoutineVersion?: number;
  /** Connections whose provider outage changed this schedule from active to needs-attention. */
  connectionPauseAccountIds?: string[];
  /** The schedule was already non-active before the first recorded connection outage. */
  connectionPausePreservesState?: boolean;
  state: AgentScheduleState;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type AgentScheduleReferenceInput = Omit<
  AgentScheduleReference,
  | 'destinationKind'
  | 'destinationBindingDigest'
  | 'revision'
  | 'createdAt'
  | 'updatedAt'
> & {
  /** Omitted legacy callers remain Channel references. */
  destinationKind?: AgentScheduleReference['destinationKind'];
  destinationBindingDigest?: string | null;
};

/** Create/seed input. Persistence assigns revision 1 regardless of caller input. */
export type AgentCreateInput = Omit<CustomAgentConfig, 'revision' | 'kind' | 'credentialIncarnation'> & {
  revision?: number;
  /** User is the only accepted public default; system creation uses a dedicated gate. */
  kind?: AgentKind;
};

export type ChannelLifecycle = 'active' | 'archived';

/** Reach-only Slack Channel inventory. Agent behavior lives on the Agent. */
export interface ChannelConfig {
  workspaceId: string;
  channelId: string;
  /** Persisted Channels always expose a positive revision. */
  revision?: number;
  label?: string;
  lifecycle: ChannelLifecycle;
}

export interface BotIdentityConfig {
  avatarPath: string;
}

export interface ModelCredentialAttribution {
  credentialRefId: string;
  version: number;
  providerId: string;
  sourceKind: 'stored' | 'environment' | 'cloudflare_binding' | 'custom' | 'platform';
  label: string;
  scopeLabel: string | null;
  unknownRotation: boolean;
}

export type AgentModelSource = 'workspace_default' | 'pinned' | 'legacy_environment';

/** Non-secret policy facts frozen when a message is admitted. */
export interface AgentModelAttribution {
  source: AgentModelSource;
  providerId: string;
  /** Present only when source is Workspace default. */
  workspaceDefaultRevision?: number;
  /** Active model-catalog revision when one governed this route. */
  catalogRevision?: string;
}

export interface ResolvedAssignment {
  workspaceId: string;
  channelId: string;
  agentId: string;
  /** Routing contract frozen when Slack admits the message. */
  runtimeContract?: WorkspaceRuntimeContract;
  /** Explicit base-app channel mentions are a memoryless workspace-management entry point. */
  interactionMode?: 'workspace_management';
  channelLabel?: string;
  /** Live Channel inventory revision; missing on direct conversations. */
  channelRevision?: number;
  /** Persisted ownership epoch; later handoffs increment it. */
  ownerIncarnation?: number;
  /** Bounded Slack-visible history frozen only for an ownership handoff. */
  handoffContext?: Array<Pick<
    SlackPublicContextEntry,
    'messageTs' | 'role' | 'text' | 'agentId'
  >>;
  agent: CustomAgentConfig;
  /**
   * This Agent answers an ask in a thread another Agent owns. It keeps its
   * own transcript of the thread and never takes the thread over.
   */
  threadGuest?: true;
  /**
   * The other Agents this Agent may ask here, and by which handle: in a
   * Channel, the active user Agents granted there; in a direct thread, the
   * Agents in that thread.
   */
  teammates?: AgentTeammate[];
  /**
   * The turn is in its Agent app's own DM, which no other bot is in: its
   * teammates are named to it there, never asked.
   */
  inAgentAppDm?: true;
  /**
   * The Agents the requester may use, frozen at ingress for the system
   * Agent's root DM turn: the front desk it may hand the request to.
   */
  frontDesk?: FrontDeskDirectory;
  // Optional pre-resolved model label. Set only when the assignment is served
  // from a frozen thread snapshot; undefined means resolve from the agent via
  // model policy at turn time.
  model?: string;
  /** Effort frozen with `model`; absent runs the model's standard level. */
  effort?: ModelEffort;
  modelAttribution?: AgentModelAttribution;
  modelCredential?: ModelCredentialAttribution;
  modelRoute?: import('./model-routing.ts').FrozenModelRoute;
  modelUnavailable?: true;
  /** Opaque whole-turn selection for a Slack job or routine. Ordinary model preparation stays unavailable. */
  workspaceTurnKey?: string;
  /** Closed cause of a model policy refusal, absent on older turns. */
  modelProblem?: typeof import('../observability/run-failure.ts').modelProblems[number];
}

/** How Slack writes a live mention of an Agent: its user group, or its own app's bot user. */
export type SlackAgentAddress =
  | { userGroupId: string }
  | { botUserId: string };

export type AgentTeammate = { name: string; handle: string } & SlackAgentAddress;

/** One Agent the front desk may hand a request to: names only, never ids or secrets in the prompt. */
export interface FrontDeskAgent {
  id: string;
  name: string;
  handle?: string;
  /** The first sentence of the Agent's description. */
  purpose?: string;
  /** What the requester would get in a run: account and connection names. */
  connections: string[];
  /** Hosts of the Agent's enabled website logins, while the browser is connected. */
  websiteHosts: string[];
  skills: string[];
  /** Names left out of each list past its cap. */
  more: { connections: number; websiteHosts: number; skills: number };
  /**
   * The requester created it, or it answered them in this DM within the
   * recent window, so it may take a message without the person's pick.
   */
  direct?: true;
}

export interface FrontDeskDirectory {
  agents: FrontDeskAgent[];
  /** Agents the person may use that the list leaves out. */
  omitted: number;
  /** Slack could not confirm every Agent's placement, so some may be missing. */
  incomplete: boolean;
  /** The listed Agent that last replied in this DM within the window. */
  recent?: { agentId: string; lastUsedTs: string };
}

// A snapshot IS a resolved assignment frozen at a thread's first turn, plus the
// resolved model/provider/instructions. Declaring the relation lets a
// snapshot be used directly wherever a ResolvedAssignment is expected.
// The host selects a subscription for each new job, never for the thread.
interface AgentSnapshotBase extends Omit<ResolvedAssignment, 'workspaceTurnKey'> {
  model: string;
  providerId: string;
  instructions: string;
  repositories: RepositoryGrant[];
  snapshotHash: string;
  createdAt: number;
}

/** Read compatibility for work admitted before Workspace-default attribution existed. */
export interface AgentSnapshotV2 extends AgentSnapshotBase {
  schemaVersion: 2;
}

export interface AgentSnapshotV3 extends AgentSnapshotBase {
  schemaVersion: 3;
  modelAttribution: AgentModelAttribution;
}

export type AgentSnapshot = AgentSnapshotV2 | AgentSnapshotV3;

export interface AgentSnapshotRootReference {
  threadKey: string;
  agentId: string;
  lastActivityAt: number;
}
