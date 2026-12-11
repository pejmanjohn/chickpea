// flue-blueprint: channel/slack@1
import {
  createSlackChannel,
  type SlackChannel,
  type SlackChannelOptions,
  type SlackInteractionPayload,
} from '@flue/slack';
import { createChannelRouter } from '@flue/runtime';
import type { Context } from 'hono';
import {
  type AgentAppBotCredentials,
  type AgentSlackAppHandoff,
  admissionSpeaker,
  agentAppAnswersIn,
  agentAppBotCredentials,
  agentAppHomeRows,
  agentAppPlacementFacts,
  agentAppPresenceHooks,
  agentAppPostingBot,
  agentSlackAppsHost,
  chickpeaBotIsMember,
  endAgentSlackApp,
  handleAgentAppHomeAction,
  ownBotClient,
} from '../slack/agent-apps/index.ts';
import type { SlackSpeaker } from '../slack/speaker.ts';

import { withBetterAuthAccessRevoker } from '../auth/better-auth-environment.ts';
import {
  applyGatewaySlackUserChange,
  applySlackUserChange,
} from '../auth/slack-membership-events.ts';
import {
  provisionSlackInteractionMember,
  slackInteractionMayUseGrantedChannel,
} from '../auth/slack-admission.ts';
import {
  effectiveSlackConfigFromAssignment,
  resolveEffectiveSlackConfig,
} from '../config/effective-config.ts';
import { resolveModelCredentialAttribution } from '../config/model-credential-refs.ts';
import { resolveModelPolicyForAssignment } from '../config/model-policy.ts';
import { liveChannelConfigurationEnabled } from '../config/live-channel-config.ts';
import {
  ModelResolutionError,
  UnknownAgentError,
} from '../config/errors.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { deploymentTenancy, requireInstallationScope } from '../config/installation-scope.ts';
import { currentFundingRefusal } from '../config/platform-funding.ts';
import { emitSlackEditAdmission, StateRpcSummary } from '../observability/runtime-latency.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { createPlatformProductTelemetry } from '../telemetry/platform.ts';
import { createRequestTelemetryLifecycle } from '../telemetry/runtime.ts';
import type { AssignmentSurface } from '../config/resolver.ts';
import {
  getOrCreateSnapshot,
  getOrReplaceSnapshotForRoute,
} from '../config/snapshot-store.ts';
import {
  getIdentityStore,
  getSettingsStore,
  getSlackCredentialDependencies,
  getSlackStateStore,
  resolveStores,
  type AppStores,
  type PlatformEnv,
} from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import {
  tagStateStub,
  type StateRpcResult,
  type TurnJob,
} from '../config/state-rpc.ts';
import {
  agentAppIsLive,
  type AgentThreadRoute,
  type CustomAgentConfig,
  type ResolvedAssignment,
  type WorkspaceInstallation,
} from '../config/types.ts';
import {
  resolveSlackBehaviorSettings,
} from '../slack/behavior-settings.ts';
import {
  mayUseThreadAgent,
  parseAgentUserGroupMentions,
  resolveAgentRoute,
  type AgentRoutingActor,
  type AgentRoutingResult,
} from '../slack/agent-routing.ts';
import {
  listPrivatelyUsableAgents,
  resolvePrivateAgentAccess,
  resolveTurnAgentAccess,
  type PrivateAgentActor,
  type PrivateAgentPlacementFacts,
  type PrivatelyUsableAgents,
} from '../slack/agent-access.ts';
import { CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import {
  frontDeskConversation,
  frontDeskFailureLine,
  frontDeskTakeoverKey,
  frontDeskTakeoverTurn,
  type FrontDeskOrigin,
  type SlackFrontDeskHandoffRequest,
} from '../slack/front-desk.ts';
import { firstSentence, frontDeskName, readFrontDeskDirectory } from '../slack/front-desk-directory.ts';
import {
  agentAppHomeStarterMessage,
  agentDirectoryAppHome,
  parseAgentAppHomeSelection,
  type AgentAppHomeSelection,
} from '../slack/app-home.ts';
import {
  classifySlackInteraction,
  classifySlackManagementApproval,
  resolveImmediateSlackInteractionIntent,
  shouldResolveSlackManagementApproval,
  slackSteeringCommand,
  type SlackSteeringCommand,
} from '../slack/interaction-intent.ts';
import { recordSideCallUsage } from '../usage/runtime-recorder.ts';
import { parseMemoryCommand } from '../memory/commands.ts';
import { parseRoutineCommand } from '../routines/commands.ts';
import { isRoutineSlackTurn } from '../routines/slack-context.ts';
import {
  readBoundedRequestBody,
  requestWithBufferedBody,
} from '../security/request-body-limit.ts';
import {
  resolveSlackCredentials,
  resolveSlackPublicUrl,
  slackAuthTest,
} from '../slack/credentials.ts';
import {
  readActiveSlackCredentialMetadata,
  resolveSlackInstallationCredentials,
  SlackCredentialRecoveryOnlyError,
  type ResolvedSlackInstallationCredentials,
} from '../slack/installation-credentials.ts';
import {
  hostedSlackAppOf,
  hostedSlackEventRoute,
  hostedSlackInteractionRoute,
  hostedSlackLifecycleOutcome,
  slackInstallationCredentialId,
} from '../slack/hosted-slack-app.ts';
import { slackInteractionAckOf } from '../slack/interaction-ack.ts';
import { slackReceiptAt } from '../slack/slack-arrival.ts';
import { recordFirstHostedSlackDelivery } from '../slack/hosted-installation.ts';
import { recordPendingSlackChallenge } from '../slack/installation-handshake.ts';
import { recordSlackRecoveryEventsProof } from '../auth/recovery.ts';
import { SlackInstallOAuthService } from '../slack/install-oauth.ts';
import {
  prepareSlackShadowAdmission,
  resolveSlackAdmissionTruth,
  slackAdmissionTruthReader,
  type SlackAdmissionTruth,
} from '../slack/work-admission.ts';
import {
  renderChannelOnboarding,
  slackReadbackText,
} from '../slack/message-format.ts';
import {
  createSlackWebClient,
  sanitizeError,
} from '../slack/run-turn.ts';
import {
  slackAgentThreadKey,
  slackConversationKind,
  slackGuestThreadKey,
  slackThreadKey,
  slackTurnSurface,
} from '../slack/thread-key.ts';
import {
  mentionsSlackBot,
  normalizeSlackTurn,
  parseSlackMessageDelete,
  parseSlackMessageEdit,
} from '../slack/turn-normalization.ts';
import {
  registerNodeAgentAskDispatcher,
  registerNodeFrontDeskDispatcher,
  registerNodeSetupWakeAdmitter,
  wakeNodeTurnRelay,
} from '../slack/node-turn-relay.ts';
import { slackSemanticActivityStatusEnabled } from '../slack/semantic-status-flag.ts';
import { hydrateSlackPublicHandoffFallback } from '../slack/web-client-context.ts';
import { type AgentAppBot, agentAppSiblings, agentSlackAddress, listAgentAppBots } from '../slack/agent-app-bots.ts';
import { slackAdmissionInStore } from '../slack/admission-path.ts';
import { hydrateTurnSlackContext } from '../slack/turn-context-reads.ts';
import type { SlackContextSelf } from '../slack/thread-context.ts';
import { createSlackReadGate, sharesSlackAppReadBudget } from '../slack/read-budget.ts';
import {
  assembleRetainedSlackContext,
  reconcileSlackPublicContextMutation,
  recordSlackThreadEventMessage,
  recordAcceptedSlackHumanMessage,
  recordDeliveredSlackAgentMessage,
} from '../slack/public-context.ts';
import {
  selectSlackPresentationOwner,
  slackSessionGenerationFromTimestamp,
  type SlackEditAdmission,
  type SlackStateStore,
} from '../slack/claim-store.ts';
import type { SlackMessageEdit } from '../slack/edits.ts';
import {
  postSteeringReply,
  readSteeringRunFacts,
  slackCheckInReply,
  STEERING_REPLY_TEXT,
  steeringReplyTarget,
  type SteeringReplyTarget,
} from '../slack/steering-replies.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type {
  TurnMidRunReceipt,
  TurnSteeringDecision,
  TurnSteeringInterception,
  TurnSteeringRequest,
  TurnStopSource,
} from '../slack/turn-job-types.ts';
import {
  addSlackReceiptReaction,
  removeSlackReaction,
  slackMidRunReceipt,
} from '../slack/web-client-presenter.ts';
import { slackPlatformErrorCode } from '../slack/errors.ts';
import { createDirectSlackTransport } from '../slack/transport/direct.ts';
import { ownerUserGroupToken } from '../slack/user-group-authority.ts';
import {
  isRetryableDependencyFailure,
  type SlackChannel as SlackConversation,
  type SlackInboundEnvelope,
  type SlackMember,
  type SlackTransport,
} from '../slack/transport/types.ts';
import { createGatewaySlackTransport } from '../slack/transport/gateway.ts';
import {
  AGENT_ASK_MAX_TARGETS,
  AGENT_ASK_PAUSE_TEXT,
  AGENT_ASK_TURN_LIMIT,
  agentAskOrigin,
  agentSlackHandle,
  isHandedBackTurn,
  mentionedBotUsers,
  mentionedHandleWords,
  type SlackAgentAskRequest,
} from '../slack/agent-asks.ts';
import { GatewayDeploymentClient } from '../slack/gateway/client.ts';
import { createGatewayDeploymentClient } from '../slack/gateway/runtime.ts';
import { createGatewaySlackWebClient, setAgentSessionStatus } from '../slack/gateway/web-client.ts';
import type { GatewayPrivateChannelSetupDelivery } from '../slack/gateway/protocol.ts';
import { livePresenceAnnouncements } from '../slack/agent-presence/announcements.ts';
import { AgentPresenceReconciler } from '../slack/agent-presence/reconciler.ts';
import { prepareGeneratedGatewayAgentAvatar } from '../slack/agent-presence/gateway-avatar.ts';
import { requireAgentChannelPublication } from '../auth/permissions.ts';
import { PrivateChannelSetupError, PrivateChannelSetupService } from '../slack/private-channel-setup-service.ts';
import {
  parsePrivateChannelSetupAction,
  parsePrivateChannelSetupAgainAction,
  privateChannelSetupCard,
  privateChannelSetupReply,
  type PrivateChannelSetupAction,
  type PrivateChannelSetupAgainAction,
  type PrivateChannelSetupOutcome,
} from '../slack/private-channel-setup.ts';
import { replaceSlackActionMessage } from '../slack/action-response-url.ts';
import type { ChickpeaIntroductionUsable, PrivateChannelSetupIntent } from '../management/types.ts';
import { parseCreditsAskAction, type CreditsAskAction } from '../slack/credits-ask.ts';
import {
  addAgentToChannel,
  offerAgentForChannel,
  parseAgentChannelAddClick,
  type AgentChannelAddRequest,
} from '../slack/agent-channel-offer.ts';
import { selectSlackExecutionAuthority } from '../work/authority.ts';
import { opaqueId } from '../work/admission.ts';
import { DEFAULT_EGRESS_POLICY } from '../config/egress.ts';
import {
  isSlackMemberJoinedChannelEvent,
  parseSlackAgentSessionStopped,
  type NormalizedSlackTurn,
  type SlackEventFixture,
  type SlackMessageEvent,
  type SlackStopButtonPress,
} from '../slack/types.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import type { IdentityResolution } from '../identity/types.ts';
import { emitManagementMetric } from '../management/telemetry.ts';
import {
  resolveHostSlackManagementProposal,
  resolveTypedSlackManagementApproval,
} from '../management/slack-approval.ts';
import { CHICKPEA_INTRODUCTION_MAX_AGENTS, type SetupWakeRequest } from '../management/receipts.ts';
import { admitSlackBrowserActionReply } from '../slack/browser-action-admission.ts';
import {
  authorizeUiResponse,
  uiRefusalText,
  type SlackUiAdmission,
  type UiRefusal,
} from '../slack/ui/authorize.ts';
import {
  microsecondSlackTs,
  parseSlackUiBlockAction,
  parseSlackUiViewSubmission,
  type SlackUiAction,
  type SlackUiViewSubmission,
} from '../slack/ui/interaction-payload.ts';
import {
  isModalControl,
  modalForClick,
  readViewSubmission,
  surfaceMayAnswer,
  viewSubmissionSurfaceId,
} from '../slack/ui/modals.ts';
import {
  encodeFormValues,
  FORM_VIEW_CALLBACK_ID,
  formErrorsText,
  formFieldBlockId,
  formLayout,
  parseFormValues,
  readFormSubmission,
} from '../slack/ui/render-form.ts';
import { approvalChoice, uiResponseTurnText } from '../slack/ui/render.ts';
import { uiResponseEventId } from '../slack/requester-text-source.ts';
import { escapeMrkdwn } from '../slack/ui/text.ts';
import {
  interactiveAnswer,
  QUESTION_OTHER_CHOICE,
  type InteractiveAnswer,
} from '../slack/ui/render-interactive.ts';
import {
  closeAgentChoiceSurface,
  redrawUiSurface,
  retireApprovalSurfacesForTypedAnswer,
  surfaceMessenger,
  uiSurfaceRecord,
} from '../slack/ui/host-surfaces.ts';
import { cardOfSlot, cardSettlementsOf } from '../slack/ui/card-set.ts';
import { BOARD_ANSWER_CALLBACK_ID, isBoardAnswerAction } from '../board/slack-marker.ts';
import {
  isKeyFormAction,
  KEY_FORM_CALLBACK_ID,
  parseUiControl,
  type HostAgentChoiceSpec,
  type UiSurfaceRecord,
  type UiSurfaceResolution,
} from '../slack/ui/surface.ts';
import type {
  GatewayUiActionDelivery,
  GatewayViewSubmissionDelivery,
} from '../slack/gateway/protocol.ts';
import {
  agentAvatarInstallation,
  agentAvatarUrlForPresentation,
  refreshLegacyAgentAvatar,
} from '../slack/agent-presence/avatar-assets.ts';
import { initialActivityStatus } from '../activity/status.ts';

export const MAX_SLACK_INGRESS_BYTES = 1_048_576;

/**
 * Run `task` past the events ack. On Cloudflare the response completing would
 * otherwise cancel in-flight work, so register it on the platform's
 * ExecutionContext (`waitUntil` keeps the isolate alive — hard platform cap:
 * ~30s after the response). On node Hono's `executionCtx` getter THROWS
 * (there is no ExecutionContext); a floating promise already outlives the
 * response there, so the catch arm is the whole node implementation.
 * Callers attach their own `.catch` before detaching — `task` must never be a
 * rejection-unhandled promise.
 *
 * Typed structurally (not hono's `Context`): `c` arrives from @flue/slack,
 * which bundles its own hono whose Context type is not assignable to the
 * app's — and `executionCtx` is the only surface this helper touches.
 */
function detach(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  task: Promise<unknown>,
): void {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // node: no ExecutionContext — the promise simply runs detached.
  }
}

// Bot user id resolution: prefer the value from the one active encrypted
// credential revision; otherwise resolve once via auth.test() and cache it by
// that revision's bot token. Environment values are not credential sources.
// On auth.test failure leave it undefined so message-family events fail closed
// in normalization.
let probedBotIdentity:
  | { botToken: string | undefined; botUserId: string | undefined }
  | undefined;

const MAX_CANDIDATE_CLASSIFIERS_PER_CHANNEL = 2;
const candidateClassifierCounts = new Map<string, number>();

function acquireCandidateClassifier(key: string): (() => void) | undefined {
  const active = candidateClassifierCounts.get(key) ?? 0;
  if (active >= MAX_CANDIDATE_CLASSIFIERS_PER_CHANNEL) return undefined;
  candidateClassifierCounts.set(key, active + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (candidateClassifierCounts.get(key) ?? 1) - 1;
    if (remaining > 0) candidateClassifierCounts.set(key, remaining);
    else candidateClassifierCounts.delete(key);
  };
}

export function invalidateSlackBotUserIdCache(): void {
  probedBotIdentity = undefined;
}

export async function resolveBotUserId(
  env: PlatformEnv | undefined,
): Promise<string | undefined> {
  const { botToken, botUserId } = await resolveSlackCredentials(env);
  if (botUserId !== undefined) {
    return botUserId === '' ? undefined : botUserId;
  }
  if (probedBotIdentity && probedBotIdentity.botToken === botToken) {
    return probedBotIdentity.botUserId;
  }
  if (!botToken) {
    return undefined;
  }
  try {
    const auth = await slackAuthTest(botToken);
    if (!auth.ok) {
      return undefined;
    }
    const probedBotUserId = auth.botUserId;
    // Latch only on a successful call: a definitive answer (including "no
    // user_id") is cached, but a transient auth.test failure must not pin
    // the probe result to undefined for the process lifetime — the next
    // event retries.
    probedBotIdentity = { botToken, botUserId: probedBotUserId };
    return probedBotUserId;
  } catch {
    return undefined;
  }
}

/**
 * The real @flue/slack channel is (re)built per RESOLVED signing secret:
 * `createSlackChannel` captures the secret at construction, but on a first-run
 * install the secret does not exist until the /admin wizard stores it — so
 * construction moves from module load (where a missing secret used to crash
 * the whole app) into the events gate below, keyed so a rotated/stored secret
 * replaces the instance instead of being ignored.
 */
const MAX_VERIFIED_SLACK_CHANNELS = 4;
interface VerifiedSlackChannel {
  credentialRevision: string | null;
  signingSecret: string;
  channel: SlackChannel;
}

const verifiedChannels = new Map<string, VerifiedSlackChannel>();

function channelForInstallation(
  signingSecret: string,
  credentialRevision: string | null,
  key = credentialRevision ?? 'current',
  handlers: Pick<SlackChannelOptions, 'events' | 'interactions'> = {
    events: handleDirectSlackEvents(credentialRevision),
    interactions: handleDirectSlackInteractions(),
  },
): SlackChannel {
  const cached = verifiedChannels.get(key);
  if (cached?.signingSecret === signingSecret) return cached.channel;
  const entry: VerifiedSlackChannel = {
    credentialRevision,
    signingSecret,
    channel: createSlackChannel({
      signingSecret,
      bodyLimit: MAX_SLACK_INGRESS_BYTES,
      ...handlers,
    }),
  };
  verifiedChannels.set(key, entry);
  while (verifiedChannels.size > MAX_VERIFIED_SLACK_CHANNELS) {
    const oldest = verifiedChannels.keys().next().value as string | undefined;
    if (!oldest) break;
    verifiedChannels.delete(oldest);
  }
  return entry.channel;
}

function installedChannel(): SlackChannel {
  return verifiedChannels.values().next().value?.channel ??
    channelForInstallation('unconfigured-placeholder', null);
}

type SlackRouteHandler = SlackChannel['routes'][number]['handler'];

const verifiedEventsHandler: SlackRouteHandler = async (c, next) => {
  const platformEnv = c.env as PlatformEnv | undefined;
  const ingress = await readSlackIngressBody(c.req.raw);
  if (!ingress.ok) {
    return c.json(
      { error: ingress.status === 413 ? 'request_too_large' : 'invalid_request' },
      ingress.status,
    );
  }
  c.req.raw = requestWithBufferedBody(c.req.raw, ingress.body);
  const rawBody = new TextDecoder().decode(ingress.body);
  const signature = c.req.header('x-slack-signature') ?? '';
  const timestamp = c.req.header('x-slack-request-timestamp') ?? '';
  const recoveryChallenge = await slackRecoveryChallenge(platformEnv, { rawBody, signature, timestamp });
  if (recoveryChallenge !== undefined) return c.json({ challenge: recoveryChallenge });
  const verification = await slackDeliveryVerification(platformEnv, rawBody);
  if (!verification) {
    return c.json({ error: 'slack_not_configured' }, 401);
  }
  if (verification.delivery) verifiedDeliveries.set(c, verification.delivery);
  const route = channelForInstallation(
    verification.signingSecret,
    verification.credentialRevision,
    verification.cacheKey,
  ).routes.find((candidate) => candidate.path === '/events');
  if (!route) throw new Error('Slack channel lost its /events route');
  const response = await route.handler(c, next);
  // A hosted app's Request URL is verified once, at the app; no installation
  // waits on a per-install Events URL proof.
  if (verification.hosted) return response;
  if (response.ok && isSlackUrlVerification(rawBody)) {
    const recorded = await recordPendingSlackChallenge(
      resolveStores(platformEnv).settings,
      { rawBody, signature, timestamp },
    );
    // Slack allows the challenge three seconds, and a cold state store can
    // take most of that. The recorded envelope is the proof, so answer now
    // and promote the pending install past the response; the setup page's
    // Events check finishes it from the same envelope if this is cut short.
    if (recorded.accepted) {
      const stores = resolveStores(platformEnv);
      detach(c, finalizePendingWorkspaceInstallation(
        stores,
        platformEnv,
        createPlatformProductTelemetry({
          ...(platformEnv ? { env: platformEnv } : {}),
          settings: stores.settings,
          config: stores.config,
          lifecycle: createRequestTelemetryLifecycle(c),
        }),
      ));
    }
  }
  return response;
};

interface VerifiedSlackDelivery {
  credentials: ResolvedSlackInstallationCredentials;
  installation?: { teamId: string; read: Promise<WorkspaceInstallation | undefined> };
}

const verifiedDeliveries = new WeakMap<object, VerifiedSlackDelivery>();

/**
 * The signing secret a delivery must carry, and the bot credential revision
 * its handlers act for. Standalone: both from the customer-owned app's
 * bundle, with the installation of the team an events body names read beside
 * it (`delivery`). Installation tenancy: the host's app alone, the same for
 * every installation, so nothing is read before the signature is checked; the
 * handlers read the installation's own state once it is.
 */
async function slackDeliveryVerification(
  platformEnv: PlatformEnv | undefined,
  unverifiedEventsBody?: string,
): Promise<{
  signingSecret: string;
  credentialRevision: string | null;
  cacheKey: string;
  hosted: boolean;
  delivery?: VerifiedSlackDelivery;
} | undefined> {
  if (requireInstallationScope(platformEnv)) {
    const app = hostedSlackAppOf(platformEnv);
    return app
      ? { signingSecret: app.signingSecret, credentialRevision: null, cacheKey: `hosted:${app.appId}`, hosted: true }
      : undefined;
  }
  const teamId = unverifiedEventsBody === undefined ? undefined : unverifiedTeamId(unverifiedEventsBody);
  const installation = teamId === undefined
    ? undefined
    : { teamId, read: resolveStores(platformEnv).config.getWorkspaceInstallation(teamId) };
  installation?.read.catch(() => undefined);
  const credentials = await resolveSlackInstallationCredentials(
    slackInstallationCredentialId(platformEnv),
    platformEnv,
  );
  return credentials.signingSecret
    ? {
        signingSecret: credentials.signingSecret,
        credentialRevision: credentials.connectionRevision,
        cacheKey: credentials.connectionRevision ?? 'current',
        hosted: false,
        delivery: { credentials, ...(installation ? { installation } : {}) },
      }
    : undefined;
}

function unverifiedTeamId(rawBody: string): string | undefined {
  try {
    const body = JSON.parse(rawBody) as { team_id?: unknown };
    return typeof body.team_id === 'string' ? body.team_id : undefined;
  } catch {
    return undefined;
  }
}

async function readSlackIngressBody(
  request: Request,
): Promise<
  | { ok: true; body: Uint8Array }
  | { ok: false; status: 400 | 413 }
> {
  const result = await readBoundedRequestBody(request, MAX_SLACK_INGRESS_BYTES);
  if (result.ok) return { ok: true, body: result.body ?? new Uint8Array() };
  return {
    ok: false,
    status: result.reason === 'body_too_large' ? 413 : 400,
  };
}

async function finalizePendingWorkspaceInstallation(
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  productTelemetry?: ProductTelemetryCapture,
): Promise<void> {
  try {
    const setup = await stores.identity.getSlackSetupTransaction('setup_default');
    if (setup?.state !== 'bot_install_pending') return;
    await new SlackInstallOAuthService({
      identity: stores.identity,
      credentials: getSlackCredentialDependencies(platformEnv),
      config: stores.config,
      settings: stores.settings,
      ...(productTelemetry ? { productTelemetry } : {}),
    }).finalizeWaitingInstallation(setup.id);
  } catch (error) {
    console.error('[chickpea] Slack Events URL completion failed:', sanitizeError(error));
  }
}

function isSlackUrlVerification(rawBody: string): boolean {
  try {
    const body = JSON.parse(rawBody) as { type?: unknown };
    return body.type === 'url_verification';
  } catch {
    return false;
  }
}

/**
 * The Events URL's answer while credential recovery is the only way out of
 * recovery-only: Slack's URL verification for that recovery
 * (slackRecoveryChallenge), and nothing else. The recovery-only gate sends
 * Events requests here instead of to the route.
 */
export async function answerSlackRecoveryEventsProof(c: Context): Promise<Response | undefined> {
  if (c.req.method !== 'POST') return undefined;
  const ingress = await readSlackIngressBody(c.req.raw);
  if (!ingress.ok) return undefined;
  const challenge = await slackRecoveryChallenge(c.env as PlatformEnv | undefined, {
    rawBody: new TextDecoder().decode(ingress.body),
    signature: c.req.header('x-slack-signature') ?? '',
    timestamp: c.req.header('x-slack-request-timestamp') ?? '',
  });
  return challenge === undefined ? undefined : c.json({ challenge });
}

/**
 * The challenge of Slack's URL verification for a standalone credential
 * recovery waiting on its Events proof, once kept for that recovery's
 * finalize. It is checked with the signing secret recovery staged, which is
 * what Slack now signs with; the active bundle's may be unreadable or the one
 * being replaced. Undefined for every other request.
 */
async function slackRecoveryChallenge(
  platformEnv: PlatformEnv | undefined,
  request: { rawBody: string; signature: string; timestamp: string },
): Promise<string | undefined> {
  if (deploymentTenancy(platformEnv) !== 'standalone' || !isSlackUrlVerification(request.rawBody)) {
    return undefined;
  }
  let keyring;
  try {
    ({ keyring } = getSlackCredentialDependencies(platformEnv));
  } catch {
    return undefined;
  }
  const proof = await recordSlackRecoveryEventsProof({
    identity: getIdentityStore(platformEnv),
    settings: getSettingsStore(platformEnv),
    keyring,
  }, request);
  return proof?.challenge;
}

const verifiedInteractionsHandler: SlackRouteHandler = async (c, next) => {
  const platformEnv = c.env as PlatformEnv | undefined;
  const verification = await slackDeliveryVerification(platformEnv);
  if (!verification) {
    return c.json({ error: 'slack_not_configured' }, 401);
  }
  const route = channelForInstallation(
    verification.signingSecret,
    verification.credentialRevision,
    verification.cacheKey,
  ).routes.find((candidate) => candidate.path === '/interactions');
  if (!route) throw new Error('Slack channel lost its /interactions route');
  return route.handler(c, next);
};

const routes: SlackChannel['routes'] = [
  { method: 'POST', path: '/events', handler: verifiedEventsHandler },
  { method: 'POST', path: '/interactions', handler: verifiedInteractionsHandler },
];

export const channel: SlackChannel = {
  routes,
  route: () => createChannelRouter(routes),
  instanceId: (ref) => installedChannel().instanceId(ref),
  parseInstanceId: (id) => installedChannel().parseInstanceId(id),
};

/**
 * One delivery for an Agent's own Slack app, handed in by a host with the
 * app's signing secret. It is verified again here, keyed by the app, and runs
 * as the Agent's bot on this direct installation.
 */
export async function serveAgentAppSlackDelivery(
  c: Context,
  handoff: Extract<AgentSlackAppHandoff, { kind: 'delivery' }>,
): Promise<Response> {
  const path = new URL(c.req.url).pathname.endsWith('/interactions') ? '/interactions' : '/events';
  if (path === '/events') {
    const ingress = await readSlackIngressBody(c.req.raw);
    if (!ingress.ok) {
      return c.json({ error: ingress.status === 413 ? 'request_too_large' : 'invalid_request' }, ingress.status);
    }
    c.req.raw = requestWithBufferedBody(c.req.raw, ingress.body);
  }
  const route = channelForInstallation(handoff.signingSecret, null, `agent:${handoff.appId}`, {
    events: handleAgentAppSlackEvents(handoff),
    interactions: handleAgentAppSlackInteractions(handoff),
  }).routes.find((candidate) => candidate.path === path);
  if (!route) throw new Error(`Slack channel lost its ${path} route`);
  return route.handler(c, async () => {});
}

/**
 * An Owner's App Home or DM control of an Agent app (give, finish, try again):
 * handled with the installation's bot and the Owner's role, then the App
 * Home is published again. False when the click is none of them.
 */
async function serveAgentAppHomeAction(
  c: Parameters<NonNullable<SlackChannelOptions['interactions']>>[0]['c'],
  payload: SlackInteractionPayload,
): Promise<boolean> {
  const platformEnv = c.env as PlatformEnv | undefined;
  const workspaceId = payload.team?.id;
  const userId = payload.user?.id;
  if (!workspaceId || !userId) return false;
  const pressed = payload as { channel?: { id?: unknown }; container?: { thread_ts?: unknown }; message?: { thread_ts?: unknown } };
  const channelId = typeof pressed.channel?.id === 'string' ? pressed.channel.id : undefined;
  const threadTs = [pressed.container?.thread_ts, pressed.message?.thread_ts].find((ts): ts is string => typeof ts === 'string');
  return handleAgentAppHomeAction({
    env: platformEnv,
    payload,
    detach: (work) => detach(c, work.catch((error) => {
      console.error('[chickpea] Agent app press failed:', sanitizeError(error));
    })),
    viewer: async () => {
      const stores = resolveStores(platformEnv);
      const installation = await stores.config.getWorkspaceInstallation(workspaceId);
      if (!installation || installation.transportMode !== 'direct' || installation.health === 'revoked') return undefined;
      const credentials = await directSlackCredentials(c, platformEnv);
      if (credentials instanceof Response) return undefined;
      const botUserId = await resolveInstallationBotUserId(installation.botUserId, credentials, platformEnv);
      if (!botUserId) return undefined;
      const transport = createDirectSlackTransport(credentials.botToken ?? '', ownerUserGroupToken(credentials, stores.settings));
      const actor = await resolveAgentRoutingActor({ workspaceId, userId, botUserId, transport, stores });
      return {
        role: actor.principal?.role,
        republish: () => publishAgentAppHome({ workspaceId, userId, stores, transport, botUserId, actor, platformEnv }),
        // Where the button was, only the presser sees it; a Home tab press is answered in their DM with Chickpea.
        tell: async (text) => {
          if (channelId) {
            await createSlackWebClient(credentials.botToken ?? '').chat.postEphemeral({
              channel: channelId, user: userId, text, ...(threadTs ? { thread_ts: threadTs } : {}),
            });
            return;
          }
          const dm = await transport.openDirectConversation(userId);
          await transport.postMessage({ channelId: dm.id, text });
        },
      };
    },
  });
}

/** The bot users of this installation: its own, and every Agent app's. */
function tenantBotUserIds(appBots: readonly AgentAppBot[], installationBotUserId: string | undefined): string[] {
  const ids = agentAppSiblings(appBots).siblingBotUserIds;
  return installationBotUserId ? [installationBotUserId, ...ids] : ids;
}

/** The verified payload names this app and this installation's workspace, or it is nobody's. */
async function agentAppDeliveryInstallation(
  payload: { api_app_id?: unknown },
  teamId: string | undefined,
  handoff: Extract<AgentSlackAppHandoff, { kind: 'delivery' }>,
  platformEnv: PlatformEnv | undefined,
): Promise<WorkspaceInstallation | undefined> {
  if (payload.api_app_id !== handoff.appId || !teamId) return undefined;
  const installation = await resolveStores(platformEnv).config.getWorkspaceInstallation(teamId);
  if (!installation || installation.transportMode !== 'direct' || installation.health === 'revoked') return undefined;
  return installation;
}

function agentAppExecution(
  bot: AgentAppBotCredentials,
  platformEnv: PlatformEnv | undefined,
  installationBotToken: string | undefined,
): SlackEventExecution {
  const transport = createDirectSlackTransport(bot.botToken, undefined);
  const installationBot = installationBotToken ? createDirectSlackTransport(installationBotToken, undefined) : undefined;
  return {
    transport,
    client: createSlackWebClient(bot.botToken),
    botUserId: bot.botUserId,
    stores: resolveStores(platformEnv),
    agentApp: { agentId: bot.agentId },
    ...(installationBot ? { installationBot, placementFacts: agentAppPlacementFacts(transport, installationBot) } : {}),
  };
}

function handleAgentAppSlackEvents(
  handoff: Extract<AgentSlackAppHandoff, { kind: 'delivery' }>,
): NonNullable<SlackChannelOptions['events']> {
  return async ({ c, payload }) => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const route = hostedSlackEventRoute(payload);
    const installation = await agentAppDeliveryInstallation(
      payload, route.route === 'installation' ? route.teamId : undefined, handoff, platformEnv,
    );
    if (!installation) return c.json({ error: 'not_found' }, 404);
    // The installation's own credential gate stands for its Agent apps: a tenant in recovery serves nothing.
    const gate = await directSlackCredentials(c, platformEnv);
    if (gate instanceof Response) return gate;
    const eventType = payload.type === 'event_callback' && payload.event && typeof payload.event === 'object'
      ? (payload.event as { type?: unknown }).type
      : undefined;
    if (eventType === 'app_uninstalled' || eventType === 'tokens_revoked') {
      await endAgentSlackApp(platformEnv ?? {}, handoff.appId, payload as unknown as Record<string, unknown>);
      return;
    }
    const bot = await agentAppBotCredentials(platformEnv, handoff.agentId, handoff.appId);
    if (!bot) {
      if (eventType === 'agent_session_stopped') logSlackStopButton('app_not_live');
      return;
    }
    const execution = agentAppExecution(bot, platformEnv, gate.botToken);
    if (eventType === 'agent_session_stopped') {
      await processSlackStopButton(payload as unknown as SlackEventFixture, platformEnv, execution);
      return;
    }
    const delivered = (payload as { event?: unknown }).event;
    // A message goes on as Slack holds it, never as it was delivered.
    const event = eventType === 'member_joined_channel'
      ? delivered
      : await (await import('../slack/agent-apps/sender.ts')).agentAppMessageConfirmed(delivered, bot, handoff.appId);
    if (!event) return;
    await processSlackEvent(
      { ...payload, event } as unknown as SlackEventFixture,
      platformEnv,
      execution,
      undefined,
      undefined,
      { installation },
    );
  };
}

function handleAgentAppSlackInteractions(
  handoff: Extract<AgentSlackAppHandoff, { kind: 'delivery' }>,
): NonNullable<SlackChannelOptions['interactions']> {
  return async ({ c, payload }) => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const route = hostedSlackInteractionRoute(payload);
    const installation = await agentAppDeliveryInstallation(
      payload, route.route === 'installation' ? route.teamId : undefined, handoff, platformEnv,
    );
    if (!installation) return c.json({ error: 'not_found' }, 404);
    const gate = await directSlackCredentials(c, platformEnv);
    if (gate instanceof Response) return gate;
    const bot = await agentAppBotCredentials(platformEnv, handoff.agentId, handoff.appId);
    if (!bot) return;
    const execution = agentAppExecution(bot, platformEnv, gate.botToken);
    const context: SlackUiContext = {
      appId: handoff.appId, platformEnv, stores: execution.stores!, client: execution.client, transport: execution.transport,
      execution, botUserId: bot.botUserId,
    };
    const uiAction = parseSlackUiBlockAction(payload);
    const { agentAppCardRefused } = await import('../slack/agent-apps/sender.ts');
    // A press inside a modal acts on nothing. Any other must be on a card this app's bot posted. Only a press that
    // names no stored card can be on a private message, which Slack does not return: that one goes on as before.
    if (uiAction?.containerType === 'message') {
      const control = parseUiControl(uiAction);
      const card = control ? await readUiSurface(execution.stores!, control.surfaceId) : undefined;
      const refused = (card || !uiAction.isEphemeral) && await agentAppCardRefused(
        card, { channelId: uiAction.channelId!, messageTs: uiAction.messageTs!, threadTs: uiAction.threadTs }, bot,
      );
      if (refused) {
        // A card Slack could not be asked about may be a real one: the person is told, privately, rather than left with
        // a button that does nothing.
        if (refused.unread) {
          const threadTs = card?.threadTs ?? uiAction.threadTs;
          detach(c, sendUiNotice(context.client, {
            channelId: uiAction.channelId, userId: uiAction.userId, text: uiRefusalText('unavailable'), ...(threadTs ? { threadTs } : {}),
          }));
        }
        return;
      }
    }
    if (uiAction && opensModal(uiAction) && await openSlackUiModal(uiAction, context)) return;
    if (uiAction) {
      detach(c, handleSlackUiAction({ ...context, action: uiAction }).catch((error) => {
        console.error('[chickpea] Slack click failed:', sanitizeError(error));
      }));
      return;
    }
    const submission = parseSlackUiViewSubmission(payload);
    if (!submission) return;
    // A modal is opened from a card, and its submission carries the same rule. A Work Board question's form names
    // its question's message, which must be this app's bot's own.
    const boardAnswer = submission.callbackId === BOARD_ANSWER_CALLBACK_ID ? await import('../slack/board-ask-modal.ts') : undefined;
    const asked = boardAnswer?.parseBoardAnswerMetadata(submission.privateMetadata);
    const cardId = boardAnswer ? undefined : submission.callbackId === KEY_FORM_CALLBACK_ID
      ? (await import('../slack/ui/key-card.ts')).parseKeyFormMetadata(submission.privateMetadata)?.cardId
      : viewSubmissionSurfaceId(submission);
    const card = cardId ? await readUiSurface(execution.stores!, cardId) : undefined;
    const place = asked ? { channelId: asked.channelId, messageTs: asked.messageTs, threadTs: asked.threadTs }
      : card?.messageTs ? { channelId: card.channelId, messageTs: card.messageTs, threadTs: card.threadTs } : undefined;
    const refused = await agentAppCardRefused(card, place, bot);
    if (!refused) return receiveSlackUiViewSubmission(c, submission, platformEnv, context);
    // Only a read that failed: the modal stays open with what the person typed, and says it was not sent.
    const ack = slackInteractionAckOf(platformEnv);
    if (!(cardId || asked) || !refused.unread || (ack && !ack.claim())) return;
    const field = boardAnswer ? boardAnswer.BOARD_ANSWER_BLOCK_ID : submission.callbackId === KEY_FORM_CALLBACK_ID
      ? (await import('../slack/ui/key-card.ts')).keyFieldBlockId(cardId!)
      : formFieldBlockId(cardId!, 0);
    return Response.json({ response_action: 'errors', errors: { [field]: UNSENT_ANSWER_TEXT } });
  };
}

function handleDirectSlackEvents(
  credentialRevision: string | null,
): NonNullable<SlackChannelOptions['events']> {
  // `stateRpcs` counts the delivery's state store calls, and is logged once
  // the admission chain of a delivery that starts one ends.
  const serve = async (
    { c, payload }: Parameters<NonNullable<SlackChannelOptions['events']>>[0],
    stateRpcs: StateRpcSummary,
  ) => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const receivedAt = slackReceiptAt(platformEnv);
    const hosted = deploymentTenancy(platformEnv) === 'installation';
    // A host's delivery must be for its app, and for the workspace whose
    // installation received it (hostedSlackEventRoute), before any record.
    if (hosted && (payload.api_app_id !== hostedSlackAppOf(platformEnv)?.appId ||
        hostedSlackEventRoute(payload).route !== 'installation')) return;
    const stores = resolveStores(platformEnv);
    const verifiedEventType = payload.type === 'event_callback' &&
        payload.event && typeof payload.event === 'object'
      ? (payload.event as { type?: unknown }).type
      : undefined;
    const message = (verifiedEventType === 'message' || verifiedEventType === 'app_mention') && isCloudflareTarget();
    // Today's chain: this Worker admits the delivery over the state store's RPCs.
    const admitOnWorker = async (summary: { path: 'worker' | 'fallback'; reason?: string }) => {
      const early = verifiedDeliveries.get(c)?.installation;
      const installation = await (early?.teamId === payload.team_id
        ? early.read
        : stores.config.getWorkspaceInstallation(payload.team_id));
      if (
        !installation || installation.transportMode !== 'direct' ||
        installation.health === 'revoked' ||
        (installation.appId && installation.appId !== payload.api_app_id) ||
        (hosted && !installation.appId)
      ) return;

      // A person's message: the state store wakes its runner and verifies the
      // identity while the chain below admits it.
      if (message) {
        noteDirectDelivery(c, stores.slackState, payload as unknown as SlackEventFixture, receivedAt);
      }
      if (verifiedEventType === 'app_uninstalled' || verifiedEventType === 'tokens_revoked') {
        // Hosted, only the installation's own bot token ends it, and an event
        // from before this installation is about an earlier one. The host acts
        // on these first (and ends the installation); this is the record's half.
        if (hosted && hostedSlackLifecycleOutcome(payload, {
          installedAt: installation.createdAt,
          botUserId: installation.botUserId,
        }) !== 'end') return;
        await markSlackInstallationEnded(stores.config, installation.workspaceId, verifiedEventType);
        return;
      }
      if (hosted && payload.type === 'event_callback') {
        await recordFirstHostedSlackDelivery(stores.config, installation);
      }
      if (verifiedEventType === 'user_change') {
        detach(
          c,
          processSlackUserChange(
            payload as unknown as SlackEventFixture,
            stores,
            platformEnv,
            credentialRevision,
          ).catch((error) => {
            console.error('[chickpea] Slack membership event failed:', sanitizeError(error));
          }),
        );
        return;
      }
      if (payload.type !== 'event_callback') return;

      const credentials = await directSlackCredentials(c, platformEnv);
      if (credentials instanceof Response) return credentials;
      const eventType = payload.event.type;
      if (eventType === 'app_home_opened') {
        const event = payload.event as { user?: unknown; channel?: unknown; tab?: unknown };
        if (typeof event.user === 'string') {
          const botUserId = await resolveInstallationBotUserId(
            installation.botUserId,
            credentials,
            platformEnv,
          );
          detach(
            c,
            openAgentAppHome({
              workspaceId: payload.team_id,
              event: { user: event.user, channel: event.channel, tab: event.tab },
              stores,
              transport: createDirectSlackTransport(credentials.botToken ?? '', ownerUserGroupToken(credentials, stores.settings)),
              client: createSlackWebClient(credentials.botToken ?? ''),
              ...(botUserId ? { botUserId } : {}),
              platformEnv,
            }).catch((error) => {
              console.error('[chickpea] App Home publish failed:', sanitizeError(error));
            }),
          );
        }
        return;
      }
      if (eventType === 'app_context_changed') return;
      // Slack's Stop button; the SDK's event union predates it.
      if (verifiedEventType === 'agent_session_stopped') {
        detach(
          c,
          processSlackStopButton(payload as unknown as SlackEventFixture, platformEnv).catch((error) => {
            console.error('[chickpea] Slack Stop button intake failed:', sanitizeError(error));
          }),
        );
        return;
      }
      const known = hosted && installation.health !== 'healthy' ? undefined : { installation, credentials };
      detach(
        c,
        processSlackEvent(payload as unknown as SlackEventFixture, platformEnv, undefined, undefined, undefined, known).catch((error) => {
          console.error('[chickpea] Slack event intake failed:', sanitizeError(error));
        }).finally(() => stateRpcs.emit({ receivedAt, ...summary })),
      );
    };
    if (message && slackAdmissionInStore(platformEnv) && stores.slackState.admitDelivery) {
      // One call: the state store admits it. A store that cannot take the
      // call (older code, replaced mid-call) is served as before, once.
      const { team_id: workspaceId, event_id: eventId, event_time: eventTime, event } = payload as unknown as SlackEventFixture;
      let fallback: { path: 'fallback'; reason: string } | undefined;
      detach(c, stores.slackState.admitDelivery({
        workspaceId, eventId, eventTime, event, appId: payload.api_app_id ?? '', receivedAt,
      }).then(async (admission) => {
        if (admission.outcome !== 'fallback') return stateRpcs.emit({ receivedAt, path: 'store' });
        await admitOnWorker(fallback = { path: 'fallback', reason: admission.reason });
      }).catch((error) => {
        console.error('[chickpea] Slack event intake failed:', sanitizeError(error));
        // Before a fallback, the Worker admits nothing: the store's admission failed, or the call was never sent.
        stateRpcs.emit({ receivedAt, ...fallback ?? { path: 'fallback', reason: 'store_failed' } });
      }));
      return;
    }
    return admitOnWorker({ path: 'worker' });
  };
  return (delivery) => {
    const stateRpcs = new StateRpcSummary('slack_delivery');
    return stateRpcs.run(() => serve(delivery, stateRpcs));
  };
}

/**
 * Tell the state store a direct installation's delivery was verified
 * (TagStateStore.noteSlackDelivery), so it wakes the runner the turn will be
 * handed to, keeps the receipt time for that turn, and verifies the
 * installation's identity while this Worker admits the delivery over the
 * store's RPCs. Only on Cloudflare, where the state store is an object apart
 * from this Worker. Nothing here is awaited, so the Worker's own chain is as
 * it was, and a store that cannot be reached changes nothing.
 */
function noteDirectDelivery(
  c: Parameters<typeof detach>[0],
  state: SlackStateStore,
  payload: Pick<SlackEventFixture, 'team_id' | 'event_id' | 'event_time' | 'event'>,
  receivedAt: number,
): void {
  if (!state.noteDelivery) return;
  try {
    detach(c, state.noteDelivery({
      workspaceId: payload.team_id,
      eventId: payload.event_id,
      eventTime: payload.event_time,
      event: payload.event,
      receivedAt,
    }).catch(() => undefined));
  } catch {
    // A note that cannot be sent is none; the delivery is admitted as before.
  }
}

function handleDirectSlackInteractions(): NonNullable<SlackChannelOptions['interactions']> {
  return async ({ c, payload }) => {
    if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation' &&
        !await admitHostedSlackInteraction(payload, c.env as PlatformEnv | undefined)) return;
    const uiAction = parseSlackUiBlockAction(payload);
    // A modal opens now, inside Slack's three-second trigger window; a click
    // that cannot open one goes on to ordinary admission, which says why.
    if (uiAction && opensModal(uiAction) &&
        await openDirectSlackUiModal(uiAction, payload.api_app_id ?? '', c.env as PlatformEnv | undefined)) {
      return;
    }
    if (uiAction) {
      detach(c, processDirectSlackUiAction(
        uiAction, payload.api_app_id ?? '', c.env as PlatformEnv | undefined,
      ).catch((error) => {
        console.error('[chickpea] Slack click failed:', sanitizeError(error));
      }));
      return;
    }
    const submission = parseSlackUiViewSubmission(payload);
    if (submission) {
      return receiveDirectSlackUiViewSubmission(
        c, submission, payload.api_app_id ?? '', c.env as PlatformEnv | undefined,
      );
    }
    const setupAction = parsePrivateChannelSetupAction(payload);
    if (setupAction) {
      detach(c, processDirectPrivateChannelSetup(
        setupAction.workspaceId, payload.api_app_id, c.env as PlatformEnv | undefined,
        (execution) => completePrivateChannelSetupAction(setupAction, execution),
      ).catch((error) => {
        console.error('[chickpea] private Channel setup action failed:', sanitizeError(error));
      }));
      return;
    }
    const setupAgain = parsePrivateChannelSetupAgainAction(payload);
    if (setupAgain) {
      detach(c, processDirectPrivateChannelSetup(
        setupAgain.workspaceId, payload.api_app_id, c.env as PlatformEnv | undefined,
        (execution) => completePrivateChannelSetupAgain(setupAgain, execution),
      ).catch((error) => {
        console.error('[chickpea] private Channel setup action failed:', sanitizeError(error));
      }));
      return;
    }
    const creditsAsk = parseCreditsAskAction(payload);
    if (creditsAsk) {
      detach(c, processDirectCreditsAsk(
        creditsAsk, payload.api_app_id ?? '', c.env as PlatformEnv | undefined,
      ).catch((error) => {
        console.error('[chickpea] Ask an Owner click failed:', sanitizeError(error));
      }));
      return;
    }
    if (await serveAgentAppHomeAction(c, payload)) return;
    const selection = parseAgentAppHomeSelection(payload);
    if (!selection) return;
    const platformEnv = c.env as PlatformEnv | undefined;
    const stores = resolveStores(platformEnv);
    const installation = await stores.config.getWorkspaceInstallation(selection.workspaceId);
    if (
      !installation || installation.transportMode !== 'direct' ||
      installation.health === 'revoked' ||
      (installation.appId && payload.api_app_id !== installation.appId)
    ) return;
    const credentials = await directSlackCredentials(c, platformEnv);
    if (credentials instanceof Response) return credentials;
    const botUserId = await resolveInstallationBotUserId(
      installation.botUserId,
      credentials,
      platformEnv,
    );
    detach(
      c,
      seedAgentAppHomeThread({
        ...selection,
        stores,
        transport: createDirectSlackTransport(credentials.botToken ?? '', ownerUserGroupToken(credentials, stores.settings)),
        ...(platformEnv ? { platformEnv } : {}),
        ...(botUserId ? { botUserId } : {}),
      }).catch((error) => {
        console.error('[chickpea] App Home Agent seed failed:', sanitizeError(error));
      }),
    );
  };
}

/**
 * The installation's Slack credentials for a direct delivery: the ones its
 * signature was checked with, when it was. A hosted bundle
 * that latches recovery on this read is answered as the app's recovery gate
 * answers every later request, not found, rather than as a server error; a
 * keyring that will not load stays a server error, transient for Slack to
 * retry. Standalone throws as before.
 */
async function directSlackCredentials(
  c: { notFound(): Response | Promise<Response> },
  platformEnv: PlatformEnv | undefined,
): Promise<ResolvedSlackInstallationCredentials | Response> {
  const verified = verifiedDeliveries.get(c)?.credentials;
  if (verified) return verified;
  try {
    return await resolveSlackInstallationCredentials(slackInstallationCredentialId(platformEnv), platformEnv);
  } catch (error) {
    if (error instanceof SlackCredentialRecoveryOnlyError && deploymentTenancy(platformEnv) === 'installation') {
      return await c.notFound();
    }
    throw error;
  }
}

/**
 * A host's interaction is for its app and for a direct installation of the
 * signed team in this store; the first one marks a record still waiting for
 * events healthy. Every handler below checks its own installation again.
 */
async function admitHostedSlackInteraction(
  payload: { api_app_id?: string },
  platformEnv: PlatformEnv | undefined,
): Promise<boolean> {
  const route = hostedSlackInteractionRoute(payload);
  if (route.route !== 'installation' || payload.api_app_id !== hostedSlackAppOf(platformEnv)?.appId) {
    return false;
  }
  const config = resolveStores(platformEnv).config;
  const installation = await config.getWorkspaceInstallation(route.teamId);
  if (!installation || installation.transportMode !== 'direct' || installation.health === 'revoked' ||
      installation.appId !== payload.api_app_id) return false;
  await recordFirstHostedSlackDelivery(config, installation);
  return true;
}
export interface ResolvedAgentRoutingActor {
  requesterTimezone?: string;
  routing: AgentRoutingActor;
  principal?: AuthPrincipal;
  identity?: IdentityResolution;
}

function privateAgentActor(
  actor: ResolvedAgentRoutingActor,
  slackUserId: string,
): PrivateAgentActor {
  return {
    fullMember: actor.routing.fullMember,
    slackUserId,
    ...(actor.principal ? { membershipId: actor.principal.membershipId, role: actor.principal.role } : {}),
  };
}

export async function resolveAgentRoutingActor(input: {
  workspaceId: string;
  userId: string;
  channelId?: string;
  /** A Slack message/reaction event is current proof that its author belongs
   * to the exact source Channel at event time. */
  sourceChannelMembership?: boolean;
  member?: Promise<SlackMember>;
  botUserId: string;
  transport: SlackTransport;
  stores: AppStores;
}): Promise<ResolvedAgentRoutingActor> {
  const member = await (input.member ?? input.transport.lookupMember(input.userId));
  let principal: AuthPrincipal | undefined;
  let identity: IdentityResolution | undefined;
  let fullMember = false;
  const provisioned = await provisionSlackInteractionMember({
    identity: input.stores.identity,
    slackTeamId: input.workspaceId,
    botUserId: input.botUserId,
    user: {
      id: member.id,
      teamId: member.teamId,
      displayName: member.displayName ?? member.name,
      email: member.email,
      deleted: member.deleted,
      bot: member.bot,
      appUser: member.appUser,
      restricted: member.restricted,
      ultraRestricted: member.ultraRestricted,
      stranger: member.stranger,
    },
  });
  if (
    'resolution' in provisioned && provisioned.resolution &&
    (provisioned.outcome === 'active' || provisioned.outcome === 'provisioned') &&
    provisioned.resolution.membership.status === 'active'
  ) {
    fullMember = true;
    identity = provisioned.resolution;
    principal = {
      userId: provisioned.resolution.user.id,
      membershipId: provisioned.resolution.membership.id,
      organizationId: provisioned.resolution.membership.organizationId,
      role: provisioned.resolution.membership.role,
      authenticatorKind: 'slack_event',
      credentialId: `slack:${input.workspaceId}:${input.userId}`,
      correlationId: `slack-event:${input.workspaceId}:${input.userId}`,
      machine: false,
    };
  }
  const channelMember = input.channelId && slackInteractionMayUseGrantedChannel(provisioned)
    ? input.sourceChannelMembership === true ||
      await input.transport.channelHasMember(input.channelId, input.userId)
    : false;
  return {
    routing: {
      channelMember,
      fullMember,
    },
    ...(principal ? { principal } : {}),
    ...(identity ? { identity } : {}),
    ...(member.timezone ? { requesterTimezone: member.timezone } : {}),
  };
}

/**
 * Chickpea's welcome for a member opening its Messages tab, once per person,
 * with what they could use then. Guests and Slack Connect users get none.
 */
async function claimChickpeaIntroductionOnMessagesOpen(input: {
  actor: ResolvedAgentRoutingActor;
  workspaceId: string;
  slackUserId: string;
  usable: PrivatelyUsableAgents;
  management: Pick<AppStores['management'], 'claimIntroduction'>;
}): Promise<void> {
  if (!input.actor.principal) return;
  const usable = chickpeaIntroductionUsable(input.usable);
  await input.management.claimIntroduction({
    organizationId: input.actor.principal.organizationId,
    userId: input.actor.principal.userId,
    workspaceId: input.workspaceId,
    slackUserId: input.slackUserId,
    trigger: 'first_interaction',
    ...(usable ? { usable } : {}),
    at: Date.now(),
  }).catch((error) => {
    console.warn('[chickpea] Slack introduction claim failed:', sanitizeError(error));
  });
}

/** The welcome's snapshot. None when Slack confirmed no Agent but could not confirm some. */
function chickpeaIntroductionUsable(usable: PrivatelyUsableAgents): ChickpeaIntroductionUsable | undefined {
  if (usable.agents.length === 0 && usable.incomplete) return undefined;
  const listed = usable.agents.slice(0, CHICKPEA_INTRODUCTION_MAX_AGENTS);
  return {
    agents: listed.map((agent) => {
      const handle = agentSlackHandle(agent)?.handle;
      const purpose = firstSentence(agent.description);
      const channelId = usable.visibleChannels.get(agent.id);
      return {
        name: frontDeskName(agent),
        ...(handle ? { handle } : {}),
        ...(purpose ? { purpose } : {}),
        ...(channelId ? { channelId } : {}),
        // Without the port no Agent app's bot answers its DM.
        ...(agentSlackAppsHost() && agentAppIsLive(agent.slackPresence) ? { ownApp: true as const } : {}),
      };
    }),
    more: usable.agents.length - listed.length,
  };
}

const PROMPTS_FIXED_BY_APP_MANIFEST = 'static_prompts_configured';

const FIRST_PROMPTS = [
  { title: 'Create my first Agent', message: 'Help me create my first Agent. Ask me what my team works on.' },
  { title: 'Ideas for my team', message: 'What kinds of Agents could help my team?' },
  { title: 'Connect a tool', message: 'Which tools can my Agents connect to?' },
];

/** For a person who can already use an Agent. */
const JOINER_PROMPTS = [
  { title: 'What can our Agents do?', message: 'Which Agents can I use, and what does each one do?' },
  { title: 'Set up a new Agent', message: 'Help me set up a new Agent. Ask me what I work on.' },
  { title: 'Connect a tool', message: 'Which tools can my Agents connect to?' },
];

async function openAgentAppHome(input: {
  workspaceId: string;
  event: { user: string; channel?: unknown; tab?: unknown };
  stores: AppStores;
  transport: SlackTransport;
  client: Pick<SlackUiClient, 'assistant'>;
  botUserId?: string;
  platformEnv?: PlatformEnv | undefined;
}): Promise<void> {
  if (!input.botUserId) return;
  const messages = input.event.tab === 'messages';
  const channelId = typeof input.event.channel === 'string' ? input.event.channel : undefined;
  const actor = await resolveAgentRoutingActor({
    workspaceId: input.workspaceId,
    userId: input.event.user,
    botUserId: input.botUserId,
    transport: input.transport,
    stores: input.stores,
  });
  const usable = await listUsableAgentsForActor({
    workspaceId: input.workspaceId,
    userId: input.event.user,
    stores: input.stores,
    transport: input.transport,
    actor,
  });
  await Promise.all([
    messages && channelId
      ? offerSuggestedPrompts(input.client, channelId, usable.agents.length > 0 ? JOINER_PROMPTS : FIRST_PROMPTS)
      : undefined,
    messages
      ? claimChickpeaIntroductionOnMessagesOpen({
          actor,
          workspaceId: input.workspaceId,
          slackUserId: input.event.user,
          usable,
          management: input.stores.management,
        })
      : undefined,
    publishAgentAppHome({
      workspaceId: input.workspaceId,
      userId: input.event.user,
      stores: input.stores,
      transport: input.transport,
      botUserId: input.botUserId,
      actor,
      usable,
      platformEnv: input.platformEnv,
    }),
  ]);
}

async function offerSuggestedPrompts(
  client: Pick<SlackUiClient, 'assistant'>,
  channelId: string,
  prompts: typeof FIRST_PROMPTS,
): Promise<void> {
  try {
    // Without a thread they apply to the whole tab. Slack does not say they
    // persist, so every open sets them again.
    await client.assistant.threads.setSuggestedPrompts({ channel_id: channelId, prompts });
  } catch (error) {
    const code = slackPlatformErrorCode(error) ?? 'unknown';
    if (code !== PROMPTS_FIXED_BY_APP_MANIFEST) {
      console.warn('[chickpea] Slack suggested prompts refused:', code);
    }
  }
}

async function publishAgentAppHome(input: {
  workspaceId: string;
  userId: string;
  stores: AppStores;
  transport: SlackTransport;
  botUserId?: string;
  unavailableNotice?: boolean;
  actor?: ResolvedAgentRoutingActor;
  /** This open's list, when the caller already read it for this actor. */
  usable?: PrivatelyUsableAgents;
  platformEnv?: PlatformEnv | undefined;
}): Promise<void> {
  if (!input.botUserId) return;
  const installation = await input.stores.config.getWorkspaceInstallation(input.workspaceId);
  if (!installation) return;
  const actor = input.actor ?? await resolveAgentRoutingActor({
    workspaceId: input.workspaceId,
    userId: input.userId,
    botUserId: input.botUserId,
    transport: input.transport,
    stores: input.stores,
  });
  const visible = (input.usable ?? await listUsableAgentsForActor({ ...input, actor })).agents;
  await input.transport.publishAppHome({
    userId: input.userId,
    view: agentDirectoryAppHome(visible, {
      unavailableNotice: input.unavailableNotice === true,
      // Without the port no Agent app's bot answers, so its DM would answer nothing.
      ...(agentSlackAppsHost() ? { agentDmTeamId: installation.teamId ?? input.workspaceId } : {}),
      rowExtras: await agentAppHomeRows({
        env: input.platformEnv,
        viewer: { role: actor.principal?.role },
        agents: visible,
      }),
    }),
  });
}

/** The Agents this person may use, as App Home lists them; none for a guest. */
async function listUsableAgentsForActor(input: {
  workspaceId: string;
  userId: string;
  stores: AppStores;
  transport: SlackTransport;
  actor: ResolvedAgentRoutingActor;
}): Promise<PrivatelyUsableAgents> {
  if (!input.actor.routing.fullMember) return { agents: [], incomplete: false, visibleChannels: new Map() };
  const [agents, grants] = await Promise.all([
    input.stores.config.listAgents(),
    input.stores.config.listAgentChannelGrants(input.workspaceId),
  ]);
  return listPrivatelyUsableAgents({
    agents,
    workspaceId: input.workspaceId,
    grants,
    actor: privateAgentActor(input.actor, input.userId),
    transport: input.transport,
  });
}

async function seedAgentAppHomeThread(input: {
  workspaceId: string;
  userId: string;
  agentId: string;
  stores: AppStores;
  transport: SlackTransport;
  platformEnv?: PlatformEnv;
  botUserId?: string;
  deliveryId?: string;
}): Promise<void> {
  if (!input.botUserId) return;
  const installation = await input.stores.config.getWorkspaceInstallation(input.workspaceId);
  if (!installation) return;
  const actor = await resolveAgentRoutingActor({
    workspaceId: input.workspaceId,
    userId: input.userId,
    botUserId: input.botUserId,
    transport: input.transport,
    stores: input.stores,
  });
  if (!actor.routing.fullMember) {
    await publishAgentAppHome({ ...input, unavailableNotice: true });
    return;
  }
  const agent = (await input.stores.config.listAgents()).find(({ id }) => id === input.agentId);
  if (
    !agent || agent.kind !== 'user' || !agent.enabled ||
    agent.lifecycle === 'draft' || agent.lifecycle === 'archived'
  ) {
    await publishAgentAppHome({ ...input, unavailableNotice: true });
    return;
  }
  const grants = await input.stores.config.listAgentChannelGrants(input.workspaceId);
  const access = await resolvePrivateAgentAccess({
    agent,
    workspaceId: input.workspaceId,
    grants,
    actor: privateAgentActor(actor, input.userId),
    transport: input.transport,
  });
  if (access.status !== 'allowed') {
    await publishAgentAppHome({ ...input, unavailableNotice: true });
    return;
  }
  const avatarUrl = await resolvedAgentAvatarUrl(agent, input.stores, input.platformEnv);
  // Without an avatar URL the Agent's replies come from the app itself
  // (selectSlackPresentationOwner), so the starter does too.
  if (!avatarUrl) {
    console.warn('[chickpea] App Home starter posted as the app: the Agent avatar URL is unavailable');
  }
  const dm = await input.transport.openDirectConversation(input.userId);
  const root = await input.transport.postMessage({
    channelId: dm.id,
    text: agentAppHomeStarterMessage(agent.name),
    ...(avatarUrl ? { persona: { name: agent.name, avatarUrl } } : {}),
    ...(input.deliveryId
      ? { idempotencyKey: input.deliveryId }
      : {}),
  });
  const synthetic: NormalizedSlackTurn = {
    workspaceId: input.workspaceId,
    channelId: root.channelId,
    eventId: `app-home:${root.ts}`,
    text: '',
    userId: input.userId,
    messageTs: root.ts,
    threadTs: root.ts,
    source: 'dm_message',
    channelType: 'im',
    contextMode: 'thread',
  };
  const routed = await resolveAgentRoute({
    turn: synthetic,
    surface: 'direct',
    actor: actor.routing,
    config: input.stores.config,
    appHomeAgentId: agent.id,
    authorizeUserAgent: async () => access,
  });
  if (routed.kind === 'routed') {
    await recordDeliveredSlackAgentMessage(
      input.stores.config,
      synthetic,
      routed.assignment,
      { messageTs: root.ts, text: agentAppHomeStarterMessage(agent.name) },
    ).catch(() => {
      console.warn('[chickpea] App Home starter was not added to public context');
    });
  }
}

async function resolvedAgentAvatarUrl(
  agent: ResolvedAssignment['agent'],
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  publicUrl?: Promise<string | undefined>,
): Promise<string | undefined> {
  // Every admitted turn and App Home seed passes here first, with the
  // request's (or the state store's local) stores: the one backfill point.
  const origin = avatarNeedsPublicUrl(agent, platformEnv)
    ? await (publicUrl ?? resolveSlackPublicUrl(platformEnv, stores.settings, stores.identity))
    : undefined;
  return agentAvatarUrlForPresentation(agent, origin, agentAvatarInstallation(platformEnv));
}

function avatarNeedsPublicUrl(agent: ResolvedAssignment['agent'], platformEnv: PlatformEnv | undefined): boolean {
  return !agent.slackPresence?.avatar.url || Boolean(agentAvatarInstallation(platformEnv));
}

export async function postAgentRoutingFeedback(input: {
  turn: NormalizedSlackTurn;
  surface: AssignmentSurface;
  result: Exclude<AgentRoutingResult, { kind: 'ignore' | 'routed' }>;
  client: ReturnType<typeof createSlackWebClient>;
  /** The Agent app bots this delivery answers for: a thread reply naming one names its Agent. */
  appBotUserIds?: readonly string[];
}): Promise<void> {
  const denial = input.result.kind === 'denied' ? input.result : undefined;
  const alternatives = denial?.alternatives.length
    ? ` Available here: ${denial.alternatives.map(({ handle }) => `@${handle}`).join(', ')}.`
    : '';
  const text = denial?.reason === 'temporarily_unavailable'
    ? 'That Agent address could not be verified right now. Try again.'
    : denial?.reason === 'not_workspace_wide'
      ? 'Only Agents everyone in this workspace can use answer in group DMs.'
      : `That Agent is not available here.${alternatives}`;
  if (slackConversationKind(input.turn) === 'mpim') {
    // Only the asker hears why, in their thread; a reaction asked nothing.
    if (input.turn.source === 'reaction_added') return;
    await input.client.chat.postEphemeral({
      channel: input.turn.channelId,
      user: input.turn.userId,
      ...(input.turn.threadTs !== input.turn.messageTs ? { thread_ts: input.turn.threadTs } : {}),
      text,
    });
    return;
  }
  if (input.surface === 'channel') {
    // Explicit base-app and Agent-handle mentions receive a private denial.
    // Ambient roots remain silent, and a denied Agent never becomes visible
    // through the alternatives list.
    const explicitAgentMention = input.turn.source === 'agent_mention' ||
      (input.turn.source === 'implicit_thread_reply' && !turnRequiresOwnedThread(input.turn, input.appBotUserIds));
    if (input.turn.source !== 'app_mention' && !explicitAgentMention) return;
    await input.client.chat.postEphemeral({
      channel: input.turn.channelId,
      user: input.turn.userId,
      text,
    });
    return;
  }
  await input.client.chat.postMessage({
    channel: input.turn.channelId,
    thread_ts: input.turn.threadTs,
    text,
  });
}

async function replyToRefusedMessageOnce(
  state: SlackStateStore,
  msgKey: string,
  reply: () => Promise<void>,
): Promise<void> {
  const key = `${msgKey}:routing-reply`;
  if (!(await state.claim(key))) return;
  try {
    await reply();
  } catch (error) {
    await state.release(key).catch(() => undefined);
    throw error;
  }
}

async function processSlackUserChange(
  payload: SlackEventFixture,
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  credentialRevision: string | null,
): Promise<void> {
  if (payload.event.type !== 'user_change') return;
  // A host's app verified it, so it is checked against the installation's
  // current bot; standalone, against the bundle whose secret verified it.
  const revision = hostedSlackAppOf(platformEnv)
    ? (await readActiveSlackCredentialMetadata(slackInstallationCredentialId(platformEnv), platformEnv))?.revision
    : credentialRevision;
  if (!revision) return;
  const change = {
    identity: stores.identity,
    credentialIdentityId: slackInstallationCredentialId(platformEnv),
    credentialRevision: revision,
    payloadTeamId: payload.team_id,
    apiAppId: payload.api_app_id,
    eventId: payload.event_id,
    event: payload.event,
  };
  await withBetterAuthAccessRevoker({
    control: await stores.identity.getAuthControl(),
    platformEnv,
  }, (betterAuth) => applySlackUserChange({ ...change, ...(betterAuth ? { betterAuth } : {}) }));
}

/**
 * Marks a workspace's installation record revoked after Slack uninstalled the
 * app or revoked its token, once: a record already revoked is left as it is.
 * Every Slack path drops a revoked record's events and clicks. A host that
 * ends an installation calls this with the installation's config store.
 */
export async function markSlackInstallationEnded(
  config: Pick<ConfigStore, 'getWorkspaceInstallation' | 'updateWorkspaceInstallation'>,
  workspaceId: string,
  reason: 'app_uninstalled' | 'tokens_revoked',
): Promise<void> {
  const current = await config.getWorkspaceInstallation(workspaceId);
  if (!current || current.health === 'revoked') return;
  try {
    await config.updateWorkspaceInstallation(
      workspaceId,
      { health: 'revoked', healthDetail: reason },
      current.revision,
    );
  } catch {
    const latest = await config.getWorkspaceInstallation(workspaceId);
    if (!latest || latest.health === 'revoked') return;
    await config.updateWorkspaceInstallation(
      workspaceId,
      { health: 'revoked', healthDetail: reason },
      latest.revision,
    );
  }
}

async function resolveInstallationBotUserId(
  installedBotUserId: string | undefined,
  credentials: ResolvedSlackInstallationCredentials,
  platformEnv: PlatformEnv | undefined,
): Promise<string | undefined> {
  return credentials.botUserId ?? installedBotUserId ?? resolveBotUserId(platformEnv);
}
/** The gateway's execution, unless it names an Agent app or a direct installation's own bot. */
export interface SlackEventExecution {
  transport: SlackTransport;
  client: ReturnType<typeof createSlackWebClient>;
  botUserId: string;
  stores?: AppStores;
  /** The Agent whose own Slack app received this delivery: it runs as that bot on a direct installation. */
  agentApp?: { agentId: string };
  /** A direct installation's own bot, with the credentials its transport was made from. */
  direct?: { credentials: ResolvedSlackInstallationCredentials };
  /** Chickpea's own bot, beside an Agent app's `transport`. */
  installationBot?: SlackTransport;
  /** Where Agents' private-use placements are read when not through `transport` (agentAppPlacementFacts). */
  placementFacts?: PrivateAgentPlacementFacts;
  enqueueTurn?: (job: TurnJob) => Promise<StateRpcResult<null>>;
  /** A durable upstream inbox owns retry when local turn persistence fails. */
  durableIngress?: boolean;
}

class SlackDurableEnqueueError extends Error {
  override readonly name = 'SlackDurableEnqueueError';
}

/**
 * Credential-free ingress for the unlisted shared Slack app. The private
 * gateway authenticates Slack, binds the delivery to one deployment, and
 * sends only this normalized event envelope. The OSS runtime revalidates its
 * durable workspace binding before the event can reach ordinary admission.
 */
export async function processGatewaySlackEnvelope(
  envelope: SlackInboundEnvelope,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedExecution?: {
    stores: AppStores;
    enqueueTurn?(job: TurnJob): Promise<StateRpcResult<null>>;
    durableIngress?: boolean;
  },
): Promise<'accepted' | 'rejected'> {
  const stores = providedExecution?.stores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(envelope.workspaceId);
  if (
    !installation || installation.transportMode !== 'gateway' ||
    installation.health === 'revoked' ||
    !installation.gatewayBindingId || !installation.appId || !installation.botUserId
  ) return 'rejected';
  const gateway = providedClient ?? createGatewayDeploymentClient(platformEnv);
  const binding = await gateway.loadBinding();
  if (
    !binding || binding.bindingId !== installation.gatewayBindingId ||
    binding.workspaceId !== envelope.workspaceId || binding.appId !== installation.appId ||
    binding.botUserId !== installation.botUserId
  ) return 'rejected';
  const transport = createGatewaySlackTransport(gateway);
  const client = createGatewaySlackWebClient(gateway);
  const payload: SlackEventFixture = {
    token: '',
    team_id: envelope.workspaceId,
    api_app_id: installation.appId,
    event_id: envelope.eventId,
    event_time: envelope.eventTime,
    type: 'event_callback',
    event: envelope.event,
  };
  if (envelope.event.type === 'app_home_opened') {
    await openAgentAppHome({
      workspaceId: envelope.workspaceId,
      event: envelope.event,
      stores,
      transport,
      client,
      botUserId: installation.botUserId,
      platformEnv,
    });
    return 'accepted';
  }
  if (envelope.event.type === 'app_context_changed') return 'accepted';
  if (envelope.event.type === 'app_uninstalled' || envelope.event.type === 'tokens_revoked') {
    await markSlackInstallationEnded(stores.config, envelope.workspaceId, envelope.event.type);
    return 'accepted';
  }
  if (envelope.event.type === 'agent_session_stopped') {
    await processSlackStopButton(payload, platformEnv, {
      transport,
      client,
      botUserId: installation.botUserId,
      stores,
    });
    return 'accepted';
  }
  if (envelope.event.type === 'user_change') {
    const change = {
      identity: stores.identity,
      payloadTeamId: envelope.workspaceId,
      apiAppId: installation.appId,
      eventId: envelope.eventId,
      event: envelope.event,
    };
    await withBetterAuthAccessRevoker({
      control: await stores.identity.getAuthControl(),
      platformEnv,
    }, (betterAuth) => applyGatewaySlackUserChange({ ...change, ...(betterAuth ? { betterAuth } : {}) }));
    return 'accepted';
  }
  await processSlackEvent(payload, platformEnv, {
    transport,
    client,
    botUserId: installation.botUserId,
    stores,
    ...(providedExecution?.enqueueTurn ? { enqueueTurn: providedExecution.enqueueTurn } : {}),
    ...(providedExecution?.durableIngress ? { durableIngress: true } : {}),
  }, undefined, undefined, { installation });
  return 'accepted';
}

/**
 * A store admits a direct event on its own ports, in its thread's order: a
 * rate-limited call fails at once, as its wait would end. No bot: record only.
 */
export async function processDirectSlackEvent(
  payload: SlackEventFixture,
  platformEnv: PlatformEnv | undefined,
  ports: {
    stores: AppStores;
    credentials: ResolvedSlackInstallationCredentials;
    botUserId: string | undefined;
    enqueueTurn(job: TurnJob): Promise<StateRpcResult<null>>;
    onRateLimited?(): void;
  },
  installation: WorkspaceInstallation,
): Promise<void> {
  const { stores, credentials, botUserId, enqueueTurn, onRateLimited } = ports;
  const clients = { rejectRateLimitedCalls: true, ...(onRateLimited ? { onRateLimited } : {}) };
  if (!credentials.botToken || !botUserId) {
    const client = credentials.botToken ? { client: createSlackWebClient(credentials.botToken, clients) } : {};
    await processSlackEvent(payload, platformEnv, undefined, undefined, undefined, {
      installation, credentials, recordOnly: { stores, enqueueTurn, ...client },
    });
    return;
  }
  await processSlackEvent(payload, platformEnv, {
    transport: createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings), clients),
    client: createSlackWebClient(credentials.botToken, clients),
    botUserId,
    stores,
    enqueueTurn,
    direct: { credentials },
  }, undefined, undefined, { installation });
}

// The Node relay runs turns in this process and admits their asks and hand-offs here.
registerNodeAgentAskDispatcher(processSlackAgentAsks);
registerNodeFrontDeskDispatcher(processSlackFrontDeskHandoff);
registerNodeSetupWakeAdmitter(admitSetupWake);

/**
 * A turn the host addressed to an Agent: an ask, one of the later Agents a
 * person's message mentioned, or a front-desk takeover. Admitted like a
 * person's message, minus everything only a person's own words may do.
 */
type SlackHostAddressedAdmission = SlackAgentAskAdmission | SlackFrontDeskAdmission;

/** An ask, or one of the later Agents a person's message mentioned: a guest that never takes the thread. */
interface SlackAgentAskAdmission {
  kind: 'ask';
  /** Built by the host: from the asking Agent's delivered message, or from the person's. */
  turn: NormalizedSlackTurn;
  targetAgentId: string;
  /** The turn's claim key and job id, when the message and Agent alone do not name it (a setup's wake). */
  messageKey?: string;
  /**
   * In a DM, the host knows whose DM it is: the turn's `dmBotUserId` names an
   * Agent app's, and its absence means Chickpea's. Admission then asks no
   * app's token which DM this is.
   */
  dmKnown?: true;
  /** Called once the turn is durably queued, before anything else can fail. */
  onQueued?(): void;
  /**
   * The queue of the host that admits the ask, when that host runs inside
   * the state store: it must never enqueue through its own stub.
   */
  enqueueTurn?: SlackEventExecution['enqueueTurn'];
  /**
   * The exchange used every ask it may: pause it, once, in the thread.
   * Only an ask can reach the limit.
   */
  onLimitReached?(client: ReturnType<typeof createSlackWebClient>): Promise<void>;
}

/**
 * The front desk's takeover of Chickpea's root DM thread: the person's own
 * message, admitted again for the Agent Chickpea handed it to or the person
 * picked. It takes the thread over, so routing gets its own seed, and the
 * caller learns how admission went: `duplicate` when this message was
 * already handed over, which admits nothing.
 */
interface SlackFrontDeskAdmission {
  kind: 'takeover';
  turn: NormalizedSlackTurn;
  targetAgentId: string;
  enqueueTurn?: SlackEventExecution['enqueueTurn'];
  outcome: FrontDeskAdmissionOutcome;
}

type FrontDeskAdmissionOutcome = 'admitted' | 'duplicate' | 'refused' | 'failed';

/** Attempts of one host-addressed turn's admission when a dependency fails transiently. */
const AGENT_ASK_ADMISSION_ATTEMPTS = 3;

/**
 * The installation a host-addressed turn (an ask, a front-desk hand-off, or a
 * setup's wake) runs on, and, on a gateway installation, the gateway
 * execution it is admitted through. Undefined when the workspace cannot run
 * a turn now: no healthy chickpea-v1 installation, or a gateway binding that
 * no longer matches it.
 */
async function hostAddressedExecution(
  workspaceId: string,
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  provided: { gatewayClient?: GatewayDeploymentClient; enqueueTurn?: SlackEventExecution['enqueueTurn'] } | undefined,
): Promise<{ installation: WorkspaceInstallation; execution: SlackEventExecution | undefined } | undefined> {
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  if (
    !installation || installation.health === 'revoked' ||
    installation.runtimeContract !== 'chickpea-v1'
  ) return undefined;
  if (installation.transportMode !== 'gateway') return { installation, execution: undefined };
  if (!installation.gatewayBindingId || !installation.appId || !installation.botUserId) return undefined;
  const gateway = provided?.gatewayClient ?? createGatewayDeploymentClient(platformEnv);
  const binding = await gateway.loadBinding();
  if (
    !binding || binding.bindingId !== installation.gatewayBindingId ||
    binding.workspaceId !== workspaceId || binding.appId !== installation.appId ||
    binding.botUserId !== installation.botUserId
  ) return undefined;
  return {
    installation,
    execution: {
      transport: createGatewaySlackTransport(gateway),
      client: createGatewaySlackWebClient(gateway),
      botUserId: installation.botUserId,
      stores,
      ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}),
    },
  };
}

/**
 * Admit the asks one delivered Agent reply made: each Agent whose handle it
 * mentions (at most AGENT_ASK_MAX_TARGETS, in order, never the asker) gets a
 * turn in the same thread. Each turn is admitted like a person's message in
 * that thread, with that person's access, except that no human-only command
 * (approve, stop, check-in, memory) can come from it and it never takes the
 * thread over. A guest's answer that asks nobody, in a chain the thread's
 * own Agent started, is handed back to that Agent the same way, so it can
 * finish the person's request (or stay silent). Only the thread's own Agent
 * is handed answers, and its own reply hands nothing back, so this never
 * loops. Runs where the asking turn ran; failures are logged.
 */
export async function processSlackAgentAsks(
  request: SlackAgentAskRequest,
  platformEnv?: PlatformEnv,
  provided?: {
    stores?: AppStores;
    gatewayClient?: GatewayDeploymentClient;
    enqueueTurn?: SlackEventExecution['enqueueTurn'];
  },
): Promise<void> {
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const { turn: asking } = request;
  const host = await hostAddressedExecution(asking.workspaceId, stores, platformEnv, provided);
  if (!host) return;
  const { installation, execution } = host;
  const agents = await stores.config.listAgents();
  const from = agents.find((agent) => agent.id === request.fromAgentId);
  if (!from) return;
  const byHandle = new Map<string, CustomAgentConfig>();
  const byBotUser = new Map<string, CustomAgentConfig>();
  for (const agent of agents) {
    const address = agentSlackHandle(agent);
    if (agent.kind !== 'user' || !address) continue;
    byHandle.set(address.handle, agent);
    if ('botUserId' in address) byBotUser.set(address.botUserId, agent);
  }
  const targets: Array<{ agent: CustomAgentConfig; delivery: SlackAgentAskRequest['deliveries'][number] }> = [];
  for (const delivery of request.deliveries) {
    const mentioned = [
      ...mentionedHandleWords(delivery.text).map((word) => byHandle.get(word)),
      ...mentionedBotUsers(delivery.text).map((botUserId) => byBotUser.get(botUserId)),
    ];
    for (const agent of mentioned) {
      if (!agent || agent.id === from.id || targets.some((target) => target.agent.id === agent.id)) continue;
      if (targets.length < AGENT_ASK_MAX_TARGETS) targets.push({ agent, delivery });
    }
  }
  // The thread's own Agent, if it started this chain: asks made here carry it,
  // and a guest's answer that asks nobody goes back to it. One that mentions
  // an Agent is a report or a further ask, whose answer comes back later.
  const threadOwnerAgentId = request.fromThreadOwner ? from.id : asking.agentAsk?.threadOwnerAgentId;
  let handedBack = false;
  if (targets.length === 0 && request.answer && threadOwnerAgentId) {
    const owner = agents.find((agent) => agent.id === threadOwnerAgentId);
    if (owner) {
      targets.push({ agent: owner, delivery: request.answer });
      handedBack = true;
    }
  }
  if (targets.length === 0) return;

  const originMessageTs = agentAskOrigin(asking);
  const fromHandle = agentSlackHandle(from)?.handle;
  // An ask is in the asking run's DM, which that run's stored speaker names: its own app's bot, or Chickpea's.
  const dmSpeaker = asking.channelType === 'im' &&
    (asking.speaker?.kind === 'own_bot' || asking.speaker?.kind === 'chickpea_as_agent')
    ? asking.speaker
    : undefined;
  for (const { agent, delivery } of targets) {
    // The asked Agent reads the ask as a person's mention arrives, so quoting it asks nobody.
    const text = slackReadbackText(delivery.text);
    const turn: NormalizedSlackTurn = {
      workspaceId: asking.workspaceId,
      channelId: asking.channelId,
      eventId: `agent-ask:${asking.channelId}:${delivery.messageTs}:${agent.id}`,
      text,
      userId: asking.userId,
      messageTs: delivery.messageTs,
      threadTs: asking.threadTs,
      source: 'agent_mention',
      contextMode: 'thread',
      ...(asking.channelType ? { channelType: asking.channelType } : {}),
      ...(asking.requesterTimezone ? { requesterTimezone: asking.requesterTimezone } : {}),
      ...(dmSpeaker?.kind === 'own_bot' ? { dmBotUserId: dmSpeaker.botUserId } : {}),
      agentAsk: {
        fromAgentId: from.id,
        fromAgentName: from.name,
        ...(fromHandle ? { fromAgentHandle: fromHandle } : {}),
        originMessageTs,
        ...(handedBack
          ? { handedBack: true as const }
          : threadOwnerAgentId ? { threadOwnerAgentId } : {}),
      },
    };
    const payload: SlackEventFixture = {
      token: '',
      team_id: asking.workspaceId,
      api_app_id: installation.appId ?? '',
      event_id: turn.eventId,
      event_time: Math.floor(Number(delivery.messageTs)) || 0,
      type: 'event_callback',
      event: {
        type: 'message',
        channel: asking.channelId,
        ts: delivery.messageTs,
        thread_ts: asking.threadTs,
        user: asking.userId,
        text,
        ...(asking.channelType ? { channel_type: asking.channelType } : {}),
      },
    };
    const admission: SlackAgentAskAdmission = {
      kind: 'ask',
      turn,
      targetAgentId: agent.id,
      ...(dmSpeaker ? { dmKnown: true as const } : {}),
      ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}),
      // A handed-back answer at the limit asked nobody: no pause to announce.
      ...(handedBack ? {} : {
        onLimitReached: (client: ReturnType<typeof createSlackWebClient>) => postAgentAskPause({
          client,
          stores,
          platformEnv,
          turn,
          from,
          ...(asking.speaker ? { speaker: asking.speaker } : {}),
          originMessageTs,
        }),
      }),
    };
    await admitHostAddressedTurn(payload, platformEnv, execution, admission);
  }
}

/** The turn job a setup's wake is queued as: one per setup, whatever the retries. */
export function setupWakeTurnJobId(channelId: string, setupOperationId: string): string {
  return `msg:${channelId}:setup-wake:${setupOperationId}`;
}

/**
 * Wake the Agent that asked for a connection setup, in the Slack thread it
 * asked from, now that the person finished it: one turn, as that person,
 * whose text is Chickpea's note. It is admitted like an ask, so the person's
 * current access and the Agent's routing decide it afresh, it gets its own
 * Run and is metered like a reply, and no human-only command can come from
 * it. Its time is the host's, not a Slack message's. `queued` once its turn
 * is in the thread's queue, on a retry too; `refused` when it was not
 * admitted, and the setup's notice posts instead.
 */
export async function admitSetupWake(
  request: SetupWakeRequest,
  platformEnv?: PlatformEnv,
  provided?: {
    stores?: AppStores;
    gatewayClient?: GatewayDeploymentClient;
    enqueueTurn?: SlackEventExecution['enqueueTurn'];
  },
): Promise<'queued' | 'refused'> {
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const { wake } = request;
  const host = await hostAddressedExecution(request.workspaceId, stores, platformEnv, provided);
  if (!host) return 'refused';
  const { installation, execution } = host;
  const messageKey = setupWakeTurnJobId(request.channelId, request.setupOperationId);
  const messageTs = receiptSlackTs();
  const turn: NormalizedSlackTurn = {
    workspaceId: request.workspaceId,
    channelId: request.channelId,
    eventId: `setup-wake:${request.setupOperationId}`,
    text: wake.note,
    userId: wake.slackUserId,
    messageTs,
    threadTs: request.threadTs,
    source: 'agent_mention',
    contextMode: request.contextMode ?? 'thread',
    ...(wake.conversationKind ? { channelType: wake.conversationKind } : {}),
    setupWake: {
      setupOperationId: request.setupOperationId,
      notice: request.notice,
      ...(request.startedBy ? { startedBy: request.startedBy } : {}),
    },
  };
  const payload: SlackEventFixture = {
    token: '',
    team_id: request.workspaceId,
    api_app_id: installation.appId ?? '',
    event_id: turn.eventId,
    event_time: Math.floor(Number(messageTs)),
    type: 'event_callback',
    event: {
      type: 'message',
      channel: request.channelId,
      ts: messageTs,
      thread_ts: request.threadTs,
      user: wake.slackUserId,
      text: wake.note,
      ...(turn.channelType ? { channel_type: turn.channelType } : {}),
    },
  };
  let queued = false;
  await admitHostAddressedTurn(payload, platformEnv, execution, {
    kind: 'ask',
    turn,
    targetAgentId: wake.agentId,
    messageKey,
    onQueued: () => { queued = true; },
    ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}),
  });
  if (queued) return 'queued';
  // A retry finds the claims an earlier delivery of this wake took: its turn is already queued.
  const view = await stores.slackState.turnJobView?.(messageKey);
  return view !== undefined && view.status !== 'missing' ? 'queued' : 'refused';
}

/**
 * Admit the takeover a delivered front-desk hand-off asked for: Chickpea's
 * line is in the thread before the chosen Agent's turn exists. When the
 * takeover is refused (the person can no longer use that Agent, say) or
 * still fails after its retries, Chickpea says so once in the thread, so the
 * person can mention the Agent instead. Runs where Chickpea's turn ran.
 */
export async function processSlackFrontDeskHandoff(
  request: SlackFrontDeskHandoffRequest,
  platformEnv?: PlatformEnv,
  provided?: {
    stores?: AppStores;
    gatewayClient?: GatewayDeploymentClient;
    enqueueTurn?: SlackEventExecution['enqueueTurn'];
  },
): Promise<void> {
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const host = await hostAddressedExecution(request.turn.workspaceId, stores, platformEnv, provided);
  if (!host) return;
  const { installation, execution } = host;
  const outcome = await admitFrontDeskTakeover({
    origin: request.turn,
    fromAgentId: request.fromAgentId,
    agentId: request.agentId,
    via: 'handoff',
    appId: installation.appId ?? '',
    platformEnv,
    execution,
    ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}),
  });
  if (outcome === 'admitted' || outcome === 'duplicate') return;
  const client = execution?.client ?? await directSlackClient(platformEnv);
  if (!client) return;
  await postFrontDeskFailure({ client, stores, turn: request.turn, agentName: request.agentName }).catch(() => {
    console.warn('[chickpea] front desk failure line was not posted');
  });
}

/**
 * The person's message admitted again for `agentId`, as a takeover of
 * Chickpea's root DM thread. It ends admitted, or refused with the thread
 * still Chickpea's: routing moves the thread before admission can fail, so a
 * takeover that admitted nothing gives the thread back.
 */
async function admitFrontDeskTakeover(input: {
  origin: FrontDeskOrigin;
  fromAgentId: string;
  agentId: string;
  via: 'handoff' | 'click';
  appId: string;
  platformEnv: PlatformEnv | undefined;
  execution: SlackEventExecution | undefined;
  enqueueTurn?: SlackEventExecution['enqueueTurn'];
}): Promise<FrontDeskAdmissionOutcome> {
  const turn = frontDeskTakeoverTurn(input.origin, { fromAgentId: input.fromAgentId, via: input.via });
  const config = (input.execution?.stores ?? resolveStores(input.platformEnv)).config;
  const before = await config.getAgentThreadRoute(turn.workspaceId, turn.channelId, turn.threadTs);
  const admission: SlackFrontDeskAdmission = {
    kind: 'takeover',
    turn,
    targetAgentId: input.agentId,
    outcome: 'refused',
    ...(input.enqueueTurn ? { enqueueTurn: input.enqueueTurn } : {}),
  };
  await admitHostAddressedTurn({
    token: '',
    team_id: turn.workspaceId,
    api_app_id: input.appId,
    event_id: turn.eventId,
    event_time: Math.floor(Number(turn.messageTs)) || 0,
    type: 'event_callback',
    event: {
      type: 'message',
      channel: turn.channelId,
      ts: turn.messageTs,
      thread_ts: turn.threadTs,
      user: turn.userId,
      text: turn.text,
      channel_type: 'im',
    },
  }, input.platformEnv, input.execution, admission);
  if (before && (admission.outcome === 'refused' || admission.outcome === 'failed')) {
    await giveBackFrontDeskThread(config, turn, before, input.agentId).catch((err: unknown) => {
      console.warn('[chickpea] front desk thread was not given back:', sanitizeError(err));
    });
  }
  return admission.outcome;
}

/**
 * Return the thread to its owner before the takeover when the takeover moved
 * it to `agentId` from this message and admitted nothing. A route changed
 * since by anyone else is left alone.
 */
async function giveBackFrontDeskThread(
  config: Pick<ConfigStore, 'getAgentThreadRoute' | 'putAgentThreadRoute'>,
  turn: NormalizedSlackTurn,
  before: AgentThreadRoute,
  agentId: string,
): Promise<void> {
  if (before.agentId === agentId) return;
  const after = await config.getAgentThreadRoute(turn.workspaceId, turn.channelId, turn.threadTs);
  if (
    !after || after.agentId !== agentId || after.ownerIncarnation !== before.ownerIncarnation + 1 ||
    after.handoff?.transferMessageTs !== turn.messageTs || after.handoff.previousAgentId !== before.agentId
  ) return;
  await config.putAgentThreadRoute({
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    threadTs: turn.threadTs,
    agentId: before.agentId,
    agentGeneration: before.agentGeneration,
    ownerIncarnation: after.ownerIncarnation + 1,
  }, after.revision);
}

/** The bot client of a direct installation, for a host post outside any turn. */
async function directSlackClient(platformEnv: PlatformEnv | undefined): Promise<SlackUiClient | undefined> {
  const credentials = await resolveSlackInstallationCredentials(
    slackInstallationCredentialId(platformEnv),
    platformEnv,
  );
  return credentials.botToken ? createSlackWebClient(credentials.botToken) : undefined;
}

/** Chickpea's one line when its hand-off did not go through; it enters the thread record like any reply. */
async function postFrontDeskFailure(input: {
  client: SlackUiClient;
  stores: AppStores;
  turn: NormalizedSlackTurn;
  agentName: string;
}): Promise<void> {
  const { turn } = input;
  const key = `front-desk-failure:${turn.workspaceId}:${turn.channelId}:${turn.messageTs}`;
  if (!(await input.stores.slackState.claim(key))) return;
  // Posted as mrkdwn: an Agent's name is shown as written, never as markup.
  const text = frontDeskFailureLine(escapeMrkdwn(input.agentName));
  let posted: Awaited<ReturnType<SlackUiClient['chat']['postMessage']>>;
  try {
    posted = await input.client.chat.postMessage({ channel: turn.channelId, thread_ts: turn.threadTs, text });
  } catch (error) {
    await input.stores.slackState.release(key).catch(() => undefined);
    throw error;
  }
  if (typeof posted.ts === 'string' && posted.ts) {
    await recordDeliveredSlackAgentMessage(
      input.stores.config,
      turn,
      { runtimeContract: 'chickpea-v1', agentId: CHICKPEA_AGENT_ID },
      { messageTs: posted.ts, text },
    ).catch(() => undefined);
  }
}

/**
 * Admit one turn the host addressed to an Agent (an ask, one of several
 * Agents a person mentioned, or a takeover), retrying a dependency that
 * fails transiently. Its claims were given back on failure, so a retry may
 * admit it again.
 */
async function admitHostAddressedTurn(
  payload: SlackEventFixture,
  platformEnv: PlatformEnv | undefined,
  execution: SlackEventExecution | undefined,
  admission: SlackHostAddressedAdmission,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await processSlackEvent(payload, platformEnv, execution, undefined, admission);
      return;
    } catch (error) {
      const retryable = error instanceof SlackDurableEnqueueError || isRetryableDependencyFailure(error);
      if (!retryable || attempt >= AGENT_ASK_ADMISSION_ATTEMPTS) {
        console.error('[chickpea] agent turn was not admitted:', sanitizeError(error));
        if (admission.kind === 'takeover') admission.outcome = 'failed';
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
    }
  }
}

/**
 * The other Agents one person's message mentioned, admitted after the first
 * one took the thread: each gets its own turn on that message in the same
 * thread queue, in mention order, so each answers after the one before it
 * and sees its reply. They are guests, as when asked; the message's
 * human-only commands stay with the first Agent's turn.
 */
async function admitCoAddressedTurns(input: {
  payload: SlackEventFixture;
  turn: NormalizedSlackTurn;
  platformEnv: PlatformEnv | undefined;
  execution: SlackEventExecution | undefined;
  /** Whether a turn with this ID is queued already; its Agent is then skipped. */
  queued?: (turnJobId: string) => Promise<boolean>;
}): Promise<void> {
  const { turn } = input;
  const addressed = turn.coAddressed;
  // Only the first Agent's turn admits the others; theirs never fan out again.
  if (addressed?.position !== 0) return;
  for (const [position, agent] of addressed.agents.entries()) {
    if (position === 0) continue;
    if (await input.queued?.(askMessageKey(turn.channelId, turn.messageTs, agent.agentId))) continue;
    // Copied field by field: by now admission has stamped the first turn with
    // what only it may carry (an approval, a click, its interaction intent).
    const coTurn: NormalizedSlackTurn = {
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      eventId: `co-addressed:${turn.channelId}:${turn.messageTs}:${agent.agentId}`,
      text: turn.text,
      userId: turn.userId,
      messageTs: turn.messageTs,
      threadTs: turn.threadTs,
      source: turn.source,
      contextMode: 'thread',
      ...(turn.channelType ? { channelType: turn.channelType } : {}),
      ...(turn.requesterTimezone ? { requesterTimezone: turn.requesterTimezone } : {}),
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
      ...(turn.attachmentIntake ? { attachmentIntake: turn.attachmentIntake } : {}),
      coAddressed: { agents: addressed.agents, position },
    };
    await admitHostAddressedTurn(
      { ...input.payload, event_id: coTurn.eventId },
      input.platformEnv,
      input.execution,
      // Only Chickpea's delivery fans a DM message out, so a DM here is Chickpea's.
      { kind: 'ask', turn: coTurn, targetAgentId: agent.agentId, dmKnown: true },
    );
  }
}

/**
 * Another delivery of a message whose first Agent's turn is queued. The
 * delivery that admitted it may have stopped before admitting the other
 * Agents the message named, so this admits each one not queued yet; a
 * delivery after one that finished adds nothing. A message whose claims a
 * stop or a refusal took has no first turn queued, and so no others.
 */
async function resumeCoAddressedTurns(input: {
  admission: Pick<SlackTurnAdmission, 'turn' | 'admitCoAddressedTurns'>;
  state: SlackStateStore;
  msgKey: string;
}): Promise<void> {
  const { state } = input;
  const { turn } = input.admission;
  if (turn.coAddressed?.position !== 0 || !state.turnJobView) return;
  const queued = async (turnJobId: string) => (await state.turnJobView!(turnJobId)).status !== 'missing';
  if (!(await queued(input.msgKey))) return;
  await input.admission.admitCoAddressedTurns(queued);
}

/** The claim key, and the queued turn's ID, of one Agent's turn on a message another Agent's turn holds. */
function askMessageKey(channelId: string, messageTs: string, agentId: string): string {
  return `msg:${channelId}:${messageTs}:ask-${agentId}`;
}

/**
 * The exchange of asks one person's message started reached its limit: the
 * asking Agent says it is pausing, once per exchange, and the thread waits
 * for a person. The note enters the thread record like any Agent reply.
 */
async function postAgentAskPause(input: {
  client: ReturnType<typeof createSlackWebClient>;
  stores: AppStores;
  platformEnv: PlatformEnv | undefined;
  turn: NormalizedSlackTurn;
  from: CustomAgentConfig;
  /** The asking run's speaker, the bot that speaks for `from` in this thread. */
  speaker?: SlackSpeaker;
  originMessageTs: string;
}): Promise<void> {
  const { turn, from } = input;
  const key = `agent-ask-pause:${turn.workspaceId}:${turn.channelId}:${turn.threadTs}:${input.originMessageTs}`;
  if (!(await input.stores.slackState.claim(key))) return;
  console.info('[chickpea] agent ask limit reached; exchange paused');
  let posted: Awaited<ReturnType<typeof input.client.chat.postMessage>>;
  try {
    // The asking Agent's own app's bot carries its name and picture already, and takes no persona.
    const ownBot = await ownBotClient(input.platformEnv, turn.workspaceId, from.id, input.speaker);
    const avatarUrl = ownBot ? undefined : await resolvedAgentAvatarUrl(from, input.stores, input.platformEnv);
    posted = await (ownBot ?? input.client).chat.postMessage({
      channel: turn.channelId,
      thread_ts: turn.threadTs,
      text: AGENT_ASK_PAUSE_TEXT,
      ...(ownBot ? {} : { username: from.name, ...(avatarUrl ? { icon_url: avatarUrl } : {}) }),
    });
  } catch (error) {
    // The note was not posted: give the claim back so the exchange's next
    // refused ask says so. A post Slack accepted but did not acknowledge may
    // then be said twice; a paused exchange nobody can see is worse.
    await input.stores.slackState.release(key).catch(() => undefined);
    throw error;
  }
  if (typeof posted.ts === 'string' && posted.ts) {
    await recordDeliveredSlackAgentMessage(
      input.stores.config,
      turn,
      { runtimeContract: 'chickpea-v1', agentId: from.id },
      { messageTs: posted.ts, text: AGENT_ASK_PAUSE_TEXT },
    ).catch(() => undefined);
  }
}

export async function processGatewayAgentSelection(
  selection: AgentAppHomeSelection,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedStores?: AppStores,
): Promise<'accepted' | 'rejected'> {
  const stores = providedStores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(selection.workspaceId);
  if (
    !installation || installation.transportMode !== 'gateway' ||
    installation.health === 'revoked' ||
    !installation.appId || !installation.botUserId || !installation.gatewayBindingId
  ) return 'rejected';
  const gateway = providedClient ?? createGatewayDeploymentClient(platformEnv);
  const binding = await gateway.loadBinding();
  if (!binding || binding.bindingId !== installation.gatewayBindingId ||
      binding.workspaceId !== selection.workspaceId ||
      binding.appId !== installation.appId ||
      binding.botUserId !== installation.botUserId) return 'rejected';
  await seedAgentAppHomeThread({
    ...selection,
    stores,
    transport: createGatewaySlackTransport(gateway),
    botUserId: installation.botUserId,
  });
  return 'accepted';
}

/** The normalized action still needs the Worker's current installation binding. */
export async function processGatewayPrivateChannelSetup(
  action: GatewayPrivateChannelSetupDelivery,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedStores?: AppStores,
): Promise<'accepted' | 'rejected'> {
  const stores = providedStores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(action.workspaceId);
  if (!installation || installation.transportMode !== 'gateway' ||
      installation.health === 'revoked' || !installation.botUserId || !installation.appId ||
      !installation.gatewayBindingId || installation.gatewayBindingId !== action.bindingId) {
    return 'rejected';
  }
  const gateway = providedClient ?? createGatewayDeploymentClient(platformEnv);
  const binding = await gateway.loadBinding();
  if (!binding || binding.bindingId !== action.bindingId ||
      binding.workspaceId !== action.workspaceId || binding.appId !== installation.appId ||
      binding.botUserId !== installation.botUserId) return 'rejected';
  await completePrivateChannelSetupAction(action, {
    stores,
    transport: createGatewaySlackTransport(gateway),
    client: createGatewaySlackWebClient(gateway),
    botUserId: installation.botUserId,
    ...(platformEnv ? { platformEnv } : {}),
    gateway,
  });
  return 'accepted';
}

type SlackUiClient = ReturnType<typeof createSlackWebClient>;

interface SlackUiContext {
  appId: string;
  platformEnv: PlatformEnv | undefined;
  stores: AppStores;
  client: SlackUiClient;
  transport: SlackTransport;
  /** The gateway this click came through, when it did. */
  gateway?: GatewayDeploymentClient;
  execution?: SlackEventExecution;
  /** The app's own bot user: never a person someone can pick. */
  botUserId?: string;
}

type UiSurfaceState = Required<Pick<SlackStateStore, 'executeUiSurface'>>;

/** A private notice to the person who clicked or submitted, in the card's thread. */
async function sendUiNotice(
  client: SlackUiClient,
  input: { channelId: string | null; userId: string; text: string; threadTs?: string },
): Promise<void> {
  if (!input.channelId) return;
  await client.chat.postEphemeral({
    channel: input.channelId,
    user: input.userId,
    text: input.text,
    ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
  }).catch(() => {
    console.warn('[chickpea] Slack click notice was not delivered');
  });
}

/**
 * A click on a host-namespace control. It resolves against the durable
 * surface, passes the same admission gate as a typed message from the
 * clicker, claims the surface first-wins together with its TurnJob, and then
 * redraws the card from stored state. Refusals are private to the clicker and
 * never consume the control.
 */
async function handleSlackUiAction(input: SlackUiContext & { action: SlackUiAction }): Promise<void> {
  const { action, stores, client } = input;
  const addClick = parseAgentChannelAddClick(action);
  if (addClick) return addRequestedAgentToChannel({ ...input, request: addClick });
  if (isKeyFormAction(action.actionId)) {
    const keyForm = await import('../slack/key-form.ts');
    return keyForm.explainKeyCardClick(keyForm.keyFormContextOf(input), action);
  }
  // A Work Board question's Answer button: host code answers it, never an Agent's turn.
  if (isBoardAnswerAction(action.actionId)) {
    return (await import('../slack/board-ask-modal.ts')).explainBoardAnswerClick(input, action);
  }
  const control = parseUiControl(action);
  // Link buttons also send block_actions, and so does choosing a value in a
  // form's field (in a message or a modal); only Submit answers a form.
  if (!control || control.kind === 'link' || control.kind === 'field') return;
  if (!stores.slackState.executeUiSurface) return;
  const state = stores.slackState as UiSurfaceState;
  // A card set settles card by card: a click is answered for its own card.
  const card = control.kind === 'cards' && control.valueIndex !== undefined ? cardOfSlot(control.valueIndex) : undefined;
  const refuse = async (refusal: UiRefusal, surface?: UiSurfaceRecord) => {
    emitUiInteraction('refused', refusal);
    await sendUiNotice(client, {
      channelId: action.channelId,
      userId: action.userId,
      text: uiRefusalText(refusal, surface, card),
      ...(surface?.threadTs ? { threadTs: surface.threadTs } : {}),
    });
  };
  emitUiInteraction('received');

  let surface = await uiSurfaceRecord(state, { kind: 'get_surface', id: control.surfaceId });
  if (!surface) return refuse('closed');
  if (surface.namespace !== control.namespace || surface.workspaceId !== action.workspaceId) {
    console.warn('[chickpea] Slack click refused: namespace_or_workspace_mismatch');
    return refuse('unavailable');
  }
  if (action.containerType !== 'message' || action.isEphemeral ||
      action.channelId !== surface.channelId || !action.messageTs ||
      (surface.messageTs && surface.messageTs !== action.messageTs)) {
    return refuse('unavailable');
  }
  const messenger = surfaceMessenger(client, surface.channelId);
  const redraw = (next: UiSurfaceRecord | undefined) => next?.spec.kind === 'cards'
    ? redrawClickedCardSet(input, next)
    : redrawUiSurface(messenger, next);
  if (!surface.messageTs) {
    surface = await uiSurfaceRecord(state, {
      kind: 'bind_surface_message', id: surface.id, messageTs: action.messageTs,
      ...(action.message ? { message: action.message } : {}),
    }) ?? surface;
  }
  if (surface.spec.kind === 'agent_choice') {
    return handleAgentChoiceClick({ ...input, surface, spec: surface.spec, choice: control.valueIndex, redraw });
  }
  if (surface.status === 'resolved' || (card !== undefined && cardSettlementsOf(surface)[card])) {
    await redraw(surface);
    return refuse('answered', surface);
  }
  if (surface.status !== 'open' && surface.status !== 'pending_delivery') {
    await redraw(surface);
    return refuse('closed', surface);
  }
  if (surface.expiresAt <= Date.now()) {
    await redraw(await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'expired' }));
    return refuse('closed', surface);
  }
  // A modal control is answered when Slack's request arrives; one that gets
  // here could not open its modal for this person.
  if (isModalControl(control)) {
    return refuse(surfaceMayAnswer(surface, action.userId) ? 'unavailable' : 'wrong_user', surface);
  }
  let answer: InteractiveAnswer | undefined;
  const spec = surface.spec;
  if (spec.kind === 'approval') {
    if (control.valueIndex === undefined) return refuse('unavailable', surface);
    answer = { choice: control.valueIndex };
  } else if (spec.kind === 'form') {
    if (control.kind !== 'form_submit' || formLayout(spec.form) !== 'inline') return refuse('unavailable', surface);
    const read = readFormSubmission(surface, spec.form, action.state);
    if (!read.ok) {
      emitUiInteraction('refused', 'unavailable');
      return sendUiNotice(client, {
        channelId: action.channelId,
        userId: action.userId,
        text: formErrorsText(surface, spec.form, read.errors),
        threadTs: surface.threadTs,
      });
    }
    answer = { choice: 0, values: encodeFormValues(read.values) };
  } else {
    // Ticking a checkbox or choosing in a picker before Submit also sends
    // block_actions; only a complete answer goes on, and nothing is consumed.
    answer = interactiveAnswer(surface, control, action);
    if (!answer) return;
  }
  // A picked bot user would also read as an @mention of the app.
  if (input.botUserId && answerPicksUser(surface, answer, input.botUserId)) return refuse('unavailable', surface);
  const messageTs = microsecondSlackTs(action.actionTs);
  if (!messageTs) return refuse('unavailable', surface);
  const outcome = await admitUiAnswer(input, { surface, answer, userId: action.userId, messageTs });
  let current = await uiSurfaceRecord(state, { kind: 'get_surface', id: surface.id }) ?? surface;
  if (outcome === 'admitted') {
    emitUiInteraction('resolved');
    // Cancel retires the proposal, so a later typed "approve" cannot apply
    // what the card now shows as cancelled. Only the claimed click gets here.
    // One an approval claimed first goes ahead, and the card says so.
    if (spec.kind === 'approval' && spec.approval === 'workspace_change' &&
        approvalChoice(answer.choice) === 'decline') {
      const retired = await stores.management.markChangeSetProposalStale(spec.proposalId, Date.now(), { from: 'pending' })
        .catch(() => void console.warn('[chickpea] cancelled proposal could not be retired'));
      if (retired && retired.status !== 'stale' && current.resolution) {
        current = await uiSurfaceRecord(state, {
          kind: 'settle_surface', id: current.id, resolution: { ...current.resolution, refused: true },
        }) ?? current;
      }
    }
    await redraw(current);
    return;
  }
  if (outcome === 'not_current') {
    await redraw(await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'expired' }));
  } else if (outcome === 'answered' || outcome === 'closed') {
    await redraw(current);
  }
  const answered = current.status === 'resolved' || (card !== undefined && cardSettlementsOf(current)[card]);
  return refuse(answered ? 'answered' : outcome, current);
}

/**
 * A card set redraws inside the answer it rides in: from the clicked message
 * when the click carried it (a direct click), else from the set's copy of
 * it, else read back from the thread within the shared read budget (the
 * gateway forwards no message).
 */
async function redrawClickedCardSet(
  context: SlackUiContext & { action: SlackUiAction },
  surface: UiSurfaceRecord,
): Promise<void> {
  const { action, client, stores, platformEnv } = context;
  const { readCardSetMessage, redrawCardSet } = await import('../slack/ui/card-set-message.ts');
  await redrawCardSet({
    state: stores.slackState,
    surface,
    ...(action.message ? { clicked: action.message } : {}),
    read: () => readCardSetMessage(client, createSlackReadGate({
      state: stores.slackState,
      workspaceId: surface.workspaceId,
      gated: sharesSlackAppReadBudget({ env: platformEnv, client }),
    }), surface),
    update: async (ts, rendered) => {
      await client.chat.update({
        channel: surface.channelId, ts, ...rendered,
      } as unknown as Parameters<SlackUiClient['chat']['update']>[0]);
    },
  });
}

/** How long a claimed pick may take to settle before a later click redraws its card as expired. */
const AGENT_CHOICE_SETTLE_MS = 60_000;

/** A pick that claimed the card moments ago and has not settled yet. */
function agentChoicePickSettling(surface: UiSurfaceRecord): boolean {
  const resolution = surface.resolution;
  return surface.status === 'resolved' && resolution !== undefined && resolution.takenBy === undefined &&
    !resolution.refused && Date.now() - resolution.at < AGENT_CHOICE_SETTLE_MS;
}

/**
 * A pick on the front desk's card. Only the person whose message it is may
 * pick, and anyone else's click does nothing. The first pick claims the
 * card, so a later click admits nothing and only redraws it. The claim then
 * admits that message for the chosen Agent as a takeover, checked live
 * again, and the card settles to what admission did: that Agent taking it,
 * the thread's owner when another takeover came first, or the failure line.
 */
async function handleAgentChoiceClick(input: SlackUiContext & {
  action: SlackUiAction;
  surface: UiSurfaceRecord;
  spec: HostAgentChoiceSpec;
  choice: number | undefined;
  redraw: (surface: UiSurfaceRecord | undefined) => Promise<void>;
}): Promise<void> {
  const { action, surface, spec, stores, choice } = input;
  const state = stores.slackState as UiSurfaceState;
  if (action.userId !== spec.requesterUserId) return;
  if (surface.status !== 'open' && surface.status !== 'pending_delivery') {
    // The click that claimed it redraws the card once its takeover settles.
    if (agentChoicePickSettling(surface)) return;
    return input.redraw(surface);
  }
  const { origin } = spec;
  if (surface.expiresAt <= Date.now() || !origin) {
    return input.redraw(await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'expired' }));
  }
  const option = choice === undefined ? undefined : spec.options[choice];
  if (choice === undefined || !option) return;
  const claim: UiSurfaceResolution = { byUserId: action.userId, at: Date.now(), choice };
  // Another pick claimed the card first; it settles and redraws it.
  if (!(await uiSurfaceRecord(state, { kind: 'claim_surface', id: surface.id, namespace: 'host', resolution: claim }))) {
    return;
  }
  const outcome = await admitFrontDeskTakeover({
    origin: {
      workspaceId: surface.workspaceId,
      channelId: surface.channelId,
      userId: origin.userId,
      text: origin.text,
      messageTs: origin.messageTs,
      threadTs: surface.threadTs,
      channelType: 'im',
      ...(origin.requesterTimezone ? { requesterTimezone: origin.requesterTimezone } : {}),
      ...(origin.attachments ? { attachments: origin.attachments } : {}),
      ...(origin.attachmentIntake ? { attachmentIntake: origin.attachmentIntake } : {}),
    },
    fromAgentId: surface.agentId,
    agentId: option.agentId,
    via: 'click',
    appId: input.appId,
    platformEnv: input.platformEnv,
    execution: input.execution,
  });
  if (outcome === 'admitted') emitUiInteraction('resolved');
  const takenBy = outcome === 'admitted'
    ? choice
    : outcome === 'duplicate'
      ? await agentChoiceOwner(stores.config, surface, spec)
      : undefined;
  await input.redraw(await uiSurfaceRecord(state, {
    kind: 'settle_surface',
    id: surface.id,
    resolution: {
      ...claim,
      ...(takenBy === undefined ? {} : { takenBy }),
      ...(outcome === 'refused' || outcome === 'failed' ? { refused: true as const } : {}),
    },
  }));
}

/** The card's option for whoever answers the thread now, when that is one of them. */
async function agentChoiceOwner(
  config: Pick<ConfigStore, 'getAgentThreadRoute'>,
  surface: UiSurfaceRecord,
  spec: HostAgentChoiceSpec,
): Promise<number | undefined> {
  const route = await config.getAgentThreadRoute(surface.workspaceId, surface.channelId, surface.threadTs);
  const index = spec.options.findIndex(({ agentId }) => agentId === route?.agentId);
  return index >= 0 ? index : undefined;
}

/**
 * A submitted host modal, already closed: valid when Slack's request arrived,
 * or acknowledged by a host before it was checked. It is re-read against the
 * stored surface and then admitted exactly like a click on the card.
 */
async function handleSlackUiViewSubmission(
  input: SlackUiContext & { submission: SlackUiViewSubmission },
): Promise<void> {
  const { submission, stores, client } = input;
  if (submission.callbackId === KEY_FORM_CALLBACK_ID) {
    const keyForm = await import('../slack/key-form.ts');
    return keyForm.saveKeyFromForm(keyForm.keyFormContextOf(input), submission);
  }
  if (submission.callbackId === BOARD_ANSWER_CALLBACK_ID) {
    return (await import('../slack/board-ask-modal.ts')).saveBoardAnswer(input, submission);
  }
  const surfaceId = viewSubmissionSurfaceId(submission);
  if (!surfaceId || !stores.slackState.executeUiSurface) return;
  const state = stores.slackState as UiSurfaceState;
  emitUiInteraction('received');
  const surface = await uiSurfaceRecord(state, { kind: 'get_surface', id: surfaceId });
  const reading = readViewSubmission(submission, surface);
  const refuse = async (refusal: UiRefusal, current: UiSurfaceRecord) => {
    emitUiInteraction('refused', refusal);
    await sendUiNotice(client, {
      channelId: current.channelId,
      userId: submission.userId,
      text: uiRefusalText(refusal, current),
      threadTs: current.threadTs,
    });
  };
  if (!reading.ok) {
    // Its modal has closed: the answer was valid when Slack asked and the card
    // changed since, or the host acknowledged before it was checked. Say so
    // privately, as a late click would.
    if (!surface || surface.namespace !== 'ui' || surface.workspaceId !== submission.workspaceId) return;
    const open = surface.status === 'open' || surface.status === 'pending_delivery';
    if (open && surface.expiresAt > Date.now()) {
      const unsent = unsentModalAnswer(surface, submission);
      emitUiInteraction('refused', unsent.refusal);
      return sendUiNotice(client, {
        channelId: surface.channelId,
        userId: submission.userId,
        text: unsent.text,
        threadTs: surface.threadTs,
      });
    }
    const current = open
      ? await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'expired' }) ?? surface
      : surface;
    await redrawUiSurface(surfaceMessenger(client, current.channelId), current);
    return refuse(current.status === 'resolved' ? 'answered' : 'closed', current);
  }
  if (input.botUserId && answerPicksUser(reading.surface, reading.answer, input.botUserId)) {
    return refuse('unavailable', reading.surface);
  }
  const outcome = await admitUiAnswer(input, {
    surface: reading.surface,
    answer: reading.answer,
    userId: submission.userId,
    messageTs: receiptSlackTs(),
  });
  const current = await uiSurfaceRecord(state, { kind: 'get_surface', id: surfaceId }) ?? reading.surface;
  await redrawUiSurface(surfaceMessenger(client, current.channelId), current);
  if (outcome === 'admitted') {
    emitUiInteraction('resolved');
    return;
  }
  return refuse(current.status === 'resolved' ? 'answered' : outcome, current);
}

/** Why an answer to a still-open card was not sent, once its modal has closed. */
function unsentModalAnswer(
  surface: UiSurfaceRecord,
  submission: SlackUiViewSubmission,
): { refusal: UiRefusal; text: string } {
  if (!surfaceMayAnswer(surface, submission.userId)) {
    return { refusal: 'wrong_user', text: uiRefusalText('wrong_user', surface) };
  }
  const spec = surface.spec;
  if (submission.callbackId === FORM_VIEW_CALLBACK_ID && spec.kind === 'form' && formLayout(spec.form) === 'modal') {
    const read = readFormSubmission(surface, spec.form, submission.state);
    if (!read.ok) return { refusal: 'unavailable', text: formErrorsText(surface, spec.form, read.errors) };
  }
  return { refusal: 'unavailable', text: UNSENT_ANSWER_TEXT };
}

const UNSENT_ANSWER_TEXT = 'Not sent yet. Try again, or reply in the thread instead.';

/**
 * The answer becomes a synthetic message from the person, through the same
 * admission as typed text; the surface is claimed first-wins with its TurnJob.
 */
async function admitUiAnswer(
  context: SlackUiContext,
  input: { surface: UiSurfaceRecord; answer: InteractiveAnswer; userId: string; messageTs: string },
): Promise<SlackUiAdmission['outcome']> {
  const { surface, answer } = input;
  const admission: SlackUiAdmission = {
    surface,
    choice: answer.choice,
    ...(answer.values ? { values: answer.values } : {}),
    outcome: 'unavailable',
  };
  // Each card of a set is answered once; any other surface once.
  const eventId = uiResponseEventId(surface.id, surface.spec.kind === 'cards' ? cardOfSlot(answer.choice) : undefined);
  await processSlackEvent({
    token: '',
    team_id: surface.workspaceId,
    api_app_id: context.appId,
    event_id: eventId,
    event_time: Math.floor(Number(input.messageTs)),
    type: 'event_callback',
    event: {
      type: 'message',
      channel: surface.channelId,
      channel_type: surface.conversationKind === 'im' ? 'im' : 'channel',
      user: input.userId,
      text: uiResponseTurnText(surface, answer, input.userId),
      ts: input.messageTs,
      event_ts: input.messageTs,
      thread_ts: surface.threadTs,
    },
  }, context.platformEnv, context.execution, admission);
  return admission.outcome;
}

/** A modal has no action_ts: the receipt time, with sub-millisecond noise against same-ms collisions. */
function receiptSlackTs(now = Date.now()): string {
  const micros = (now % 1000) * 1000 + Math.floor(Math.random() * 1000);
  return `${Math.floor(now / 1000)}.${String(micros).padStart(6, '0')}`;
}

/** Whether an answer names this user as a picked person. */
function answerPicksUser(surface: UiSurfaceRecord, answer: InteractiveAnswer, userId: string): boolean {
  const spec = surface.spec;
  if (spec.kind === 'form') {
    const values = parseFormValues(answer.values);
    return spec.form.fields.some((field) => (field.type === 'person' || field.type === 'people') &&
      [values[field.key]].flat().includes(userId));
  }
  if (spec.kind === 'question' && answer.choice === QUESTION_OTHER_CHOICE) return false;
  return answer.values?.includes(userId) ?? false;
}

function emitUiInteraction(outcome: 'received' | 'refused' | 'resolved', reason?: UiRefusal): void {
  console.info('[chickpea] slack_ui.click', { outcome, ...(reason ? { reason } : {}) });
}

/** The offer's Add button, or Slack's own Add of an Agent's app bot: Admin's Add to channels, from Slack. */
async function addRequestedAgentToChannel(
  input: Pick<SlackUiContext, 'platformEnv' | 'stores' | 'client' | 'transport' | 'gateway' | 'botUserId' | 'execution'> & {
    request: AgentChannelAddRequest;
    /** A person's Slack Add of the Agent's own bot: once it grants the Agent, Chickpea's bot joins a public Channel too. */
    chickpeaJoins?: true;
  },
): Promise<void> {
  const { request, stores, transport, botUserId, platformEnv } = input;
  const installationBot = input.execution?.agentApp ? input.execution.installationBot : transport;
  if (!botUserId) return;
  await addAgentToChannel(request, {
    claim: (key) => stores.slackState.claim(key),
    resolveActor: () => resolveAgentRoutingActor({
      workspaceId: request.workspaceId,
      userId: request.userId,
      channelId: request.channelId,
      botUserId,
      transport,
      stores,
    }),
    getAgent: (agentId) => stores.config.getAgent(agentId).catch((error: unknown) => {
      if (error instanceof UnknownAgentError) return undefined;
      throw error;
    }),
    identity: stores.identity,
    publish: async (agent, principal) => {
      const prepared = await prepareGeneratedGatewayAgentAvatar({
        workspaceId: request.workspaceId,
        installation: await stores.config.getWorkspaceInstallation(request.workspaceId),
        agent,
        publish: (candidate) =>
          (input.gateway ?? createGatewayDeploymentClient(platformEnv)).publishAvatar(candidate),
        updateAgent: (agentId, patch, revision) => stores.config.updateAgent(agentId, patch, revision),
      });
      const agentApps = agentAppPresenceHooks(platformEnv, stores.settings);
      const published = await new AgentPresenceReconciler({
        config: stores.config,
        transport,
        announce: await livePresenceAnnouncements({
          env: platformEnv, settings: stores.settings, identity: stores.identity,
          management: stores.management, transport,
          // On an Agent app's delivery, `transport` is that app's bot and Chickpea's rides beside it.
          installationBot,
          ...(input.chickpeaJoins && installationBot ? { joiningInstallationBot: installationBot } : {}),
        }),
        ...(agentApps ? { agentApps } : {}),
      }).publish({
        workspaceId: request.workspaceId,
        channelId: request.channelId,
        agentId: prepared.id,
        actorMembershipId: principal.membershipId,
        actorSlackUserId: request.userId,
      });
      if (published.grant.status !== 'active') return published.grant.channelIsPrivate ? 'waiting_private' : 'waiting';
      return published.appBot === 'left_out' ? 'bot_left_out' : 'added';
    },
    adminUrl: async () => {
      const origin = await resolveSlackPublicUrl(platformEnv, stores.settings);
      return origin ? new URL('/admin/agents', origin).toString() : undefined;
    },
    client: input.client,
  });
}

async function processDirectSlackUiAction(
  action: SlackUiAction,
  appId: string,
  platformEnv: PlatformEnv | undefined,
): Promise<void> {
  const context = await directSlackUiContext(action.workspaceId, appId, platformEnv);
  if (context) await handleSlackUiAction({ ...context, action });
}

async function processDirectCreditsAsk(
  action: CreditsAskAction,
  appId: string,
  platformEnv: PlatformEnv | undefined,
): Promise<void> {
  const context = await directSlackUiContext(action.workspaceId, appId, platformEnv);
  if (!context) return;
  const publicUrl = await resolveSlackPublicUrl(platformEnv, context.stores.settings, context.stores.identity);
  const { askOwnersForCredits } = await import('../slack/funding-refusal-reply.ts');
  await askOwnersForCredits(action, {
    identity: context.stores.identity,
    claims: context.stores.slackState,
    client: context.client,
    ...(publicUrl ? { publicUrl } : {}),
    currentRefusal: () => currentFundingRefusal(platformEnv),
  });
}

/** The bound direct installation for a verified interaction, with its bot client. */
async function directSlackUiContext(
  workspaceId: string,
  appId: string,
  platformEnv: PlatformEnv | undefined,
): Promise<SlackUiContext | undefined> {
  const stores = resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  if (!installation || installation.transportMode !== 'direct' ||
      installation.health === 'revoked' ||
      (installation.appId && installation.appId !== appId)) return undefined;
  const credentials = await resolveSlackInstallationCredentials(
    slackInstallationCredentialId(platformEnv),
    platformEnv,
  );
  if (!credentials.botToken) return undefined;
  return {
    appId,
    platformEnv,
    stores,
    client: createSlackWebClient(credentials.botToken),
    transport: createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)),
    ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
  };
}

async function readUiSurface(stores: AppStores, id: string): Promise<UiSurfaceRecord | undefined> {
  if (!stores.slackState.executeUiSurface) return undefined;
  return uiSurfaceRecord(stores.slackState as UiSurfaceState, { kind: 'get_surface', id });
}

/** Opens a Fill in or "Something else…" modal with the click's trigger_id; false when it cannot. */
async function openDirectSlackUiModal(
  action: SlackUiAction,
  appId: string,
  platformEnv: PlatformEnv | undefined,
): Promise<boolean> {
  const context = parseUiControl(action) || isBoardAnswerAction(action.actionId)
    ? await directSlackUiContext(action.workspaceId, appId, platformEnv)
    : undefined;
  return context ? openSlackUiModal(action, context) : false;
}

async function surfaceModalForClick(action: SlackUiAction, context: SlackUiContext): Promise<Record<string, unknown> | undefined> {
  const control = parseUiControl(action);
  if (!control) return undefined;
  return isKeyFormAction(action.actionId)
    ? (await import('../slack/key-form.ts')).keyFormForClick(action, context.stores)
    : modalForClick(action, await readUiSurface(context.stores, control.surfaceId));
}

async function openSlackUiModal(action: SlackUiAction, context: SlackUiContext): Promise<boolean> {
  try {
    const view = isBoardAnswerAction(action.actionId)
      ? await (await import('../slack/board-ask-modal.ts')).boardAnswerFormForClick(action, context.stores)
      : await surfaceModalForClick(action, context);
    if (!view) return false;
    await context.client.views.open({
      trigger_id: action.triggerId,
      view,
    } as unknown as Parameters<typeof context.client.views.open>[0]);
    emitUiInteraction('received');
    return true;
  } catch (error) {
    console.warn('[chickpea] Slack modal did not open:', sanitizeError(error));
    return false;
  }
}

/**
 * A submitted host modal answers Slack in this response: field errors keep the
 * modal open; a valid answer closes it and is admitted after the response.
 * Field errors are this response only when it is the one Slack gets: once a
 * host has acknowledged in its place, the modal is closed, and the answer is
 * checked again after the response, which tells the person what to fix.
 */
async function receiveDirectSlackUiViewSubmission(
  c: Parameters<NonNullable<SlackChannelOptions['interactions']>>[0]['c'],
  submission: SlackUiViewSubmission,
  appId: string,
  platformEnv: PlatformEnv | undefined,
): Promise<Response | undefined> {
  return receiveSlackUiViewSubmission(c, submission, platformEnv, directSlackUiContext(submission.workspaceId, appId, platformEnv));
}

async function receiveSlackUiViewSubmission(
  c: Parameters<NonNullable<SlackChannelOptions['interactions']>>[0]['c'],
  submission: SlackUiViewSubmission,
  platformEnv: PlatformEnv | undefined,
  pendingContext: SlackUiContext | undefined | Promise<SlackUiContext | undefined>,
): Promise<Response | undefined> {
  if (submission.callbackId === KEY_FORM_CALLBACK_ID) {
    const { answerKeyFormSubmission } = await import('../slack/key-form.ts');
    return answerKeyFormSubmission(submission, platformEnv, pendingContext, (context) => {
      detach(c, handleSlackUiViewSubmission({ ...context, submission }).catch((error) => {
        console.error('[chickpea] Slack key form failed:', error instanceof Error ? error.name : 'unknown');
      }));
    });
  }
  if (submission.callbackId === BOARD_ANSWER_CALLBACK_ID) {
    const { answerBoardFormSubmission } = await import('../slack/board-ask-modal.ts');
    return answerBoardFormSubmission(submission, platformEnv, pendingContext, (context) => {
      detach(c, handleSlackUiViewSubmission({ ...context, submission }).catch((error) => {
        console.error('[chickpea] Work Board answer failed:', error instanceof Error ? error.name : 'unknown');
      }));
    });
  }
  const surfaceId = viewSubmissionSurfaceId(submission);
  const [context, surface] = await Promise.all([
    pendingContext,
    surfaceId ? readUiSurface(resolveStores(platformEnv), surfaceId) : undefined,
  ]);
  const reading = readViewSubmission(submission, context ? surface : undefined);
  const ack = slackInteractionAckOf(platformEnv);
  if (!reading.ok && (!ack || ack.claim())) return Response.json(reading.responseAction);
  if (!context) return undefined;
  detach(c, handleSlackUiViewSubmission({ ...context, submission }).catch((error) => {
    console.error('[chickpea] Slack form submission failed:', sanitizeError(error));
  }));
  return undefined;
}

function opensModal(action: SlackUiAction): boolean {
  return isModalControl(parseUiControl(action)) || isKeyFormAction(action.actionId) || isBoardAnswerAction(action.actionId);
}

type GatewayUiExecution = {
  stores: AppStores;
  enqueueTurn?(job: TurnJob): Promise<StateRpcResult<null>>;
  durableIngress?: boolean;
};

/** A normalized gateway click or modal still needs the Worker's current binding. */
async function gatewaySlackUiContext(
  delivery: { workspaceId: string; bindingId: string },
  platformEnv: PlatformEnv | undefined,
  providedClient: GatewayDeploymentClient | undefined,
  providedExecution: GatewayUiExecution | undefined,
): Promise<SlackUiContext | undefined> {
  const stores = providedExecution?.stores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(delivery.workspaceId);
  if (!installation || installation.transportMode !== 'gateway' ||
      installation.health === 'revoked' || !installation.appId || !installation.botUserId ||
      !installation.gatewayBindingId || installation.gatewayBindingId !== delivery.bindingId) {
    return undefined;
  }
  const gateway = providedClient ?? createGatewayDeploymentClient(platformEnv);
  const binding = await gateway.loadBinding();
  if (!binding || binding.bindingId !== delivery.bindingId ||
      binding.workspaceId !== delivery.workspaceId || binding.appId !== installation.appId ||
      binding.botUserId !== installation.botUserId) return undefined;
  const client = createGatewaySlackWebClient(gateway);
  const transport = createGatewaySlackTransport(gateway);
  return {
    appId: installation.appId,
    platformEnv,
    stores,
    client,
    transport,
    gateway,
    botUserId: installation.botUserId,
    execution: {
      transport,
      client,
      botUserId: installation.botUserId,
      stores,
      ...(providedExecution?.enqueueTurn ? { enqueueTurn: providedExecution.enqueueTurn } : {}),
      ...(providedExecution?.durableIngress ? { durableIngress: true } : {}),
    },
  };
}

export async function processGatewayUiAction(
  delivery: GatewayUiActionDelivery,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedExecution?: GatewayUiExecution,
): Promise<'accepted' | 'rejected'> {
  const context = await gatewaySlackUiContext(delivery, platformEnv, providedClient, providedExecution);
  if (!context) return 'rejected';
  await handleSlackUiAction({ ...context, action: delivery });
  return 'accepted';
}

/** A modal the session validated at receipt; admitted like a click on its card. */
export async function processGatewayViewSubmission(
  delivery: GatewayViewSubmissionDelivery,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedExecution?: GatewayUiExecution,
): Promise<'accepted' | 'rejected'> {
  const context = await gatewaySlackUiContext(delivery, platformEnv, providedClient, providedExecution);
  if (!context) return 'rejected';
  await handleSlackUiViewSubmission({ ...context, submission: delivery });
  return 'accepted';
}

async function processDirectPrivateChannelSetup(
  workspaceId: string,
  apiAppId: string | undefined,
  platformEnv: PlatformEnv | undefined,
  complete: (execution: PrivateChannelSetupExecution) => Promise<void>,
): Promise<void> {
  const stores = resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  if (!installation || installation.transportMode !== 'direct' ||
      installation.health === 'revoked' || !installation.appId ||
      installation.appId !== apiAppId) return;
  const credentials = await resolveSlackInstallationCredentials(
    slackInstallationCredentialId(platformEnv), platformEnv,
  );
  const botUserId = await resolveInstallationBotUserId(
    installation.botUserId, credentials, platformEnv,
  );
  if (!credentials.botToken || !botUserId) return;
  await complete({
    stores,
    transport: createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)),
    client: createSlackWebClient(credentials.botToken),
    botUserId,
    ...(platformEnv ? { platformEnv } : {}),
  });
}

interface PrivateChannelSetupExecution {
  stores: AppStores;
  transport: SlackTransport;
  client: ReturnType<typeof createSlackWebClient>;
  botUserId: string;
  platformEnv?: PlatformEnv;
  gateway?: GatewayDeploymentClient;
}

function privateChannelSetupService(execution: PrivateChannelSetupExecution): PrivateChannelSetupService {
  const { stores, transport, botUserId } = execution;
  return new PrivateChannelSetupService({
    config: stores.config,
    management: stores.management,
    resolveActor: (input) => resolveAgentRoutingActor({
      workspaceId: input.workspaceId,
      userId: input.inviterSlackUserId,
      channelId: input.channelId,
      botUserId, transport, stores,
    }),
    lookupChannel: (_workspaceId, channelId) => transport.lookupChannel(channelId),
    prepareGeneratedAvatar: async ({ workspaceId, agent }) => prepareGeneratedGatewayAgentAvatar({
      workspaceId,
      installation: await stores.config.getWorkspaceInstallation(workspaceId),
      agent,
      publish: (candidate) => (execution.gateway ??
        createGatewayDeploymentClient(execution.platformEnv)).publishAvatar(candidate),
      updateAgent: (agentId, patch, revision) => stores.config.updateAgent(agentId, patch, revision),
    }),
    publishAgentChannel: async ({ actor, workspaceId, channelId, agentId }) => {
      const user = await stores.identity.getUser(actor.userId);
      if (!user || user.slackTeamId !== workspaceId || !user.slackUserId) {
        throw new Error('The acting Slack member is no longer available.');
      }
      // Avatar preparation can involve remote work. Recheck authority before
      // the reconciler imports the Channel or writes the pending grant.
      const current = await resolveAgentRoutingActor({
        workspaceId, userId: user.slackUserId, channelId, botUserId, transport, stores,
      });
      const channel = await transport.lookupChannel(channelId);
      if (!current.principal || !current.routing.fullMember ||
          current.principal.membershipId !== actor.membershipId ||
          channel.id !== channelId || !channel.private || !channel.member || channel.archived) {
        throw new Error('Private Channel setup is no longer available.');
      }
      requireAgentChannelPublication(
        current.principal, await stores.config.getAgent(agentId), current.routing.channelMember,
      );
      const agentApps = agentAppPresenceHooks(execution.platformEnv, stores.settings);
      return new AgentPresenceReconciler({
        config: stores.config,
        transport,
        announce: await livePresenceAnnouncements({
          env: execution.platformEnv, settings: stores.settings, identity: stores.identity,
          management: stores.management, transport, installationBot: transport,
        }),
        ...(agentApps ? { agentApps } : {}),
      }).publish({
        workspaceId, channelId, agentId,
        actorMembershipId: current.principal.membershipId,
        actorSlackUserId: user.slackUserId,
      });
    },
  });
}

async function privateChannelSetupAdminUrl(execution: PrivateChannelSetupExecution): Promise<string | undefined> {
  const origin = await resolveSlackPublicUrl(execution.platformEnv, execution.stores.settings);
  return origin ? new URL('/admin/agents', origin).toString() : undefined;
}

async function completePrivateChannelSetupAction(
  action: PrivateChannelSetupAction,
  execution: PrivateChannelSetupExecution,
): Promise<void> {
  // Never send even private feedback to somebody other than this card's inviter.
  const intent = await execution.stores.management.getPrivateChannelSetupIntent(action.setupId);
  if (!intent || !setupIntentBelongsTo(intent, action)) return;
  if (!await execution.stores.slackState.claim(`private-setup:${action.deliveryId}`)) return;
  await answerPrivateChannelSetupClick(action, execution, async () => {
    // An already-completed card can report current truth with its bound choice,
    // even if Slack has since cleared the selector. It cannot publish again.
    const agentId = action.agentId ?? (intent.status === 'completed' ? intent.selectedAgentId : undefined);
    if (agentId) {
      return privateChannelSetupService(execution).add({
        workspaceId: action.workspaceId, channelId: action.channelId,
        inviterSlackUserId: action.userId, setupId: action.setupId, agentId,
      });
    }
    const actor = await resolveAgentRoutingActor({
      workspaceId: action.workspaceId, userId: action.userId, channelId: action.channelId,
      botUserId: execution.botUserId, transport: execution.transport, stores: execution.stores,
    });
    const channel = await execution.transport.lookupChannel(action.channelId);
    if (!actor.principal || !actor.routing.fullMember || !actor.routing.channelMember ||
        actor.principal.userId !== intent.actorUserId ||
        actor.principal.membershipId !== intent.actorMembershipId ||
        actor.principal.organizationId !== intent.organizationId ||
        channel.id !== action.channelId || !channel.private || !channel.member || channel.archived) {
      throw new PrivateChannelSetupError('forbidden');
    }
    return intent.status === 'open' && intent.expiresAt > Date.now()
      ? { kind: 'choose' }
      : { kind: 'unavailable', reason: intent.status === 'open' ? 'expired' : 'used' };
  });
}

/**
 * "Add another Agent" or "Choose an Agent" on a finished card. A fresh setup
 * for the same inviter and Channel replaces it. `begin` repeats every
 * authority check, so the old intent's status does not matter.
 */
async function completePrivateChannelSetupAgain(
  action: PrivateChannelSetupAgainAction,
  execution: PrivateChannelSetupExecution,
): Promise<void> {
  const intent = await execution.stores.management.getPrivateChannelSetupIntent(action.setupId);
  // A pruned intent is still answered, because a response_url reaches only
  // the clicker's own ephemeral message.
  if (intent && !setupIntentBelongsTo(intent, action)) return;
  if (!await execution.stores.slackState.claim(`private-setup-again:${action.deliveryId}`)) return;
  await answerPrivateChannelSetupClick(action, execution, async () => {
    if (!intent) return { kind: 'missing' };
    try {
      const setup = await privateChannelSetupService(execution).begin({
        workspaceId: action.workspaceId, channelId: action.channelId, inviterSlackUserId: action.userId,
      });
      return { kind: 'begun', ...setup };
    } catch (error) {
      // The Channel or install is gone, so another click could only fail the same way.
      if (error instanceof PrivateChannelSetupError && error.code === 'unavailable') return { kind: 'missing' };
      throw error;
    }
  });
}

function setupIntentBelongsTo(
  intent: PrivateChannelSetupIntent,
  click: { workspaceId: string; userId: string; channelId: string },
): boolean {
  return intent.inviterSlackUserId === click.userId &&
    intent.workspaceId === click.workspaceId && intent.channelId === click.channelId;
}

/** Settle one setup click into its reply and deliver it to the clicker alone. */
async function answerPrivateChannelSetupClick(
  click: { channelId: string; userId: string; setupId: string; responseUrl?: string },
  execution: PrivateChannelSetupExecution,
  settle: () => Promise<PrivateChannelSetupOutcome>,
): Promise<void> {
  let outcome: PrivateChannelSetupOutcome;
  try {
    outcome = await settle();
  } catch (error) {
    if (!(error instanceof PrivateChannelSetupError)) {
      console.warn('[chickpea] private Channel setup could not finish:', sanitizeError(error));
    }
    outcome = { kind: 'failed', error };
  }
  const adminUrl = await privateChannelSetupAdminUrl(execution).catch(() => undefined);
  const reply = privateChannelSetupReply(outcome, {
    ...(adminUrl ? { adminUrl } : {}),
    ...(click.responseUrl ? { againSetupId: click.setupId } : {}),
  });
  if (reply.kind === 'silent') return;
  if (reply.kind === 'replace' && click.responseUrl &&
      await replaceSlackActionMessage(click.responseUrl, reply.message)) return;
  // chat.update cannot edit an ephemeral message, so without a response_url the
  // reply is another private message. It never falls back to a public post.
  const body = reply.kind === 'notice' ? { text: reply.text }
    : reply.fallback === 'card' ? reply.message
    : { text: reply.message.text };
  await execution.client.chat.postEphemeral({ channel: click.channelId, user: click.userId, ...body });
}

/**
 * Admit a person's edit of a message whose turn is queued or running, then
 * drive its row like any admitted turn. Repeatable: an edit already admitted
 * is driven again, which converges after a failed wake. No reaction: the
 * message's 👀 and 👍 stay its own row's.
 */
async function steerWithSlackEdit(input: {
  edit: SlackMessageEdit;
  state: SlackStateStore;
  execution: Pick<SlackEventExecution, 'enqueueTurn' | 'durableIngress'> | undefined;
  platformEnv: PlatformEnv | undefined;
}): Promise<void> {
  const { execution, platformEnv } = input;
  let admitted: SlackEditAdmission | undefined;
  try {
    admitted = await input.state.admitEdit?.(input.edit);
  } catch (err) {
    emitSlackEditAdmission({ outcome: 'failed' });
    console.error('[chickpea] edit admission failed:', sanitizeError(err));
    if (isCloudflareTarget() || execution?.durableIngress) {
      throw new SlackDurableEnqueueError('Edit admission failed.');
    }
    return;
  }
  emitSlackEditAdmission({
    outcome: !admitted ? 'unsupported' : admitted.outcome === 'refused' ? admitted.reason : admitted.outcome,
  });
  if (!admitted || admitted.outcome === 'refused') return;
  if (isCloudflareTarget()) {
    const enqueued = await (execution?.enqueueTurn
      ? execution.enqueueTurn(admitted.job)
      : tagStateStub(platformEnv).enqueueTurn(admitted.job));
    if (!enqueued.ok) throw new SlackDurableEnqueueError(enqueued.error.message);
    return;
  }
  const wake = wakeNodeTurnRelay(platformEnv).catch((err) => {
    console.error('[chickpea] node turn wake failed:', sanitizeError(err));
  });
  if (execution?.durableIngress) {
    void wake;
    return;
  }
  await wake;
}

/**
 * Add an admitted message a person typed to its thread's public record. The
 * turn runs either way; without the row, later turns read no copy of the
 * message, and the front desk reads it as deleted and hands it to no Agent.
 */
async function recordAcceptedMessage(...args: Parameters<typeof recordAcceptedSlackHumanMessage>): Promise<void> {
  await recordAcceptedSlackHumanMessage(...args).catch((err: unknown) => {
    console.error(
      '[chickpea] accepted Slack message was not added to public context; later turns will not see it, ' +
        'and the front desk will not hand it to an Agent:',
      sanitizeError(err),
    );
  });
}

async function processSlackEvent(
  payload: SlackEventFixture,
  platformEnv: PlatformEnv | undefined,
  execution?: SlackEventExecution,
  ui?: SlackUiAdmission,
  ask?: SlackHostAddressedAdmission,
  known?: {
    installation: WorkspaceInstallation;
    credentials?: ResolvedSlackInstallationCredentials;
    /** A store's own ports with no bot (processDirectSlackEvent): the record follows the event, nothing more. */
    recordOnly?: Pick<SlackEventExecution, 'stores' | 'enqueueTurn'> & { client?: SlackUiClient };
  },
): Promise<void> {
  // A click is admitted like a message; every early return below is a refusal
  // (its outcome starts at `unavailable`, a takeover's at `refused`).
  const recordOnly = known?.recordOnly;
  const stores = execution?.stores ?? recordOnly?.stores ?? resolveStores(platformEnv);
  const installation = known?.installation ?? await stores.config.getWorkspaceInstallation(payload.team_id);
  if (!installation || installation.health === 'revoked') return;
  // An Agent app's caller checks its installation.
  const transportMode = !execution || execution.direct ? 'direct' : 'gateway';
  if (!execution?.agentApp && installation.transportMode !== transportMode) return;
  // An edit steers its message's turn, then the public record below takes the new text too.
  const edit = ask ? undefined : parseSlackMessageEdit(payload);
  if (edit) await steerWithSlackEdit({ edit, state: stores.slackState, execution: execution ?? recordOnly, platformEnv });
  // The front desk's card holds a copy of the message it offers: an edit or a
  // delete closes it, so a pick never sends words the person took back.
  const takenBack = edit ?? (ask ? undefined : parseSlackMessageDelete(payload));
  const closedChoice = takenBack && await closeAgentChoiceSurface(
    stores.slackState, takenBack.channelId, takenBack.messageTs,
  ).catch(() => {
    console.warn('[chickpea] Agent choice card was not closed after its message changed');
    return undefined;
  });
  if (closedChoice?.messageTs) {
    const client = execution?.client ??
      (recordOnly ? recordOnly.client : await directSlackClient(platformEnv).catch(() => undefined));
    if (client) await redrawUiSurface(surfaceMessenger(client, closedChoice.channelId), closedChoice);
  }
  if (
    !ask &&
    installation.runtimeContract === 'chickpea-v1' &&
    payload.event.type === 'message' &&
    await reconcileSlackPublicContextMutation(
      stores.config,
      payload.team_id,
      payload.event,
    )
  ) return;
  // Every bot Chickpea answers as here is itself: the installation's, and each Agent app's.
  const appBots = ask ? [] : await listAgentAppBots(stores.config, installation);
  const tenantBots = ask || !agentSlackAppsHost() ? [] : tenantBotUserIds(appBots, installation.botUserId);
  const threadRoutes = new Map<string, AgentThreadRoute | undefined>();
  const threadRoute = async (channelId: string, threadTs: string) => {
    const key = `${channelId}:${threadTs}`;
    if (threadRoutes.has(key)) return threadRoutes.get(key);
    const route = await stores.config.getAgentThreadRoute(payload.team_id, channelId, threadTs);
    threadRoutes.set(key, route);
    return route;
  };
  if (!ask && installation.runtimeContract === 'chickpea-v1' && payload.event.type === 'message') {
    await recordAgentThreadMessage(stores.config, payload.team_id, payload.event, {
      ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
      siblingBotUserIds: tenantBots,
      siblingAppIds: agentAppSiblings(appBots).siblingAppIds,
    }, threadRoute);
  }
  if (recordOnly) return;
  const credentials = execution
    ? execution.direct?.credentials ?? ({ connectionRevision: null } as ResolvedSlackInstallationCredentials)
    : known?.credentials ??
      await resolveSlackInstallationCredentials(slackInstallationCredentialId(platformEnv), platformEnv);

  if (payload.event.type === 'member_joined_channel') {
    const behavior = await resolveSlackBehaviorSettings(platformEnv, stores.settings);
    await handleMemberJoinedChannel(
      payload,
      stores,
      platformEnv,
      installation.botUserId,
      credentials,
      behavior.welcomeOnJoin.value,
      execution,
    );
    return;
  }

  const resolvedBotUserId = execution?.botUserId ??
    await resolveInstallationBotUserId(installation.botUserId, credentials, platformEnv);
  const siblingBotUserIds = tenantBots.filter((id) => id !== resolvedBotUserId);
  // A host-addressed turn is built by the host: an ask's from a delivered
  // Agent reply, which Slack event normalization would ignore as an
  // app-authored post; a co-addressed one from the person's normalized turn.
  const normalization = ask
    ? { status: 'runnable' as const, turn: ask.turn }
    : normalizeSlackTurn(payload, {
        ...(resolvedBotUserId ? { botUserId: resolvedBotUserId } : {}),
        ...(siblingBotUserIds.length ? { siblingBotUserIds } : {}),
      });
  if (normalization.status !== 'runnable') return;
  await admitSlackTurn({
    turn: normalization.turn,
    eventId: payload.event_id,
    files: slackEventFiles(payload.event),
    installation,
    stores,
    credentials,
    botUserId: resolvedBotUserId,
    siblingBotUserIds,
    appBots,
    threadRoute,
    platformEnv,
    execution,
    ui,
    ask,
    admitCoAddressedTurns: (queued) => admitCoAddressedTurns({
      payload, turn: normalization.turn, platformEnv, execution, ...(queued ? { queued } : {}),
    }),
  });
}

/**
 * One normalized turn and the installation it runs on, ready for admission.
 * Slack ingress builds it from a delivery; any other caller builds the turn
 * itself and names its own event.
 */
export interface SlackTurnAdmission {
  turn: NormalizedSlackTurn;
  /** Names the delivery: its claim is `evt:<eventId>`, so one event is admitted once. */
  eventId: string;
  /** The message's files as Slack sent them, for the thread record. */
  files: unknown;
  installation: WorkspaceInstallation;
  stores: AppStores;
  credentials: ResolvedSlackInstallationCredentials;
  /** The bot that heard the turn. Without one nothing is admitted. */
  botUserId: string | undefined;
  /** The installation's other bots that are Chickpea too. */
  siblingBotUserIds: string[];
  appBots: AgentAppBot[];
  threadRoute(channelId: string, threadTs: string): Promise<AgentThreadRoute | undefined>;
  platformEnv: PlatformEnv | undefined;
  execution: SlackEventExecution | undefined;
  /** A click or form answer: admitted with its surface claim, never as typed words. */
  ui: SlackUiAdmission | undefined;
  /** The Agent the host addressed this turn to: a trusted target that replaces mention-based selection. */
  ask: SlackHostAddressedAdmission | undefined;
  /** Admit the other Agents the message mentioned. The caller owns that fan-out. */
  admitCoAddressedTurns(queued?: (turnJobId: string) => Promise<boolean>): Promise<void>;
}

/**
 * How admission left a turn. `duplicate`: its claims were held already, by an
 * earlier delivery of the same event or message. `not_admitted`: nothing was
 * queued, whether the turn was ignored, refused, answered at admission (a
 * stop or check-in), or joined to a queued turn.
 */
export type SlackTurnAdmissionOutcome =
  | { kind: 'admitted'; turnJobId: string; runId?: string }
  | { kind: 'duplicate' }
  | { kind: 'not_admitted' };

const NOT_ADMITTED: SlackTurnAdmissionOutcome = { kind: 'not_admitted' };
const DUPLICATE: SlackTurnAdmissionOutcome = { kind: 'duplicate' };

/**
 * Admit one normalized turn: resolve its requester, route it to an Agent,
 * check that person's access, decide what only admission may decide (a
 * command, an approval, a stop), then claim it and queue its TurnJob.
 */
export async function admitSlackTurn(input: SlackTurnAdmission): Promise<SlackTurnAdmissionOutcome> {
  const { turn, installation, stores, credentials, platformEnv, execution, ui, ask, siblingBotUserIds, threadRoute } = input;
  const resolvedBotUserId = input.botUserId;
  if (ui) {
    turn.uiResponse = {
      surfaceId: ui.surface.id,
      namespace: ui.surface.namespace,
      kind: ui.surface.spec.kind,
      choice: ui.choice,
      ...(ui.values?.length ? { values: ui.values } : {}),
    };
  }
  const state = stores.slackState;
  const liveChannelConfig = liveChannelConfigurationEnabled(platformEnv);
  const candidateTurn = turn.source === 'reaction_added';
  let threadKey = slackThreadKey(turn);

  // d. Claim BOTH the event id and the (channel, message-ts) so the
  //    app_mention + message fan-out for a single mention replies once.
  const evtKey = `evt:${input.eventId}`;
  // Several Agents can answer one message (asked by a reply, or mentioned
  // together by a person): each Agent's turn on it is its own.
  const msgKey = ask
    ? ask.kind === 'takeover'
      ? frontDeskTakeoverKey(turn.channelId, turn.messageTs)
      : ask.messageKey ?? askMessageKey(turn.channelId, turn.messageTs, ask.targetAgentId)
    : `msg:${turn.channelId}:${turn.messageTs}`;

  const runtimeTransport = execution?.transport ?? (
    credentials.botToken ? createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)) : undefined
  );
  const runtimeClient = execution?.client ?? (
    credentials.botToken ? createSlackWebClient(credentials.botToken) : undefined
  );
  if (turn.source === 'reaction_added') {
    if (!runtimeClient || !(await resolveReactionTargetContext(turn, runtimeClient))) {
      await state.claim(evtKey);
      await state.claim(msgKey);
      return NOT_ADMITTED;
    }
    threadKey = slackThreadKey(turn);
  }

  // Implicit thread replies require a thread this app already started (a
  // prior mention/DM). An unknown thread key produces nothing on the wire
  // (S13). With the file-backed state store the registry survives restarts;
  // `:memory:` keeps the old process-local semantics. Checked before any
  // claim, or any Slack read, so a dropped reply stays fully silent.
  if (
    !ask &&
    turnRequiresOwnedThread(turn, siblingBotUserIds) &&
    !(await threadRoute(turn.channelId, turn.threadTs))
  ) {
    return NOT_ADMITTED;
  }
  if (!runtimeTransport || !runtimeClient || !resolvedBotUserId) return NOT_ADMITTED;
  const member = runtimeTransport.lookupMember(turn.userId);
  void member.catch(() => undefined);
  let conversation: SlackConversation | undefined;
  try {
    conversation = await resolveTurnConversation(turn, runtimeTransport);
  } catch (err) {
    if (isRetryableDependencyFailure(err)) throw err;
    console.warn('[chickpea] turn conversation unavailable:', sanitizeError(err));
    return NOT_ADMITTED;
  }
  const surface = slackTurnSurface(turn);
  const channelFacts = surface !== 'channel'
    ? undefined
    : conversation ? Promise.resolve(conversation) : runtimeTransport.lookupChannel(turn.channelId);
  void channelFacts?.catch(() => undefined);

  const routed = await resolveAdmissionAssignment({
    admission: input,
    resolvedBotUserId,
    runtimeTransport,
    runtimeClient,
    member,
    conversation,
    surface,
    channelFacts,
    state,
    evtKey,
    msgKey,
    threadKey,
  });
  if (!routed) return NOT_ADMITTED;
  let { assignment } = routed;
  const {
    routedBaseAssignment,
    routedHandoff,
    agentRoutingActor,
    agentSourceVisibility,
    liveChannelName,
    hearingBotNotInChannel,
    routedReads,
  } = routed;

  // Direct-message assignments are intentionally live rather than snapshotted,
  // so attach the same non-secret credential attribution at admission time.
  // A model-resolution error still follows the existing sanitized-failure path.
  if (!assignment.modelCredential) {
    try {
      if (assignment.model) {
        const modelCredential = await resolveModelCredentialAttribution(
          assignment.model,
          platformEnv,
          stores.settings,
          stores.usage,
        );
        if (modelCredential) assignment = { ...assignment, modelCredential };
      }
    } catch {
      // Reporting enrichment cannot change whether the turn is admitted.
    }
  }
  if (
    assignment.runtimeContract === 'chickpea-v1' &&
    slackConversationKind(turn) === 'im' &&
    turn.messageTs === turn.threadTs
  ) {
    // A user-Agent root is a new owned conversation, not an invitation to
    // hydrate unrelated Agent roots from the shared base-app DM history. A
    // group DM root reads the group's recent messages, as a Channel root does.
    turn.contextMode = 'thread';
  }
  // Resolve actor/source truth only after assignment succeeds. This keeps an
  // unassigned channel's established zero-Slack-API behavior intact while
  // still authorizing before any canonical content or Run is written.
  const { botToken } = credentials;
  const slackClient = runtimeClient;
  if (
    turn.source === 'reaction_added' &&
    (!slackClient || !(await resolveReactionTargetContext(turn, slackClient)))
  ) {
    await state.claim(evtKey);
    await state.claim(msgKey);
    return NOT_ADMITTED;
  }
  threadKey = slackAgentThreadKey(turn, assignment);
  turn.activeWorkAtAdmission = await (routedReads?.activeWork ?? state.isActiveWork(threadKey));
  const commandAddress = {
    botUserId: resolvedBotUserId,
    ...agentSlackAddress(assignment.agent),
  };
  // A message a person typed: neither a click nor an Agent's ask. Only such
  // a message can run a command, approve, stop, check in, or answer a
  // browser step; an Agent's words never do, whatever they say.
  const typedByPerson = !ui && !ask;
  let deterministicCommand = typedByPerson && (Boolean(parseMemoryCommand(turn.text)) ||
    (isRoutineSlackTurn(turn) && Boolean(parseRoutineCommand(turn.text, commandAddress))));
  let admissionTruth: SlackAdmissionTruth = {
    eligible: false,
    reason: 'slack_truth_unavailable',
  };
  let admittedActorMembershipId = agentRoutingActor?.principal?.membershipId;
  let admittedIdentity = agentRoutingActor?.identity;
  let admittedRequesterTimezone = agentRoutingActor?.requesterTimezone;
  if (agentRoutingActor && agentSourceVisibility) {
    admissionTruth = {
      eligible: true,
      reason: 'eligible',
      sourceVisibility: agentSourceVisibility,
      actorTrustTier: 'member',
    };
  } else if (botToken && resolvedBotUserId) {
    try {
      admissionTruth = await resolveSlackAdmissionTruth(
        turn,
        resolvedBotUserId,
        slackAdmissionTruthReader(botToken),
        async (user) => {
          admittedRequesterTimezone = user.timezone;
          const authControl = await stores.identity.getAuthControl();
          // Slack can be connected before the workspace Owner finishes the
          // separate product-auth handoff. Preserve that setup/runtime lane;
          // automatic member authority begins only once Slack auth is active.
          if (authControl?.authMode !== 'slack_active') return true;
          const member = await provisionSlackInteractionMember({
            identity: stores.identity,
            slackTeamId: turn.workspaceId,
            botUserId: resolvedBotUserId,
            user,
          });
          if (
            'resolution' in member && member.resolution &&
            (member.outcome === 'provisioned' || member.outcome === 'active') &&
            member.resolution.membership.status === 'active'
          ) {
            admittedActorMembershipId = member.resolution.membership.id;
            admittedIdentity = member.resolution;
          }
          return member.outcome === 'provisioned' || member.outcome === 'active';
        },
      );
    } catch {
      // Shadow truth is observational in U3. A transient resolver failure must
      // not change the established Slack execution path before authority cutover.
    }
  }
  if (admissionTruth.eligible && admittedRequesterTimezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: admittedRequesterTimezone });
      turn.requesterTimezone = admittedRequesterTimezone;
    } catch { /* Do not infer a timezone from invalid profile data. */ }
  }
  if (admissionTruth.eligible && admittedActorMembershipId) {
    turn.actorMembershipId = admittedActorMembershipId;
  }

  // A click is structured data: it never enters the typed approve/stop
  // matching below. Only a host-namespace click on a live host record can
  // stamp an approval, and only after the clicker passed the gate above.
  if (ui) {
    const refusal = admissionTruth.eligible && !candidateTurn
      ? await authorizeUiResponse({
          admission: ui,
          turn,
          assignment,
          actorMembershipId: admittedActorMembershipId,
          stores,
        })
      : 'unavailable';
    if (refusal) {
      ui.outcome = refusal;
      return NOT_ADMITTED;
    }
    turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
    if (turn.managementApprovalProposalId) deterministicCommand = true;
  }

  // An exact "approve" or "stop" answers a browser step this Agent is holding
  // for the same person in the same thread. It is checked before management
  // approvals because it is bound to this thread, and the Agent then runs
  // with the reply (the approved step is bound to this message).
  const browserActionAnswered = typedByPerson && admissionTruth.eligible && !candidateTurn
    ? await admitSlackBrowserActionReply({
        turn,
        assignment,
        settings: stores.settings,
        actorMembershipId: admittedActorMembershipId,
        address: commandAddress,
      })
    : undefined;

  // A stop phrase or check-in typed alone is decided at admission, outside
  // the thread's queue, so it reaches a running (even a stuck) run without a
  // model (KTD1). A plain "stop" that answered a browser step above keeps
  // that meaning (R21). A message addressed to a different Agent (or to
  // @Chickpea in another Agent's thread) hands the thread over and is not
  // steering: routing checked the sender against the new Agent only, and a
  // stop must come from someone who may use the running one (R3). A click or
  // form answer on an interactive surface is never steering. The phrase is
  // read even where steering does not act on it, because a stop phrase handed
  // to another Agent, or heard with no Slack client, is still never an answer
  // to a waiting change.
  const steeringPhrase = typedByPerson ? slackSteeringCommand(turn.text, commandAddress) : undefined;
  const steeringCommand = steeringPhrase && !browserActionAnswered && !candidateTurn && !routedHandoff && slackClient
    ? steeringPhrase
    : undefined;
  if (steeringCommand && slackClient && slackConversationKind(turn) === 'im' &&
      turn.messageTs === turn.threadTs) {
    await steerTopLevelDirectMessage({
      command: steeringCommand,
      turn,
      evtKey,
      msgKey,
      state,
      client: slackClient,
      platformEnv,
    });
    return NOT_ADMITTED;
  }
  // Bound to the routed Agent: another Agent's run (the previous owner's,
  // after a handoff) is steered only once the sender may use that Agent (R3).
  let steering = steeringCommand
    ? slackSteeringRequest(steeringCommand, turnStopThreadKey(turn, assignment), turn, assignment.agentId)
    : undefined;
  const mayUseRunningAgent = (agentId: string) => agentRoutingActor && runtimeTransport
    ? mayUseRunningSlackAgent({
        agentId,
        turn,
        surface,
        actor: agentRoutingActor,
        config: stores.config,
        placementFacts: execution?.placementFacts ?? runtimeTransport,
      })
    : Promise.resolve(false);
  // An eligible message posted while its thread's run is in progress gets
  // Chickpea's 👀 at once, before any model reads it (R12, KTD9). A stop or
  // check-in is answered instead, a reaction or surface click is not a
  // message, and a mention of a different Agent takes the thread over rather
  // than waiting on its run.
  // The receipt is recorded with the message's TurnJob before the reaction is
  // added, so the 👀 always has a turn that removes it.
  const midRun = typedByPerson && !steering && !candidateTurn && !routedHandoff && slackClient
    ? {
        threadKey: turnStopThreadKey(turn, assignment),
        receipt: slackMidRunReceipt({ channelId: turn.channelId, messageTs: turn.messageTs }),
      }
    : undefined;

  // A stop phrase or check-in keeps its host meaning and is never judged.
  const typedApprovalJudged = typedByPerson && !browserActionAnswered && !steeringPhrase &&
    admissionTruth.eligible && Boolean(admittedActorMembershipId);
  const typedApproval = typedApprovalJudged && admittedActorMembershipId
    ? await resolveTypedSlackManagementApproval({
        turn,
        assignment,
        actorMembershipId: admittedActorMembershipId,
        identity: stores.identity,
        ...(admittedIdentity ? { knownIdentity: admittedIdentity } : {}),
        management: stores.management,
        ...(routedReads?.proposal ? { proposal: routedReads.proposal } : {}),
        latestAgentTurnMessageTs: async (query) => await state.latestAgentTurnMessageTs?.(query),
        judge: async (reply) => {
          const requestedModel = assignment.model ?? null;
          const judgment = await classifySlackManagementApproval({ ...reply, requestedModel }, {
            env: platformEnv,
            settings: stores.settings,
            once: () => state.claim(`approval:${msgKey}`),
          });
          await recordInteractionClassifierUsage({
            turn,
            assignment,
            classification: judgment,
            requestedModel,
            surface,
            stores,
            platformEnv,
            operation: 'management_approval',
          }).catch(() => {
            console.warn('[chickpea] approval judgment usage was not recorded');
          });
          return judgment.approval;
        },
      }).catch((err: unknown) => {
        // An exact approval fails the turn as before; other wording stays conversation.
        if (shouldResolveSlackManagementApproval(turn.text)) throw err;
        console.warn('[chickpea] typed approval was not judged:', sanitizeError(err));
        return undefined;
      })
    : undefined;
  if (typedApproval?.kind === 'approve') {
    turn.managementApprovalProposalId = typedApproval.proposalId;
    turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
    deterministicCommand = true;
  }
  // A typed reply that left a change set waiting; the read began at routing.
  if (typedApprovalJudged && !typedApproval &&
      (await routedReads?.proposal?.catch(() => undefined))?.status === 'pending') {
    turn.managementProposalPending = true;
  }
  const declinedProposalId = typedApproval?.kind === 'decline' ? typedApproval.proposalId : undefined;

  // A person handed the thread to another Agent while the chain was out: the
  // answer is already in the thread for that Agent, and nobody is owed it.
  if (turn.agentAsk?.handedBack && assignment.threadGuest === true) {
    console.info('[chickpea] handed-back answer dropped: the thread has a new Agent');
    await state.claim(evtKey);
    await state.claim(msgKey);
    return NOT_ADMITTED;
  }
  // The thread's own Agent, handed a teammate's answer, replies or stays
  // silent: it never opens a checklist or reacts instead.
  const handedBack = isHandedBackTurn(turn, assignment);
  // A setup's wake has no Slack message to react to: it always replies.
  if (handedBack || turn.setupWake) turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
  if (!ui && !deterministicCommand && !browserActionAnswered && !candidateTurn && !handedBack && !turn.setupWake) {
    const immediateIntent = resolveImmediateSlackInteractionIntent({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      eventId: turn.eventId,
      text: turn.text,
      source: turn.source,
      guaranteed: true,
      ...(turn.activeWorkAtAdmission === undefined
        ? {}
        : { activeWork: turn.activeWorkAtAdmission }),
      profileInstructions:
        'instructions' in assignment && typeof assignment.instructions === 'string'
          ? assignment.instructions
          : assignment.agent.instructions,
    });
    if (immediateIntent) turn.interactionIntent = immediateIntent;
  }

  // Inbound reactions are candidates, not durable work.
  if (candidateTurn && !admissionTruth.eligible) {
    console.info(
      `[chickpea] Slack candidate denied: ${admissionTruth.reason} (${turn.source})`,
    );
    await state.claim(evtKey);
    await state.claim(msgKey);
    return NOT_ADMITTED;
  }

  let promotedDecisionKey: string | undefined;
  let promotedClassifierUsage:
    | {
        classification: Awaited<ReturnType<typeof classifySlackInteraction>>;
        requestedModel: string | null;
      }
    | undefined;
  if (!deterministicCommand && candidateTurn) {
    const decisionKey = `decision:${msgKey}`;
    if (!(await state.claim(decisionKey))) return NOT_ADMITTED;
    const releaseClassifier = acquireCandidateClassifier(
      `${turn.workspaceId}:${turn.channelId}`,
    );
    if (!releaseClassifier) {
      await state.claim(evtKey);
      await state.claim(msgKey);
      return NOT_ADMITTED;
    }
    try {
      const { classification, requestedModel } = await classifyCandidateTurn(
        turn,
        assignment,
        platformEnv,
        slackClient as ReturnType<typeof createSlackWebClient>,
        {
          config: stores.config,
          installation: {
            transportMode: installation.transportMode,
            ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
          },
        },
      );
      if (classification.intent.disposition === 'ignore') {
        await recordInteractionClassifierUsage({
          turn,
          assignment,
          classification,
          requestedModel,
          surface,
          stores,
          platformEnv,
        });
        await state.claim(evtKey);
        await state.claim(msgKey);
        return NOT_ADMITTED;
      }
      turn.interactionIntent = classification.intent;
      promotedDecisionKey = decisionKey;
      promotedClassifierUsage = { classification, requestedModel };

      // Candidate classification may take long enough for configuration to
      // change. Re-resolve at promotion; the ensuing TurnJob is the freeze.
      if (surface === 'channel') {
        assignment = await withAdmittedModelCredential(liveChannelConfig
          ? await resolveEffectiveSlackConfig(turn.workspaceId, turn.channelId, {
              agents: stores.config,
              grants: stores.config,
              settings: stores.settings,
            }, process.env, assignment.agentId, platformEnv)
          : await getOrCreateSnapshot(stores.snapshots, threadKey, () =>
              resolveEffectiveSlackConfig(turn.workspaceId, turn.channelId, {
                agents: stores.config,
                grants: stores.config,
                settings: stores.settings,
              }, process.env, assignment.agentId, platformEnv)), platformEnv, stores);
      }
    } finally {
      releaseClassifier();
    }
  }

  // Keep thread behavior frozen while adopting a migrated legacy avatar for
  // this new turn. The admitted Run still freezes that selection for retries.
  if (routedBaseAssignment) {
    assignment = {
      ...assignment,
      agent: refreshLegacyAgentAvatar(assignment.agent, routedBaseAssignment.agent),
    };
  }
  // A thread snapshot freezes the Channel label from its first turn. This
  // turn's usage names the Channel as Slack calls it now.
  if (liveChannelName && assignment.channelLabel !== liveChannelName) {
    assignment = { ...assignment, channelLabel: liveChannelName };
  }
  const assignmentAvatarUrl = await resolvedAgentAvatarUrl(
    assignment.agent,
    stores,
    platformEnv,
    routedReads?.publicUrl,
  );
  // The bot that answers this run, from where it was heard; routing read the Agent's current presence.
  const liveAgent = routedBaseAssignment?.agent.id === assignment.agent.id ? routedBaseAssignment.agent : assignment.agent;
  turn.speaker = await admissionSpeaker({
    turn,
    agentId: assignment.agent.id,
    // Without the port no Agent app's bot answers.
    presence: agentSlackAppsHost() ? liveAgent.slackPresence : undefined,
    hearing: {
      botUserId: resolvedBotUserId,
      agentApp: Boolean(execution?.agentApp),
      ...(ask && !(ask.kind === 'ask' && ask.dmKnown) ? { byHost: true } : {}),
      ...(hearingBotNotInChannel ? { notInChannel: true } : {}),
      ...(execution?.installationBot && installation.botUserId
        ? { installationBot: { botUserId: installation.botUserId, transport: execution.installationBot } }
        : {}),
    },
    env: platformEnv,
  });
  // Admission marked the Agent app's own DM, which no other bot is in.
  if (slackConversationKind(turn) === 'im' && turn.dmBotUserId !== undefined) {
    assignment = { ...assignment, inAgentAppDm: true };
  }

  return commitTurnAdmission({
    admission: input,
    assignment,
    admissionTruth,
    evtKey,
    msgKey,
    threadKey,
    surface,
    liveChannelConfig,
    slackClient,
    speaker: turn.speaker,
    steering,
    midRun,
    mayUseRunningAgent,
    deterministicCommand,
    typedByPerson,
    promotedDecisionKey,
    promotedClassifierUsage,
    assignmentAvatarUrl,
    declinedProposalId,
    browserActionAnswered,
  });
}

/** What routing and the Agent's configuration settled for a turn before anything is claimed. */
interface RoutedAdmission {
  assignment: ResolvedAssignment;
  routedBaseAssignment: ResolvedAssignment | undefined;
  /** A mention of a different Agent hands the thread over: no mid-run 👀 (R12). */
  routedHandoff: boolean;
  agentRoutingActor: ResolvedAgentRoutingActor | undefined;
  agentSourceVisibility: 'public' | 'private' | undefined;
  liveChannelName: string | undefined;
  /** Slack said the bot that heard this turn is not in its Channel; unverified is not the same. */
  hearingBotNotInChannel: boolean;
  routedReads: {
    activeWork: Promise<boolean>;
    proposal?: ReturnType<typeof resolveHostSlackManagementProposal>;
    publicUrl?: Promise<string | undefined>;
  } | undefined;
}

/**
 * Route the turn to an Agent and resolve the configuration it runs with.
 * Undefined when no Agent takes it: ignored, refused (with any feedback
 * already sent), or without a usable assignment.
 */
async function resolveAdmissionAssignment(input: {
  admission: SlackTurnAdmission;
  resolvedBotUserId: string;
  runtimeTransport: SlackTransport;
  runtimeClient: ReturnType<typeof createSlackWebClient>;
  member: ReturnType<SlackTransport['lookupMember']>;
  conversation: SlackConversation | undefined;
  surface: AssignmentSurface;
  channelFacts: Promise<SlackConversation> | undefined;
  state: SlackStateStore;
  evtKey: string;
  msgKey: string;
  threadKey: string;
}): Promise<RoutedAdmission | undefined> {
  const { turn, installation, stores, platformEnv, execution, ui, ask, siblingBotUserIds, appBots } = input.admission;
  const {
    resolvedBotUserId, runtimeTransport, runtimeClient, member, conversation, surface, channelFacts,
    state, evtKey, msgKey, threadKey,
  } = input;
  let assignment: ResolvedAssignment;
  let routedBaseAssignment: ResolvedAssignment | undefined;
  // A mention of a different Agent hands the thread over: no mid-run 👀 (R12).
  let routedHandoff = false;
  let agentRoutingActor: ResolvedAgentRoutingActor | undefined;
  let agentSourceVisibility: 'public' | 'private' | undefined;
  let liveChannelName: string | undefined;
  // Slack said the bot that heard this turn is not in its Channel; unverified is not the same.
  let hearingBotNotInChannel = false;
  let routedReads: {
    activeWork: Promise<boolean>;
    proposal?: ReturnType<typeof resolveHostSlackManagementProposal>;
    publicUrl?: Promise<string | undefined>;
  } | undefined;
  // e. Resolve the config for this turn before canonical admission acquires
  //    the claims. A failure here must not release keys owned by a concurrent
  //    sibling event or Slack retry. Reaction events that cannot resolve a
  //    Slack target are consumed above as transport noise, before config work.
  //    Every newly admitted event resolves current configuration. The durable
  //    TurnJob below freezes that result for retries and an in-flight response;
  //    a later event in the same Slack thread resolves again. Channels remain
  //    fail-closed and never fall through to the global direct-message default.
  try {
    const store = stores.config;
      agentRoutingActor = await resolveAgentRoutingActor({
        workspaceId: turn.workspaceId,
        userId: turn.userId,
        member,
        ...(surface === 'channel' ? { channelId: turn.channelId } : {}),
        ...(surface === 'channel' ? { sourceChannelMembership: true } : {}),
        botUserId: resolvedBotUserId,
        transport: runtimeTransport,
        stores,
      });
      if (conversation?.mpim && conversation.shared) {
        // A group DM shared beyond the workspace gets no Agent's answer.
        agentRoutingActor = {
          ...agentRoutingActor,
          routing: { ...agentRoutingActor.routing, fullMember: false },
        };
      }
      // An Approve or Cancel click answers the Agent that posted the card. A
      // guest's card is answered by that guest, as an ask is.
      const cardAgentId = ui?.surface.namespace === 'host' && ui.surface.spec.kind === 'approval'
        ? ui.surface.agentId
        : undefined;
      const threadAgentId = cardAgentId
        ? (await store.getAgentThreadRoute(turn.workspaceId, turn.channelId, turn.threadTs))?.agentId
        : undefined;
      const guestCardAgentId = threadAgentId && threadAgentId !== cardAgentId ? cardAgentId : undefined;
      const routed = await resolveAgentRoute({
        turn,
        surface,
        actor: agentRoutingActor.routing,
        ...(execution?.agentApp ? { agentApp: execution.agentApp } : {}),
        config: store,
        installation,
        transport: runtimeTransport,
        ...(ask?.kind === 'takeover'
          ? { frontDeskAgentId: ask.targetAgentId }
          : ask
            ? { askAgentId: ask.targetAgentId }
            : guestCardAgentId ? { askAgentId: guestCardAgentId } : {}),
        authorizeUserAgent: async (agent) => resolveTurnAgentAccess({
          agent,
          conversation: slackConversationKind(turn),
          workspaceId: turn.workspaceId,
          grants: await store.listAgentChannelGrants(turn.workspaceId),
          actor: privateAgentActor(agentRoutingActor!, turn.userId),
          transport: execution?.placementFacts ?? runtimeTransport,
        }),
        // The bot that heard this message is in the Channel; another is asked about through it. Chickpea's
        // bot answers for an app Agent whose own bot is not there.
        postingBotInChannel: async (agent) => {
          const chickpea = execution?.agentApp ? installation.botUserId : resolvedBotUserId;
          for (const bot of [agentAppPostingBot(agent), chickpea]) {
            if (!bot) continue;
            if (bot === resolvedBotUserId || await runtimeTransport.channelHasMember(turn.channelId, bot)) return true;
          }
          return !chickpea;
        },
        agentAppAnswersHere: (agent) => agentAppAnswersIn(platformEnv, agent, turn.channelId),
        ...(execution?.agentApp && execution.installationBot && installation.botUserId
          ? { chickpeaBotIsIn: () => chickpeaBotIsMember({ botUserId: installation.botUserId!, transport: execution.installationBot! }, turn.channelId) }
          : {}),
      });
      if (routed.kind === 'ignore') return;
      if (routed.kind !== 'routed' && ui) return;
      // Only a Channel can have an Agent added to it.
      if (routed.kind === 'not_in_channel' && surface === 'channel') {
        const actor = agentRoutingActor;
        await replyToRefusedMessageOnce(state, msgKey, () => offerAgentForChannel({
          workspaceId: turn.workspaceId,
          channelId: turn.channelId,
          userId: turn.userId,
          ...(turn.threadTs !== turn.messageTs ? { threadTs: turn.threadTs } : {}),
          agent: routed.agent,
          ...(routed.postingBotAbsent ? { postingBotAbsent: true } : {}),
          actor,
          identity: stores.identity,
          transport: runtimeTransport,
          client: runtimeClient,
        }));
        return;
      }
      if (routed.kind !== 'routed' && ask) {
        // The asking Agent's teammates list names whom it can reach; an ask
        // that cannot run here is not answered, and nobody is told in Slack.
        console.info(`[chickpea] host-addressed turn not admitted: ${routed.kind === 'denied' ? routed.reason : routed.kind}`);
        if (ask.kind === 'takeover' && routed.kind === 'denied' && routed.reason === 'handed_off') ask.outcome = 'duplicate';
        return;
      }
      if (routed.kind !== 'routed') {
        // Guests and Slack Connect users are refused before this check and
        // keep today's behaviour.
        if (
          routed.kind === 'denied' &&
          (routed.reason === 'not_available' || routed.reason === 'not_workspace_wide') &&
          agentRoutingActor.routing.fullMember &&
          await refuseIneligibleSlackStop({
            turn,
            evtKey,
            msgKey,
            state,
            config: store,
            client: runtimeClient,
            botUserId: resolvedBotUserId,
            runtimeContract: installation.runtimeContract,
          })
        ) return;
        await replyToRefusedMessageOnce(state, msgKey, () => postAgentRoutingFeedback({
          turn,
          surface,
          result: routed,
          client: runtimeClient,
          appBotUserIds: siblingBotUserIds,
        }));
        return;
      }
      routedHandoff = routed.handoff;
      if (routed.coAddressed) turn.coAddressed = routed.coAddressed;
      let routedAssignment = routed.assignment;
      if (routed.handoffFallbackRequired && routed.previousAgentId && routed.route.handoff) {
        const fallbackContext = await hydrateSlackPublicHandoffFallback(
          runtimeClient,
          turn,
          routed.previousAgentId,
          {
            readGate: createSlackReadGate({
              state,
              workspaceId: turn.workspaceId,
              gated: sharesSlackAppReadBudget({ transportMode: installation.transportMode, env: platformEnv }),
            }),
            ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
            agentAppBots: appBots,
          },
        );
        await store.putAgentThreadRoute({
          workspaceId: routed.route.workspaceId,
          channelId: routed.route.channelId,
          threadTs: routed.route.threadTs,
          agentId: routed.route.agentId,
          agentGeneration: routed.route.agentGeneration,
          ownerIncarnation: routed.route.ownerIncarnation,
          handoff: { ...routed.route.handoff, context: fallbackContext },
        }, routed.route.revision);
        routedAssignment = {
          ...routed.assignment,
          ...(fallbackContext.length ? { handoffContext: fallbackContext } : {}),
        };
      }
      // Routing writes the route before admission, so a redelivered root finds
      // it: the thread is still Chickpea's own, from this very message.
      if (
        !ask && !ui && (routed.source === 'default_agent' || routed.source === 'thread_owner') &&
        turn.source === 'dm_message' && installation.runtimeContract === 'chickpea-v1' &&
        routedAssignment.agentId === CHICKPEA_AGENT_ID && frontDeskConversation(turn)
      ) {
        // Frozen with the turn, so the turn's own retries offer the same Agents.
        const frontDesk = await readFrontDeskDirectory({
          workspaceId: turn.workspaceId,
          channelId: turn.channelId,
          actor: privateAgentActor(agentRoutingActor, turn.userId),
          transport: execution?.placementFacts ?? runtimeTransport,
          config: store,
          settings: stores.settings,
          ...(platformEnv ? { platformEnv } : {}),
        }).catch((err: unknown) => {
          if (isRetryableDependencyFailure(err)) throw err;
          console.warn('[chickpea] front desk list unavailable:', sanitizeError(err));
          return undefined;
        });
        if (frontDesk) routedAssignment = { ...routedAssignment, frontDesk };
      }
      routedBaseAssignment = routedAssignment;
      const guestAgent = routedAssignment.threadGuest ? routedAssignment.agent : undefined;
      const snapshotKey = guestAgent ? slackGuestThreadKey(threadKey, guestAgent.id) : threadKey;
      const existingSnapshot = stores.snapshots.get(snapshotKey);
      void existingSnapshot.catch(() => undefined);
      const policyAssignment = await resolveModelPolicyForAssignment(
        routedAssignment, store, stores.settings, process.env, installation, platformEnv,
      );
      const admittedCredential = {
        model: policyAssignment.model,
        credential: resolveModelCredentialAttribution(
          policyAssignment.model, platformEnv, stores.settings, stores.usage,
        ),
      };
      const proposalMembershipId = !ui && !ask && turn.source !== 'reaction_added'
        ? agentRoutingActor.principal?.membershipId
        : undefined;
      routedReads = {
        activeWork: state.isActiveWork(slackAgentThreadKey(turn, routedAssignment)),
        ...(proposalMembershipId
          ? {
              proposal: resolveHostSlackManagementProposal({
                turn,
                assignment: routedAssignment,
                actorMembershipId: proposalMembershipId,
                identity: stores.identity,
                ...(agentRoutingActor.identity ? { knownIdentity: agentRoutingActor.identity } : {}),
                management: stores.management,
              }),
            }
          : {}),
        ...(avatarNeedsPublicUrl(routedAssignment.agent, platformEnv)
          ? { publicUrl: resolveSlackPublicUrl(platformEnv, stores.settings, stores.identity) }
          : {}),
      };
      for (const read of [admittedCredential.credential, ...Object.values(routedReads)]) {
        void read.catch(() => undefined);
      }
      if (channelFacts) {
        const channel = await channelFacts;
        turn.sharedChannel = channel.shared === true;
        if (channel.member && channel.id === turn.channelId &&
            (channel.contextTeamId === undefined || channel.contextTeamId === turn.workspaceId)) {
          turn.channelMembership = { botUserId: resolvedBotUserId, verifiedAt: Date.now() };
        }
        hearingBotNotInChannel = channel.id === turn.channelId && !channel.member;
        agentSourceVisibility = channel.private ? 'private' : 'public';
        liveChannelName = channel.name;
        if (liveChannelName && routedAssignment.channelLabel !== liveChannelName) {
          // The Slack Channel was renamed after this Agent's grant cached its
          // name. Record the current name on the Channel and all its grants; a
          // failed refresh only leaves the previous labels in place.
          await store.refreshChannelLabel(turn.workspaceId, turn.channelId, liveChannelName)
            .catch(() => undefined);
        }
      } else {
        agentSourceVisibility = 'private';
      }
      const frozenAssignment = await withAdmittedModelCredential(await getOrReplaceSnapshotForRoute(
        stores.snapshots,
        snapshotKey,
        guestAgent
          ? {
              agentId: guestAgent.id,
              agentGeneration: guestAgent.configurationGeneration ?? guestAgent.revision,
              modelAttribution: policyAssignment.modelAttribution,
            }
          : { ...routed.route, modelAttribution: policyAssignment.modelAttribution },
        () => effectiveSlackConfigFromAssignment(policyAssignment),
        Date.now,
        existingSnapshot,
      ), platformEnv, stores, admittedCredential);
      assignment = {
        ...frozenAssignment,
        ...(routedAssignment.runtimeContract
          ? { runtimeContract: routedAssignment.runtimeContract }
          : {}),
        ...(routedAssignment.ownerIncarnation
          ? { ownerIncarnation: routedAssignment.ownerIncarnation }
          : {}),
        ...(routedAssignment.handoffContext?.length
          ? { handoffContext: routedAssignment.handoffContext }
          : {}),
        ...(routedAssignment.interactionMode
          ? { interactionMode: routedAssignment.interactionMode }
          : {}),
        ...(routedAssignment.threadGuest ? { threadGuest: true as const } : {}),
        ...(routedAssignment.teammates?.length
          ? { teammates: routedAssignment.teammates }
          : {}),
        ...(routedAssignment.frontDesk ? { frontDesk: routedAssignment.frontDesk } : {}),
      };
  } catch (err) {
    // A model that cannot resolve is NOT fail-closed: admit with a best-effort
    // assignment so the turn still delivers the sanitized provider-failure
    // final (no snapshot is written — a misconfigured-model thread has no
    // usable config to freeze). Everything else (unassigned/disabled channel,
    // disabled DM default) is fail-closed and stays silent.
    if (err instanceof ModelResolutionError) {
      if (!routedBaseAssignment) return;
      assignment = routedBaseAssignment;
    } else if (isRetryableDependencyFailure(err)) {
      // A rate-limited or unreachable Slack/gateway lookup (users.info,
      // conversations.info, ...) or a transient store disconnect is not a
      // configuration decision. Nothing was claimed yet, so throwing lets the
      // durable gateway inbox retry this delivery with backoff instead of
      // completing it; a Slack retry would otherwise dedupe as a duplicate
      // and the mention would be lost.
      console.warn('[chickpea] turn admission deferred:', sanitizeError(err));
      throw err;
    } else {
      console.error('[chickpea] no assignment for turn:', sanitizeError(err));
      // Fail-closed with feedback: the channel stays silent, but the person
      // who explicitly mentioned the bot gets an ephemeral pointer at /admin.
      // Detached so the events ack is not delayed by the Slack Web API call.
      return;
    }
  }
  return {
    assignment,
    routedBaseAssignment,
    routedHandoff,
    agentRoutingActor,
    agentSourceVisibility,
    liveChannelName,
    hearingBotNotInChannel,
    routedReads,
  };
}

/**
 * Claim a decided turn and hand its TurnJob to the queue: canonical
 * admission where the turn is eligible for it, the legacy claims otherwise.
 */
async function commitTurnAdmission(input: {
  admission: SlackTurnAdmission;
  assignment: ResolvedAssignment;
  admissionTruth: SlackAdmissionTruth;
  evtKey: string;
  msgKey: string;
  threadKey: string;
  surface: AssignmentSurface;
  liveChannelConfig: boolean;
  slackClient: ReturnType<typeof createSlackWebClient>;
  /** The bot that answers this run, as admission stamped it on the turn. */
  speaker: SlackSpeaker;
  steering: SlackSteeringAdmission | undefined;
  midRun: { threadKey: string; receipt: TurnMidRunReceipt } | undefined;
  mayUseRunningAgent(agentId: string): Promise<boolean>;
  deterministicCommand: boolean;
  /** A message a person typed: neither a click nor a host-addressed turn. */
  typedByPerson: boolean;
  promotedDecisionKey: string | undefined;
  promotedClassifierUsage:
    | { classification: Awaited<ReturnType<typeof classifySlackInteraction>>; requestedModel: string | null }
    | undefined;
  assignmentAvatarUrl: string | undefined;
  declinedProposalId: string | undefined;
  browserActionAnswered: Awaited<ReturnType<typeof admitSlackBrowserActionReply>> | undefined;
}): Promise<SlackTurnAdmissionOutcome> {
  const { turn, installation, stores, platformEnv, execution, ui, ask } = input.admission;
  const {
    assignment, admissionTruth, evtKey, msgKey, threadKey, surface, liveChannelConfig, slackClient, midRun,
    mayUseRunningAgent, deterministicCommand, typedByPerson, promotedDecisionKey, promotedClassifierUsage,
    assignmentAvatarUrl, declinedProposalId, browserActionAnswered,
  } = input;
  let { steering } = input;
  const state = stores.slackState;
  let claimsHeldByCanonicalAdmission = false;
  // Without canonical admission the turn takes its claims itself.
  const claimLegacyTurn = async (): Promise<boolean> => {
    if (await state.claim(evtKey)) {
      if (await state.claim(msgKey)) return true;
      await state.release(evtKey);
    }
    if (ask?.kind === 'takeover') {
      ask.outcome = 'duplicate';
      return false;
    }
    logTurnAlreadyAdmitted(assignment.agentId, execution);
    await resumeCoAddressedTurns({ admission: input.admission, state, msgKey });
    return false;
  };
  let canonicalRunId: string | undefined;
  let canonicalTurnJob: TurnJob | undefined;
  let midRunReceipt: TurnMidRunReceipt | undefined;
  // Canonical Work admission stores a concrete configured model. A missing
  // model is an operator configuration error, but it must still follow the
  // established legacy turn path so Slack receives one sanitized failure
  // instead of an intake exception and silence.
  let modelReadyForCanonicalAdmission = true;
  modelReadyForCanonicalAdmission = Boolean(turn.managementApprovalProposalId) ||
    Boolean(assignment.model && assignment.modelAttribution);

  // A click resolves its surface inside canonical admission, atomically with
  // its TurnJob; it never takes the legacy claim path that could not.
  if (ui && !(admissionTruth.eligible && modelReadyForCanonicalAdmission)) return NOT_ADMITTED;
  // An ask is admitted canonically or not at all: its limit is counted there.
  // A takeover has no limit and has already moved the thread, so it goes on
  // as a mention of its Agent would.
  if (ask?.kind === 'ask' && !(admissionTruth.eligible && modelReadyForCanonicalAdmission)) {
    console.info('[chickpea] host-addressed turn not admitted: not_eligible');
    return NOT_ADMITTED;
  }
  if (admissionTruth.eligible && modelReadyForCanonicalAdmission) {
    emitManagementMetric('live_revision.admission', {
      surface,
      action: surface === 'channel' && !liveChannelConfig ? 'snapshot' : 'live',
      outcome: 'admitted',
    });
    const selectedExecution = selectSlackExecutionAuthority({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      assignment,
      egressPolicy: DEFAULT_EGRESS_POLICY,
      legacyOnlyTurn: deterministicCommand,
      ...(platformEnv ? { env: platformEnv } : {}),
    });
    const admission = prepareSlackShadowAdmission({
      turn,
      assignment,
      sourceVisibility: admissionTruth.sourceVisibility,
      admittedAt: Date.now(),
      executionAuthority: selectedExecution.authority,
    });
    canonicalTurnJob = {
      id: msgKey,
      evtKey,
      msgKey,
      turn,
      assignment,
      runId: admission.run.id,
      executionAuthority: admission.run.executionAuthority,
    };
    const sessionGeneration = slackSessionGenerationFromTimestamp(turn.messageTs);
    const owner = selectSlackPresentationOwner({
      installationHealth: installation.health,
      agentId: assignment.agent.id,
      agentName: assignment.agent.name,
      speaker: input.speaker,
      conversationKind: slackConversationKind(turn),
      ...(assignmentAvatarUrl ? { avatarUrl: assignmentAvatarUrl } : {}),
      ...(assignment.agent.slackPresence
        ? { slackPresence: assignment.agent.slackPresence }
        : {}),
    });
    const admittedActivity = initialActivityStatus(
      turn.interactionIntent?.disposition === 'work'
        ? turn.interactionIntent.checklist
        : undefined,
      turn.text,
    );
    const semanticActivityEnabled = slackSemanticActivityStatusEnabled(platformEnv);
    // A stop or check-in the thread's run took is settled outside the catch:
    // a failure there has given the claims back already, for the gateway's
    // retry. When its run ended meanwhile, the message is admitted again as
    // an ordinary turn, its claims given back first since the admission
    // takes them itself.
    for (;;) {
      let steered: TurnSteeringInterception | undefined;
      try {
        const result = await state.admitCanonical({
          evtKey,
          msgKey,
          threadKey,
          admission,
          turnJob: canonicalTurnJob,
          ...(steering ? { steering } : {}),
          ...(midRun ? { midRun } : {}),
          ...(ask?.turn.agentAsk ? { agentAskLimit: AGENT_ASK_TURN_LIMIT } : {}),
          presentation: {
            schemaVersion: 3,
            root: {
              workspaceId: turn.workspaceId,
              channelId: turn.channelId,
              threadTs: turn.threadTs,
              requesterUserId: turn.userId,
            },
            owner,
            sessionGeneration,
            ...(semanticActivityEnabled
              ? {
                  currentActivity: {
                    kind: admittedActivity.kind,
                    action: admittedActivity.action,
                    object: admittedActivity.object,
                    family: admittedActivity.family,
                    phase: admittedActivity.phase,
                    generation: sessionGeneration,
                    sequence: 1,
                    operation: {
                      operationId: opaqueId(
                        'activity',
                        `${admission.run.id}:${canonicalTurnJob.id}:1`,
                      ),
                      certainty: 'pending' as const,
                    },
                  },
                }
              : {}),
            ...(turn.interactionIntent?.disposition === 'work'
              ? { taskLabels: turn.interactionIntent.checklist }
              : {}),
          },
          ...(ui
            ? {
                uiSurfaceClaim: {
                  surfaceId: ui.surface.id,
                  namespace: ui.surface.namespace,
                  resolution: {
                    byUserId: turn.userId,
                    at: Date.now(),
                    choice: ui.choice,
                    ...(ui.values?.length ? { values: ui.values } : {}),
                    // The run this press starts, so get_agent_run can follow the press to it.
                    turnJobId: canonicalTurnJob.id,
                  },
                },
              }
            : {}),
        });
        if (!result.claimed) {
          if (ui) {
            ui.outcome = 'answered';
          } else if (ask?.kind === 'takeover') {
            // One hand-off per message: a retry, a second click, or a click
            // after the hand-off finds this message's takeover claimed.
            ask.outcome = 'duplicate';
          } else {
            logTurnAlreadyAdmitted(assignment.agentId, execution);
            await resumeCoAddressedTurns({ admission: input.admission, state, msgKey });
          }
          return DUPLICATE;
        }
        if ('agentAskLimitReached' in result) {
          if (ask?.kind === 'ask' && ask.onLimitReached && slackClient) await ask.onLimitReached(slackClient).catch(() => {
            console.warn('[chickpea] agent ask pause note was not posted');
          });
          return NOT_ADMITTED;
        }
        if ('agentAskCoalesced' in result) {
          console.info('[chickpea] agent ask joined the asked Agent\'s queued turn');
          return NOT_ADMITTED;
        }
        if ('steered' in result) {
          steered = result.steered;
        } else {
          if (ui) ui.outcome = 'admitted';
          claimsHeldByCanonicalAdmission = true;
          canonicalRunId = result.admission.run.id;
          if (result.midRunReceipt) midRunReceipt = midRun?.receipt;
        }
      } catch (err) {
        if (admission.run.executionAuthority === 'ledger') {
          // A selected canary must never fall back across authority lanes. The
          // transaction rolled its claims back, so Slack may safely redeliver.
          if (execution?.durableIngress) {
            console.error('[chickpea] ledger Work admission failed: durable_ingress_failure');
          } else {
            console.error('[chickpea] ledger Work admission failed:', sanitizeError(err));
          }
          if (promotedDecisionKey) await state.release(promotedDecisionKey);
          // An ask's own retry loop is its redelivery.
          if (execution?.enqueueTurn || execution?.durableIngress || ask) {
            throw new SlackDurableEnqueueError('Canonical Work admission failed.');
          }
          return NOT_ADMITTED;
        }
        if (ui) {
          console.error('[chickpea] Slack click admission failed:', sanitizeError(err));
          return NOT_ADMITTED;
        }
        if (ask) {
          // Never the uncounted legacy path: the claims rolled back, so the
          // ask's own retry may admit it again.
          console.error('[chickpea] agent ask admission failed:', sanitizeError(err));
          throw new SlackDurableEnqueueError('Agent ask admission failed.');
        }
        // U3 is deliberately observational. Preserve the existing product path
        // while surfacing a body-free operator gap for follow-up.
        console.error('[chickpea] shadow Work admission failed:', sanitizeError(err));
        if (!(await claimLegacyTurn())) return DUPLICATE;
      }
      if (!steered) break;
      const settled = await settleSlackSteering({
        decision: steered,
        request: steering!,
        keys: [evtKey, msgKey],
        mayUse: mayUseRunningAgent,
        turn,
        state,
        client: slackClient!,
        platformEnv,
      });
      if (settled !== 'ended') return NOT_ADMITTED;
      await releaseSteeringMessage(state, evtKey, msgKey);
      steering = undefined;
    }
  } else if (!(await claimLegacyTurn())) {
    return DUPLICATE;
  }

  if (steering && !claimsHeldByCanonicalAdmission) {
    // The legacy lane (no canonical admission) holds the claims already. Its
    // enqueue below is a separate write, so a stop racing the thread's first
    // message may queue behind it there; the canonical lane decides both in
    // one transaction. A run that ended while the sender was checked against
    // it leaves the message to that enqueue, as with nothing running.
    const decision = await state.steerTurn?.(steering).catch((err: unknown) => {
      console.warn('[chickpea] steering decision failed:', sanitizeError(err));
      return undefined;
    });
    if (decision && decision.outcome !== 'enqueue') {
      const settled = await settleSlackSteering({
        decision,
        request: steering,
        keys: [evtKey, msgKey],
        mayUse: mayUseRunningAgent,
        turn,
        state,
        client: slackClient!,
        platformEnv,
      });
      if (settled !== 'ended') return NOT_ADMITTED;
    }
  }
  if (midRun && !claimsHeldByCanonicalAdmission) {
    // The legacy lane's enqueue below is a separate write: a run that ends in
    // between leaves this message a 👀 its own turn reuses and removes.
    const decision = await state.steerTurn?.({ kind: 'message', threadKey: midRun.threadKey })
      .catch(() => undefined);
    if (decision?.outcome === 'enqueue' && decision.undelivered) midRunReceipt = midRun.receipt;
  }

  const durableCanonicalTurnJob = canonicalRunId ? canonicalTurnJob : undefined;
  const admitted: SlackTurnAdmissionOutcome = {
    kind: 'admitted',
    turnJobId: msgKey,
    ...(canonicalRunId ? { runId: canonicalRunId } : {}),
  };

  if (promotedClassifierUsage) {
    await recordInteractionClassifierUsage({
      turn,
      assignment,
      ...promotedClassifierUsage,
      surface,
      stores,
      platformEnv,
      ...(canonicalRunId ? { runId: canonicalRunId } : {}),
    });
  }

  // f. The old HTTP self-call — and the Host-derived origin trust it forced,
  //    since Slack signatures don't cover Host — is gone: the agent prompt
  //    now dispatches through the durable Flue 2 adapter with the
  //    platform env captured at the top of this handler, so there is no
  //    origin to spoof or configure.

  // g. Mark this thread as started so its later implicit replies are admitted
  //    (mentions and DMs both open a thread the app owns). Registered
  //    pre-turn (before runTurn) on purpose: it admits implicit replies that
  //    arrive while the root turn is still in flight, matching the old lane's
  //    session-created-before-provider-call semantics. A failed turn leaves
  //    the thread registered (only the claims are released, for retry).
  if (!claimsHeldByCanonicalAdmission) await state.start(threadKey);
  const answeredProposalId = turn.managementApprovalProposalId ?? declinedProposalId;
  if (!ui && slackClient && (answeredProposalId || browserActionAnswered)) {
    // A typed approve, decline or stop settles the card offering the same choice.
    await retireApprovalSurfacesForTypedAnswer({
      state,
      messenger: surfaceMessenger(slackClient, turn.channelId),
      scope: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: assignment.agent.id },
      match: {
        ...(answeredProposalId ? { proposalId: answeredProposalId } : {}),
        ...(browserActionAnswered ? { browserActionId: browserActionAnswered.id } : {}),
      },
      resolution: {
        byUserId: turn.userId,
        at: Date.now(),
        choice: declinedProposalId || browserActionAnswered?.kind === 'stopped' ? 1 : 0,
      },
    }).catch(() => {
      console.warn('[chickpea] typed approval did not retire its card');
    });
  }
  const marksActiveWork = turn.interactionIntent?.disposition === 'work';
  if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, true);

  // h. Persist the turn before starting the target-owned durable driver.
  //    - NODE wakes its SQLite-backed relay after either canonical admission
  //      or a legacy fallback enqueue.
  //    - CLOUDFLARE cannot drive a turn inside the events
  //      invocation's `waitUntil` is cancelled ~30s after the response
  //      (tail-log-confirmed), killing any longer model turn. So the handler
  //      ENQUEUES the job into the state Durable Object (a canonical
  //      admission RPC does it itself) — awaited, so the job + armed alarm
  //      are durable BEFORE the ack (milliseconds) — and the DO's
  //      alarm() runs the SAME runTurn with the platform's 15-minute wall-time
  //      budget. The claims are already held; each driver owns terminal claim
  //      release and preserves any admitted Flue envelope for reattachment.
  if (isCloudflareTarget()) {
    // id = msgKey: the message claim key already dedupes the app_mention +
    // message fan-out, so keying the job by it makes the enqueue idempotent.
    const job: TurnJob = durableCanonicalTurnJob ?? {
      id: msgKey,
      evtKey,
      msgKey,
      turn,
      assignment,
      ...(midRunReceipt ? { midRunReceipt } : {}),
    };
    // An ask admitted inside the state store enqueues into its own queue
    // whatever the installation's transport; the stub is for a Worker.
    const enqueueTurn = execution?.enqueueTurn ?? ask?.enqueueTurn;
    const enqueued = enqueueTurn
      ? await enqueueTurn(job)
      : durableCanonicalTurnJob
        ? { ok: true as const, value: null }
        : await tagStateStub(platformEnv).enqueueTurn(job);
    if (!enqueued.ok) {
      // Enqueue failed before anything ran: free the claims so a Slack
      // redelivery can re-drive, and stay silent.
      await state.release(evtKey);
      await state.release(msgKey);
      if (promotedDecisionKey) await state.release(promotedDecisionKey);
      if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, false);
      console.error('[chickpea] enqueue turn failed:', enqueued.error.message);
      throw new SlackDurableEnqueueError(enqueued.error.message);
    }
    if (ask?.kind === 'ask') ask.onQueued?.();
    if (midRunReceipt && slackClient) {
      await addMidRunReaction({ client: slackClient, state, jobId: job.id, receipt: midRunReceipt });
    }
    if (typedByPerson) {
      await recordAcceptedMessage(stores.config, turn, assignment, input.admission.files);
    }
    if (ask?.kind === 'takeover') ask.outcome = 'admitted';
    await input.admission.admitCoAddressedTurns();
    return admitted;
  }
  if (!durableCanonicalTurnJob) {
    try {
      const enqueued = await state.enqueueTurn?.({
        id: msgKey,
        evtKey,
        msgKey,
        turn,
        assignment,
        ...(midRunReceipt ? { midRunReceipt } : {}),
      });
      if (enqueued === undefined) {
        throw new Error('Node turn store is unavailable.');
      }
    } catch (err) {
      // Persistence failed before a durable driver owned the turn. Release the
      // claims and active-work marker so Slack can safely redeliver it.
      await state.release(evtKey);
      await state.release(msgKey);
      if (promotedDecisionKey) await state.release(promotedDecisionKey);
      if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, false);
      if (execution?.durableIngress) {
        console.error('[chickpea] Node turn enqueue failed: durable_ingress_failure');
      } else {
        console.error('[chickpea] Node turn enqueue failed:', sanitizeError(err));
      }
      if (execution?.durableIngress) {
        throw new SlackDurableEnqueueError('Node turn persistence failed.');
      }
      return NOT_ADMITTED;
    }
  }
  if (ask?.kind === 'ask') ask.onQueued?.();
  if (midRunReceipt && slackClient) {
    await addMidRunReaction({ client: slackClient, state, jobId: msgKey, receipt: midRunReceipt });
  }
  if (typedByPerson) {
    await recordAcceptedMessage(stores.config, turn, assignment, input.admission.files);
  }
  if (ask?.kind === 'takeover') ask.outcome = 'admitted';
  await input.admission.admitCoAddressedTurns();
  const wake = wakeNodeTurnRelay(platformEnv).catch((err) => {
    if (execution?.durableIngress) {
      console.error('[chickpea] node turn wake failed: durable_ingress_failure');
    } else {
      console.error('[chickpea] node turn wake failed:', sanitizeError(err));
    }
  });
  // A host-addressed turn is admitted from inside another turn's admission
  // or run: waiting for the relay here could hold the next Agent's admission
  // until earlier turns finish.
  if (execution?.durableIngress || ask) {
    void wake;
    return admitted;
  }
  await wake;
  return admitted;
}


/**
 * A routed turn whose Slack event, or another delivery of its message (the
 * same mention heard by a second bot), was admitted already. Nothing more is
 * posted for it, so the operator log is where a turn that never runs shows.
 */
function logTurnAlreadyAdmitted(agentId: string, execution: SlackEventExecution | undefined): void {
  console.info({
    event: 'chickpea.turn.not_admitted',
    reason: 'already_admitted',
    agentId,
    delivery: execution?.agentApp ? 'agent_app' : 'installation',
  });
}

type SlackSteeringAdmission = Extract<TurnSteeringRequest, { kind: 'stop' | 'check_in' }>;

/**
 * Add the mid-run 👀 whose receipt admission recorded with the message's
 * TurnJob (R12, KTD9). The receipt already says Chickpea's own, so the queued
 * turn reuses it and its finish, or a stop that drops it, removes it. When
 * Slack does not create the reaction here (Chickpea's is already there, or
 * Slack refuses it), the receipt is corrected so nothing ever removes a 👀
 * Chickpea did not add. Best effort: the admitted turn never depends on it.
 */
async function addMidRunReaction(input: MidRunReaction): Promise<void> {
  let added: { name: string; created: boolean } | undefined;
  try {
    added = await addSlackReceiptReaction(input.client, 'seen_mid_run', input.receipt);
  } catch {
    console.warn('[chickpea] mid-run reaction failed');
  }
  if (added?.created) {
    await removeLateMidRunReaction(input, added.name);
    return;
  }
  try {
    await input.state.recordSlackInteractionProgress?.(input.jobId, {
      acknowledgment: {
        ...input.receipt, created: false, cleanup: 'done', reaction: 'seen_mid_run',
      },
    });
  } catch {
    console.warn('[chickpea] mid-run reaction receipt was not corrected');
  }
}

interface MidRunReaction {
  client: Pick<ReturnType<typeof createSlackWebClient>, 'reactions'>;
  state: SlackStateStore;
  jobId: string;
  receipt: TurnMidRunReceipt;
}

/**
 * The receipt is written before Slack adds the 👀, so what removes it (a stop
 * that drops the message, or the turn's own finish) can run first: Slack
 * answers `no_reaction`, that counts as removed, and the late 👀 would stay.
 * Once Slack says the 👀 is Chickpea's, read the row again; when it has left
 * the queue (dropped, delivered or gone) or its receipt is already finished,
 * take that 👀 off the recorded message at once. A row still queued keeps it
 * for its turn. When a run already read the message, its 👍 is the receipt
 * now: only the late 👀 comes off. Only where the state store serves its
 * rows here (Node, and the Cloudflare state store's own gateway intake).
 */
async function removeLateMidRunReaction(input: MidRunReaction, name: string): Promise<void> {
  if (!input.state.turnJobView) return;
  try {
    const view = await input.state.turnJobView(input.jobId);
    const settled = view.status === 'done' || view.status === 'error' || view.status === 'missing';
    const acknowledgment = view.job?.progress.slackInteraction?.acknowledgment;
    const read = acknowledgment?.read === 'done';
    if (!settled && !read && acknowledgment?.cleanup !== 'done') return;
    await removeSlackReaction(input.client, name, input.receipt);
    if (read) return;
    await input.state.recordSlackInteractionProgress?.(input.jobId, {
      acknowledgment: {
        ...input.receipt, name, created: true, cleanup: 'done', reaction: 'seen_mid_run',
      },
    });
  } catch {
    console.warn('[chickpea] a late mid-run reaction was not removed');
  }
}

/**
 * A Stop button press that stopped nothing, as one content-free
 * `steering.stop_button` token, so a button that does nothing shows in the
 * field: `invalid` (an unreadable event), `no_route` (not an Agent thread),
 * `no_running_job` (nothing undelivered to stop), `not_allowed` (someone
 * who may not use the Agent there, and is not told: a guest, say),
 * `not_own_run` (an Agent app's press in a thread where no run speaks as
 * that app's bot) or `app_not_live` (a press for an Agent app that is not
 * live, or whose token cannot be read).
 */
type SlackStopButtonToken = 'invalid' | 'no_route' | 'no_running_job' | 'not_allowed' | 'not_own_run' | 'app_not_live';

function logSlackStopButton(outcome: SlackStopButtonToken): void {
  console.info('[chickpea] steering.stop_button', { outcome });
}

/** A stop or check-in decided at admission, as one content-free token. */
function logSteeringAdmission(
  outcome: 'stopped' | 'check_in' | 'stop_refused' | 'check_in_refused' | 'ended' | 'unsettled',
  source?: TurnStopSource,
  detail?: { created: boolean },
): void {
  console.info('[chickpea] steering.admission', {
    outcome,
    ...(source === 'button' ? { source } : {}),
    ...detail,
  });
}

/**
 * Slack's Stop button (R1, R3, KTD5). Slack sends `agent_session_stopped`
 * when someone presses Stop on the working indicator of a thread's Agent
 * Session; turn normalization would drop it, so both transports hand it here
 * first. The thread must be an Agent thread, and the person who pressed goes
 * through the same actor and Agent-access checks as a reply of theirs in that
 * thread would. The stop is then recorded exactly as a typed one (KTD1), its
 * cutoff the press's own Slack timestamp (KTD2), so a message posted before
 * the press is held and one posted after it is a new turn. Recording is
 * idempotent and the press is claimed, so a Slack retry, a second press and a
 * typed stop record one stop. Slack leaves the session in `processing`; the
 * stopped ending settles it. Slack draws an Agent app's Stop wherever its bot
 * answers, so its press stops only a run speaking as that bot (its stored
 * speaker), in its DM, a Channel or a group DM: the presser is checked against
 * the app's Agent, without routing or moving the thread, and any other run is
 * left alone.
 */
async function processSlackStopButton(
  payload: SlackEventFixture,
  platformEnv: PlatformEnv | undefined,
  execution?: Pick<SlackEventExecution, 'transport' | 'client' | 'botUserId' | 'stores' | 'agentApp' | 'placementFacts'>,
): Promise<void> {
  const press = parseSlackAgentSessionStopped(payload.event);
  if (!press) {
    logSlackStopButton('invalid');
    return;
  }
  const ownApp = execution?.agentApp ? { agentId: execution.agentApp.agentId, botUserId: execution.botUserId } : undefined;
  const stores = execution?.stores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(payload.team_id);
  if (!installation || installation.health === 'revoked') return;
  // The gateway hands in its execution; Chickpea's direct app and an Agent app's run on a direct installation.
  if (installation.transportMode !== (execution && !execution.agentApp ? 'gateway' : 'direct')) return;
  if (!(await stores.config.getAgentThreadRoute(payload.team_id, press.channelId, press.threadTs))) {
    logSlackStopButton('no_route');
    return;
  }
  const credentials = execution
    ? undefined
    : await resolveSlackInstallationCredentials(slackInstallationCredentialId(platformEnv), platformEnv);
  const transport = execution?.transport ?? (
    credentials?.botToken ? createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)) : undefined
  );
  const client = execution?.client ?? (
    credentials?.botToken ? createSlackWebClient(credentials.botToken) : undefined
  );
  const botUserId = execution?.botUserId ?? (credentials
    ? await resolveInstallationBotUserId(installation.botUserId, credentials, platformEnv)
    : undefined);
  if (!transport || !client || !botUserId) return;
  const placementFacts = execution?.placementFacts ?? transport;

  // The press, as a reply of that person's in the Agent Session's thread.
  const direct = press.channelId.startsWith('D');
  const turn: NormalizedSlackTurn = {
    workspaceId: payload.team_id,
    channelId: press.channelId,
    eventId: payload.event_id,
    text: '',
    userId: press.userId,
    messageTs: press.eventTs,
    threadTs: press.threadTs,
    ...(direct ? { sessionThreadTs: 'dm', channelType: 'im' } : {}),
    source: direct ? 'dm_message' : 'implicit_thread_reply',
    contextMode: 'thread',
  };
  let surface: AssignmentSurface;
  let actor: ResolvedAgentRoutingActor;
  // The Agent the presser was checked against, or why there is none.
  let routed: { kind: 'checked'; agentId: string } | Exclude<AgentRoutingResult, { kind: 'routed' }>;
  try {
    await resolveTurnConversation(turn, transport);
    surface = slackTurnSurface(turn);
    // No membership proof comes with a press: the channel is asked.
    actor = await resolveAgentRoutingActor({
      workspaceId: turn.workspaceId,
      userId: turn.userId,
      ...(surface === 'channel' ? { channelId: turn.channelId } : {}),
      botUserId,
      transport,
      stores,
    });
    if (ownApp) {
      // The app's own Agent, by the rule routing applies to a reply to it here.
      const allowed = await mayUseRunningSlackAgent({
        agentId: ownApp.agentId, turn, surface, actor, config: stores.config, placementFacts,
      });
      routed = allowed ? { kind: 'checked', agentId: ownApp.agentId } : { kind: 'denied', reason: 'not_available', alternatives: [] };
    } else {
      const result = await resolveAgentRoute({
        turn,
        surface,
        actor: actor.routing,
        config: stores.config,
        transport,
        authorizeUserAgent: async (agent) => resolveTurnAgentAccess({
          agent,
          conversation: slackConversationKind(turn),
          workspaceId: turn.workspaceId,
          grants: await stores.config.listAgentChannelGrants(turn.workspaceId),
          actor: privateAgentActor(actor, turn.userId),
          transport: placementFacts,
        }),
      });
      routed = result.kind === 'routed' ? { kind: 'checked', agentId: result.assignment.agentId } : result;
    }
  } catch (err) {
    // Nothing is claimed yet: a rate-limited or unreachable lookup is retried
    // by the durable gateway inbox, as for a message.
    if (isRetryableDependencyFailure(err)) throw err;
    console.warn('[chickpea] Stop button admission failed:', sanitizeError(err));
    return;
  }
  const state = stores.slackState;
  const threadKey = turnStopThreadKey(
    turn,
    installation.runtimeContract ? { runtimeContract: installation.runtimeContract } : {},
  );
  const keys = [`evt:${payload.event_id}`, `stop:${press.channelId}:${press.eventTs}`] as const;
  if (routed.kind !== 'checked') {
    // As for a typed stop, only a full member is told (AE4); a guest keeps
    // Chickpea's silence.
    const refusal = routed.kind === 'denied' &&
        (routed.reason === 'not_available' || routed.reason === 'not_workspace_wide') &&
        actor.routing.fullMember
      ? await refuseSlackStop({
          threadKey,
          keys,
          target: steeringReplyTarget(turn),
          state,
          client,
          source: 'button',
        })
      : 'not_allowed';
    if (refusal === 'idle') logSlackStopButton('no_running_job');
    else if (refusal === 'not_allowed') logSlackStopButton('not_allowed');
    return;
  }
  if (!(await claimSteeringMessage(state, ...keys))) return;
  // Bound to the thread's Agent the press was checked against: after a
  // handoff the run may be the previous owner's, which the presser must be
  // allowed to use as well (R3).
  const request: SlackSteeringAdmission = {
    kind: 'stop',
    threadKey,
    source: 'button',
    stopperUserId: press.userId,
    cutoffTs: press.eventTs,
    agentId: routed.agentId,
    ...(ownApp ? { speakerBotUserId: ownApp.botUserId } : {}),
  };
  let decision: TurnSteeringDecision | undefined;
  try {
    decision = await state.steerTurn?.(request);
  } catch (err) {
    // Free the claims so a redelivery decides it again; a recorded stop is
    // idempotent, so deciding twice records one stop.
    await releaseSteeringMessage(state, ...keys);
    throw err;
  }
  if (!decision) return;
  // No run in the thread speaks as this app's bot (another Agent's, or its
  // Agent's through Chickpea): the press is for nobody, and the app's own
  // indicator is idle.
  const notOwnRun = decision.outcome === 'other_speaker' || (ownApp !== undefined && decision.outcome === 'other_agent');
  if (!notOwnRun && decision.outcome !== 'enqueue') {
    const settled = await settleSlackSteering({
      decision,
      request,
      keys,
      mayUse: (agentId) => mayUseRunningSlackAgent({
        agentId,
        turn,
        surface,
        actor,
        config: stores.config,
        placementFacts,
      }),
      turn,
      state,
      client,
      platformEnv,
      source: 'button',
    });
    if (settled !== 'ended') return;
  }
  // Nothing was running, or the run ended while the presser was checked
  // against it: the indicator is idle.
  logSlackStopButton(notOwnRun ? 'not_own_run' : 'no_running_job');
  await settleIdleAgentSession({
    client,
    press,
    turn,
    agentId: routed.agentId,
    installationHealth: installation.health,
    // An app's client is its own bot; Chickpea's posts as the Agent.
    speaker: ownApp ? { kind: 'own_bot', botUserId: ownApp.botUserId } : { kind: 'chickpea_as_agent' },
    stores,
    platformEnv,
  });
}

/**
 * Slack leaves an Agent Session `processing` when its Stop button is pressed;
 * the app moves it out once its work has stopped. With nothing running, the
 * indicator Stop was pressed on is an orphan (a settle that never reached
 * Slack, say), so it goes `active` now, as a run's settle would set it, with
 * the thread's Agent persona, instead of spinning until Slack's one-hour
 * timeout. Best effort; a failure is logged without content.
 */
async function settleIdleAgentSession(input: {
  client: ReturnType<typeof createSlackWebClient>;
  press: SlackStopButtonPress;
  turn: NormalizedSlackTurn;
  agentId: string;
  installationHealth: Parameters<typeof selectSlackPresentationOwner>[0]['installationHealth'];
  /** The bot `client` is: an Agent app's own, or Chickpea's posting as the Agent. */
  speaker: Extract<SlackSpeaker, { kind: 'own_bot' | 'chickpea_as_agent' }>;
  stores: AppStores;
  platformEnv: PlatformEnv | undefined;
}): Promise<void> {
  try {
    const agent = await input.stores.config.getAgent(input.agentId);
    const avatarUrl = await resolvedAgentAvatarUrl(agent, input.stores, input.platformEnv);
    const owner = selectSlackPresentationOwner({
      installationHealth: input.installationHealth,
      agentId: agent.id,
      agentName: agent.name,
      speaker: input.speaker,
      conversationKind: slackConversationKind(input.turn),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(agent.slackPresence ? { slackPresence: agent.slackPresence } : {}),
    });
    await setAgentSessionStatus(input.client, {
      channel_id: input.press.channelId,
      thread_ts: input.press.threadTs,
      status: 'active',
      ...(owner.kind === 'selected_agent'
        ? { username: owner.persona.name, icon_url: owner.persona.avatarUrl }
        : {}),
    });
  } catch {
    console.warn('[chickpea] Stop button could not settle an idle Agent Session');
  }
}

/**
 * A typed stop or check-in for one thread (KTD1). A stop's cutoff is the
 * typed message's own timestamp, and its stopper is the sender. `agentId`,
 * when given, is the Agent the sender was checked against (R3).
 */
function slackSteeringRequest(
  command: SlackSteeringCommand,
  threadKey: string,
  turn: NormalizedSlackTurn,
  agentId?: string,
): SlackSteeringAdmission {
  const bound = agentId ? { agentId } : {};
  return command === 'stop'
    ? {
        kind: 'stop',
        threadKey,
        source: 'typed',
        stopperUserId: turn.userId,
        cutoffTs: turn.messageTs,
        ...bound,
      }
    : { kind: 'check_in', threadKey, ...bound };
}

/** How settleSlackSteering left a stop or check-in; `ended` is as with nothing running. */
type SlackSteeringSettlement = 'settled' | 'refused' | 'ended';

/**
 * Settle a stop or check-in the thread's run took (KTD1). When that run is
 * another Agent's than the one the sender was routed to (the previous
 * owner's, after a handoff), only a sender who may use that Agent here
 * steers it (R3): the request is decided again bound to that Agent, so a
 * handoff mid-run does not hide the running turn from them. Anyone else's
 * stop is refused privately, and their check-in gets no answer, since what
 * it would tell is that Agent's run's (R11). A run that ended meanwhile
 * leaves nothing to steer (`ended`). One still moving on to other Agents
 * after two decisions is refused the same way, fail closed (`unsettled`).
 * The message's claims are held already; a failure gives them back and
 * rethrows, so a redelivery decides it again.
 */
async function settleSlackSteering(input: {
  decision: TurnSteeringInterception;
  request: SlackSteeringAdmission;
  keys: readonly [string, string];
  mayUse(agentId: string): Promise<boolean>;
  turn: NormalizedSlackTurn;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
  source?: TurnStopSource;
}): Promise<SlackSteeringSettlement> {
  let decision: TurnSteeringDecision = input.decision;
  try {
    // Twice at most: the thread's run may move on to yet another Agent's.
    for (let round = 0; decision.outcome === 'other_agent'; round += 1) {
      if (round === 2 || !input.state.steerTurn) {
        logSteeringAdmission('unsettled', input.source);
        break;
      }
      if (!(await input.mayUse(decision.agentId))) break;
      decision = await input.state.steerTurn({ ...input.request, agentId: decision.agentId });
    }
  } catch (err) {
    await releaseSteeringMessage(input.state, ...input.keys);
    throw err;
  }
  if (decision.outcome === 'other_agent') {
    if (input.request.kind === 'stop') {
      await tellIneligibleStopper(input.client, steeringReplyTarget(input.turn), input.source ?? 'typed');
    } else {
      logSteeringAdmission('check_in_refused');
    }
    return 'refused';
  }
  // A stop bound to an app's bot is settled by its caller; none reaches here.
  if (decision.outcome === 'enqueue' || decision.outcome === 'other_speaker') {
    logSteeringAdmission('ended', input.source);
    return 'ended';
  }
  await answerSlackSteering({
    decision,
    turn: input.turn,
    state: input.state,
    client: input.client,
    platformEnv: input.platformEnv,
    ...(input.source ? { source: input.source } : {}),
  });
  return 'settled';
}

/**
 * R3 across a handoff: whether the sender may use `agentId`, the Agent whose
 * run a stop or check-in reached, by the rule routing applies to a reply of
 * theirs to it in this thread. An Agent that no longer exists is a no; a
 * retryable lookup failure throws.
 */
async function mayUseRunningSlackAgent(input: {
  agentId: string;
  turn: NormalizedSlackTurn;
  surface: AssignmentSurface;
  actor: ResolvedAgentRoutingActor;
  config: AppStores['config'];
  placementFacts: PrivateAgentPlacementFacts;
}): Promise<boolean> {
  const { turn, config, actor } = input;
  const agent = await config.getAgent(input.agentId).catch((err: unknown) => {
    if (isRetryableDependencyFailure(err)) throw err;
    return undefined;
  });
  return mayUseThreadAgent({
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    agent,
    surface: input.surface,
    actor: actor.routing,
    config,
    authorizeUserAgent: async (candidate) => resolveTurnAgentAccess({
      agent: candidate,
      conversation: slackConversationKind(turn),
      workspaceId: turn.workspaceId,
      grants: await config.listAgentChannelGrants(turn.workspaceId),
      actor: privateAgentActor(actor, turn.userId),
      transport: input.placementFacts,
    }),
  });
}

/**
 * Act on a stop or check-in the thread's run took. A stop is recorded and
 * already offered to its runner; the stopped ending posts its note. A
 * check-in reads the run's facts without touching the run and answers only
 * the asker (R9-R11). Nothing here is retried: the claims already make a
 * Slack retry a duplicate.
 */
async function answerSlackSteering(input: {
  decision: Extract<TurnSteeringDecision, { outcome: 'stopped' | 'check_in' }>;
  turn: NormalizedSlackTurn;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
  target?: SteeringReplyTarget;
  /** Slack's Stop button rather than a typed message. */
  source?: TurnStopSource;
}): Promise<void> {
  const { decision } = input;
  logSteeringAdmission(
    decision.outcome,
    input.source,
    decision.outcome === 'stopped' ? { created: decision.stop.created } : undefined,
  );
  if (decision.outcome === 'stopped') {
    // Node has no state store alarm: its relay delivers the new stop in this
    // process, beside the run it stops (KTD16). Never awaited, and never
    // rejects; on Cloudflare the state store delivered it already.
    if (decision.stop.created) void wakeNodeTurnRelay(input.platformEnv);
    return;
  }
  const facts = await readSteeringRunFacts(decision.run, {
    state: input.state,
    env: input.platformEnv as Record<string, unknown> | undefined,
  });
  await replyToSteering(
    input.client,
    input.target ?? steeringReplyTarget(input.turn),
    slackCheckInReply({ facts, dispatched: decision.run.dispatched }),
  );
}

/**
 * Claim a steering message's event and message keys, as ordinary admission
 * does (a Stop press claims its event and the press itself).
 */
async function claimSteeringMessage(
  state: SlackStateStore,
  evtKey: string,
  msgKey: string,
): Promise<boolean> {
  if (!(await state.claim(evtKey))) return false;
  if (await state.claim(msgKey)) return true;
  await state.release(evtKey);
  return false;
}

/** Give a steering message's claims back, so a redelivery decides it again. */
async function releaseSteeringMessage(
  state: SlackStateStore,
  evtKey: string,
  msgKey: string,
): Promise<void> {
  await state.release(evtKey);
  await state.release(msgKey);
}

async function replyToSteering(
  client: ReturnType<typeof createSlackWebClient>,
  target: SteeringReplyTarget,
  text: string,
): Promise<void> {
  try {
    await postSteeringReply(client, target, text);
  } catch (err) {
    console.warn('[chickpea] steering reply failed:', sanitizeError(err));
  }
}

/**
 * A stop or check-in typed at the top of a DM means the sender's single
 * running DM thread (KTD1); with none or several, the sender gets a hint in
 * a reply to their message. It is never queued as a turn.
 */
async function steerTopLevelDirectMessage(input: {
  command: SlackSteeringCommand;
  turn: NormalizedSlackTurn;
  evtKey: string;
  msgKey: string;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
}): Promise<void> {
  const { turn, state } = input;
  if (!(await claimSteeringMessage(state, input.evtKey, input.msgKey))) return;
  const target = steeringReplyTarget(turn);
  let decision: Extract<TurnSteeringDecision, { outcome: 'stopped' | 'check_in' }> | undefined;
  let running: string[];
  try {
    running = await state.runningDirectThreads?.({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      requesterUserId: turn.userId,
    }) ?? [];
    if (running.length === 1) {
      const steered = await state.steerTurn?.(
        slackSteeringRequest(input.command, running[0]!, turn),
      );
      // Unbound (no Agent): the sender's own run in their DM.
      if (steered?.outcome === 'stopped' || steered?.outcome === 'check_in') decision = steered;
    }
  } catch (err) {
    // Free the claims so a redelivery decides it again; a recorded stop is
    // idempotent, so deciding twice records one stop.
    await releaseSteeringMessage(state, input.evtKey, input.msgKey);
    throw err;
  }
  if (decision) {
    await answerSlackSteering({
      decision,
      turn,
      state,
      client: input.client,
      platformEnv: input.platformEnv,
      target,
    });
    return;
  }
  // Several running threads, or none (the one just finished).
  await replyToSteering(
    input.client,
    target,
    running.length > 1
      ? STEERING_REPLY_TEXT.directSeveralRunning
      : STEERING_REPLY_TEXT.directNoneRunning,
  );
}

/**
 * R3: a stop typed by someone who may not use the thread's Agent leaves its
 * run alone, and only they are told. True when the stop was answered here;
 * false leaves the message to today's routing feedback (no run in progress,
 * not a stop, or the store could not say).
 */
async function refuseIneligibleSlackStop(input: {
  turn: NormalizedSlackTurn;
  evtKey: string;
  msgKey: string;
  state: SlackStateStore;
  config: AppStores['config'];
  client: ReturnType<typeof createSlackWebClient>;
  botUserId: string;
  runtimeContract: ResolvedAssignment['runtimeContract'];
}): Promise<boolean> {
  const { turn, state } = input;
  try {
    const route = await input.config.getAgentThreadRoute(
      turn.workspaceId,
      turn.channelId,
      turn.threadTs,
    );
    const agent = route
      ? await input.config.getAgent(route.agentId).catch(() => undefined)
      : undefined;
    const command = slackSteeringCommand(turn.text, {
      botUserId: input.botUserId,
      ...agentSlackAddress(agent),
    });
    if (command !== 'stop') return false;
  } catch {
    return false;
  }
  const refusal = await refuseSlackStop({
    threadKey: turnStopThreadKey(
      turn,
      input.runtimeContract ? { runtimeContract: input.runtimeContract } : {},
    ),
    keys: [input.evtKey, input.msgKey],
    target: steeringReplyTarget(turn),
    state,
    client: input.client,
    source: 'typed',
  });
  return refusal !== 'idle';
}

/**
 * R3 for a typed stop and the Stop button alike: a stop from someone who may
 * not use the thread's Agent leaves its run alone, and only they are told,
 * once per stop (its claim keys). `idle` when nothing runs in the thread, or
 * the store could not say: there is no run to refuse.
 */
async function refuseSlackStop(input: {
  threadKey: string;
  keys: readonly [string, string];
  target: SteeringReplyTarget;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  source: TurnStopSource;
}): Promise<'refused' | 'duplicate' | 'idle'> {
  try {
    const decision = await input.state.steerTurn?.({ kind: 'message', threadKey: input.threadKey });
    if (decision?.outcome !== 'enqueue' || !decision.undelivered) return 'idle';
  } catch {
    return 'idle';
  }
  if (!(await claimSteeringMessage(input.state, ...input.keys))) return 'duplicate';
  await tellIneligibleStopper(input.client, input.target, input.source);
  return 'refused';
}

/** The private R3 note to someone whose stop was refused (its claims held). */
async function tellIneligibleStopper(
  client: ReturnType<typeof createSlackWebClient>,
  target: SteeringReplyTarget,
  source: TurnStopSource,
): Promise<void> {
  logSteeringAdmission('stop_refused', source);
  await replyToSteering(client, target, STEERING_REPLY_TEXT.ineligibleStop);
}

async function handleMemberJoinedChannel(
  payload: SlackEventFixture,
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  installedBotUserId: string | undefined,
  credentials: ResolvedSlackInstallationCredentials,
  publicWelcomeEnabled: boolean,
  execution?: SlackEventExecution,
): Promise<void> {
  const event = payload.event;
  if (!isSlackMemberJoinedChannelEvent(event)) {
    return;
  }

  const workspaceId = payload.team_id ?? event.team;
  if (!workspaceId) return;
  if (execution?.agentApp) {
    // A person adding the Agent's own bot with Slack's Add asks for the Agent here, as the offer's button does.
    if (event.user !== execution.botUserId || !event.inviter) return;
    const { agentId } = execution.agentApp;
    try {
      // A grant from before the app, or an earlier Add, already has the Agent here: the bot only completes it.
      const grants = await stores.config.listAgentChannelGrants(workspaceId, event.channel);
      if (grants.some((grant) => grant.agentId === agentId && grant.status === 'active')) return;
      await addRequestedAgentToChannel({
        platformEnv, stores, execution,
        client: execution.client, transport: execution.transport, botUserId: execution.botUserId,
        request: {
          workspaceId, userId: event.inviter, channelId: event.channel, threadTs: null,
          agentId, requestId: payload.event_id,
        },
        chickpeaJoins: true,
      });
    } catch (error) {
      console.warn('[chickpea] Agent app Channel add could not finish:', sanitizeError(error));
    }
    return;
  }
  const resolvedBotUserId = execution?.botUserId ??
    await resolveInstallationBotUserId(installedBotUserId, credentials, platformEnv);
  const client = execution?.client ?? (
    credentials.botToken ? createSlackWebClient(credentials.botToken) : undefined
  );
  if (!resolvedBotUserId || event.user !== resolvedBotUserId || !client) return;
  const transport = execution?.transport ?? createDirectSlackTransport(credentials.botToken!, ownerUserGroupToken(credentials, stores.settings));
  let channel;
  try {
    channel = await transport.lookupChannel(event.channel);
  } catch {
    // Unknown privacy must never become a public welcome.
    return;
  }
  if (channel.id !== event.channel || channel.archived || !channel.member) return;

  const personInviter = event.inviter !== resolvedBotUserId ? event.inviter : undefined;
  if (!personInviter) return;

  if (channel.private) {
    if (!await stores.slackState.claim(`evt:${payload.event_id}`)) return;
    const setupExecution: PrivateChannelSetupExecution = {
      stores, transport, client, botUserId: resolvedBotUserId,
      ...(platformEnv ? { platformEnv } : {}),
    };
    try {
      const setup = await privateChannelSetupService(setupExecution).begin({
        workspaceId, channelId: event.channel, inviterSlackUserId: personInviter,
      });
      if (setup.agents.length === 0) return;
      const adminUrl = await privateChannelSetupAdminUrl(setupExecution);
      const card = privateChannelSetupCard({
        setupId: setup.setupId,
        agents: setup.agents.map((agent) => ({ ...agent, id: agent.agentId })),
        truncated: setup.choicesTruncated,
        ...(adminUrl ? { adminUrl } : {}),
      });
      await client.chat.postEphemeral({ channel: event.channel, user: personInviter, ...card });
    } catch (error) {
      console.warn('[chickpea] private Channel setup card unavailable:', sanitizeError(error));
    }
    return;
  }

  // Public courtesy messages retain the existing enabled-grant and setting gates.
  if (!publicWelcomeEnabled) return;
  try {
    const grants = await stores.config.listAgentChannelGrants(workspaceId, event.channel);
    if (!grants.some((grant) => grant.status === 'active')) return;
  } catch {
    return;
  }

  const state = stores.slackState;
  const evtKey = `evt:${payload.event_id}`;
  if (!(await state.claim(evtKey))) {
    return;
  }

  try {
    await client.chat.postMessage({
      channel: event.channel,
      text: renderChannelOnboarding({
        botUserId: resolvedBotUserId,
        channelId: event.channel,
        publicUrl: await resolveSlackPublicUrl(platformEnv),
      }),
    });
  } catch (err) {
    // Best-effort courtesy: log and KEEP the claim so a Slack retry cannot
    // double-post the disclosure. Never rethrow — the events route turns a
    // throw into a 500, which is exactly what makes Slack redeliver the event.
    console.error('[chickpea] channel onboarding post failed:', sanitizeError(err));
  }
}

async function recordInteractionClassifierUsage(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  classification: Pick<Awaited<ReturnType<typeof classifySlackInteraction>>, 'result' | 'failed'>;
  requestedModel: string | null;
  surface: AssignmentSurface;
  stores: AppStores;
  platformEnv: PlatformEnv | undefined;
  runId?: string;
  /** The approval judgment is its own side call; only the intent one is `classification`. */
  operation?: 'classification' | 'management_approval';
}): Promise<void> {
  const operation = input.operation ?? 'classification';
  await recordSideCallUsage({
    operationId:
      `${operation}:${input.turn.workspaceId}:${input.turn.channelId}:${input.turn.eventId}`,
    executionId: `${operation}-exec:${input.turn.eventId}`,
    startedAt: slackEventTimestampMs(input.turn.messageTs) ?? Date.now(),
    workspaceId: input.turn.workspaceId,
    channelId: input.turn.channelId,
    channelLabel: input.surface === 'direct'
      ? 'Direct message'
      : input.assignment.channelLabel ?? input.turn.channelId,
    conversationKind: input.surface === 'direct' ? 'direct_message' : 'named_channel',
    agentId: input.assignment.agentId,
    agentLabel: input.assignment.agent.name,
    requestedModel: input.requestedModel,
    requesterMembershipId: input.turn.actorMembershipId ?? null,
    executionPrincipalId: input.assignment.agentId,
    ...(input.assignment.modelAttribution
      ? { modelAttribution: input.assignment.modelAttribution }
      : {}),
    credentialRefId: input.assignment.modelCredential?.credentialRefId ?? null,
    credentialVersion: input.assignment.modelCredential?.version ?? null,
    store: input.stores.usage,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
  }, input.classification);
}

/**
 * A thread's snapshot keeps its configuration, not its model credential: each
 * turn takes the credential current when it is admitted, and its TurnJob keeps
 * that one for retries. An older snapshot's first-turn credential is dropped.
 */
async function withAdmittedModelCredential<T extends Pick<ResolvedAssignment, 'modelCredential'> & { model: string }>(
  config: T,
  platformEnv: PlatformEnv | undefined,
  stores: Pick<AppStores, 'settings' | 'usage'>,
  admitted?: { model: string; credential: ReturnType<typeof resolveModelCredentialAttribution> },
): Promise<Omit<T, 'modelCredential'> & Pick<ResolvedAssignment, 'modelCredential'>> {
  const { modelCredential: _snapshotCredential, ...current } = config;
  const modelCredential = await (admitted?.model === config.model
    ? admitted.credential
    : resolveModelCredentialAttribution(config.model, platformEnv, stores.settings, stores.usage));
  return modelCredential ? { ...current, modelCredential } : current;
}

/**
 * Whether a turn continues only a thread an Agent already owns. A reaction
 * or a plain reply does; a reply that names an Agent's handle does not: it
 * addresses that Agent directly, like a root mention, so "@oncall what is
 * this?" under an alert nobody has answered reaches @oncall. Routing still
 * decides which Agent that is and whether it may work in this channel.
 */
export function turnRequiresOwnedThread(
  turn: Pick<NormalizedSlackTurn, 'source' | 'text'>,
  /** The Agent app bots this delivery answers for: naming one addresses its Agent. */
  appBotUserIds: readonly string[] = [],
): boolean {
  if (turn.source === 'reaction_added') return true;
  return turn.source === 'implicit_thread_reply' && parseAgentUserGroupMentions(turn.text).length === 0 &&
    !mentionsSlackBot(turn.text, appBotUserIds);
}

/**
 * Slack's facts about a turn's conversation, read once at admission. Slack
 * names no conversation kind on an `app_mention` or a reaction, and a group
 * DM's id (`C…` now, `G…` before) looks like a Channel's, so such a turn in a
 * group DM is marked as one here. A group DM is always read, for whether it
 * is shared beyond the workspace; a Channel's facts serve its later Channel
 * lookup.
 */
async function resolveTurnConversation(
  turn: NormalizedSlackTurn,
  transport: Pick<SlackTransport, 'lookupChannel'>,
): Promise<SlackConversation | undefined> {
  if (turn.channelType ? turn.channelType !== 'mpim' : turn.channelId.startsWith('D')) return undefined;
  const conversation = await transport.lookupChannel(turn.channelId);
  if (conversation.mpim) turn.channelType = 'mpim';
  turn.sharedChannel = conversation.shared === true;
  return conversation;
}

/** A Slack event's files, for the image references the thread record keeps. */
function slackEventFiles(event: SlackEventFixture['event']): unknown {
  return 'files' in event ? event.files : undefined;
}

/**
 * Keep a Slack-visible reply in the thread record when an Agent is part of
 * that thread: people who did not address the Agent, guests, apps and alert
 * bots, other AI agents. Nothing is kept for threads no Agent is in. A
 * record write that fails loses only this context row, never the event.
 */
async function recordAgentThreadMessage(
  config: Pick<ConfigStore, 'putSlackPublicContext'>,
  workspaceId: string,
  event: SlackMessageEvent,
  self: SlackContextSelf,
  threadRoute: (channelId: string, threadTs: string) => Promise<AgentThreadRoute | undefined>,
): Promise<void> {
  try {
    await recordSlackThreadEventMessage(
      config,
      workspaceId,
      event,
      self,
      async (rootTs) => Boolean(await threadRoute(event.channel, rootTs)),
    );
  } catch {
    console.warn('[chickpea] thread record capture failed');
  }
}

export async function classifyCandidateTurn(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  platformEnv: PlatformEnv | undefined,
  client: ReturnType<typeof createSlackWebClient>,
  dependencies: {
    config?: NonNullable<Parameters<typeof assembleRetainedSlackContext>[2]>['store'];
    classify?: typeof classifySlackInteraction;
    /** The installation's app, so its reads are paced and its own rows labeled as Agent rows. */
    installation?: { transportMode: 'direct' | 'gateway'; botUserId?: string };
  } = {},
): Promise<{
  classification: Awaited<ReturnType<typeof classifySlackInteraction>>;
  requestedModel: string | null;
}> {
  const requestedModel = assignment.model ?? null;
  const hydrated = await hydrateTurnSlackContext({
    client,
    turn,
    ...(dependencies.installation?.botUserId ? { botUserId: dependencies.installation.botUserId } : {}),
    sharedAppReads: sharesSlackAppReadBudget({
      transportMode: dependencies.installation?.transportMode, env: platformEnv, client,
    }),
    state: getSlackStateStore(platformEnv),
    ...(assignment.runtimeContract === 'chickpea-v1' && dependencies.config
      ? { record: dependencies.config }
      : {}),
    // The turn this classifies needs the shared app's one read a minute.
    pacedReads: false,
    maxMessages: 12,
    maxPages: 2,
  });
  const context = await assembleRetainedSlackContext(hydrated, turn, {
    ...(assignment.runtimeContract === 'chickpea-v1' && dependencies.config
      ? { store: dependencies.config, agentId: assignment.agentId }
      : {}),
    maxMessages: 12,
  });
  const classification = await (dependencies.classify ?? classifySlackInteraction)({
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    eventId: turn.eventId,
    text: turn.text,
    source: turn.source,
    guaranteed: false,
    ...(turn.activeWorkAtAdmission === undefined
      ? {}
      : { activeWork: turn.activeWorkAtAdmission }),
    profileInstructions:
      'instructions' in assignment && typeof assignment.instructions === 'string'
        ? assignment.instructions
        : assignment.agent.instructions,
    requestedModel,
    recentContext: [
      ...context.messages.map((message) => `${message.userId}: ${message.text}`),
      ...(context.truncated || context.degradations.length > 0
        ? ['Slack context is incomplete; missing history is not evidence that this request is unrelated.']
        : []),
    ],
    ...(turn.reactionTargetText
      ? { reactionTargetText: turn.reactionTargetText }
      : {}),
  }, platformEnv);
  return { classification, requestedModel };
}

async function resolveReactionTargetContext(
  turn: NormalizedSlackTurn,
  client: ReturnType<typeof createSlackWebClient>,
): Promise<boolean> {
  const targetTs = turn.reactionTargetTs;
  if (!targetTs) return false;
  try {
    const result = await client.reactions.get({
      channel: turn.channelId,
      timestamp: targetTs,
      full: true,
    });
    const message = result.message as
      | { ts?: unknown; thread_ts?: unknown; text?: unknown }
      | undefined;
    const messageTs = typeof message?.ts === 'string' && message.ts
      ? message.ts
      : targetTs;
    const threadTs = typeof message?.thread_ts === 'string' && message.thread_ts
      ? message.thread_ts
      : messageTs;
    if (typeof message?.text !== 'string' || !message.text.trim()) return false;
    turn.threadTs = threadTs;
    turn.reactionTargetText = message.text.trim();
    return true;
  } catch {
    return false;
  }
}

function slackEventTimestampMs(value: string): number | null {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const milliseconds = Math.floor(Number(value) * 1_000);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}

