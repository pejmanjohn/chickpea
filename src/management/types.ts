import type { ConfigAgentPatch } from '../config/store.ts';
import type { WorkspaceModelChoiceRefusal } from '../config/model-choices.ts';
import type { ModelEffortRejection } from '../config/model-effort-capability.ts';
import type { ModelEffort } from '../config/model-effort.ts';
import type { ProviderKeyId } from '../config/provider-key-ids.ts';
import type {
  AgentEditPolicy,
  AgentChannelGrantStatus,
  AgentCreateInput,
  AgentPresenceHealth,
  AgentScheduleState,
  ChannelConfig,
  ConnectionAccountOwnerKind,
  CustomAgentConfig,
  ModelRole,
  NonChatModelRole,
} from '../config/types.ts';
import type {
  MembershipStatus,
  OrganizationRole,
} from '../identity/types.ts';
import type { RoutineContentAccess } from '../routines/content-access.ts';
import type {
  RoutineDefinition,
  RoutineOutputPolicy,
  RoutineRun,
  RoutineState,
} from '../routines/types.ts';
import type { WebsiteLoginView } from '../browser/agent-website-logins.ts';
import type { SkillUploadIssue } from '../config/skill-upload.ts';
import type { PassageEdit } from './passage-edits.ts';
import type { DefaultAgentAvatarFile } from '../slack/agent-presence/default-avatar-pool.ts';
import type { AgentAuthoringReason } from './agent-authoring/index.ts';
import type {
  ManagementApiConnection,
  ManagementConnectionStatus,
  ManagementMcpConnection,
} from './agent-connections.ts';
import type { GroupDmEligibility } from '../slack/agent-access.ts';
import type { SlackCommandAddress } from '../slack/command-address.ts';
import type { ApiConnectionCheck, CheckedMcpConnection, ConnectionAuthShape } from '../connections/connection-check.ts';
import type { RequesterTextSource } from '../slack/requester-text-source.ts';

export type { ConnectionAuthShape };

export type ManagementOrigin =
  | {
      kind: 'slack';
      workspaceId: string;
      channelId: string;
      threadTs: string;
      /** Trusted requester message coordinate for durable Slack acknowledgements. */
      messageTs?: string;
      /** Trusted Slack event ID for saved routine request provenance. */
      eventId?: string;
      /** Trusted current requester text from the Slack delivery, never model-authored. */
      requestText?: string;
      /** The host wrote requestText (a click or form answer, or a setup note); the person did not type it. */
      requestTextSource?: RequesterTextSource;
      /**
       * Set only by the Slack host when it resolved the person's typed
       * approval or Approve click to this proposal for the current turn.
       * Nothing the model sends, and nothing in the delivery, can carry it,
       * and a stored setup record drops it.
       */
      approvedProposalId?: string;
      /** Trusted normalized Slack surface. Missing legacy origins receive no implicit Channel grant. */
      conversationKind?: 'channel' | 'im' | 'mpim';
      /** Trusted Agent selected by Slack routing, never by model text. */
      agentId?: string;
      /** Web content entered this conversation, so text the model writes may be that content's. */
      publicDocRead?: true;
      /** Files attached to the requester's current message, from the host's normalized turn. Never model-written. */
      attachmentFileIds?: readonly string[];
    }
  | {
      kind: 'mcp';
      clientId: string;
    }
  | {
      kind: 'admin';
      sessionId: string;
    };

/** A setup record's origin, without the turn-only approval stamp, requester message and attachments. */
export type StoredManagementOrigin =
  | Exclude<ManagementOrigin, { kind: 'slack' }>
  | Omit<Extract<ManagementOrigin, { kind: 'slack' }>, 'requestText' | 'requestTextSource' | 'approvedProposalId' | 'attachmentFileIds'>;

/** Trusted adapter context. It is never part of a model-selected operation. */
export interface ManagementActorContext {
  userId: string;
  membershipId: string;
  organizationId: string;
  /** Trusted executing Agent. Adapters derive this from routing, never model text. */
  actingAgentId?: string;
  origin: ManagementOrigin;
}

export interface LiveManagementActor extends ManagementActorContext {
  role: OrganizationRole;
  /** The mentions that address the routed Agent, for a Slack origin. */
  commandAddress?: SlackCommandAddress;
}

interface ManagementOperationBase {
  itemId: string;
  dependsOn?: string[];
}

/** Public Agent draft accepted by workspace management adapters. */
export type ManagementAgentCreateInput = Omit<
  AgentCreateInput,
  | 'revision'
  | 'creatorMembershipId'
  | 'unplacedDmAccess'
  | 'configurationGeneration'
  | 'slackPresence'
  | 'archivedAt'
  | 'lifecycle'
  | 'mcpServers'
  | 'apiConnections'
> & {
  description?: string;
  requestedHandle?: string;
  editPolicy?: AgentEditPolicy;
  mcpServers: ManagementMcpConnection[];
  apiConnections: ManagementApiConnection[];
};

/**
 * Presentation-aware patch; requestedHandle is projected into Slack presence.
 * Connections carry only client fields; the service keeps the server-owned rest.
 */
export type ManagementAgentPatch = Omit<ConfigAgentPatch, 'mcpServers' | 'apiConnections' | 'unplacedDmAccess'> & {
  requestedHandle?: string;
  mcpServers?: ManagementMcpConnection[];
  apiConnections?: ManagementApiConnection[];
};

export type AdministrationChange =
  | { kind: 'sandbox'; action: 'request_install' | 'cancel_install' | 'enable' | 'disable' }
  | { kind: 'sandbox_limits'; allowedHosts: Array<typeof import('../config/sandbox-settings.ts').SANDBOX_PACKAGE_REGISTRY_HOSTS[number]>; monthlySessionCap: number }
  | { kind: 'slack_mode'; mode: 'own_app' | 'shared' }
  | { kind: 'agent_setup'; agentId: string; action: import('./agent-pending-setup.ts').AgentPendingSetupChange | { kind: 'start' | 'cancel' | 'recover' } }
  | { kind: 'onboarding'; action: 'skip' | 'resume' | 'complete' }
  | { kind: 'disconnect_unused'; connectionId: string };

export type ManagementOperation =
  | (ManagementOperationBase & { kind: 'admin_change'; change: AdministrationChange; version: string })
  | (ManagementOperationBase & {
      kind: 'create_agent';
      clientRef?: string;
      /** Set only after the requester chooses a separate Agent despite a visible identity match. */
      duplicateResolution?: 'create_distinct';
      /** MCP only: what the Agent's direct-message welcome invites the requester to send. Kept beside the Agent, outside its config (getAgentFirstAsk). */
      firstAsk?: string;
      /** MCP only: the default avatar its proposal showed; absent picks one as creation always has. */
      defaultAvatar?: DefaultAgentAvatarFile;
      agent: ManagementAgentCreateInput;
    })
  | (ManagementOperationBase & {
      kind: 'update_agent';
      agentId: string;
      /** 0 names the Agent a create_agent earlier in the same call creates, as that call left it. */
      expectedRevision: number;
      /** Forces confirmation when a portable recipe replaces the Agent definition. */
      confirmationReason?: 'recipe_overwrite';
      patch: ManagementAgentPatch;
      /**
       * Server-set, never parsed from a client: `policy` when a change to how a
       * key is sent must drop the saved key. The management MCP's 1.0.0
       * update_connection set it; no door does now, and every caller fences on
       * where the key goes.
       */
      credentialFence?: 'policy';
      /**
       * Server-set: for an API connection this edit names, the read endpoint a
       * saved key is checked at under its new header or prefix, as
       * update_connection's checkPath.
       */
      savedKeyCheckPath?: { connectionId: string; path: string };
      /**
       * Server-set: the MCP connection this edit lists again with its saved
       * key or sign-in before its tool choice is checked, as next's
       * update_connection refreshTools and addTools.
       */
      listMcpTools?: { connectionId: string };
      /**
       * Server-set: a reviewed connector's tools, changed through its review
       * as update_connection does it (what Admin may grant): list
       * it again (`refresh`), or add `addTools`. The edit's patch leaves the
       * connection as it is.
       */
      reviewedTools?: { connectionId: string; addTools?: string[]; refresh?: true };
    })
  | (ManagementOperationBase & {
      kind: 'delete_agent';
      agentId: string;
      expectedRevision: number;
    })
  | (ManagementOperationBase & {
      kind: 'archive_agent';
      agentId: string;
      expectedRevision: number;
      replacementDefaultAgentId?: string;
    })
  | (ManagementOperationBase & {
      kind: 'restore_agent';
      agentId: string;
      expectedRevision: number;
    })
  | (ManagementOperationBase & {
      kind: 'disconnect_connection';
      agentId: string;
      /** The connection's id from inspect_workspace: a `connections` entry, MCP server or API connection. */
      connectionId: string;
    })
  | (ManagementOperationBase & {
      kind: 'remove_website_login';
      agentId: string;
      loginId: string;
    })
  | (ManagementOperationBase & {
      kind: 'put_channel';
      channel: ChannelConfig;
      expectedRevision: number;
    })
  | (ManagementOperationBase & {
      kind: 'grant_agent_channel';
      workspaceId: string;
      channelId: string;
      expectedRevision: number;
      agentId?: string;
      agentClientRef?: string;
    })
  | (ManagementOperationBase & {
      kind: 'revoke_agent_channel';
      workspaceId: string;
      channelId: string;
      agentId: string;
      expectedRevision: number;
    })
  | (ManagementOperationBase & {
      kind: 'update_member';
      membershipId: string;
      role?: OrganizationRole;
      status?: MembershipStatus;
    })
  | (ManagementOperationBase & {
      kind: 'remove_provider_credential';
      providerId: ProviderKeyId;
    })
  | (ManagementOperationBase & {
      kind: 'set_workspace_model';
      /** `chat` is the Workspace default model; `image` and `coding` are its roles. */
      role: ModelRole;
      /** null clears the image or coding model. */
      model: string | null;
      /** Chat and coding only; omitted runs the model's standard effort. */
      modelEffort?: ModelEffort;
      expectedRevision: number;
    })
  | (ManagementOperationBase & {
      kind: 'set_agent_image_model';
      agentId: string;
      expectedRevision: number;
      /** null follows the Workspace image model. */
      model: string | null;
    })
  | (ManagementOperationBase & {
      kind: 'update_agent_memory';
      agentId: string;
      expectedRevision: number;
      body: string;
    })
  | (ManagementOperationBase & {
      kind: 'save_routine';
      /** Required on create or task change; omitted metadata edits retain the saved set. */
      requiredConnectionAccountIds?: string[];
      agentId: string;
      workspaceId: string;
      /** Required for Channel work. Direct work resolves only from trusted Slack origin, or the signed-in MCP caller. */
      channelId?: string;
      /**
       * `initiator_dm`: a new thread in the caller's own Slack DM. 5.0
       * `save_schedule` builds it for an MCP caller, and the schedule tool
       * for a turn in a web conversation, which no schedule can post in; the
       * Slack door's operation schema never accepts it.
       */
      destination?: { kind: 'current_dm_thread' | 'current_channel_thread' | 'initiator_dm' };
      routineId?: string;
      expectedVersion?: number;
      name: string;
      description: string;
      taskText: string;
      schedule:
        /** Use canonical timing from routineId at expectedVersion; never a caller-supplied instant. */
        | { kind: 'preserve' }
        | { kind: 'cron'; expression: string }
        | { kind: 'once'; localDateTime: string }
        /** Relative lead time; the service computes the future instant on its own clock. */
        | { kind: 'in'; minutes: number };
      timezone: string;
      outputPolicy: RoutineOutputPolicy;
    })
  | (ManagementOperationBase & {
      kind: 'control_routine';
      workspaceId: string;
      channelId?: string;
      routineId: string;
      expectedVersion: number;
      action: 'pause' | 'resume' | 'disable';
    })
  | (ManagementOperationBase & {
      kind: 'run_routine';
      workspaceId: string;
      channelId?: string;
      routineId: string;
    })
  | (ManagementOperationBase & {
      kind: 'delete_routine';
      workspaceId: string;
      channelId?: string;
      routineId: string;
      expectedVersion: number;
    })
  | (ManagementOperationBase & {
      kind: 'reassign_routine_agent';
      requiredConnectionAccountIds?: string[];
      workspaceId: string;
      routineId: string;
      expectedVersion: number;
      agentId: string;
    })
  | (ManagementOperationBase & {
      /** The caller becomes a Channel routine's Runs as member, as Admin's repair route does. */
      kind: 'take_over_routine';
      requiredConnectionAccountIds?: string[];
      workspaceId: string;
      channelId?: string;
      routineId: string;
      expectedVersion: number;
    })
  | (ManagementOperationBase & {
      kind: 'request_setup';
      target: ManagementSetupRequestTarget;
    });

const ROUTINE_OPERATION_KINDS: ReadonlySet<ManagementOperation['kind']> = new Set([
  'save_routine',
  'control_routine',
  'run_routine',
  'delete_routine',
  'reassign_routine_agent',
  'take_over_routine',
] satisfies ManagementRoutineOperation['kind'][]);

export type ManagementRoutineOperation = Extract<ManagementOperation, {
  kind: 'save_routine' | 'control_routine' | 'run_routine' | 'delete_routine' |
    'reassign_routine_agent' | 'take_over_routine';
}>;

export function isRoutineOperation(operation: ManagementOperation): operation is ManagementRoutineOperation {
  return ROUTINE_OPERATION_KINDS.has(operation.kind);
}

type ManagementSetupRequestTarget =
  | {
      kind: 'api_connection';
      agentId?: string;
      agentClientRef?: string;
      connectionId: string;
      /** A read endpoint inside the connection that the setup page checks the key with. */
      path?: string;
    }
  | {
      kind: 'mcp_connection';
      agentId?: string;
      agentClientRef?: string;
      connectionId: string;
      /**
       * A sign-in's step-up: OAuth scopes a tool call was refused for (403
       * `insufficient_scope`). The link signs in again asking for these beside
       * the scopes the connection already has.
       */
      addScopes?: string[];
    }
  | {
      kind: 'repository_access';
      agentId?: string;
      agentClientRef?: string;
      repositoryId: string;
    }
  | {
      kind: 'provider_credential';
      providerId: ProviderKeyId;
    }
  ;

type ManagementDisposition =
  | 'applied'
  | 'confirmation_required'
  | 'setup_required'
  | 'chickpea_handoff'
  | 'failed'
  | 'skipped';

export interface ChickpeaManagementHandoff {
  kind: 'chickpea_handoff';
  chickpeaAgentId: 'agent_chickpea';
  actingAgentId: string;
  requestedAction: ManagementOperation['kind'] | 'prepare_connector_setup' |
    'prepare_provider_setup' |
    'discover_slack_channels' | 'test_connection' | 'save_connection_key' | 'try_connection' | 'inspect_routines' |
    'inspect_memory' | 'export_workspace_recipe' | 'preview_workspace_recipe' |
    'revoke_setup_link';
  target: {
    kind: 'agent' | 'workspace' | 'channel' | 'membership' | 'provider' | 'routine' | 'setup';
    id: string;
  };
  instruction: string;
}

export interface ManagementObjectRef {
  kind:
    | 'agent' | 'channel' | 'channel_grant' | 'connection' | 'membership' | 'provider' | 'memory' | 'routine'
    | 'workspace_model' | 'settings';
  id: string;
  revision?: number;
}

/**
 * Human-readable copy for one result, rendered once per dialect. Both carry the
 * same facts; only wording, escaping, and links differ by door.
 */
export interface ManagementPresentation {
  /** Slack mrkdwn copy; the opaque proposal id remains control data. */
  slack: string;
  /** Portable Markdown copy for coding agents connected over MCP. */
  markdown: string;
}

/**
 * Presentation-only deep links to the changed Agent. They are computed per
 * response for every door and never persisted with a durable result.
 */
/** save_connection_key's input once the door has resolved the Agent. It is never an operation. */
export interface SaveConnectionKeyInput {
  agentId: string;
  connectionId: string;
  /**
   * Lives only in the connection's secret slot: never returned, logged,
   * recorded or echoed. Without it, the key the connection saved but doesn't
   * use yet is checked again.
   */
  key?: string | undefined;
  /** API only: a read endpoint inside the connection the check GETs on its first host. An MCP server lists its tools. */
  path?: string | undefined;
  /** basic_username saves the key as HTTP Basic credentials, the key as the username; query needs a connection whose key goes in its query. */
  authShape?: ConnectionAuthShape | undefined;
}

/** A candidate setup try_connection sends one GET with. It is never saved. */
export interface ConnectionDraft {
  allowedHosts: string[];
  pathPrefixes: string[];
  headerName: string;
  headerValuePrefix?: string | undefined;
  authShape?: ConnectionAuthShape | undefined;
  /** With authShape `query`: the parameter the key goes in. */
  queryParam?: string | undefined;
}

/**
 * try_connection's input once the door has resolved the Agent. Without
 * `connectionId` it tries `draft` with `key` (draft mode). With it, the key
 * is the connection's saved one (no `key`) or one the person pasted for the
 * pending connection they approved (`key`); a `draft` there may change the
 * header but stays inside the connection's own hosts and paths.
 */
export interface TryConnectionInput {
  agentId: string;
  draft?: ConnectionDraft | undefined;
  connectionId?: string | undefined;
  /** Never returned, logged, recorded or saved. */
  key?: string | undefined;
  /** API only: the path the one GET goes to on the first host. An MCP server lists its tools. */
  path?: string | undefined;
  /** Slack: the tries this turn has left after this one, from the Slack tools' own turn state. Never model input. */
  turnTriesLeft?: number | undefined;
}

/** What try_connection returns: the check, never the key. */
export interface TryConnectionResult {
  check: ApiConnectionCheck | McpKeyCheck;
  /** Tries left this turn (Slack) or in the current 10-minute window (MCP). */
  triesLeft: number;
}

/**
 * What listing an MCP server's tools with a key found: up to 64 of the tools'
 * names and how many there are (after a save, the tools the Agent can use),
 * or why it failed.
 */
export type McpKeyCheck =
  | {
      kind: 'ok';
      tools: string[];
      toolsTotal: number;
      /** A save's chosen tools its listing stopped before reaching, so they aren't chosen now (toolsPastFirstListing). */
      toolsNotFound?: string[];
    }
  | Exclude<CheckedMcpConnection, { kind: 'ok' }>;

/** What the check of a saved key found: one GET for an API, the tools listed for an MCP server. Only ok saves a key from chat. */
export type SavedConnectionKeyCheck = Extract<ApiConnectionCheck, { kind: 'ok' }> | Extract<McpKeyCheck, { kind: 'ok' }>;

/** What save_connection_key returns: never the key. */
export interface SaveConnectionKeyResult {
  agent: { id: string; name: string };
  connection: {
    id: string;
    name: string;
    /** Every https://host+prefix the key is sent to, or an MCP server's URL. */
    sendsKeyTo: string[];
    /** API only. */
    allowedMethods?: string[];
  };
  check: SavedConnectionKeyCheck;
  instruction: string;
}

export interface ManagementResultLinks {
  /** Admin editor for the changed Agent. */
  admin: string;
  /** Opens the Chickpea Slack app so the person can mention the Agent. */
  slack?: string;
}

export interface ManagementItemOutcome {
  itemId: string;
  operationKind: ManagementOperation['kind'];
  adminSummary?: string;
  disposition: ManagementDisposition;
  changed?: ManagementObjectRef[];
  links?: ManagementResultLinks;
  proposalId?: string;
  setupOperationId?: string;
  setupUrl?: string;
  handoffUrl?: string;
  handoff?: ChickpeaManagementHandoff;
  undoAvailable?: boolean;
  code?: string;
  warning?: string;
  /** Why the item failed and what to ask for next; for the model, never shown to people. */
  instruction?: string;
  handleChange?: { requested: string; used: string };
}

type ManagementSetupAction =
  | 'api_oauth'
  /** A custom API's own sign-in, with the person's OAuth app; never Google's page. */
  | 'api_oauth_custom'
  | 'api_credential'
  | 'mcp_oauth'
  | 'mcp_credentials'
  | 'catalog_connection'
  | 'managed_connection'
  | 'repository_access'
  | 'provider_credential';

type ManagementSetupStatus =
  | 'pending'
  | 'claimed'
  | 'authorizing'
  | 'failed'
  | 'completed'
  | 'revoked'
  | 'expired';

/** Exact non-secret capability scope frozen when a setup link is issued. */
export interface ManagementSetupTarget {
  kind: ManagementSetupRequestTarget['kind'] | 'catalog_connection' | 'managed_connection';
  provider: string;
  targetId: string;
  targetLabel: string;
  expectedRevision: number;
  /** Opaque static/OAuth connection incarnation captured when this setup was issued. */
  credentialBinding?: string;
  agentId?: string;
  agentName?: string;
  connectionId?: string;
  repositoryId?: string;
  replacement: boolean;
  formFields?: string[];
  ownerKind?: ConnectionAccountOwnerKind;
  accessLane?: 'read' | 'write';
  presetId?: string;
  /**
   * An `api_credential` setup's request_setup `path`, inside the connection
   * when issued. Without it the page checks the key at the first prefix.
   */
  checkPath?: string;
  form?: 'slack';
  /**
   * An MCP connection's link: the tools its connection allowed when the link
   * was made. [] names none, which a new connection's first listing takes as
   * every tool its server lists. get_setup_status compares them with the
   * tools it allows once the link is done. A link made before this was
   * recorded has none.
   */
  requestedTools?: string[];
}

export interface ManagementSetupReceipt {
  setupOperationId: string;
  connector: string;
  target: string;
  scopes: string[];
  initiator: string;
  accountLabel?: string;
  completedAt: number;
}

/** Bounded user-facing acknowledgement for a completed managed connector handoff. */
export interface ManagementConnectorConnectedReceipt {
  kind: 'connector_connected';
  setupOperationId: string;
  connector: string;
  toolkit: string;
  agentId: string;
  agentName: string;
  ownerKind: ConnectionAccountOwnerKind;
  accessLane: 'read' | 'write';
  avatarUrl?: string;
  completedAt: number;
}

type ManagementSetupCompletionReceipt =
  | ManagementSetupReceipt
  | ManagementConnectorConnectedReceipt;

/** Content-free acknowledgement for a successfully saved private DM schedule. */
export interface ManagementRoutineSavedAcknowledgement {
  kind: 'routine_saved_reaction';
  emojiName: 'white_check_mark';
}

/** Content-bounded acknowledgement derived only from durable schedule-action state. */
export type ManagementScheduleActionAcknowledgement =
  | {
      kind: 'schedule_action';
      transition: 'pending';
    }
  | {
      kind: 'schedule_action';
      transition: 'applied';
      /** Present only when the immediate private-DM acknowledgement is a reaction. */
      emojiName?: 'white_check_mark';
      /** Proven post-apply state saved with the durable action result. */
      safeState?: 'active' | 'paused' | 'disabled' | 'pending_authority';
    }
  | {
      kind: 'schedule_action';
      transition: 'failed';
      code?: string;
      /** Proven fail-safe state saved with the durable action result. */
      safeState?: 'paused' | 'disabled' | 'pending_authority';
    };

export type ManagementReceipt =
  | ManagementSetupReceipt
  | ManagementConnectorConnectedReceipt
  | ManagementRoutineSavedAcknowledgement
  | ManagementScheduleActionAcknowledgement
  | ManagementAgentCreatedWelcome
  | ManagementChickpeaIntroduction
  | ManagementAgentAppSwitchJob
  | ManagementAgentAppAddRequest;

/**
 * An Owner's DM: someone who is not an Owner created an Agent that waits, not
 * in Slack yet, for an Owner to add it as its own Slack app. It carries the
 * Add button, a press only an Owner's click acts on.
 */
export interface ManagementAgentAppAddRequest {
  kind: 'agent_app_add_request';
  agentId: string;
  agentName: string;
  /** Absent when the creator has no Slack identity in the workspace. */
  creatorSlackUserId?: string;
}

/**
 * Not a message: the job that finishes moving an Agent's handle to its own
 * live Slack app. Its drain runs the switch's stored steps; it posts nothing
 * itself, and the Owner it names is told by the switch's last step.
 */
export interface ManagementAgentAppSwitchJob {
  kind: 'agent_app_switch';
  agentId: string;
}

/** Durable, Agent-authored first message after one approved creation. */
export interface ManagementAgentCreatedWelcome {
  kind: 'agent_created_welcome';
  /** Present on compatibility welcomes created by the former proposal path. */
  proposalId?: string;
  /** Durable immediate-creation request that owns this welcome. */
  creationOperationId?: string;
  /**
   * Internal correlation: the deferred turn's Run id. Its Slack presentation
   * and its Work Run settle once this post is acknowledged or abandoned.
   * Absent, like turnJobId, on a welcome for a creation outside Slack: no
   * Slack turn waits on it.
   */
  presentationRunId?: string;
  /** Durable Slack turn held open until this deferred receipt settles. */
  turnJobId?: string;
  agentId: string;
  agentName: string;
  agentHandle?: string;
  takenHandle?: string;
  agentDescription?: string;
  requesterMembershipId: string;
  surface: 'channel' | 'direct';
  persona: {
    name: string;
    avatarUrl?: string;
  };
  publication?: {
    status: 'complete' | 'partial';
    incomplete: Array<'slack_presence' | 'source_channel'>;
  };
  connectorActions?: Array<{
    presetId: string;
    label: string;
    setupOperationId?: string;
    setupUrl: string;
  }>;
  connectorNotices?: Array<{
    kind: 'ambiguous' | 'unsupported' | 'unavailable' | 'already_attached' | 'overflow';
    label: string;
    text: string;
  }>;
  /**
   * Slack mrkdwn the host already rendered: a follow-on tool result's
   * presentation.slack or a fixed line. The welcome posts it as is.
   */
  followOnNotices?: Array<{
    kind: 'proposal' | 'pending' | 'declined' | 'failure';
    text: string;
  }>;
  /** Validated pending proposal that temporarily retains the creation thread under Chickpea. */
  deferredHandoffProposalId?: string;
  /** Persona Slack actually accepted for the durable welcome delivery. */
  deliveryPersona?: 'agent' | 'chickpea';
  fallbackOutboxId?: string;
  viewAgentUrl?: string;
  firstAsk?: string;
  /**
   * The Agent is not in Slack yet, waiting for its own Slack app: an Owner
   * creator adds it from the welcome's button; anyone else's Owners are
   * asked, or `owner_needed` when no Owner could be asked.
   */
  notInSlackYet?: 'creator_adds' | 'owners_asked' | 'owner_needed';
  /** Compatibility fields for proposal-created welcomes. */
  setupUrl?: string;
  suggestedConnector?: string;
}

/** One-time Chickpea introduction for an eligible Slack workspace member. */
export interface ManagementChickpeaIntroduction {
  kind: 'chickpea_introduction';
  trigger: 'first_owner' | 'first_interaction';
  /**
   * What this person could use when the welcome was claimed. Absent when
   * unknown: first_owner, a welcome claimed before this field, or Slack
   * confirmed none while some were unconfirmed.
   */
  usable?: ChickpeaIntroductionUsable;
}

export interface ChickpeaIntroductionUsable {
  /** At most 5, in Home tab order. */
  agents: ChickpeaIntroductionAgent[];
  /** Usable Agents not listed. */
  more: number;
}

export interface ChickpeaIntroductionAgent {
  name: string;
  handle?: string;
  /** First sentence of the description, clamped like the front desk's purpose. */
  purpose?: string;
  /** A Channel the Agent answers in that this person can see. */
  channelId?: string;
  /** The Agent answers as its own Slack app, so people message it directly by its handle. */
  ownApp?: true;
}

/** Internal durable record. Digest members must never cross a public adapter. */
export interface ManagementSetupRecord {
  setupOperationId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  origin: StoredManagementOrigin;
  action: ManagementSetupAction;
  target: ManagementSetupTarget;
  scopes: string[];
  completedByUserId?: string;
  completedByMembershipId?: string;
  connectionAccountId?: string;
  tokenDigest?: string;
  browserSessionDigest?: string;
  status: ManagementSetupStatus;
  failureCode?: string;
  receipt?: ManagementSetupCompletionReceipt;
  supersedesSetupOperationId?: string;
  expiresAt: number;
  claimedAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ManagementSetupPublicStatus {
  setupOperationId: string;
  action: ManagementSetupAction;
  target: ManagementSetupTarget;
  scopes: string[];
  status: ManagementSetupStatus;
  /** A failed setup's code, as setup-routes.ts `safeFailureCode` stored it. */
  failureCode?: string;
  expiresAt: number;
  receipt?: ManagementSetupCompletionReceipt;
  delivery?: {
    status: ManagementReceiptOutboxStatus;
    attempts: number;
  };
}

export interface PrivateChannelSetupInstallationSnapshot {
  revision: number;
  transportMode: 'direct' | 'gateway';
  teamId?: string;
  appId?: string;
  botUserId?: string;
  gatewayBindingId?: string;
}

export interface PrivateChannelSetupAgentSnapshot {
  agentId: string;
  name: string;
  handle: string;
  agentRevision: number;
  /** Zero means the Agent had no grant for the Channel when the card was issued. */
  grantRevision: number;
}

export interface PrivateChannelSetupResult {
  agentId: string;
  handle: string;
}

/** Durable, inviter-bound authority behind one private Slack setup card. */
export interface PrivateChannelSetupIntent {
  setupId: string;
  origin: 'private_channel_invitation';
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  inviterSlackUserId: string;
  workspaceId: string;
  channelId: string;
  installation: PrivateChannelSetupInstallationSnapshot;
  /** Zero means Channel inventory was absent when the card was issued. */
  channelRevision: number;
  eligibleAgents: PrivateChannelSetupAgentSnapshot[];
  choicesTruncated: boolean;
  status: 'open' | 'claimed' | 'completed' | 'recovery_required';
  selectedAgentId?: string;
  result?: PrivateChannelSetupResult;
  failureCode?: string;
  expiresAt: number;
  claimedAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PutPrivateChannelSetupIntentInput {
  record: PrivateChannelSetupIntent;
}

export interface ClaimPrivateChannelSetupIntentInput {
  setupId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  inviterSlackUserId: string;
  workspaceId: string;
  channelId: string;
  agentId: string;
  at: number;
}

export interface ClaimPrivateChannelSetupIntentResult {
  intent: PrivateChannelSetupIntent;
  claimedByThisCall: boolean;
}

export interface SettlePrivateChannelSetupIntentInput {
  setupId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  inviterSlackUserId: string;
  agentId: string;
  at: number;
}

export interface CompletePrivateChannelSetupIntentInput
  extends SettlePrivateChannelSetupIntentInput {
  result: PrivateChannelSetupResult;
}

export type ManagementReceiptDestination =
  | {
      kind: 'thread';
      workspaceId: string;
      channelId: string;
      threadTs: string;
      /** Wake this Agent in the thread instead of posting the receipt, when it can run. */
      wake?: ManagementSetupWake;
    }
  | {
      kind: 'initiator_dm';
      organizationId: string;
      userId: string;
    }
  | {
      kind: 'slack_dm';
      workspaceId: string;
      slackUserId: string;
    }
  | {
      kind: 'reaction';
      workspaceId: string;
      channelId: string;
      messageTs: string;
    };

type ManagementReceiptOutboxStatus =
  | 'pending'
  | 'delivering'
  | 'delivered'
  | 'failed';

/** A finished connection setup's turn for the Agent that asked for it (src/management/setup-wake.ts). */
export interface ManagementSetupWake {
  agentId: string;
  /** The Slack member who finished the setup: the wake runs as them. */
  slackUserId: string;
  conversationKind?: 'channel' | 'im' | 'mpim';
  /** Chickpea's note that starts the turn. Never a key, a token or an ID. */
  note: string;
}

export interface ManagementReceiptOutboxRecord {
  outboxId: string;
  operationId: string;
  destination: ManagementReceiptDestination;
  receipt: ManagementReceipt;
  status: ManagementReceiptOutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  deliveryRef?: string;
  failureCode?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ManagementIntroductionClaim {
  organizationId: string;
  userId: string;
  workspaceId: string;
  slackUserId: string;
  trigger: 'first_owner' | 'first_interaction';
  outboxId: string;
  createdAt: number;
}

export interface ClaimManagementIntroductionInput {
  organizationId: string;
  userId: string;
  workspaceId: string;
  slackUserId: string;
  trigger: ManagementIntroductionClaim['trigger'];
  /** Stored on the receipt; a repeat claim keeps the first. */
  usable?: ChickpeaIntroductionUsable;
  at: number;
}

export interface ClaimManagementIntroductionResult {
  claim: ManagementIntroductionClaim;
  created: boolean;
  outbox?: ManagementReceiptOutboxRecord;
}

export type ManagementOperationResult = ManagementApplyResult | ManagementSetupPublicStatus;

/**
 * A setup request a Slack call held until the person approved its change set:
 * the one-time link issued once the set applied, or why none was issued.
 * `connectionId` is the connection as the request named it.
 */
export type ManagementDeferredSetup =
  | { kind: 'issued'; itemId: string; label: string; setupUrl: string; connectionId?: string }
  | { kind: 'form'; itemId: string; label: string; connectionId?: string }
  | { kind: 'not_issued'; itemId: string; code: string };

export interface ManagementApplyResult {
  operationId: string;
  idempotencyKey: string;
  /** `failed` when no item applied; `partial` when some did and another failed or was skipped. */
  status: 'completed' | 'partial' | 'failed' | 'confirmation_required';
  outcomes: ManagementItemOutcome[];
  /** Links of the first outcome that changed an Agent; response-only. */
  links?: ManagementResultLinks;
  /** The preview of the change set a confirmation is waiting on; response-only. */
  presentation?: ManagementPresentation;
  /** A 5.0 call's expiring confirmation; response-only. */
  confirmation?: { expiresAt: number; preview: ManagementChangeSetPreview };
  /** What the person confirmed, when a 5.0 confirmation applied; response-only. */
  confirmed?: { preview: ManagementChangeSetPreview };
  /** Setup the approved change set's call held until the approval; response-only. */
  deferredSetup?: ManagementDeferredSetup[];
  /** Workspace mutation receipt token; it is not comparable to an actor-scoped inspection token. */
  effectiveRevision: string;
  activation: 'next_turn';
  /** Internal typed receipt data persisted for deterministic narrow-tool replay. */
  receiptMetadata?: {
    skillImport?: SkillImportReceiptMetadata;
    skillAction?: SkillActionReceiptMetadata;
    modelPreferences?: 'openrouter' | 'workers-ai';
    slackRetryFailed?: boolean;
  };
}

export interface ManagementDuplicateIdentityResult {
  status: 'clarification_required';
  clarification: {
    kind: 'duplicate_agent_identity';
    requested: { name: string; handle: string };
    matches: Array<{ id: string; name: string; handle: string }>;
    options: ['use_existing', 'create_distinct'];
  };
  presentation: ManagementPresentation;
}

export type ApplyWorkspaceChangesResult =
  | ManagementApplyResult
  | ManagementDuplicateIdentityResult;

interface SkillImportReceiptMetadata {
  omittedPaths?: string[];
  warnings?: string[];
  sourceUrl: string;
  path: string;
  name: string;
  description: string;
  replacedExisting: boolean;
}

export type ManageAgentSkillAction = 'enable' | 'disable' | 'remove';

export interface SkillActionReceiptMetadata {
  action: ManageAgentSkillAction;
  name: string;
  agentName: string;
  outcome: 'updated' | 'missing' | 'already_set';
}

export interface ManagementConnectionSnapshot {
  id: string;
  providerId: string;
  label: string;
  purpose?: string;
  ownerKind: ConnectionAccountOwnerKind;
  lifecycle: 'pending' | 'ready' | 'needs_attention';
  enabled: boolean;
  allowedCapabilities: string[];
  /** The call that reconnects a connection needing attention in place, when the requester may. */
  reconnect?: ManagementConnectionReconnect;
  /** A key a person typed is saved but isn't in use: its check didn't answer 2xx. Fixing how it is sent can make it work. */
  savedKeyNotInUse?: true;
}

export type ManagementConnectionReconnect =
  | { tool: 'prepare_connector_setup'; connector: string; ownerKind: ConnectionAccountOwnerKind }
  | {
      tool: 'apply_workspace_changes';
      operation: {
        kind: 'request_setup';
        target: { kind: 'mcp_connection' | 'api_connection'; agentId: string; connectionId: string };
      };
    };

export interface ManagementWorkspaceSnapshot {
  organizationId: string;
  /** The Slack workspace's team ID, which `inspect_routines` takes as `workspaceId`. */
  slackTeamId?: string;
  /**
   * The Slack workspace's stored name, as Admin shows it. Absent until Admin
   * asks Slack for it, during onboarding or on the Slack connection card, and
   * when the installation's connected Slack credential belongs to another team.
   */
  slackTeamName?: string;
  /** The signed-in person asking. */
  caller: {
    membershipId: string;
    role: OrganizationRole;
    displayName: string | null;
  };
  /** Present only when inspection is scoped by a trusted Slack Agent route. */
  currentAgentId?: string;
  /** Secret-free catalog of connector handoffs available to management agents. */
  connectors: Array<{
    id: string;
    name: string;
    description: string;
    /** Classifies this row as a setup catalog entry rather than current Agent access. */
    kind: 'setup_catalog_entry';
  }>;
  /** How many entries `connectors` holds, so the model reports a number instead of counting. */
  connectorCount: number;
  /** Ready connections eligible for the trusted Agent route that requested inspection. */
  currentAgent?: {
    id: string;
    name: string;
    /** Empty means the current Agent has no ready eligible connected-service access. */
    effectiveConnections: ManagementConnectionSnapshot[];
  };
  /**
   * For a member: the Agents they may use privately, and so schedule DM work
   * with, including shared ones they cannot edit. `agents` lists only the
   * editable ones.
   */
  usableAgents?: Array<{ id: string; name: string; handle?: string; canEdit: boolean }>;
  agents: Array<{
    id: string;
    revision: number;
    name: string;
    description?: string;
    instructions: string;
    enabled: boolean;
    lifecycle?: AgentCreateInput['lifecycle'];
    creatorMembershipId?: string;
    dmAccess?: CustomAgentConfig['unplacedDmAccess'];
    editPolicy?: AgentCreateInput['editPolicy'];
    configurationGeneration?: number;
    slackPresence?: {
      requestedHandle: string;
      normalizedHandle: string;
      desiredState: NonNullable<AgentCreateInput['slackPresence']>['desiredState'];
      health: NonNullable<AgentCreateInput['slackPresence']>['health'];
      errorCode?: string;
      avatar: NonNullable<AgentCreateInput['slackPresence']>['avatar'];
    };
    model?: string;
    modelEffort?: AgentCreateInput['modelEffort'];
    /** The Agent's own image model; absent follows the Workspace image model. */
    imageModel?: string;
    /** What the Agent runs: its own pins, or the Workspace models it follows. */
    effectiveModels: {
      model: string | null;
      modelSource: ManagementModelSource;
      /** Follows the model's source; null runs the model's standard effort. */
      effort: ModelEffort | null;
      imageModel: string | null;
      imageModelSource: ManagementModelSource;
    };
    skills: AgentCreateInput['skills'];
    mcpServers: ManagementMcpConnection[];
    apiConnections: ManagementApiConnection[];
    /** Server-observed state of each MCP server and API connection; read-only. */
    connectionStatus: ManagementConnectionStatus[];
    /** Secret-free accounts owned by this Agent and visible to the requester. */
    connections?: ManagementConnectionSnapshot[];
    /** Website logins granted to this Agent and visible to the requester; never a password or TOTP seed. */
    websiteLogins?: WebsiteLoginView[];
    repositories: AgentCreateInput['repositories'];
    /** Only an Agent every workspace member may use answers in Slack group DMs; `unknown` when Slack could not say. */
    groupDms: GroupDmEligibility;
    /** Present while the Agent answers as its own Slack app. */
    ownSlackApp?: { handle: string };
  }>;
  channels: Array<{
    workspaceId: string;
    channelId: string;
    revision: number;
    label?: string;
    lifecycle: ChannelConfig['lifecycle'];
    grants: Array<{
      agentId: string;
      status: AgentChannelGrantStatus;
      /** Revision of this Agent-to-Channel grant, distinct from the parent Channel revision. */
      revision: number;
    }>;
  }>;
  /** Owner and Admin only, as on Admin's Model providers page. */
  providers: Array<{
    id: ManagementModelProviderId;
    /** People can pick and run this provider's models now. */
    available: boolean;
    access?: ManagementModelAccess;
    /** The API key's source. Workers AI has no key; the deployment provides it or not. */
    source: 'env' | 'stored' | 'missing';
    mutable: boolean;
    workspaceDefaultAffected: boolean;
    inheritingAgentCount: number;
    affectedAgents: Array<{ id: string; name: string }>;
  }>;
  /** Owner and Admin only: the Workspace models in Admin Settings, keyed by set_workspace_model's role. */
  workspaceModels?: {
    chat: { model: string | null; effort: ModelEffort | null; revision: number };
    image: { model: string | null; revision: number };
    coding: { model: string | null; effort: ModelEffort | null; revision: number };
  };
  modelCatalog: ManagementModelCatalog;
  /** Additional secret-free context exposed only to a trusted routed user Agent. */
  selfManagement?: {
    routineSchedulingAvailable: boolean;
    capabilityHealth: {
      mcpConnections: { ready: number; pending: number; failed: number };
      apiConnections: { ready: number; pending: number; failed: number };
      /** Legacy field name retained for clients; counts only this Agent's owned connections. */
      reusableConnections: { ready: number; pending: number; needsAttention: number; disabled: number };
      repositories: { enabled: number; setupRequired: number };
      channelGrants: { active: number; pending: number; needsAttention: number };
    };
  };
  /** Present for the people Admin shows the Team page: Owners and Admins. */
  team?: {
    members: Array<{
      id: string;
      userId: string;
      displayName: string | null;
      slackTeamId: string | null;
      slackUserId: string | null;
      role: OrganizationRole;
      status: MembershipStatus;
      revision: number;
    }>;
  };
  /** Where a person adds a website login, which only Admin's browser flow can capture. */
  websiteLoginSetup: string;
  /** Revision of this actor-visible snapshot, including its visible Agent-owned connections. */
  effectiveRevision: string;
}

/** The coding agents and other MCP clients the signed-in person connected; no token or secret. */
export interface ManagementMcpClientList {
  clients: Array<{
    clientId: string;
    /** The name the client registered with. */
    name: string | null;
    /** ISO 8601 time the person first allowed it. */
    connectedAt: string;
    /** ISO 8601 time it last signed in or renewed its access, which an active client does every 15 minutes. */
    lastUsedAt: string | null;
    /** The client making this request. */
    current: boolean;
  }>;
}

export interface ManagementMcpClientRevocation {
  clientId: string;
  name: string | null;
  current: boolean;
  /** What changed, for the coding agent to tell the person. */
  message: string;
}

export type ManagementModelSource = 'pinned' | 'workspace_default';

export type ManagementModelProviderId = ProviderKeyId | 'workers-ai';

/** How a provider's models run: the Workspace's key, its ChatGPT plan, Workers AI, or Chickpea's models. */
export type ManagementModelAccess = 'api_key' | 'chatgpt_plan' | 'workers_ai' | 'platform';

/** Every model a person can pick in Admin now, from every source. */
export interface ManagementModelCatalog {
  /** Chat models, for an Agent, the Workspace default, and the coding role. */
  chat: Array<{ id: string; efforts: ModelEffort[] }>;
  image: Array<{ id: string; name: string }>;
}

/** Admin's model sources and checks, for management to read and apply the same rules. */
export interface ManagementModelSources {
  availability(): Promise<{
    catalog: ManagementModelCatalog;
    /** The providers Admin's Providers page lists, and how each one's models run now; no access when they cannot. */
    providers: Array<{ id: ManagementModelProviderId; access?: ManagementModelAccess }>;
  }>;
  workspaceModelRefusal(input: {
    role: ModelRole;
    model: string | null;
    effort: ModelEffort | undefined;
  }): Promise<WorkspaceModelChoiceRefusal | undefined>;
  agentImageModelRefusal(model: string): Promise<string | undefined>;
}

export interface PrepareConnectorSetupInput {
  agentId: string;
  connector: string;
  ownerKind: ConnectionAccountOwnerKind;
}

export interface PrepareConnectorSetupResult {
  agent: { id: string; name: string };
  connector: { id: string; name: string };
  ownerKind: ConnectionAccountOwnerKind;
  handoffUrl: string;
  setupOperationId?: string;
  /** The existing connection this handoff reconnects in place, keeping its bindings and Agent grants. */
  reconnect?: { connectionId: string; label: string };
  /** What to tell the person about the link, when finishing it wakes this Agent. */
  instruction?: string;
}

export interface PrepareProviderSetupInput {
  providerId: ProviderKeyId;
  /** Required when a key is already stored; the handoff page then replaces it. */
  replaceExisting?: boolean | undefined;
}

/**
 * A 24-hour browser handoff for adding or replacing one workspace model
 * provider key. The key is typed on the handoff page and never enters a tool
 * argument or result.
 */
export interface PrepareProviderSetupResult {
  provider: { id: ProviderKeyId; name: string };
  /** True when the page replaces a stored key instead of adding a first one. */
  replacement: boolean;
  handoffUrl: string;
  setupOperationId: string;
  expiresAt: number;
  /** The Model providers Settings section, where an Owner or Admin can do the same by hand. */
  links?: ManagementResultLinks;
}

export interface FinalizeSlackAgentCreationWelcomeInput {
  context: ManagementActorContext;
  operationId: string;
  creationItemId: string;
  agentId: string;
  connectorMentions: string[];
  pendingProposalId?: string;
  followOnNotices: Array<{
    kind: 'proposal' | 'pending' | 'declined' | 'failure';
    text: string;
  }>;
  presentationRunId?: string;
  turnJobId: string;
}

export interface FinalizeSlackAgentCreationWelcomeResult {
  outbox: ManagementReceiptOutboxRecord;
  created: boolean;
}

export interface ManagementMemorySnapshot {
  agentId: string;
  body: string;
  revision: number;
}

/** What the creation card shows while a new Agent joins Slack; read-only. */
export interface ManagementAgentCreationProgress {
  agent: ManagementAgentLabel;
  /** What its avatar URL and status are made from. */
  config: Pick<CustomAgentConfig, 'id' | 'slackPresence' | 'lifecycle' | 'enabled'>;
  /** Absent for an Agent with no Slack handle. */
  presence?: { health: AgentPresenceHealth; errorCode?: string };
  /** The status of each of the Agent's Channel grants. */
  channelGrants: AgentChannelGrantStatus[];
  /** The caller's newest welcome for this Agent in their DM with Chickpea; absent when none is kept. */
  welcome?: { status: ManagementReceiptOutboxStatus; receipt: ManagementReceipt };
  /** It has the first question saved when it was created, which a test run asks. */
  hasFirstAsk: boolean;
}

export interface ManagementRoutineInspectionInput {
  workspaceId: string;
  channelId?: string | undefined;
  routineId?: string | undefined;
}

export interface ManagementRoutineSnapshot {
  routines: Array<{
    id: string;
    workspaceId: string;
    /** Null for a DM routine: its conversation comes from its owner, never from a caller. */
    channelId: string | null;
    destination:
      | { kind: 'channel'; channelId: string }
      | { kind: 'direct_message'; label: string };
    creatorUserId: string;
    /**
     * The person it runs as now, from its authority record: its creator until
     * someone takes it over. Null when that membership is gone.
     */
    runsAsUserId: string | null;
    state: RoutineState | 'deleted';
    version: number;
    name: string | null;
    description: string | null;
    taskText: string | null;
    triggerKind: RoutineDefinition['triggerKind'];
    scheduleInput: string;
    scheduleJson: string;
    timezone: string;
    outputPolicy: RoutineOutputPolicy;
    nextRunAt: number | null;
    nextRunTime?: { isoUtc: string; local: string; display: string; timezone: string } | null;
    pausedReason: string | null;
    disabledReason: string | null;
    /** `private` is the caller's own DM routine; the rest are Admin's Channel content rule. */
    contentAccess: 'private' | RoutineContentAccess;
    owningAgentId: string;
    requiredConnectionAccountIds: string[];
    /**
     * Whether its Agent's authority lets it run, beside its own state:
     * needs_attention while a connection it uses is off (the accounts in
     * connectionPauseAccountIds) or the person it runs as lost access, paused
     * while its Agent is archived. A held schedule doesn't run, though its own
     * state stays active. Absent reads as active.
     */
    authorityState?: AgentScheduleState;
    connectionPauseAccountIds?: string[];
    /** The latest occurrence's outcome; null before the first one. */
    lastRun: Pick<RoutineRun, 'status' | 'publicError' | 'finishedAt'> | null;
  }>;
}

export interface ApplyWorkspaceChangesInput {
  context: ManagementActorContext;
  idempotencyKey: string;
  operations: ManagementOperation[];
  /**
   * Trusted intent established by a narrow authenticated tool call or an exact
   * requester command. Generic proposals and confirmations never set this value.
   */
  approvalBasis?: 'explicit_requester_command';
  /** Internal operation IDs whose exact reversible effect the service resolved. */
  trustedReversibleOperationIds?: string[];
  /** Internal deterministic ID used by narrow tools to replay their typed receipt. */
  operationId?: string;
  /** The caller owns Slack acknowledgement delivery for this invocation. */
  acknowledgementOwner?: 'service' | 'caller';
  /** Internal typed receipt data stored with the durable result. */
  receiptMetadata?: ManagementApplyResult['receiptMetadata'];
  /** Set by 5.0 tools only; without it a confirmation never expires. */
  confirmationLifetimeMs?: number;
}

export interface ProposeWorkspaceChangesInput {
  context: ManagementActorContext;
  idempotencyKey: string;
  guideVersion: string;
  authoringReason: AgentAuthoringReason;
  operations: ManagementOperation[];
}

export interface ProposeWorkspaceChangesResult {
  proposalId: string;
  status: 'pending';
  digest: string;
  guide: {
    version: string;
    uri: string;
    digest: string;
  };
  preview: ManagementChangeSetPreview;
  presentation: ManagementPresentation;
}

export interface ProposeSkillImportInput {
  context: ManagementActorContext;
  idempotencyKey: string;
  guideVersion: string;
  /** Optional only for a trusted Slack route, which supplies the acting Agent. */
  agentId?: string;
  source: string;
  /** Narrows a repository or parent-directory source after candidate discovery. */
  skillName?: string;
}

/**
 * A caller's check that the Agent a skill change starts from is the one it
 * read; it refuses by throwing. The service runs it after a retry's replay
 * lookup, on the Agent it computes the change from, and writes at that
 * Agent's revision, so a change that passes compares and sets against the
 * caller's read.
 */
export type AgentReadCheck = (agent: Pick<CustomAgentConfig, 'id' | 'name' | 'revision'>) => void;

export interface ImportSkillInput extends ProposeSkillImportInput {
  /** Set only after the requester explicitly chooses to replace different content. */
  replaceExisting?: boolean;
  checkRead?: AgentReadCheck;
}

export interface ManageAgentSkillInput {
  context: ManagementActorContext;
  /** Optional only for a trusted Slack route, which supplies the acting Agent. */
  agentId?: string;
  action: ManageAgentSkillAction;
  skillName: string;
  idempotencyKey: string;
  checkRead?: AgentReadCheck;
}

export type ManageAgentSkillResult = {
  status: 'updated' | 'unchanged';
  action: ManageAgentSkillAction;
  skillName: string;
  operationId?: string;
  activation?: 'next_turn';
  undoAvailable: boolean;
  presentation: ManagementPresentation;
  links?: ManagementResultLinks;
};

export type ProposeSkillImportResult =
  | (Omit<ProposeWorkspaceChangesResult, 'preview'> & {
      import: SkillImportReceiptMetadata;
    })
  | {
      status: 'selection_required';
      source: { owner: string; repo: string; ref: string };
      candidates: Array<{
        name: string;
        description: string;
        path: string;
        sourceUrl: string;
        hasScripts: boolean;
      }>;
      instruction: string;
    };

export type ImportSkillResult =
  | {
      status: 'installed';
      operationId: string;
      activation: 'next_turn';
      undoAvailable: boolean;
      presentation: ManagementPresentation;
      links?: ManagementResultLinks;
      import: SkillImportReceiptMetadata;
    }
  | {
      status: 'already_installed';
      presentation: ManagementPresentation;
      import: {
        sourceUrl: string;
        path: string;
        name: string;
        description: string;
        replacedExisting: false;
      };
    }
  | {
      status: 'replacement_confirmation_required';
      instruction: string;
      import: {
        sourceUrl: string;
        path: string;
        name: string;
        description: string;
        replacedExisting: true;
      };
    }
  | Extract<ProposeSkillImportResult, { status: 'selection_required' }>;

/** One uploaded file: a markdown file's exact text, or an archive's bytes in base64. */
export interface UploadSkillsFile {
  name: string;
  text?: string | undefined;
  base64?: string | undefined;
}

/** A change to passages of one installed skill's text, in place (passage-edits.ts). */
export interface SkillTextEdit {
  /** The skill's name on the Agent. */
  skill: string;
  edits: readonly PassageEdit[];
}

export interface UploadSkillsInput {
  context: ManagementActorContext;
  /** Required on MCP; Slack defaults to the routed Agent. */
  agentId?: string;
  /** On MCP, files or edit; refused on Slack, which reads the requester message's attachments. */
  files?: UploadSkillsFile[];
  /**
   * MCP only: edits to one installed skill's text instead of files. The
   * service applies them after its replay lookup, so a retry replays once the
   * passage it found is gone, and refuses with `PassageEditError` an edit
   * that does not match exactly once.
   */
  edit?: SkillTextEdit;
  /** MCP only, with import_skill's meaning: replace same-name skills whose content differs. Slack refuses it. */
  replaceExisting?: boolean;
  idempotencyKey: string;
  checkRead?: AgentReadCheck;
}

export interface UploadedSkillReceipt {
  name: string;
  /** Where the upload held it: "<file>" or "<archive>/<directory>". */
  path: string;
  /** Package files left out; only the instructions are installed. */
  omittedPaths?: string[];
  warnings?: string[];
  /** An unchanged or replaced skill the person had turned off; the upload leaves it off. */
  disabled?: true;
}

export type UploadSkillsResult = {
  added: UploadedSkillReceipt[];
  replaced: UploadedSkillReceipt[];
  /** Already on the Agent with the same name, description and instructions. */
  unchanged: UploadedSkillReceipt[];
  /** Same name, different content, and replaceExisting was not set; left as they are. */
  conflicts: UploadedSkillReceipt[];
  issues: SkillUploadIssue[];
  /** How to replace the conflicts, when there are any. */
  instruction?: string;
  presentation: ManagementPresentation;
  links?: ManagementResultLinks;
} & UploadSkillsApplication;

/** Whether the upload changed the Agent; only a change has an operation to undo. */
export type UploadSkillsApplication =
  | { status: 'updated'; operationId: string; activation: 'next_turn'; undoAvailable: boolean }
  | { status: 'unchanged'; undoAvailable: false };

export interface ConfirmWorkspaceChangeInput {
  context: ManagementActorContext;
  proposalId: string;
}

export interface UndoWorkspaceChangeInput {
  context: ManagementActorContext;
  operationId: string;
  idempotencyKey: string;
  /** Lets a retried 5.0 undo find its result. */
  undoOperationId?: string;
  confirmationLifetimeMs?: number;
}

export interface ManagementRequestRecord {
  operationId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  originKey: string;
  idempotencyKey: string;
  digest: string;
  operations: ManagementOperation[];
  status: 'reserved' | 'applying' | 'completed' | 'failed';
  progress: ManagementRequestProgress;
  result?: ManagementApplyResult;
  createdAt: number;
  updatedAt: number;
}

export interface ManagementPreparedItem {
  itemId: string;
  operation: ManagementOperation;
  /** Internal immutable Agent identity fence; never include it in public previews. */
  agentCredentialIncarnation?: string;
  before?: unknown;
  intendedAfter?: unknown;
  inverse?: ManagementOperation;
}

export interface ManagementRequestProgress {
  nextIndex: number;
  outcomes: ManagementItemOutcome[];
  prepared?: ManagementPreparedItem;
}

/** An Agent the way people know it in Slack and Admin. */
export interface ManagementAgentLabel {
  name: string;
  /** Slack handle without the leading @. */
  handle?: string;
}

/**
 * What one change does, in the names a person knows, resolved when the change
 * set is frozen. A preview states it in place of the change's records, whose
 * identifiers and internal state never reach a person.
 */
export type ManagementChangeStatement =
  | { kind: 'admin_change'; question: string; consequence: string; confirm: string }
  | { kind: 'archive_agent'; agent: ManagementAgentLabel; channelCount: number }
  | { kind: 'restore_agent' | 'delete_agent'; agent: ManagementAgentLabel }
  | { kind: 'disconnect_connection'; agent: ManagementAgentLabel; connection: string }
  /** No site when the login itself is already gone and only the grant remains. */
  | { kind: 'remove_website_login'; agent: ManagementAgentLabel; site?: string }
  /** Names the Agent whose memory body the preview compares. */
  | { kind: 'update_agent_memory'; agent: ManagementAgentLabel }
  | { kind: 'update_member'; member?: string; role?: OrganizationRole; status?: MembershipStatus }
  | {
      kind: 'remove_provider_credential';
      provider: string;
      /** Active Agents that answer with this provider's models, pinned or by the Workspace default. */
      affectedAgents: string[];
      workspaceDefaultAffected: boolean;
      /** Workspace image and coding defaults whose model needs this provider's key. */
      affectedWorkspaceRoles: NonChatModelRole[];
    }
  | {
      kind: 'grant_agent_channel' | 'revoke_agent_channel';
      agent?: ManagementAgentLabel;
      channel?: string;
    }
  | { kind: 'delete_routine' | 'run_routine'; routine?: string }
  | { kind: 'control_routine'; routine?: string; action: 'pause' | 'resume' | 'disable' }
  | { kind: 'reassign_routine_agent'; routine?: string; agent?: ManagementAgentLabel }
  | {
      kind: 'request_setup';
      setup: string;
      /** A step-up's: the scopes its sign-in link asks for beyond the connection's. */
      addScopes?: string[];
    };

export interface ManagementChangeSetPreview {
  summary: string;
  /** Proposed after web content entered the conversation: every guide shows whole. */
  publicDocRead?: true;
  changes: Array<{
    itemId: string;
    operationKind: ManagementOperation['kind'];
    target: string;
    before?: unknown;
    after?: unknown;
    statement?: ManagementChangeStatement;
  }>;
  missingSetup: Array<{
    itemId: string;
    kind: ManagementSetupRequestTarget['kind'];
    target: string;
  }>;
}

/** Durable preview with private recovery fences. Public responses must scrub these fields. */
export interface ManagementChangeSetRecordPreview extends ManagementChangeSetPreview {
  changes: Array<ManagementChangeSetPreview['changes'][number] & {
    agentCredentialIncarnation?: string;
  }>;
}

/** Durable exact multi-operation proposal. Kept separate from the legacy single-op row. */
export interface ManagementChangeSetProposalRecord {
  proposalId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  originKey: string;
  approvalScopeKey: string;
  idempotencyKey: string;
  guideVersion: string;
  authoringReason: AgentAuthoringReason;
  operations: ManagementOperation[];
  digest: string;
  preview: ManagementChangeSetRecordPreview;
  targetRevisions: Record<string, number>;
  status: 'pending' | 'applying' | 'completed' | 'stale';
  result?: ManagementApplyResult;
  /** The Slack call this set holds the rest of; it completes when the set is settled. */
  requestOperationId?: string;
  /**
   * The Slack message whose turn produced this set. A typed reply is judged
   * as an approval only while that turn is the Agent's latest in the scope.
   */
  proposedMessageTs?: string;
  /** A pending set past this can't be confirmed; absent (NULL) never expires. */
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ManagementUndoRecord {
  operationId: string;
  organizationId: string;
  actorUserId: string;
  /** Set since 4.4; an older record is bound to its person only. */
  actorMembershipId?: string;
  /** The MCP app that made the change, which alone undoes it over MCP. */
  appKey?: string;
  inverse: ManagementOperation;
  resultingRevisions: Record<string, number>;
  agentConfigurationDigest?: string;
  status: 'available' | 'consumed';
  /** The request that used it, applied or held for confirmation; only its retry replays. */
  consumedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export class ManagementError extends Error {
  readonly name = 'ManagementError';

  constructor(
    readonly code:
      | 'forbidden'
      | 'invalid_request'
      | 'incomplete_search'
      | 'invalid_state'
      | 'idempotency_conflict'
      | 'operation_not_found'
      | 'proposal_not_found'
      | 'proposal_binding_mismatch'
      | 'proposal_stale'
      | 'proposal_expired'
      | 'base_agent_capabilities_require_setup'
      | 'model_provider_unavailable'
      | ModelEffortRejection
      | 'undo_unavailable'
      | 'operation_in_progress'
      | 'revision_conflict'
      | 'still_referenced'
      | 'setup_not_found'
      | 'setup_unavailable'
      | 'setup_expired'
      | 'setup_session_mismatch'
      | 'routines_unavailable_on_target'
      | 'schedule_authority_missing'
      | 'slack_unavailable'
      /** Slack refused for a reason that stays until someone changes it, so a retry cannot work. */
      | 'slack_refused'
      | 'mcp_client_not_found'
      | 'key_rejected'
      | 'key_unconfirmed'
      | 'removal_incomplete',
    message: string,
    readonly changed?: ManagementObjectRef[],
    /** Admin deep link when the failure names something only Admin can change; response-only. */
    readonly links?: ManagementResultLinks,
  ) {
    super(message);
  }
}

/** An Agent write that Admin refuses too; the message says what to change. */
export class AgentWriteRuleError extends ManagementError {
  constructor(message: string) {
    super('invalid_request', message);
  }
}

/** A successful, non-mutating transfer instruction for a user Agent. */
export class ChickpeaHandoffRequired extends Error {
  readonly name = 'ChickpeaHandoffRequired';

  constructor(readonly handoff: ChickpeaManagementHandoff) {
    super('Address Chickpea to continue this workspace-management request.');
  }
}

export interface ReserveManagementRequestInput {
  operationId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  originKey: string;
  idempotencyKey: string;
  digest: string;
  operations: ManagementOperation[];
  at: number;
}

export interface PutManagementChangeSetProposalInput {
  proposalId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  originKey: string;
  /** Stable human approval scope; legacy callers fall back to originKey. */
  approvalScopeKey?: string;
  idempotencyKey: string;
  guideVersion: string;
  authoringReason: AgentAuthoringReason;
  operations: ManagementOperation[];
  digest: string;
  preview: ManagementChangeSetPreview;
  targetRevisions: Record<string, number>;
  requestOperationId?: string;
  proposedMessageTs?: string;
  /** A set found again keeps its own. */
  expiresAt?: number;
  at: number;
}

export interface PutManagementSetupInput {
  record: ManagementSetupRecord;
}

export interface ClaimAgentCreationWelcomeInput {
  operationId: string;
  setups: PutManagementSetupInput[];
  outbox: ManagementReceiptOutboxRecord;
}

export interface ClaimAgentCreationWelcomeResult {
  outbox: ManagementReceiptOutboxRecord;
  created: boolean;
}

export interface OwedAgentWelcomeInput {
  agentId: string;
  agentName: string;
  agentHandle: string;
  at: number;
}

/**
 * `upgraded`: the welcome Chickpea had queued for itself had not posted yet,
 * so it now posts as the Agent. `queued`: Chickpea's welcome has posted (or is
 * posting), so the Agent's own follows it.
 */
export interface OwedAgentWelcomeResult {
  outcome: 'upgraded' | 'queued' | 'none';
}

export interface ExchangeManagementSetupInput {
  setupOperationId: string;
  tokenDigest: string;
  browserSessionDigest: string;
  at: number;
}

export interface AuthorizeManagementSetupInput {
  setupOperationId: string;
  browserSessionDigest: string;
  at: number;
}

export type ManagementSetupCompletionAuthority =
  | { browserSessionDigest: string; slackForm?: undefined }
  | { slackForm: { userId: string; membershipId: string }; browserSessionDigest?: undefined };

export type CompleteManagementSetupInput = ManagementSetupCompletionAuthority & {
  setupOperationId: string;
  receipt: ManagementSetupCompletionReceipt;
  outbox: ManagementReceiptOutboxRecord;
  completedByUserId?: string;
  completedByMembershipId?: string;
  connectionAccountId?: string;
  at: number;
};

export interface RevokeManagementSetupInput {
  setupOperationId: string;
  organizationId: string;
  actorUserId: string;
  at: number;
}

/** `from: 'pending'` retires only a set that still waits; one applying or completed stays as it is. */
export interface StaleChangeSetProposalOptions {
  from?: 'pending';
}

export interface ClaimManagementProposalInput {
  proposalId: string;
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  originKey: string;
  /** Current change-set callers bind against this stable conversation scope. */
  approvalScopeKey?: string;
  at: number;
}

export interface GetActiveManagementChangeSetProposalInput {
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  approvalScopeKey: string;
}

/**
 * The requester's latest change set in one approval scope, completed since
 * `completedSince`, whose update_agent for `agentId` writes the API
 * connection `connectionId`.
 */
export interface FindConnectionApprovalInput {
  organizationId: string;
  actorUserId: string;
  actorMembershipId: string;
  approvalScopeKey: string;
  agentId: string;
  connectionId: string;
  completedSince: number;
}

/**
 * The claim, or the recovery claim, of a proposal made in a web conversation.
 * The store checks in the claim's transaction that the conversation's
 * generation is still live.
 */
export interface ClaimWebManagementProposalInput {
  conversation: { workspaceId: string; channelId: string };
  claim: ClaimManagementProposalInput | ReclaimManagementChangeSetProposalInput;
}

export interface ReclaimManagementChangeSetProposalInput extends ClaimManagementProposalInput {
  expectedUpdatedAt: number;
}

export type ManagementRpcRequest =
  | { kind: 'reserve_request'; input: ReserveManagementRequestInput }
  | { kind: 'get_request'; operationId: string }
  | { kind: 'mark_request_applying'; operationId: string; at: number }
  | { kind: 'fail_request'; operationId: string; at: number }
  | {
      kind: 'save_request_progress';
      operationId: string;
      progress: ManagementRequestProgress;
      at: number;
    }
  | {
      kind: 'complete_request';
      operationId: string;
      result: ManagementApplyResult;
      at: number;
    }
  | { kind: 'put_change_set_proposal'; input: PutManagementChangeSetProposalInput }
  | { kind: 'get_change_set_proposal'; proposalId: string }
  | {
      kind: 'list_agent_update_proposals';
      organizationId: string;
      actorUserId: string;
      actorMembershipId: string;
      workspaceId: string;
      agentId: string;
    }
  | { kind: 'get_active_change_set_proposal'; input: GetActiveManagementChangeSetProposalInput }
  | { kind: 'find_connection_approval'; input: FindConnectionApprovalInput }
  | { kind: 'claim_change_set_proposal'; input: ClaimManagementProposalInput }
  | { kind: 'reclaim_change_set_proposal'; input: ReclaimManagementChangeSetProposalInput }
  /** Only a web conversation's approval sends it: a store from before it knows no such request and claims nothing. */
  | { kind: 'claim_web_change_set_proposal'; input: ClaimWebManagementProposalInput }
  | {
      kind: 'save_change_set_proposal_progress';
      proposalId: string;
      result: ManagementApplyResult;
      expectedUpdatedAt: number;
      at: number;
    }
  | {
      kind: 'complete_change_set_proposal';
      proposalId: string;
      result: ManagementApplyResult;
      expectedUpdatedAt?: number;
      at: number;
    }
  | ({ kind: 'mark_change_set_proposal_stale'; proposalId: string; at: number } & StaleChangeSetProposalOptions)
  | { kind: 'put_undo'; record: ManagementUndoRecord }
  | { kind: 'get_undo'; operationId: string }
  | { kind: 'consume_undo'; operationId: string; at: number; consumedBy?: string }
  | { kind: 'put_setup'; input: PutManagementSetupInput }
  | { kind: 'claim_agent_creation_welcome'; input: ClaimAgentCreationWelcomeInput }
  | { kind: 'get_setup'; setupOperationId: string; at?: number }
  | { kind: 'exchange_setup'; input: ExchangeManagementSetupInput }
  | { kind: 'authorize_setup'; input: AuthorizeManagementSetupInput }
  | {
      kind: 'fail_setup';
      setupOperationId: string;
      browserSessionDigest: string;
      failureCode: string;
      at: number;
    }
  | { kind: 'complete_setup'; input: CompleteManagementSetupInput }
  | { kind: 'revoke_setup'; input: RevokeManagementSetupInput }
  | { kind: 'put_private_channel_setup'; input: PutPrivateChannelSetupIntentInput }
  | { kind: 'get_private_channel_setup'; setupId: string }
  | { kind: 'claim_private_channel_setup'; input: ClaimPrivateChannelSetupIntentInput }
  | { kind: 'complete_private_channel_setup'; input: CompletePrivateChannelSetupIntentInput }
  | {
      kind: 'require_private_channel_setup_recovery';
      input: SettlePrivateChannelSetupIntentInput & { failureCode: string };
    }
  | { kind: 'put_outbox'; record: ManagementReceiptOutboxRecord }
  | { kind: 'claim_introduction'; input: ClaimManagementIntroductionInput }
  | { kind: 'queue_owed_agent_welcome'; input: OwedAgentWelcomeInput }
  | { kind: 'get_outbox_for_operation'; operationId: string }
  | { kind: 'list_agent_creation_welcomes'; workspaceId: string; agentId: string; requesterMembershipId: string }
  | { kind: 'list_direct_agent_creation_welcomes'; userId: string; agentId: string; requesterMembershipId: string }
  | {
      kind: 'get_deferred_agent_creation_welcome';
      workspaceId: string;
      channelId: string;
      threadTs: string;
      requesterMembershipId: string;
      proposalId: string;
    }
  | {
      kind: 'list_slack_form_setups';
      workspaceId: string;
      channelId: string;
      threadTs: string;
      messageTs: string;
      agentId: string;
      actorMembershipId: string;
      at: number;
    }
  | { kind: 'claim_due_outbox'; at: number; limit: number; leaseUntil: number }
  | {
      kind: 'settle_outbox';
      outboxId: string;
      outcome: 'delivered' | 'retry' | 'failed';
      at: number;
      nextAttemptAt?: number;
      deliveryRef?: string;
      deliveryPersona?: 'agent' | 'chickpea';
      failureCode?: string;
    }
  | { kind: 'cleanup_retention'; at: number; limit: number };

export type ManagementRpcResponse =
  | { kind: 'request_reservation'; request: ManagementRequestRecord; created: boolean }
  | { kind: 'request'; request: ManagementRequestRecord | null }
  | { kind: 'change_set_proposal'; proposal: ManagementChangeSetProposalRecord | null }
  | { kind: 'change_set_proposals'; proposals: ManagementChangeSetProposalRecord[] }
  | { kind: 'undo'; undo: ManagementUndoRecord | null }
  | { kind: 'setup'; setup: ManagementSetupRecord | null }
  | { kind: 'setups'; setups: ManagementSetupRecord[] }
  | { kind: 'private_channel_setup'; intent: PrivateChannelSetupIntent | null }
  | { kind: 'private_channel_setup_claim'; result: ClaimPrivateChannelSetupIntentResult }
  | { kind: 'outbox'; outbox: ManagementReceiptOutboxRecord | null }
  | { kind: 'outbox_batch'; outbox: ManagementReceiptOutboxRecord[] }
  | { kind: 'introduction_claim'; result: ClaimManagementIntroductionResult }
  | { kind: 'agent_creation_welcome_claim'; result: ClaimAgentCreationWelcomeResult }
  | { kind: 'owed_agent_welcome'; result: OwedAgentWelcomeResult }
  | { kind: 'retention'; deleted: number };
