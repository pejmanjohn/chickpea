import { parseModelRoute, parseToolSelections, type FrozenToolSelections } from '../config/model-route-record.ts';
import { engines } from '../sandbox/native/engine-routes.ts';
import { createHash } from 'node:crypto';

import {
  type AgentModelAttribution,
  type ApiConnectionConfig,
  type McpConnectionConfig,
  type ManagedBindingResourceConstraints,
  type ModelCredentialAttribution,
  type RepositoryGrant,
  type ResolvedAssignment,
  type SkillConfig,
  type WebsiteLoginGrant,
} from '../config/types.ts';
import type { WebsiteLogin } from '../browser/logins.ts';
import { isModelEffort, MODEL_EFFORTS, type ModelEffort } from '../config/model-effort.ts';
import { opaqueId } from '../work/admission.ts';
import {
  parseInstallationOwnership,
  scopedObjectName,
  splitInstallationObjectName,
  type InstallationOwnership,
} from '../config/installation-scope.ts';
import { credentialFundingSource } from '../config/platform-funding.ts';
import { BROWSER_TOOL_ACTIVITY } from '../browser/tools.ts';
import {
  ATTACH_FILE_TO_CONNECTION_TOOL_NAME,
  planAllowsConnectionFileUpload,
} from '../connections/file-upload-tool.ts';
import {
  CONNECTION_REQUEST_TOOL_NAME,
  planAllowsConnectionRequests,
} from '../connections/request-tool.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES, WORKSPACE_TOOL_NAMES } from '../sandbox/workspace-tools.ts';
import { ownerBoundSandboxKey, runtimePlanGuestSandboxKey } from '../sandbox/thread-key.ts';
import { conversationThreadTs, slackAgentContinuityKey, slackConversationKey, slackTurnSurface } from '../slack/thread-key.ts';
import { FRONT_DESK_MAX_AGENTS } from '../slack/front-desk.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import {
  MAX_SLACK_PUBLIC_HANDOFF_CHARS,
  MAX_SLACK_PUBLIC_HANDOFF_MESSAGES,
  type SlackPublicHandoffMessage,
} from '../slack/public-context.ts';
import {
  projectEffectiveApiConnections,
  projectEffectiveManagedConnections,
  projectEffectiveMcpConnections,
} from '../connections/runtime.ts';
import { sendableByThisBuild } from '../connections/key-sending.ts';
import { isRecord } from '../security/content-validation.ts';
import type { ConnectionAccountSelection, EffectiveConnectionAccount } from '../connections/types.ts';
import type {
  PersonalConnectionAuthorizationOption,
  TeamConnectionNeedingReconnect,
} from '../connections/types.ts';
import {
  frozenRuntimeModelRouteIdentity,
  validateFrozenRuntimeModelRoute,
  type FrozenOpenRouterLiveModelRoute,
  type FrozenRuntimeModelRoute,
} from '../config/runtime-model.ts';
import { isCompiledModelProfileId } from '../model-catalog/profiles.ts';
import { mcpToolEffect } from '../config/mcp-tool-policy.ts';
import { isMetaAdsMcpConnection, metaAdsRuntimeAllowedTools } from '../config/meta-ads-policy.ts';
import { AGENT_AUTHORING_SKILL_NAME } from '../management/agent-authoring/index.ts';
import { GITHUB_OWNER_PATTERN } from '../config/github-app.ts';
import { CONNECTION_GUIDE_MAX_LENGTH } from '../config/agent-write-rules.ts';
import { connectionGuideSkillName } from '../config/connector-skills.ts';
import {
  buildSemanticActivityContext,
  type ActivityContext,
  type ActivityToolDescriptor,
} from '../activity/status.ts';
import {
  genericSemanticDescriptor,
  unknownSemanticDescriptor,
  type SemanticTargetFamily,
} from '../activity/semantic.ts';
import {
  MANAGED_CONNECTOR_CATALOG,
  practiceUse,
  semanticDescriptorForManagedCapability,
} from '../connections/catalog/index.ts';

export const RUNTIME_PLAN_SCHEMA_VERSION = 5 as const;
/** Slack turns and routines still write V4, so the release before V5 reads every plan they freeze. */
export const CONVERSATION_PLAN_SCHEMA_VERSION = 4 as const;
export const DEFAULT_CONTINUITY_POLICY = 'slack-runtime-v3' as const;

/** `test`: a V5 test run, asked from outside Slack, which can mount only reads. */
export type RuntimePlanSurface = 'channel_thread' | 'direct_message' | 'test';
/**
 * The Agent's own environment. Only `bash` exists: the Agent lives in the
 * virtual sandbox and reaches a coding workspace through the workspace tools.
 */
export type RuntimePlanSandboxMode = 'bash';

/**
 * How a run may reach its repositories. A test run reads them only, which
 * its surface decides; its plan also says so, as `sandbox.repositoryAccess`,
 * so a release from before test runs could read code refuses the plan.
 */
export type RuntimePlanRepositoryAccess = 'read' | 'write';

export function runtimePlanRepositoryAccess(plan: Pick<RuntimePlanV2, 'conversation'>): RuntimePlanRepositoryAccess {
  return plan.conversation.surface === 'test' ? 'read' : 'write';
}

/**
 * Whether a run may hand work to a coding worker: its tools, their
 * instruction and the check that waits on them. A test run may not, since a
 * worker pushes, and it reads code only (runtimePlanRepositoryAccess).
 */
export function runtimePlanCodingTasks(plan: Pick<RuntimePlanV2, 'conversation' | 'runtimeModelRoute'>): boolean {
  return plan.runtimeModelRoute?.source !== 'native_engine' && runtimePlanRepositoryAccess(plan) === 'write';
}

export interface RuntimePlanConversationV2 {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  surface: RuntimePlanSurface;
  continuityKey: string;
  /**
   * This Agent answers an ask in a thread another Agent owns: its coding
   * Sandbox is its own (runtimePlanGuestSandboxKey).
   */
  guest?: true;
}

export interface RuntimePlanSkillV2 {
  name: string;
  description: string;
  instructions: string;
}

export interface RuntimePlanMcpConnectionV2 {
  id: string;
  credentialRef?: string;
  presetId?: string;
  displayName?: string;
  readOnlyTools?: string[];
  writeTools?: string[];
  toolArgumentConstraints?: Record<string, Record<string, string[]>>;
  oauthScope?: string;
  oauthAttemptId?: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  authMode: 'none' | 'bearer' | 'oauth';
  headerNames: string[];
  allowedTools: string[];
  optional: boolean;
  guide?: string;
}

export interface RuntimePlanApiConnectionV2 {
  displayName?: string;
  presetId?: string;
  id: string;
  credentialRef?: string;
  allowedHosts: string[];
  pathPrefixes: string[];
  allowedMethods: string[];
  headerName: string;
  headerValuePrefix?: string;
  authMode: 'credential' | 'oauth';
  /** custom: the connection's own OAuth server, whose token the turn resolves at each request (U8). */
  oauthProvider?: 'google' | 'custom';
  oauthGrant?: 'client_credentials' | 'authorization_code';
  oauthScopes?: string[];
  guide?: string;
}

export interface RuntimePlanManagedConnectionV2 {
  id: string;
  providerId: string;
  adapterId: string;
  toolkit: string;
  allowedCapabilities: string[];
  /** Chickpea-local handles only. Provider resource IDs never cross this boundary. */
  resourceConstraints?: ManagedBindingResourceConstraints;
}

export interface RuntimePlanRepositoryV2 {
  id: string;
  /** `owner/repo` for a single-repository grant; empty for an all-repositories grant. */
  fullName: string;
  allRepos?: boolean;
  /** Owner login, present only on all-repositories grants, which name no repository. */
  accountLogin?: string;
}

export interface RuntimePlanConnectionAuthorizationV2 {
  providerId: string;
  templateAccountId: string;
  accounts: Array<{
    id: string;
    label: string;
    purpose?: string;
    lifecycle: 'pending' | 'ready' | 'needs_attention';
  }>;
}

/**
 * The front desk this turn mounts (src/slack/front-desk.ts): the Agents the
 * requester may use, as the host listed them, which of them may take the
 * message without the person's pick, and whether the message may go on a card.
 */
export interface RuntimePlanFrontDeskV1 {
  agents: Array<{ id: string; name: string; handle?: string; direct?: true }>;
  choices?: true;
}

/** A team connection bound to this Agent that only an admin can reconnect. */
export interface RuntimePlanTeamReconnectV1 {
  providerId: string;
  label: string;
  /** Why Chickpea turned it off; an earlier reader parks a plan that has it. */
  reason?: string;
}

export interface RuntimePlanConnectionChoiceV2 {
  providerId: string;
  previousAccountUnavailable?: boolean;
  choices: Array<{ label: string; purpose?: string; scope: 'team' | 'personal' }>;
}

export interface RuntimePlanModelCredentialV3 {
  credentialRefId: string;
  version: number;
  providerId: string;
  /**
   * Absent is customer funding, so every customer plan, and every plan frozen
   * before platform funding, keeps its instance identity.
   */
  fundingSource?: 'platform';
}

export interface RuntimePlanV2 {
  /** V2 and V3 remain readable for already-admitted TurnJobs; new plans are V4, or V5 for a test run. */
  schemaVersion: 2 | 3 | typeof CONVERSATION_PLAN_SCHEMA_VERSION | typeof RUNTIME_PLAN_SCHEMA_VERSION;
  continuityPolicy: string;
  /** Durable profile identity used only by trusted live resource resolvers. */
  agentId: string;
  /**
   * The installation that admitted this turn, on a deployment serving many
   * (installation-scope.ts). It names the Agent's instance, so the instance is
   * never shared with another installation. Absent on standalone; an earlier
   * reader parks a plan that has it.
   */
  installation?: InstallationOwnership;
  /** Slack-provisioned product actor; required for personal connection accounts. */
  actorMembershipId?: string;
  /** Credential-free account references frozen for this task. */
  connectionAccountIds?: string[];
  /**
   * The run may use the requester's own (member-owned) connection accounts,
   * so a teammate's message reaches it as information only. Website logins
   * are the Agent's and never count. Required on V4; a V2 or V3 plan lacks it
   * and reads as true. Not in harnessRevision, which holds the account ids
   * but not who owns them.
   */
  usesPersonalAccess?: boolean;
  /** Same-actor thread routing context, including choices awaiting reconnect. */
  connectionSelections?: ConnectionAccountSelection[];
  /** Actor-safe personal provider options available for inline authorization. */
  connectionAuthorizations?: RuntimePlanConnectionAuthorizationV2[];
  /** Providers withheld until the user identifies one plausible account. */
  connectionChoices?: RuntimePlanConnectionChoiceV2[];
  /**
   * Team connections bound to this Agent that need an admin to reconnect
   * them (Needs attention, or a sign-in left pending). Present only when
   * non-empty, so every other plan keeps the shape an earlier release reads;
   * an earlier reader parks a plan that has it.
   */
  teamReconnects?: RuntimePlanTeamReconnectV1[];
  /** The requester's own connections that are off, when any; an earlier reader parks a plan that has it. */
  personalReconnects?: RuntimePlanTeamReconnectV1[];
  /**
   * Present only on the system Agent's root DM turn with a front desk; an
   * earlier reader parks a plan that has it.
   */
  frontDesk?: RuntimePlanFrontDeskV1;
  /** Object revisions used to explain which live configuration this turn froze. */
  configurationRevision?: {
    agent: number;
    channel?: number;
  };
  /** Ownership epoch frozen with the admitted turn. Required on V3. */
  ownerIncarnation?: number;
  /** Slack-visible history only, frozen when a new owner begins. */
  handoffContext?: SlackPublicHandoffMessage[];
  conversation: RuntimePlanConversationV2;
  /** Internal, secret-free Flue model route frozen for this admitted turn. */
  runtimeModel?: string;
  /** Safe hosted-catalog inputs needed to register that route in a cold isolate. */
  runtimeModelRoute?: FrozenRuntimeModelRoute;
  modelRoute?: import('../config/model-route-record.ts').FrozenModelRoute;
  /** Worker tools use the provider selections of their delegating turn. */
  toolSelections?: FrozenToolSelections;
  model: string;
  /** Reasoning effort frozen with `model`; absent runs the model's standard level. */
  effort?: ModelEffort;
  /**
   * Frozen shape of the image model role: whether the role resolved to a model
   * at all and whether that model accepts image input. Deliberately carries no
   * model id, so swapping two image models of equal capability rotates no live
   * incarnation; the tool re-resolves the concrete id at call time.
   */
  imageCapability?: RuntimePlanImageCapabilityV3;
  /**
   * Frozen hosted-browser capability. Present only when the install had a
   * browser connected; carries the provider, and the API key is read at call
   * time.
   */
  browserCapability?: RuntimePlanBrowserCapabilityV1;
  /**
   * The deployment had a web search key when the turn was admitted, so
   * `web_search` mounts. The key is read again at call time.
   */
  webSearch?: true;
  /**
   * Frozen coding-workspace capability. Present only when a coding workspace
   * is available this turn; carries the coding model frozen for the whole
   * turn, so a long coding run never changes model midway.
   */
  codingWorkspace?: RuntimePlanCodingWorkspaceV1;
  /**
   * Website logins this Agent may use in the hosted browser, frozen as
   * metadata only (never a password or TOTP seed). Present only alongside
   * `browserCapability` and only when at least one grant is enabled.
   */
  websiteLogins?: RuntimePlanWebsiteLoginV1[];
  /** Non-secret model policy facts frozen with the admitted turn. Required on V3. */
  modelAttribution?: AgentModelAttribution;
  /** Frozen credential epoch; values and labels never cross the boundary. */
  modelCredential?: RuntimePlanModelCredentialV3;
  instructions: string;
  memoryEpoch: number;
  skills: RuntimePlanSkillV2[];
  mcpConnections: RuntimePlanMcpConnectionV2[];
  apiConnections: RuntimePlanApiConnectionV2[];
  /** Provider/account references resolve live and never cross this boundary. */
  managedConnections?: RuntimePlanManagedConnectionV2[];
  repositories: RuntimePlanRepositoryV2[];
  /**
   * The Agent's own environment, always `bash`. A stored V2/V3 plan admitted
   * with an attached container reads as `bash` with the coding-workspace
   * capability (see `parseRuntimePlanV2`). `repositoryAccess` marks a test
   * run that reaches repositories or a coding workspace.
   */
  sandbox: { mode: RuntimePlanSandboxMode; repositoryAccess?: 'read' };
  artifactDestination: {
    kind: 'slack_conversation';
    channelId: string;
    /**
     * Trusted Slack thread for artifact delivery. Absent means the
     * files post at the top level of the conversation. Never a synthetic
     * timestamp: scheduled runs set it only from the saved routine thread.
     */
    threadTs?: string;
  };
  harnessRevision: string;
}

/** Bounded capability record for the image model role. */
export interface RuntimePlanImageCapabilityV3 {
  role: 'image';
  /** A model resolved for this Agent's image role with a usable credential. */
  filled: boolean;
  /** The resolved model accepts image input, so editing is offered. */
  acceptsImageInput: boolean;
  /** Absent on older plans and models with the standard four-image call limit. */
  maxOutputsPerCall?: number;
  /** False when the image service chooses dimensions, quality and background. */
  supportsOutputControls?: boolean;
}

/** Coding-workspace capability; its presence means a workspace is available. */
export interface RuntimePlanCodingWorkspaceV1 {
  available: true;
  codingModel?: RuntimePlanCodingModelV1;
}

/**
 * The coding model role, resolved at admission: the Agent pin, then the
 * Workspace default, else the Agent's own chat route (`agent_model`).
 * `fallback` marks a role that was set but could not be used this turn.
 */
export interface RuntimePlanCodingModelV1 {
  /** A role that this worker cannot serve must not be rebound to another model. */
  modelUnavailable?: true;
  /** Canonical provider/model id, used for attribution in the reply footer. */
  model: string;
  /** Internal Flue route for the coding model. */
  runtimeModel: string;
  runtimeModelRoute?: FrozenRuntimeModelRoute;
  effort?: ModelEffort;
  attribution: RuntimePlanCodingModelAttributionV1;
  /**
   * The coding model's credential epoch, frozen like the plan's own
   * `modelCredential`, for the coding worker's model access. Only a plan an
   * installation of a deployment serving many admitted carries it (its
   * `installation` already keeps an earlier reader from running it);
   * standalone workers read the installation's current keys.
   */
  modelCredential?: RuntimePlanModelCredentialV3;
}

export interface RuntimePlanCodingModelAttributionV1 {
  role: 'coding';
  source: 'pinned' | 'workspace_default' | 'agent_model';
  providerId: string;
  fallback: boolean;
}

/**
 * Bounded capability record for the hosted browser. Its presence means the
 * browser is on. Never carries a key.
 */
export interface RuntimePlanBrowserCapabilityV1 {
  provider: 'browserbase';
}

/** One granted website login, joined from the Agent grant and login metadata. */
export interface RuntimePlanWebsiteLoginV1 {
  id: string;
  host: string;
  label: string;
  level: 'check' | 'act';
  method: 'credentials' | 'handoff';
  username?: string;
}

export interface CompileRuntimePlanV2Input {
  toolSelections?: FrozenToolSelections;
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  /** The admitting installation, from the scoped env (`installationOwnershipOf`). */
  installation?: InstallationOwnership;
  /** Complete, already-layered model instruction text. */
  instructions: string;
  memoryEpoch: number;
  /** Resolved internal Flue route; defaults to the canonical model for compatibility. */
  runtimeModel?: string;
  runtimeModelRoute?: FrozenRuntimeModelRoute;
  /** Resolved image-role capability. Absent means no image capability is frozen. */
  imageCapability?: RuntimePlanImageCapabilityV3;
  /** Resolved hosted-browser capability. Absent means no browser is frozen. */
  browserCapability?: RuntimePlanBrowserCapabilityV1;
  /** The deployment has a web search key. */
  webSearch?: boolean;
  /** A coding workspace is available this turn. */
  codingWorkspace?: boolean;
  /** Frozen coding model; emitted only inside an available coding workspace. */
  codingModel?: RuntimePlanCodingModelV1;
  /**
   * Granted website logins, already joined by `compileWebsiteLogins`. Frozen
   * only when `browserCapability` is present.
   */
  websiteLogins?: readonly RuntimePlanWebsiteLoginV1[];
  continuityPolicy?: string;
  effectiveConnections?: readonly EffectiveConnectionAccount[];
  connectionAuthorizations?: readonly PersonalConnectionAuthorizationOption[];
  connectionChoices?: readonly RuntimePlanConnectionChoiceV2[];
  connectionSelections?: readonly ConnectionAccountSelection[];
  teamReconnects?: readonly TeamConnectionNeedingReconnect[];
  personalReconnects?: readonly TeamConnectionNeedingReconnect[];
  frontDesk?: RuntimePlanFrontDeskV1;
  /**
   * Thread that artifact tools deliver into. Defaults to
   * the turn's real Slack thread. Scheduled runs must pass the saved routine
   * destination thread, or `null` for top-level channel delivery, because
   * their turn timestamp is synthetic and not a Slack thread.
   */
  artifactThreadTs?: string | null;
}

export interface RuntimePlanActivityContextOptions {
  /** Product-owned declarations mounted by a caller outside the base plan hook. */
  additionalToolDescriptors?: readonly ActivityToolDescriptor[];
  /** The interactive authoring skill is mounted outside RuntimePlan.skills. */
  includeAgentAuthoringSkill?: boolean;
  /** Names withheld from managed tools by the same declaration owner. */
  reservedToolNames?: readonly string[];
  /** The render mounted the browser skill and tools. */
  browserMounted?: boolean;
  /**
   * Every skill name the render mounted from the plan, including connector
   * and built-in skills; defaults to the Agent's own skills. The authoring
   * skill follows `includeAgentAuthoringSkill`.
   */
  mountedSkillNames?: readonly string[];
}

/** Status-line names for skills Chickpea mounts itself. */
const BUILT_IN_SKILL_LABELS: Readonly<Record<string, string>> = {
  [AGENT_AUTHORING_SKILL_NAME]: 'Agent setup',
  'asana-api': 'Asana',
  browser: 'browser',
  'github-api': 'GitHub',
  'google-workspace': 'Google Workspace',
  repositories: 'repositories',
  workspace: 'coding workspace',
  'zendesk-api': 'Zendesk',
};

/**
 * A skill Chickpea mounts itself, by a person's name for it: a built-in
 * one's label, or a connection guide's service, whose skill name carries the
 * connection's ID. An Agent's own skill keeps its own name, even when it
 * shadows a built-in one, so it has none here.
 */
export function skillDisplayName(
  plan: Pick<RuntimePlanV2, 'skills' | 'apiConnections' | 'mcpConnections'>,
  name: string,
): string | undefined {
  if (plan.skills.some((skill) => skill.name === name)) return undefined;
  return BUILT_IN_SKILL_LABELS[name] ?? [...plan.apiConnections, ...plan.mcpConnections]
    .find(({ id, displayName, guide }) => guide && displayName && connectionGuideSkillName(id) === name)?.displayName;
}

/**
 * Compile the only data allowed to cross Flue's durable creation boundary.
 * Credential identities, versions, values, tokens, and live request objects
 * are intentionally absent. Non-secret auth and header policy is frozen here;
 * trusted request-time resolvers own the current credential material.
 */
export function compileRuntimePlanV2(input: CompileRuntimePlanV2Input): RuntimePlanV2 {
  const { turn, artifactThreadTs, ...rest } = input;
  const artifactThread = artifactThreadTs === undefined ? turn.threadTs : artifactThreadTs ?? undefined;
  return compileRuntimePlan(rest, {
    schemaVersion: CONVERSATION_PLAN_SCHEMA_VERSION,
    actorMembershipId: turn.actorMembershipId,
    conversation: {
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      threadTs: conversationThreadTs(turn, input.assignment.runtimeContract),
      surface: surfaceForTurn(turn),
      continuityKey: slackTurnContinuityKey(turn, input.assignment),
      ...(input.assignment.threadGuest ? { guest: true as const } : {}),
    },
    ...(artifactThread ? { artifactThreadTs: artifactThread } : {}),
  });
}

/** What the conversation, not the Agent, puts in a plan. */
export interface RuntimePlanConversationInput {
  schemaVersion: typeof CONVERSATION_PLAN_SCHEMA_VERSION | typeof RUNTIME_PLAN_SCHEMA_VERSION;
  actorMembershipId: string | undefined;
  conversation: RuntimePlanConversationV2;
  artifactThreadTs?: string;
}

/** A plan from the Agent's parts and the conversation its caller derived. */
export function compileRuntimePlan(
  input: Omit<CompileRuntimePlanV2Input, 'turn' | 'artifactThreadTs'>,
  { schemaVersion, actorMembershipId, conversation, artifactThreadTs }: RuntimePlanConversationInput,
): RuntimePlanV2 {
  const effectiveConnections = input.effectiveConnections ?? [];
  const mcpConnections = projectEffectiveMcpConnections(effectiveConnections);
  const apiConnections = projectEffectiveApiConnections(effectiveConnections);
  const managedConnections = compileManagedConnections(
    projectEffectiveManagedConnections(effectiveConnections),
  );
  const teamReconnects = compileTeamReconnects(input.teamReconnects);
  const personalReconnects = compileTeamReconnects(input.personalReconnects);
  const websiteLogins = input.browserCapability
    ? [...(input.websiteLogins ?? [])]
      .map((login) => ({
        id: login.id,
        host: login.host,
        label: login.label,
        level: login.level,
        method: login.method,
        ...(login.username ? { username: login.username } : {}),
      }))
      .sort(compareBy('id'))
    : [];
  const repositories = compileRepositories(input.assignment.agent.repositories);
  const planWithoutRevision: Omit<RuntimePlanV2, 'harnessRevision'> = {
    schemaVersion,
    continuityPolicy: input.continuityPolicy ?? DEFAULT_CONTINUITY_POLICY,
    agentId: input.assignment.agent.id,
    ...(input.installation ? { installation: parseInstallationOwnership(input.installation) } : {}),
    ...(actorMembershipId ? { actorMembershipId } : {}),
    connectionAccountIds: effectiveConnections?.map(({ account }) => account.id) ?? [],
    usesPersonalAccess: effectiveConnections.some(({ scope }) => scope === 'personal'),
    ...(input.connectionSelections
      ? { connectionSelections: input.connectionSelections.map((selection) => ({ ...selection })) }
      : {}),
    connectionAuthorizations: compileConnectionAuthorizations(input.connectionAuthorizations),
    connectionChoices: (input.connectionChoices ?? []).map((choice) => ({
      providerId: choice.providerId,
      ...(choice.previousAccountUnavailable ? { previousAccountUnavailable: true } : {}),
      choices: choice.choices.map((candidate) => ({ ...candidate })),
    })),
    ...(teamReconnects.length > 0 ? { teamReconnects } : {}),
    ...(personalReconnects.length > 0 ? { personalReconnects } : {}),
    ...(input.frontDesk ? { frontDesk: compileFrontDesk(input.frontDesk) } : {}),
    configurationRevision: {
      agent: input.assignment.agent.revision,
      ...(input.assignment.channelRevision
        ? { channel: input.assignment.channelRevision }
        : {}),
    },
    ownerIncarnation: input.assignment.ownerIncarnation ?? 1,
    ...(input.assignment.handoffContext?.length
      ? { handoffContext: input.assignment.handoffContext.map((message) => ({ ...message })) }
      : {}),
    conversation,
    runtimeModel: input.runtimeModel ?? requireFrozenModel(input.assignment),
    ...(input.runtimeModelRoute ? { runtimeModelRoute: input.runtimeModelRoute } : {}),
    ...(input.toolSelections ? { toolSelections: input.toolSelections } : {}),
    ...(input.assignment.modelRoute ? { modelRoute: input.assignment.modelRoute } : {}),
    model: requireFrozenModel(input.assignment),
    ...(input.assignment.effort ? { effort: input.assignment.effort } : {}),
    ...(input.imageCapability
      ? {
          imageCapability: {
            role: 'image' as const,
            filled: input.imageCapability.filled,
            acceptsImageInput: input.imageCapability.acceptsImageInput,
            ...(input.imageCapability.maxOutputsPerCall === undefined ? {} : {
              maxOutputsPerCall: input.imageCapability.maxOutputsPerCall,
            }),
            ...(input.imageCapability.supportsOutputControls === undefined ? {} : {
              supportsOutputControls: input.imageCapability.supportsOutputControls,
            }),
          },
        }
      : {}),
    ...(input.browserCapability ? { browserCapability: { provider: 'browserbase' as const } } : {}),
    ...(input.webSearch ? { webSearch: true as const } : {}),
    ...(input.codingWorkspace
      ? {
          codingWorkspace: {
            available: true as const,
            ...(input.codingModel ? { codingModel: parseCodingModel(input.codingModel) } : {}),
          },
        }
      : {}),
    ...(websiteLogins.length > 0 ? { websiteLogins } : {}),
    modelAttribution: frozenModelAttribution(input.assignment),
    ...(input.assignment.modelCredential
      ? { modelCredential: frozenModelCredential(input.assignment.modelCredential) }
      : {}),
    instructions: input.instructions,
    memoryEpoch: input.memoryEpoch,
    skills: compileSkills(input.assignment.agent.skills),
    mcpConnections: compileMcpConnections(mcpConnections),
    apiConnections: compileApiConnections(apiConnections),
    ...(managedConnections.length > 0
      ? { managedConnections }
      : {}),
    repositories,
    sandbox: {
      mode: 'bash',
      ...(conversation.surface === 'test' && (repositories.length > 0 || input.codingWorkspace)
        ? { repositoryAccess: 'read' as const }
        : {}),
    },
    artifactDestination: {
      kind: 'slack_conversation',
      channelId: conversation.channelId,
      ...(artifactThreadTs ? { threadTs: artifactThreadTs } : {}),
    },
  };
  const plan: RuntimePlanV2 = {
    ...planWithoutRevision,
    harnessRevision: computeHarnessRevision(planWithoutRevision),
  };
  // A freshly compiled plan states its artifact thread explicitly; an absent
  // key here means top-level delivery, not a record that predates the field.
  return parseRuntimePlanV2(plan, { legacyArtifactThread: 'none' });
}

/** Only a released peer needs this read. A frozen plan can omit a choice
 * for the other vendor, or predate a choice made since admission. */
export async function implicitPlanForLegacyReader(
  plan: RuntimePlanV2,
  env: import('../config/state-backend.ts').PlatformEnv | undefined,
  testRunOwner?: Pick<import('../config/store.ts').ConfigStore, 'getLegacyModelConnections'>,
): Promise<RuntimePlanV2 | undefined> {
  if (!plan.modelRoute || plan.runtimeModelRoute?.source === 'native_engine') return;
  // A frozen denial must survive even if the choice has since been removed.
  if (plan.toolSelections?.anthropic === null || plan.toolSelections?.openai === null ||
      plan.codingWorkspace?.codingModel?.modelUnavailable) return;
  try {
    // A test run must establish the owner's capability before its sole start.
    // Interactive callers already have a capability signal or a refusal.
    const views = testRunOwner
      ? await testRunOwner.getLegacyModelConnections?.()
      : await (await import('../config/state-backend.ts')).getConfigStore(env).getModelConnections(env);
    if (!views) return;
    for (const vendor of ['anthropic', 'openai'] as const) {
      const view = views[vendor];
      if (view?.vendor !== vendor || view.method !== 'api_key' || view.revision !== null) return;
    }
  } catch { return; }

  // Never re-sign an unvalidated plan. Preserve the admitted credential and
  // every other input to the released policy hash.
  const { modelRoute, toolSelections, ...previous } = parseRuntimePlanV2(plan, { legacyArtifactThread: 'none' });
  return { ...previous, harnessRevision: computeHarnessRevision(previous) };
}

/** Whether a plan's run may use the requester's own connections; a plan from before V4 may. */
export function runtimePlanUsesPersonalAccess(plan: Pick<RuntimePlanV2, 'usesPersonalAccess'>): boolean {
  return plan.usesPersonalAccess !== false;
}

/**
 * Project one admitted RuntimePlan into the exact activity declarations
 * mounted by the hook render. Every descriptor is closed, generic, or
 * catalog-owned; the configured skill and connection names ride alongside so
 * a call that selects one of them by exact lookup can name it.
 */
export function buildRuntimePlanActivityContext(
  plan: RuntimePlanV2,
  options: RuntimePlanActivityContextOptions = {},
): ActivityContext {
  const descriptors: ActivityToolDescriptor[] = [];
  const families = new Set<SemanticTargetFamily>();
  const reservedToolNames = new Set([
    ...plan.skills.map(({ name }) => name),
    ...(options.reservedToolNames ?? []),
  ]);

  for (const descriptor of managedActivityDescriptors(plan, reservedToolNames)) {
    descriptors.push(descriptor);
    families.add('managed_connector');
  }

  // Repository grants mount the built-in Repositories skill and a coding
  // workspace mounts the workspace skill, and a connected browser mounts the
  // browser skill, even when the Agent has none.
  if (
    plan.skills.length > 0 ||
    plan.repositories.length > 0 ||
    plan.codingWorkspace !== undefined ||
    options.browserMounted ||
    options.includeAgentAuthoringSkill
  ) {
    const skill = genericSemanticDescriptor('skill');
    descriptors.push(
      { toolName: 'activate_skill', descriptor: skill },
      { toolName: 'read_skill_resource', descriptor: skill },
    );
    families.add('skill');
  }

  if (plan.mcpConnections.length > 0) {
    // Tool names come from the MCP server. The mounted runtime is already the
    // authority that an observed MCP call is real, so classify the stable
    // `mcp__` namespace and name only the configured connection it selects.
    families.add('custom_connection');
  }

  // A sandbox primitive can inspect a repository, call an API, run tests, or
  // do unrelated local work. Keep its baseline unknown until an invocation
  // owner classifies already-validated input into a closed fact.
  const sandboxDescriptor = unknownSemanticDescriptor();
  for (const toolName of ['bash', 'read', 'write', 'edit', 'grep', 'glob']) {
    descriptors.push({ toolName, descriptor: sandboxDescriptor });
  }
  // The coding-workspace tools are the same primitives on the container.
  if (plan.codingWorkspace !== undefined) {
    for (const toolName of runtimePlanCodingTasks(plan) ? WORKSPACE_TOOL_NAMES : WORKSPACE_DIRECT_TOOL_NAMES) {
      descriptors.push({ toolName, descriptor: sandboxDescriptor });
    }
  }
  if (plan.repositories.length > 0) families.add('repository');
  if (plan.apiConnections.length > 0) families.add('custom_connection');

  // File delivery is mounted for every sandbox mode.
  const artifact = genericSemanticDescriptor('artifact');
  descriptors.push(
    { toolName: 'post_artifact', descriptor: artifact },
    { toolName: 'complete_file_delivery', descriptor: artifact },
    { toolName: 'generate_image', descriptor: artifact },
    { toolName: 'recover_image', descriptor: artifact },
  );
  families.add('artifact');
  if (planAllowsConnectionRequests(plan)) {
    descriptors.push({
      toolName: CONNECTION_REQUEST_TOOL_NAME,
      descriptor: genericSemanticDescriptor('custom_connection'),
    });
  }
  if (planAllowsConnectionFileUpload(plan)) {
    descriptors.push({ toolName: ATTACH_FILE_TO_CONNECTION_TOOL_NAME, descriptor: artifact });
  }

  if (options.browserMounted) {
    // Browsing reads arbitrary public pages, so its baseline stays the generic
    // unknown narration; attaching proof is ordinary artifact creation.
    const browsing = unknownSemanticDescriptor();
    for (const [toolName, activity] of Object.entries(BROWSER_TOOL_ACTIVITY)) {
      descriptors.push({ toolName, descriptor: activity.descriptor === 'artifact' ? artifact : browsing });
    }
  }

  for (const descriptor of options.additionalToolDescriptors ?? []) {
    descriptors.push(descriptor);
    families.add(descriptor.descriptor.target);
  }

  return buildSemanticActivityContext(
    dedupeActivityDescriptors(descriptors),
    [...families],
    {
      skills: [
        ...options.mountedSkillNames ?? plan.skills.map(({ name }) => name),
        ...(options.includeAgentAuthoringSkill ? [AGENT_AUTHORING_SKILL_NAME] : []),
      ].map((name) => {
        const label = skillDisplayName(plan, name);
        return label ? { name, displayName: label } : { name };
      }),
      mcpConnections: plan.mcpConnections.flatMap(({ id, displayName }) =>
        displayName ? [{ id, displayName }] : []),
      apiConnections: plan.apiConnections.flatMap((connection) => connection.displayName
        ? [{
            id: connection.id,
            displayName: connection.displayName,
            allowedHosts: connection.allowedHosts,
            pathPrefixes: connection.pathPrefixes,
            allowedMethods: connection.allowedMethods,
          }]
        : []),
    },
  );
}

function managedActivityDescriptors(
  plan: RuntimePlanV2,
  reservedToolNames: ReadonlySet<string>,
): ActivityToolDescriptor[] {
  if (!plan.actorMembershipId || !plan.managedConnections?.length) return [];
  const groups = new Map<string, {
    connectionIds: Set<string>;
    toolkit: string;
    capabilities: Set<string>;
  }>();
  for (const connection of plan.managedConnections) {
    if (connection.allowedCapabilities.length === 0) continue;
    const toolkit = connection.toolkit.trim().toLowerCase();
    const key = `${connection.adapterId.trim().toLowerCase()}:${toolkit}`;
    const group = groups.get(key) ?? {
      connectionIds: new Set<string>(),
      toolkit,
      capabilities: new Set<string>(),
    };
    group.connectionIds.add(connection.id);
    for (const capability of connection.allowedCapabilities) {
      group.capabilities.add(capability);
    }
    groups.set(key, group);
  }

  const candidates: ActivityToolDescriptor[] = [];
  const nameCounts = new Map<string, number>();
  for (const group of groups.values()) {
    if (group.connectionIds.size !== 1) continue;
    for (const capabilityId of group.capabilities) {
      const capability = MANAGED_CONNECTOR_CATALOG.capability(capabilityId);
      if (!capability || capability.connectorToolkit !== group.toolkit ||
          reservedToolNames.has(capability.toolName)) continue;
      const descriptor = semanticDescriptorForManagedCapability(capabilityId);
      if (!descriptor) continue;
      candidates.push({ toolName: capability.toolName, descriptor });
      nameCounts.set(capability.toolName, (nameCounts.get(capability.toolName) ?? 0) + 1);
    }
  }
  return candidates.filter(({ toolName }) => nameCounts.get(toolName) === 1);
}

function dedupeActivityDescriptors(
  descriptors: readonly ActivityToolDescriptor[],
): ActivityToolDescriptor[] {
  const byName = new Map<string, ActivityToolDescriptor>();
  for (const descriptor of descriptors) byName.set(descriptor.toolName, descriptor);
  return [...byName.values()];
}

/**
 * Bump to give every Slack thread a fresh transcript on its next turn. Nothing
 * else a plan carries (speaker, memory, Agent or channel configuration, model,
 * credentials, connections, skills) names the instance.
 */
export const RUNTIME_PLAN_THREAD_CONTINUITY_EPOCH = 'thread-v1' as const;

/**
 * The Flue instance for one Agent in one Slack thread. It is the thread's
 * durable transcript, so it is keyed by the conversation's continuity (the
 * thread plus its owner incarnation, which rotates on ownership transfer),
 * the Agent, and the continuity policy, never by render inputs. Each turn's
 * plan reaches the render through the staged turn input (see turn-input.ts).
 */
export function deriveRuntimePlanInstanceId(plan: RuntimePlanV2 | AdmittedRuntimePlanData): string {
  return threadInstanceId(parseRuntimePlanV2(plan));
}

/**
 * The instance the plan a Slack turn freezes will name, from the turn, its
 * assignment and the installation alone: the fields compileRuntimePlanV2
 * copies into a Slack turn's plan (the continuity key, the Agent, the default
 * continuity policy), derived as deriveRuntimePlanInstanceId derives them.
 * Admission wakes the object by it; the frozen plan names it for everything
 * else.
 */
export function deriveSlackTurnInstanceId(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  installation: InstallationOwnership | undefined,
): string {
  return threadInstanceId({
    ...(installation ? { installation: parseInstallationOwnership(installation) } : {}),
    conversation: { continuityKey: slackTurnContinuityKey(turn, assignment) },
    agentId: assignment.agent.id,
    continuityPolicy: DEFAULT_CONTINUITY_POLICY,
  });
}

/** The opaque continuity key a Slack turn's plan carries (see slackAgentContinuityKey). */
export function slackTurnContinuityKey(turn: NormalizedSlackTurn, assignment: ResolvedAssignment): string {
  return opaqueId('agent', slackAgentContinuityKey(turn, assignment));
}

function threadInstanceId(
  plan: Pick<RuntimePlanV2, 'installation' | 'agentId' | 'continuityPolicy'> & {
    conversation: Pick<RuntimePlanV2['conversation'], 'continuityKey'>;
  },
): string {
  return installationInstanceId(plan, opaqueId(
    'agent',
    [
      plan.conversation.continuityKey,
      plan.agentId,
      plan.continuityPolicy,
      RUNTIME_PLAN_THREAD_CONTINUITY_EPOCH,
    ].join(':'),
  ));
}

/**
 * The id releases before thread continuity derived: one instance per exact
 * plan. Pending turns frozen by such a release still target it, and such an
 * instance's creation data is exactly the plan every one of its turns ran.
 */
export function deriveLegacyRuntimePlanInstanceId(plan: RuntimePlanV2 | AdmittedRuntimePlanData): string {
  return legacyInstanceId(parseRuntimePlanV2(plan));
}

function legacyInstanceId(validated: RuntimePlanV2): string {
  return installationInstanceId(validated, opaqueId(
    'agent',
    `${validated.conversation.continuityKey}:${validated.harnessRevision}`,
  ));
}

/** A plan's instance is named under the installation that admitted it. */
function installationInstanceId(plan: Pick<RuntimePlanV2, 'installation'>, instanceId: string): string {
  return plan.installation ? scopedObjectName(plan.installation, instanceId) : instanceId;
}

/** An Agent instance ID either derivation produces, scoped or standalone. */
export function isRuntimePlanInstanceId(value: unknown): value is string {
  return typeof value === 'string' &&
    /^agent_[a-f0-9]{40}$/.test(splitInstallationObjectName(value).name);
}

/**
 * The plan was admitted by the installation its instance serves: both name
 * the same one, or (standalone) neither names any.
 */
export function assertRuntimePlanInstallation(plan: RuntimePlanV2, instanceId: string): void {
  const scope = splitInstallationObjectName(instanceId).scope;
  if (scope?.installationId !== plan.installation?.installationId) {
    throw new Error('Runtime plan belongs to another installation.');
  }
}

/** Whether `instanceId` is this plan's instance under either derivation. */
export function runtimePlanInstanceIdMatches(
  plan: RuntimePlanV2 | AdmittedRuntimePlanData,
  instanceId: string,
): boolean {
  const validated = parseRuntimePlanV2(plan);
  return threadInstanceId(validated) === instanceId || legacyInstanceId(validated) === instanceId;
}

/**
 * Canonical adapter coordinate for operational state that belongs to the
 * Slack conversation rather than to one opaque Flue agent incarnation.
 */
export function runtimePlanConversationKey(plan: RuntimePlanV2): string {
  return slackConversationKey(parseRuntimePlanV2(plan).conversation);
}

/**
 * Owner-bound Sandbox coordinate for isolated executions such as routines
 * (ownerBoundSandboxKey). Concurrent occurrences stay isolated and retries
 * with the same owner converge without exposing a provider identity to
 * unbounded Slack fields.
 */
export function runtimePlanSandboxConversationKey(
  plan: RuntimePlanV2,
  ownerId: string,
): string {
  const conversationKey = runtimePlanConversationKey(plan);
  if (!ownerId.trim() || ownerId.length > 200) {
    throw new Error('Sandbox owner identity is invalid.');
  }
  return ownerBoundSandboxKey(conversationKey, ownerId);
}

/**
 * The conversation key a plan's coding workspaces are keyed by: a guest's
 * own Sandbox (runtimePlanGuestSandboxKey), else the Slack conversation's,
 * which names the thread's Sandbox.
 */
export function runtimePlanWorkspaceConversationKey(plan: RuntimePlanV2): string {
  return runtimePlanGuestSandboxKey(plan) ?? runtimePlanConversationKey(plan);
}

/**
 * The stored sandbox mode of a V2/V3 plan admitted with an attached
 * container. Read only, and only to upgrade it; nothing compiles it.
 */
const ATTACHED_CONTAINER_SANDBOX_MODE = 'cloudflare';

/**
 * A plan exactly as it was admitted, kept only to resend as Flue creation
 * data. Flue counts creation data in a submission's identity, so a retried
 * dispatch must repeat the admitted bytes, including the stored sandbox mode
 * of a plan admitted with an attached container. Everything else reads the
 * plan through `parseRuntimePlanV2`.
 */
export type AdmittedRuntimePlanData = Omit<RuntimePlanV2, 'sandbox'> & {
  sandbox: { mode: RuntimePlanSandboxMode | typeof ATTACHED_CONTAINER_SANDBOX_MODE };
};

export type RuntimePlanLegacyArtifactThread = 'conversation' | 'none';

export interface ParseRuntimePlanV2Options {
  /** Artifact thread for records that predate `artifactDestination.threadTs`. */
  legacyArtifactThread?: RuntimePlanLegacyArtifactThread;
}

/**
 * Strict allowlist parser for persisted/runtime-provided Flue initial data.
 * An unknown field or variant is rejected, never dropped, even one a newer
 * release wrote: the plan carries authority (connections, hosts, tools,
 * sandbox) and the frozen model route, so an unknown field may restrict or
 * redirect what this release would otherwise run, and most fields are bound
 * by harnessRevision. Rollback safety comes from the readers instead: a
 * TurnJob sweep parks a row it cannot read for operator recovery.
 */
export function parseRuntimePlanV2(
  value: unknown,
  options: ParseRuntimePlanV2Options = {},
): RuntimePlanV2 {
  const record = exactRecord(value, 'runtime plan', [
    'schemaVersion',
    'continuityPolicy',
    'agentId',
    'installation',
    'actorMembershipId',
    'connectionAccountIds',
    'usesPersonalAccess',
    'connectionSelections',
    'connectionAuthorizations',
    'connectionChoices',
    'teamReconnects',
    'personalReconnects',
    'frontDesk',
    'configurationRevision',
    'ownerIncarnation',
    'handoffContext',
    'conversation',
    'runtimeModel',
    'runtimeModelRoute', 'modelRoute', 'toolSelections',
    'model',
    'effort',
    'imageCapability',
    'browserCapability',
    'webSearch',
    'codingWorkspace',
    'websiteLogins',
    'modelAttribution',
    'modelCredential',
    'instructions',
    'memoryEpoch',
    'skills',
    'mcpConnections',
    'apiConnections',
    'managedConnections',
    'repositories',
    'sandbox',
    'artifactDestination',
    'harnessRevision',
  ], [
    'installation',
    'configurationRevision',
    'actorMembershipId',
    'connectionAccountIds',
    'usesPersonalAccess',
    'connectionSelections',
    'connectionAuthorizations',
    'connectionChoices',
    'teamReconnects',
    'personalReconnects',
    'frontDesk',
    'managedConnections',
    'ownerIncarnation',
    'handoffContext',
    'runtimeModel',
    'runtimeModelRoute', 'modelRoute', 'toolSelections',
    'effort',
    'imageCapability',
    'browserCapability',
    'webSearch',
    'codingWorkspace',
    'websiteLogins',
    'modelAttribution',
    'modelCredential',
  ]);
  if (record.schemaVersion !== 2 && record.schemaVersion !== 3 &&
      record.schemaVersion !== CONVERSATION_PLAN_SCHEMA_VERSION && record.schemaVersion !== RUNTIME_PLAN_SCHEMA_VERSION) {
    throw new Error('Runtime plan schemaVersion must be 2, 3, 4 or 5.');
  }
  const schemaVersion = record.schemaVersion;
  const continuityPolicy = boundedString(record.continuityPolicy, 'continuityPolicy', 1, 80);
  const agentId = boundedString(record.agentId, 'agentId', 1, 128);
  const installation = record.installation === undefined
    ? undefined
    : parseInstallationOwnership(record.installation);
  const actorMembershipId = record.actorMembershipId === undefined
    ? undefined
    : boundedString(record.actorMembershipId, 'actorMembershipId', 1, 160);
  const connectionAccountIds = record.connectionAccountIds === undefined
    ? []
    : arrayOf(
      record.connectionAccountIds,
      'connectionAccountIds',
      (value) => boundedString(value, 'connectionAccountId', 1, 160),
      128,
    );
  if (schemaVersion < CONVERSATION_PLAN_SCHEMA_VERSION && record.usesPersonalAccess !== undefined) {
    throw new Error('Runtime plan usesPersonalAccess requires V4.');
  }
  const usesPersonalAccess = schemaVersion >= CONVERSATION_PLAN_SCHEMA_VERSION
    ? booleanField(record.usesPersonalAccess, 'usesPersonalAccess')
    : undefined;
  const connectionAuthorizations = record.connectionAuthorizations === undefined
    ? []
    : arrayOf(
      record.connectionAuthorizations,
      'connectionAuthorizations',
      parseConnectionAuthorization,
      64,
    );
  const connectionSelections = record.connectionSelections === undefined ? undefined
    : arrayOf(record.connectionSelections, 'connectionSelections', (value) => {
        const selection = exactRecord(value, 'connection selection', ['group', 'providerId', 'accountId']);
        return {
          group: boundedString(selection.group, 'connection group', 1, 160),
          providerId: boundedString(selection.providerId, 'connection provider', 1, 128),
          accountId: boundedString(selection.accountId, 'connection account', 1, 160),
        };
      }, 128);
  const connectionChoices = record.connectionChoices === undefined
    ? []
    : arrayOf(record.connectionChoices, 'connectionChoices', parseConnectionChoice, 64);
  const teamReconnects = record.teamReconnects === undefined
    ? undefined
    : arrayOf(record.teamReconnects, 'teamReconnects', (entry) => parseReconnect(entry), TEAM_RECONNECT_LIMIT);
  if (teamReconnects?.length === 0) {
    throw new Error('Runtime plan teamReconnects must be absent when empty.');
  }
  const personalReconnects = record.personalReconnects === undefined
    ? undefined
    : arrayOf(record.personalReconnects, 'personalReconnects', (entry) => parseReconnect(entry, 'personal'), TEAM_RECONNECT_LIMIT);
  if (personalReconnects?.length === 0) {
    throw new Error('Runtime plan personalReconnects must be absent when empty.');
  }
  const frontDesk = record.frontDesk === undefined ? undefined : parseFrontDesk(record.frontDesk);
  const configurationRevision = record.configurationRevision === undefined
    ? undefined
    : parseConfigurationRevision(record.configurationRevision);
  const ownerIncarnation = record.ownerIncarnation === undefined
    ? undefined
    : positiveInteger(record.ownerIncarnation, 'ownerIncarnation');
  const handoffContext = record.handoffContext === undefined
    ? undefined
    : parseHandoffContext(record.handoffContext);
  const modelAttribution = record.modelAttribution === undefined
    ? undefined
    : parseModelAttribution(record.modelAttribution);
  const modelCredential = record.modelCredential === undefined
    ? undefined
    : parseRuntimePlanModelCredential(record.modelCredential);
  if (schemaVersion !== 2 && (!ownerIncarnation || !modelAttribution)) {
    throw new Error('Runtime plan V3 requires ownerIncarnation and modelAttribution.');
  }
  const conversationRecord = exactRecord(record.conversation, 'conversation', [
    'workspaceId',
    'channelId',
    'threadTs',
    'surface',
    'continuityKey',
    'guest',
  ], ['guest']);
  if (conversationRecord.guest !== undefined && conversationRecord.guest !== true) {
    throw new Error('Runtime plan conversation.guest must be true when present.');
  }
  const persistedSurface = oneOf(
    conversationRecord.surface,
    'conversation.surface',
    ['channel_thread', 'direct_message', 'app_home', 'test'] as const,
  );
  const test = persistedSurface === 'test';
  if (test !== (schemaVersion === RUNTIME_PLAN_SCHEMA_VERSION)) {
    throw new Error('Runtime plan V5 is a test run, and only V5 is.');
  }
  // Pre-Agent-View plans may survive in pending TurnJobs. Accept that durable
  // read shape, but normalize it so new plans and every downstream consumer
  // only observe the current direct-message surface.
  const surface: RuntimePlanSurface = persistedSurface === 'app_home'
    ? 'direct_message'
    : persistedSurface;
  const conversationChannelId = slackIdentity(conversationRecord.channelId, 'conversation.channelId');
  if (isWebConversationId(conversationChannelId) && surface !== 'direct_message') {
    throw new Error('Runtime plan conversation.surface must be direct_message in a web conversation.');
  }
  const conversation: RuntimePlanConversationV2 = {
    workspaceId: slackIdentity(conversationRecord.workspaceId, 'conversation.workspaceId'),
    channelId: conversationChannelId,
    threadTs: conversationThread(conversationRecord.threadTs, test),
    surface,
    continuityKey: opaqueAgentId(conversationRecord.continuityKey, 'conversation.continuityKey'),
    ...(conversationRecord.guest === true ? { guest: true as const } : {}),
  };
  const model = boundedString(record.model, 'model', 3, 240);
  const runtimeModel = record.runtimeModel === undefined
    ? undefined
    : boundedString(record.runtimeModel, 'runtimeModel', 3, 240);
  const runtimeModelRoute = record.runtimeModelRoute === undefined
    ? undefined
    : parseFrozenRuntimeModelRoute(record.runtimeModelRoute);
  validateFrozenRuntimeModelRoute(model, runtimeModel ?? model, runtimeModelRoute);
  const modelRoute = record.modelRoute === undefined ? undefined :
    parseModelRoute(record.modelRoute, model, runtimeModelRoute?.source === 'native_engine' ? runtimeModelRoute.engine : undefined);
  if (modelRoute?.payer === 'workspace-subscription' && modelCredential) throw new Error('Conflicting model credential.');
  const effort = record.effort === undefined ? undefined : modelEffort(record.effort, 'effort');
  const imageCapability = record.imageCapability === undefined
    ? undefined
    : parseImageCapability(record.imageCapability);
  const browserCapability = record.browserCapability === undefined
    ? undefined
    : parseBrowserCapability(record.browserCapability);
  if (record.webSearch !== undefined && record.webSearch !== true) {
    throw new Error('Runtime plan webSearch must be true when present.');
  }
  const codingWorkspace = record.codingWorkspace === undefined
    ? undefined
    : parseCodingWorkspace(record.codingWorkspace);
  const websiteLogins = record.websiteLogins === undefined
    ? undefined
    : arrayOf(record.websiteLogins, 'websiteLogins', parseWebsiteLogin, 50);
  if (websiteLogins && (!browserCapability || websiteLogins.length === 0)) {
    throw new Error('Runtime plan websiteLogins require a browser capability and at least one login.');
  }
  if (websiteLogins &&
      new Set(websiteLogins.map(({ id }) => id)).size !== websiteLogins.length) {
    throw new Error('Runtime plan websiteLogins ids must be unique.');
  }
  const instructions = boundedString(record.instructions, 'instructions', 1, 200_000);
  const memoryEpoch = positiveInteger(record.memoryEpoch, 'memoryEpoch');
  const skills = arrayOf(record.skills, 'skills', parseSkill, 128);
  const mcpConnections = arrayOf(
    record.mcpConnections,
    'mcpConnections',
    parseMcpConnection,
    128,
  );
  const apiConnections = arrayOf(
    record.apiConnections,
    'apiConnections',
    parseApiConnection,
    128,
  ).filter((connection) => connection !== undefined);
  const managedConnections = record.managedConnections === undefined
    ? []
    : arrayOf(
      record.managedConnections,
      'managedConnections',
      parseManagedConnection,
      128,
    );
  const repositories = arrayOf(record.repositories, 'repositories', parseRepository, 256);
  const sandboxRecord = exactRecord(record.sandbox, 'sandbox', ['mode', 'repositoryAccess'], ['repositoryAccess']);
  const storedSandboxMode = oneOf(
    sandboxRecord.mode,
    'sandbox.mode',
    ['bash', ATTACHED_CONTAINER_SANDBOX_MODE] as const,
  );
  // A plan admitted with an attached container (v0.1.26 and earlier) can
  // still sit in a TurnJob, a Flue instance, or a routine envelope after an
  // update. It reads as the current shape: the Agent in its virtual sandbox
  // with the coding-workspace tools, on the same default workspace. Its
  // coding model is the Agent's own, and the tools re-check live settings
  // when they open a workspace. The stored harnessRevision is kept, so the
  // Flue instance the plan names does not change.
  const attachedContainer = storedSandboxMode === ATTACHED_CONTAINER_SANDBOX_MODE;
  if (attachedContainer && codingWorkspace) {
    throw new Error('Runtime plan codingWorkspace requires the virtual sandbox.');
  }
  if (sandboxRecord.repositoryAccess !== undefined && (sandboxRecord.repositoryAccess !== 'read' || !test)) {
    throw new Error('Runtime plan sandbox.repositoryAccess is read, and only on a test run.');
  }
  if (test && (attachedContainer || ((repositories.length > 0 || codingWorkspace) && sandboxRecord.repositoryAccess !== 'read'))) {
    throw new Error('Runtime plan V5 reaches code only read-only, and says so.');
  }
  const sandbox: RuntimePlanV2['sandbox'] = {
    mode: 'bash',
    ...(sandboxRecord.repositoryAccess === 'read' ? { repositoryAccess: 'read' as const } : {}),
  };
  const artifactRecord = exactRecord(
    record.artifactDestination,
    'artifactDestination',
    ['kind', 'channelId', 'threadTs'],
    ['threadTs'],
  );
  if (artifactRecord.kind !== 'slack_conversation') {
    throw new Error('Runtime plan artifactDestination.kind is invalid.');
  }
  const artifactThreadTs = 'threadTs' in artifactRecord
    ? artifactThread(artifactRecord.threadTs)
    : legacyArtifactThread(conversation.threadTs, options.legacyArtifactThread ?? 'conversation');
  const artifactDestination: RuntimePlanV2['artifactDestination'] = {
    kind: 'slack_conversation',
    channelId: slackIdentity(artifactRecord.channelId, 'artifactDestination.channelId'),
    ...(artifactThreadTs ? { threadTs: artifactThreadTs } : {}),
  };
  if (artifactDestination.channelId !== conversation.channelId) {
    throw new Error('Runtime plan artifact destination does not match its conversation.');
  }
  const harnessRevision = sha256(record.harnessRevision, 'harnessRevision');
  const parsed: RuntimePlanV2 = {
    schemaVersion,
    continuityPolicy,
    agentId,
    ...(installation ? { installation } : {}),
    ...(actorMembershipId ? { actorMembershipId } : {}),
    ...(record.connectionAccountIds === undefined ? {} : { connectionAccountIds }),
    ...(usesPersonalAccess === undefined ? {} : { usesPersonalAccess }),
    ...(connectionSelections ? { connectionSelections } : {}),
    ...(record.connectionAuthorizations === undefined ? {} : { connectionAuthorizations }),
    ...(record.connectionChoices === undefined ? {} : { connectionChoices }),
    ...(teamReconnects ? { teamReconnects } : {}),
    ...(personalReconnects ? { personalReconnects } : {}),
    ...(frontDesk ? { frontDesk } : {}),
    ...(configurationRevision ? { configurationRevision } : {}),
    ...(ownerIncarnation ? { ownerIncarnation } : {}),
    ...(handoffContext?.length ? { handoffContext } : {}),
    conversation,
    ...(runtimeModel ? { runtimeModel } : {}),
    ...(runtimeModelRoute ? { runtimeModelRoute } : {}),
    ...(modelRoute ? { modelRoute } : {}),
    ...(record.toolSelections === undefined ? {} : { toolSelections: parseToolSelections(record.toolSelections) }),
    model,
    ...(effort ? { effort } : {}),
    ...(imageCapability ? { imageCapability } : {}),
    ...(browserCapability ? { browserCapability } : {}),
    ...(record.webSearch === true ? { webSearch: true as const } : {}),
    ...(codingWorkspace ? { codingWorkspace } : {}),
    ...(attachedContainer ? { codingWorkspace: { available: true as const } } : {}),
    ...(websiteLogins ? { websiteLogins } : {}),
    ...(modelAttribution ? { modelAttribution } : {}),
    ...(modelCredential ? { modelCredential } : {}),
    instructions,
    memoryEpoch,
    skills,
    mcpConnections,
    apiConnections,
    ...(record.managedConnections === undefined ? {} : { managedConnections }),
    repositories,
    sandbox,
    artifactDestination,
    harnessRevision,
  };
  if (test) assertTestRunPlan(parsed);
  // The revision hashes the plan as it was admitted. Besides the plan as
  // read, accept the shape from before connection fields were frozen and,
  // for a V2/V3 plan read with the plain coding-workspace capability, the
  // attached-container shape it was upgraded from. Re-reading an upgraded
  // plan therefore validates and keeps naming the same instance.
  const admittedShapes: HarnessRevisionInput[] = [parsed];
  if (parsed.codingWorkspace && parsed.codingWorkspace.codingModel === undefined) {
    const attachedShape: HarnessRevisionInput = {
      ...parsed,
      sandbox: { mode: ATTACHED_CONTAINER_SANDBOX_MODE },
    };
    delete attachedShape.codingWorkspace;
    admittedShapes.push(attachedShape);
  }
  const predatesConnectionFields = !parsed.actorMembershipId && connectionAccountIds.length === 0 &&
    connectionAuthorizations.length === 0 && connectionChoices.length === 0 &&
    managedConnections.length === 0;
  const matches = admittedShapes.some((shape) => {
    if (computeHarnessRevision(shape) === harnessRevision) return true;
    if (!predatesConnectionFields) return false;
    const legacyCandidate = { ...shape };
    delete legacyCandidate.connectionAccountIds;
    delete legacyCandidate.connectionAuthorizations;
    delete legacyCandidate.connectionChoices;
    delete legacyCandidate.managedConnections;
    return computeHarnessRevision(legacyCandidate) === harnessRevision;
  });
  if (!matches) {
    throw new Error('Runtime plan harnessRevision does not match its harness policy.');
  }
  return parsed;
}

function compileConnectionAuthorizations(
  options: readonly PersonalConnectionAuthorizationOption[] | undefined,
): RuntimePlanConnectionAuthorizationV2[] {
  return (options ?? []).map((option) => ({
    providerId: option.providerId,
    templateAccountId: option.templateAccountId,
    accounts: option.accounts.flatMap((account) => account.lifecycle === 'revoked'
      ? []
      : [{
          id: account.id,
          label: account.label,
          ...(account.purpose ? { purpose: account.purpose } : {}),
          lifecycle: account.lifecycle,
        }]),
  })).sort(compareBy('providerId'));
}

/** A test run's conversation: Slack IDs are upper case, so `test_` names no real one. */
const TEST_RUN_CHANNEL = /^test_[a-z2-7]{26}$/;

/** What a V5 plan may not carry, so it can mount nothing that writes, posts or reaches Slack. */
const TEST_RUN_FORBIDDEN: ReadonlyArray<readonly [string, (plan: RuntimePlanV2) => unknown]> = [
  ['a Slack conversation', ({ conversation }) => !TEST_RUN_CHANNEL.test(conversation.channelId) || conversation.guest],
  ['a file destination thread', ({ artifactDestination }) => artifactDestination.threadTs],
  ['an unknown caller', ({ actorMembershipId }) => !actorMembershipId],
  ['a front desk', ({ frontDesk }) => frontDesk],
  ['handoff context', ({ handoffContext }) => handoffContext],
  // Repositories and a coding workspace are read-only on a test run (runtimePlanRepositoryAccess).
  // Website logins need a browser, so they are refused with it.
  ['a browser', ({ browserCapability }) => browserCapability],
  ['an image model', ({ imageCapability }) => imageCapability?.filled],
  ['connection selections', ({ connectionSelections }) => connectionSelections],
  ['connection authorizations', ({ connectionAuthorizations }) => connectionAuthorizations?.length],
  ['connection choices', ({ connectionChoices }) => connectionChoices?.length],
  // Parsing sees only what is listed; the test run compile and every call check that it is a read (mcpToolDeclaredRead).
  ['an MCP tool not listed as a read', ({ mcpConnections }) => mcpConnections.some(({ allowedTools, readOnlyTools }) =>
    allowedTools.some((tool) => !readOnlyTools?.includes(tool)))],
  // A write the service checks without making runs in a test run only as that check (practiceUse).
  ['a connector capability that writes without a check', ({ managedConnections }) => managedConnections?.some(({ allowedCapabilities }) =>
    allowedCapabilities.some((id) => practiceUse(MANAGED_CONNECTOR_CATALOG.capability(id)) === undefined))],
];

function assertTestRunPlan(plan: RuntimePlanV2): void {
  for (const [what, carries] of TEST_RUN_FORBIDDEN) {
    if (carries(plan)) throw new Error(`Runtime plan V5 cannot carry ${what}.`);
  }
}

const TEAM_RECONNECT_LIMIT = 64;
const TEAM_RECONNECT_PROVIDER_ID_MAX = 128;
const TEAM_RECONNECT_LABEL_MAX = 240;
const RECONNECT_REASON_MAX = 400;

/**
 * Freeze a bounded, sorted, de-duplicated list. Labels and reasons are
 * clipped rather than rejected: a notice must never fail the turn it explains.
 */
function compileTeamReconnects(
  connections: readonly TeamConnectionNeedingReconnect[] | undefined,
): RuntimePlanTeamReconnectV1[] {
  const byKey = new Map<string, RuntimePlanTeamReconnectV1>();
  for (const { providerId, label, reason } of connections ?? []) {
    const entry = {
      providerId: providerId.slice(0, TEAM_RECONNECT_PROVIDER_ID_MAX),
      label: label.slice(0, TEAM_RECONNECT_LABEL_MAX),
      ...(reason ? { reason: reason.slice(0, RECONNECT_REASON_MAX) } : {}),
    };
    if (entry.providerId && entry.label) byKey.set(`${entry.providerId}\n${entry.label}`, entry);
  }
  return [...byKey.values()]
    .sort((left, right) =>
      left.providerId.localeCompare(right.providerId) || left.label.localeCompare(right.label))
    .slice(0, TEAM_RECONNECT_LIMIT);
}

function compileSkills(skills: readonly SkillConfig[] | undefined): RuntimePlanSkillV2[] {
  const byName = new Map<string, RuntimePlanSkillV2>();
  for (const skill of skills ?? []) {
    if (!skill.enabled) continue;
    byName.set(skill.name, {
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
    });
  }
  return [...byName.values()].sort(compareBy('name'));
}

export function compileMcpConnections(
  connections: readonly McpConnectionConfig[] | undefined,
): RuntimePlanMcpConnectionV2[] {
  return (connections ?? [])
    .filter(
      (connection) =>
        connection.enabled &&
        connection.lifecycleStatus === 'ready' &&
        connection.allowedTools.length > 0 &&
        sendableByThisBuild(connection),
    )
    .map((connection) => ({
      id: connection.id,
      ...(connection.credentialRef ? { credentialRef: connection.credentialRef } : {}),
      displayName: connection.displayName,
      ...(connection.presetId ? { presetId: connection.presetId } : {}),
      readOnlyTools: sortedUnique(connection.allowedTools.filter((tool) => mcpToolEffect(connection, tool) === true)),
      writeTools: sortedUnique(connection.allowedTools.filter((tool) => mcpToolEffect(connection, tool) === false)),
      ...(connection.toolPolicies ? { toolArgumentConstraints: parseMcpArgumentConstraints(Object.fromEntries(
        constrainableMcpTools(connection)
          .filter((tool) => connection.toolPolicies?.[tool]?.argumentConstraints)
          .map((tool) => [tool, connection.toolPolicies![tool]!.argumentConstraints!])), connection.allowedTools) } : {}),
      url: connection.url,
      transport: connection.transport,
      authMode: connection.authMode,
      ...(connection.oauthScope ? { oauthScope: connection.oauthScope } : {}),
      ...(connection.oauthAttemptId ? { oauthAttemptId: connection.oauthAttemptId } : {}),
      headerNames: sortedUnique(connection.headerNames.map((name) => name.toLowerCase())),
      allowedTools: sortedUnique(connection.allowedTools),
      // Current Chickpea policy degrades unavailable profile MCP servers.
      optional: true,
      ...(connection.guide ? { guide: connection.guide } : {}),
    }))
    .sort(compareBy('id'));
}

/**
 * The granted tools whose restrictions the model is told. A Meta tool the
 * reviewed contract no longer admits never mounts, so the text leaves it out.
 */
function constrainableMcpTools(connection: McpConnectionConfig): string[] {
  return isMetaAdsMcpConnection(connection) ? metaAdsRuntimeAllowedTools(connection) : connection.allowedTools;
}

export function compileApiConnections(
  connections: readonly ApiConnectionConfig[] | undefined,
): RuntimePlanApiConnectionV2[] {
  return (connections ?? [])
    .filter(
      (connection) =>
        connection.enabled &&
        (connection.lifecycleStatus === undefined || connection.lifecycleStatus === 'ready') &&
        sendableByThisBuild(connection),
    )
    .map((connection) => ({
      id: connection.id,
      ...(connection.credentialRef ? { credentialRef: connection.credentialRef } : {}),
      ...(connection.displayName ? { displayName: connection.displayName } : {}),
      allowedHosts: sortedUnique(connection.allowedHosts.map((host) => host.toLowerCase())),
      pathPrefixes: sortedUnique(connection.pathPrefixes),
      allowedMethods: sortedUnique(connection.allowedMethods.map((method) => method.toUpperCase())),
      headerName: connection.headerName.toLowerCase(),
      ...(connection.presetId ? { presetId: connection.presetId } : {}),
      ...(connection.headerValuePrefix ? { headerValuePrefix: connection.headerValuePrefix } : {}),
      authMode: connection.authMode ?? 'credential',
      // The filter keeps out a custom sign-in this build doesn't send; one it sends carries its grant.
      ...(connection.oauthProvider ? { oauthProvider: connection.oauthProvider } : {}),
      ...(connection.oauthProvider === 'custom' ? { oauthGrant: connection.oauthGrant ?? 'authorization_code' } : {}),
      ...(connection.oauthScopes
        ? { oauthScopes: sortedUnique(connection.oauthScopes) }
        : {}),
      ...(connection.guide ? { guide: connection.guide } : {}),
    }))
    .sort(compareBy('id'));
}

export function compileManagedConnections(
  connections: ReturnType<typeof projectEffectiveManagedConnections>,
): RuntimePlanManagedConnectionV2[] {
  return connections
    .filter((connection) => connection.allowedCapabilities.length > 0)
    .map((connection) => ({
      id: connection.id,
      providerId: connection.providerId,
      adapterId: connection.adapterId,
      toolkit: connection.toolkit,
      allowedCapabilities: sortedUnique(connection.allowedCapabilities),
      ...(connection.resourceConstraints && Object.keys(connection.resourceConstraints).length > 0
        ? { resourceConstraints: sortResourceConstraints(connection.resourceConstraints) }
        : {}),
    }))
    .sort(compareBy('id'));
}

function compileRepositories(
  repositories: readonly RepositoryGrant[] | undefined,
): RuntimePlanRepositoryV2[] {
  return (repositories ?? [])
    .filter((repository) => repository.enabled)
    // Egress honors an all-repositories grant only in its canonical shape.
    .filter((repository) =>
      !repository.allRepos ||
      (repository.fullName === '' && GITHUB_OWNER_PATTERN.test(repository.accountLogin))
    )
    .map((repository) => ({
      id: repository.id,
      fullName: repository.fullName,
      ...(repository.allRepos
        ? { allRepos: true, accountLogin: repository.accountLogin }
        : {}),
    }))
    .sort(compareBy('id'));
}

/**
 * Join an Agent's enabled website-login grants with live login metadata.
 * Grants naming a deleted login drop out; output is sorted by login id and
 * carries no secret. Accepts undefined grants for Agents frozen before the
 * field existed.
 */
export function compileWebsiteLogins(
  grants: readonly WebsiteLoginGrant[] | undefined,
  logins: readonly WebsiteLogin[],
): RuntimePlanWebsiteLoginV1[] {
  const byId = new Map(logins.map((login) => [login.id, login]));
  const seen = new Set<string>();
  return (grants ?? []).flatMap((grant) => {
    if (!grant.enabled || seen.has(grant.loginId)) return [];
    const login = byId.get(grant.loginId);
    if (!login) return [];
    seen.add(grant.loginId);
    return [{
      id: login.id,
      host: login.host,
      label: login.label,
      level: grant.level === 'act' ? 'act' as const : 'check' as const,
      method: login.method,
      ...(login.username ? { username: login.username } : {}),
    }];
  }).sort(compareBy('id'));
}

function surfaceForTurn(turn: NormalizedSlackTurn): RuntimePlanSurface {
  return slackTurnSurface(turn) === 'direct' ? 'direct_message' : 'channel_thread';
}

/** A plan shape whose harness revision can be computed, admitted or current. */
type HarnessRevisionInput = Omit<AdmittedRuntimePlanData, 'harnessRevision'> & { harnessRevision?: string };

function computeHarnessRevision(plan: HarnessRevisionInput): string {
  return createHash('sha256')
    .update(canonicalJson({
      schemaVersion: plan.schemaVersion,
      continuityPolicy: plan.continuityPolicy,
      agentId: plan.agentId,
      ...(plan.installation ? { installation: plan.installation } : {}),
      ...(plan.actorMembershipId ? { actorMembershipId: plan.actorMembershipId } : {}),
      ...(plan.connectionAccountIds !== undefined
        ? { connectionAccountIds: plan.connectionAccountIds }
        : {}),
      ...(plan.connectionSelections !== undefined ? { connectionSelections: plan.connectionSelections } : {}),
      ...(plan.connectionAuthorizations !== undefined
        ? { connectionAuthorizations: plan.connectionAuthorizations }
        : {}),
      ...(plan.connectionChoices !== undefined
        ? { connectionChoices: plan.connectionChoices }
        : {}),
      ...(plan.teamReconnects ? { teamReconnects: plan.teamReconnects } : {}),
      ...(plan.personalReconnects ? { personalReconnects: plan.personalReconnects } : {}),
      ...(plan.frontDesk ? { frontDesk: plan.frontDesk } : {}),
      ...(plan.configurationRevision
        ? { configurationRevision: plan.configurationRevision }
        : {}),
      ...(plan.ownerIncarnation ? { ownerIncarnation: plan.ownerIncarnation } : {}),
      ...(plan.handoffContext?.length ? { handoffContext: plan.handoffContext } : {}),
      ...(plan.runtimeModel ? { runtimeModel: plan.runtimeModel } : {}),
      ...(plan.runtimeModelRoute
        ? { runtimeModelRoute: frozenRuntimeModelRouteIdentity(plan.runtimeModelRoute) }
        : {}),
      model: plan.model,
      ...(plan.effort ? { effort: plan.effort } : {}),
      ...(plan.imageCapability ? { imageCapability: plan.imageCapability } : {}),
      ...(plan.browserCapability ? { browserCapability: plan.browserCapability } : {}),
      ...(plan.webSearch ? { webSearch: plan.webSearch } : {}),
      // Hashed because the plan is the instance's immutable initial data: a
      // changed coding model must reach a new incarnation, not a stale one.
      ...(plan.codingWorkspace ? { codingWorkspace: plan.codingWorkspace } : {}),
      ...(plan.websiteLogins ? { websiteLogins: plan.websiteLogins } : {}),
      ...(plan.modelAttribution ? { modelAttribution: plan.modelAttribution } : {}),
      ...(plan.toolSelections ? { toolSelections: plan.toolSelections } : {}),
      ...(plan.modelRoute ? { modelRoute: plan.modelRoute } : {}),
      ...(plan.modelCredential ? { modelCredential: plan.modelCredential } : {}),
      instructions: plan.instructions,
      memoryEpoch: plan.memoryEpoch,
      skills: plan.skills,
      mcpConnections: plan.mcpConnections,
      apiConnections: plan.apiConnections,
      ...(plan.managedConnections !== undefined
        ? { managedConnections: plan.managedConnections }
        : {}),
      repositories: plan.repositories,
      sandbox: plan.sandbox,
      artifactDestinationKind: plan.artifactDestination.kind,
    }))
    .digest('hex');
}

function compileFrontDesk(frontDesk: RuntimePlanFrontDeskV1): RuntimePlanFrontDeskV1 {
  return {
    agents: frontDesk.agents.map(({ id, name, handle, direct }) => ({
      id, name, ...(handle ? { handle } : {}), ...(direct ? { direct: true as const } : {}),
    })),
    ...(frontDesk.choices ? { choices: true as const } : {}),
  };
}

function parseFrontDesk(value: unknown): RuntimePlanFrontDeskV1 {
  const record = exactRecord(value, 'frontDesk', ['agents', 'choices'], ['choices']);
  if (record.choices !== undefined && record.choices !== true) {
    throw new Error('Runtime plan frontDesk.choices must be true when present.');
  }
  const agents = arrayOf(record.agents, 'frontDesk.agents', (entry) => {
    const agent = exactRecord(entry, 'frontDesk agent', ['id', 'name', 'handle', 'direct'], ['handle', 'direct']);
    if (agent.direct !== undefined && agent.direct !== true) {
      throw new Error('Runtime plan frontDesk agent direct must be true when present.');
    }
    return {
      id: boundedString(agent.id, 'frontDesk agent id', 1, 128),
      name: boundedString(agent.name, 'frontDesk agent name', 1, 200),
      ...(agent.handle === undefined ? {} : { handle: boundedString(agent.handle, 'frontDesk agent handle', 1, 80) }),
      ...(agent.direct === true ? { direct: true as const } : {}),
    };
  }, FRONT_DESK_MAX_AGENTS);
  if (agents.length === 0 || new Set(agents.map(({ id }) => id)).size !== agents.length) {
    throw new Error('Runtime plan frontDesk agents must be present and unique.');
  }
  return { agents, ...(record.choices === true ? { choices: true as const } : {}) };
}

function parseImageCapability(value: unknown): RuntimePlanImageCapabilityV3 {
  const record = exactRecord(value, 'imageCapability', [
    'role',
    'filled',
    'acceptsImageInput',
    'maxOutputsPerCall',
    'supportsOutputControls',
  ], ['maxOutputsPerCall', 'supportsOutputControls']);
  const role = oneOf(record.role, 'imageCapability.role', ['image'] as const);
  const filled = booleanField(record.filled, 'imageCapability.filled');
  const acceptsImageInput = booleanField(
    record.acceptsImageInput,
    'imageCapability.acceptsImageInput',
  );
  // An empty role can declare no input capability: the tool is not mounted at
  // all, so a plan claiming otherwise is malformed rather than merely unused.
  if (acceptsImageInput && !filled) {
    throw new Error('Runtime plan imageCapability cannot accept image input while unfilled.');
  }
  const maxOutputsPerCall = record.maxOutputsPerCall;
  if (maxOutputsPerCall !== undefined &&
      (!filled || typeof maxOutputsPerCall !== 'number' || !Number.isInteger(maxOutputsPerCall) ||
        maxOutputsPerCall < 1 || maxOutputsPerCall > 4)) {
    throw new Error('Runtime plan imageCapability.maxOutputsPerCall is invalid.');
  }
  const supportsOutputControls = record.supportsOutputControls;
  if (supportsOutputControls !== undefined && (!filled || typeof supportsOutputControls !== 'boolean')) {
    throw new Error('Runtime plan imageCapability.supportsOutputControls is invalid.');
  }
  return { role, filled, acceptsImageInput,
    ...(maxOutputsPerCall === undefined ? {} : { maxOutputsPerCall }),
    ...(supportsOutputControls === undefined ? {} : { supportsOutputControls }) };
}

function parseCodingWorkspace(value: unknown): RuntimePlanCodingWorkspaceV1 {
  const record = exactRecord(value, 'codingWorkspace', ['available', 'codingModel'], ['codingModel']);
  if (record.available !== true) {
    throw new Error('Runtime plan codingWorkspace.available must be true.');
  }
  return {
    available: true,
    ...(record.codingModel === undefined ? {} : { codingModel: parseCodingModel(record.codingModel) }),
  };
}

function parseCodingModel(value: unknown): RuntimePlanCodingModelV1 {
  const record = exactRecord(
    value,
    'codingWorkspace.codingModel',
    ['model', 'runtimeModel', 'runtimeModelRoute', 'effort', 'attribution', 'modelCredential', 'modelUnavailable'],
    ['runtimeModelRoute', 'effort', 'modelCredential', 'modelUnavailable'],
  );
  const { model, runtimeModel, runtimeModelRoute, effort } = parseCodingModelRoute(record);
  const attributionRecord = exactRecord(
    record.attribution,
    'codingModel.attribution',
    ['role', 'source', 'providerId', 'fallback'],
  );
  const source = oneOf(attributionRecord.source, 'codingModel.attribution.source', [
    'pinned',
    'workspace_default',
    'agent_model',
  ] as const);
  const fallback = booleanField(attributionRecord.fallback, 'codingModel.attribution.fallback');
  // Only the Agent's own model can stand in for a role that failed.
  if (fallback && source !== 'agent_model') {
    throw new Error('Runtime plan codingModel fallback must use the Agent model.');
  }
  if (record.modelUnavailable !== undefined && record.modelUnavailable !== true) {
    throw new Error('Invalid coding model availability.');
  }
  return {
    ...(record.modelUnavailable ? { modelUnavailable: true } : {}),
    model,
    runtimeModel,
    ...(runtimeModelRoute ? { runtimeModelRoute } : {}),
    ...(effort ? { effort } : {}),
    attribution: {
      role: oneOf(attributionRecord.role, 'codingModel.attribution.role', ['coding'] as const),
      source,
      providerId: boundedString(attributionRecord.providerId, 'codingModel.attribution.providerId', 1, 128),
      fallback,
    },
    ...(record.modelCredential === undefined
      ? {}
      : { modelCredential: parseRuntimePlanModelCredential(record.modelCredential) }),
  };
}

/** The model half of a frozen coding model, as a coding worker's binding carries it. */
export function parseRuntimePlanCodingModelRoute(
  value: unknown,
): Pick<RuntimePlanCodingModelV1, 'model' | 'runtimeModel' | 'runtimeModelRoute' | 'effort'> {
  const record = exactRecord(
    value,
    'codingModel',
    ['model', 'runtimeModel', 'runtimeModelRoute', 'effort'],
    ['runtimeModelRoute', 'effort'],
  );
  const { model, runtimeModel, runtimeModelRoute, effort } = parseCodingModelRoute(record);
  return {
    model,
    runtimeModel,
    ...(runtimeModelRoute ? { runtimeModelRoute } : {}),
    ...(effort ? { effort } : {}),
  };
}

function parseCodingModelRoute(record: Record<string, unknown>) {
  const model = boundedString(record.model, 'codingModel.model', 3, 240);
  const runtimeModel = boundedString(record.runtimeModel, 'codingModel.runtimeModel', 3, 240);
  const runtimeModelRoute = record.runtimeModelRoute === undefined
    ? undefined
    : parseFrozenRuntimeModelRoute(record.runtimeModelRoute);
  validateFrozenRuntimeModelRoute(model, runtimeModel, runtimeModelRoute);
  const effort = record.effort === undefined ? undefined : modelEffort(record.effort, 'codingModel.effort');
  return { model, runtimeModel, runtimeModelRoute, effort };
}

function parseWebsiteLogin(value: unknown, index: number): RuntimePlanWebsiteLoginV1 {
  const label = `websiteLogins[${index}]`;
  const record = exactRecord(
    value,
    label,
    ['id', 'host', 'label', 'level', 'method', 'username'],
    ['username'],
  );
  const id = boundedString(record.id, `${label}.id`, 1, 64);
  if (!/^wl_[a-f0-9]{32}$/.test(id)) throw new Error(`Runtime plan ${label}.id is invalid.`);
  return {
    id,
    host: boundedString(record.host, `${label}.host`, 1, 260),
    label: boundedString(record.label, `${label}.label`, 1, 80),
    level: oneOf(record.level, `${label}.level`, ['check', 'act'] as const),
    method: oneOf(record.method, `${label}.method`, ['credentials', 'handoff'] as const),
    ...(record.username === undefined
      ? {}
      : { username: boundedString(record.username, `${label}.username`, 1, 320) }),
  };
}

function parseBrowserCapability(value: unknown): RuntimePlanBrowserCapabilityV1 {
  const record = exactRecord(value, 'browserCapability', ['provider']);
  return { provider: oneOf(record.provider, 'browserCapability.provider', ['browserbase'] as const) };
}

function parseHandoffContext(value: unknown): SlackPublicHandoffMessage[] {
  const messages = arrayOf(value, 'handoffContext', (candidate) => {
    const record = exactRecord(candidate, 'handoff context message', [
      'messageTs',
      'role',
      'text',
      'agentId',
    ], ['agentId']);
    const role = oneOf(record.role, 'handoff context role', ['human', 'agent', 'app'] as const);
    const agentId = record.agentId === undefined
      ? undefined
      : boundedString(record.agentId, 'handoff context agentId', 1, 128);
    if ((role === 'agent') !== Boolean(agentId)) {
      throw new Error('Handoff Agent messages require exactly one Agent identity.');
    }
    return {
      messageTs: boundedString(record.messageTs, 'handoff context messageTs', 1, 64),
      role,
      text: boundedString(record.text, 'handoff context text', 1, MAX_SLACK_PUBLIC_HANDOFF_CHARS),
      ...(agentId ? { agentId } : {}),
    };
  }, MAX_SLACK_PUBLIC_HANDOFF_MESSAGES);
  const total = messages.reduce((sum, message) => sum + message.text.length, 0);
  if (total > MAX_SLACK_PUBLIC_HANDOFF_CHARS) {
    throw new Error('Handoff context exceeds its character limit.');
  }
  return messages;
}

function parseConnectionAuthorization(value: unknown): RuntimePlanConnectionAuthorizationV2 {
  const record = exactRecord(value, 'connection authorization', [
    'providerId',
    'templateAccountId',
    'accounts',
  ]);
  return {
    providerId: boundedString(record.providerId, 'connection authorization providerId', 1, 128),
    templateAccountId: boundedString(
      record.templateAccountId,
      'connection authorization templateAccountId',
      1,
      160,
    ),
    accounts: arrayOf(record.accounts, 'connection authorization accounts', (candidate) => {
      const account = exactRecord(candidate, 'connection authorization account', [
        'id',
        'label',
        'purpose',
        'lifecycle',
      ], ['purpose']);
      return {
        id: boundedString(account.id, 'connection authorization account id', 1, 160),
        label: boundedString(account.label, 'connection authorization account label', 1, 120),
        ...(account.purpose === undefined
          ? {}
          : { purpose: boundedString(account.purpose, 'connection authorization account purpose', 1, 500) }),
        lifecycle: oneOf(account.lifecycle, 'connection authorization account lifecycle', [
          'pending',
          'ready',
          'needs_attention',
        ] as const),
      };
    }, 32),
  };
}

function parseReconnect(value: unknown, kind = 'team'): RuntimePlanTeamReconnectV1 {
  const record = exactRecord(value, `${kind} reconnect`, ['providerId', 'label', 'reason'], ['reason']);
  return {
    providerId: boundedString(record.providerId, `${kind} reconnect providerId`, 1, TEAM_RECONNECT_PROVIDER_ID_MAX),
    label: boundedString(record.label, `${kind} reconnect label`, 1, TEAM_RECONNECT_LABEL_MAX),
    ...(record.reason === undefined
      ? {}
      : { reason: boundedString(record.reason, `${kind} reconnect reason`, 1, RECONNECT_REASON_MAX) }),
  };
}

function parseConnectionChoice(value: unknown): RuntimePlanConnectionChoiceV2 {
  const record = exactRecord(value, 'connection choice', ['providerId', 'choices', 'previousAccountUnavailable'], ['previousAccountUnavailable']);
  if (record.previousAccountUnavailable !== undefined && record.previousAccountUnavailable !== true) {
    throw new Error('Connection choice availability is invalid.');
  }
  return {
    providerId: boundedString(record.providerId, 'connection choice providerId', 1, 128),
    ...(record.previousAccountUnavailable === true ? { previousAccountUnavailable: true } : {}),
    choices: arrayOf(record.choices, 'connection choices', (candidate) => {
      const choice = exactRecord(candidate, 'connection choice account', [
        'label',
        'purpose',
        'scope',
      ], ['purpose']);
      return {
        label: boundedString(choice.label, 'connection choice label', 1, 120),
        ...(choice.purpose === undefined
          ? {}
          : { purpose: boundedString(choice.purpose, 'connection choice purpose', 1, 500) }),
        scope: oneOf(choice.scope, 'connection choice scope', ['team', 'personal'] as const),
      };
    }, 32),
  };
}

function parseConfigurationRevision(
  value: unknown,
): NonNullable<RuntimePlanV2['configurationRevision']> {
  const record = exactRecord(value, 'configurationRevision', ['agent', 'channel'], ['channel']);
  return {
    agent: positiveInteger(record.agent, 'configurationRevision.agent'),
    ...(record.channel === undefined
      ? {}
      : { channel: positiveInteger(record.channel, 'configurationRevision.channel') }),
  };
}

function parseModelAttribution(value: unknown): AgentModelAttribution {
  const record = exactRecord(value, 'modelAttribution', [
    'source',
    'providerId',
    'workspaceDefaultRevision',
    'catalogRevision',
  ], ['workspaceDefaultRevision', 'catalogRevision']);
  const source = oneOf(record.source, 'modelAttribution.source', [
    'workspace_default',
    'pinned',
    'legacy_environment',
  ] as const);
  const workspaceDefaultRevision = record.workspaceDefaultRevision === undefined
    ? undefined
    : positiveInteger(record.workspaceDefaultRevision, 'modelAttribution.workspaceDefaultRevision');
  if (source === 'workspace_default' && !workspaceDefaultRevision) {
    throw new Error('Workspace-default model attribution requires its revision.');
  }
  if (source !== 'workspace_default' && workspaceDefaultRevision) {
    throw new Error('Only Workspace-default model attribution may carry its revision.');
  }
  return {
    source,
    providerId: boundedString(record.providerId, 'modelAttribution.providerId', 1, 128),
    ...(workspaceDefaultRevision ? { workspaceDefaultRevision } : {}),
    ...(record.catalogRevision === undefined
      ? {}
      : { catalogRevision: boundedString(record.catalogRevision, 'modelAttribution.catalogRevision', 1, 128) }),
  };
}

export function frozenModelCredential(
  credential: Pick<ModelCredentialAttribution, 'credentialRefId' | 'version' | 'providerId'>,
): RuntimePlanModelCredentialV3 {
  return {
    credentialRefId: credential.credentialRefId,
    version: credential.version,
    providerId: credential.providerId,
    ...(credentialFundingSource(credential) === 'platform' ? { fundingSource: 'platform' as const } : {}),
  };
}

/** A frozen credential epoch: reference, version and provider, never a value. */
export function parseRuntimePlanModelCredential(value: unknown): RuntimePlanModelCredentialV3 {
  const record = exactRecord(value, 'modelCredential', [
    'credentialRefId',
    'version',
    'providerId',
    'fundingSource',
  ], ['fundingSource']);
  const credential = frozenModelCredential({
    credentialRefId: boundedString(record.credentialRefId, 'modelCredential.credentialRefId', 1, 256),
    version: positiveInteger(record.version, 'modelCredential.version'),
    providerId: boundedString(record.providerId, 'modelCredential.providerId', 1, 128),
  });
  const fundingSource = record.fundingSource === undefined
    ? 'customer'
    : oneOf(record.fundingSource, 'modelCredential.fundingSource', ['customer', 'platform'] as const);
  if (fundingSource !== (credential.fundingSource ?? 'customer')) {
    throw new Error('Runtime plan modelCredential.fundingSource does not match its credential reference.');
  }
  return credential;
}

function parseFrozenRuntimeModelRoute(value: unknown): FrozenRuntimeModelRoute {
  const source = (value as { source?: unknown } | null)?.source;
  if (source === 'chatgpt_plan') {
    exactRecord(value, 'runtimeModelRoute', ['source']);
    return { source };
  }
  if (source === 'native_engine') {
    const { engine } = exactRecord(value, 'runtimeModelRoute', ['source', 'engine']);
    return { source, engine: oneOf(engine, 'runtimeModelRoute.engine', engines) };
  }
  if (source === 'openrouter_live_catalog') {
    return parseFrozenOpenRouterLiveModelRoute(value);
  }
  const record = exactRecord(value, 'runtimeModelRoute', [
    'source',
    'revision',
    'sha256',
    'lane',
    'profile',
    'displayName',
    'contextWindow',
    'maxTokens',
  ], ['displayName', 'contextWindow', 'maxTokens']);
  if (record.source !== 'hosted_catalog') {
    throw new Error('runtimeModelRoute.source is invalid.');
  }
  const sha256 = boundedString(record.sha256, 'runtimeModelRoute.sha256', 64, 64);
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('runtimeModelRoute.sha256 is invalid.');
  }
  const lane = oneOf(record.lane, 'runtimeModelRoute.lane', [
    'anthropic_api_key',
    'openai_api_key',
    'openai_subscription',
  ] as const);
  const profile = boundedString(record.profile, 'runtimeModelRoute.profile', 1, 96);
  if (!isCompiledModelProfileId(profile)) {
    throw new Error('runtimeModelRoute.profile is invalid.');
  }
  return {
    source: 'hosted_catalog',
    revision: positiveInteger(record.revision, 'runtimeModelRoute.revision'),
    sha256,
    lane,
    profile,
    ...(record.displayName === undefined
      ? {}
      : { displayName: boundedString(record.displayName, 'runtimeModelRoute.displayName', 1, 160) }),
    ...(record.contextWindow === undefined
      ? {}
      : { contextWindow: positiveInteger(record.contextWindow, 'runtimeModelRoute.contextWindow') }),
    ...(record.maxTokens === undefined
      ? {}
      : { maxTokens: positiveInteger(record.maxTokens, 'runtimeModelRoute.maxTokens') }),
  };
}

function parseFrozenOpenRouterLiveModelRoute(value: unknown): FrozenOpenRouterLiveModelRoute {
  const record = exactRecord(value, 'runtimeModelRoute', [
    'source',
    'displayName',
    'contextWindow',
    'maxTokens',
    'reasoning',
    'input',
    'cost',
    'efforts',
  ], ['efforts']);
  if (!Array.isArray(record.input) || record.input.length < 1 || record.input.length > 2) {
    throw new Error('Runtime plan runtimeModelRoute.input is invalid.');
  }
  const input = record.input.map((modality, index) =>
    oneOf(modality, `runtimeModelRoute.input[${index}]`, ['text', 'image'] as const));
  if (new Set(input).size !== input.length) {
    throw new Error('Runtime plan runtimeModelRoute.input is invalid.');
  }
  const cost = exactRecord(record.cost, 'runtimeModelRoute.cost', [
    'input',
    'output',
    'cacheRead',
    'cacheWrite',
  ]);
  const efforts = record.efforts === undefined
    ? undefined
    : arrayOf(
      record.efforts,
      'runtimeModelRoute.efforts',
      (effort, index) => modelEffort(effort, `runtimeModelRoute.efforts[${index}]`),
      MODEL_EFFORTS.length,
    );
  if (efforts && (efforts.length === 0 || new Set(efforts).size !== efforts.length)) {
    throw new Error('Runtime plan runtimeModelRoute.efforts is invalid.');
  }
  return {
    source: 'openrouter_live_catalog',
    displayName: boundedString(record.displayName, 'runtimeModelRoute.displayName', 1, 160),
    contextWindow: positiveInteger(record.contextWindow, 'runtimeModelRoute.contextWindow'),
    maxTokens: positiveInteger(record.maxTokens, 'runtimeModelRoute.maxTokens'),
    reasoning: booleanField(record.reasoning, 'runtimeModelRoute.reasoning'),
    input,
    cost: {
      input: finiteNumber(cost.input, 'runtimeModelRoute.cost.input'),
      output: finiteNumber(cost.output, 'runtimeModelRoute.cost.output'),
      cacheRead: finiteNumber(cost.cacheRead, 'runtimeModelRoute.cost.cacheRead'),
      cacheWrite: finiteNumber(cost.cacheWrite, 'runtimeModelRoute.cost.cacheWrite'),
    },
    ...(efforts ? { efforts } : {}),
  };
}

function modelEffort(value: unknown, label: string): ModelEffort {
  if (!isModelEffort(value)) throw new Error(`Runtime plan ${label} is invalid.`);
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Runtime plan ${label} must be a finite number.`);
  }
  return value;
}

function requireFrozenModel(assignment: ResolvedAssignment): string {
  if (!assignment.model) {
    throw new Error('Runtime plan compilation requires a frozen model.');
  }
  return assignment.model;
}

function frozenModelAttribution(assignment: ResolvedAssignment): AgentModelAttribution {
  if (assignment.modelAttribution) return assignment.modelAttribution;
  // Compatibility for a pre-V3 persisted TurnJob whose assignment predates
  // source attribution. The already-frozen model remains authoritative; a
  // retry must not re-run current Workspace policy to guess its old source.
  const model = requireFrozenModel(assignment);
  const separator = model.indexOf('/');
  return {
    source: 'legacy_environment',
    providerId: separator > 0 ? model.slice(0, separator) : model,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function parseSkill(value: unknown, index: number): RuntimePlanSkillV2 {
  const record = exactRecord(value, `skills[${index}]`, ['name', 'description', 'instructions']);
  return {
    name: boundedString(record.name, `skills[${index}].name`, 1, 64),
    description: boundedString(record.description, `skills[${index}].description`, 1, 1_000),
    instructions: boundedString(record.instructions, `skills[${index}].instructions`, 1, 100_000),
  };
}

function parseMcpArgumentConstraints(value: unknown, allowedTools: string[]): Record<string, Record<string, string[]>> {
  const record = exactRecord(value, 'MCP argument constraints', allowedTools, allowedTools);
  return Object.fromEntries(Object.entries(record).map(([tool, fields]) => {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length > 32) {
      throw new Error('Invalid MCP argument constraints.');
    }
    return [tool, Object.fromEntries(Object.entries(fields).map(([key, values]) => [
      boundedString(key, 'MCP argument name', 1, 120),
      sortedUniqueStringArray(values, 'MCP argument values', 120),
    ]))];
  }));
}

function parseMcpConnection(value: unknown, index: number): RuntimePlanMcpConnectionV2 {
  const label = `mcpConnections[${index}]`;
  const record = exactRecord(value, label, [
    'id',
    'credentialRef',
    'presetId',
    'displayName',
    'readOnlyTools',
    'writeTools',
    'toolArgumentConstraints',
    'oauthScope',
    'oauthAttemptId',
    'url',
    'transport',
    'authMode',
    'headerNames',
    'allowedTools',
    'optional',
    'guide',
  ], ['credentialRef', 'presetId', 'displayName', 'readOnlyTools', 'writeTools', 'toolArgumentConstraints', 'oauthScope', 'oauthAttemptId', 'guide']);
  if (record.optional !== true && record.optional !== false) {
    throw new Error(`Runtime plan ${label}.optional must be boolean.`);
  }
  const allowedTools = sortedUniqueStringArray(record.allowedTools, `${label}.allowedTools`, 256);
  const readOnlyTools = record.readOnlyTools === undefined ? undefined
    : sortedUniqueStringArray(record.readOnlyTools, `${label}.readOnlyTools`, 256);
  const writeTools = record.writeTools === undefined ? undefined
    : sortedUniqueStringArray(record.writeTools, `${label}.writeTools`, 256);
  if ([...(readOnlyTools ?? []), ...(writeTools ?? [])].some((tool) => !allowedTools.includes(tool)) ||
      readOnlyTools?.some((tool) => writeTools?.includes(tool))) {
    throw new Error(`Runtime plan ${label} has invalid tool effect declarations.`);
  }
  return {
    id: boundedString(record.id, `${label}.id`, 1, 120),
    ...(record.credentialRef !== undefined
      ? { credentialRef: boundedString(record.credentialRef, `${label}.credentialRef`, 1, 96) } : {}),
    ...(record.presetId !== undefined
      ? { presetId: boundedString(record.presetId, `${label}.presetId`, 1, 128) } : {}),
    ...(record.displayName !== undefined
      ? { displayName: boundedString(record.displayName, `${label}.displayName`, 1, 240) } : {}),
    ...(readOnlyTools !== undefined ? { readOnlyTools } : {}),
    ...(writeTools !== undefined ? { writeTools } : {}),
    ...(record.toolArgumentConstraints !== undefined
      ? { toolArgumentConstraints: parseMcpArgumentConstraints(record.toolArgumentConstraints, allowedTools) } : {}),
    ...(record.oauthScope !== undefined
      ? { oauthScope: boundedString(record.oauthScope, `${label}.oauthScope`, 1, 4096) } : {}),
    ...(record.oauthAttemptId !== undefined
      ? { oauthAttemptId: boundedString(record.oauthAttemptId, `${label}.oauthAttemptId`, 1, 192) } : {}),
    url: httpsUrl(record.url, `${label}.url`),
    transport: oneOf(
      record.transport,
      `${label}.transport`,
      ['streamable-http', 'sse'] as const,
    ),
    authMode: oneOf(
      record.authMode,
      `${label}.authMode`,
      ['none', 'bearer', 'oauth'] as const,
    ),
    headerNames: sortedUniqueStringArray(record.headerNames, `${label}.headerNames`, 64),
    allowedTools,
    optional: record.optional,
    ...(record.guide === undefined
      ? {} : { guide: boundedString(record.guide, `${label}.guide`, 1, CONNECTION_GUIDE_MAX_LENGTH) }),
  };
}

/**
 * A later build's plan may hold a custom sign-in this build doesn't send, by
 * a grant it doesn't know: the turn runs without it.
 */
function parseApiConnection(value: unknown, index: number): RuntimePlanApiConnectionV2 | undefined {
  if (isRecord(value) && value.oauthProvider === 'custom' &&
      value.oauthGrant !== 'client_credentials' && value.oauthGrant !== 'authorization_code') return undefined;
  const label = `apiConnections[${index}]`;
  const record = exactRecord(value, label, [
    'id',
    'credentialRef',
    'allowedHosts',
    'pathPrefixes',
    'allowedMethods',
    'headerName',
    'headerValuePrefix',
    'authMode',
    'oauthProvider',
    'oauthGrant',
    'oauthScopes',
    'presetId',
    'displayName',
    'guide',
  ], ['credentialRef', 'headerValuePrefix', 'oauthProvider', 'oauthGrant', 'oauthScopes', 'presetId', 'displayName', 'guide']);
  const authMode = oneOf(
    record.authMode,
    `${label}.authMode`,
    ['credential', 'oauth'] as const,
  );
  const oauthProvider = record.oauthProvider === undefined
    ? undefined
    : oneOf(record.oauthProvider, `${label}.oauthProvider`, ['google', 'custom'] as const);
  const oauthGrant = record.oauthGrant === undefined
    ? undefined
    : oneOf(record.oauthGrant, `${label}.oauthGrant`, ['client_credentials', 'authorization_code'] as const);
  const oauthScopes = record.oauthScopes === undefined
    ? undefined
    : sortedUniqueStringArray(record.oauthScopes, `${label}.oauthScopes`, 128);
  // Google's scopes say what it reaches; a custom sign-in may ask for none, and only it has a grant.
  if (authMode === 'oauth' && (!oauthProvider || (oauthProvider === 'google' && !oauthScopes) ||
      (oauthProvider === 'custom') !== (oauthGrant !== undefined))) {
    throw new Error(`Runtime plan ${label} OAuth policy is incomplete.`);
  }
  if (authMode === 'credential' && (oauthProvider || oauthScopes || oauthGrant)) {
    throw new Error(`Runtime plan ${label} credential policy has OAuth fields.`);
  }
  return {
    id: boundedString(record.id, `${label}.id`, 1, 120),
    ...(record.credentialRef === undefined
      ? {} : { credentialRef: boundedString(record.credentialRef, `${label}.credentialRef`, 1, 96) }),
    ...(record.displayName === undefined ? {} : { displayName: boundedString(record.displayName, `${label}.displayName`, 1, 240) }),
    allowedHosts: sortedUniqueStringArray(record.allowedHosts, `${label}.allowedHosts`, 128),
    pathPrefixes: sortedUniqueStringArray(record.pathPrefixes, `${label}.pathPrefixes`, 128),
    allowedMethods: sortedUniqueStringArray(record.allowedMethods, `${label}.allowedMethods`, 16),
    headerName: boundedString(record.headerName, `${label}.headerName`, 1, 128).toLowerCase(),
    ...(record.headerValuePrefix === undefined
      ? {}
      : { headerValuePrefix: boundedString(record.headerValuePrefix, `${label}.headerValuePrefix`, 0, 200) }),
    authMode,
    ...(oauthProvider ? { oauthProvider } : {}),
    ...(oauthGrant ? { oauthGrant } : {}),
    ...(record.presetId === undefined ? {} : { presetId: boundedString(record.presetId, `${label}.presetId`, 1, 120) }),
    ...(oauthScopes ? { oauthScopes } : {}),
    ...(record.guide === undefined
      ? {} : { guide: boundedString(record.guide, `${label}.guide`, 1, CONNECTION_GUIDE_MAX_LENGTH) }),
  };
}

function parseManagedConnection(
  value: unknown,
  index: number,
): RuntimePlanManagedConnectionV2 {
  const label = `managedConnections[${index}]`;
  const record = exactRecord(value, label, [
    'id',
    'providerId',
    'adapterId',
    'toolkit',
    'allowedCapabilities',
    'resourceConstraints',
  ], ['resourceConstraints']);
  const allowedCapabilities = sortedUniqueStringArray(
    record.allowedCapabilities,
    `${label}.allowedCapabilities`,
    128,
  );
  if (allowedCapabilities.length === 0) {
    throw new Error(`Runtime plan ${label} must expose at least one capability.`);
  }
  return {
    id: boundedString(record.id, `${label}.id`, 1, 160),
    providerId: boundedString(record.providerId, `${label}.providerId`, 1, 128),
    adapterId: boundedString(record.adapterId, `${label}.adapterId`, 1, 128),
    toolkit: boundedString(record.toolkit, `${label}.toolkit`, 1, 128),
    allowedCapabilities,
    ...(record.resourceConstraints === undefined
      ? {}
      : {
          resourceConstraints: parseResourceConstraints(
            record.resourceConstraints,
            `${label}.resourceConstraints`,
          ),
        }),
  };
}

function parseResourceConstraints(
  value: unknown,
  label: string,
): ManagedBindingResourceConstraints {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Runtime plan ${label} must be an object.`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 32) {
    throw new Error(`Runtime plan ${label} has an invalid number of resource keys.`);
  }
  const parsed: ManagedBindingResourceConstraints = {};
  for (const [key, handles] of entries) {
    if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(key)) {
      throw new Error(`Runtime plan ${label} has an invalid resource key.`);
    }
    const normalized = sortedUniqueStringArray(handles, `${label}.${key}`, 256);
    if (normalized.length === 0 || normalized.some(
      (handle) => !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(handle),
    )) {
      throw new Error(`Runtime plan ${label}.${key} has an invalid resource handle.`);
    }
    parsed[key] = normalized;
  }
  return parsed;
}

function sortResourceConstraints(
  value: ManagedBindingResourceConstraints,
): ManagedBindingResourceConstraints {
  return Object.fromEntries(Object.keys(value).sort().map((key) => [
    key,
    sortedUnique(value[key] ?? []),
  ]));
}

/** One frozen repository declaration; a coding worker's binding carries the same shape. */
export function parseRepository(value: unknown, index: number): RuntimePlanRepositoryV2 {
  const label = `repositories[${index}]`;
  const record = exactRecord(
    value,
    label,
    ['id', 'fullName', 'allRepos', 'accountLogin'],
    ['allRepos', 'accountLogin'],
  );
  if (record.allRepos !== undefined && record.allRepos !== true) {
    throw new Error(`Runtime plan ${label}.allRepos must be true when present.`);
  }
  const id = boundedString(record.id, `${label}.id`, 1, 120);
  if (record.allRepos !== true) {
    if (record.accountLogin !== undefined) {
      throw new Error(`Runtime plan ${label}.accountLogin is only valid on an all-repositories grant.`);
    }
    return { id, fullName: boundedString(record.fullName, `${label}.fullName`, 1, 260) };
  }
  // Plans compiled before accountLogin existed kept the stored fullName verbatim.
  if (record.accountLogin === undefined) {
    return {
      id,
      fullName: boundedString(record.fullName, `${label}.fullName`, 1, 260),
      allRepos: true,
    };
  }
  // An all-repositories grant names its owner, never a repository.
  if (record.fullName !== '') {
    throw new Error(`Runtime plan ${label}.fullName must be empty on an all-repositories grant.`);
  }
  if (typeof record.accountLogin !== 'string' || !GITHUB_OWNER_PATTERN.test(record.accountLogin)) {
    throw new Error(`Runtime plan ${label}.accountLogin must be a GitHub owner login.`);
  }
  return { id, fullName: '', allRepos: true, accountLogin: record.accountLogin };
}

function exactRecord(
  value: unknown,
  label: string,
  allowed: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Runtime plan ${label} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`Runtime plan ${label} has unknown field ${key}.`);
    }
  }
  for (const key of allowed) {
    if (!optional.includes(key) && !(key in record)) {
      throw new Error(`Runtime plan ${label} is missing field ${key}.`);
    }
  }
  return record;
}

function arrayOf<T>(
  value: unknown,
  label: string,
  parse: (entry: unknown, index: number) => T,
  maximum: number,
): T[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error(`Runtime plan ${label} must be an array of at most ${maximum} entries.`);
  }
  return value.map(parse);
}

function boundedString(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): string {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) {
    throw new Error(`Runtime plan ${label} must be a string between ${minimum} and ${maximum} characters.`);
  }
  return value;
}

function slackIdentity(value: unknown, label: string): string {
  const parsed = boundedString(value, label, 2, 80);
  if (!/^[A-Za-z0-9_-]+$/.test(parsed)) {
    throw new Error(`Runtime plan ${label} is invalid.`);
  }
  return parsed;
}

function conversationThread(value: unknown, test: boolean): string {
  const parsed = boundedString(value, 'conversation.threadTs', 2, 80);
  if (test ? parsed !== 'test' : parsed !== 'dm' && !SLACK_TIMESTAMP.test(parsed)) {
    throw new Error('Runtime plan conversation.threadTs is invalid.');
  }
  return parsed;
}

const SLACK_TIMESTAMP = /^\d{1,20}\.\d{1,10}$/;

/** A persisted artifact thread must be a real Slack timestamp, never the `dm` session key. */
function artifactThread(value: unknown): string {
  const parsed = boundedString(value, 'artifactDestination.threadTs', 2, 80);
  if (!SLACK_TIMESTAMP.test(parsed)) {
    throw new Error('Runtime plan artifactDestination.threadTs is invalid.');
  }
  return parsed;
}

/**
 * Plans persisted before `artifactDestination.threadTs` existed. Interactive
 * plans may reuse their real conversation thread; a scheduled envelope must
 * not, because its conversation thread can be a synthetic due-time stamp.
 */
function legacyArtifactThread(
  conversationThreadTs: string,
  policy: RuntimePlanLegacyArtifactThread,
): string | undefined {
  if (policy === 'none') return undefined;
  return SLACK_TIMESTAMP.test(conversationThreadTs) ? conversationThreadTs : undefined;
}

function opaqueAgentId(value: unknown, label: string): string {
  const parsed = boundedString(value, label, 46, 46);
  if (!/^agent_[a-f0-9]{40}$/.test(parsed)) {
    throw new Error(`Runtime plan ${label} is invalid.`);
  }
  return parsed;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`Runtime plan ${label} must be a positive integer.`);
  }
  return Number(value);
}

function booleanField(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Runtime plan ${label} must be a boolean.`);
  }
  return value;
}

function sha256(value: unknown, label: string): string {
  const parsed = boundedString(value, label, 64, 64);
  if (!/^[a-f0-9]{64}$/.test(parsed)) {
    throw new Error(`Runtime plan ${label} must be a SHA-256 digest.`);
  }
  return parsed;
}

function oneOf<const T extends readonly string[]>(
  value: unknown,
  label: string,
  allowed: T,
): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`Runtime plan ${label} is invalid.`);
  }
  return value as T[number];
}

function httpsUrl(value: unknown, label: string): string {
  const parsed = boundedString(value, label, 8, 2_048);
  let url: URL;
  try {
    url = new URL(parsed);
  } catch {
    throw new Error(`Runtime plan ${label} is invalid.`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`Runtime plan ${label} must be a credential-free HTTPS URL.`);
  }
  return parsed;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function sortedUniqueStringArray(value: unknown, label: string, maximum: number): string[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error(`Runtime plan ${label} must be an array of at most ${maximum} strings.`);
  }
  const values = value.map((entry, index) => boundedString(entry, `${label}[${index}]`, 1, 2_048));
  return sortedUnique(values);
}

function compareBy<K extends string>(key: K) {
  return <T extends Record<K, string>>(left: T, right: T): number =>
    left[key].localeCompare(right[key]);
}
