// flue-blueprint: channel/slack@1
import '../observability/flue-console.ts';
import { errorFacts, errorKind, errorWithFrames, slackCode } from '../observability/error-facts.ts';
import {
  createSlackChannel,
  type SlackChannel,
  type SlackChannelOptions,
  type SlackInteractionPayload,
} from '@flue/slack';
import { createChannelRouter, FlueError } from '@flue/runtime';
import { toHttpResponse } from '@flue/runtime/internal';
import type { Context } from 'hono';
import {
  type AgentAppBotCredentials,
  type AgentSlackAppHandoff,
  agentAppBotCredentials,
  agentAppHomeRows,
  agentAppPlacementFacts,
  agentAppPresenceHooks,
  agentSlackAppsHost,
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
  getIdentityStore,
  getSettingsStore,
  getSlackCredentialDependencies,
  getWebChatStore,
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
  type WorkspaceInstallation,
} from '../config/types.ts';
import {
  resolveSlackBehaviorSettings,
} from '../slack/behavior-settings.ts';
import {
  resolveAgentRoute,
  type AgentRoutingResult,
} from '../slack/agent-routing.ts';
import {
  listPrivatelyUsableAgents,
  resolvePrivateAgentAccess,
  resolveTurnAgentAccess,
  type PrivatelyUsableAgents,
} from '../slack/agent-access.ts';
import { CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import {
  coAddressedEventId,
  frontDeskFailureLine,
  frontDeskTakeoverTurn,
  type FrontDeskOrigin,
  type SlackFrontDeskHandoffRequest,
} from '../slack/front-desk.ts';
import { firstSentence, frontDeskName } from '../slack/front-desk-directory.ts';
import {
  agentAppHomeStarterMessage,
  agentDirectoryAppHome,
  parseAgentAppHomeSelection,
  type AgentAppHomeSelection,
} from '../slack/app-home.ts';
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
import type { SlackInstallationExecutionContext } from '../slack/installation-execution.ts';
import { recordPendingSlackChallenge } from '../slack/installation-handshake.ts';
import { recordSlackRecoveryEventsProof } from '../auth/recovery.ts';
import { SlackInstallOAuthService } from '../slack/install-oauth.ts';
import {
  renderChannelOnboarding,
  slackReadbackText,
} from '../slack/message-format.ts';
import {
  createSlackWebClient,
} from '../slack/run-turn.ts';
import {
  slackConversationKind,
  slackTurnSurface,
} from '../slack/thread-key.ts';
import {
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
import { type AgentAppBot, agentAppSiblings, listAgentAppBots } from '../slack/agent-app-bots.ts';
import { slackAdmissionInStore } from '../slack/admission-path.ts';
import type { SlackContextSelf } from '../slack/thread-context.ts';
import { createSlackReadGate, sharesSlackAppReadBudget } from '../slack/read-budget.ts';
import {
  reconcileSlackPublicContextMutation,
  recordSlackThreadEventMessage,
  recordDeliveredSlackAgentMessage,
} from '../slack/public-context.ts';
import {
  selectSlackPresentationOwner,
  type SlackEditAdmission,
  type SlackStateStore,
} from '../slack/claim-store.ts';
import type { SlackMessageEdit } from '../slack/edits.ts';
import {
  steeringReplyTarget,
} from '../slack/steering-replies.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type {
  TurnSteeringDecision,
} from '../slack/turn-job-types.ts';
import { slackPlatformErrorCode } from '../slack/errors.ts';
import { createDirectSlackTransport } from '../slack/transport/direct.ts';
import { ownerUserGroupToken } from '../slack/user-group-authority.ts';
import {
  isRetryableDependencyFailure,
  type SlackInboundEnvelope,
  type SlackTransport,
} from '../slack/transport/types.ts';
import { createGatewaySlackTransport } from '../slack/transport/gateway.ts';
import {
  AGENT_ASK_MAX_TARGETS,
  AGENT_ASK_PAUSE_TEXT,
  agentAskOrigin,
  agentSlackHandle,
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
import { slackDeliveryNamesWebConversation } from '../slack/conversation-kind.ts';
import { bindWebConversation } from '../slack/web-conversation-binding.ts';
import { isWebConversationId, replyPlace } from '../slack/web-conversation-id.ts';
import { parseCreditsAskAction, type CreditsAskAction } from '../slack/credits-ask.ts';
import {
  addAgentToChannel,
  parseAgentChannelAddClick,
  type AgentChannelAddRequest,
} from '../slack/agent-channel-offer.ts';
import {
  isSlackMemberJoinedChannelEvent,
  parseSlackAgentSessionStopped,
  type NormalizedSlackTurn,
  type SlackEventFixture,
  type SlackMessageEvent,
  type SlackStopButtonPress,
} from '../slack/types.ts';
import { CHICKPEA_INTRODUCTION_MAX_AGENTS, type SetupWakeRequest } from '../management/receipts.ts';
import {
  uiRefusalText,
  type SlackUiAdmission,
  type SlackUiClickOutcome,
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
  surfaceMessenger,
  uiSurfaceRecord,
} from '../slack/ui/host-surfaces.ts';
import { cardOfSlot, cardSettlementsOf } from '../slack/ui/card-set.ts';
import { BOARD_ANSWER_CALLBACK_ID, isBoardAnswerAction } from '../board/slack-marker.ts';
import {
  isKeyFormAction,
  KEY_FORM_CALLBACK_ID,
  parseUiControl,
  POST_STEP_KIND,
  type HostAgentChoiceSpec,
  type UiSurfaceRecord,
  type UiSurfaceResolution,
} from '../slack/ui/surface.ts';
import type {
  GatewayUiActionDelivery,
  GatewayViewSubmissionDelivery,
} from '../slack/gateway/protocol.ts';
import {
  type SlackEventExecution,
  SlackDurableEnqueueError,
  type SlackHostAddressedAdmission,
  type SlackWebAdmission,
  type SlackAgentAskAdmission,
  type SlackFrontDeskAdmission,
  type FrontDeskAdmissionOutcome,
  askMessageKey,
} from './slack-admission-contract.ts';
export type { SlackEventExecution } from './slack-admission-contract.ts';
import { admitSlackTurn, resolveTurnConversation } from './slack-admission.ts';
import {
  type ResolvedAgentRoutingActor,
  privateAgentActor,
  resolveAgentRoutingActor,
  resolvedAgentAvatarUrl,
  mayUseRunningSlackAgent,
} from './slack-admission-route.ts';
export {
  type ResolvedAgentRoutingActor,
  resolveAgentRoutingActor,
  postAgentRoutingFeedback,
  turnRequiresOwnedThread,
} from './slack-admission-route.ts';
export { classifyCandidateTurn } from './slack-admission-classifier.ts';
import {
  type SlackSteeringAdmission,
  settleSlackSteering,
  claimSteeringMessage,
  releaseSteeringMessage,
  refuseSlackStop,
} from './slack-steering.ts';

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
  handlers: Required<Pick<SlackChannelOptions, 'events' | 'interactions'>> = {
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
      events: refusingWebConversations(handlers.events),
      interactions: refusingWebConversations(handlers.interactions),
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

/**
 * Slack never names a web conversation as a delivery's channel, and only the
 * web entry point may admit one: such a delivery reaches no handler.
 */
function refusingWebConversations<D extends { payload: unknown }, R>(
  handler: (delivery: D) => R,
): (delivery: D) => R | undefined {
  return (delivery) => {
    if (!slackDeliveryNamesWebConversation(delivery.payload)) return handler(delivery);
    console.warn('[chickpea] Slack delivery dropped: its channel is a web conversation');
    return undefined;
  };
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
    console.error('[chickpea] Slack Events URL completion failed:', errorFacts(error));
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

function slackRoute(path: string, handle: SlackRouteHandler): SlackChannel['routes'][number] {
  const handler: SlackRouteHandler = async (c, next) => {
    try {
      return await handle(c, next);
    } catch (error) {
      // Preserve Flue's public status, headers and envelope for its own errors.
      const log = (ref: string | null) => console.error('[chickpea] Slack channel route failed:',
        { ...(ref && { ref }), route: path, ...errorWithFrames(error) });
      if (error instanceof FlueError) {
        const response = toHttpResponse(error, { request: c.req.raw });
        log(response.headers.get('flue-error-ref'));
        return response;
      }
      const ref = 'err_' + crypto.randomUUID();
      log(ref);
      return c.json({ error: {
        type: 'internal_error', message: 'An internal error occurred.',
        details: 'The server encountered an unexpected error while handling this request.', ref,
      } }, 500, { 'flue-error-ref': ref, 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'cross-origin' });
    }
  };
  return { method: 'POST', path, handler };
}

const routes: SlackChannel['routes'] = [
  slackRoute('/events', verifiedEventsHandler),
  slackRoute('/interactions', verifiedInteractionsHandler),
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
      console.error('[chickpea] Agent app press failed:', errorFacts(error));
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
        console.error('[chickpea] Slack click failed:', errorFacts(error));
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
    return Response.json({ response_action: 'errors', errors: { [field]: unsentAnswerText() } });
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
            console.error('[chickpea] Slack membership event failed:', errorFacts(error));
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
              console.error('[chickpea] App Home publish failed:', errorFacts(error));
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
            console.error('[chickpea] Slack Stop button intake failed:', errorFacts(error));
          }),
        );
        return;
      }
      const known = hosted && installation.health !== 'healthy' ? undefined : { installation, credentials };
      detach(
        c,
        processSlackEvent(payload as unknown as SlackEventFixture, platformEnv, undefined, undefined, undefined, known).catch((error) => {
          console.error('[chickpea] Slack event intake failed:', errorWithFrames(error));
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
        console.error('[chickpea] Slack event intake failed:', errorWithFrames(error));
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
        console.error('[chickpea] Slack click failed:', errorFacts(error));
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
        console.error('[chickpea] private Channel setup action failed:', errorFacts(error));
      }));
      return;
    }
    const setupAgain = parsePrivateChannelSetupAgainAction(payload);
    if (setupAgain) {
      detach(c, processDirectPrivateChannelSetup(
        setupAgain.workspaceId, payload.api_app_id, c.env as PlatformEnv | undefined,
        (execution) => completePrivateChannelSetupAgain(setupAgain, execution),
      ).catch((error) => {
        console.error('[chickpea] private Channel setup action failed:', errorFacts(error));
      }));
      return;
    }
    const creditsAsk = parseCreditsAskAction(payload);
    if (creditsAsk) {
      detach(c, processDirectCreditsAsk(
        creditsAsk, payload.api_app_id ?? '', c.env as PlatformEnv | undefined,
      ).catch((error) => {
        console.error('[chickpea] Ask an Owner click failed:', errorFacts(error));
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
        console.error('[chickpea] App Home Agent seed failed:', errorFacts(error));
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
    console.warn('[chickpea] Slack introduction claim failed:', errorFacts(error));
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
      console.warn('[chickpea] Slack suggested prompts refused:', slackCode(code));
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
    timing?: SlackEventExecution['timing'];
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
  if (providedExecution?.timing) providedExecution.timing.binding = Date.now();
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
    ...(providedExecution?.timing ? { timing: providedExecution.timing } : {}),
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

/** Attempts of one host-addressed turn's admission when a dependency fails transiently. */
const AGENT_ASK_ADMISSION_ATTEMPTS = 3;

/**
 * The installation a host-addressed turn (an ask, a front-desk hand-off, or a
 * setup's wake) runs on, and, on a gateway installation, the gateway
 * execution it is admitted through. Undefined when the workspace cannot run
 * a turn now: no healthy chickpea-v1 installation, or a gateway binding that
 * no longer matches it.
 */
export async function hostAddressedExecution(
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
  if (outcome === 'admitted' || outcome === 'duplicate' || outcome === 'silent') return;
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
  if (before && (admission.outcome === 'silent' || admission.outcome === 'refused' || admission.outcome === 'failed')) {
    await giveBackFrontDeskThread(config, turn, before, input.agentId).catch((err: unknown) => {
      console.warn('[chickpea] front desk thread was not given back:', errorFacts(err));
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
        console.error('[chickpea] agent turn was not admitted:', errorFacts(error));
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
      eventId: coAddressedEventId(turn.channelId, turn.messageTs, agent.agentId),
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
  /** On a context bound to a web conversation: the chat rule for what its person does there (bindWebConversation). */
  authorizeWebTurn?: SlackInstallationExecutionContext['authorizeWebTurn'];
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
 * never consume the control. It answers what the click came to.
 */
async function handleSlackUiAction(input: SlackUiContext & { action: SlackUiAction }): Promise<SlackUiClickOutcome> {
  const { action, stores, client } = input;
  const addClick = parseAgentChannelAddClick(action);
  if (addClick) return await addRequestedAgentToChannel({ ...input, request: addClick }) ?? 'ignored';
  if (isKeyFormAction(action.actionId)) {
    const keyForm = await import('../slack/key-form.ts');
    await keyForm.explainKeyCardClick(keyForm.keyFormContextOf(input), action);
    return 'ignored';
  }
  // A Work Board question's Answer button: host code answers it, never an Agent's turn.
  if (isBoardAnswerAction(action.actionId)) {
    await (await import('../slack/board-ask-modal.ts')).explainBoardAnswerClick(input, action);
    return 'ignored';
  }
  const control = parseUiControl(action);
  // Link buttons also send block_actions, and so does choosing a value in a
  // form's field (in a message or a modal); only Submit answers a form.
  if (!control || control.kind === 'link' || control.kind === 'field') return 'ignored';
  if (!stores.slackState.executeUiSurface) return 'unavailable';
  const state = stores.slackState as UiSurfaceState;
  // A card set settles card by card: a click is answered for its own card.
  const card = control.kind === 'cards' && control.valueIndex !== undefined ? cardOfSlot(control.valueIndex) : undefined;
  const refuse = async (refusal: UiRefusal, surface?: UiSurfaceRecord): Promise<UiRefusal> => {
    emitUiInteraction('refused', refusal);
    await sendUiNotice(client, {
      channelId: action.channelId,
      userId: action.userId,
      text: uiRefusalText(refusal, surface, card),
      ...(surface?.threadTs ? { threadTs: surface.threadTs } : {}),
    });
    return refusal;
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
  const redraw = (next: UiSurfaceRecord | undefined) => {
    // A post's own button redraws in the post, even should its surface have lost the mark.
    if (next?.spec.kind === 'cards' || (next?.spec.kind === 'actions' && (next.spec.inMessage || control.kind === POST_STEP_KIND))) {
      return redrawClickedMessage(input, next);
    }
    return redrawUiSurface(messenger, next);
  };
  if (!surface.messageTs) {
    surface = await uiSurfaceRecord(state, {
      kind: 'bind_surface_message', id: surface.id, messageTs: action.messageTs,
      ...(action.message ? { message: action.message } : {}),
    }) ?? surface;
  }
  if (surface.spec.kind === 'agent_choice') {
    await handleAgentChoiceClick({ ...input, surface, spec: surface.spec, choice: control.valueIndex, redraw });
    return 'ignored';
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
      await sendUiNotice(client, {
        channelId: action.channelId,
        userId: action.userId,
        text: formErrorsText(surface, spec.form, read.errors),
        threadTs: surface.threadTs,
      });
      return 'invalid';
    }
    answer = { choice: 0, values: encodeFormValues(read.values) };
  } else {
    // Ticking a checkbox or choosing in a picker before Submit also sends
    // block_actions; only a complete answer goes on, and nothing is consumed.
    answer = interactiveAnswer(surface, control, action);
    if (!answer) return 'ignored';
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
    return 'admitted';
  }
  if (outcome === 'not_current') {
    await redraw(await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'expired' }));
  } else if (outcome === 'answered' || outcome === 'closed') {
    await redraw(current);
  }
  const answered = current.status === 'resolved' || (card !== undefined && cardSettlementsOf(current)[card]);
  return refuse(answered ? 'answered' : outcome, current);
}

// The gateway forwards no message. Only card sets keep a copy.
async function redrawClickedMessage(
  context: SlackUiContext & { action: SlackUiAction },
  surface: UiSurfaceRecord,
): Promise<void> {
  const { action, client, stores, platformEnv } = context;
  const { readCardSetMessage, redrawCardSet, redrawPostSteps } = await import('../slack/ui/card-set-message.ts');
  const redraw = surface.spec.kind === 'cards' ? redrawCardSet : redrawPostSteps;
  await redraw({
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
  return { refusal: 'unavailable', text: unsentAnswerText(surface.channelId) };
}

const unsentAnswerText = (channelId?: string) => `Not sent yet. Try again, or reply in the ${replyPlace(channelId)} instead.`;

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
): Promise<Awaited<ReturnType<typeof addAgentToChannel>>> {
  const { request, stores, transport, botUserId, platformEnv } = input;
  const installationBot = input.execution?.agentApp ? input.execution.installationBot : transport;
  if (!botUserId) return 'unavailable';
  return addAgentToChannel(request, {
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
  const context = await directSlackUiContext(action.workspaceId, appId, platformEnv, action.channelId);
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

/**
 * The bound direct installation for a verified interaction, with its bot
 * client, or the web conversation client when `channelId` is a web
 * conversation's.
 */
async function directSlackUiContext(
  workspaceId: string,
  appId: string,
  platformEnv: PlatformEnv | undefined,
  channelId?: string | null,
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
  return bindWebConversation({
    appId,
    platformEnv,
    stores,
    client: createSlackWebClient(credentials.botToken),
    transport: createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)),
    ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
  }, workspaceId, channelId, () => stores.webChat ?? getWebChatStore(platformEnv), () => ({
    identity: stores.identity, config: stores.config, agentApps: { env: platformEnv, settings: stores.settings },
  }));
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
    console.warn('[chickpea] Slack modal did not open:', errorFacts(error));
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
        console.error('[chickpea] Slack key form failed:', errorKind(error));
      }));
    });
  }
  if (submission.callbackId === BOARD_ANSWER_CALLBACK_ID) {
    const { answerBoardFormSubmission } = await import('../slack/board-ask-modal.ts');
    return answerBoardFormSubmission(submission, platformEnv, pendingContext, (context) => {
      detach(c, handleSlackUiViewSubmission({ ...context, submission }).catch((error) => {
        console.error('[chickpea] Work Board answer failed:', errorKind(error));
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
    console.error('[chickpea] Slack form submission failed:', errorFacts(error));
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
  channelId?: string | null,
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
  // The turn a click admits is bound at its admission (admitSlackTurn), so `execution` stays the installation's.
  return bindWebConversation({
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
  }, delivery.workspaceId, channelId, () => stores.webChat ?? getWebChatStore(platformEnv), () => ({
    identity: stores.identity, config: stores.config, agentApps: { env: platformEnv, settings: stores.settings },
  }));
}

export async function processGatewayUiAction(
  delivery: GatewayUiActionDelivery,
  platformEnv?: PlatformEnv,
  providedClient?: GatewayDeploymentClient,
  providedExecution?: GatewayUiExecution,
): Promise<'accepted' | 'rejected'> {
  const context = await gatewaySlackUiContext(delivery, platformEnv, providedClient, providedExecution, delivery.channelId);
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
      console.warn('[chickpea] private Channel setup could not finish:', errorFacts(error));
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
    console.error('[chickpea] edit admission failed:', errorFacts(err));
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
    console.error('[chickpea] node turn wake failed:', errorFacts(err));
  });
  if (execution?.durableIngress) {
    void wake;
    return;
  }
  await wake;
}

export async function processSlackEvent(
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
  web?: SlackWebAdmission,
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
  // A card click is a synthetic message. Only admission can say whether the person answered.
  if (!ask && !ui && installation.runtimeContract === 'chickpea-v1' && payload.event.type === 'message' && !isWebConversationId(payload.event.channel)) {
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
  // The conversation's own Agent and person, read from its store: the one Agent a turn there may reach.
  const conversation = isWebConversationId(normalization.turn.channelId)
    ? await (await import('../web-chat/admission.ts')).liveWebConversation(stores, platformEnv, normalization.turn)
    : undefined;
  // Its store could not say: nothing is admitted, and the generation is not taken for replaced.
  if (conversation === 'unavailable') {
    if (web) web.refusal = 'unavailable';
    return;
  }
  // Only an ask or a press arrives without the web entry point's admission.
  const admission = web ?? (conversation && (ask || ui) ? {} : undefined);
  if (admission && conversation) admission.conversation = conversation;
  const outcome = await admitSlackTurn({
    turn: normalization.turn,
    ...(conversation ? { webAgentId: conversation.agentId } : {}),
    ...(admission ? { web: admission } : {}),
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
  if (web) web.outcome = outcome;
}

/** The single-surface requests whose answer is read again as the web press route reads a card. */
const WEB_SURFACE_REREADS: ReadonlySet<string> = new Set(['get_surface', 'bind_surface_message', 'close_surface', 'settle_surface']);

/**
 * The stores a press in a web conversation is handled with: every read of the
 * surface store hides a web card from Slack's handlers, so this press reads
 * its card by the one read that returns it, and its writes name the
 * conversation it was pressed in.
 */
function withWebSurfaces(stores: AppStores, channelId: string): AppStores {
  const execute = stores.slackState.executeUiSurface?.bind(stores.slackState);
  if (!execute) return stores;
  const slackState = new Proxy(stores.slackState, {
    get(target, property) {
      if (property === 'executeUiSurface') {
        return async (request: Parameters<typeof execute>[0]) => {
          const written = request.kind === 'bind_surface_message' || request.kind === 'open_surface' ||
              request.kind === 'close_surface' || request.kind === 'resolve_surface' || request.kind === 'replace_surface_spec';
          const answer = request.kind === 'get_surface' ? undefined : await execute(written ? { channelId, ...request } : request);
          return WEB_SURFACE_REREADS.has(request.kind) && 'id' in request
            ? execute({ kind: 'get_web_surface', id: request.id })
            : answer!;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...stores, slackState };
}

type WebConversationProvided = {
  stores?: AppStores; gatewayClient?: GatewayDeploymentClient; enqueueTurn?: SlackEventExecution['enqueueTurn'];
};

/** The installation's click context bound to one web conversation, whose cards its stores read and write (withWebSurfaces). */
async function webConversationUiContext(
  workspaceId: string,
  channelId: string,
  platformEnv: PlatformEnv | undefined,
  provided: WebConversationProvided | undefined,
): Promise<SlackUiContext | undefined> {
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  if (!installation || installation.runtimeContract !== 'chickpea-v1') return undefined;
  const context = installation.transportMode === 'gateway'
    ? await gatewaySlackUiContext(
        { workspaceId, bindingId: installation.gatewayBindingId ?? '' },
        platformEnv,
        provided?.gatewayClient,
        { stores, ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}) },
        channelId,
      )
    : await directSlackUiContext(workspaceId, installation.appId ?? '', platformEnv, channelId);
  return context && { ...context, stores: withWebSurfaces(context.stores, channelId) };
}

/**
 * A press on a control of a message in a web conversation, as the action
 * Slack's interaction route parses from `block_actions`, handed to the same
 * handler with the presser's own Slack user. The answer it admits passes the
 * web admission: the generation is checked live and the chat rule decided
 * again. A control that opens a modal opens it as a Slack click does, with a
 * trigger the conversation's store issues, and the web conversation client
 * records the modal (`opened`); one that cannot open goes on to the handler,
 * which says why. It answers what the click came to (SlackUiClickOutcome);
 * `unavailable` when the workspace cannot run a turn now. The caller has
 * checked the chat rule and that the conversation is the presser's live one.
 */
export async function pressWebConversationControl(
  action: SlackUiAction,
  platformEnv?: PlatformEnv,
  provided?: WebConversationProvided,
): Promise<SlackUiClickOutcome | 'opened' | 'unsupported'> {
  const { workspaceId, channelId } = action;
  if (!isWebConversationId(channelId)) return 'unsupported';
  const context = await webConversationUiContext(workspaceId, channelId, platformEnv, provided);
  if (!context) return 'unavailable';
  if (opensModal(action)) {
    const issued = await (context.stores.webChat ?? getWebChatStore(platformEnv)).execute({ op: 'issue_trigger', workspaceId, channelId });
    if (issued.ok && issued.triggerId && await openSlackUiModal({ ...action, triggerId: issued.triggerId }, context)) return 'opened';
  }
  return handleSlackUiAction({ ...context, action });
}

/**
 * A modal submitted in a web conversation, as the submission Slack's
 * interaction route parses from `view_submission`, with the person's own
 * Slack user. It is read as Slack's request is: field errors, and a card
 * that can no longer be answered, are the `responseAction` and the modal
 * stays open. A valid one goes to the same handler, which admits the answer
 * through the web admission or saves the key, before this answers. The
 * caller has checked the chat rule and that `submission` is the open modal
 * of the person's live conversation `channelId`.
 */
export async function submitWebConversationModal(
  submission: SlackUiViewSubmission,
  channelId: string,
  platformEnv?: PlatformEnv,
  provided?: WebConversationProvided,
): Promise<{ responseAction?: Record<string, unknown> } | 'unavailable'> {
  if (!isWebConversationId(channelId)) return 'unavailable';
  const context = await webConversationUiContext(submission.workspaceId, channelId, platformEnv, provided);
  if (!context) return 'unavailable';
  const keyForm = submission.callbackId === KEY_FORM_CALLBACK_ID;
  const cardId = keyForm
    ? (await import('../slack/ui/key-card.ts')).parseKeyFormMetadata(submission.privateMetadata)?.cardId
    : viewSubmissionSurfaceId(submission);
  const card = cardId ? await readUiSurface(context.stores, cardId) : undefined;
  // A modal answers a card of the conversation it was opened in, and no other's.
  const reading = card && card.channelId !== channelId ? readViewSubmission(submission, undefined, undefined, 'chat')
    : keyForm ? await (await import('../slack/key-form.ts')).readKeyFormSubmission(submission, context.stores, undefined, true)
    : readViewSubmission(submission, card, undefined, 'chat');
  if (!reading.ok) return { responseAction: reading.responseAction };
  await handleSlackUiViewSubmission({ ...context, submission });
  return {};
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
    console.warn('[chickpea] Stop button admission failed:', errorFacts(err));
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
      console.warn('[chickpea] Agent app Channel add could not finish:', errorFacts(error));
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
      console.warn('[chickpea] private Channel setup card unavailable:', errorFacts(error));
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
    console.error('[chickpea] channel onboarding post failed:', errorFacts(err));
  }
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

