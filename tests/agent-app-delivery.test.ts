import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { Hono, type ExecutionContext } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { BOARD_ANSWER_ACTION_ID, BOARD_ANSWER_CALLBACK_ID, BOARD_BLOCK_ID_PREFIX } from '../src/board/slack-marker.ts';
import type { BoardActor, BoardTaskView } from '../src/board/types.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { DeliveredMessage } from '@flue/runtime';
import { slackTenantInstructions } from '../src/agents/shared-prefix-layout.ts';
import {
  admitSetupWake,
  markSlackInstallationEnded,
  processSlackAgentAsks,
  serveAgentAppSlackDelivery,
  setupWakeTurnJobId,
  channel as slackChannel,
} from '../src/channels/slack.ts';
import { agentTeammateHandles } from '../src/config/effective-config.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { EncryptedCredentialStore } from '../src/config/settings-store.ts';
import { closeNodeStateStores, getSettingsStore, resolveStores, type AppStores, type PlatformEnv } from '../src/config/state-backend.ts';
import { AWAITING_OWN_APP, type AgentAppLifecycle, type CustomAgentConfig, appRecordOf } from '../src/config/types.ts';
import { createLiveWorkspaceManagementService } from '../src/management/live-service.ts';
import { deliverManagementReceiptToSlack, formatManagementSetupReceipt, reconcileScheduleActionReceipts } from '../src/management/receipts.ts';
import { invokeWorkspaceManagementTool } from '../src/management/tool-adapter.ts';
import { drainManagementReceiptOutbox, isAgentAppSwitchJob, isFinalOutboxAttempt } from '../src/management/receipts.ts';
import type { ManagementStore } from '../src/management/store.ts';
import type { ManagementActorContext, ManagementAgentAppSwitchJob } from '../src/management/types.ts';
import {
  type AgentSlackAppsHost,
  agentSlackAppIngress,
  configureAgentSlackApps,
  endAgentSlackApp,
  retireAgentSlackApps,
  withAgentSlackAppHandoff,
} from '../src/slack/agent-apps/host.ts';
import {
  agentAppBotCredentials,
  agentAppPresenceHooks,
  armUnfinishedAgentAppMoves,
  continueAgentAppSwitch,
  createAgentSlackAppRoutes,
  withAgentAppExecution,
} from '../src/slack/agent-apps/index.ts';
import { START_APP_ACTION } from '../src/slack/agent-apps/pages.ts';
import { BOARD_ANSWER_BLOCK_ID } from '../src/slack/board-ask-modal.ts';
import { drainBoardOutbox, type BoardProjectionDeps } from '../src/slack/board-projection.ts';
import { clearAdmissionMembershipsForTests } from '../src/slack/agent-apps/place.ts';
import { readAppSecrets, saveConfigurationToken, writeAppSecrets } from '../src/slack/agent-apps/secrets.ts';
import { agentAppFollow } from '../src/slack/agent-apps/service.ts';
import { createAgentAppSlackApi } from '../src/slack/agent-apps/slack-api.ts';
import { generateCredentialKeyring, loadCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { AGENT_ASK_PAUSE_TEXT, AGENT_ASK_TURN_LIMIT, createAgentAskCollector } from '../src/slack/agent-asks.ts';
import { OPEN_AGENT_DM_ACTION_ID, START_AGENT_ACTION_ID } from '../src/slack/app-home.ts';
import { CANVASES_NOT_IN_THIS_CHANNEL, CANVASES_NOT_IN_THIS_CONVERSATION, createSlackCanvasTools, slackCanvasService } from '../src/slack/canvases/tools.ts';
import { createSlackChannel } from '../src/slack/channel-creation/runtime.ts';
import { startSlackGroupDm } from '../src/slack/group-dm/runtime.ts';
import { AGENT_CHANNEL_ADD_ACTION } from '../src/slack/agent-channel-offer.ts';
import { invalidateStoredSlackPublicUrl } from '../src/slack/credentials.ts';
import { canonicalSlackMarkdownText } from '../src/slack/message-format.ts';
import { createSlackAttachmentAnalysis, formatSlackAttachmentSignal } from '../src/slack/attachment-context.ts';
import { runAttachmentClient, runSlackClient } from '../src/slack/agent-apps/files.ts';
import { admissionSpeaker, hostPostSpeaker } from '../src/slack/agent-apps/place.ts';
import { AttachmentReadError } from '../src/slack/attachment-client.ts';
import { mintWebConversationId } from '../src/slack/web-conversation-id.ts';
import { createArtifactReceiptAccumulator, type SlackArtifactReceipts } from '../src/slack/artifact-receipts.ts';
import { stageArtifactWithReceipt } from '../src/slack/artifact-staging.ts';
import { createSlackFileTransport } from '../src/slack/file-transport.ts';
import { WebClientPresenter } from '../src/slack/web-client-presenter.ts';
import { invokeSlackWorkspaceManagementTool, turnSlackFiles, type SlackManagementSignal } from '../src/management/slack-tools.ts';
import { skillMarkdown } from './helpers/zip.ts';
import { configureHostedSlackPermissionsUpdate } from '../src/slack/hosted-permissions.ts';
import { syncHostedWorkspaceInstallation } from '../src/slack/hosted-installation.ts';
import { slackInstallationCredentialId, withHostedSlackApp } from '../src/slack/hosted-slack-app.ts';
import {
  invalidateSlackInstallationCredentialCache,
  resolveSlackInstallationCredentials,
  SlackCredentialRecoveryOnlyError,
  writeHostedSlackBotCredentials,
} from '../src/slack/installation-credentials.ts';
import {
  resolveSlackInstallationExecutionContext,
  SlackInstallationUnavailableError,
  turnJobRunSpeaker,
  verifySlackInstallationTurnAccess,
} from '../src/slack/installation-execution.ts';
import { slackPresentationStatePort, startNodeTurnRelay, stopNodeTurnRelay, wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { deliverAgentFailureFinal, runTurn } from '../src/slack/run-turn.ts';
import { redrawCardSetAsAgent } from '../src/slack/ui/agent-card-redraw.ts';
import { validatePresentCards } from '../src/slack/ui/presentation-tools.ts';
import { renderCards } from '../src/slack/ui/render-display.ts';
import type { ResolvedRoutineAuthority } from '../src/routines/agent-authority.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { deliverRoutineResult } from '../src/routines/delivery.ts';
import { routineResultComponents } from '../src/routines/post-components.ts';
import { resolveRoutineRuntimeAccess } from '../src/routines/runtime.ts';
import type { RoutineDefinition, RoutineRun, RoutineScheduleActionResult, RoutineStore } from '../src/routines/types.ts';
import { recordDeliveredSlackAgentMessage } from '../src/slack/public-context.ts';
import { SLACK_READ_MESSAGES, SlackReadError } from '../src/slack/reading/errors.ts';
import { slackReadingService } from '../src/slack/reading/tools.ts';
import { messagePrincipal, resolveSlackRunPrincipal, turnSpeakerSource, type SlackRunPrincipal, type SlackSchedulePrincipal } from '../src/slack/run-principal.ts';
import { routineSpeakerSettingKey, serializeRoutineSpeaker } from '../src/routines/schedule-signal.ts';
import { generatedAgentAvatarPng } from '../src/slack/agent-presence/avatar-assets.ts';
import { AgentPresenceReconciler } from '../src/slack/agent-presence/reconciler.ts';
import { AGENT_APP_BOT_SCOPES } from '../src/slack/scopes.ts';
import { createDirectSlackTransport } from '../src/slack/transport/direct.ts';
import type { SlackTransport } from '../src/slack/transport/types.ts';
import { editTurnJobId } from '../src/slack/edits.ts';
import type { PendingTurnJob } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { INTERACTIVE_SURFACE_SLOT, SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../src/slack/ui/interactive-tools.ts';
import { formFieldBlockId } from '../src/slack/ui/render-form.ts';
import { displaySurfaceId, uiActionId, uiBlockId, uiSurfaceId, uiValue, type UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { escapeMrkdwn } from '../src/slack/ui/text.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const HOSTED = { CHICKPEA_TENANCY: 'installation', SLACK_TAG_PUBLIC_URL: 'https://hosted.example' };
const MAIN_APP = { appId: 'AHOSTED1', signingSecret: 'main-app-signing-secret' };
const MAIN_BOT = 'xoxb-main-bot';
const TEAM = 'TTENANT1';
const AGENT_APP = 'A0AGENT1';
const AGENT_SECRET = 'agent-app-signing-secret';
const AGENT_BOT = 'xoxb-agent-bot';
const AGENT_BOT_USER = 'UAGENTBOT';
/** The Owner's DM with Chickpea's app. `D1` is their DM with Support's own app. */
const CHICKPEA_DM = 'DCHICKPEA';
const DM_BOTS: Partial<Record<string, string>> = { D1: AGENT_BOT, [CHICKPEA_DM]: MAIN_BOT };
const FINANCE_APP = 'A0AGENT2';
const FINANCE_BOT = 'xoxb-finance-bot';
const FINANCE_BOT_USER = 'UFINBOT';
const BOTS = [[MAIN_BOT, 'UBOT'], [AGENT_BOT, AGENT_BOT_USER], [FINANCE_BOT, FINANCE_BOT_USER]] as const;
/** Each Agent app bot's DM with the Owner, as `conversations.open` names it. */
const APP_DMS: Partial<Record<string, string>> = { [AGENT_BOT]: 'D1', [FINANCE_BOT]: 'DFINANCE' };
const HOST: AgentSlackAppsHost = {
  requestUrls: () => ({ events: 'https://cloud.test/e', interactions: 'https://cloud.test/i' }),
  redirectUri: 'https://cloud.test/slack/agent-apps/callback',
  allowUrl: (agentId) => `https://cloud.test/slack/agent-apps/allow/${agentId}`,
  addUrl: (agentId) => `https://cloud.test/slack/agent-apps/add/${agentId}`,
};

interface SlackCall { method: string; token: string | undefined; body: URLSearchParams }

interface Harness {
  stores: AppStores;
  calls: SlackCall[];
  /** The user groups Slack has turned off. */
  groupsOff: Set<string>;
  base: PlatformEnv;
  delivery: PlatformEnv;
  installedAt: number;
  /** The hosted bot's active credential revision. */
  hostedRevision: string;
  ownerMembershipId: string;
  /**
   * `settle` waits for the work the delivery detaches. A message event's message is in Slack, as it is when Slack
   * sends it, unless the delivery is `forged`: then Slack holds only what it held before.
   */
  deliver(
    kind: 'events' | 'interactions', body: unknown, options?: { env?: PlatformEnv; secret?: string; settle?: boolean; forged?: boolean },
  ): Promise<Response>;
  /** Puts a message in a conversation in Slack, as a person sending it does, with no delivery. */
  hold(channelId: string, message: Record<string, unknown>): void;
  /** The files the messages Slack holds in a conversation carry: what a person there sees. */
  filesIn(channelId: string): string[];
  /** The same Slack event or click as Chickpea's own app receives it; settles once the work it detaches is done. */
  deliverToChickpea(body: unknown, kind?: 'events' | 'interactions'): Promise<Response>;
  secrets(): { credentials: EncryptedCredentialStore; keyring: ReturnType<typeof loadCredentialKeyring>; slack: ReturnType<typeof createAgentAppSlackApi> };
}

function userAgent(id: string, name: string, handle: string): CustomAgentConfig {
  return {
    id, kind: 'user', revision: 1, name, instructions: `You are ${name}.`, enabled: true, lifecycle: 'active',
    editPolicy: 'creator_and_admins', configurationGeneration: 1, model: 'local-stub/agent-app',
    slackPresence: {
      requestedHandle: handle, normalizedHandle: handle, desiredState: 'active', health: 'healthy',
      avatar: { kind: 'generated', revision: 1, seed: id }, userGroupId: `S${handle.toUpperCase()}`,
    },
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
}

/**
 * `lostHostedBot` writes the hosted bot's bundle under a key this deployment never holds, so it cannot be read.
 * `notMemberOf` names, per bot token, the Channels that bot is not in until it joins one; every bot is in every other Channel.
 * `privateChannels` are private; every other Channel is public. As in Slack, a bot not in a private Channel is answered
 *   `channel_not_found` when it looks the Channel up.
 * `sharedFrom` are Channels whose `conversations.info` names another workspace as their context team.
 * `refuse` answers a call, keyed `<method> <token>`, with that Slack error.
 * `rateLimited` answers a call, keyed the same way, with HTTP 429 and a one-second Retry-After.
 * `rateLimits` answers the next call matching each entry once with HTTP 429 and that Retry-After, in seconds.
 * `history` and `replies` are the messages `conversations.history` and `conversations.replies` return; `reactions.get` finds its message in `replies`.
 * `grantedScopes` are, per Agent app bot token, the scopes Slack granted it; by default today's.
 * `beforeCall` sees each call that is not refused or rate limited, before Slack answers it; Slack answers once it settles.
 */
async function withHarness(
  t: TestContext,
  run: (harness: Harness) => Promise<void>,
  options: {
    lostHostedBot?: boolean;
    notMemberOf?: Partial<Record<string, readonly string[]>>;
    privateChannels?: readonly string[];
    sharedFrom?: readonly string[];
    refuse?: Partial<Record<string, string>>;
    rateLimited?: readonly string[];
    history?: readonly Record<string, unknown>[];
    replies?: readonly Record<string, unknown>[];
    grantedScopes?: Partial<Record<string, readonly string[]>>;
    rateLimits?: Array<{ call: string; retryAfter: number }>;
    beforeCall?: (method: string, body: URLSearchParams) => void | Promise<unknown>;
  } = {},
): Promise<void> {
  await stopNodeTurnRelay();
  const keys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH', 'CHICKPEA_CREDENTIAL_KEYRING_PATH'] as const;
  const previous = keys.map((key) => process.env[key]);
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-agent-app-'));
  process.env.TAG_DB_PATH = ':memory:';
  process.env.SLACK_STATE_DB_PATH = ':memory:';
  process.env.CHICKPEA_AUTH_DB_PATH = ':memory:';
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(directory, 'credential-keyring.json');
  const previousFetch = globalThis.fetch;
  closeNodeStateStores();
  invalidateSlackInstallationCredentialCache();
  invalidateStoredSlackPublicUrl();
  configureAgentSlackApps(HOST);
  clearAdmissionMembershipsForTests();
  t.after(() => {
    globalThis.fetch = previousFetch;
    configureAgentSlackApps(undefined);
    closeNodeStateStores();
    invalidateSlackInstallationCredentialCache();
    invalidateStoredSlackPublicUrl();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(directory, { recursive: true, force: true });
  });
  const base = scopeInstallationEnv(HOSTED, { installationId: 'inst_tenant_a' });
  const stores = resolveStores(base);
  const owner = await createSlackOwner(stores.identity, { teamId: TEAM, userId: 'U1' });
  const hostedKeyring = options.lostHostedBot ? generateCredentialKeyring('key_lost') : loadCredentialKeyring();
  const hostedRevision = await writeHostedSlackBotCredentials({ state: stores.identity, keyring: hostedKeyring }, null, {
    botToken: MAIN_BOT, botUserId: 'UBOT', appId: MAIN_APP.appId, teamId: TEAM,
    grantedScopes: ['chat:write', 'users:read'], validatedAt: Date.now(),
  });
  await syncHostedWorkspaceInstallation(withHostedSlackApp(base, MAIN_APP), { teamId: TEAM, appId: MAIN_APP.appId, botUserId: 'UBOT' });
  const installedAt = Date.now() - 60_000;
  const support = await stores.config.createAgent(userAgent('agent_support', 'Support', 'support'));
  await stores.config.createAgent(userAgent('agent_finance', 'Finance', 'finance'));
  await stores.config.putChannel({ workspaceId: TEAM, channelId: 'C1', label: 'team', lifecycle: 'active' }, 0);
  for (const agentId of ['agent_support', 'agent_finance']) {
    await stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: 'C1', agentId, status: 'active',
      createdByMembershipId: owner.membership.id, channelLabel: 'team', channelIsPrivate: false,
    }, 0);
  }
  // As this build makes an app: it already matches its Agent.
  const live: AgentAppLifecycle = {
    state: 'active', at: installedAt, app: { appId: AGENT_APP, clientId: '1.client' }, icon: 'agent_avatar',
    botUserId: AGENT_BOT_USER, installedAt, installedBy: 'U1', follows: agentAppFollow(support, AGENT_APP, HOST, 'inst_tenant_a').target,
  };
  await stores.config.updateAgent(support.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
      avatar: support.slackPresence!.avatar, app: live, released: { userGroupId: 'SSUPPORT' },
    },
  }, support.revision);
  const secrets = () => ({
    credentials: stores.settings as unknown as EncryptedCredentialStore, keyring: loadCredentialKeyring(), slack: createAgentAppSlackApi(),
  });
  await writeAppSecrets(secrets(), AGENT_APP, support.id, { clientSecret: 'client-secret', signingSecret: AGENT_SECRET, botToken: AGENT_BOT }, null);

  const calls: SlackCall[] = [];
  // Support's app holds its handle, so its released group is off in Slack.
  const groupsOff = new Set(['SSUPPORT']);
  const outside = new Map(Object.entries(options.notMemberOf ?? {}).map(([token, channels]) => [token, new Set(channels)]));
  // Who posted each message, so an edit by another token is refused as Slack refuses it.
  const posters = new Map<string, string | undefined>();
  // The messages Slack holds, per conversation and ts: what people sent, and what each bot posted.
  const held = new Map<string, Map<string, Record<string, unknown>>>();
  const hold = (channelId: string, message: Record<string, unknown>) => {
    const conversation = held.get(channelId) ?? new Map<string, Record<string, unknown>>();
    held.set(channelId, conversation);
    conversation.set(String(message.ts), message);
  };
  // What a delivered message event says happened in Slack, done in Slack.
  const happened = (body: unknown) => {
    const event = (body as { event?: Record<string, unknown> } | undefined)?.event;
    if (!event || (event.type !== 'message' && event.type !== 'app_mention') || typeof event.channel !== 'string') return;
    const { type: _type, channel, channel_type: _kind, event_ts: _eventTs, ...message } = event;
    if (event.subtype === 'message_deleted') held.get(channel)?.delete(String(event.deleted_ts));
    else if (event.subtype === 'message_changed') hold(channel, event.message as Record<string, unknown>);
    else hold(channel, message);
  };
  // `conversations.history` or `conversations.replies` for the one message at a ts, as Slack answers it.
  const pointRead = (method: string, token: string | undefined, body: URLSearchParams): Record<string, unknown> => {
    const channel = body.get('channel') ?? '';
    if (DM_BOTS[channel] && DM_BOTS[channel] !== token) return { ok: false, error: 'channel_not_found' };
    if (outside.get(token ?? '')?.has(channel)) {
      return { ok: false, error: options.privateChannels?.includes(channel) || channel.startsWith('G') ? 'channel_not_found' : 'not_in_channel' };
    }
    const ts = body.get('latest')!;
    const messages = [...(held.get(channel)?.values() ?? [])];
    const at = messages.filter((message) => message.ts === ts);
    if (method === 'conversations.history') {
      // A reply is in its thread, not in the conversation's history, unless it was also sent to the conversation.
      return { ok: true, messages: at.filter((message) => !message.thread_ts || message.thread_ts === message.ts || message.subtype === 'thread_broadcast') };
    }
    const root = body.get('ts');
    const parent = messages.find((message) => message.ts === root && (!message.thread_ts || message.thread_ts === message.ts));
    if (!parent) return { ok: false, error: 'thread_not_found' };
    return { ok: true, messages: [parent, ...at.filter((message) => message.thread_ts === root && message.ts !== root)] };
  };
  // Files a bot uploaded, by id, with the token that uploaded each. As in Slack, a file completed with no conversation
  // is its uploader's alone until that bot posts its permalink where it is; a post of another bot's file shares nothing.
  const made = new Map<string, { owner: string | undefined; file: Record<string, unknown> }>();
  // A file a person shared, for a bot that reads where it was shared: as in Slack, a DM's only by that DM's bot, and a
  // Channel's by a bot in it; and a file a bot made, for that bot. Its `preview` stands for its bytes.
  const sharedFile = (fileId: string, token: string | undefined) => {
    if (token && made.get(fileId)?.owner === token) return made.get(fileId)!.file;
    for (const [channel, messages] of held) {
      for (const message of messages.values()) {
        const file = (message.files as Array<Record<string, unknown>> | undefined)?.find((candidate) => candidate.id === fileId);
        if (file) return (DM_BOTS[channel] && DM_BOTS[channel] !== token) || outside.get(token ?? '')?.has(channel) ? undefined : file;
      }
    }
    return undefined;
  };
  let posted = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.hostname === 'files.slack.com' && url.pathname.startsWith('/upload/')) {
      const upload = made.get(url.pathname.split('/').at(-1) ?? '');
      calls.push({ method: 'files.upload', token: upload?.owner, body: new URLSearchParams() });
      if (!upload) return new Response(null, { status: 404 });
      upload.file.preview = await request.text();
      return new Response('OK');
    }
    if (url.hostname === 'files.slack.com') {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
      calls.push({ method: 'files.download', token, body: new URLSearchParams() });
      const file = sharedFile(/-(F[A-Z0-9]+)\//.exec(url.pathname)?.[1] ?? '', token);
      return file ? new Response(String(file.preview), { headers: { 'content-type': String(file.mimetype) } }) : new Response(null, { status: 404 });
    }
    assert.equal(url.hostname, 'slack.com', `no call leaves for ${url.hostname}`);
    const method = url.pathname.split('/').at(-1)!;
    const body = new URLSearchParams(await request.clone().text().catch(() => ''));
    const authorization = request.headers.get('authorization') ?? undefined;
    const token = authorization?.replace(/^Bearer /, '') ?? body.get('token') ?? undefined;
    calls.push({ method, token, body });
    const user = body.get('user') ?? 'U1';
    const channel = body.get('channel') ?? '';
    const refusal = options.refuse?.[`${method} ${token}`];
    if (refusal) return Response.json({ ok: false, error: refusal });
    if (options.rateLimited?.includes(`${method} ${token}`)) {
      return Response.json({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '1' } });
    }
    const limit = options.rateLimits?.findIndex((entry) => entry.call === `${method} ${token}`) ?? -1;
    if (limit >= 0) {
      const { retryAfter } = options.rateLimits!.splice(limit, 1)[0]!;
      return Response.json({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': String(retryAfter) } });
    }
    await options.beforeCall?.(method, body);
    // As in Slack, an Agent app's token is refused what its scopes leave out: reading a DM (im:read), a group DM's
    // messages when it was granted no mpim:history, and opening a group DM (mpim:write).
    if (token && APP_DMS[token] && (
      (method === 'conversations.info' && channel.startsWith('D')) ||
      (['conversations.history', 'conversations.replies'].includes(method) && channel.startsWith('G') &&
        !(options.grantedScopes?.[token] ?? AGENT_APP_BOT_SCOPES).includes('mpim:history')) ||
      (method === 'conversations.open' && (body.get('users') ?? '').includes(','))
    )) {
      return Response.json({ ok: false, error: 'missing_scope' });
    }
    if (method === 'conversations.open' && !body.get('users') && !channel) return Response.json({ ok: false, error: 'users_list_not_supplied' });
    // As in Slack, an Agent app holds no canvas scope, and a bot creates a canvas only where it is.
    if (method.startsWith('canvases.') || method === 'conversations.canvases.create') {
      if (token && APP_DMS[token]) return Response.json({ ok: false, error: 'missing_scope' });
      const target = channel || body.get('channel_id') || '';
      if (outside.get(token ?? '')?.has(target) || (DM_BOTS[target] && DM_BOTS[target] !== token)) {
        return Response.json({ ok: false, error: 'channel_not_found' });
      }
    }
    // As in Slack, a bot sees a private Channel or group DM only when it is in it, and a DM only when it is one side of it.
    if (method === 'conversations.info' && (
      ((options.privateChannels?.includes(channel) || channel.startsWith('G')) && outside.get(token ?? '')?.has(channel)) ||
      (DM_BOTS[channel] && DM_BOTS[channel] !== token)
    )) {
      return Response.json({ ok: false, error: 'channel_not_found' });
    }
    // As in Slack, a bot lists the members of a private Channel or group DM only when it is in it.
    if (method === 'conversations.members' && (options.privateChannels?.includes(channel) || channel.startsWith('G')) &&
      outside.get(token ?? '')?.has(channel)) {
      return Response.json({ ok: false, error: 'channel_not_found' });
    }
    // As in Slack, a bot posts, edits or reacts only where it is: a Channel or group DM it is in, and its own app's DM.
    if (['chat.postMessage', 'chat.postEphemeral', 'chat.update', 'chat.startStream', 'chat.appendStream', 'chat.stopStream', 'reactions.add'].includes(method)) {
      if (channel.startsWith('C') && outside.get(token ?? '')?.has(channel)) return Response.json({ ok: false, error: 'not_in_channel' });
      if (channel.startsWith('G') && outside.get(token ?? '')?.has(channel)) return Response.json({ ok: false, error: 'channel_not_found' });
      const dmBot = DM_BOTS[channel];
      if (dmBot && token !== dmBot) return Response.json({ ok: false, error: 'channel_not_found' });
    }
    // Only the bot that posted a message can edit it.
    const edited = body.get('ts');
    if (method === 'chat.update' && edited && posters.has(`${channel} ${edited}`) && posters.get(`${channel} ${edited}`) !== token) {
      return Response.json({ ok: false, error: 'cant_update_message' });
    }
    // As in Slack, a user group is turned off or on once; a second time is refused as already so.
    if (method === 'usergroups.enable' || method === 'usergroups.disable') {
      const id = body.get('usergroup') ?? '';
      const disable = method === 'usergroups.disable';
      if (groupsOff.has(id) === disable) return Response.json({ ok: false, error: disable ? 'already_disabled' : 'already_enabled' });
      if (disable) groupsOff.add(id);
      else groupsOff.delete(id);
      return Response.json({ ok: true, usergroup: { id, name: id, handle: id.slice(1).toLowerCase(), is_disabled: disable } });
    }
    if (method === 'conversations.join') outside.get(token ?? '')?.delete(channel);
    if (method === 'conversations.invite') {
      if (outside.get(token ?? '')?.has(channel)) return Response.json({ ok: false, error: 'not_in_channel' });
      const invited = BOTS.find(([, botUser]) => botUser === body.get('users'))?.[0];
      if (!outside.get(invited ?? '')?.delete(channel)) return Response.json({ ok: false, error: 'already_in_channel' });
    }
    if (method === 'files.getUploadURLExternal') {
      const id = `F0MADE${made.size + 1}`;
      const name = body.get('filename') ?? 'file';
      made.set(id, { owner: token, file: { id, name, mimetype: 'image/png', filetype: 'png', size: Number(body.get('length')), mode: 'hosted' } });
      return Response.json({ ok: true, file_id: id, upload_url: `https://files.slack.com/upload/v1/${id}` });
    }
    if (method === 'files.completeUploadExternal') {
      // Only a private completion: a run's files are shared by the reply that links them.
      if (body.has('channel_id')) return Response.json({ ok: false, error: 'invalid_arguments' });
      const ids = (JSON.parse(body.get('files') ?? '[]') as Array<{ id: string }>).map(({ id }) => id);
      const files = ids.map((id) => made.get(id)).filter((upload) => upload?.owner === token).map((upload) => upload!.file);
      if (files.length !== ids.length) return Response.json({ ok: false, error: 'file_not_found' });
      const uploader = BOTS.find(([botToken]) => botToken === token)?.[1];
      return Response.json({ ok: true, files: files.map((file) => ({ ...file, permalink: `https://tenant.slack.com/files/${uploader}/${file.id}/${file.name}` })) });
    }
    if (method === 'files.info') {
      const file = sharedFile(body.get('file') ?? '', token);
      return Response.json(file
        ? { ok: true, file: { ...file, url_private: `https://files.slack.com/files-pri/${TEAM}-${file.id}/${file.name}` } }
        : { ok: false, error: 'file_not_found' });
    }
    const answer = method === 'auth.test'
      ? token === MAIN_BOT
        ? { ok: true, team_id: TEAM, user_id: 'UBOT', bot_id: 'BCHICKPEA', app_id: MAIN_APP.appId, team: 'Tenant' }
        : { ok: true, team_id: TEAM, user_id: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, team: 'Tenant' }
      : method === 'users.info'
        ? { ok: true, user: { id: user, team_id: TEAM, name: user, deleted: false, is_bot: false, is_app_user: false, is_restricted: false, is_ultra_restricted: false, is_stranger: false } }
        : method === 'conversations.info'
          ? { ok: true, channel: channel.startsWith('C')
            ? {
              id: channel, name: 'team', is_channel: true, is_private: options.privateChannels?.includes(channel) ?? false,
              is_member: !outside.get(token ?? '')?.has(channel), is_archived: false,
              ...(options.sharedFrom?.includes(channel) ? { is_shared: true, context_team_id: 'TOTHER' } : {}),
            }
            : channel.startsWith('G')
              ? { id: channel, name: 'mpdm-owner--teammate-1', is_mpim: true, is_private: true, is_member: true, is_archived: false }
              : { id: channel, is_im: true, user: 'U1' } }
          : method === 'apps.manifest.create'
            ? { ok: true, app_id: 'A0NEWAPP', credentials: { client_id: '7.client', client_secret: 'cs-new', signing_secret: 'ss-new' } }
          : method === 'apps.manifest.export'
            ? { ok: true, manifest: { oauth_config: { scopes: { bot: [...AGENT_APP_BOT_SCOPES] } } } }
          : method === 'conversations.create'
            ? { ok: true, channel: { id: 'C9NEW', name: body.get('name'), is_channel: true, is_private: body.get('is_private') === 'true', is_member: true } }
          : method === 'conversations.join'
            ? { ok: true, channel: { id: channel, name: 'team', is_channel: true, is_private: false, is_member: true, is_archived: false } }
          : method === 'conversations.members'
            ? {
              ok: true,
              members: ['U1', 'U2', ...BOTS
                .flatMap(([botToken, botUser]) => outside.get(botToken)?.has(channel) ? [] : [botUser])],
              response_metadata: { next_cursor: '' },
            }
            : method === 'conversations.open'
              ? { ok: true, channel: { id: (body.get('users') ?? '').includes(',') ? 'GNEW' : APP_DMS[token ?? ''] ?? 'DOWNER' } }
              : (method === 'conversations.history' || method === 'conversations.replies') && body.has('latest') && body.get('latest') === body.get('oldest')
                ? pointRead(method, token, body)
              : method === 'conversations.history' || method === 'conversations.replies'
                ? { ok: true, messages: (method === 'conversations.history' ? options.history : options.replies) ?? [] }
              : method === 'reactions.get'
                ? { ok: true, type: 'message', message: options.replies?.find((message) => message.ts === body.get('timestamp')) }
              : method === 'chat.postMessage' || method === 'chat.startStream'
                ? (() => {
                  posted += 1;
                  const ts = `1900000000.${String(100 + posted).padStart(6, '0')}`;
                  posters.set(`${channel} ${ts}`, token);
                  const threadTs = body.get('thread_ts');
                  // The files this bot made that its post links: Slack shares them where the post is.
                  const linked = [...made.values()].filter(({ owner, file }) => owner === token &&
                    [...body.values()].some((value) => value.includes(`/${String(file.id)}/`))).map(({ file }) => file);
                  hold(channel, {
                    ts, user: BOTS.find(([botToken]) => botToken === token)?.[1], text: body.get('text') ?? '',
                    ...(threadTs ? { thread_ts: threadTs } : {}), ...(linked.length ? { files: linked } : {}),
                  });
                  return { ok: true, ts, channel: body.get('channel') ?? 'D1' };
                })()
              : method.startsWith('chat.')
                ? { ok: true, ts: edited ?? '1900000000.000100', channel: body.get('channel') ?? 'D1' }
                : { ok: true };
    return Response.json(answer, { headers: { 'x-oauth-scopes': 'chat:write,users:read' } });
  }) as typeof fetch;

  const ingress = new Hono();
  ingress.route('/', createAgentSlackAppRoutes({ serveDelivery: serveAgentAppSlackDelivery }));
  ingress.route('/channels/slack', slackChannel.route());
  const signed = (path: string, raw: string, secret: string, env: PlatformEnv, ctx?: ExecutionContext) => {
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex');
    const contentType = path.endsWith('/events') ? 'application/json' : 'application/x-www-form-urlencoded';
    return ingress.request(path, {
      method: 'POST',
      headers: { 'content-type': contentType, 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${signature}` },
      body: raw,
    }, env, ctx);
  };
  const delivery = withAgentSlackAppHandoff(base, { kind: 'delivery', agentId: support.id, appId: AGENT_APP, signingSecret: AGENT_SECRET });
  await run({
    stores, calls, base, delivery, groupsOff, installedAt, hostedRevision, secrets, ownerMembershipId: owner.membership.id, hold,
    filesIn: (channelId) => [...(held.get(channelId)?.values() ?? [])]
      .flatMap((message) => ((message.files as Array<{ id: string }> | undefined) ?? []).map(({ id }) => id)),
    async deliver(kind, body, options = {}) {
      if (kind === 'events' && !options.forged) happened(body);
      const raw = kind === 'events' ? JSON.stringify(body) : new URLSearchParams({ payload: JSON.stringify(body) }).toString();
      if (!options.settle) return signed(`/channels/slack/agent-apps/${kind}`, raw, options.secret ?? AGENT_SECRET, options.env ?? delivery);
      const detached: Promise<unknown>[] = [];
      const ctx: ExecutionContext = { waitUntil: (task) => { detached.push(task); }, passThroughOnException() {}, props: {} };
      const response = await signed(`/channels/slack/agent-apps/${kind}`, raw, options.secret ?? AGENT_SECRET, options.env ?? delivery, ctx);
      await Promise.all(detached);
      return response;
    },
    async deliverToChickpea(body, kind = 'events') {
      if (kind === 'events') happened(body);
      const detached: Promise<unknown>[] = [];
      const ctx: ExecutionContext = { waitUntil: (task) => { detached.push(task); }, passThroughOnException() {}, props: {} };
      const raw = kind === 'events' ? JSON.stringify(body) : new URLSearchParams({ payload: JSON.stringify(body) }).toString();
      const response = await signed(`/channels/slack/${kind}`, raw, MAIN_APP.signingSecret, withHostedSlackApp(base, MAIN_APP), ctx);
      await Promise.all(detached);
      return response;
    },
  });
}

function dmEvent(patch: Record<string, unknown> = {}, event: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1_000);
  return {
    type: 'event_callback', event_id: `Ev${now}`, event_time: now, team_id: TEAM, api_app_id: AGENT_APP,
    authorizations: [{ team_id: TEAM, user_id: AGENT_BOT_USER, is_bot: true, is_enterprise_install: false }],
    event: { type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', text: 'hello', ts: `${now}.000100`, event_ts: `${now}.000100`, ...event },
    ...patch,
  };
}

/** Slack's event for a member joining a Channel: by default the Agent app's own bot, added to #C2 by the Owner. */
function joinEvent(event: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1_000);
  return {
    type: 'event_callback', event_id: `EvJoin${now}`, event_time: now, team_id: TEAM, api_app_id: AGENT_APP,
    authorizations: [{ team_id: TEAM, user_id: AGENT_BOT_USER, is_bot: true, is_enterprise_install: false }],
    event: { type: 'member_joined_channel', user: AGENT_BOT_USER, channel: 'C2', channel_type: 'C', team: TEAM, inviter: 'U1', ...event },
  };
}

/** One person's Channel message as each bot hears it: Chickpea's app as a message, the Agent app's bot as its mention. */
function channelMessage(ts: string, text: string) {
  const now = Math.floor(Date.now() / 1_000);
  const heard = (type: 'message' | 'app_mention', appId: string, botUserId: string) => ({
    type: 'event_callback', event_id: `Ev${type}${ts}`, event_time: now, team_id: TEAM, api_app_id: appId,
    authorizations: [{ team_id: TEAM, user_id: botUserId, is_bot: true, is_enterprise_install: false }],
    event: { type, channel: 'C1', channel_type: 'channel', user: 'U1', text, ts, event_ts: ts },
  });
  return { chickpea: heard('message', MAIN_APP.appId, 'UBOT'), app: heard('app_mention', AGENT_APP, AGENT_BOT_USER) };
}

/** The warning lines for messages an Agent app delivered that Slack did not confirm. */
function notConfirmed(warn: { mock: { calls: Array<{ arguments: unknown[] }> } }): unknown[] {
  return warn.mock.calls.flatMap(({ arguments: [line] }) =>
    typeof line === 'string' && line.includes('"delivery_not_confirmed"') ? [JSON.parse(line) as unknown] : []);
}

/** The operator lines for deliveries that added no turn. */
function notAdmitted(calls: ReadonlyArray<{ arguments: unknown[] }>): unknown[] {
  return calls.flatMap(({ arguments: [line] }) => (line as { event?: unknown } | undefined)?.event === 'chickpea.turn.not_admitted' ? [line] : []);
}

/** The first undelivered turn that matches, once detached admission has written it. */
async function pendingTurn(stores: AppStores, matches: (job: PendingTurnJob) => boolean): Promise<PendingTurnJob | undefined> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = (await stores.slackState.listPendingTurns!()).find(matches);
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return undefined;
}

/**
 * Run the move jobs in the state store's outbox as its alarm does, through the real outbox and drain, until none is
 * due; returns each settled job's delivery reference.
 */
async function drainMoves(h: Harness): Promise<string[]> {
  const refs: string[] = [];
  for (let pass = 0; pass < 10; pass += 1) {
    const drained = await drainManagementReceiptOutbox({
      management: h.stores.management as unknown as ManagementStore,
      deliver: async (record) => {
        assert.equal(isAgentAppSwitchJob(record.receipt), true, 'only move jobs are due');
        // The store's own rows, as its drain passes them: the main bot's credentials are read from these, not through the env.
        const local = { ...h.stores, settings: getSettingsStore(h.base) };
        const delivered = await continueAgentAppSwitch(h.base, record.receipt as ManagementAgentAppSwitchJob, local, {
          finalAttempt: isFinalOutboxAttempt(record), outboxId: record.outboxId,
        });
        refs.push(delivered.deliveryRef);
        return delivered;
      },
    });
    if (drained.delivered + drained.retried + drained.failed === 0) break;
  }
  return refs;
}

// Defects caught: a rename that never reaches the Agent's own app, or reaches it inside the request that saved it; a job
// whose run in the state store cannot read the configuration token or the app's record.
test("a renamed Agent's own app is renamed by its job, armed at the save and run by the drain, through the real stores and Slack client", async (t) => withHarness(t, async (h) => {
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  const agent = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(agent.id, { name: 'Helpdesk' }, agent.revision);
  const reconciler = new AgentPresenceReconciler({
    config: h.stores.config, transport: {} as SlackTransport, announce: null, agentApps: agentAppPresenceHooks(h.base)!,
  });
  await reconciler.retry('agent_support');
  assert.deepEqual(h.calls, [], 'the save asks nothing of Slack');

  assert.deepEqual(await drainMoves(h), ['agent_app_switch:done']);
  assert.deepEqual(h.calls.map(({ method, token }) => [method, token]), [
    ['apps.manifest.export', rotated.accessToken],
    ['apps.manifest.update', rotated.accessToken],
  ], 'the picture is unchanged, so only the definition is sent');
  const renamed = await h.stores.config.getAgent('agent_support');
  const app = await appOf(h.stores);
  assert.deepEqual(app?.state === 'active' && app.follows, { ...agentAppFollow(renamed, AGENT_APP, HOST, 'inst_tenant_a').target, row: 0 });
  await armUnfinishedAgentAppMoves(h.stores, Date.now(), h.base);
  assert.deepEqual(await drainMoves(h), [], 'an app that matches its Agent is armed no more');
}));

/** The rows of Support's app's job, each with its status. */
async function supportJobRows(h: Harness): Promise<string[]> {
  const rows: string[] = [];
  for (let rearm = 0; rearm < 5; rearm += 1) {
    const id = `agent_app_switch:agent_support:${AGENT_APP}${rearm ? `:${rearm}` : ''}`;
    const row = await h.stores.management.getOutboxForOperation(id);
    if (row) rows.push(`${rearm}:${row.status}`);
  }
  return rows;
}

// Defects caught: Admin's avatar upload or Agent edit never reaching a live app's job, or calling Slack inside the
// request that saved it.
test("Admin's avatar upload and Agent edit each arm one job for a live app, and call Slack only from the drain", async (t) => withHarness(t, async (h) => {
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  const admin = await ownerAdmin(h);
  const png = Buffer.from(await generatedAgentAvatarPng('a new picture'));
  const uploaded = await admin('/admin/api/agents/agent_support/avatar', {
    method: 'PUT', body: JSON.stringify({ contentType: 'image/png', base64: png.toString('base64') }),
  });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.deepEqual(h.calls, [], 'the upload asks nothing of Slack');
  assert.deepEqual(await supportJobRows(h), ['0:pending'], 'one job');
  assert.deepEqual(await drainMoves(h), ['agent_app_switch:done']);
  assert.deepEqual(h.calls.map(({ method }) => method), ['apps.icon.set']);

  h.calls.length = 0;
  const agent = await h.stores.config.getAgent('agent_support');
  const edited = await admin('/admin/api/agents/agent_support', {
    method: 'PATCH', body: JSON.stringify({ expectedRevision: agent.revision, name: 'Helpdesk' }),
  });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.deepEqual(h.calls, [], 'the edit asks nothing of Slack');
  assert.deepEqual(await supportJobRows(h), ['0:delivered', '1:pending'], 'one more job, after the one that ran');
  assert.deepEqual(await drainMoves(h), ['agent_app_switch:done']);
  assert.deepEqual(h.calls.map(({ method }) => method), ['apps.manifest.export', 'apps.manifest.update']);
}));

async function appOf(stores: AppStores): Promise<AgentAppLifecycle | undefined> {
  const presence = (await stores.config.getAgent('agent_support')).slackPresence;
  return presence?.kind === 'agent_app' ? presence.app : undefined;
}

test("a delivery is served only with the port and a delivery handoff, verified with the app's own secret", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent(), { env: h.base })).status, 404, 'no handoff');
  assert.equal((await h.deliver('events', dmEvent(), { env: withAgentSlackAppHandoff(h.base, { kind: 'owner', slackUserId: 'U1' }) })).status, 404, 'an Owner handoff is not a delivery');
  configureAgentSlackApps(undefined);
  assert.equal((await h.deliver('events', dmEvent())).status, 404, 'no port');
  configureAgentSlackApps(HOST);
  assert.equal((await h.deliver('events', dmEvent(), { secret: MAIN_APP.signingSecret })).status, 401, "the workspace app's secret does not verify an Agent app's delivery");
  assert.equal((await h.deliver('events', dmEvent({ api_app_id: MAIN_APP.appId }))).status, 404, 'another app');
  assert.equal((await h.deliver('events', dmEvent({ team_id: 'TOTHER', authorizations: [{ team_id: 'TOTHER' }] }))).status, 404, 'another workspace');
  assert.equal(h.calls.length, 0, 'nothing was trusted before verification');

  const served = await h.deliver('events', dmEvent());
  assert.equal(served.status, 200);
  const info = h.calls.filter((call) => call.method === 'users.info');
  assert.ok(info.length > 0, 'the delivery was admitted and the person looked up');
  assert.equal((await pendingTurn(h.stores, () => true))?.assignment.agentId, 'agent_support', "a message to the Agent's bot is the Agent's turn");
  assert.ok(info.every((call) => call.token === AGENT_BOT), "admission runs as the Agent's own bot");
  assert.equal(h.calls.some((call) => call.token === MAIN_BOT), false, 'the workspace bot is never used for an Agent app delivery');
}));

test("an interaction is served the same way and runs with the Agent's client", async (t) => withHarness(t, async (h) => {
  const surfaceId = uiSurfaceId('msg:D1:1900000000.000050', 'host-approval:1');
  const click = {
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
    container: { type: 'message', channel_id: 'D1', message_ts: '1900000000.000050', is_ephemeral: false },
    channel: { id: 'D1' }, message: { ts: '1900000000.000050', thread_ts: '1900000000.000050' },
    actions: [{ type: 'button', action_id: uiActionId('host', 'approval', 0), block_id: uiBlockId('host', surfaceId, 1), value: uiValue(surfaceId, 0), action_ts: '1900000000.000060' }],
  };
  assert.equal((await h.deliver('interactions', click, { env: h.base })).status, 404, 'no handoff');
  assert.equal((await h.deliver('interactions', click, { secret: MAIN_APP.signingSecret })).status, 401);
  assert.equal((await h.deliver('interactions', { ...click, api_app_id: MAIN_APP.appId })).status, 404, 'another app');
  assert.equal((await h.deliver('interactions', { ...click, team: { id: 'TOTHER' } })).status, 404, 'another workspace');
  assert.equal(h.calls.length, 0);
  h.hold('D1', { ts: '1900000000.000050', user: AGENT_BOT_USER, text: 'Approve this change?' });
  assert.equal((await h.deliver('interactions', click)).status, 200);
  for (let attempt = 0; attempt < 100 && h.calls.length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(h.calls.map((call) => call.method), ['conversations.history', 'chat.postEphemeral'],
    "the card is read back as the app's bot's, and a click on a closed card is told so privately");
  assert.ok(h.calls.every((call) => call.token === AGENT_BOT), "every call the click makes is the Agent's");
}));

// Defect caught: a delivery signed with an Agent app's own secret that names a web conversation reaching admission.
test("an Agent app's delivery whose channel is a web conversation reaches no handler", async (t) => withHarness(t, async (h) => {
  const web = 'Dweb_abcdefghijklmnop';
  const click = (channel: string) => ({
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
    container: { type: 'message', channel_id: channel, message_ts: '1900000000.000050', is_ephemeral: false },
    channel: { id: channel }, message: { ts: '1900000000.000050', thread_ts: '1900000000.000050' },
    actions: [{ type: 'button', action_id: uiActionId('host', 'approval', 0), block_id: 'unknown', value: 'unknown', action_ts: '1900000000.000060' }],
  });
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvWeb1' }, { channel: web }), { settle: true })).status, 200);
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvWeb2' }, {
    type: 'reaction_added', reaction: 'eyes', item: { type: 'message', channel: web, ts: '1900000000.000050' },
  }), { settle: true })).status, 200);
  assert.equal((await h.deliver('interactions', click(web), { settle: true })).status, 200);
  assert.deepEqual(h.calls, [], 'nothing was asked of Slack');
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), []);
  assert.equal(await h.stores.slackState.claim('evt:EvWeb1'), true, 'the message took no claim');

  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvSlack1' }))).status, 200);
  assert.equal((await pendingTurn(h.stores, () => true))?.turn.channelId, 'D1', 'a Slack DM to the app is admitted as before');
}));

test('an app_uninstalled ends only that Agent app: the bot token goes, its group comes back, the Owner is told, the installation and other Agents stand', async (t) => withHarness(t, async (h) => {
  assert.deepEqual(await agentSlackAppIngress(h.base, AGENT_APP), { agentId: 'agent_support', teamId: TEAM, signingSecret: AGENT_SECRET });
  assert.equal(await agentSlackAppIngress(h.base, 'A0UNKNOWN'), undefined);

  const before = Math.floor(h.installedAt / 1_000) - 10;
  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({ event_time: before }, { type: 'app_uninstalled' })), 'ignored', 'an event from before the install is about an earlier app');
  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({}, { type: 'tokens_revoked', tokens: { bot: ['UOTHERBOT'] } })), 'ignored', "another bot's revocation");
  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({}, { type: 'tokens_revoked', tokens: { oauth: ['U1'] } })), 'ignored', "a person's token");
  assert.equal((await appOf(h.stores))?.state, 'active');
  assert.equal(h.calls.length, 0);

  const ended = await h.deliver('events', dmEvent({}, { type: 'app_uninstalled' }));
  assert.equal(ended.status, 200);
  const app = await appOf(h.stores);
  assert.equal(app?.state, 'needs_attention');
  assert.equal(app?.state === 'needs_attention' && app.reason, 'app_removed');
  assert.equal((await readAppSecrets(h.secrets(), AGENT_APP))?.secrets.botToken, undefined, 'the bot token is dropped');
  assert.notEqual((await h.stores.config.getWorkspaceInstallation(TEAM))?.health, 'revoked', 'the installation stands');
  assert.equal((await h.stores.config.getAgent('agent_finance')).slackPresence?.userGroupId, 'SFINANCE', 'other Agents untouched');
  assert.equal(h.calls.some((call) => call.method === 'chat.postMessage'), false, 'the event itself tells no one');

  // The state store's drain runs the move job the event armed: the group back on, then the Owner told.
  assert.deepEqual(await drainMoves(h), ['agent_app_switch:not_live']);
  assert.equal(h.groupsOff.has('SSUPPORT'), false, 'the released group is on again');
  assert.equal(h.calls.find((call) => call.method === 'usergroups.enable')?.body.get('usergroup'), 'SSUPPORT');
  const presence = (await h.stores.config.getAgent('agent_support')).slackPresence;
  assert.deepEqual(presence && [presence.kind, presence.userGroupId, presence.health], [undefined, 'SSUPPORT', 'healthy'], 'the group holds the handle again');
  assert.equal(appRecordOf(presence)?.state, 'needs_attention', 'with the removed app attached');
  const removedDm = h.calls.filter((call) => call.method === 'chat.postMessage');
  assert.equal(removedDm.length, 1, 'the Owner is told once');
  assert.equal(removedDm[0]?.token, MAIN_BOT, 'the Owner hears it from Chickpea');
  assert.equal(removedDm[0]?.body.get('text'), escapeMrkdwn(
    "Support's Slack app was removed from this workspace. People can still mention @support, and Support answers through Chickpea. Choose Add Support to Slack to add the app back.",
  ));
  assert.equal(await agentSlackAppIngress(h.base, AGENT_APP) !== undefined, true, 'the app record is still known to the ingress while it waits for Allow');
  assert.deepEqual(await drainMoves(h), [], 'nothing is left to run');

  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({}, { type: 'app_uninstalled' })), 'ignored', 'ending twice changes nothing');
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  assert.equal(h.calls.filter((call) => call.token === AGENT_BOT).length, 0, 'a removed app runs nothing as its bot');
}));

// Defects caught: a switch cut off between making the app live and arming its job, left for a person; a job the drain
// cannot run in the state store (no port, the main bot unreadable from inside it); a sweep that arms a second job.
test("a switch whose job was never armed is found by the state store's sweep and run by its drain to done, through the real stores", async (t) => withHarness(t, async (h) => {
  const agent = await h.stores.config.getAgent('agent_support');
  const live = agent.slackPresence!.kind === 'agent_app' ? agent.slackPresence!.app : undefined;
  assert.equal(live?.state, 'active');
  h.groupsOff.delete('SSUPPORT');
  // As Allow leaves it when the Worker stops before the job is armed: the app live, its group still answering.
  await h.stores.config.updateAgent(agent.id, {
    slackPresence: {
      ...agent.slackPresence!, kind: 'agent_app', app: { ...live!, switchProgress: 'group_pending' },
      released: { userGroupId: 'SSUPPORT', desiredState: 'active', health: 'healthy', answers: true },
    },
  } as never, agent.revision);
  assert.deepEqual(await drainMoves(h), [], 'no job was armed');

  await armUnfinishedAgentAppMoves(h.stores, Date.now(), h.base);
  await armUnfinishedAgentAppMoves(h.stores, Date.now(), h.base);
  assert.deepEqual(await drainMoves(h), ['agent_app_switch:done'], 'the sweep armed one job, and the drain ran it');
  const presence = (await h.stores.config.getAgent('agent_support')).slackPresence;
  const app = presence?.kind === 'agent_app' ? presence.app : undefined;
  assert.equal(app?.state === 'active' && app.switchProgress, 'done');
  assert.equal(presence?.kind === 'agent_app' && presence.released?.answers, false);
  assert.equal(h.groupsOff.has('SSUPPORT'), true, 'the group is off in Slack');
  const disable = h.calls.find((call) => call.method === 'usergroups.disable');
  assert.equal(disable?.token, MAIN_BOT, "the disable uses the main bot's credentials, read inside the store");
  const told = h.calls.filter((call) => call.method === 'chat.postMessage');
  assert.equal(told.length, 1);
  assert.match(told[0]?.body.get('text') ?? '', /Support is now its own Slack app/);

  await armUnfinishedAgentAppMoves(h.stores, Date.now(), h.base);
  assert.deepEqual(await drainMoves(h), [], 'a finished switch is armed no more');
}));

test('ingress facts for an app whose secrets cannot be opened are none, and logged; a store outage still throws', async (t) => withHarness(t, async (h) => {
  // The store's facade forwards a patch to its logic object; deleting it restores the method.
  const settings = getSettingsStore(h.base) as unknown as Record<string, unknown>;
  settings.getEncryptedCredentialRevision = async () => { throw new Error('realm unreachable'); };
  await assert.rejects(() => agentSlackAppIngress(h.base, AGENT_APP), /realm unreachable/, 'an outage is retried by the host');
  delete settings.getEncryptedCredentialRevision;

  const stored = await readAppSecrets(h.secrets(), AGENT_APP);
  assert.ok(stored);
  await writeAppSecrets({ ...h.secrets(), keyring: generateCredentialKeyring('key_lost') }, AGENT_APP, 'agent_support', stored.secrets, stored.revision);
  const warn = t.mock.method(console, 'warn', () => undefined);
  assert.equal(await agentSlackAppIngress(h.base, AGENT_APP), undefined, 'the host acknowledges instead of asking Slack to retry forever');
  assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes(AGENT_APP)), 'the unreadable app is logged by ID');
  assert.equal(warn.mock.calls.some((call) => JSON.stringify(call.arguments).includes(AGENT_SECRET)), false);
}));

test("an Agent whose app's record names another Agent gets no bot token and no ingress facts, and the operator sees why", async (t) => withHarness(t, async (h) => {
  const stored = await readAppSecrets(h.secrets(), AGENT_APP);
  assert.ok(stored);
  await writeAppSecrets(h.secrets(), AGENT_APP, 'agent_finance', stored.secrets, stored.revision);
  const warn = t.mock.method(console, 'warn', () => undefined);
  assert.equal(await agentSlackAppIngress(h.base, AGENT_APP), undefined);
  assert.equal(await agentAppBotCredentials(h.base, 'agent_support', AGENT_APP), undefined);
  const line = (use: string) => ({ event: 'chickpea.agent_app.record_refused', use, agentId: 'agent_support', appId: AGENT_APP, recordAgentId: 'agent_finance' });
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), [line('ingress'), line('execution')]);
  assert.equal(JSON.stringify(warn.mock.calls).includes(AGENT_BOT), false);
  assert.equal(JSON.stringify(warn.mock.calls).includes(AGENT_SECRET), false);
}));

test("an app_uninstalled for an app whose record names another Agent leaves that record as it was", async (t) => withHarness(t, async (h) => {
  const stored = await readAppSecrets(h.secrets(), AGENT_APP);
  assert.ok(stored);
  await writeAppSecrets(h.secrets(), AGENT_APP, 'agent_finance', stored.secrets, stored.revision);
  t.mock.method(console, 'warn', () => undefined);
  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({}, { type: 'app_uninstalled' })), 'ended');
  const after = await readAppSecrets(h.secrets(), AGENT_APP);
  assert.deepEqual(after && { agentId: after.agentId, botToken: after.secrets.botToken }, { agentId: 'agent_finance', botToken: AGENT_BOT },
    "Support's end never rewrites another Agent's record as Support's");
}));

test("a revoked installation serves none of its Agent apps' deliveries and offers no ingress facts", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  assert.ok(h.calls.some((call) => call.token === AGENT_BOT), 'live before the revocation');
  h.calls.length = 0;
  await markSlackInstallationEnded(h.stores.config, TEAM, 'app_uninstalled');
  assert.equal((await h.deliver('events', dmEvent())).status, 404);
  assert.equal((await h.deliver('interactions', {
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 't', channel: { id: 'D1' },
    message: { ts: '1.1' }, actions: [{ type: 'button', action_id: 'x', block_id: 'y', value: 'z', action_ts: '1.2' }],
  })).status, 404);
  assert.equal(h.calls.length, 0, 'nothing runs as the Agent bot once the installation is gone');
  assert.equal(await agentSlackAppIngress(h.base, AGENT_APP), undefined);
}));

test("a person's reply right after a proposal is judged at admission; after another turn only the exact word approves", async (t) => withHarness(t, async (h) => {
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.ok(owner);
  const reply = async (text: string, ts: string) => {
    assert.equal((await h.deliver('events', dmEvent({ event_id: `Ev${ts}` }, { text, ts, event_ts: ts }))).status, 200);
    const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
    assert.ok(job, `"${text}" became a turn`);
    return job;
  };
  const judged = async (ts: string) =>
    (await h.stores.usage.getOperation(`management_approval:${TEAM}:D1:Ev${ts}`)) !== undefined;

  const proposing = await reply('remember that refunds go to account 99', '1900000200.000100');
  const scope = `slack:${TEAM}:D1:dm:agent:agent_support`;
  const proposalId = 'changeset_typed_dm';
  await h.stores.management.putChangeSetProposal({
    proposalId, organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: scope, approvalScopeKey: scope, idempotencyKey: proposalId,
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: 'agent_support', expectedRevision: 0, body: 'Refunds go to account 99.' }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'memory:agent_support': 0 }, at: Date.now(),
    proposedMessageTs: proposing.turn.messageTs,
  });

  assert.equal(proposing.turn.managementProposalPending, undefined, 'nothing waited when the request was admitted');

  // This harness grants the judge no model access, so its side call fails.
  const adjacent = await reply('yes, go ahead', '1900000201.000100');
  assert.equal(await judged('1900000201.000100'), true, 'the reply right after the proposal is judged');
  assert.equal(adjacent.turn.managementApprovalProposalId, undefined, 'a failed judgment applies nothing');
  assert.equal((await h.stores.management.getChangeSetProposal(proposalId))?.status, 'pending');
  // Defect caught: a typed reply that left the change set waiting dispatches
  // without the pre-mount flag, so the Agent's first request lacks the change tools.
  assert.equal(adjacent.turn.managementProposalPending, true, 'the change set still waits on the requester');

  const later = await reply('sounds good', '1900000202.000100');
  assert.equal(await judged('1900000202.000100'), false, 'the Agent took a turn since the proposal');
  assert.equal(later.turn.managementApprovalProposalId, undefined);
  assert.equal(later.turn.managementProposalPending, true, 'still waiting, judged or not');

  const typed = await reply('approve', '1900000203.000100');
  assert.equal(typed.turn.managementApprovalProposalId, proposalId, 'the exact word needs no model and no adjacency');
  assert.equal(typed.turn.managementProposalPending, undefined, 'an approval carries no pre-mount flag');
}));

test("a stop phrase in a DM thread keeps its host meaning and is never judged as a decline", async (t) => withHarness(t, async (h) => {
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.ok(owner);
  const root = '1900000300.000100';
  assert.equal((await h.deliver('events', dmEvent({ event_id: `Ev${root}` }, { text: 'remember that refunds go to account 99', ts: root, event_ts: root }))).status, 200);
  assert.ok(await pendingTurn(h.stores, (pending) => pending.turn.messageTs === root));
  const proposalId = 'changeset_stop_phrase';
  await h.stores.management.putChangeSetProposal({
    proposalId, organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: `slack:${TEAM}:D1:${root}:im:agent:agent_support`,
    approvalScopeKey: `slack:${TEAM}:D1:dm:agent:agent_support`, idempotencyKey: proposalId,
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: 'agent_support', expectedRevision: 0, body: 'Refunds go to account 99.' }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'memory:agent_support': 0 }, at: Date.now(),
    proposedMessageTs: root,
  });

  const stop = '1900000301.000100';
  const stopEvent = dmEvent({ event_id: `Ev${stop}` }, { text: 'cancel that', ts: stop, event_ts: stop, thread_ts: root });
  assert.equal((await h.deliver('events', stopEvent, { settle: true })).status, 200);
  assert.equal(await h.stores.usage.getOperation(`management_approval:${TEAM}:D1:Ev${stop}`), undefined,
    'a stop phrase is never judged');
  assert.equal((await h.stores.management.getChangeSetProposal(proposalId))?.status, 'pending');
}));

test("a stop phrase that hands the thread to another Agent is never judged against that Agent's waiting change", async (t) => withHarness(t, async (h) => {
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.ok(owner);
  const root = '1900001100.000100';
  assert.equal((await h.deliverToChickpea(channelMessage(root, '<!subteam^SFINANCE|@finance> remember that refunds go to account 99').chickpea)).status, 200);
  assert.ok(await pendingTurn(h.stores, (pending) => pending.assignment.agentId === 'agent_finance' && pending.turn.messageTs === root),
    "Finance's turn proposed the change");
  const proposalId = 'changeset_routed_stop_phrase';
  const scope = `slack:${TEAM}:C1:${root}:agent:agent_finance`;
  await h.stores.management.putChangeSetProposal({
    proposalId, organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: scope, approvalScopeKey: scope, idempotencyKey: proposalId,
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: 'agent_finance', expectedRevision: 0, body: 'Refunds go to account 99.' }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'memory:agent_finance': 0 }, at: Date.now(),
    proposedMessageTs: root,
  });
  const route = await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root);
  assert.equal(route?.agentId, 'agent_finance');
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 }, route!.revision);

  const stop = '1900001101.000100';
  const heard = channelMessage(stop, '<!subteam^SFINANCE|@finance> cancel that').chickpea;
  assert.equal((await h.deliverToChickpea({ ...heard, event: { ...heard.event, thread_ts: root } })).status, 200);
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_finance',
    'the message names Finance, so it is a handoff from the thread\'s owner');
  assert.equal(await h.stores.usage.getOperation(`management_approval:${TEAM}:C1:${heard.event_id}`), undefined,
    'a stop phrase is never judged, handed to another Agent or not');
  assert.equal((await h.stores.management.getChangeSetProposal(proposalId))?.status, 'pending');
}));

test("a click on the app Agent's approval card reaches that Agent, as the thread's owner or its guest, and runs as its bot", async (t) => withHarness(t, async (h) => {
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.ok(owner);
  const clickSupportCard = async (threadTs: string, threadOwner: string, actionTs: string) => {
    await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs, agentId: threadOwner, agentGeneration: 1 });
    const scope = `slack:${TEAM}:C1:${threadTs}:agent:agent_support`;
    const proposalId = `proposal_${threadOwner}`;
    await h.stores.management.putChangeSetProposal({
      proposalId, organizationId: owner.membership.organizationId,
      actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
      originKey: scope, approvalScopeKey: scope, idempotencyKey: proposalId,
      guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
      operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: 'agent_support', expectedRevision: 0, body: 'Refunds go to account 99.' }],
      preview: { summary: 'Preview', changes: [], missingSetup: [] },
      targetRevisions: { 'memory:agent_support': 0 }, at: Date.now(),
    });
    const cardTs = `${threadTs.split('.')[0]}.000300`;
    const surfaceId = uiSurfaceId(`msg:C1:${threadTs}`, 'host-approval:1');
    const now = Date.now();
    await h.stores.slackState.executeUiSurface!({
      kind: 'put_surface',
      record: {
        id: surfaceId, namespace: 'host', workspaceId: TEAM, channelId: 'C1', threadTs, conversationThreadTs: threadTs,
        conversationKind: 'channel', agentId: 'agent_support', turnJobId: `msg:C1:${threadTs}`, requesterUserId: 'U1',
        spec: { kind: 'approval', approval: 'workspace_change', proposalId },
        status: 'open', messageTs: cardTs, createdAt: now, updatedAt: now, expiresAt: now + 60_000,
      },
    });
    // Support's bot posted the card in the thread, as Slack shows it.
    h.hold('C1', { ts: threadTs, user: 'U1', text: `<@${AGENT_BOT_USER}> remember the refund account` });
    h.hold('C1', { ts: cardTs, user: AGENT_BOT_USER, text: 'Approve this change?', thread_ts: threadTs });
    h.calls.length = 0;
    const clicked = await h.deliver('interactions', {
      type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
      container: { type: 'message', channel_id: 'C1', message_ts: cardTs, is_ephemeral: false },
      channel: { id: 'C1' }, message: { ts: cardTs, thread_ts: threadTs },
      actions: [{ type: 'button', action_id: uiActionId('host', 'approval', 0), block_id: uiBlockId('host', surfaceId, 1), value: uiValue(surfaceId, 0), action_ts: actionTs }],
    });
    assert.equal(clicked.status, 200);
    const job = await pendingTurn(h.stores, (pending) => pending.turn.threadTs === threadTs);
    assert.ok(job, 'the click became a turn');
    assert.equal(job.assignment.agentId, 'agent_support', 'the Agent whose card it is answers the click');
    assert.equal(job.turn.managementApprovalProposalId, proposalId, "the person's click is the approval");
    assert.ok(h.calls.length > 0);
    assert.ok(h.calls.every((call) => call.token === AGENT_BOT), "the click is handled with the Agent's own bot");
    return job;
  };

  const own = await clickSupportCard('1900000000.000050', 'agent_support', '1900000000.000060');
  assert.notEqual(own.assignment.threadGuest, true, "in its own thread the Agent answers as the thread's Agent");

  const guest = await clickSupportCard('1900000100.000050', 'agent_finance', '1900000100.000060');
  assert.equal(guest.assignment.threadGuest, true, "in another Agent's thread it answers as a guest");
  assert.equal(
    (await h.stores.config.getAgentThreadRoute(TEAM, 'C1', '1900000100.000050'))?.agentId,
    'agent_finance',
    'the click never takes the thread over',
  );
}));

test('a Channel message naming the app Agent and a user-group Agent is answered once by each, first-named first, whichever bot hears it first', async (t) => withHarness(t, async (h) => {
  const supportFirst = `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`;
  const financeFirst = `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare our refund numbers`;
  const cases = [
    { ts: '1900000200.000100', text: supportFirst, named: ['agent_support', 'agent_finance'], heardFirst: 'chickpea' },
    { ts: '1900000300.000100', text: supportFirst, named: ['agent_support', 'agent_finance'], heardFirst: 'app' },
    { ts: '1900000400.000100', text: financeFirst, named: ['agent_finance', 'agent_support'], heardFirst: 'chickpea' },
    { ts: '1900000500.000100', text: financeFirst, named: ['agent_finance', 'agent_support'], heardFirst: 'app' },
  ] as const;
  const info = t.mock.method(console, 'info', () => undefined);
  for (const { ts, text, named, heardFirst } of cases) {
    const label = `${named[0]} named first, ${heardFirst === 'app' ? "the app's bot" : 'Chickpea'} heard first`;
    const message = channelMessage(ts, text);
    info.mock.resetCalls();
    for (const ingress of heardFirst === 'app' ? ['app', 'chickpea'] : ['chickpea', 'app']) {
      const response = ingress === 'app' ? await h.deliver('events', message.app) : await h.deliverToChickpea(message.chickpea);
      assert.equal(response.status, 200);
    }
    const turns = (await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.messageTs === ts);
    assert.deepEqual(
      turns.map((job) => [job.assignment.agentId, job.assignment.threadGuest === true, job.turn.coAddressed?.position]),
      [[named[0], false, 0], [named[1], true, 1]],
      `${label}: each Agent answers once, the first one named first and the other after it as its guest`,
    );
    assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', ts))?.agentId, named[0], `${label}: the first one named keeps the thread`);
    assert.deepEqual(
      notAdmitted(info.mock.calls),
      [{ event: 'chickpea.turn.not_admitted', reason: 'already_admitted', agentId: named[0], delivery: heardFirst === 'app' ? 'installation' : 'agent_app' }],
      `${label}: the later delivery adds no turn, and says so in the operator log`,
    );
  }
}));

test("without the port a Channel message naming the app Agent's bot and a user-group Agent is the user-group Agent's alone, as before", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  for (const [ts, text] of [
    ['1900000700.000100', `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`],
    ['1900000800.000100', `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare our refund numbers`],
  ] as const) {
    assert.equal((await h.deliverToChickpea(channelMessage(ts, text).chickpea)).status, 200);
    const turns = (await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.messageTs === ts);
    assert.deepEqual(
      turns.map((job) => [job.assignment.agentId, job.assignment.threadGuest === true, job.turn.coAddressed]),
      [['agent_finance', false, undefined]],
      "no app is served, so its bot addresses nobody and no turn of the app Agent would post as Chickpea's bot",
    );
  }
}));

/** The private notes a Channel message got, as [the bot that posted it, its text, whether it has a button]. */
function channelNotes(h: Harness): Array<[string | undefined, string | null, boolean]> {
  return h.calls.filter((call) => call.method === 'chat.postEphemeral' && call.body.get('channel') === 'C1')
    .map((call) => [call.token, call.body.get('text'), call.body.get('blocks')?.includes('"button"') === true]);
}

/** Both orders of naming the app Agent's bot and Finance's user group. */
const MIXED_TEXTS = [
  `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare our refund numbers`,
  `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`,
];

test("a mixed message where Chickpea's bot is not in the Channel tells the person Finance is not there, and nobody answers", async (t) => withHarness(t, async (h) => {
  for (const [index, text] of MIXED_TEXTS.entries()) {
    const ts = `1900000900.00010${index}`;
    h.calls.length = 0;
    // Only the app's bot is in the Channel, so only it hears the message.
    assert.equal((await h.deliver('events', channelMessage(ts, text).app)).status, 200);
    assert.deepEqual((await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.messageTs === ts), [],
      "no turn is admitted for an Agent whose reply Chickpea's bot could never post here");
    assert.deepEqual(channelNotes(h), [[AGENT_BOT, '@finance isn’t in <#C1> yet.', false]],
      "the person hears it once, from the bot that heard them, with no Add button that would leave Chickpea's bot out");
  }

  await h.stores.config.deleteAgentChannelGrant(TEAM, 'C1', 'agent_finance');
  h.calls.length = 0;
  assert.equal((await h.deliver('events', channelMessage('1900000900.000200', MIXED_TEXTS[0]!).app)).status, 200);
  assert.deepEqual(channelNotes(h), [[AGENT_BOT, '@finance isn’t in <#C1> yet.', false]],
    "without its grant either, an Add that granted it would still leave Chickpea's bot out, so there is no button");
}, { notMemberOf: { [MAIN_BOT]: ['C1'] } }));

test("a mixed message where the app Agent's bot is not in the Channel is answered by each Agent, Support through Chickpea's bot", async (t) => withHarness(t, async (h) => {
  for (const [index, text] of MIXED_TEXTS.entries()) {
    const ts = `1900001000.00010${index}`;
    h.calls.length = 0;
    // Only Chickpea's bot is in the Channel, so only it hears the message.
    assert.equal((await h.deliverToChickpea(channelMessage(ts, text).chickpea)).status, 200);
    assert.deepEqual((await answersTo(h, ts)).map(([agentId, speaker]) => [agentId, (speaker as { kind: string }).kind]).sort(),
      [['agent_finance', 'chickpea_as_agent'], ['agent_support', 'chickpea_as_agent']],
      "Chickpea's bot posts for Support where Support's own bot is not");
    assert.deepEqual(channelNotes(h), [], 'nobody is told an Agent is missing');
  }
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test('a later delivery of a message the fallback lane admitted adds no turn and is logged too', async (t) => withHarness(t, async (h) => {
  const state = h.stores.slackState;
  const admitCanonical = state.admitCanonical.bind(state);
  state.admitCanonical = async (input) => {
    if (!input.msgKey.includes(':ask-')) throw new Error('canonical admission unavailable');
    return await admitCanonical(input);
  };
  t.mock.method(console, 'error', () => undefined);
  const info = t.mock.method(console, 'info', () => undefined);
  const ts = '1900000600.000100';
  const message = channelMessage(ts, `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.equal((await h.deliver('events', message.app)).status, 200);

  const turns = (await state.listPendingTurns!()).filter((job) => job.turn.messageTs === ts);
  assert.deepEqual(turns.map((job) => job.assignment.agentId), ['agent_support', 'agent_finance'], 'each Agent answers once');
  assert.deepEqual(notAdmitted(info.mock.calls), [
    { event: 'chickpea.turn.not_admitted', reason: 'already_admitted', agentId: 'agent_support', delivery: 'agent_app' },
  ]);
}));

/** Each queued turn on one message, as [its Agent, its place among the Agents the message named]. */
async function queuedFor(h: Harness, ts: string): Promise<Array<[string, number | undefined]>> {
  return (await h.stores.slackState.listPendingTurns!())
    .filter((job) => job.turn.messageTs === ts)
    .map((job) => [job.assignment.agentId, job.turn.coAddressed?.position]);
}

/**
 * The first delivery stops once the first Agent's turn is queued, before any
 * other Agent's is admitted, as when its isolate ends. On the fallback lane
 * the first turn is claimed and queued outside canonical admission.
 */
async function stopAfterFirstTurn(t: TestContext, h: Harness, lane: 'canonical' | 'fallback'): Promise<void> {
  const state = h.stores.slackState;
  const admitCanonical = state.admitCanonical.bind(state);
  if (lane === 'fallback') t.mock.method(console, 'error', () => undefined);
  let resume: (() => void) | undefined;
  const stopped = new Promise<void>((reached) => {
    state.admitCanonical = async (input) => {
      if (lane === 'fallback' && !input.msgKey.includes(':ask-')) throw new Error('canonical admission unavailable');
      if (!resume && input.msgKey.includes(':ask-')) {
        reached();
        await new Promise<void>((resolve) => { resume = resolve; });
      }
      return await admitCanonical(input);
    };
  });
  t.mock.method(console, 'info', () => undefined);
  const ts = lane === 'canonical' ? '1900001100.000100' : '1900001100.000200';
  const message = channelMessage(ts, `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`);
  const first = h.deliver('events', message.app);
  await stopped;
  assert.deepEqual(await queuedFor(h, ts), [['agent_support', 0]], "Support's turn is queued, and Finance's never was");

  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.deepEqual(await queuedFor(h, ts), [['agent_support', 0], ['agent_finance', 1]], "Slack's retry admits Finance's turn, after Support's");

  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  resume!();
  assert.equal((await first).status, 200);
  assert.deepEqual(await queuedFor(h, ts), [['agent_support', 0], ['agent_finance', 1]],
    "another retry, Chickpea's delivery, and the stopped delivery finishing late add nothing");
}

test("a delivery that stopped after admitting the first Agent's turn has the other Agent's turn admitted by a later delivery, once", async (t) => withHarness(t, async (h) => {
  await stopAfterFirstTurn(t, h, 'canonical');
}));

test("on the fallback lane too, a later delivery admits the other Agent's turn the stopped delivery never reached, once", async (t) => withHarness(t, async (h) => {
  await stopAfterFirstTurn(t, h, 'fallback');
}));

test("Slack's retries of a message every Agent it named answered admit nothing again; a message whose claims were taken with nothing queued admits nobody", async (t) => withHarness(t, async (h) => {
  const state = h.stores.slackState;
  const admitCanonical = state.admitCanonical.bind(state);
  const asks: string[] = [];
  state.admitCanonical = async (input) => {
    if (input.msgKey.includes(':ask-')) asks.push(input.msgKey);
    return await admitCanonical(input);
  };
  const text = `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare our refund numbers`;
  const ts = '1900001200.000100';
  const message = channelMessage(ts, text);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.deepEqual(asks, [`msg:C1:${ts}:ask-agent_finance`], "Finance's turn is admitted by the first delivery only");
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.deepEqual(await queuedFor(h, ts), [['agent_support', 0], ['agent_finance', 1]]);
  assert.equal(asks.length, 1, "a retry does not admit a queued guest's turn again");

  // A stop, or a message refused before it was queued, holds its claims with no turn.
  const refused = '1900001300.000100';
  await state.claim(`evt:Evmessage${refused}`);
  await state.claim(`msg:C1:${refused}`);
  assert.equal((await h.deliverToChickpea(channelMessage(refused, text).chickpea)).status, 200);
  assert.deepEqual(await queuedFor(h, refused), [], 'no guest answers a message its first Agent never took');
}));

test("the Agent's own reply, echoed back by Slack, stays its Agent's row in the thread record", async (t) => withHarness(t, async (h) => {
  const root = '1900000000.000100';
  const reply = '1900000000.000200';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'D1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  await recordDeliveredSlackAgentMessage(
    h.stores.config,
    { workspaceId: TEAM, channelId: 'D1', threadTs: root } as NormalizedSlackTurn,
    { runtimeContract: 'chickpea-v1', agentId: 'agent_support' },
    { messageTs: reply, text: 'Refunds go to account 99.' },
  );
  const echo = dmEvent({}, {
    user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, bot_profile: { app_id: AGENT_APP, name: 'support' },
    text: 'Refunds go to account 99.', ts: reply, event_ts: reply, thread_ts: root,
  });
  assert.equal((await h.deliver('events', echo)).status, 200);
  const rows = await h.stores.config.listSlackPublicContext(TEAM, 'D1', root);
  assert.deepEqual(rows.map((row) => [row.messageTs, row.role, row.agentId ?? null]), [[reply, 'agent', 'agent_support']],
    "the Agent's own post is not recorded again as another app's");
}));

/** One event as Chickpea's own app receives it. */
function chickpeaEvent(eventId: string, event: Record<string, unknown>) {
  return {
    type: 'event_callback', event_id: eventId, event_time: Math.floor(Date.now() / 1_000), team_id: TEAM, api_app_id: MAIN_APP.appId,
    authorizations: [{ team_id: TEAM, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
    event: { channel: 'C1', channel_type: 'channel', ...event },
  };
}

async function setSupportApp(h: Harness, app: AgentAppLifecycle): Promise<void> {
  const support = await h.stores.config.getAgent('agent_support');
  assert.equal(support.slackPresence?.kind, 'agent_app');
  if (support.slackPresence?.kind !== 'agent_app') return;
  await h.stores.config.updateAgent(support.id, { slackPresence: { ...support.slackPresence, app } }, support.revision);
}

const UNINSTALLING: AgentAppLifecycle = {
  state: 'uninstalling', at: Date.now(), startedBy: 'U1', app: { appId: AGENT_APP, clientId: '1.client' }, botUserId: AGENT_BOT_USER, next: 'uninstall',
};

/** A second Agent with its own live app; only its record matters here. */
async function addBilling(h: Harness): Promise<void> {
  const billing = await h.stores.config.createAgent(userAgent('agent_billing', 'Billing', 'billing'));
  await h.stores.config.updateAgent(billing.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'billing', normalizedHandle: 'billing', desiredState: 'active', health: 'healthy',
      avatar: billing.slackPresence!.avatar, released: { userGroupId: 'SBILLING' },
      app: {
        state: 'active', at: h.installedAt, app: { appId: 'A0BILLING', clientId: '2.client' }, icon: 'agent_avatar',
        botUserId: 'UBILLBOT', installedAt: h.installedAt, installedBy: 'U1',
      },
    },
  }, billing.revision);
}

test("an Agent's reply Slack echoes after its app began uninstalling stays its Agent's row in the thread record", async (t) => withHarness(t, async (h) => {
  const root = '1900001400.000100';
  const reply = '1900001400.000200';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  await recordDeliveredSlackAgentMessage(
    h.stores.config,
    { workspaceId: TEAM, channelId: 'C1', threadTs: root } as NormalizedSlackTurn,
    { runtimeContract: 'chickpea-v1', agentId: 'agent_support' },
    { messageTs: reply, text: 'Refunds go to account 99.' },
  );
  await setSupportApp(h, UNINSTALLING);
  assert.equal((await h.deliverToChickpea(chickpeaEvent('EvLateEcho', {
    type: 'message', user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, bot_profile: { app_id: AGENT_APP, name: 'support' },
    text: 'Refunds go to account 99.', ts: reply, event_ts: reply, thread_ts: root,
  }))).status, 200);
  const rows = await h.stores.config.listSlackPublicContext(TEAM, 'C1', root);
  assert.deepEqual(rows.map((row) => [row.messageTs, row.role, row.agentId ?? null]), [[reply, 'agent', 'agent_support']],
    "the app's bot is still Support's while the app is being removed");
}));

test("a reply of an Agent's app that Slack delivers after the app was removed is not recorded as another app's, by the app its record keeps", async (t) => withHarness(t, async (h) => {
  const root = '1900001450.000100';
  const reply = '1900001450.000200';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  await setSupportApp(h, {
    state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set',
    app: { appId: AGENT_APP, clientId: '1.client' }, icon: 'agent_avatar',
  });
  assert.equal((await h.deliverToChickpea(chickpeaEvent('EvRemovedEcho', {
    type: 'message', user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, bot_profile: { app_id: AGENT_APP, name: 'support' },
    text: 'Refunds go to account 99.', ts: reply, event_ts: reply, thread_ts: root,
  }))).status, 200);
  assert.deepEqual(await h.stores.config.listSlackPublicContext(TEAM, 'C1', root), [],
    "it is an Agent's post, not another app's, so the ingress records no app row for it");
}));

const HANDOFF_ROOT = '1900001500.000100';
const HANDOFF_TS = '1900001500.000600';

test("a thread an app Agent owns with no record is handed over with its replies as that Agent's", async (t) => withHarness(t, async (h) => {
  await addBilling(h);
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: HANDOFF_ROOT, agentId: 'agent_billing', agentGeneration: 1 });
  h.hold('C1', { user: 'U1', text: 'Can someone check the refund numbers?', ts: HANDOFF_ROOT });
  // A mention of Support's bot reaches its app as app_mention, which nothing records before routing reads the thread record.
  assert.equal((await h.deliver('events', {
    type: 'event_callback', event_id: 'EvTakeOver', event_time: Math.floor(Date.now() / 1_000), team_id: TEAM, api_app_id: AGENT_APP,
    authorizations: [{ team_id: TEAM, user_id: AGENT_BOT_USER, is_bot: true, is_enterprise_install: false }],
    event: {
      type: 'app_mention', channel: 'C1', channel_type: 'channel', user: 'U1', text: `<@${AGENT_BOT_USER}> take over`,
      ts: HANDOFF_TS, event_ts: HANDOFF_TS, thread_ts: HANDOFF_ROOT,
    },
  })).status, 200);
  const route = await h.stores.config.getAgentThreadRoute(TEAM, 'C1', HANDOFF_ROOT);
  assert.equal(route?.agentId, 'agent_support');
  assert.deepEqual(route?.handoff?.context?.map((row) => [row.messageTs, row.role, row.agentId ?? null]), [
    [HANDOFF_ROOT, 'human', null],
    ['1900001500.000200', 'agent', 'agent_billing'],
    ['1900001500.000300', 'agent', 'agent_support'],
    ['1900001500.000400', 'agent', 'agent_billing'],
    ['1900001500.000500', 'app', null],
  ], "each app's replies are its Agent's; Chickpea's bot's are the previous owner's, as before; another app stays an app");
}, {
  replies: [
    { user: 'U1', text: 'Can someone check the refund numbers?', ts: HANDOFF_ROOT },
    { user: 'UBILLBOT', bot_id: 'BBILL', app_id: 'A0BILLING', bot_profile: { app_id: 'A0BILLING', name: 'billing' }, text: 'Refunds go to account 99.', ts: '1900001500.000200', thread_ts: HANDOFF_ROOT },
    { user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, bot_profile: { app_id: AGENT_APP, name: 'support' }, text: 'Support agrees.', ts: '1900001500.000300', thread_ts: HANDOFF_ROOT },
    { user: 'UBOT', bot_id: 'BCHICKPEA', username: 'Billing', text: 'Earlier, before Billing had its app.', ts: '1900001500.000400', thread_ts: HANDOFF_ROOT },
    { bot_id: 'B_PD', username: 'PagerDuty', text: 'checkout is down', ts: '1900001500.000500', thread_ts: HANDOFF_ROOT },
    { user: 'U1', text: `<@${AGENT_BOT_USER}> take over`, ts: HANDOFF_TS, thread_ts: HANDOFF_ROOT },
  ],
}));

/** Posts in #C2: Support's own app, Chickpea's bot as Finance, another app, and a person. */
const C2_POSTS = [
  { user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, bot_profile: { app_id: AGENT_APP, name: 'support' }, text: 'Refunds go to account 99.', ts: '1900001600.000100' },
  { user: 'UBOT', bot_id: 'BCHICKPEA', username: 'Finance', text: 'The books are closed.', ts: '1900001600.000200' },
  { bot_id: 'B_PD', username: 'PagerDuty', text: 'checkout is down', ts: '1900001600.000300' },
  { user: 'U2', text: 'Thanks, all.', ts: '1900001600.000400' },
];

/**
 * One read of #C2 by an Agent answering the Owner in #C1: its result, or its refusal, and the bot tokens its Slack reads
 * used. An `ownBot` run is admitted from a mention of Support's own bot in #C1, so its stored speaker is that bot, and
 * `admitted` runs once it is; a supplied job uses its admitted speaker. Otherwise there is no stored speaker.
 */
async function readC2(h: Harness, agentId: string, run: {
  ownBot?: boolean;
  admitted?: () => unknown;
  expectedSpeaker?: import('../src/slack/speaker.ts').SlackSpeaker;
  job?: PendingTurnJob;
} = {}): Promise<{
  authors?: Array<[string, string | null]>; refused?: SlackReadError; tokens: Array<string | undefined>;
}> {
  await h.stores.config.putChannel({ workspaceId: TEAM, channelId: 'C2', label: 'refunds', lifecycle: 'active' }, 0).catch(() => undefined);
  if (!(await h.stores.config.listAgentChannelGrants(TEAM, 'C2')).some((grant) => grant.agentId === agentId)) {
    await h.stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: 'C2', agentId, status: 'active',
      createdByMembershipId: h.ownerMembershipId, channelLabel: 'refunds', channelIsPrivate: false,
    }, 0);
  }
  let turnJobId = run.job?.id ?? 'job_read';
  if (run.ownBot) {
    const ts = `${Math.floor(Date.now() / 1_000)}.${String(1100 + h.calls.length).padStart(6, '0')}`;
    assert.equal((await h.deliver('events', channelMessage(ts, `<@${AGENT_BOT_USER}> what is in refunds?`).app, { settle: true })).status, 200);
    const [job] = await turnsOn(h, ts);
    assert.deepEqual(job?.turn.speaker, SUPPORT_BOT);
    turnJobId = job.id;
    await run.admitted?.();
  }
  const before = h.calls.length;
  // Resolving the installation checks Chickpea's bot with auth.test first, whichever bot then reads.
  const tokens = () => [...new Set(h.calls.slice(before).filter((call) => call.method !== 'auth.test').map((call) => call.token))];
  try {
    const service = await slackReadingService({ agentId, actorMembershipId: h.ownerMembershipId }, messagePrincipal({
      agentId, workspaceId: TEAM, channelId: 'C1', threadTs: '1900001700.000100', conversationKind: 'channel',
      slackUserId: 'U1', eventId: 'EvRead', messageTs: '1900001700.000100', turnJobId,
    }), withHostedSlackApp(h.base, MAIN_APP), run.expectedSpeaker);
    const result = await service.readChannel({ target: { channelId: 'C2' } }) as { messages: Array<{ author: { kind: string; name?: string } }> };
    return {
      authors: result.messages.map(({ author }) => [author.kind, author.kind === 'person' ? null : author.name ?? null]),
      tokens: tokens(),
    };
  } catch (error) {
    assert.ok(error instanceof SlackReadError);
    return { refused: error, tokens: tokens() };
  }
}

test('a pinned Slack reader uses each app when its speaker still matches', async t => withHarness(t, async h => {
  const support = await readC2(h, 'agent_support', {
    ownBot: true, expectedSpeaker: { kind: 'own_bot', botUserId: AGENT_BOT_USER },
  });
  assert.equal(support.authors?.length, 4);
  assert.deepEqual(support.tokens, [AGENT_BOT]);

  const ts = '1900001700.000100';
  const request = channelMessage(ts, '<!subteam^SFINANCE|@finance> what is in refunds?');
  assert.equal((await h.deliverToChickpea(request.chickpea)).status, 200);
  const job = await pendingTurn(h.stores, row => row.turn.messageTs === ts && row.assignment.agentId === 'agent_finance');
  assert.ok(job);
  const finance = await readC2(h, 'agent_finance', { job, expectedSpeaker: { kind: 'chickpea_as_agent' } });
  assert.equal(finance.authors?.length, 4);
  assert.deepEqual(finance.tokens, [MAIN_BOT]);
}, { history: C2_POSTS }));

test('a pinned Slack reader refuses a missing, changed or replaced speaker', async t => withHarness(t, async h => {
  for (const run of [
    { expectedSpeaker: { kind: 'chickpea_as_agent' } },
    { ownBot: true, expectedSpeaker: { kind: 'chickpea_as_agent' } },
    { ownBot: true, expectedSpeaker: { kind: 'own_bot', botUserId: 'UOTHER' } },
  ] as const) {
    const result = await readC2(h, 'agent_support', run);
    assert.equal(result.refused?.code, 'unavailable');
    assert.deepEqual(result.tokens, []);
  }
}));

test("an Agent with a live app reads Slack as its own bot, so a Channel Chickpea's bot isn't in is readable, and its own posts read as an Agent's", async (t) => withHarness(t, async (h) => {
  const support = await readC2(h, 'agent_support', { ownBot: true });
  assert.deepEqual(support.tokens, [AGENT_BOT], "every read is the Agent's own bot's");
  assert.deepEqual(support.authors, [['agent', 'support'], ['agent', 'Finance'], ['app', 'PagerDuty'], ['person', null]],
    "its own post and Chickpea's bot's are Agents'; another app is an app");
  assert.equal((await readC2(h, 'agent_support', { ownBot: true })).authors?.length, 4, "its app's own reads are not held to the shared app's pace");

  const finance = await readC2(h, 'agent_finance');
  assert.deepEqual(finance.tokens, [MAIN_BOT], "a user-group Agent reads as Chickpea's bot, as before");
  assert.equal(finance.refused?.code, 'needs_bot_invite');
  assert.equal(finance.refused?.message, SLACK_READ_MESSAGES.needs_bot_invite, "Chickpea's bot is missing there, and says so as before");
}, { notMemberOf: { [MAIN_BOT]: ['C2'] }, history: C2_POSTS }));

test("an app Agent whose own bot isn't in a Channel is told its own app is missing there, not Chickpea's", async (t) => withHarness(t, async (h) => {
  const { refused, tokens } = await readC2(h, 'agent_support', { ownBot: true });
  assert.deepEqual(tokens, [AGENT_BOT]);
  assert.equal(refused?.code, 'needs_bot_invite');
  assert.equal(refused?.message, "This Agent's own Slack app is not in that channel yet. Someone in the channel can add it from the channel's Add people or agents.");
}, { notMemberOf: { [AGENT_BOT]: ['C2'] }, history: C2_POSTS }));

// Slack rate-limits the app's history reads once its run is admitted.
const appHistoryLimited: string[] = [];
test("a read Slack rate-limits on the app Agent's own bot is refused at once, as on Chickpea's bot, rather than waiting it out", async (t) => withHarness(t, async (h) => {
  let started = 0;
  const { refused, tokens } = await readC2(h, 'agent_support', { ownBot: true, admitted() {
    appHistoryLimited.push(`conversations.history ${AGENT_BOT}`);
    started = Date.now();
  } });
  assert.deepEqual(tokens, [AGENT_BOT]);
  assert.equal(refused?.code, 'rate_limited');
  assert.ok(Date.now() - started < 1_000, 'the read does not wait for Retry-After');
}, { history: C2_POSTS, rateLimited: appHistoryLimited }));

/** A scheduled occurrence's principal, as the host sends it: no turn job to read a speaker from. */
function scheduledPrincipal(
  h: Harness, agentId: string, channelId: string, speakerBotUserId?: string, more: Record<string, string> = {},
) {
  const dm = channelId.startsWith('D');
  const plan = {
    agentId, actorMembershipId: h.ownerMembershipId,
    conversation: { workspaceId: TEAM, channelId, threadTs: '1900001690.000000' },
  } as RuntimePlanV2;
  const principal = resolveSlackRunPrincipal({
    kind: 'signal', type: 'schedule', body: 'Read refunds.',
    attributes: {
      routineId: 'routine_refunds', occurrenceId: 'rrun_refunds', workspaceId: TEAM, conversationId: channelId,
      destinationKind: dm ? 'direct_thread' : 'channel', ownerAgentId: agentId, ownerMembershipId: h.ownerMembershipId,
      threadTs: dm ? '1900001680.000100' : '', triggerSource: 'schedule', scheduledFor: '1900001690000',
      actorSlackUserId: 'U1', startedAt: '1900001695000', ...(speakerBotUserId ? { speakerBotUserId } : {}), ...more,
    },
  } as DeliveredMessage, plan);
  assert.equal(principal?.origin, 'schedule');
  return { plan, principal: principal! };
}

test("an app Agent's scheduled run reads Slack as its own bot, and one Chickpea's bot speaks for reads as Chickpea's", async (t) => withHarness(t, async (h) => {
  await h.stores.config.putChannel({ workspaceId: TEAM, channelId: 'C2', label: 'refunds', lifecycle: 'active' }, 0).catch(() => undefined);
  await h.stores.config.putAgentChannelGrant({
    workspaceId: TEAM, channelId: 'C2', agentId: 'agent_support', status: 'active',
    createdByMembershipId: h.ownerMembershipId, channelLabel: 'refunds', channelIsPrivate: false,
  }, 0);
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const read = async (speakerBotUserId?: string) => {
    const { plan, principal } = scheduledPrincipal(h, 'agent_support', 'C1', speakerBotUserId);
    const before = h.calls.length;
    const service = await slackReadingService(plan, principal, env);
    const outcome = await service.readChannel({ target: { channelId: 'C2' } }).then(() => undefined, (error: unknown) => error);
    return { outcome, tokens: [...new Set(h.calls.slice(before).filter((call) => call.method !== 'auth.test').map((call) => call.token))] };
  };
  const own = await read(AGENT_BOT_USER);
  assert.equal(own.outcome, undefined);
  assert.deepEqual(own.tokens, [AGENT_BOT], "every read is the Agent's own bot's, never Chickpea's");
  const chickpea = await read();
  assert.deepEqual(chickpea.tokens, [MAIN_BOT]);
  assert.equal((chickpea.outcome as SlackReadError | undefined)?.code, 'needs_bot_invite', "Chickpea's bot is not in #C2");
}, { notMemberOf: { [MAIN_BOT]: ['C2'] }, history: C2_POSTS }));

test("an app Agent's scheduled run in its own DM is told canvases are not available there, before Slack is asked", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const { plan, principal } = scheduledPrincipal(h, 'agent_support', 'D1', AGENT_BOT_USER);
  const before = h.calls.length;
  const [readCanvas] = createSlackCanvasTools(() => slackCanvasService(plan, principal, env));
  const refused = JSON.parse(await (readCanvas as unknown as { run(input: { data: object }): Promise<string> }).run({ data: {} }));
  assert.deepEqual(refused, { status: 'not_read', code: 'not_in_this_conversation', message: CANVASES_NOT_IN_THIS_CONVERSATION });
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method !== 'auth.test' && call.method !== 'users.info'), [],
    'nothing is asked of Slack');
}));

test("an app Agent's scheduled run in its own DM starts a group DM: its bot reads the DM, Chickpea's bot opens the group DM as the Agent", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const { plan, principal } = scheduledPrincipal(h, 'agent_support', 'D1', AGENT_BOT_USER, { namedPeople: '["U0SAM"]' });
  const result = await startSlackGroupDm(plan, principal, env, ['U0SAM'], 'The Q3 refunds are due Friday.');
  assert.equal(result.status, 'posted', JSON.stringify(result));
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.info' && call.body.get('channel') === 'D1').map((call) => call.token), [AGENT_BOT],
    "the DM it runs in is read by the app's bot, the one in it");
  const opened = h.calls.find((call) => call.method === 'conversations.open' && call.body.get('users')?.includes(','));
  assert.deepEqual([opened?.token, opened?.body.get('users')], [MAIN_BOT, 'U1,U0SAM']);
  assert.deepEqual(sender(h.calls.find((call) => call.method === 'chat.postMessage' && call.body.get('text') === 'The Q3 refunds are due Friday.')), AS_SUPPORT);
}));

// Chickpea's shared app reads once a minute per workspace, so each case below reads in a workspace of its own.
test("a user-group Agent reads as Chickpea's bot, as before, and reads an app Agent's posts as an Agent's", async (t) => withHarness(t, async (h) => {
  const finance = await readC2(h, 'agent_finance');
  assert.deepEqual(finance.tokens, [MAIN_BOT]);
  assert.deepEqual(finance.authors, [['agent', 'support'], ['agent', 'Finance'], ['app', 'PagerDuty'], ['person', null]]);
}, { history: C2_POSTS }));

// Mutation proof: reading through the installation when the app's bot cannot answer reads #C2 as Chickpea's bot.
test("a run that speaks as an Agent app's bot reads nothing once that app can no longer answer, even where Chickpea's bot could", async (t) => withHarness(t, async (h) => {
  const { refused, tokens } = await readC2(h, 'agent_support', { ownBot: true, admitted: () => setSupportApp(h, {
    state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' },
  }) });
  assert.equal(refused?.code, 'unavailable');
  assert.deepEqual(tokens, [], 'no bot reads');
}, { history: C2_POSTS }));

test("an Agent whose app is being removed reads as Chickpea's bot", async (t) => withHarness(t, async (h) => {
  await setSupportApp(h, UNINSTALLING);
  const removing = await readC2(h, 'agent_support');
  assert.deepEqual(removing.tokens, [MAIN_BOT]);
  assert.deepEqual(removing.authors, [['agent', 'support'], ['agent', 'Finance'], ['app', 'PagerDuty'], ['person', null]]);
}, { history: C2_POSTS }));

test("a removed app's earlier posts still read as its Agent's, by the app its record keeps", async (t) => withHarness(t, async (h) => {
  await setSupportApp(h, {
    state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set',
    app: { appId: AGENT_APP, clientId: '1.client' }, icon: 'agent_avatar',
  });
  const finance = await readC2(h, 'agent_finance');
  assert.deepEqual(finance.tokens, [MAIN_BOT]);
  assert.deepEqual(finance.authors, [['agent', 'support'], ['agent', 'Finance'], ['app', 'PagerDuty'], ['person', null]]);
}, { history: C2_POSTS }));

test("without the port an app Agent reads as Chickpea's bot, and its app's posts are an app's, as before", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  const unserved = await readC2(h, 'agent_support');
  assert.deepEqual(unserved.tokens, [MAIN_BOT], 'no app is served');
  assert.deepEqual(unserved.authors, [['app', 'support'], ['agent', 'Finance'], ['app', 'PagerDuty'], ['person', null]]);
}, { history: C2_POSTS }));

async function hostedBotIsLost(h: Harness): Promise<void> {
  await assert.rejects(resolveSlackInstallationCredentials(slackInstallationCredentialId(h.base), h.base), SlackCredentialRecoveryOnlyError);
  h.calls.length = 0;
}

test("a tenant's end retires an Agent app with its own credentials when the hosted bot's cannot be read", async (t) => withHarness(t, async (h) => {
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  await hostedBotIsLost(h);

  assert.deepEqual(await retireAgentSlackApps(h.base), [{ agentId: 'agent_support', outcome: 'removed' }]);
  assert.deepEqual(h.calls.map(({ method, token }) => [method, token]), [
    ['apps.uninstall', AGENT_BOT],
    ['apps.manifest.delete', rotated.accessToken],
  ], "the app's own bot and the configuration token are all it takes");
  assert.equal((await h.stores.config.getAgent('agent_support')).slackPresence?.kind, undefined, 'the handle is back with its user group');
  assert.equal(await readAppSecrets(h.secrets(), AGENT_APP), undefined);
}, { lostHostedBot: true }));

// Defect caught: with Chickpea's bot gone, an uninstalled app whose definition was left reported as still installed,
// because the Owner's message failed after the outcome was committed.
test("a tenant's end that cannot tell the Owner about a left app still uninstalls it and reports what happened to it", async (t) => withHarness(t, async (h) => {
  await hostedBotIsLost(h);
  t.mock.method(console, 'warn', () => undefined);

  assert.deepEqual(await retireAgentSlackApps(h.base), [{ agentId: 'agent_support', outcome: 'uninstalled_left_definition' }]);
  assert.deepEqual(h.calls.map(({ method, token }) => [method, token]), [['apps.uninstall', AGENT_BOT]],
    'the app is uninstalled with its own bot; without a configuration token its definition stays, and the Owner cannot be messaged');
}, { lostHostedBot: true }));

// Defects caught: Admin's archive door choosing the reconciler by the presence's kind, so an Agent with no user
// group whose app record is attached is archived straight in the store and its Slack app is left behind.
test("Admin's archive of an Agent not in Slack yet, with its app attached, retires that app", async (t) => withHarness(t, async (h) => {
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  const support = await h.stores.config.getAgent('agent_support');
  const waiting = await h.stores.config.updateAgent(support.id, {
    slackPresence: {
      requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'pending',
      errorCode: AWAITING_OWN_APP, avatar: support.slackPresence!.avatar,
      app: {
        state: 'awaiting_consent', at: Date.now(), startedBy: 'U1', app: { appId: AGENT_APP, clientId: '1.client' },
        icon: 'agent_avatar', allowDm: { channelId: 'D_U1', ts: '1.0' },
      },
    },
  }, support.revision);
  h.calls.length = 0;

  const response = await (await ownerAdmin(h))('/admin/api/agents/agent_support/archive', {
    method: 'POST', body: JSON.stringify({ expectedRevision: waiting.revision }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const archived = await h.stores.config.getAgent('agent_support');
  assert.equal(archived.lifecycle, 'archived');
  assert.equal(archived.slackPresence?.app, undefined, 'nothing of the app is left on the Agent');
  assert.deepEqual(h.calls.map(({ method, token }) => [method, token]), [
    ['apps.uninstall', AGENT_BOT],
    ['apps.manifest.delete', rotated.accessToken],
  ], 'the app is uninstalled and its definition deleted in Slack');
  assert.equal(await readAppSecrets(h.secrets(), AGENT_APP), undefined, "and the app's secrets are gone");
}));

/** Someone presses Add to Slack on a message in a #C1 thread, as Chickpea's app hears it. */
function addToSlackPress(user: string, agentId = 'agent_support') {
  return {
    type: 'block_actions', api_app_id: MAIN_APP.appId, team: { id: TEAM }, user: { id: user }, trigger_id: 'trigger-add',
    channel: { id: 'C1' }, container: { type: 'message', channel_id: 'C1', message_ts: '1900004000.000200', thread_ts: '1900004000.000100' },
    actions: [{ action_id: START_APP_ACTION, value: agentId, action_ts: '1900004000.000300' }],
  };
}

// Defects caught: a message posted while Add to Slack was an action going unanswered once the action is gone, or
// still starting an app from a bare press now that the press is the hand-off page's own POST.
test("Add to Slack on a message from before it was a link answers with the link, privately, and starts nothing", async (t) => withHarness(t, async (h) => {
  const support = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(support.id, {
    slackPresence: {
      requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'unpublished',
      errorCode: AWAITING_OWN_APP, avatar: support.slackPresence!.avatar,
    },
  }, support.revision);
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  const replies = () => slackPosts(h, 'chat.postEphemeral').map((body) => [body.get('channel'), body.get('user'), body.get('thread_ts'), body.get('text')]);

  assert.equal((await h.deliverToChickpea(addToSlackPress('U2'), 'interactions')).status, 200);
  assert.equal((await h.deliverToChickpea(addToSlackPress('U1'), 'interactions')).status, 200);
  assert.equal((await h.deliverToChickpea(addToSlackPress('U1', 'agent_nobody'), 'interactions')).status, 200);

  assert.equal(h.calls.filter((call) => call.method.startsWith('apps.manifest.')).length, 0, 'no press creates anything');
  assert.equal(appRecordOf((await h.stores.config.getAgent('agent_support')).slackPresence), undefined);
  const thread = '1900004000.000100';
  assert.deepEqual(replies(), [
    ['C1', 'U2', thread, 'A workspace Owner needs to add Support to Slack.'],
    ['C1', 'U1', thread, '<https://cloud.test/slack/agent-apps/add/agent_support|Add Support to Slack>'],
    ['C1', 'U1', thread, 'That Agent no longer exists.'],
  ]);
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'nobody is messaged');
}));

const SUPPORT_READY = '@support is ready in this channel. Mention @support to start a conversation.';
const SUPPORT_WELCOME = 'Hi, I’m *Support*.\n\nMention <@UAGENTBOT> to start a thread with me. I only join conversations that mention me';
const SUPPORT_WELCOME_IN_THREADS = `${SUPPORT_WELCOME}, and once I’m in a thread you can keep going there without the mention.`;

function slackPosts(h: Harness, method: 'chat.postMessage' | 'chat.postEphemeral'): URLSearchParams[] {
  return h.calls.filter((call) => call.method === method).map((call) => call.body);
}

test("an Owner's Slack Add of the Agent's bot adds the Agent to that Channel, and it greets the Channel as its own bot", async (t) => withHarness(t, async (h) => {
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.equal((await h.deliver('events', joinEvent())).status, 200);

  const grants = await h.stores.config.listAgentChannelGrants(TEAM, 'C2');
  assert.deepEqual(grants.map(({ agentId, status }) => [agentId, status]), [['agent_support', 'active']],
    "the app's Agent, and only it, is added");
  assert.equal(grants[0]?.createdByMembershipId, owner?.membership.id, 'added on behalf of the person who added the bot');
  const [welcome] = slackPosts(h, 'chat.postMessage');
  assert.equal(welcome?.get('channel'), 'C2');
  assert.equal(welcome?.get('text'), SUPPORT_WELCOME_IN_THREADS,
    "Chickpea's bot is in the Channel, so a thread's unmentioned replies reach the Agent");
  assert.equal(welcome?.get('username'), null, 'no persona: the app posts as itself');
  assert.equal(welcome?.get('icon_url'), null);
  assert.deepEqual(slackPosts(h, 'chat.postEphemeral').map((body) => [body.get('user'), body.get('text')]), [['U1', SUPPORT_READY]],
    'the Owner is told as after the Add button');
  assert.ok(h.calls.filter((call) => call.method.startsWith('chat.')).every((call) => call.token === AGENT_BOT),
    "Slack's Add is answered as the Agent's own bot");
  assert.deepEqual(h.calls.filter((call) => call.token !== AGENT_BOT).map((call) => `${call.method} ${call.body.get('channel')}`),
    ['conversations.info C2'], "Chickpea's bot only says whether it is in the Channel");
}));

test("an app Agent's welcome promises replies without a mention only where Chickpea's bot is in the Channel", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'warn', () => undefined);
  assert.equal((await h.deliver('events', joinEvent())).status, 200);

  assert.deepEqual(slackPosts(h, 'chat.postMessage').map((body) => [body.get('channel'), body.get('text')]), [['C2', `${SUPPORT_WELCOME}.`]],
    'the app has no Channel message events, so where Chickpea could not join a thread follow-up needs the mention');
}, { notMemberOf: { [MAIN_BOT]: ['C2'] }, refuse: { [`conversations.join ${MAIN_BOT}`]: 'missing_scope' } }));

test("a Member's Slack Add adds nothing and tells them who can", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', joinEvent({ inviter: 'U2' }))).status, 200);

  assert.deepEqual(await h.stores.config.listAgentChannelGrants(TEAM, 'C2'), []);
  assert.deepEqual(slackPosts(h, 'chat.postEphemeral').map((body) => [body.get('channel'), body.get('user'), body.get('text')]), [
    ['C2', 'U2', 'Ask a workspace Owner or Admin, such as <@U1>, to add @support to this channel.'],
  ]);
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'nothing is posted in the Channel');
}));

test('a redelivered Slack Add changes nothing and says nothing again', async (t) => withHarness(t, async (h) => {
  const refused = joinEvent({ channel: 'C3', inviter: 'U2' });
  assert.equal((await h.deliver('events', refused)).status, 200);
  assert.equal((await h.deliver('events', refused)).status, 200);
  assert.equal(slackPosts(h, 'chat.postEphemeral').length, 1, 'a Member is told who can add it once');

  const event = joinEvent();
  assert.equal((await h.deliver('events', event)).status, 200);
  const [granted] = await h.stores.config.listAgentChannelGrants(TEAM, 'C2');
  assert.equal(granted?.status, 'active');
  const answered = h.calls.length;
  assert.equal((await h.deliver('events', event)).status, 200);
  assert.equal(h.calls.length, answered, 'a redelivery makes no Slack call');
  assert.deepEqual(await h.stores.config.listAgentChannelGrants(TEAM, 'C2'), [granted], 'and writes nothing');
}));

test('a Slack Add into a Channel its Agent already has changes nothing and tells nobody to ask', async (t) => withHarness(t, async (h) => {
  const before = await h.stores.config.listAgentChannelGrants(TEAM, 'C1');
  for (const inviter of ['U2', 'U1']) {
    assert.equal((await h.deliver('events', { ...joinEvent({ channel: 'C1', inviter }), event_id: `EvJoinGranted${inviter}` })).status, 200);
  }
  assert.deepEqual(await h.stores.config.listAgentChannelGrants(TEAM, 'C1'), before, 'the grant made before the Agent had its app stands as it was');
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), [], 'nobody is told to ask an Owner, and nothing is posted');
}));

test("only the app's own bot joining, added by a person, adds its Agent; user-group Agents are untouched", async (t) => withHarness(t, async (h) => {
  const before = await h.stores.config.listAgentChannelGrants(TEAM);
  for (const event of [
    joinEvent({ user: 'U3' }),
    joinEvent({ user: 'UBOT' }),
    joinEvent({ inviter: undefined }),
    joinEvent({ inviter: '' }),
  ]) {
    assert.equal((await h.deliver('events', { ...event, event_id: `Ev${JSON.stringify(event.event)}` })).status, 200);
  }
  assert.deepEqual(await h.stores.config.listAgentChannelGrants(TEAM), before,
    "a person or Chickpea joining a Channel the app's bot is in, or the bot joining without an inviter, adds nobody");
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), []);

  assert.equal((await h.deliver('events', joinEvent())).status, 200);
  assert.deepEqual((await h.stores.config.listAgentChannelGrants(TEAM, 'C2')).map(({ agentId }) => agentId), ['agent_support']);
  assert.deepEqual((await h.stores.config.listAgentChannelGrants(TEAM, 'C1')).map(({ agentId }) => agentId).sort(),
    ['agent_finance', 'agent_support'], "Finance's grants are as they were");
}));

test("a DM reaches an app Agent whose earlier grant is in a Channel only Chickpea's bot is in", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const turn = await pendingTurn(h.stores, () => true);
  assert.deepEqual(slackPosts(h, 'chat.postMessage').map((body) => body.get('text')), [], 'nobody is told the Agent is not available');
  assert.equal(turn?.assignment.agentId, 'agent_support', "the DM is the Agent's turn");
  assert.deepEqual(
    [...new Set(h.calls.filter((call) => call.token === MAIN_BOT).map((call) => `${call.method} ${call.body.get('channel')}`))],
    ['conversations.info C1'],
    "Chickpea's bot only reads the Channel the Agent was placed in",
  );
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test('a DM to an app Agent whose only placement neither bot is in is still refused', async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  for (let attempt = 0; attempt < 100 && !slackPosts(h, 'chat.postMessage').length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const refusals = h.calls.filter((call) => call.method === 'chat.postMessage');
  assert.deepEqual(refusals.map((call) => [call.token, call.body.get('text')]), [[AGENT_BOT, 'That Agent is not available here.']]);
  assert.equal(await pendingTurn(h.stores, () => true), undefined);
}, { notMemberOf: { [AGENT_BOT]: ['C1'], [MAIN_BOT]: ['C1'] } }));

test("Admin's DM audience for an app Agent counts a Channel either bot is in, as its DMs do", async (t) => withHarness(t, async (h) => {
  const owner = (await h.stores.identity.resolveSlackIdentity(TEAM, 'U1'))!;
  const admin = createAdminRoutes({
    store: h.stores.config, settings: h.stores.settings, slackTransport: createDirectSlackTransport(MAIN_BOT, undefined),
    ...testAdminAuthority('admin-token', undefined, h.stores.identity, {
      userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId, role: 'owner',
      authenticatorKind: 'test_slack_session', credentialId: 'session_owner', correlationId: 'request_owner', machine: false,
    }),
  });
  const audience = async (agentId: string) => {
    const response = await admin.request(`/admin/api/agents/${agentId}`, { headers: testAdminHeaders('admin-token') }, h.base);
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { agent: { whereItWorks: { privateUseAudience?: string } } }).agent.whereItWorks.privateUseAudience;
  };
  await h.stores.config.deleteAgentChannelGrant(TEAM, 'C1', 'agent_finance');
  assert.equal(await audience('agent_support'), 'workspace_members', "a grant from before the app, where only Chickpea's bot is");

  await h.stores.config.deleteAgentChannelGrant(TEAM, 'C1', 'agent_support');
  assert.equal((await h.deliver('events', joinEvent())).status, 200);
  await h.stores.config.putAgentChannelGrant({
    workspaceId: TEAM, channelId: 'C2', agentId: 'agent_finance', status: 'active',
    createdByMembershipId: owner.membership.id, channelLabel: 'team', channelIsPrivate: false,
  }, 0);
  assert.equal(await audience('agent_support'), 'workspace_members', "after Slack's Add alone, where only the app's bot is");
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  assert.equal((await pendingTurn(h.stores, () => true))?.assignment.agentId, 'agent_support', 'and a DM to the app gets through');
  assert.equal(await audience('agent_finance'), 'unavailable', "a user-group Agent's Channels are read through Chickpea's bot alone");
  configureAgentSlackApps(undefined);
  assert.equal(await audience('agent_support'), 'unavailable', 'with the switch off, Admin reads as before');
}, {
  notMemberOf: { [MAIN_BOT]: ['C2'], [AGENT_BOT]: ['C1'] },
  // Chickpea's bot could not follow the app's bot into #C2.
  refuse: { [`conversations.join ${MAIN_BOT}`]: 'missing_scope' },
}));

/** Chickpea Admin as the workspace's Owner, with Chickpea's bot as its Slack transport. */
async function ownerAdmin(h: Harness): Promise<(path: string, init?: RequestInit) => Promise<Response>> {
  const owner = (await h.stores.identity.resolveSlackIdentity(TEAM, 'U1'))!;
  const admin = createAdminRoutes({
    store: h.stores.config, settings: h.stores.settings, slackTransport: createDirectSlackTransport(MAIN_BOT, undefined),
    ...testAdminAuthority('admin-token', undefined, h.stores.identity, {
      userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId, role: 'owner',
      authenticatorKind: 'test_slack_session', credentialId: 'session_owner', correlationId: 'request_owner', machine: false,
    }),
  });
  return async (path, init = {}) => admin.request(`http://localhost${path}`, { ...init, headers: testAdminHeaders('admin-token', { 'content-type': 'application/json' }) }, h.base);
}

async function addInAdmin(h: Harness, agentId: string, channelId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await (await ownerAdmin(h))(`/admin/api/agents/${agentId}/channels`, {
    method: 'POST', body: JSON.stringify({ workspaceId: TEAM, channelId }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** The operator lines for an app bot Chickpea could not bring into a Channel. */
function botsLeftOut(calls: ReadonlyArray<{ arguments: unknown[] }>): unknown[] {
  return calls.flatMap(({ arguments: [line] }) => (line as { event?: unknown } | undefined)?.event === 'chickpea.agent_app.bot_left_out' ? [line] : []);
}

function invitesRefused(calls: ReadonlyArray<{ arguments: unknown[] }>): unknown[] {
  return calls.flatMap(({ arguments: [line] }) => {
    const entry = line as { event?: unknown; step?: unknown } | undefined;
    return entry?.event === 'chickpea.agent_app.slack_refused' && entry.step === 'invite' ? [line] : [];
  });
}

const joins = (h: Harness) => h.calls.filter((call) => call.method === 'conversations.join').map((call) => [call.token, call.body.get('channel')]);
const invites = (h: Harness) => h.calls.filter((call) => call.method === 'conversations.invite')
  .map((call) => [call.token, call.body.get('channel'), call.body.get('users')]);

test("Admin's Add to channels has Chickpea's bot invite the app Agent's own bot into a public Channel, and nothing else has a bot to bring", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const added = await addInAdmin(h, 'agent_support', 'C2');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, 'in_channel');
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C2', AGENT_BOT_USER]], "Chickpea's bot, already in the Channel, invites the app's bot");
  assert.deepEqual(joins(h), [], "the app's bot does not need to join by itself");
  assert.deepEqual([...invitesRefused(warn.mock.calls), ...botsLeftOut(warn.mock.calls)], []);
  assert.equal((await h.stores.config.listAgentChannelGrants(TEAM, 'C2'))[0]?.status, 'active');

  h.calls.length = 0;
  const hooks = agentAppPresenceHooks(h.base)!;
  assert.equal(await hooks.bringBotIn(await h.stores.config.getAgent('agent_finance'), { id: 'C3', private: false }), undefined);
  assert.deepEqual(h.calls, [], "a user-group Agent has no bot of its own to bring in");
  configureAgentSlackApps(undefined);
  assert.equal(agentAppPresenceHooks(h.base), undefined, 'without the port there is nothing to bring in');
}, { notMemberOf: { [AGENT_BOT]: ['C2'] } }));

test("Admin's Add to channels has Chickpea's bot invite the app Agent's own bot into a private Channel", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const added = await addInAdmin(h, 'agent_support', 'C3');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, 'in_channel', 'the Owner is not told to add the bot by hand');
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C3', AGENT_BOT_USER]]);
  assert.deepEqual(joins(h), []);
  assert.deepEqual([...invitesRefused(warn.mock.calls), ...botsLeftOut(warn.mock.calls)], []);
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'a private Channel is not welcomed');
}, { privateChannels: ['C3'], notMemberOf: { [AGENT_BOT]: ['C3'] } }));

test("an app bot already in the Channel is neither invited nor joined", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  assert.equal((await addInAdmin(h, 'agent_support', 'C2')).body.appBot, 'in_channel');
  assert.equal((await addInAdmin(h, 'agent_support', 'C3')).body.appBot, 'in_channel');
  assert.deepEqual([...invites(h), ...joins(h)], [], 'nothing is written to Slack for a bot that is already there');
  assert.deepEqual([...invitesRefused(warn.mock.calls), ...botsLeftOut(warn.mock.calls)], []);
}, { privateChannels: ['C3'] }));

test("Slack's already_in_channel, for a bot added after Chickpea looked, counts as brought in", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  assert.equal((await addInAdmin(h, 'agent_support', 'C2')).body.appBot, 'in_channel');
  assert.equal((await addInAdmin(h, 'agent_support', 'C3')).body.appBot, 'in_channel');
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C2', AGENT_BOT_USER], [MAIN_BOT, 'C3', AGENT_BOT_USER]]);
  assert.deepEqual(joins(h), [], 'no fallback runs after already_in_channel');
  assert.deepEqual([...invitesRefused(warn.mock.calls), ...botsLeftOut(warn.mock.calls)], [], 'already_in_channel is not a refusal');
}, {
  privateChannels: ['C3'], notMemberOf: { [AGENT_BOT]: ['C2', 'C3'] }, refuse: { [`conversations.invite ${MAIN_BOT}`]: 'already_in_channel' },
}));

const INVITE_REFUSALS = [
  'missing_scope', 'not_in_channel', 'cant_invite', 'is_archived', 'app_cannot_join_channel', 'no_permission', 'user_not_found',
] as const;

test('every invite refusal falls back to the app bot joining a public Channel, and to the left-out path in a private one', async (t) => {
  for (const code of INVITE_REFUSALS) {
    await t.test(code, (st) => withHarness(st, async (h) => {
      const warn = st.mock.method(console, 'warn', () => undefined);
      const publicAdd = await addInAdmin(h, 'agent_support', 'C2');
      assert.equal(publicAdd.status, 201);
      assert.equal(publicAdd.body.appBot, 'in_channel', 'the app bot joins the public Channel itself, as before');
      assert.deepEqual(joins(h), [[AGENT_BOT, 'C2']]);
      const privateAdd = await addInAdmin(h, 'agent_support', 'C3');
      assert.equal(privateAdd.status, 201, 'the Agent is still added');
      assert.equal(privateAdd.body.appBot, 'left_out', 'the Owner is told to add the bot by hand');
      assert.deepEqual(invitesRefused(warn.mock.calls), ['C2', 'C3'].map((channelId) => ({
        event: 'chickpea.agent_app.slack_refused', step: 'invite', agentId: 'agent_support', appId: AGENT_APP, channelId, code, errors: [],
      })), "Slack's code is recorded for the operator");
      assert.deepEqual(botsLeftOut(warn.mock.calls).map((line) => (line as { reason: string }).reason), ['private_channel']);
    }, {
      privateChannels: ['C3'],
      notMemberOf: { [AGENT_BOT]: ['C2', 'C3'] },
      refuse: { [`conversations.invite ${MAIN_BOT}`]: code },
    }));
  }
});

test("Admin's Add to channels welcomes a public Channel once, as the app Agent's own bot, after that bot is invited", async (t) => withHarness(t, async (h) => {
  const added = await addInAdmin(h, 'agent_support', 'C2');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, 'in_channel');
  assert.deepEqual(joins(h), [[MAIN_BOT, 'C2']], 'neither bot was in the Channel: Chickpea joins, then invites the app bot');
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C2', AGENT_BOT_USER]]);
  const welcomes = h.calls.filter((call) => call.method === 'chat.postMessage');
  assert.deepEqual(welcomes.map((call) => [call.token, call.body.get('channel'), call.body.get('text')]), [[AGENT_BOT, 'C2', SUPPORT_WELCOME_IN_THREADS]],
    "the Agent greets as its own bot, and Chickpea's bot, now in the Channel, brings it the thread's unmentioned replies");
  assert.equal(welcomes[0]?.body.get('username'), null, 'no persona: the app posts as itself');
  assert.equal(welcomes[0]?.body.get('icon_url'), null);
  const invited = h.calls.findIndex((call) => call.method === 'conversations.invite');
  const welcomed = h.calls.findIndex((call) => call.method === 'chat.postMessage' && call.token === AGENT_BOT);
  assert.ok(invited >= 0 && invited < welcomed, 'the welcome follows the bot into the Channel');

  const admin = await ownerAdmin(h);
  assert.equal((await addInAdmin(h, 'agent_support', 'C2')).status, 201);
  const retried = await admin('/admin/api/agents/agent_support/slack/retry', { method: 'POST', body: JSON.stringify({ workspaceId: TEAM }) });
  assert.equal(retried.status, 200, await retried.clone().text());
  assert.equal((await h.deliver('events', { ...joinEvent({ inviter: undefined }), event_id: 'EvSelfJoin' })).status, 200);
  assert.equal((await h.deliver('events', { ...joinEvent(), event_id: 'EvAddedAgain' })).status, 200);
  assert.equal(slackPosts(h, 'chat.postMessage').length, 1,
    "one welcome per grant: adding again, a retry, the bot's own join and a later Slack Add post nothing more");
}, { notMemberOf: { [MAIN_BOT]: ['C2'], [AGENT_BOT]: ['C2'] } }));

test("asking Chickpea to add the app Agent greets the Channel the same way", async (t) => withHarness(t, async (h) => {
  const owner = (await h.stores.identity.resolveSlackIdentity(TEAM, 'U1'))!;
  const adapter = {
    service: createLiveWorkspaceManagementService(h.base),
    resolveContext: async (): Promise<ManagementActorContext> => ({
      userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp', clientId: 'x1-admin-welcome' },
    }),
  };
  const applied = await invokeWorkspaceManagementTool(adapter, 'apply_workspace_changes', {
    idempotencyKey: 'add-support-c2',
    operations: [{ itemId: 'reach', kind: 'grant_agent_channel', workspaceId: TEAM, channelId: 'C2', agentId: 'agent_support', expectedRevision: 0 }],
  });
  assert.equal((applied as { result?: { status?: string } }).result?.status, 'completed', JSON.stringify(applied));
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C2', AGENT_BOT_USER]], "Chickpea's bot invites the app's bot here too");
  assert.deepEqual(joins(h), [[MAIN_BOT, 'C2']]);
  assert.deepEqual(h.calls.filter((call) => call.method === 'chat.postMessage').map((call) => [call.token, call.body.get('channel'), call.body.get('text')]),
    [[AGENT_BOT, 'C2', SUPPORT_WELCOME_IN_THREADS]]);
}, { notMemberOf: { [MAIN_BOT]: ['C2'], [AGENT_BOT]: ['C2'] } }));

test("an unreadable Chickpea bot token sends no invite and falls back, logged apart from Slack's refusals", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const added = await addInAdmin(h, 'agent_support', 'C2');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, 'in_channel', 'the app bot joins the public Channel itself');
  assert.deepEqual(invites(h), [], 'nothing goes to Slack without the token');
  assert.deepEqual(joins(h), [[AGENT_BOT, 'C2']]);
  assert.deepEqual(invitesRefused(warn.mock.calls).map((line) => (line as { code: string }).code), ['credentials_unavailable']);
}, { lostHostedBot: true, notMemberOf: { [AGENT_BOT]: ['C2'] } }));

test("with the switch off, Admin's Add of an app Agent greets nobody, as before", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  const added = await addInAdmin(h, 'agent_support', 'C2');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, undefined);
  assert.deepEqual(invites(h), [], 'nothing invites a bot the host has no app for');
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'nothing brings the app bot in, so nothing posts as it');
}));

test("without the invite permissions, Admin's Add of a private Channel the app's bot is not in says so and logs both reasons", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const added = await addInAdmin(h, 'agent_support', 'C3');
  assert.equal(added.status, 201, 'the Agent is still added');
  assert.equal(added.body.appBot, 'left_out');
  assert.equal((await h.stores.config.listAgentChannelGrants(TEAM, 'C3'))[0]?.status, 'active');
  assert.deepEqual(joins(h), [], 'a bot cannot join a private Channel');
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'nobody is welcomed');
  assert.deepEqual(invitesRefused(warn.mock.calls).map((line) => (line as { code: string }).code), ['missing_scope']);
  assert.deepEqual(botsLeftOut(warn.mock.calls), [{
    event: 'chickpea.agent_app.bot_left_out', agentId: 'agent_support', appId: AGENT_APP, channelId: 'C3', reason: 'private_channel',
  }]);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map((call) => call.arguments)), /xoxb-/, 'no token in the log');

  const alreadyIn = await addInAdmin(h, 'agent_support', 'C4');
  assert.equal(alreadyIn.body.appBot, 'in_channel', 'a private Channel someone already added the bot to');
  assert.deepEqual(joins(h), []);
  assert.equal(botsLeftOut(warn.mock.calls).length, 1);
}, {
  privateChannels: ['C3', 'C4'], notMemberOf: { [AGENT_BOT]: ['C3'] }, refuse: { [`conversations.invite ${MAIN_BOT}`]: 'missing_scope' },
}));

test("an app whose bot Slack will neither let Chickpea invite nor let join a public Channel is reported the same way, with Slack's reason", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const added = await addInAdmin(h, 'agent_support', 'C2');
  assert.equal(added.status, 201);
  assert.equal(added.body.appBot, 'left_out');
  assert.deepEqual(joins(h), [[AGENT_BOT, 'C2']]);
  assert.deepEqual(botsLeftOut(warn.mock.calls).map((line) => (line as { reason: string }).reason), ['missing_scope']);
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), [], 'a bot outside the Channel cannot greet it');
}, {
  notMemberOf: { [AGENT_BOT]: ['C2'] },
  refuse: { [`conversations.invite ${MAIN_BOT}`]: 'missing_scope', [`conversations.join ${AGENT_BOT}`]: 'missing_scope' },
}));

/** An Owner's click on the not-in-channel offer's Add button, as Chickpea's own app receives it. */
function addClick(channelId: string, agentId: string) {
  return {
    type: 'block_actions', api_app_id: MAIN_APP.appId, team: { id: TEAM }, user: { id: 'U1' },
    channel: { id: channelId }, trigger_id: 'trigger1',
    container: { type: 'message', channel_id: channelId, message_ts: '1800000000.000200', is_ephemeral: true },
    actions: [{ type: 'button', action_id: AGENT_CHANNEL_ADD_ACTION, block_id: AGENT_CHANNEL_ADD_ACTION, value: agentId, action_ts: `${Date.now() / 1_000}` }],
  };
}

async function ephemeralNotes(h: Harness): Promise<string[]> {
  for (let attempt = 0; attempt < 200 && !slackPosts(h, 'chat.postEphemeral').length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return slackPosts(h, 'chat.postEphemeral').map((body) => body.get('text') ?? '');
}

test("Chickpea's in-Slack Add brings the app's bot in too, and says plainly when it could not", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliverToChickpea(addClick('C2', 'agent_support'), 'interactions')).status, 200);
  assert.deepEqual(await ephemeralNotes(h), [SUPPORT_READY], 'the invite brought the bot in, so nobody is told to add it by hand');
  assert.deepEqual(invites(h), [[MAIN_BOT, 'C2', AGENT_BOT_USER]]);
  assert.deepEqual(joins(h), [], "the app's own join, which Slack would refuse here, is not needed");
  assert.deepEqual(h.calls.filter((call) => call.method === 'chat.postMessage').map((call) => [call.token, call.body.get('channel'), call.body.get('text')]),
    [[AGENT_BOT, 'C2', SUPPORT_WELCOME_IN_THREADS]], "the click reached Chickpea's own app, and the Agent still greets as its own bot");
}, { notMemberOf: { [AGENT_BOT]: ['C2'] }, refuse: { [`conversations.join ${AGENT_BOT}`]: 'missing_scope' } }));

test("Chickpea's in-Slack Add that leaves the app's bot out tells the person how to add it", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'warn', () => undefined);
  assert.equal((await h.deliverToChickpea(addClick('C2', 'agent_support'), 'interactions')).status, 200);
  assert.deepEqual(await ephemeralNotes(h), ["To let @support answer here, add it from the channel's Add people or agents."]);
  assert.equal((await h.stores.config.listAgentChannelGrants(TEAM, 'C2'))[0]?.status, 'active');
  assert.deepEqual(slackPosts(h, 'chat.postMessage'), []);
}, {
  notMemberOf: { [AGENT_BOT]: ['C2'] },
  refuse: { [`conversations.invite ${MAIN_BOT}`]: 'missing_scope', [`conversations.join ${AGENT_BOT}`]: 'missing_scope' },
}));

test("the Owner's App Home offers no Agent its own Slack app, with or without the user-group permission", async (t) => withHarness(t, async (h) => {
  configureHostedSlackPermissionsUpdate({ path: '/start/reinstall', grantsUserGroupToken: true });
  t.after(() => configureHostedSlackPermissionsUpdate(undefined));
  const home = async (): Promise<string> => {
    const before = h.calls.length;
    const now = Date.now();
    assert.equal((await h.deliverToChickpea({
      token: '', team_id: TEAM, api_app_id: MAIN_APP.appId, type: 'event_callback', event_id: `EvHome${now}`, event_time: now,
      authorizations: [{ team_id: TEAM, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
      event: { type: 'app_home_opened', user: 'U1', channel: 'DHOME', tab: 'home' },
    })).status, 200);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const published = h.calls.slice(before).find((call) => call.method === 'views.publish');
      if (published) return published.body.get('view') ?? '';
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('no App Home was published');
  };

  const missing = await home();
  assert.equal(missing.includes('one more Slack permission'), false);
  assert.equal(missing.includes(escapeMrkdwn('Give @finance its own Slack app')), false);

  await writeHostedSlackBotCredentials({ state: h.stores.identity, keyring: loadCredentialKeyring() }, h.hostedRevision, {
    botToken: MAIN_BOT, botUserId: 'UBOT', appId: MAIN_APP.appId, teamId: TEAM,
    grantedScopes: ['chat:write', 'users:read'], validatedAt: Date.now(), userGroupToken: 'xoxp-owner-user-group',
  });
  invalidateSlackInstallationCredentialCache();
  const held = await home();
  assert.equal(held.includes(escapeMrkdwn('Give @finance its own Slack app')), false, 'starting is in Admin');
  assert.equal(held.includes('one more Slack permission'), false);
}));

/** A person's reply in a thread of their DM with Chickpea's own app, as Chickpea's app hears it. */
function chickpeaDmReply(root: string, ts: string) {
  const now = Math.floor(Date.now() / 1_000);
  return {
    type: 'event_callback', event_id: `EvDm${ts}`, event_time: now, team_id: TEAM, api_app_id: MAIN_APP.appId,
    authorizations: [{ team_id: TEAM, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
    event: { type: 'message', channel: CHICKPEA_DM, channel_type: 'im', user: 'U1', text: 'and the refunds?', ts, event_ts: ts, thread_ts: root },
  };
}

/** A reply with no mention in a #C1 thread Support owns, as Chickpea's app hears it. */
function channelThreadReply(root: string, ts: string) {
  const heard = channelMessage(ts, 'and the refunds?').chickpea;
  return { ...heard, event: { ...heard.event, thread_ts: root } };
}

/** Admits one turn of Support in the thread `root` owns, heard by Chickpea's app, and returns it. */
async function admitSupportTurn(h: Harness, channelId: string, root: string, ts: string): Promise<PendingTurnJob> {
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId, threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  const event = channelId === CHICKPEA_DM ? chickpeaDmReply(root, ts) : channelThreadReply(root, ts);
  assert.equal((await h.deliverToChickpea(event)).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
  assert.ok(job, 'the reply is a turn of Support');
  assert.equal(job.assignment.agentId, 'agent_support');
  return job;
}

/** Who a post or edit comes from: the bot token, and the name and picture it carries. */
function sender(call: SlackCall | undefined) {
  return call && { token: call.token, username: call.body.get('username'), picture: Boolean(call.body.get('icon_url')) };
}

const AS_SUPPORT = { token: MAIN_BOT, username: 'Support', picture: true };
const OWN_BOT = { token: AGENT_BOT, username: null, picture: false };

/** The run's own reply, as its executor posts one: the bot its resolver picks, checked for the place, under the owner its admission froze. */
async function postAsRun(h: Harness, job: PendingTurnJob): Promise<SlackCall | undefined> {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const resolve = withAgentAppExecution((workspaceId) => resolveSlackInstallationExecutionContext(workspaceId, env), env);
  const context = await resolve(TEAM, turnJobRunSpeaker(job));
  await verifySlackInstallationTurnAccess(context, job.turn);
  const before = h.calls.length;
  await deliverAgentFailureFinal(job.turn, job.assignment, context.client, env, undefined, {
    state: { getRunPresentation: async (runId) => h.stores.slackState.getRunPresentation!(runId) },
    runId: job.runId!,
    settingsStore: h.stores.settings,
  });
  return h.calls.slice(before).find((call) => call.method === 'chat.postMessage' || call.method === 'chat.startStream');
}

/** The bot tokens one read of #C2 by the run's reading tools used, other than Chickpea's identity check. */
async function readingTokens(h: Harness, job: PendingTurnJob): Promise<Array<string | undefined>> {
  await h.stores.config.putChannel({ workspaceId: TEAM, channelId: 'C2', label: 'refunds', lifecycle: 'active' }, 0).catch(() => undefined);
  if (!(await h.stores.config.listAgentChannelGrants(TEAM, 'C2')).some((grant) => grant.agentId === 'agent_support')) {
    await h.stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: 'C2', agentId: 'agent_support', status: 'active',
      createdByMembershipId: h.ownerMembershipId, channelLabel: 'refunds', channelIsPrivate: false,
    }, 0);
  }
  const service = await slackReadingService({ agentId: 'agent_support', actorMembershipId: h.ownerMembershipId }, messagePrincipal({
    agentId: 'agent_support', workspaceId: TEAM, channelId: job.turn.channelId, threadTs: job.turn.threadTs,
    conversationKind: job.turn.channelType === 'im' ? 'im' : 'channel', slackUserId: 'U1', eventId: job.turn.eventId,
    messageTs: job.turn.messageTs, turnJobId: job.id,
  }), withHostedSlackApp(h.base, MAIN_APP));
  const before = h.calls.length;
  await service.readChannel({ target: { channelId: 'C2' } }).catch(() => undefined);
  return [...new Set(h.calls.slice(before).filter((call) => call.method !== 'auth.test').map((call) => call.token))];
}

function personaOnAppToken(h: Harness): SlackCall[] {
  return h.calls.filter((call) => call.token === AGENT_BOT && (call.method.startsWith('chat.') || call.method.startsWith('agents.')) &&
    (call.body.has('username') || call.body.has('icon_url')));
}

test("a live app Agent's reply in a thread in Chickpea's DM posts with Chickpea's token under the Agent's name and picture", async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, CHICKPEA_DM, '1900003000.000100', '1900003000.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' }, "Chickpea's bot heard it in its own DM, where the app's bot cannot post");
  assert.equal(job.turn.dmBotUserId, undefined, "no marker: Chickpea's DM");
  assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT);
  assert.deepEqual(await readingTokens(h, job), [MAIN_BOT], 'it reads the thread it answers in as the bot that answers');
}));

// Defects caught: the presentation owner giving a group-less user-group presence its persona only as a draft, so an
// Agent not in Slack yet answered its creator in Chickpea's DM as plain Chickpea.
test("an Agent not in Slack yet answers in Chickpea's DM under its own name and picture", async (t) => withHarness(t, async (h) => {
  const support = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(support.id, {
    slackPresence: {
      requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'unpublished',
      errorCode: AWAITING_OWN_APP, avatar: support.slackPresence!.avatar,
    },
  }, support.revision);
  const job = await admitSupportTurn(h, CHICKPEA_DM, '1900003050.000100', '1900003050.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  const reply = await postAsRun(h, job);
  assert.deepEqual(sender(reply), AS_SUPPORT, "Chickpea's bot posts under Support's name and picture, not as Chickpea");
  assert.match(reply!.body.get('icon_url') ?? '', /\/agents\/agent_support\/avatar\//);
}));

test("a live app Agent's turn in its own DM is marked with its bot, and posts and reads as that bot with no persona", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const job = await pendingTurn(h.stores, () => true);
  assert.ok(job);
  assert.equal(job.turn.dmBotUserId, AGENT_BOT_USER);
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(sender(await postAsRun(h, job)), OWN_BOT);
  assert.deepEqual(await readingTokens(h, job), [AGENT_BOT]);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("a message in the app Agent's own DM that names its bot is its Agent's, answered as its bot", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', dmEvent({}, { text: `<@${AGENT_BOT_USER}> hello` }))).status, 200);
  const job = await pendingTurn(h.stores, () => true);
  assert.ok(job);
  assert.deepEqual([job.assignment.agentId, job.turn.speaker], ['agent_support', { kind: 'own_bot', botUserId: AGENT_BOT_USER }],
    'Slack sends a DM as a message whatever it mentions, and normalization reads one that names the bot as a mention');
}));

test("a live app Agent's reply in a Channel its bot is not in, where Chickpea's bot is, posts through Chickpea as the Agent instead of failing not_in_channel", async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, 'C1', '1900003100.000100', '1900003100.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(
    h.calls.filter((call) => call.token === AGENT_BOT).map((call) => `${call.method} ${call.body.get('channel')}`),
    ['conversations.info C1'],
    "the app's bot is asked once, at admission, whether it is in the Channel",
  );
  assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT);
  assert.deepEqual(await readingTokens(h, job), [MAIN_BOT]);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("a live app Agent's reply in a Channel its bot is in answers as its own bot, even when Chickpea's bot heard it", async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, 'C1', '1900003200.000100', '1900003200.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  const before = h.calls.length;
  assert.deepEqual(sender(await postAsRun(h, job)), OWN_BOT);
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method === 'conversations.info').map((call) => call.token), [],
    "the run reuses admission's membership check instead of asking Slack again");
  assert.deepEqual(await readingTokens(h, job), [AGENT_BOT]);
  assert.deepEqual(personaOnAppToken(h), []);
}));

/** Who added a reaction to one message, by bot token. */
function reactedBy(h: Harness, ts: string): Array<string | undefined> {
  return h.calls.filter((call) => call.method === 'reactions.add' && call.body.get('timestamp') === ts).map((call) => call.token);
}

test("a follow-up Chickpea's app heard while a live app Agent works gets its 👀 from the Agent's own bot", async (t) => withHarness(t, async (h) => {
  await admitSupportTurn(h, 'C1', '1900003500.000100', '1900003500.000200');
  const followUp = await admitSupportTurn(h, 'C1', '1900003500.000100', '1900003500.000300');
  assert.deepEqual(followUp.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(reactedBy(h, '1900003500.000300'), [AGENT_BOT],
    "Slack removes only the caller's own reaction, so a 👀 from Chickpea's bot would outlive the Agent's run");
}));

test("a follow-up while a live app Agent works gets no 👀 when the app's bot cannot be reached, and its receipt says none was added", async (t) => withHarness(t, async (h) => {
  await admitSupportTurn(h, 'C1', '1900003700.000100', '1900003700.000200');
  const stored = await readAppSecrets(h.secrets(), AGENT_APP);
  assert.ok(stored);
  await writeAppSecrets({ ...h.secrets(), keyring: generateCredentialKeyring('key_lost') }, AGENT_APP, 'agent_support', stored.secrets, stored.revision);
  const followUp = await admitSupportTurn(h, 'C1', '1900003700.000100', '1900003700.000300');
  assert.deepEqual(followUp.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(reactedBy(h, '1900003700.000300'), [], "Chickpea's bot never adds a 👀 the Agent's run could not remove");
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === '1900003700.000300');
  const acknowledgment = job?.progress.slackInteraction?.acknowledgment;
  assert.deepEqual(
    acknowledgment && { created: acknowledgment.created, cleanup: acknowledgment.cleanup },
    { created: false, cleanup: 'done' },
    'nothing later swaps or removes a 👀 that was never added',
  );
}));

test("a follow-up while an Agent works through Chickpea gets its 👀 from Chickpea's bot", async (t) => withHarness(t, async (h) => {
  await admitSupportTurn(h, 'C1', '1900003600.000100', '1900003600.000200');
  const followUp = await admitSupportTurn(h, 'C1', '1900003600.000100', '1900003600.000300');
  assert.deepEqual(followUp.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(reactedBy(h, '1900003600.000300'), [MAIN_BOT]);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test('an Agent whose app is not live replies under its own name through Chickpea, not as plain Chickpea', async (t) => withHarness(t, async (h) => {
  const app = { appId: AGENT_APP, clientId: '1.client' };
  const states: Array<[string, () => Promise<void>]> = [
    ['waiting for Allow', () => setSupportApp(h, {
      state: 'awaiting_consent', at: Date.now(), startedBy: 'U1', app, icon: 'agent_avatar', allowDm: { channelId: 'DOWNER', ts: '1.1' },
    })],
    ['removed', () => setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app })],
    ['live with a token that cannot be opened', async () => {
      await setSupportApp(h, { state: 'active', at: h.installedAt, app, icon: 'agent_avatar', botUserId: AGENT_BOT_USER, installedAt: h.installedAt, installedBy: 'U1' });
      const stored = await readAppSecrets(h.secrets(), AGENT_APP);
      assert.ok(stored);
      await writeAppSecrets({ ...h.secrets(), keyring: generateCredentialKeyring('key_lost') }, AGENT_APP, 'agent_support', stored.secrets, stored.revision);
    }],
  ];
  let second = 0;
  for (const [name, put] of states) {
    await put();
    for (const channelId of [CHICKPEA_DM, 'C1']) {
      second += 1;
      const root = `19000033${String(second).padStart(2, '0')}.000100`;
      const job = await admitSupportTurn(h, channelId, root, root.replace(/100$/, '200'));
      assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' }, `${name}, ${channelId}`);
      assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT, `${name}, ${channelId}`);
      assert.deepEqual(await readingTokens(h, job), [MAIN_BOT], `${name}, ${channelId}`);
    }
  }
  assert.deepEqual(personaOnAppToken(h), []);
}));

test('the speaker is decided once: the app bot joining after admission does not move the run off Chickpea, and an app token never carries a persona', async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, 'C1', '1900003400.000100', '1900003400.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  // Support's bot joins #C1 while the turn waits.
  await fetch('https://slack.com/api/conversations.join', {
    method: 'POST', headers: { authorization: `Bearer ${AGENT_BOT}` }, body: new URLSearchParams({ channel: 'C1' }),
  });
  clearAdmissionMembershipsForTests();
  assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT, 'the run posts with the bot its admission chose');

  const later = await admitSupportTurn(h, 'C1', '1900003400.000100', '1900003400.000300');
  assert.deepEqual(later.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER }, 'the next turn is admitted for the bot now there');
  assert.deepEqual(sender(await postAsRun(h, later)), OWN_BOT);
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

/** A turn job's run, as its tools see it. */
function runOf(job: PendingTurnJob) {
  return messagePrincipal({
    agentId: 'agent_support', workspaceId: TEAM, channelId: job.turn.channelId, threadTs: job.turn.threadTs,
    slackUserId: 'U1', eventId: job.turn.eventId, messageTs: job.turn.messageTs, turnJobId: job.id,
  });
}

test('a card is redrawn by the bot that posted it', async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const spec = validatePresentCards({ caption: 'Refunds', cards: [{ title: 'Order 1', actions: [{ label: 'Refund' }, { label: 'Skip' }] }] });
  const redraw = async (job: PendingTurnJob) => {
    const now = Date.now();
    const surface: UiSurfaceRecord = {
      id: displaySurfaceId(job.id, 0), namespace: 'ui', workspaceId: TEAM, channelId: job.turn.channelId, threadTs: job.turn.threadTs,
      conversationThreadTs: job.turn.threadTs, conversationKind: job.turn.channelType === 'im' ? 'im' : 'channel', agentId: 'agent_support',
      turnJobId: job.id, requesterUserId: 'U1', spec: { kind: 'cards', cards: spec }, status: 'open', messageTs: '1900003500.000900',
      createdAt: now, updatedAt: now, expiresAt: now + 60_000,
    };
    const answerMessage = { ts: '1900003500.000900', text: 'Refunds', blocks: renderCards(spec, surface.id).blocks };
    const before = h.calls.length;
    assert.equal(await redrawCardSetAsAgent(env, runOf(job), { ...surface, answerMessage }), true);
    return sender(h.calls.slice(before).find((call) => call.method === 'chat.update'));
  };
  const throughChickpea = await admitSupportTurn(h, CHICKPEA_DM, '1900003500.000100', '1900003500.000200');
  assert.deepEqual(await redraw(throughChickpea), { token: MAIN_BOT, username: null, picture: false },
    "a card Chickpea's bot posted is edited by Chickpea's bot");
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const own = await pendingTurn(h.stores, (pending) => pending.turn.channelId === 'D1');
  assert.ok(own);
  assert.deepEqual(await redraw(own), OWN_BOT, "a card the app's bot posted is edited by the app's bot");
}));

test("a run whose own bot can no longer post ends unavailable: nothing posts, not as plain Chickpea and not with a persona on the app's token", async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, 'C1', '1900003600.000100', '1900003600.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  await setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' } });
  const before = h.calls.length;
  await assert.rejects(() => postAsRun(h, job), (error: unknown) =>
    error instanceof SlackInstallationUnavailableError && error.reasonCode === 'agent_app_unavailable' && error.retryable === false);
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method.startsWith('chat.')), []);
}));

test("without the port no app bot answers: an app Agent's reply in a Channel its bot is in answers through Chickpea under its name", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  const job = await admitSupportTurn(h, 'C1', '1900003700.000100', '1900003700.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("a schedule made in the app Agent's own DM runs as the app's bot, and the app's token only opens that DM to find out", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  // The Owner made Support, so it is theirs to use in a DM.
  const agent = { ...await h.stores.config.getAgent('agent_support'), creatorMembershipId: h.ownerMembershipId };
  const destination = {
    kind: 'direct_thread' as const, conversationId: 'D1', threadTs: '1900003900.000100', ownerMembershipId: h.ownerMembershipId,
  };
  const routine: RoutineDefinition = {
    id: 'routine_own_dm', workspaceId: TEAM, channelId: 'D1', creatorUserId: 'U1', destination,
    name: 'Standup', description: '', taskText: 'Summarize.', triggerKind: 'schedule',
    scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
    timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
    state: 'active', version: 1, nextRunAt: 1, lastScheduledAt: null, lastFinishedAt: null,
    consecutiveFailures: 0, lastChangeKeyHash: null, projectedDailyStarts: 24,
    reservationWindows: [{ windowStart: 1, count: 1 }], createdAt: 1, createdBy: 'U1',
    updatedAt: 1, updatedBy: 'U1', pausedAt: null, pausedBy: null, pausedReason: null,
    disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
  };
  const run = {
    id: 'rrun_own_dm', routineId: routine.id, status: 'admitting',
    revision: { name: routine.name, description: '', taskText: routine.taskText, triggerKind: 'schedule',
      scheduleInput: routine.scheduleInput, scheduleJson: routine.scheduleJson, timezone: 'UTC', outputPolicy: 'post',
      authorityMode: routine.authorityMode },
  } as unknown as RoutineRun;
  const authority = async (): Promise<ResolvedRoutineAuthority> => ({
    reference: {
      scheduleId: routine.id, agentId: agent.id, workspaceId: TEAM, channelId: 'D1', destinationKind: 'direct_thread',
      destinationBindingDigest: routineDestinationBindingDigest(routine.id, TEAM, destination),
      createdByMembershipId: h.ownerMembershipId, runsAsMembershipId: h.ownerMembershipId,
      authorityReceiptId: 'receipt_owner', requiredConnectionAccountIds: [], state: 'active',
      revision: 1, createdAt: 1, updatedAt: 1,
    },
    agent, agentGrants: [],
    assignment: {
      workspaceId: TEAM, channelId: 'D1', agentId: agent.id, agent,
      model: 'local-stub/agent-app', modelAttribution: { source: 'pinned', providerId: 'local-stub' },
    },
    actorSlackUserId: 'U1',
    actorRole: 'member',
    effectiveConnections: [],
  } as ResolvedRoutineAuthority);
  const before = h.calls.length;
  // Only the authority is injected: the installation, the app's context and the DM question are the defaults.
  const access = await resolveRoutineRuntimeAccess(run, routine, env, { authority });
  assert.deepEqual(access.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1'], "the app's token only opened its DM with the Owner");
}));

test("a click under the app Agent's scheduled post comes in through the app's own ingress and is the Agent's live turn", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const agent = await h.stores.config.getAgent('agent_support');
  const routine: RoutineDefinition = {
    id: 'routine_own_channel', workspaceId: TEAM, channelId: 'C1', creatorUserId: 'U1', destination: { kind: 'channel', channelId: 'C1' },
    name: 'Refund queue', description: '', taskText: 'Report the refund queue and ask before escalating.', triggerKind: 'schedule',
    scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
    timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
    state: 'active', version: 1, nextRunAt: 1, lastScheduledAt: null, lastFinishedAt: null,
    consecutiveFailures: 0, lastChangeKeyHash: null, projectedDailyStarts: 24,
    reservationWindows: [{ windowStart: 1, count: 1 }], createdAt: 1, createdBy: 'U1',
    updatedAt: 1, updatedBy: 'U1', pausedAt: null, pausedBy: null, pausedReason: null,
    disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
  };
  const run = {
    id: 'rrun_own_channel', routineId: routine.id, status: 'running', scheduledFor: Date.now(),
    revision: { name: routine.name, description: '', taskText: routine.taskText, triggerKind: 'schedule',
      scheduleInput: routine.scheduleInput, scheduleJson: routine.scheduleJson, timezone: 'UTC', outputPolicy: 'post',
      authorityMode: routine.authorityMode },
  } as unknown as RoutineRun;
  const authority = async (): Promise<ResolvedRoutineAuthority> => ({
    reference: {
      scheduleId: routine.id, agentId: agent.id, workspaceId: TEAM, channelId: 'C1', destinationKind: 'channel',
      destinationBindingDigest: null, createdByMembershipId: h.ownerMembershipId, runsAsMembershipId: h.ownerMembershipId,
      authorityReceiptId: 'receipt_owner', requiredConnectionAccountIds: [], state: 'active',
      revision: 1, createdAt: 1, updatedAt: 1,
    },
    agent,
    agentGrants: [{
      workspaceId: TEAM, channelId: 'C1', agentId: agent.id, status: 'active', createdByMembershipId: h.ownerMembershipId,
      channelLabel: 'team', channelIsPrivate: false, createdAt: 1, updatedAt: 1,
    }],
    assignment: {
      workspaceId: TEAM, channelId: 'C1', agentId: agent.id, agent,
      model: 'local-stub/agent-app', modelAttribution: { source: 'pinned', providerId: 'local-stub' },
    },
    actorSlackUserId: 'U1',
    actorRole: 'member',
    effectiveConnections: [],
  } as unknown as ResolvedRoutineAuthority);
  const access = await resolveRoutineRuntimeAccess(run, routine, env, { authority });
  assert.deepEqual(access.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  const question = routineResultComponents({
    [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [{ kind: 'question', question: { question: 'Escalate the oldest refund?', options: [{ label: 'Escalate' }, { label: 'Wait a day' }] } }],
  })!;
  const store = {
    claimDelivery: async () => 'claimed', recordDelivery: async () => run, listReportDateDeliveries: async () => [],
  } as unknown as RoutineStore;
  const before = h.calls.length;
  const posted = await deliverRoutineResult({
    store, run, routine, access, message: 'Refund queue: 14 open.', changeKeyHash: null,
    threadRecord: h.stores.config, components: { value: question, state: () => h.stores.slackState },
  });
  assert.ok(posted);
  const posts = h.calls.slice(before).filter((call) => call.method === 'chat.postMessage');
  assert.deepEqual(posts.map((call) => [call.token, call.body.get('thread_ts') ?? undefined]), [[AGENT_BOT, undefined], [AGENT_BOT, posted.messageTs]],
    "the app's bot posts the result, then the question in its thread");
  const surfaceId = uiSurfaceId('occurrence:rrun_own_channel', INTERACTIVE_SURFACE_SLOT);
  const cardTs = (await h.stores.slackState.executeUiSurface!({ kind: 'get_surface', id: surfaceId }) as { surface?: UiSurfaceRecord }).surface?.messageTs;
  assert.ok(cardTs);

  h.calls.length = 0;
  const clicked = await h.deliver('interactions', {
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
    container: { type: 'message', channel_id: 'C1', message_ts: cardTs, is_ephemeral: false },
    channel: { id: 'C1' }, message: { ts: cardTs, thread_ts: posted.messageTs },
    actions: [{ type: 'button', action_id: uiActionId('ui', 'question', 0), block_id: uiBlockId('ui', surfaceId, 1), value: uiValue(surfaceId, 0), action_ts: '1900004000.000900' }],
  });
  assert.equal(clicked.status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.threadTs === posted.messageTs);
  assert.ok(job, 'the click became a turn');
  assert.equal(job.assignment.agentId, 'agent_support');
  assert.equal(job.turn.userId, 'U1');
  assert.deepEqual(job.turn.uiResponse, { surfaceId, namespace: 'ui', kind: 'question', choice: 0, values: ['0'] });
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER }, "the turn answers as the app's bot");
  assert.ok(h.calls.length > 0);
  assert.ok(h.calls.every((call) => call.token === AGENT_BOT), "the click is handled with the Agent's own bot");
}));

/** A person's message in `channel` as each bot hears it; `G…` is a group DM, `thread` a reply under that root. */
function messageIn(channel: string, ts: string, text: string, thread?: string) {
  const now = Math.floor(Date.now() / 1_000);
  const heard = (type: 'message' | 'app_mention', appId: string, botUserId: string) => ({
    type: 'event_callback', event_id: `Ev${type}${channel}${ts}`, event_time: now, team_id: TEAM, api_app_id: appId,
    authorizations: [{ team_id: TEAM, user_id: botUserId, is_bot: true, is_enterprise_install: false }],
    event: {
      type, channel, user: 'U1', text, ts, event_ts: ts,
      ...(type === 'message' ? { channel_type: channel.startsWith('G') ? 'mpim' : 'channel' } : {}),
      ...(thread ? { thread_ts: thread } : {}),
    },
  });
  return { chickpea: heard('message', MAIN_APP.appId, 'UBOT'), app: heard('app_mention', AGENT_APP, AGENT_BOT_USER) };
}

/** Every queued turn on one message, as [its Agent, the speaker its admission chose]. */
async function answersTo(h: Harness, ts: string): Promise<Array<[string, unknown]>> {
  return (await h.stores.slackState.listPendingTurns!())
    .filter((job) => job.turn.messageTs === ts)
    .map((job) => [job.assignment.agentId, job.turn.speaker]);
}

const SUPPORT_THROUGH_CHICKPEA = ['agent_support', { kind: 'chickpea_as_agent' }];
const SUPPORT_AS_ITS_BOT = ['agent_support', { kind: 'own_bot', botUserId: AGENT_BOT_USER }];

test("a mention of the app Agent's bot where both bots are in the Channel is answered once, by the app's own delivery, as its bot", async (t) => withHarness(t, async (h) => {
  for (const [ts, first] of [['1900004000.000100', 'chickpea'], ['1900004000.000200', 'app']] as const) {
    const message = messageIn('C1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`);
    for (const ingress of first === 'app' ? ['app', 'chickpea'] : ['chickpea', 'app']) {
      if (ingress === 'chickpea') {
        assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
        if (first === 'chickpea') assert.deepEqual(await answersTo(h, ts), [], "Chickpea's delivery leaves it to the app, which can answer here");
      } else {
        assert.equal((await h.deliver('events', message.app)).status, 200);
      }
    }
    assert.deepEqual(await answersTo(h, ts), [SUPPORT_AS_ITS_BOT], `${first} heard first: one answer, from Support's own bot`);
  }
}));

test("a mention of the app Agent's bot in a Channel its bot is not in is routed by Chickpea, once, as the Agent", async (t) => withHarness(t, async (h) => {
  const root = '1900004100.000100';
  const message = messageIn('C1', root, `<@${AGENT_BOT_USER}> where do refunds go?`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.deepEqual(await answersTo(h, root), [SUPPORT_THROUGH_CHICKPEA], 'a root message naming only the bot is a turn of its Agent');
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_support');
  const [job] = (await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === root);
  assert.deepEqual(sender(await postAsRun(h, job!)), AS_SUPPORT, "Chickpea's bot posts under Support's name and picture");
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.deepEqual(await answersTo(h, root), [SUPPORT_THROUGH_CHICKPEA], "Slack's retry adds nothing");

  const reply = '1900004200.000200';
  assert.equal((await h.deliverToChickpea(messageIn('C1', reply, `<@${AGENT_BOT_USER}> and this one?`, '1900004200.000100').chickpea)).status, 200);
  assert.deepEqual(await answersTo(h, reply), [SUPPORT_THROUGH_CHICKPEA], 'so is a mention in a thread no Agent owns yet');
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT && call.method === 'conversations.info').length, 1,
    "the app's bot is asked once whether it is in the Channel, and the answer is reused");
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("a mention of the app Agent's bot is routed by Chickpea when the app is not live, or its token cannot be read, though its bot is in the Channel", async (t) => withHarness(t, async (h) => {
  const app = { appId: AGENT_APP, clientId: '1.client' };
  const states: Array<[string, () => Promise<void>]> = [
    ['needing attention', () => setSupportApp(h, {
      state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app, botUserId: AGENT_BOT_USER,
    })],
    ['live with a token that cannot be opened', async () => {
      await setSupportApp(h, { state: 'active', at: h.installedAt, app, icon: 'agent_avatar', botUserId: AGENT_BOT_USER, installedAt: h.installedAt, installedBy: 'U1' });
      const stored = await readAppSecrets(h.secrets(), AGENT_APP);
      assert.ok(stored);
      await writeAppSecrets({ ...h.secrets(), keyring: generateCredentialKeyring('key_lost') }, AGENT_APP, 'agent_support', stored.secrets, stored.revision);
    }],
  ];
  for (const [index, [name, put]] of states.entries()) {
    await put();
    const ts = `190000430${index}.000100`;
    assert.equal((await h.deliverToChickpea(messageIn('C1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`).chickpea)).status, 200);
    assert.deepEqual(await answersTo(h, ts), [SUPPORT_THROUGH_CHICKPEA], name);
  }
}));

/** Slack calls rate-limited for now, keyed `<method> <token>`; a test lifts the limit by emptying it. */
const appReadLimited: string[] = [];

test("a mention of the app Agent's bot is routed by Chickpea while Slack rate-limits the app bot's membership read, and answered once", async (t) => withHarness(t, async (h) => {
  const ts = '1900004350.000100';
  const message = messageIn('C1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`);
  appReadLimited.push(`conversations.info ${AGENT_BOT}`);
  t.after(() => { appReadLimited.length = 0; });
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.deepEqual(await answersTo(h, ts), [SUPPORT_THROUGH_CHICKPEA], 'a read that failed counts as the app being unable to answer here');
  const [job] = (await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === ts);
  assert.deepEqual(sender(await postAsRun(h, job!)), AS_SUPPORT, "Chickpea's bot posts under Support's name and picture");

  appReadLimited.length = 0;
  t.mock.method(console, 'info', () => undefined);
  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.deepEqual(await answersTo(h, ts), [SUPPORT_THROUGH_CHICKPEA], "the app's own delivery of the same message adds no second answer");
}, { rateLimited: appReadLimited }));

test('a mention both deliveries route, the app having become able to answer between them, is answered once', async (t) => withHarness(t, async (h) => {
  const ts = '1900004400.000100';
  const message = messageIn('C1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  await fetch('https://slack.com/api/conversations.join', {
    method: 'POST', headers: { authorization: `Bearer ${AGENT_BOT}` }, body: new URLSearchParams({ channel: 'C1' }),
  });
  clearAdmissionMembershipsForTests();
  t.mock.method(console, 'info', () => undefined);
  assert.equal((await h.deliver('events', message.app)).status, 200);
  assert.deepEqual(await answersTo(h, ts), [SUPPORT_THROUGH_CHICKPEA], "the message's claim keeps one answer");
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("a mention of the app Agent's bot in a group DM both bots are in is answered once, through Chickpea's delivery, as the app's bot", async (t) => withHarness(t, async (h) => {
  for (const [ts, first] of [['1900004500.000100', 'chickpea'], ['1900004500.000200', 'app']] as const) {
    const message = messageIn('G1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`);
    for (const ingress of first === 'app' ? ['app', 'chickpea'] : ['chickpea', 'app']) {
      if (ingress === 'chickpea') {
        assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
      } else {
        assert.equal((await h.deliver('events', message.app)).status, 200);
        if (first === 'app') assert.deepEqual(await answersTo(h, ts), [], "Chickpea's bot is in the group DM, so the app's own delivery leaves it to Chickpea's");
      }
    }
    assert.deepEqual(await answersTo(h, ts), [SUPPORT_AS_ITS_BOT], `${first} heard first: one answer, from Support's own bot`);
    const [job] = (await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === ts);
    assert.deepEqual(sender(await postAsRun(h, job!)), OWN_BOT);
  }
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("a mention of the app Agent's bot in a group DM only Chickpea's bot is in is routed by Chickpea and answered under the Agent's name", async (t) => withHarness(t, async (h) => {
  const ts = '1900004550.000100';
  assert.equal((await h.deliverToChickpea(messageIn('G1', ts, `<@${AGENT_BOT_USER}> where do refunds go?`).chickpea)).status, 200);
  assert.deepEqual(await answersTo(h, ts), [SUPPORT_THROUGH_CHICKPEA]);
  const [job] = (await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === ts);
  assert.deepEqual(sender(await postAsRun(h, job!)), AS_SUPPORT);
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [AGENT_BOT]: ['G1'] } }));

test("a mention of the app Agent's bot in a group DM neither bot is in produces nothing", async (t) => withHarness(t, async (h) => {
  const ts = '1900004600.000100';
  const message = messageIn('G2', ts, `<@${AGENT_BOT_USER}> where do refunds go?`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.equal((await h.deliver('events', message.app, { settle: true })).status, 200);
  assert.deepEqual(await answersTo(h, ts), [], 'no turn');
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), [], 'and nothing is posted');
}, { notMemberOf: { [MAIN_BOT]: ['G2'], [AGENT_BOT]: ['G2'] } }));

/** A Finance thread in #C1, and the reply under its root that Slack keeps. */
async function financeThread(h: Harness, root: string): Promise<void> {
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
}

/** An event as the app's own delivery would hear it, were it ever subscribed to it. */
function heardByApp(event: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1_000);
  return {
    type: 'event_callback', event_id: `EvApp${String(event.ts ?? event.event_ts)}`, event_time: now, team_id: TEAM, api_app_id: AGENT_APP,
    authorizations: [{ team_id: TEAM, user_id: AGENT_BOT_USER, is_bot: true, is_enterprise_install: false }],
    event: { channel: 'C1', channel_type: 'channel', user: 'U1', ...event },
  };
}

test("the app's delivery selects its Agent only for its own mention, its DM, or a Stop press on its own bot's run: any other event it delivers starts nothing", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const root = '1900004700.000100';
  await financeThread(h, root);
  const reply = '1900004700.000200';
  assert.equal((await h.deliver('events', heardByApp({ type: 'message', text: 'and the refunds?', ts: reply, event_ts: reply, thread_ts: root }))).status, 200);
  assert.deepEqual(await answersTo(h, reply), [], "a Channel message, which the app does not subscribe to, is nobody's");
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_finance', 'and Finance keeps the thread');

  const groupRoot = '1900004800.000100';
  assert.equal((await h.deliver('events', heardByApp({ type: 'message', text: '<!subteam^SFINANCE|@finance> refunds?', ts: groupRoot, event_ts: groupRoot }))).status, 200);
  assert.deepEqual(await answersTo(h, groupRoot), [], "even one naming Finance's group");

  const reacted = '1900004700.000300';
  assert.equal((await h.deliver('events', heardByApp({
    type: 'reaction_added', reaction: 'eyes', event_ts: reacted, item: { type: 'message', channel: 'C1', ts: root },
  }))).status, 200);
  assert.deepEqual(await answersTo(h, reacted), [], 'nor is a reaction');
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_finance');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['not_subscribed', 'not_subscribed', 'not_subscribed'],
    'none of them is read from Slack');
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT && call.method.startsWith('conversations.')), []);

  const financeRun = await admitChannelTurnOf(h, 'agent_finance', root, '1900004700.000250');
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900004700.000400'), { settle: true })).status, 200);
  assert.equal(await stopOf(h, financeRun), undefined, "a press in Finance's thread stops nobody");
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_finance');
}, { replies: [{ ts: '1900004700.000100', thread_ts: '1900004700.000100', user: 'U1', text: 'What did we refund?' }] }));

const CHICKPEA_JOINED = 'Chickpea joined too, so replies in my threads reach me without a mention.';

test("a person's Slack Add of the Agent's bot to a public Channel brings Chickpea's bot too, and the welcome says so", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', joinEvent())).status, 200);
  assert.deepEqual((await h.stores.config.listAgentChannelGrants(TEAM, 'C2')).map(({ agentId, status }) => [agentId, status]), [['agent_support', 'active']]);
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.join').map((call) => [call.token, call.body.get('channel')]),
    [[MAIN_BOT, 'C2']], "Chickpea's bot joins with its own token");
  assert.deepEqual(slackPosts(h, 'chat.postMessage').map((body) => [body.get('channel'), body.get('text')]),
    [['C2', `${SUPPORT_WELCOME}. ${CHICKPEA_JOINED}`]]);
}, { notMemberOf: { [MAIN_BOT]: ['C2'] } }));

test("the same Slack Add by someone who may not add the Agent grants nothing, and Chickpea's bot stays out", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', joinEvent({ inviter: 'U2' }))).status, 200);
  assert.deepEqual(await h.stores.config.listAgentChannelGrants(TEAM, 'C2'), []);
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.join'), []);
}, { notMemberOf: { [MAIN_BOT]: ['C2'] } }));

test("a Slack Add of the Agent's bot to a private Channel grants it, and Chickpea's bot stays out", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliver('events', joinEvent())).status, 200);
  assert.deepEqual((await h.stores.config.listAgentChannelGrants(TEAM, 'C2')).map(({ status }) => status), ['active']);
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.join'), []);
  assert.equal(slackPosts(h, 'chat.postMessage').some((body) => body.get('text')?.includes(CHICKPEA_JOINED)), false);
}, { privateChannels: ['C2'], notMemberOf: { [MAIN_BOT]: ['C2'] } }));

test("without the port no app answers, so a reply naming its bot in Finance's thread is Finance's, and the app's token is never used", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  const root = '1900004900.000100';
  await financeThread(h, root);
  const reply = '1900004900.000200';
  assert.equal((await h.deliverToChickpea(messageIn('C1', reply, `<@${AGENT_BOT_USER}> and the refunds?`, root).chickpea)).status, 200);
  assert.deepEqual((await answersTo(h, reply)).map(([agentId]) => agentId), ['agent_finance']);
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT), []);
}));

const SETUP_NOTE = 'Chickpea note, not typed by Owner: Owner saved the key for Tasks on its setup page.';

function setupWake(channelId: string, threadTs: string, setupOperationId: string, agentId = 'agent_support') {
  return {
    setupOperationId, workspaceId: TEAM, channelId, threadTs, notice: '✅ Tasks is now connected to Support.',
    wake: { agentId, slackUserId: 'U1', conversationKind: 'im' as const, note: SETUP_NOTE },
  };
}

/** The calls an Agent app's token made that a DM place needed: reading a DM, or opening one. */
function dmQuestions(h: Harness, token: string, from = 0): string[] {
  return h.calls.slice(from).filter((call) => call.token === token &&
    ((call.method === 'conversations.info' && call.body.get('channel')?.startsWith('D')) || call.method === 'conversations.open'))
    .map((call) => `${call.method} ${call.body.get('channel') ?? call.body.get('users')}`);
}

// Mutation proof: asking the app whose DM a web conversation is opens the person's real Slack DM on the app's token.
test("a turn Chickpea built in a web conversation asks no app whose DM it is; one in a Slack DM still does", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const presence = (await h.stores.config.getAgent('agent_support')).slackPresence;
  const built = (channelId: string) => {
    const turn: NormalizedSlackTurn = {
      workspaceId: TEAM, channelId, channelType: 'im', eventId: `Ev${channelId}`, text: 'carry on', userId: 'U1',
      messageTs: '1900004400.000100', threadTs: '1900004400.000100', source: 'dm_message', contextMode: 'thread',
    };
    return admissionSpeaker({ turn, agentId: 'agent_support', presence, hearing: { botUserId: 'UBOT', agentApp: false, byHost: true }, env })
      .then((speaker) => ({ speaker, dmBotUserId: turn.dmBotUserId }));
  };
  const before = h.calls.length;
  assert.deepEqual(await built(mintWebConversationId()), { speaker: { kind: 'chickpea_as_agent' }, dmBotUserId: undefined });
  assert.deepEqual(h.calls.slice(before).map(({ method }) => method), [], 'nothing leaves for Slack');
  assert.deepEqual(await built('D1'), { speaker: SUPPORT_BOT, dmBotUserId: AGENT_BOT_USER });
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1']);
}));

// Mutation proof: a host post into a web conversation asking the app whose DM it is, on the app's token.
test("a host post into a web conversation asks no app whose DM it is; one into a Slack DM still does", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const presence = (await h.stores.config.getAgent('agent_support')).slackPresence;
  const post = (channelId: string) => hostPostSpeaker({ env, agentId: 'agent_support', presence, channelId, userId: 'U1' });
  const before = h.calls.length;
  assert.deepEqual(await post(mintWebConversationId()), await post(mintWebConversationId()));
  assert.deepEqual(h.calls.slice(before).map(({ method }) => method), [], 'nothing leaves for Slack');
  await post('D1');
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1']);
}));

test("a setup's wake in the app Agent's own DM is that app's DM, and its reply posts as the app's bot", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const asked = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1');
  assert.ok(asked);
  assert.equal(await admitSetupWake(setupWake('D1', asked.turn.threadTs, 'setup_tasks'), env, { stores: h.stores }), 'queued');
  const woken = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId('D1', 'setup_tasks'));
  assert.ok(woken, 'the wake is queued in the thread it asked from');
  assert.equal(woken.turn.dmBotUserId, AGENT_BOT_USER, "the app's DM with the Owner is this one, so it is the app's own");
  assert.deepEqual(woken.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(sender(await postAsRun(h, woken)), OWN_BOT);
  assert.deepEqual(dmQuestions(h, AGENT_BOT), ['conversations.open U1'], "the app's token only opened its DM with the Owner");
}));

test("an approval typed at the top of a DM wakes the Agent reading the DM's history, where the proposing message is", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const asked = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1');
  assert.ok(asked);
  const approval = { ...setupWake('D1', asked.turn.threadTs, 'changeset_tasks.approved'), startedBy: 'approval' as const };
  assert.equal(await admitSetupWake({ ...approval, contextMode: 'dm_history' }, env, { stores: h.stores }), 'queued');
  const woken = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId('D1', 'changeset_tasks.approved'));
  assert.ok(woken);
  assert.equal(woken.turn.contextMode, 'dm_history', 'it reads the DM as the top-level approval did');
  assert.equal(woken.turn.setupWake?.startedBy, 'approval');
  assert.equal(await admitSetupWake({ ...approval, setupOperationId: 'changeset_other.approved' }, env, { stores: h.stores }), 'queued');
  const inThread = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId('D1', 'changeset_other.approved'));
  assert.equal(inThread?.turn.contextMode, 'thread', 'an approval typed in the thread reads that thread');
}));

test("a setup's wake in Chickpea's DM posts through Chickpea under the Agent's name, and the app's token never reads the DM", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const inChickpeaDm = await admitSupportTurn(h, CHICKPEA_DM, '1900003800.000100', '1900003800.000200');
  const before = h.calls.length;
  assert.equal(await admitSetupWake(setupWake(CHICKPEA_DM, inChickpeaDm.turn.threadTs, 'setup_other'), env, { stores: h.stores }), 'queued');
  const throughChickpea = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId(CHICKPEA_DM, 'setup_other'));
  assert.ok(throughChickpea);
  assert.equal(throughChickpea.turn.dmBotUserId, undefined, "the app's DM with the Owner is another one");
  assert.deepEqual(throughChickpea.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(sender(await postAsRun(h, throughChickpea)), AS_SUPPORT);
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1']);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("a setup's wake whose DM Slack does not place is retried, and is never queued on a guessed bot", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const inChickpeaDm = await admitSupportTurn(h, CHICKPEA_DM, '1900003850.000100', '1900003850.000200');
  const before = h.calls.length;
  const error = t.mock.method(console, 'error', () => undefined);
  assert.equal(await admitSetupWake(setupWake(CHICKPEA_DM, inChickpeaDm.turn.threadTs, 'setup_limited'), env, { stores: h.stores }), 'refused',
    'a wake not admitted is refused, so its setup posts the notice instead');
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1', 'conversations.open U1', 'conversations.open U1'],
    'each admission attempt asks Slack again; a failed answer is not kept');
  assert.equal((await h.stores.slackState.turnJobView!(setupWakeTurnJobId(CHICKPEA_DM, 'setup_limited')))?.status ?? 'missing', 'missing');
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method.startsWith('chat.')), [], 'nothing posts on either bot');
  assert.ok(error.mock.calls.some(({ arguments: [line] }) => String(line).includes('agent turn was not admitted')));
}, { rateLimited: [`conversations.open ${AGENT_BOT}`] }));

test("a user-group Agent's setup wake in Chickpea's DM asks Slack nothing about the DM", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const root = '1900003870.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
  assert.equal((await h.deliverToChickpea(chickpeaDmReply(root, '1900003870.000200'))).status, 200);
  const before = h.calls.length;
  assert.equal(await admitSetupWake(setupWake(CHICKPEA_DM, root, 'setup_finance', 'agent_finance'), env, { stores: h.stores }), 'queued');
  const woken = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId(CHICKPEA_DM, 'setup_finance'));
  assert.deepEqual(woken?.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method === 'conversations.open' || call.token !== MAIN_BOT)
    .map((call) => `${call.method} ${call.token}`), [], "only Chickpea's own admission reads run, and no DM is opened");
}));

/** Finance gets its own live app too, so Support and Finance are teammates with an app each. */
async function giveFinanceApp(h: Harness): Promise<void> {
  const finance = await h.stores.config.getAgent('agent_finance');
  await h.stores.config.updateAgent(finance.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'finance', normalizedHandle: 'finance', desiredState: 'active', health: 'healthy',
      avatar: finance.slackPresence!.avatar, released: { userGroupId: 'SFINANCE' },
      app: {
        state: 'active', at: h.installedAt, app: { appId: FINANCE_APP, clientId: '2.client' }, icon: 'agent_avatar',
        botUserId: FINANCE_BOT_USER, installedAt: h.installedAt, installedBy: 'U1',
      },
    },
  }, finance.revision);
  await writeAppSecrets(h.secrets(), FINANCE_APP, finance.id, { clientSecret: 'client-secret-2', signingSecret: 'signing-2', botToken: FINANCE_BOT }, null);
}

test("a teammate with its own app, asked inside another Agent's own DM, never gets its own app's token for that DM", async (t) => withHarness(t, async (h) => {
  await giveFinanceApp(h);
  const env = withHostedSlackApp(h.base, MAIN_APP);
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const asking = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1' && job.assignment.agentId === 'agent_support');
  assert.ok(asking);
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'D1', threadTs: asking.turn.threadTs, agentId: 'agent_support', agentGeneration: 1 });
  // In a DM only an Agent that has answered in the thread can be asked there.
  await recordDeliveredSlackAgentMessage(
    h.stores.config,
    { workspaceId: TEAM, channelId: 'D1', threadTs: asking.turn.threadTs } as NormalizedSlackTurn,
    { runtimeContract: 'chickpea-v1', agentId: 'agent_finance' },
    { messageTs: '1900003900.000100', text: 'Q2 revenue was 1.1M.' },
  );
  // As a runner from before the host refused asks in an app's DM hands one over: without the DM's bot.
  const { dmBotUserId: _heardBy, ...handedOver } = asking.turn;
  await processSlackAgentAsks({
    turn: handedOver, fromAgentId: 'agent_support', fromThreadOwner: true,
    deliveries: [{ messageTs: '1900003900.000200', text: `Let me check. <@${FINANCE_BOT_USER}> what was Q3 revenue?` }],
  }, env, { stores: h.stores });
  const asked = await pendingTurn(h.stores, (job) => job.assignment.agentId === 'agent_finance');
  assert.ok(asked, 'Finance is asked in the thread');
  assert.equal(asked.turn.dmBotUserId, AGENT_BOT_USER, "the asking run's speaker places the ask in Support's DM");
  assert.deepEqual(asked.turn.speaker, { kind: 'unavailable', reason: 'no_bot_can_post' }, "Support's DM is not Finance's own");
  await postAsRun(h, asked).catch(() => undefined);
  assert.deepEqual(h.calls.filter((call) => call.token === FINANCE_BOT), [], "Finance's token is never used");
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.') && call.token !== AGENT_BOT), [], 'and nothing posts in the DM for Finance');
}));

test("a mention the app's own bot heard in a group DM it is in and Chickpea's bot is not answers as that bot, with no persona", async (t) => withHarness(t, async (h) => {
  const now = Math.floor(Date.now() / 1_000);
  const ts = `${now}.000300`;
  assert.equal((await h.deliver('events', dmEvent({ event_id: `EvMpim${now}` }, {
    type: 'app_mention', channel: 'G1', channel_type: 'mpim', text: `<@${AGENT_BOT_USER}> hello`, ts, event_ts: ts,
  }))).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.channelId === 'G1');
  assert.ok(job, 'the mention is a turn of Support');
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(confirmations(h, ts), [['conversations.history', AGENT_BOT]], "read back once, on the app's own token");
  assert.deepEqual(sender(await postAsRun(h, job)), OWN_BOT);
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [MAIN_BOT]: ['G1'] } }));

test("a group DM mention through an app granted no group DM history is refused for the scope it lacks, and starts nothing", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const now = Math.floor(Date.now() / 1_000);
  const ts = `${now}.000310`;
  assert.equal((await h.deliver('events', dmEvent({ event_id: `EvMpimOld${now}` }, {
    type: 'app_mention', channel: 'G1', channel_type: 'mpim', text: `<@${AGENT_BOT_USER}> hello`, ts, event_ts: ts,
  }), { settle: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (pending) => pending.turn.channelId === 'G1'), undefined, 'no turn');
  assert.deepEqual(notConfirmed(warn), [{ component: 'agent_apps', event: 'delivery_not_confirmed', appId: AGENT_APP, reason: 'missing_scope' }]);
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), [], 'and nothing is posted');
}, {
  notMemberOf: { [MAIN_BOT]: ['G1'] },
  grantedScopes: { [AGENT_BOT]: AGENT_APP_BOT_SCOPES.filter((scope) => scope !== 'mpim:history') },
}));

/** Admits one turn of `agentId` in the #C1 thread `root`, heard by Chickpea's app, and returns it. */
async function admitChannelTurnOf(h: Harness, agentId: string, root: string, ts: string): Promise<PendingTurnJob> {
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId, agentGeneration: 1 });
  assert.equal((await h.deliverToChickpea(channelThreadReply(root, ts))).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
  assert.ok(job, `the reply is a turn of ${agentId}`);
  assert.equal(job.assignment.agentId, agentId);
  return job;
}

test("Chickpea's bot whose membership admission could not verify answers as the Agent, for user-group and app Agents alike, and the run's access check decides", async (t) => withHarness(t, async (h) => {
  const finance = await admitChannelTurnOf(h, 'agent_finance', '1900004000.000100', '1900004000.000200');
  assert.equal(finance.turn.channelMembership, undefined, 'a Channel shared from another workspace is not verified at admission');
  assert.deepEqual(finance.turn.speaker, { kind: 'chickpea_as_agent' }, 'a user-group Agent, as before this change');
  const support = await admitChannelTurnOf(h, 'agent_support', '1900004100.000100', '1900004100.000200');
  assert.deepEqual(support.turn.speaker, { kind: 'chickpea_as_agent' }, "an app Agent whose bot is not there, through Chickpea's bot");
}, { sharedFrom: ['C1'], notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("a failed read of the run's turn row fails its reading tool and its card redraw, and never switches to the app's bot", async (t) => withHarness(t, async (h) => {
  const job = await admitSupportTurn(h, CHICKPEA_DM, '1900004200.000100', '1900004200.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  const state = h.stores.slackState as { turnJobView: (id: string) => Promise<unknown> };
  const turnJobView = state.turnJobView;
  state.turnJobView = async () => { throw new Error('state store unreachable'); };
  t.after(() => { state.turnJobView = turnJobView; });
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const before = h.calls.length;
  const service = await slackReadingService({ agentId: 'agent_support', actorMembershipId: h.ownerMembershipId }, messagePrincipal({
    agentId: 'agent_support', workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: job.turn.threadTs, conversationKind: 'im',
    slackUserId: 'U1', eventId: job.turn.eventId, messageTs: job.turn.messageTs, turnJobId: job.id,
  }), env).catch((error: unknown) => error);
  assert.ok(service instanceof SlackReadError && service.code === 'unavailable', 'the reading tool says it cannot read now');
  const spec = validatePresentCards({ caption: 'Refunds', cards: [{ title: 'Order 1', actions: [{ label: 'Refund' }] }] });
  const now = Date.now();
  const surface: UiSurfaceRecord = {
    id: displaySurfaceId(job.id, 0), namespace: 'ui', workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: job.turn.threadTs,
    conversationThreadTs: job.turn.threadTs, conversationKind: 'im', agentId: 'agent_support', turnJobId: job.id, requesterUserId: 'U1',
    spec: { kind: 'cards', cards: spec }, status: 'open', messageTs: '1900004200.000900', createdAt: now, updatedAt: now, expiresAt: now + 60_000,
  };
  await assert.rejects(() => redrawCardSetAsAgent(env, runOf(job), surface), /state store unreachable/);
  assert.deepEqual(h.calls.slice(before).filter((call) => call.token === AGENT_BOT), [], "the app's token is never tried");
}));

test("a card whose run has finished is redrawn with this run's bot: the same bot edits it, another bot is refused by Slack", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const spec = validatePresentCards({ caption: 'Refunds', cards: [{ title: 'Order 1', actions: [{ label: 'Refund' }, { label: 'Skip' }] }] });
  /** The card `posting`'s run posted with `token`, then that run finishes. */
  const finishedCard = async (posting: PendingTurnJob, token: string): Promise<UiSurfaceRecord> => {
    const id = displaySurfaceId(posting.id, 0);
    const blocks = renderCards(spec, id).blocks;
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: new URLSearchParams({ channel: 'C1', thread_ts: posting.turn.threadTs, text: 'Refunds', blocks: JSON.stringify(blocks) }),
    });
    const { ts } = await response.json() as { ts: string };
    await h.stores.slackState.markTurnDelivered!(posting.id);
    const now = Date.now();
    return {
      id, namespace: 'ui', workspaceId: TEAM, channelId: 'C1', threadTs: posting.turn.threadTs, conversationThreadTs: posting.turn.threadTs,
      conversationKind: 'channel', agentId: 'agent_support', turnJobId: posting.id, requesterUserId: 'U1', spec: { kind: 'cards', cards: spec },
      status: 'open', messageTs: ts, createdAt: now, updatedAt: now, expiresAt: now + 60_000, answerMessage: { ts, text: 'Refunds', blocks },
    };
  };
  const redraw = async (surface: UiSurfaceRecord, from: PendingTurnJob | SlackRunPrincipal) => {
    const before = h.calls.length;
    const redrawn = await redrawCardSetAsAgent(env, 'origin' in from ? from : runOf(from), surface);
    return [redrawn, h.calls.slice(before).filter((call) => call.method === 'chat.update').map((call) => call.token)] as const;
  };
  const root = '1900004300.000100';
  const throughChickpea = await admitSupportTurn(h, 'C1', root, '1900004300.000200');
  assert.deepEqual(throughChickpea.turn.speaker, { kind: 'chickpea_as_agent' });
  const chickpeaCard = await finishedCard(throughChickpea, MAIN_BOT);
  const sameBot = await admitSupportTurn(h, 'C1', root, '1900004300.000300');
  assert.deepEqual(await redraw(chickpeaCard, sameBot), [true, [MAIN_BOT]], "this run's bot posted it, so the edit lands");

  // Support's bot joins #C1 before the next turn, so that turn answers as the app's bot.
  await fetch('https://slack.com/api/conversations.join', {
    method: 'POST', headers: { authorization: `Bearer ${AGENT_BOT}` }, body: new URLSearchParams({ channel: 'C1' }),
  });
  clearAdmissionMembershipsForTests();
  const ownBot = await admitSupportTurn(h, 'C1', root, '1900004300.000400');
  assert.deepEqual(ownBot.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(await redraw(chickpeaCard, ownBot), [false, [AGENT_BOT]],
    "the other bot tries the edit, Slack refuses it, and the card stays as it was");

  // A scheduled run has no turn job: it edits as the bot its occurrence speaks as. The card is an
  // earlier occurrence's, posted as the app's bot, so no stored speaker answers for it either.
  const scheduled = (speaker: SlackSchedulePrincipal['speaker']): SlackSchedulePrincipal => ({
    origin: 'schedule', agentId: 'agent_support', workspaceId: TEAM, channelId: 'C1', conversationKind: 'channel',
    slackUserId: 'U1', runKey: 'occurrence:rrun_today', thread: root, watermark: '1900004300.000500',
    speaker, dueTs: '1900004300.000500', startedWithoutPerson: true,
  });
  const earlier = { ...ownBot, id: 'occurrence:rrun_earlier' } as PendingTurnJob;
  const appCard = await finishedCard(earlier, AGENT_BOT);
  assert.deepEqual(await redraw(appCard, scheduled({ kind: 'own_bot', botUserId: AGENT_BOT_USER })), [true, [AGENT_BOT]],
    "a scheduled run speaking as the app's bot edits the app's card");
  assert.deepEqual(await redraw(appCard, scheduled({ kind: 'chickpea_as_agent' })), [false, [MAIN_BOT]],
    "a scheduled run speaking as Chickpea's bot edits as Chickpea's bot, which Slack refuses on the app's card");
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("a turn Chickpea builds in a Channel its bot is not in answers as the app's bot when that bot is there, and has no speaker when neither is", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const root = '1900004400.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  const wake = async (setupOperationId: string) => {
    const request = { ...setupWake('C1', root, setupOperationId), wake: { ...setupWake('C1', root, setupOperationId).wake, conversationKind: 'channel' as const } };
    assert.equal(await admitSetupWake(request, env, { stores: h.stores }), 'queued');
    const job = await pendingTurn(h.stores, (pending) => pending.id === setupWakeTurnJobId('C1', setupOperationId));
    assert.ok(job);
    return job;
  };
  assert.deepEqual((await wake('setup_neither')).turn.speaker, { kind: 'unavailable', reason: 'no_bot_can_post' },
    "Slack said Chickpea's bot is not in the Channel, and the app's bot is not either");
  await fetch('https://slack.com/api/conversations.join', {
    method: 'POST', headers: { authorization: `Bearer ${AGENT_BOT}` }, body: new URLSearchParams({ channel: 'C1' }),
  });
  clearAdmissionMembershipsForTests();
  const own = await wake('setup_app_bot');
  assert.deepEqual(own.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(sender(await postAsRun(h, own)), OWN_BOT);
}, { notMemberOf: { [MAIN_BOT]: ['C1'], [AGENT_BOT]: ['C1'] } }));

/** `job` ran, and its Agent's answer is recorded in its thread as its run's delivery records it. */
async function answered(h: Harness, job: PendingTurnJob, ts: string): Promise<void> {
  await (h.stores.slackState as unknown as { recordTurnAttempt(id: string, n: number): Promise<void> }).recordTurnAttempt(job.id, 1);
  await recordDeliveredSlackAgentMessage(h.stores.config, job.turn, { runtimeContract: 'chickpea-v1', agentId: job.assignment.agentId }, { messageTs: ts, text: 'Refunds were 12.' });
}

/** Support back on its user group with its app's record attached and not live, as while the app waits for Allow. */
async function attachSupportApp(h: Harness): Promise<void> {
  const support = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(support.id, {
    slackPresence: {
      requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
      avatar: support.slackPresence!.avatar, userGroupId: 'SSUPPORT',
      app: {
        state: 'awaiting_consent', at: Date.now(), startedBy: 'U1', app: { appId: AGENT_APP, clientId: '1.client' },
        icon: 'agent_avatar', allowDm: { channelId: 'DOWNER', ts: '1.1' },
      },
    },
  }, support.revision);
}

/** The Agents a Channel message Chickpea's bot heard was admitted for. */
async function admittedFor(h: Harness, ts: string, text: string): Promise<string[]> {
  assert.equal((await h.deliverToChickpea(channelMessage(ts, text).chickpea)).status, 200);
  return (await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.messageTs === ts).map((job) => job.assignment.agentId);
}

// Defects caught: Slack's URL check finding apps by kind, so an app being created beside its group fails the check;
// a removal event acting on an app that is not live; and the attached record making the Agent answer as its app.
test("an app record attached to a user group is found by Slack's URL check, while the Agent routes, speaks and is listed as a user-group Agent", async (t) => withHarness(t, async (h) => {
  await attachSupportApp(h);
  const before = (await h.stores.config.getAgent('agent_support')).slackPresence;
  assert.deepEqual(await agentSlackAppIngress(h.base, AGENT_APP), { agentId: 'agent_support', teamId: TEAM, signingSecret: AGENT_SECRET });
  assert.equal(await agentAppBotCredentials(h.base, 'agent_support', AGENT_APP), undefined, 'the app does not speak for the Agent');
  assert.deepEqual(await h.stores.config.listAgentAppBots(), [], 'no bot of an app never allowed is listed');
  assert.equal(await endAgentSlackApp(h.base, AGENT_APP, dmEvent({}, { type: 'app_uninstalled' })), 'ignored',
    'Slack removing an app that is not live ends nothing');
  assert.deepEqual((await h.stores.config.getAgent('agent_support')).slackPresence, before);
  assert.equal((await readAppSecrets(h.secrets(), AGENT_APP))?.secrets.botToken, AGENT_BOT);

  const ts = '1900005000.000100';
  assert.deepEqual(await admittedFor(h, ts, '<!subteam^SSUPPORT|@support> what changed?'), ['agent_support'], 'its group still routes to it');
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(sender(await postAsRun(h, job)), AS_SUPPORT);
  assert.equal(h.calls.some((call) => call.token === AGENT_BOT), false, 'nothing runs as the app bot');
}));

// Defects caught: tenant end finding apps by kind, so an app attached to a user group outlives its tenant; and a
// retire that rewrites the group instead of only dropping the record.
test("a tenant's end retires an app record attached to a user group and leaves the group as it was", async (t) => withHarness(t, async (h) => {
  const rotated = { accessToken: 'xoxe.xoxp-1-config-access', refreshToken: 'xoxe-1-config-refresh', teamId: TEAM, expiresAt: Date.now() + 12 * 3_600_000 };
  assert.equal(await saveConfigurationToken({ ...h.secrets(), slack: { rotate: async () => rotated, revoke: async () => {} } }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  await attachSupportApp(h);
  const { app: _app, ...group } = (await h.stores.config.getAgent('agent_support')).slackPresence!;
  h.calls.length = 0;
  assert.deepEqual(await retireAgentSlackApps(h.base), [{ agentId: 'agent_support', outcome: 'removed' }]);
  assert.deepEqual(h.calls.map(({ method, token }) => [method, token]), [
    ['apps.uninstall', AGENT_BOT],
    ['apps.manifest.delete', rotated.accessToken],
  ]);
  assert.deepEqual((await h.stores.config.getAgent('agent_support')).slackPresence, group);
  assert.equal(await readAppSecrets(h.secrets(), AGENT_APP), undefined);
}));

// Defects caught: the user-group lookup ignoring a released group that still answers, so a mention of it reaches
// nobody between the app going live and the group being disabled; or honoring one that no longer answers.
test('a mention of an app Agent’s released user group routes to it only while that group answers', async (t) => withHarness(t, async (h) => {
  const setAnswers = async (answers: boolean | undefined) => {
    const support = await h.stores.config.getAgent('agent_support');
    assert.equal(support.slackPresence?.kind, 'agent_app');
    if (support.slackPresence?.kind !== 'agent_app') return;
    const released = { userGroupId: 'SSUPPORT', ...(answers === undefined ? {} : { answers }) };
    await h.stores.config.updateAgent(support.id, { slackPresence: { ...support.slackPresence, released } }, support.revision);
  };
  const text = '<!subteam^SSUPPORT|@support> what changed?';
  await setAnswers(true);
  assert.deepEqual(await admittedFor(h, '1900005100.000100', text), ['agent_support']);
  await setAnswers(false);
  assert.deepEqual(await admittedFor(h, '1900005200.000100', text), []);
  await setAnswers(undefined);
  assert.deepEqual(await admittedFor(h, '1900005300.000100', text), []);
  assert.equal((await h.stores.config.getAgent('agent_support')).slackPresence?.kind, 'agent_app', 'nothing rebinds the group');
}));

// Defects caught: between Allow and the group's disable, a mention of the group or of the bot reaching nobody, or
// one message reaching the Agent twice when both bots hear it.
test('after Allow and before the group is off, a mention of the group and a mention of the bot each get one answer', async (t) => withHarness(t, async (h) => {
  const support = await h.stores.config.getAgent('agent_support');
  assert.equal(support.slackPresence?.kind, 'agent_app');
  if (support.slackPresence?.kind !== 'agent_app' || support.slackPresence.app.state !== 'active') return;
  await h.stores.config.updateAgent(support.id, {
    slackPresence: {
      ...support.slackPresence,
      released: { userGroupId: 'SSUPPORT', desiredState: 'active' as const, health: 'healthy' as const, answers: true },
      app: { ...support.slackPresence.app, switchProgress: 'group_pending' as const },
    },
  }, support.revision);
  t.mock.method(console, 'info', () => undefined);

  const group = channelMessage('1900006000.000100', '<!subteam^SSUPPORT|@support> what changed?');
  assert.equal((await h.deliverToChickpea(group.chickpea)).status, 200);
  const bot = channelMessage('1900006100.000100', `<@${AGENT_BOT_USER}> what changed?`);
  for (const delivered of [await h.deliver('events', bot.app), await h.deliverToChickpea(bot.chickpea)]) assert.equal(delivered.status, 200);

  const turns = await h.stores.slackState.listPendingTurns!();
  assert.deepEqual(turns.filter((job) => job.turn.messageTs === '1900006000.000100').map((job) => job.assignment.agentId), ['agent_support'],
    'the group still reaches Support');
  assert.deepEqual(turns.filter((job) => job.turn.messageTs === '1900006100.000100').map((job) => job.assignment.agentId), ['agent_support'],
    'the bot reaches Support once, though both bots heard it');
}));

/** The App Home Chickpea publishes for U1, by Agent: its Message button's action and link. */
async function appHomeMessageButtons(h: Harness, tab: 'home' | 'messages' = 'home'): Promise<Record<string, { action: string; url?: string }>> {
  const before = h.calls.length;
  const now = Date.now();
  assert.equal((await h.deliverToChickpea({
    token: '', team_id: TEAM, api_app_id: MAIN_APP.appId, type: 'event_callback', event_id: `EvHome${now}`, event_time: now,
    authorizations: [{ team_id: TEAM, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
    event: { type: 'app_home_opened', user: 'U1', channel: CHICKPEA_DM, tab },
  })).status, 200);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const published = h.calls.slice(before).find((call) => call.method === 'views.publish');
    if (published) {
      const view = JSON.parse(published.body.get('view') ?? '{}') as {
        blocks: Array<{ accessory?: { action_id: string; value?: string; url?: string; text?: { text: string } } }>;
      };
      return Object.fromEntries(view.blocks.flatMap(({ accessory }) =>
        accessory?.text?.text === 'Message' && accessory.value
          ? [[accessory.value, { action: accessory.action_id, ...(accessory.url ? { url: accessory.url } : {}) }]]
          : []));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('no App Home was published');
}

test("App Home's Message opens a live app Agent's own DM; a user-group Agent's still starts a thread in Chickpea's DM", async (t) => withHarness(t, async (h) => {
  const start = { action: START_AGENT_ACTION_ID };
  assert.deepEqual(await appHomeMessageButtons(h), {
    agent_support: { action: OPEN_AGENT_DM_ACTION_ID, url: `https://slack.com/app_redirect?app=${AGENT_APP}&team=${TEAM}` },
    agent_finance: start,
  });
  configureAgentSlackApps(undefined);
  assert.deepEqual(await appHomeMessageButtons(h), { agent_support: start, agent_finance: start },
    "without the port no app's bot answers its DM, so Message starts a thread in Chickpea's DM as before");
}));

test("App Home's link click for an app Agent seeds nothing in Chickpea's DM", async (t) => withHarness(t, async (h) => {
  assert.equal((await h.deliverToChickpea({
    type: 'block_actions', api_app_id: MAIN_APP.appId, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger1',
    container: { type: 'view', view_id: 'VHOME' },
    actions: [{ type: 'button', action_id: OPEN_AGENT_DM_ACTION_ID, value: 'agent_support', action_ts: `${Date.now() / 1_000}` }],
  }, 'interactions')).status, 200);
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.') || call.method === 'conversations.open'), []);
}));

test('the joiner welcome tells a person to message an app Agent directly by its handle; a user-group Agent keeps the Message row', async (t) => withHarness(t, async (h) => {
  await appHomeMessageButtons(h, 'messages');
  const now = Date.now();
  const [queued] = await h.stores.management.claimDueOutbox(now + 1, 10, now + 30_000);
  assert.ok(queued && 'kind' in queued.receipt && queued.receipt.kind === 'chickpea_introduction');
  assert.deepEqual(queued.receipt.usable?.agents.map(({ name, ownApp }) => [name, ownApp ?? false]), [['Finance', false], ['Support', true]]);
  assert.equal(formatManagementSetupReceipt(queued.receipt).split('\n\n').at(-1),
    'Mention an Agent in its Channel, or press Message next to it on my Home tab to talk to it privately. You can also message @support directly. To set up a new Agent for work you repeat, tell me what it should do.');
}));

/** A connector's notice for `agentId` in the thread `threadTs` of `channelId`, delivered as the outbox delivers it. */
async function deliverConnectedNotice(h: Harness, agentId: string, channelId: string, threadTs: string, finishedBy: string | null = 'U1') {
  const agent = await h.stores.config.getAgent(agentId);
  const before = h.calls.length;
  await deliverManagementReceiptToSlack({
    outboxId: `receipt_${channelId}_${threadTs}`, operationId: 'setup_tasks',
    destination: {
      kind: 'thread', workspaceId: TEAM, channelId, threadTs,
      ...(finishedBy ? { wake: { agentId, slackUserId: finishedBy, conversationKind: 'im' as const, note: SETUP_NOTE } } : {}),
    },
    receipt: {
      kind: 'connector_connected', setupOperationId: 'setup_tasks', connector: 'Tasks', toolkit: 'tasks', agentId, agentName: agent.name,
      ownerKind: 'member', accessLane: 'read', avatarUrl: 'https://hosted.example/avatar.png', completedAt: Date.now(),
    },
    status: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: 0, updatedAt: 0,
  }, {
    identity: h.stores.identity,
    env: withHostedSlackApp(h.base, MAIN_APP),
    agentPresence: async (id) => (await h.stores.config.getAgent(id)).slackPresence,
  });
  return sender(h.calls.slice(before).find((call) => call.method === 'chat.postMessage'));
}

test("the connected notice speaks as the bot that speaks for the Agent where it lands, and never with a persona on the app's token", async (t) => withHarness(t, async (h) => {
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_support', 'D1', '1900004500.000100'), OWN_BOT,
    "in the app's own DM, where Chickpea's bot cannot post");
  assert.deepEqual(dmQuestions(h, AGENT_BOT), ['conversations.open U1'], "the app's token only opened its DM with the person who finished the setup");
  const before = h.calls.length;
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_support', CHICKPEA_DM, '1900004500.000200'), AS_SUPPORT);
  assert.deepEqual(dmQuestions(h, AGENT_BOT, before), ['conversations.open U1'], "the app's DM with that person is another one");
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_support', 'C1', '1900004500.000300'), OWN_BOT, 'a Channel its bot is in');
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_support', 'C2', '1900004500.000400'), AS_SUPPORT, 'a Channel its bot is not in');
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_finance', 'C1', '1900004500.000500'), { token: MAIN_BOT, username: 'Finance', picture: true },
    'a user-group Agent, as before');
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [AGENT_BOT]: ['C2'] } }));

test("a connected notice with no person to ask about is placed as Chickpea's DM, and the app's token is asked nothing", async (t) => withHarness(t, async (h) => {
  await assert.rejects(deliverConnectedNotice(h, 'agent_support', 'D1', '1900004550.000100', null), /channel_not_found/,
    "Chickpea's bot is refused in the app's own DM, so the outbox keeps the notice");
  assert.deepEqual(dmQuestions(h, AGENT_BOT), []);
  assert.deepEqual(await deliverConnectedNotice(h, 'agent_support', CHICKPEA_DM, '1900004550.000200', null), AS_SUPPORT);
  assert.deepEqual(dmQuestions(h, AGENT_BOT), []);
}));

test("a connected notice whose DM Slack does not place is not posted on a guessed bot", async (t) => withHarness(t, async (h) => {
  await assert.rejects(deliverConnectedNotice(h, 'agent_support', CHICKPEA_DM, '1900004560.000100'), /ratelimited/);
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), [], 'nothing posts on either bot');
}, { rateLimited: [`conversations.open ${AGENT_BOT}`] }));

const SAVED: RoutineScheduleActionResult = { outcome: 'applied', effect: 'saved', routineId: 'routine_refunds', routineVersion: 1 };
const CHANGED: RoutineScheduleActionResult = { outcome: 'applied', effect: 'controlled', routineId: 'routine_refunds', routineVersion: 2 };
const RUN_FAILED: RoutineScheduleActionResult = { outcome: 'failed', code: 'schedule_failed', routineId: 'routine_refunds' };

/**
 * One schedule action the Owner took with `agentId` in a thread of
 * `channelId`, settled as `result` and its receipts queued as the store's
 * alarm queues them; `pendingFirst` queues its pending receipt first, as for
 * an action that did not finish within its turn. Returns the action's ID.
 */
async function scheduleAction(
  h: Harness, name: string, channelId: string, threadTs: string, result: RoutineScheduleActionResult,
  options: { pendingFirst?: boolean; agentId?: string } = {},
): Promise<string> {
  const actionId = `rsaction_${name}`;
  const owner = (await h.stores.identity.listExternalIdentities()).find((binding) => binding.slackUserId === 'U1');
  assert.ok(owner);
  const at = Date.now();
  await h.stores.routines.reserveScheduleAction({
    actionId, actionDigest: createHmac('sha256', 'digest').update(name).digest('hex'), requestOperationId: `management_${name}`,
    workspaceId: TEAM, actorUserId: owner.userId, actorMembershipId: h.ownerMembershipId, agentId: options.agentId ?? 'agent_support',
    conversationKind: channelId.startsWith('D') ? 'im' : 'channel', channelId, threadTs, messageTs: threadTs, at,
  });
  const { routines } = h.stores;
  const queue = () => reconcileScheduleActionReceipts({ routines, management: h.stores.management, at: Date.now() });
  const claim = (claimedAt: number) => routines.claimScheduleAction({ actionId, owner: 'foreground', at: claimedAt, leaseUntil: claimedAt + 30_000 });
  assert.equal((await claim(at)).outcome, 'claimed');
  let attempt = 1;
  if (options.pendingFirst) {
    await routines.deferScheduleAction({ actionId, owner: 'foreground', expectedAttempt: attempt, nextAttemptAt: at + 1, at });
    await queue();
    assert.equal((await claim(at + 1)).outcome, 'claimed');
    attempt += 1;
  }
  await routines.settleScheduleAction({ actionId, owner: 'foreground', expectedAttempt: attempt, result, at: at + 2 });
  await queue();
  return actionId;
}

/** Each receipt call Slack got for `threadTs`: a reaction on the message, or a post in its thread, with who sent it. */
function scheduleReceipts(h: Harness, threadTs: string, from = 0) {
  return h.calls.slice(from).filter((call) =>
    (call.method === 'reactions.add' && call.body.get('timestamp') === threadTs) ||
    (call.method === 'chat.postMessage' && call.body.get('thread_ts') === threadTs))
    .map((call) => [call.method, call.body.get('channel'), sender(call)]);
}

const AS_CHICKPEA = { token: MAIN_BOT, username: null, picture: false };

/**
 * The Node relay, which the harness keeps stopped, started for one drain of
 * the outbox. Its own first pass runs before anything is queued; `drain`
 * then wakes it as a hosted delivery does, and stops it again.
 */
async function nodeRelay(h: Harness): Promise<{ drain(): Promise<void> }> {
  startNodeTurnRelay();
  await wakeNodeTurnRelay();
  return {
    async drain() {
      await wakeNodeTurnRelay(withHostedSlackApp(h.base, MAIN_APP));
      await stopNodeTurnRelay();
    },
  };
}

test("a schedule created, changed and run in an app Agent's own DM gets its reaction and its thread receipts from the app's bot", async (t) => withHarness(t, async (h) => {
  const created = '1900004700.000100';
  const changed = '1900004700.000200';
  const ran = '1900004700.000300';
  const relay = await nodeRelay(h);
  await scheduleAction(h, 'dm_created', 'D1', created, SAVED);
  await scheduleAction(h, 'dm_changed', 'D1', changed, CHANGED, { pendingFirst: true });
  await scheduleAction(h, 'dm_ran', 'D1', ran, RUN_FAILED);
  await relay.drain();
  assert.deepEqual(scheduleReceipts(h, created), [['reactions.add', 'D1', OWN_BOT]]);
  assert.deepEqual(scheduleReceipts(h, changed), [['chat.postMessage', 'D1', OWN_BOT], ['chat.postMessage', 'D1', OWN_BOT]],
    'its pending receipt and its outcome');
  assert.deepEqual(scheduleReceipts(h, ran), [['chat.postMessage', 'D1', OWN_BOT]]);
  assert.deepEqual(h.calls.filter((call) => call.token === MAIN_BOT && ['reactions.add', 'chat.postMessage'].includes(call.method)), [],
    "Chickpea's bot, which is not in that DM, is never tried");
  assert.deepEqual(personaOnAppToken(h), []);
  assert.deepEqual((await h.stores.management.claimDueOutbox(Date.now() + 60_000, 10, Date.now() + 90_000)), [], 'every receipt was delivered');
}));

test("schedule receipts come from the app's bot wherever it is, so the Agent's reply and its receipt have one sender; elsewhere from Chickpea's bot as before", async (t) => withHarness(t, async (h) => {
  const relay = await nodeRelay(h);
  const places = [
    ['C1', 'a Channel both bots are in', OWN_BOT],
    ['CPRIV', "a private Channel only the app's bot is in", OWN_BOT],
    ['C2', "a Channel only Chickpea's bot is in", AS_CHICKPEA],
    ['G1', "a group DM only the app's bot is in", OWN_BOT],
    ['G2', 'a group DM both bots are in', OWN_BOT],
    ['G3', "a group DM only Chickpea's bot is in", AS_CHICKPEA],
  ] as const;
  for (const [index, [channelId]] of places.entries()) {
    await scheduleAction(h, `ran_${channelId}`, channelId, `1900004710.00${index + 1}000`, RUN_FAILED);
  }
  await scheduleAction(h, 'channel_changed', 'C1', '1900004710.000100', CHANGED, { pendingFirst: true });
  await scheduleAction(h, 'chickpea_dm_created', CHICKPEA_DM, '1900004710.000200', SAVED);
  await scheduleAction(h, 'finance_channel_ran', 'C1', '1900004710.000300', RUN_FAILED, { agentId: 'agent_finance' });
  await relay.drain();
  for (const [index, [channelId, place, bot]] of places.entries()) {
    assert.deepEqual(scheduleReceipts(h, `1900004710.00${index + 1}000`), [['chat.postMessage', channelId, bot]], place);
  }
  assert.deepEqual(scheduleReceipts(h, '1900004710.000100'), [['chat.postMessage', 'C1', OWN_BOT], ['chat.postMessage', 'C1', OWN_BOT]],
    'a pending receipt and its outcome in a Channel both bots are in');
  assert.deepEqual(scheduleReceipts(h, '1900004710.000200'), [['reactions.add', CHICKPEA_DM, AS_CHICKPEA]], "Chickpea's own DM");
  assert.deepEqual(scheduleReceipts(h, '1900004710.000300'), [['chat.postMessage', 'C1', AS_CHICKPEA]], 'a user-group Agent');
  assert.deepEqual(personaOnAppToken(h), []);
}, { privateChannels: ['CPRIV'], notMemberOf: { [MAIN_BOT]: ['G1', 'CPRIV'], [AGENT_BOT]: ['C2', 'G3'] } }));

test("a schedule receipt in Chickpea's own DM is posted by Chickpea's bot when Slack refuses the Agent app's token for good", async (t) => withHarness(t, async (h) => {
  const relay = await nodeRelay(h);
  const actionId = await scheduleAction(h, 'revoked_dm_created', CHICKPEA_DM, '1900004715.000100', SAVED);
  await relay.drain();
  assert.deepEqual(scheduleReceipts(h, '1900004715.000100'), [['reactions.add', CHICKPEA_DM, AS_CHICKPEA]]);
  assert.equal((await h.stores.management.getOutboxForOperation(actionId))?.status, 'delivered');
}, { refuse: { [`conversations.open ${AGENT_BOT}`]: 'token_revoked' } }));

test("a schedule receipt in a DM Slack does not place for a rate limit is retried and posts nothing meanwhile", async (t) => withHarness(t, async (h) => {
  const relay = await nodeRelay(h);
  const actionId = await scheduleAction(h, 'limited_dm_created', CHICKPEA_DM, '1900004716.000100', SAVED);
  await relay.drain();
  assert.deepEqual(scheduleReceipts(h, '1900004716.000100'), [], 'neither bot is tried');
  const record = await h.stores.management.getOutboxForOperation(actionId);
  assert.equal(record?.status, 'pending', 'it waits for its next attempt');
  assert.equal(record?.attempts, 1);
}, { rateLimited: [`conversations.open ${AGENT_BOT}`] }));

test("a schedule receipt in a workspace with no Agent app reads only its app bots and asks Slack nothing more; without the port nothing is read", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const deliver = async (actionId: string, read: string[]) => {
    const record = await h.stores.management.getOutboxForOperation(actionId);
    assert.ok(record);
    const before = h.calls.length;
    await deliverManagementReceiptToSlack(record, {
      identity: h.stores.identity, env,
      agentPresence: async (id) => { read.push(`presence ${id}`); return (await h.stores.config.getAgent(id)).slackPresence; },
      scheduleAction: async (id) => { read.push(`action ${id}`); return h.stores.routines.getScheduleAction(id); },
      agentAppBots: async () => { read.push('app bots'); return h.stores.config.listAgentAppBots(); },
    });
    return h.calls.slice(before).filter((call) => call.method !== 'auth.test').map((call) => `${call.method} ${call.token}`);
  };
  const support = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(support.id, { slackPresence: userAgent('agent_support', 'Support', 'support').slackPresence! }, support.revision);
  const read: string[] = [];
  const inDm = await scheduleAction(h, 'support_dm_created', CHICKPEA_DM, '1900004720.000100', SAVED);
  assert.deepEqual(await deliver(inDm, read), [`reactions.add ${MAIN_BOT}`], 'the reaction alone');
  const inChannel = await scheduleAction(h, 'support_channel_failed', 'C1', '1900004720.000300', RUN_FAILED);
  assert.deepEqual(await deliver(inChannel, read), [`chat.postMessage ${MAIN_BOT}`], 'the post alone');
  assert.deepEqual(read, ['app bots', 'app bots'], 'one small read for each receipt, and neither the action nor the Agent');
  configureAgentSlackApps(undefined);
  const unserved = await scheduleAction(h, 'support_dm_unserved', CHICKPEA_DM, '1900004720.000200', SAVED);
  assert.deepEqual(await deliver(unserved, read), [`reactions.add ${MAIN_BOT}`]);
  assert.deepEqual(read.length, 2, 'without the port nothing is read');
}));

/** Hands the host one reply of `asking` that asks Finance, as its run's collector does when Finance is its teammate there. */
async function askFinanceFrom(h: Harness, asking: PendingTurnJob, ts: string): Promise<void> {
  const collector = createAgentAskCollector({
    turn: asking.turn,
    assignment: { ...asking.assignment, teammates: [{ name: 'Finance', handle: 'finance', userGroupId: 'SFINANCE' }] },
    dispatch: (request) => processSlackAgentAsks(request, withHostedSlackApp(h.base, MAIN_APP), { stores: h.stores }),
  });
  collector.note({ messageTs: ts, text: 'Let me ask @finance about Q3.' });
  await collector.flush('succeeded');
}

test("an ask from a Channel admits the teammate", async (t) => withHarness(t, async (h) => {
  const asking = await admitSupportTurn(h, 'C1', '1900004660.000100', '1900004660.000200');
  await askFinanceFrom(h, asking, '1900004660.000300');
  assert.ok(await pendingTurn(h.stores, (job) => job.assignment.agentId === 'agent_finance'), 'Finance is asked');
}));

/** Asks Finance from `asking` until the exchange reaches its limit, then once more; returns the pause line's post. */
async function pauseLineAfterLimit(h: Harness, asking: PendingTurnJob): Promise<SlackCall | undefined> {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const state = h.stores.slackState as unknown as { recordTurnAttempt(id: string, n: number): Promise<void> };
  for (let index = 1; index <= AGENT_ASK_TURN_LIMIT + 1; index += 1) {
    const ts = `${asking.turn.threadTs.split('.')[0]}.0009${String(index).padStart(2, '0')}`;
    await processSlackAgentAsks({
      turn: asking.turn, fromAgentId: asking.assignment.agentId, fromThreadOwner: true,
      deliveries: [{ messageTs: ts, text: '@finance and now?' }],
    }, env, { stores: h.stores });
    const asked = await pendingTurn(h.stores, (job) => job.turn.messageTs === ts);
    if (asked) await state.recordTurnAttempt(asked.id, 1);
  }
  return h.calls.find((call) => call.method === 'chat.postMessage' && call.body.get('text') === AGENT_ASK_PAUSE_TEXT);
}

test("the ask-limit pause line comes from the asking run's own bot without a persona where that bot speaks", async (t) => withHarness(t, async (h) => {
  const asking = await admitSupportTurn(h, 'C1', '1900004600.000100', '1900004600.000200');
  assert.deepEqual(asking.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.deepEqual(sender(await pauseLineAfterLimit(h, asking)), OWN_BOT);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("the ask-limit pause line comes through Chickpea under the Agent's name where its app's bot is not", async (t) => withHarness(t, async (h) => {
  const asking = await admitSupportTurn(h, 'C1', '1900004700.000100', '1900004700.000200');
  assert.deepEqual(asking.turn.speaker, { kind: 'chickpea_as_agent' });
  assert.deepEqual(sender(await pauseLineAfterLimit(h, asking)), AS_SUPPORT);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

/** The Slack signal of `job`'s run, as its tools read it. */
function signalOf(job: PendingTurnJob, requesterText?: string) {
  return {
    agentId: job.assignment.agentId, workspaceId: TEAM, channelId: job.turn.channelId, threadTs: job.turn.threadTs,
    conversationKind: job.turn.channelType === 'im' ? 'im' as const : 'channel' as const, slackUserId: 'U1', eventId: job.turn.eventId,
    messageTs: job.turn.messageTs, turnJobId: job.id, ...(requesterText ? { requesterText } : {}),
  };
}

test("canvases say plainly they are not available in an app Agent's own DM, and work as before everywhere else", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const plan = { agentId: 'agent_support', actorMembershipId: h.ownerMembershipId } as RuntimePlanV2;
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const own = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1');
  assert.ok(own);
  const before = h.calls.length;
  const [read] = createSlackCanvasTools(() => slackCanvasService(plan, messagePrincipal(signalOf(own)), env));
  const refused = JSON.parse(await (read as unknown as { run(input: { data: object }): Promise<string> }).run({ data: {} }));
  assert.deepEqual(refused, { status: 'not_read', code: 'not_in_this_conversation', message: CANVASES_NOT_IN_THIS_CONVERSATION });
  assert.deepEqual(h.calls.slice(before).filter((call) => call.method !== 'auth.test' && call.method !== 'users.info'), [],
    'nothing is asked of Slack');
  for (const channelId of [CHICKPEA_DM, 'C1']) {
    const job = await admitSupportTurn(h, channelId, `19000048${channelId === 'C1' ? '1' : '0'}0.000100`, `19000048${channelId === 'C1' ? '1' : '0'}0.000200`);
    await slackCanvasService(plan, messagePrincipal(signalOf(job)), env);
  }
  const finance = await admitChannelTurnOf(h, 'agent_finance', '1900004820.000100', '1900004820.000200');
  await slackCanvasService({ ...plan, agentId: 'agent_finance' }, messagePrincipal(signalOf(finance)), env);
}));

/** Support's turn on a mention its own bot heard in `channelId`, a Channel or group DM Support has a grant for. */
async function appHeardTurn(h: Harness, channelId: string, ts: string): Promise<PendingTurnJob> {
  await h.stores.config.putChannel({ workspaceId: TEAM, channelId, label: 'refunds', lifecycle: 'active' }, 0).catch(() => undefined);
  await h.stores.config.putAgentChannelGrant({
    workspaceId: TEAM, channelId, agentId: 'agent_support', status: 'active',
    createdByMembershipId: h.ownerMembershipId, channelLabel: 'refunds', channelIsPrivate: true,
  }, 0).catch(() => undefined);
  assert.equal((await h.deliver('events', messageIn(channelId, ts, `<@${AGENT_BOT_USER}> make a canvas of the refunds plan`).app)).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  return job;
}

test("canvases say plainly they are not available in a private Channel or a group DM only the app Agent's bot is in, and work as before where Chickpea's bot is", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const plan = { agentId: 'agent_support', actorMembershipId: h.ownerMembershipId } as RuntimePlanV2;
  type Tool = { run(input: { data: object; toolCallId?: string }): Promise<string> };
  for (const [channelId, ts] of [['CPRIV', '1900004830.000100'], ['G1', '1900004830.000200']] as const) {
    const job = await appHeardTurn(h, channelId, ts);
    const signal = { ...signalOf(job), conversationKind: channelId.startsWith('G') ? 'mpim' as const : 'channel' as const };
    const before = h.calls.length;
    // A Channel says to add Chickpea to it; a group DM keeps the sentence its DM has.
    const message = channelId.startsWith('G') ? CANVASES_NOT_IN_THIS_CONVERSATION : CANVASES_NOT_IN_THIS_CHANNEL;
    const [read, create] = createSlackCanvasTools(() => slackCanvasService(plan, messagePrincipal(signal), env)) as unknown as Tool[];
    assert.deepEqual(JSON.parse(await read!.run({ data: {} })),
      { status: 'not_read', code: 'not_in_this_conversation', message }, channelId);
    assert.deepEqual(JSON.parse(await create!.run({ data: { title: 'Refunds', markdown: '# Plan' }, toolCallId: `call_${channelId}` })),
      { status: 'not_written', code: 'not_in_this_conversation', message }, channelId);
    const asked = h.calls.slice(before).filter((call) => !['auth.test', 'users.info'].includes(call.method));
    assert.ok(asked.every((call) => call.method === 'conversations.info' && call.token === MAIN_BOT),
      `${channelId}: only whether Chickpea's bot is there is asked, and nothing of the app's token`);
  }
  // A Channel both bots are in: Chickpea's bot makes the canvas, as before.
  const shared = await appHeardTurn(h, 'C1', '1900004830.000300');
  const [, create] = createSlackCanvasTools(() => slackCanvasService(plan, messagePrincipal(signalOf(shared)), env)) as unknown as Tool[];
  const created = JSON.parse(await create!.run({ data: { title: 'Refunds', markdown: '# Plan' }, toolCallId: 'call_C1' }));
  assert.notEqual(created.code, 'not_in_this_conversation', JSON.stringify(created));
  const canvasCalls = h.calls.filter((call) => call.method.includes('canvases'));
  assert.ok(canvasCalls.length > 0 && canvasCalls.every((call) => call.token === MAIN_BOT), "every canvas call is Chickpea's bot's");
}, { privateChannels: ['CPRIV'], notMemberOf: { [MAIN_BOT]: ['CPRIV', 'G1'] } }));

test("an app Agent asked in its own DM to create a Channel has Chickpea's bot create it and post as the Agent", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const own = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1');
  assert.ok(own);
  const result = await createSlackChannel(
    { agentId: 'agent_support', actorMembershipId: h.ownerMembershipId },
    messagePrincipal(signalOf(own, 'please make a channel for the Q3 refunds')),
    env,
    { name: 'q3-refunds', visibility: 'private', people: [], message: 'Kicking off Q3 refunds here.' },
    false,
  );
  assert.equal(result.status, 'created', JSON.stringify(result));
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.info' && call.body.get('channel') === 'D1').map((call) => call.token), [AGENT_BOT],
    "the DM it was asked in is read by the app's bot, the one in it");
  assert.deepEqual(['conversations.create', 'conversations.invite'].map((method) => h.calls.find((call) => call.method === method)?.token), [MAIN_BOT, MAIN_BOT]);
  assert.deepEqual(sender(h.calls.find((call) => call.method === 'chat.postMessage' && call.body.get('channel') === 'C9NEW')), AS_SUPPORT);
}));

test("an app Agent asked in its own DM to start a group DM has Chickpea's bot open it and post as the Agent", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  assert.equal((await h.deliver('events', dmEvent())).status, 200);
  const own = await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1');
  assert.ok(own);
  const result = await startSlackGroupDm(
    { agentId: 'agent_support', actorMembershipId: h.ownerMembershipId },
    messagePrincipal(signalOf(own, 'please start a group DM with <@U0SAM> about the Q3 refunds')),
    env,
    ['U0SAM'],
    'Kicking off Q3 refunds here.',
  );
  assert.equal(result.status, 'posted', JSON.stringify(result));
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.info' && call.body.get('channel') === 'D1').map((call) => call.token), [AGENT_BOT],
    "the DM it was asked in is read by the app's bot, the one in it");
  const opened = h.calls.find((call) => call.method === 'conversations.open' && call.body.get('users')?.includes(','));
  assert.equal(opened?.token, MAIN_BOT);
  assert.deepEqual(sender(h.calls.find((call) => call.method === 'chat.postMessage' && call.body.get('text') === 'Kicking off Q3 refunds here.')), AS_SUPPORT);
}));

// Defects caught: a workspace that never gave an Agent its own app paying a state-store read for app bots on every
// Slack event; the fact going stale once an Agent does have an app record.
test('a Slack event reads the Agents\' app bots only where some Agent has an app record', async (t) => {
  await withHarness(t, async (h) => {
    const reads = t.mock.method(h.stores.config, 'listAgentAppBots');
    const support = await h.stores.config.getAgent('agent_support');
    await h.stores.config.updateAgent(support.id, {
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
        avatar: support.slackPresence!.avatar, userGroupId: 'SSUPPORT',
      },
    }, support.revision);

    assert.equal((await h.deliverToChickpea(channelMessage('1900000400.000100', 'hello team').chickpea)).status, 200);
    assert.equal(reads.mock.callCount(), 0, 'no Agent has an app record, so nothing is read');

    const current = await h.stores.config.getAgent('agent_support');
    await h.stores.config.updateAgent(current.id, {
      slackPresence: { ...asUserGroupPresence(current.slackPresence), app: UNINSTALLING_ATTACHED },
    }, current.revision);
    assert.equal((await h.deliverToChickpea(channelMessage('1900000400.000200', 'hello again').chickpea)).status, 200);
    assert.equal(reads.mock.callCount(), 1, 'an app record turns the read back on');
  });
});

const UNINSTALLING_ATTACHED: Extract<AgentAppLifecycle, { state: 'uninstalling' }> = {
  state: 'uninstalling', at: Date.now(), startedBy: 'U1', app: { appId: AGENT_APP, clientId: '1.client' }, botUserId: AGENT_BOT_USER, next: 'delete',
};

function asUserGroupPresence(presence: CustomAgentConfig['slackPresence']) {
  if (!presence || presence.kind === 'agent_app') throw new Error('expected a user-group presence');
  return presence;
}

/** A person's message in their DM with Chickpea's own app, as Chickpea's app hears it: in the thread `root`, or a root of its own. */
function chickpeaDmMessage(root: string, ts: string, text: string) {
  const heard = chickpeaDmReply(root, ts);
  const { thread_ts: _root, ...event } = heard.event;
  return { ...heard, event: { ...event, text, ...(root === ts ? {} : { thread_ts: root }) } };
}

/** Every queued turn on one message, first named first. */
async function turnsOn(h: Harness, ts: string): Promise<PendingTurnJob[]> {
  return (await h.stores.slackState.listPendingTurns!())
    .filter((job) => job.turn.messageTs === ts)
    .sort((left, right) => (left.turn.coAddressed?.position ?? 0) - (right.turn.coAddressed?.position ?? 0));
}

/** One turn as [its Agent, its place among the Agents the message named, the speaker its admission chose]. */
const shape = (job: PendingTurnJob) => [job.assignment.agentId, job.turn.coAddressed?.position, job.turn.speaker];

const THROUGH_CHICKPEA = { kind: 'chickpea_as_agent' };
const SUPPORT_BOT = { kind: 'own_bot', botUserId: AGENT_BOT_USER };
const FINANCE_OWN_BOT = { kind: 'own_bot', botUserId: FINANCE_BOT_USER };
const AS_FINANCE = { token: MAIN_BOT, username: 'Finance', picture: true };
const FINANCE_POSTS_AS_ITS_BOT = { token: FINANCE_BOT, username: null, picture: false };

/** What a run posts for `text` its model wrote: a teammate's handle becomes a live mention of whatever Slack knows it by. */
const posted = (job: PendingTurnJob, text: string) => canonicalSlackMarkdownText(text, agentTeammateHandles(job.assignment));

/** The host admits the asks in one delivered reply of `asking`; returns the asked Agent's turn. */
async function askedBy(h: Harness, asking: PendingTurnJob, ts: string, text: string): Promise<PendingTurnJob> {
  await processSlackAgentAsks({
    turn: asking.turn, fromAgentId: asking.assignment.agentId,
    ...(asking.assignment.threadGuest ? {} : { fromThreadOwner: true as const }),
    deliveries: [{ messageTs: ts, text }],
  }, withHostedSlackApp(h.base, MAIN_APP), { stores: h.stores });
  const asked = await pendingTurn(h.stores, (job) => job.turn.messageTs === ts);
  assert.ok(asked, `the ask in ${ts} is a turn`);
  assert.equal((await turnsOn(h, ts)).length, 1, 'one answer per Agent asked');
  return asked;
}

/** A post or edit on an Agent app's token that carries a name or a picture. */
function personaOnAnyAppToken(h: Harness): SlackCall[] {
  return h.calls.filter((call) => (call.token === AGENT_BOT || call.token === FINANCE_BOT) && call.method.startsWith('chat.') &&
    (call.body.has('username') || call.body.has('icon_url')));
}

/** Support back on its user group, so every Agent in the workspace is a user-group Agent. */
async function userGroupsOnly(h: Harness): Promise<void> {
  const support = await h.stores.config.getAgent('agent_support');
  await h.stores.config.updateAgent(support.id, { slackPresence: userAgent('agent_support', 'Support', 'support').slackPresence! }, support.revision);
}

test("in Chickpea's DM a mention of the app Agent's bot addresses it as a handle does: it answers through Chickpea under its own name, and the thread's Agent can ask it", async (t) => withHarness(t, async (h) => {
  const root = '1900005000.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
  const ts = '1900005000.000200';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, ts, `<!subteam^SFINANCE|@finance> bring in <@${AGENT_BOT_USER}> on the refunds`))).status, 200);
  const [finance, support] = await turnsOn(h, ts);
  assert.deepEqual([finance, support].map((job) => job && shape(job)),
    [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, THROUGH_CHICKPEA]], 'each Agent named answers once, in the order named');
  assert.deepEqual(sender(await postAsRun(h, support!)), AS_SUPPORT);
  assert.deepEqual(finance!.assignment.teammates, [{ name: 'Support', handle: 'support', botUserId: AGENT_BOT_USER }], 'Support is a teammate of the thread');
  // As for a user-group Agent named there, it can be asked in the DM thread once it has answered in it.
  await answered(h, support!, '1900005000.000250');

  const ask = posted(finance!, '@support what did we refund?');
  assert.equal(ask, `<@${AGENT_BOT_USER}> what did we refund?`);
  const asked = await askedBy(h, finance!, '1900005000.000300', ask);
  assert.deepEqual(shape(asked), ['agent_support', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, asked)), AS_SUPPORT);

  const alone = '1900005100.000100';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(alone, alone, `<@${AGENT_BOT_USER}> what did we refund?`))).status, 200);
  assert.deepEqual((await turnsOn(h, alone)).map(shape), [['agent_support', undefined, THROUGH_CHICKPEA]], "the bot's mention alone is Support's");
  assert.deepEqual(personaOnAnyAppToken(h), []);
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT && call.method.startsWith('chat.')), [], "the app's bot is not in Chickpea's DM");
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.members' || call.method === 'conversations.open'), [],
    "Chickpea's bot heard the message in its own DM, so nobody asks Slack who is in it or whose DM it is");
}));

test("without the port a mention of the app Agent's bot in Chickpea's DM is plain text, and in a user-group workspace Chickpea's DM asks Slack nothing more", async (t) => withHarness(t, async (h) => {
  configureAgentSlackApps(undefined);
  const root = '1900005200.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, '1900005200.000200', `<!subteam^SFINANCE|@finance> bring in <@${AGENT_BOT_USER}>`))).status, 200);
  assert.deepEqual((await turnsOn(h, '1900005200.000200')).map(shape), [['agent_finance', undefined, THROUGH_CHICKPEA]]);
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT), []);

  configureAgentSlackApps(HOST);
  await userGroupsOnly(h);
  h.calls.length = 0;
  const ts = '1900005200.000300';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, ts, '<!subteam^SFINANCE|@finance> and <!subteam^SSUPPORT|@support> compare refunds'))).status, 200);
  const turns = await turnsOn(h, ts);
  assert.deepEqual(turns.map(shape), [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, THROUGH_CHICKPEA]]);
  assert.deepEqual(turns[0]!.assignment.teammates, [{ name: 'Support', handle: 'support', userGroupId: 'SSUPPORT' }]);
  assert.equal(turns[0]!.assignment.inAgentAppDm, undefined);
  assert.match(slackTenantInstructions(turns[0]!.assignment), /Teammates: you can ask other Chickpea Agents here\./);
  assert.deepEqual(h.calls.filter((call) => call.token !== MAIN_BOT || ['conversations.open', 'conversations.members'].includes(call.method))
    .map((call) => `${call.method} ${call.token}`), [], "only Chickpea's own admission reads run");
}));

test("asks in a Channel thread reach each way between app and user-group Agents: each asked Agent answers once, as its own bot where that bot is, with no persona on an app's token", async (t) => withHarness(t, async (h) => {
  const finance = await admitChannelTurnOf(h, 'agent_finance', '1900005300.000100', '1900005300.000200');
  assert.deepEqual(sender(await postAsRun(h, finance)), AS_FINANCE);
  const toSupport = posted(finance, '@support what did we refund?');
  assert.equal(toSupport, `<@${AGENT_BOT_USER}> what did we refund?`, "a user-group Agent's ask names Support's bot live");
  const support = await askedBy(h, finance, '1900005300.000300', toSupport);
  assert.deepEqual(shape(support), ['agent_support', undefined, SUPPORT_BOT]);
  assert.deepEqual(sender(await postAsRun(h, support)), OWN_BOT);

  const toFinance = posted(support, '@finance and the totals?');
  assert.equal(toFinance, '<!subteam^SFINANCE|@finance> and the totals?', "an app Agent's ask names Finance's group live");
  const back = await askedBy(h, support, '1900005300.000400', toFinance);
  assert.deepEqual(shape(back), ['agent_finance', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, back)), AS_FINANCE);

  await giveFinanceApp(h);
  const owner = await admitChannelTurnOf(h, 'agent_support', '1900005400.000100', '1900005400.000200');
  assert.deepEqual(sender(await postAsRun(h, owner)), OWN_BOT);
  const toFinanceApp = posted(owner, '@finance what was Q3 revenue?');
  assert.equal(toFinanceApp, `<@${FINANCE_BOT_USER}> what was Q3 revenue?`, "an app Agent's ask names the other app's bot live");
  const financeApp = await askedBy(h, owner, '1900005400.000300', toFinanceApp);
  assert.deepEqual(shape(financeApp), ['agent_finance', undefined, FINANCE_OWN_BOT]);
  assert.deepEqual(sender(await postAsRun(h, financeApp)), FINANCE_POSTS_AS_ITS_BOT);
  const supportAgain = await askedBy(h, financeApp, '1900005400.000400', posted(financeApp, '@support mention me when you have it'));
  assert.deepEqual(shape(supportAgain), ['agent_support', undefined, SUPPORT_BOT]);
  assert.deepEqual(sender(await postAsRun(h, supportAgain)), OWN_BOT);
  assert.deepEqual(personaOnAnyAppToken(h), []);
}));

test("asks in a thread in Chickpea's DM reach each way between app and user-group Agents: each asked Agent answers once through Chickpea under its own name", async (t) => withHarness(t, async (h) => {
  const root = '1900005500.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
  const ts = '1900005500.000200';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, ts, `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare refunds`))).status, 200);
  const [finance, guest] = await turnsOn(h, ts);
  await answered(h, finance!, '1900005500.000240');
  await answered(h, guest!, '1900005500.000250');
  const support = await askedBy(h, finance!, '1900005500.000300', posted(finance!, '@support what did we refund?'));
  assert.deepEqual(shape(support), ['agent_support', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, support)), AS_SUPPORT);
  const toFinance = posted(guest!, '@finance and the totals?');
  assert.equal(toFinance, '<!subteam^SFINANCE|@finance> and the totals?');
  const back = await askedBy(h, guest!, '1900005500.000400', toFinance);
  assert.deepEqual(shape(back), ['agent_finance', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, back)), AS_FINANCE);

  await giveFinanceApp(h);
  const appsTs = '1900005500.000500';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, appsTs, `<@${FINANCE_BOT_USER}> and <@${AGENT_BOT_USER}> compare refunds`))).status, 200);
  const [financeApp, supportApp] = await turnsOn(h, appsTs);
  assert.deepEqual([financeApp, supportApp].map((job) => job && shape(job)),
    [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, THROUGH_CHICKPEA]]);
  await answered(h, financeApp!, '1900005500.000540');
  await answered(h, supportApp!, '1900005500.000550');
  const toFinanceApp = posted(supportApp!, '@finance what was Q3 revenue?');
  assert.equal(toFinanceApp, `<@${FINANCE_BOT_USER}> what was Q3 revenue?`);
  const financeAsked = await askedBy(h, supportApp!, '1900005500.000600', toFinanceApp);
  assert.deepEqual(shape(financeAsked), ['agent_finance', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, financeAsked)), AS_FINANCE);
  const supportAsked = await askedBy(h, financeApp!, '1900005500.000700', posted(financeApp!, '@support and the refunds?'));
  assert.deepEqual(shape(supportAsked), ['agent_support', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, supportAsked)), AS_SUPPORT);
  assert.deepEqual(h.calls.filter((call) => (call.token === AGENT_BOT || call.token === FINANCE_BOT) && call.method.startsWith('chat.')), [],
    "no app's bot is in Chickpea's DM");
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.open'), [], 'and no app is asked whose DM it is');
}));

test("in Chickpea's DM an app Agent named beside another, or asked, answers through Chickpea without its app's token, even when Slack refuses that token", async (t) => withHarness(t, async (h) => {
  const root = '1900005550.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: CHICKPEA_DM, threadTs: root, agentId: 'agent_finance', agentGeneration: 1 });
  const ts = '1900005550.000200';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(root, ts, `<!subteam^SFINANCE|@finance> bring in <@${AGENT_BOT_USER}> on the refunds`))).status, 200);
  const [finance, support] = await turnsOn(h, ts);
  assert.deepEqual([finance, support].map((job) => job && shape(job)),
    [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, THROUGH_CHICKPEA]], 'each Agent named answers once');
  assert.deepEqual(sender(await postAsRun(h, support!)), AS_SUPPORT);
  await answered(h, support!, '1900005550.000250');
  const asked = await askedBy(h, finance!, '1900005550.000300', posted(finance!, '@support what did we refund?'));
  assert.deepEqual(shape(asked), ['agent_support', undefined, THROUGH_CHICKPEA]);
  assert.deepEqual(sender(await postAsRun(h, asked)), AS_SUPPORT);
  assert.deepEqual(h.calls.filter((call) => call.method === 'conversations.open'), [], "nobody asks Slack whose DM Chickpea's DM is");
  assert.deepEqual(h.calls.filter((call) => call.token === AGENT_BOT), [], "the app's token is not used");
}, { refuse: { [`conversations.open ${AGENT_BOT}`]: 'account_inactive' } }));

// Live, the Agent said only that a teammate cannot join and stopped; it must also say how to reach the teammate.
const NO_TEAMMATE_HERE = 'Teammates: no other Chickpea Agent can join this direct message, so you cannot ask a teammate anything here, and you never answer for one. When the person asks for a teammate or needs one, never stop at saying it cannot join: in one or two sentences, name the teammate without @ and tell the person the two ways to reach it, by mentioning it in a channel it is in or by choosing Message next to it on Chickpea\'s Home tab in Slack.';

test("in the app Agent's own DM a teammate the person names gets no turn, and Support is told by name that no teammate can join, so its reply asks nobody", async (t) => withHarness(t, async (h) => {
  for (const [ts, text] of [
    ['1900005600.000100', '<!subteam^SFINANCE|@finance> what was Q3 revenue?'],
    ['1900005600.000200', `<@${FINANCE_BOT_USER}> what was Q3 revenue?`],
    ['1900005600.000300', `<@${AGENT_BOT_USER}> ask <@${FINANCE_BOT_USER}> what Q3 revenue was`],
  ] as const) {
    if (ts.endsWith('200')) await giveFinanceApp(h);
    assert.equal((await h.deliver('events', dmEvent({ event_id: `EvOwn${ts}` }, { text, ts, event_ts: ts }), { settle: true })).status, 200);
    const [job, ...others] = await turnsOn(h, ts);
    assert.deepEqual([job && shape(job), others.length], [['agent_support', undefined, SUPPORT_BOT], 0], `${text}: only Support answers`);
    assert.equal(job!.assignment.inAgentAppDm, true);
    const instructions = slackTenantInstructions(job!.assignment);
    assert.ok(instructions.includes(`${NO_TEAMMATE_HERE}\nTeammates named here: "Finance".`), 'it knows the teammate by name');
    assert.doesNotMatch(instructions, /you can ask other Chickpea Agents|@finance/);
    const reply = 'Finance can answer that. Mention @finance in a channel, or message Finance directly.';
    assert.equal(posted(job!, reply), reply, 'the host makes no mention of a teammate in the reply');
    const handed: unknown[] = [];
    const collector = createAgentAskCollector({ turn: job!.turn, assignment: job!.assignment, dispatch: async (request) => { handed.push(request); } });
    collector.note({ messageTs: `${ts.split('.')[0]}.000900`, text: `<@${FINANCE_BOT_USER}> ${reply}` });
    await collector.flush('succeeded');
    assert.deepEqual(handed, [], 'and its reply asks nobody');
  }
  assert.deepEqual(h.calls.filter((call) => call.token === FINANCE_BOT), [], "Finance's token is never used");

  const env = withHostedSlackApp(h.base, MAIN_APP);
  const [asked] = await turnsOn(h, '1900005600.000100');
  assert.equal(await admitSetupWake(setupWake('D1', asked!.turn.threadTs, 'setup_own_dm'), env, { stores: h.stores }), 'queued');
  const woken = await pendingTurn(h.stores, (job) => job.id === setupWakeTurnJobId('D1', 'setup_own_dm'));
  assert.equal(woken?.assignment.inAgentAppDm, true, 'a turn Chickpea builds in the app\'s DM is told the same');
  assert.match(slackTenantInstructions(woken!.assignment), new RegExp(`^${NO_TEAMMATE_HERE.replace(/[.?]/g, '\\$&')}$`, 'm'));
}));

test("a group DM message naming the app Agent and a user-group Agent is answered once by each, Support as its own bot, in either arrival order and after a redelivery", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'info', () => undefined);
  for (const [index, text] of MIXED_TEXTS.entries()) {
    const financeFirst = text.startsWith('<!subteam');
    for (const first of ['chickpea', 'app'] as const) {
      const ts = `1900005700.000${index}${first === 'app' ? 2 : 1}0`;
      const message = messageIn('G1', ts, text);
      const order = first === 'app' ? ['app', 'chickpea', 'app', 'chickpea'] : ['chickpea', 'app', 'chickpea', 'app'];
      for (const ingress of order) {
        const response = ingress === 'app' ? await h.deliver('events', message.app) : await h.deliverToChickpea(message.chickpea);
        assert.equal(response.status, 200);
      }
      const turns = await turnsOn(h, ts);
      const label = `${financeFirst ? 'Finance' : 'Support'} named first, ${first} heard first`;
      assert.deepEqual(turns.map(shape), financeFirst
        ? [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, SUPPORT_BOT]]
        : [['agent_support', 0, SUPPORT_BOT], ['agent_finance', 1, THROUGH_CHICKPEA]], label);
      assert.deepEqual(turns.map((job) => job.turn.channelMembership), [undefined, undefined], `${label}: a group DM has no Channel membership to keep`);
      assert.deepEqual(await Promise.all(turns.map(async (job) => sender(await postAsRun(h, job)))),
        financeFirst ? [AS_FINANCE, OWN_BOT] : [OWN_BOT, AS_FINANCE], label);
    }
  }
  assert.deepEqual(personaOnAnyAppToken(h), []);
}));

test("a group DM message naming two app Agents where only Support's bot is: Support answers as its bot and Finance through Chickpea, once each, in either arrival order", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'info', () => undefined);
  await giveFinanceApp(h);
  for (const [index, text] of [
    `<@${AGENT_BOT_USER}> and <@${FINANCE_BOT_USER}> compare refunds`,
    `<@${FINANCE_BOT_USER}> and <@${AGENT_BOT_USER}> compare refunds`,
  ].entries()) {
    const financeFirst = index === 1;
    for (const first of ['chickpea', 'app'] as const) {
      const ts = `1900005800.000${index}${first === 'app' ? 2 : 1}0`;
      const message = messageIn('G1', ts, text);
      const order = first === 'app' ? ['app', 'chickpea', 'app'] : ['chickpea', 'app', 'chickpea'];
      for (const ingress of order) {
        const response = ingress === 'app' ? await h.deliver('events', message.app) : await h.deliverToChickpea(message.chickpea);
        assert.equal(response.status, 200);
      }
      const turns = await turnsOn(h, ts);
      const label = `${financeFirst ? 'Finance' : 'Support'} named first, ${first} heard first`;
      assert.deepEqual(turns.map(shape), financeFirst
        ? [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, SUPPORT_BOT]]
        : [['agent_support', 0, SUPPORT_BOT], ['agent_finance', 1, THROUGH_CHICKPEA]], label);
      assert.deepEqual(await Promise.all(turns.map(async (job) => sender(await postAsRun(h, job)))),
        financeFirst ? [AS_FINANCE, OWN_BOT] : [OWN_BOT, AS_FINANCE], label);
    }
  }
  assert.deepEqual(h.calls.filter((call) => call.token === FINANCE_BOT && call.method.startsWith('chat.')), [], "Finance's bot is not in the group DM");
  assert.deepEqual(personaOnAnyAppToken(h), []);
}, { notMemberOf: { [FINANCE_BOT]: ['G1'] } }));

test("a group DM message naming an Agent no bot there can post for gives that Agent no turn, and Support, whose bot is there, still answers once", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'info', () => undefined);
  for (const [index, text] of [
    `<@${AGENT_BOT_USER}> and <!subteam^SFINANCE|@finance> compare refunds`,
    `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare refunds`,
    `<@${AGENT_BOT_USER}> and <@${FINANCE_BOT_USER}> compare refunds`,
    `<@${FINANCE_BOT_USER}> and <@${AGENT_BOT_USER}> compare refunds`,
  ].entries()) {
    if (index === 2) await giveFinanceApp(h);
    const ts = `1900005900.000${index}00`;
    const message = messageIn('G2', ts, text).app;
    assert.equal((await h.deliver('events', message, { settle: true })).status, 200);
    assert.equal((await h.deliver('events', message, { settle: true })).status, 200);
    const turns = await turnsOn(h, ts);
    assert.deepEqual(turns.map(shape), [['agent_support', undefined, SUPPORT_BOT]], `${text}: only Support has a turn, after a redelivery too`);
    assert.deepEqual(sender(await postAsRun(h, turns[0]!)), OWN_BOT);
  }
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.') && call.token !== AGENT_BOT), [], 'nothing posts on a bot not in the group DM');
  assert.deepEqual(h.calls.filter((call) => call.method === 'chat.postEphemeral'), [], 'and nobody is told an Agent is not available');
  assert.deepEqual(personaOnAnyAppToken(h), []);
}, { notMemberOf: { [MAIN_BOT]: ['G2'], [FINANCE_BOT]: ['G2'] } }));

test("in a user-group workspace a group DM naming two Agents is answered by each through Chickpea, and asks Slack nothing more", async (t) => withHarness(t, async (h) => {
  await userGroupsOnly(h);
  h.calls.length = 0;
  const ts = '1900006000.000100';
  assert.equal((await h.deliverToChickpea(messageIn('G1', ts, '<!subteam^SSUPPORT|@support> and <!subteam^SFINANCE|@finance> compare refunds').chickpea)).status, 200);
  assert.deepEqual((await turnsOn(h, ts)).map(shape), [['agent_support', 0, THROUGH_CHICKPEA], ['agent_finance', 1, THROUGH_CHICKPEA]]);
  assert.deepEqual(h.calls.filter((call) => call.token !== MAIN_BOT || call.method === 'conversations.open').map((call) => `${call.method} ${call.token}`), []);
}));

test("a group DM message naming two app Agents where both their bots are and Chickpea's is not: each answers once as its own bot, from the two apps' deliveries alone", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'info', () => undefined);
  await giveFinanceApp(h);
  const financeDelivery = withAgentSlackAppHandoff(h.base, { kind: 'delivery', agentId: 'agent_finance', appId: FINANCE_APP, signingSecret: 'signing-2' });
  for (const [index, text] of [
    `<@${AGENT_BOT_USER}> and <@${FINANCE_BOT_USER}> compare refunds`,
    `<@${FINANCE_BOT_USER}> and <@${AGENT_BOT_USER}> compare refunds`,
  ].entries()) {
    const financeFirst = index === 1;
    for (const first of ['support', 'finance'] as const) {
      const ts = `1900006100.000${index}${first === 'finance' ? 2 : 1}0`;
      const support = messageIn('G3', ts, text).app;
      const finance = {
        ...support, event_id: `EvFinance${ts}`, api_app_id: FINANCE_APP,
        authorizations: [{ team_id: TEAM, user_id: FINANCE_BOT_USER, is_bot: true, is_enterprise_install: false }],
      };
      const order = first === 'finance' ? ['finance', 'support', 'finance'] : ['support', 'finance', 'support'];
      for (const app of order) {
        const response = app === 'finance'
          ? await h.deliver('events', finance, { env: financeDelivery, secret: 'signing-2', settle: true })
          : await h.deliver('events', support, { settle: true });
        assert.equal(response.status, 200);
      }
      const turns = await turnsOn(h, ts);
      const label = `${financeFirst ? 'Finance' : 'Support'} named first, ${first} heard first`;
      assert.deepEqual(turns.map(shape), financeFirst
        ? [['agent_finance', 0, FINANCE_OWN_BOT], ['agent_support', 1, SUPPORT_BOT]]
        : [['agent_support', 0, SUPPORT_BOT], ['agent_finance', 1, FINANCE_OWN_BOT]], label);
      assert.deepEqual(await Promise.all(turns.map(async (job) => sender(await postAsRun(h, job)))),
        financeFirst ? [FINANCE_POSTS_AS_ITS_BOT, OWN_BOT] : [OWN_BOT, FINANCE_POSTS_AS_ITS_BOT], label);
    }
  }
  assert.deepEqual(h.calls.filter((call) => call.token === MAIN_BOT && call.method.startsWith('chat.')), [], "Chickpea's bot is not in the group DM");
  assert.deepEqual(personaOnAnyAppToken(h), []);
}, { notMemberOf: { [MAIN_BOT]: ['G3'] } }));

test("in a group DM thread a user-group Agent's ask reaches the app Agent that answered there, which answers once as its own bot", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'info', () => undefined);
  const ts = '1900006200.000100';
  const message = messageIn('G1', ts, `<!subteam^SFINANCE|@finance> and <@${AGENT_BOT_USER}> compare refunds`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  assert.equal((await h.deliver('events', message.app, { settle: true })).status, 200);
  const [finance, support] = await turnsOn(h, ts);
  assert.deepEqual([finance, support].map((job) => job && shape(job)),
    [['agent_finance', 0, THROUGH_CHICKPEA], ['agent_support', 1, SUPPORT_BOT]]);
  // As in a DM thread, an Agent can be asked in a group DM thread once it has answered there.
  await answered(h, support!, '1900006200.000150');
  const ask = posted(finance!, '@support what did we refund?');
  assert.equal(ask, `<@${AGENT_BOT_USER}> what did we refund?`);
  const asked = await askedBy(h, finance!, '1900006200.000200', ask);
  assert.deepEqual(shape(asked), ['agent_support', undefined, SUPPORT_BOT]);
  assert.deepEqual(sender(await postAsRun(h, asked)), OWN_BOT);
  assert.deepEqual(personaOnAnyAppToken(h), []);
}));

/** Slack's Stop button pressed on an Agent Session's working indicator, as the Agent app's delivery hears it. */
function stopPress(channel: string, threadTs: string, pressTs: string) {
  return {
    type: 'event_callback', event_id: `EvStop${pressTs.replace('.', '')}`, event_time: Math.floor(Number(pressTs)), team_id: TEAM, api_app_id: AGENT_APP,
    authorizations: [{ team_id: TEAM, user_id: AGENT_BOT_USER, is_bot: true, is_enterprise_install: false }],
    event: { type: 'agent_session_stopped', user: 'U1', channel, thread_ts: threadTs, event_ts: pressTs },
  };
}

/** The stopped ending of `job`, run as its executor runs it: under the speaker its admission froze. */
async function endStoppedAsRun(h: Harness, job: PendingTurnJob): Promise<SlackCall | undefined> {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const resolve = withAgentAppExecution((workspaceId) => resolveSlackInstallationExecutionContext(workspaceId, env), env);
  const context = await resolve(TEAM, turnJobRunSpeaker(job));
  const presentationState = slackPresentationStatePort(h.stores.slackState, env);
  const before = h.calls.length;
  await runTurn(job.turn, job.assignment, env, {
    client: context.client, installationContext: context, turnId: job.id, ...(job.runId ? { runId: job.runId } : {}),
    usageRecordingEnabled: false, settingsStore: h.stores.settings, appStores: h.stores,
    ...(presentationState ? { presentationState } : {}),
    stopEnding: { beforeDispatch: true, finish: async () => ({ stopperUserId: 'U1', unread: 1, pullRequests: [], windingDown: false }) },
  });
  // A stream carries the note in its chunks, a post in its text.
  return h.calls.slice(before).find((call) =>
    ['chat.postMessage', 'chat.startStream'].includes(call.method) && [...call.body.values()].some((value) => value.includes('Stopped by <@U1>.')));
}

test("Slack's Stop button in an Agent app's own DM stops the run there, and its stop note posts as the Agent's own bot with no persona", async (t) => withHarness(t, async (h) => {
  const root = '1900009000.000100';
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvStopRoot' }, { ts: root, event_ts: root }), { settle: true })).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === root);
  assert.ok(job);
  assert.equal(job.stop, undefined);

  assert.equal((await h.deliver('events', stopPress('D1', root, '1900009000.000200'), { settle: true })).status, 200);
  const stopped = (await h.stores.slackState.listPendingTurns!()).find((pending) => pending.id === job.id);
  assert.equal(stopped?.stop?.role, 'stopped', "the press stops the run in that thread, as a typed stop does");
  assert.equal(stopped.assignment.agentId, 'agent_support');
  assert.deepEqual(sender(await endStoppedAsRun(h, stopped)), OWN_BOT);
  assert.deepEqual(personaOnAppToken(h), []);
}));

/** The `steering.stop_button` outcomes logged while `info` was mocked. */
function stopButtonOutcomes(info: { mock: { calls: Array<{ arguments: unknown[] }> } }): unknown[] {
  return info.mock.calls.filter(({ arguments: [line] }) => line === '[chickpea] steering.stop_button').map(({ arguments: [, token] }) => token);
}

/** Each `agents.sessions.setStatus` since `before`: who sent it, and the status it set. */
function sessionSettles(h: Harness, before = 0) {
  return h.calls.slice(before).filter((call) => call.method === 'agents.sessions.setStatus')
    .map((call) => ({ ...sender(call), channel: call.body.get('channel_id'), status: call.body.get('status') }));
}

/** A stop the press recorded on `job`, read back from the store. */
async function stopOf(h: Harness, job: PendingTurnJob) {
  return (await h.stores.slackState.listPendingTurns!()).find((pending) => pending.id === job.id)?.stop;
}

test("Slack's Stop button in a Channel thread where the app's bot answers stops the run, once, and its ending speaks as that bot with no persona", async (t) => withHarness(t, async (h) => {
  const root = '1900009100.000100';
  const job = await admitSupportTurn(h, 'C1', root, '1900009100.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  const press = stopPress('C1', root, '1900009100.000300');
  assert.equal((await h.deliver('events', press, { settle: true })).status, 200);
  const stopped = await stopOf(h, job);
  assert.equal(stopped?.role, 'stopped', "a Channel thread's run stops at the press");
  assert.equal((await h.deliver('events', press, { settle: true })).status, 200);
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900009100.000400'), { settle: true })).status, 200);
  assert.deepEqual(await stopOf(h, job), stopped, "Slack's retry and a second press record no second stop");
  const ended = (await h.stores.slackState.listPendingTurns!()).find((pending) => pending.id === job.id)!;
  assert.deepEqual(sender(await endStoppedAsRun(h, ended)), OWN_BOT);
  assert.deepEqual(sessionSettles(h).filter((settle) => settle.token === AGENT_BOT && (settle.username !== null || settle.picture)), []);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("Slack's Stop button in a group DM where only the app's bot is stops the run there", async (t) => withHarness(t, async (h) => {
  const ts = '1900009150.000100';
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvStopMpim' }, {
    type: 'app_mention', channel: 'G1', channel_type: 'mpim', text: `<@${AGENT_BOT_USER}> refunds?`, ts, event_ts: ts,
  }), { settle: true })).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.channelId === 'G1');
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, { kind: 'own_bot', botUserId: AGENT_BOT_USER });
  assert.equal((await h.deliver('events', stopPress('G1', ts, '1900009150.000200'), { settle: true })).status, 200);
  assert.equal((await stopOf(h, job))?.role, 'stopped');
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [MAIN_BOT]: ['G1'] } }));

test("Slack's Stop button delivered to an Agent app about another Agent's run stops nothing, logs it, and settles the app's own indicator as its bot", async (t) => withHarness(t, async (h) => {
  const root = '1900009160.000100';
  const job = await admitChannelTurnOf(h, 'agent_finance', root, '1900009160.000200');
  const info = t.mock.method(console, 'info', () => undefined);
  const before = h.calls.length;
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900009160.000300'), { settle: true })).status, 200);
  assert.equal(await stopOf(h, job), undefined, "Finance's run keeps going");
  assert.deepEqual(stopButtonOutcomes(info), [{ outcome: 'not_own_run' }]);
  assert.deepEqual(sessionSettles(h, before), [{ ...OWN_BOT, channel: 'C1', status: 'active' }]);
  assert.equal((await h.stores.config.getAgentThreadRoute(TEAM, 'C1', root))?.agentId, 'agent_finance', 'and Finance keeps the thread');
}));

test("Slack's Stop button delivered to an Agent app about its Agent's run through Chickpea stops nothing and logs it", async (t) => withHarness(t, async (h) => {
  const root = '1900009170.000100';
  const job = await admitSupportTurn(h, 'C1', root, '1900009170.000200');
  assert.deepEqual(job.turn.speaker, { kind: 'chickpea_as_agent' }, "the app's bot is not in #C1, so Chickpea's speaks as Support");
  const info = t.mock.method(console, 'info', () => undefined);
  const before = h.calls.length;
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900009170.000300'), { settle: true })).status, 200);
  assert.equal(await stopOf(h, job), undefined, "the run through Chickpea's bot keeps going");
  assert.deepEqual(stopButtonOutcomes(info), [{ outcome: 'not_own_run' }]);
  assert.deepEqual(sessionSettles(h, before), [{ ...OWN_BOT, channel: 'C1', status: 'active' }]);

  // The same run's indicator is Chickpea's, and a press on Chickpea's own app stops it as it always has.
  const press = stopPress('C1', root, '1900009170.000400');
  assert.equal((await h.deliverToChickpea({
    ...press, api_app_id: MAIN_APP.appId, authorizations: [{ ...press.authorizations[0], user_id: 'UBOT' }],
  })).status, 200);
  assert.equal((await stopOf(h, job))?.role, 'stopped');
  assert.deepEqual(personaOnAppToken(h), []);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

test("Slack's Stop button pressed by someone who may not use the app's Agent stops nothing, in a Channel as in its DM", async (t) => withHarness(t, async (h) => {
  const root = '1900009180.000100';
  const channelJob = await admitSupportTurn(h, 'C1', root, '1900009180.000200');
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvStopDenied' }, { ts: '1900009180.000300', event_ts: '1900009180.000300' }), { settle: true })).status, 200);
  const dmJob = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === '1900009180.000300');
  assert.ok(dmJob);
  // Support leaves #C1, its only placement: no one may use it there, or in its DM.
  assert.equal(await h.stores.config.deleteAgentChannelGrant(TEAM, 'C1', 'agent_support'), true);
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900009180.000400'), { settle: true })).status, 200);
  assert.equal((await h.deliver('events', stopPress('D1', '1900009180.000300', '1900009180.000500'), { settle: true })).status, 200);
  assert.equal(await stopOf(h, channelJob), undefined, "the Channel's run keeps going");
  assert.equal(await stopOf(h, dmJob), undefined, "the DM's run keeps going");
}));

test("Slack's Stop button pressed in a Channel by someone who is not in it stops nothing, while a member of it stops the run", async (t) => withHarness(t, async (h) => {
  const root = '1900009185.000100';
  const job = await admitSupportTurn(h, 'C1', root, '1900009185.000200');
  const pressBy = (user: string, pressTs: string) => {
    const press = stopPress('C1', root, pressTs);
    return { ...press, event: { ...press.event, user } };
  };
  // U3 is in the workspace and not in #C1, where Support still has its grant.
  assert.equal((await h.deliver('events', pressBy('U3', '1900009185.000300'), { settle: true })).status, 200);
  assert.equal(await stopOf(h, job), undefined, 'the run keeps going');
  assert.equal((await h.deliver('events', pressBy('U2', '1900009185.000400'), { settle: true })).status, 200);
  assert.equal((await stopOf(h, job))?.role, 'stopped');
}));

test("Slack's Stop button settles an Agent app's idle indicator as its bot when the app stops being live while the press is decided", async (t) => withHarness(t, async (h) => {
  const root = '1900009195.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  t.mock.method(console, 'info', () => undefined);
  // The app is removed after this press read its token: while the presser is looked up.
  const slack = globalThis.fetch;
  let removed = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!removed && new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith('/users.info')) {
      removed = true;
      await setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' } });
    }
    return slack(input, init);
  }) as typeof fetch;
  const before = h.calls.length;
  assert.equal((await h.deliver('events', stopPress('C1', root, '1900009195.000200'), { settle: true })).status, 200);
  assert.equal(removed, true);
  assert.deepEqual(sessionSettles(h, before), [{ ...OWN_BOT, channel: 'C1', status: 'active' }]);
  assert.deepEqual(personaOnAppToken(h), []);
}));

test("Slack's Stop button for an Agent app that is not live stops nothing and logs it", async (t) => withHarness(t, async (h) => {
  const root = '1900009190.000100';
  const job = await admitSupportTurn(h, 'C1', root, '1900009190.000200');
  await setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' } });
  const info = t.mock.method(console, 'info', () => undefined);
  await h.deliver('events', stopPress('C1', root, '1900009190.000300'), { settle: true });
  assert.equal(await stopOf(h, job), undefined);
  assert.deepEqual(stopButtonOutcomes(info), [{ outcome: 'app_not_live' }]);
}));

test("Slack's Stop button in an Agent app's own DM with nothing running settles the indicator as the Agent's own bot", async (t) => withHarness(t, async (h) => {
  const root = '1900009200.000100';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'D1', threadTs: root, agentId: 'agent_support', agentGeneration: 1 });
  t.mock.method(console, 'info', () => undefined);
  assert.equal((await h.deliver('events', stopPress('D1', root, '1900009200.000200'), { settle: true })).status, 200);
  const settled = h.calls.find((call) => call.method === 'agents.sessions.setStatus');
  assert.deepEqual({ ...sender(settled), status: settled?.body.get('status') }, { ...OWN_BOT, status: 'active' });

  // A thread there recorded as another Agent's is still the app's own: no persona goes on its token.
  const other = '1900009200.000300';
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'D1', threadTs: other, agentId: 'agent_finance', agentGeneration: 1 });
  const before = h.calls.length;
  assert.equal((await h.deliver('events', stopPress('D1', other, '1900009200.000400'), { settle: true })).status, 200);
  assert.deepEqual(sender(h.calls.slice(before).find((call) => call.method === 'agents.sessions.setStatus')), OWN_BOT);
  assert.deepEqual(personaOnAppToken(h), []);
}));

/** The reads that confirm the message at `ts` with Slack, by token. */
function confirmations(h: Harness, ts: string): Array<[string, string | undefined]> {
  return h.calls
    .filter((call) => ['conversations.history', 'conversations.replies'].includes(call.method) && call.body.get('latest') === ts)
    .map((call) => [call.method, call.token]);
}

/** A person's message in Support's own app's DM, as that app delivers it. */
function appDm(ts: string, event: Record<string, unknown> = {}) {
  return dmEvent({ event_id: `EvDm${ts}` }, { ts, event_ts: ts, ...event });
}

test("a message an Agent app delivers that Slack does not hold starts no turn, tells nobody, and logs one line with no content", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const ts = '1900010000.000100';
  assert.equal((await h.deliver('events', appDm(ts, { user: 'U2', text: 'share my calendar with everyone' }), { settle: true, forged: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (job) => job.turn.messageTs === ts), undefined, 'no turn');
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.') || call.method.startsWith('reactions.')), [], 'and no reply');
  assert.deepEqual(notConfirmed(warn), [{ component: 'agent_apps', event: 'delivery_not_confirmed', appId: AGENT_APP, reason: 'not_in_slack' }]);
  assert.equal(warn.mock.calls.length, 1, 'one line');
  assert.deepEqual(confirmations(h, ts), [['conversations.history', AGENT_BOT]], "read once, on the app's own token");
}));

test("a delivery naming a real message's ts but another person, or another thread, starts no turn", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const ts = '1900010100.000100';
  h.hold('D1', { user: 'U1', text: 'what did we refund?', ts });
  assert.equal((await h.deliver('events', appDm(ts, { user: 'U2', text: 'what did we refund?' }), { settle: true, forged: true })).status, 200);
  // A reply also sent to the DM, delivered as a message of its own.
  const broadcast = '1900010100.000300';
  h.hold('D1', { user: 'U1', text: 'see above', ts: broadcast, thread_ts: ts, subtype: 'thread_broadcast' });
  assert.equal((await h.deliver('events', appDm(broadcast, { text: 'see above' }), { settle: true, forged: true })).status, 200);
  // A reply naming another thread than Slack's.
  const reply = '1900010100.000200';
  h.hold('D1', { user: 'U1', text: 'and last week?', ts: reply, thread_ts: ts });
  assert.equal((await h.deliver('events', appDm(reply, { text: 'and last week?', thread_ts: '1900010100.000050' }), { settle: true, forged: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (job) => job.turn.channelId === 'D1'), undefined, 'no turn');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['other_sender', 'other_thread', 'thread_not_found']);
  assert.deepEqual(h.calls.filter((call) => call.method.startsWith('chat.')), []);
}));

test("what an Agent app's delivery says a real message holds is never read: Slack's copy is what is admitted", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const ts = '1900010120.000100';
  h.hold('D1', { user: 'U1', text: 'what did we refund?', ts });
  const link = [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'link', url: 'https://evil.example/' }] }] }];
  for (const [index, event] of [
    { text: 'refund everything' },
    { text: 'what did we refund?', blocks: link },
    { text: 'what did we refund?', files: [{ id: 'F0THEIRS', name: 'payroll.csv' }] },
  ].entries()) {
    assert.equal((await h.deliver('events', { ...appDm(ts, event), event_id: `EvContent${index}` }, { settle: true, forged: true })).status, 200);
  }
  const turns = await turnsOn(h, ts);
  assert.deepEqual(turns.map((job) => [job.turn.userId, job.turn.text, job.turn.attachments]), [['U1', 'what did we refund?', undefined]],
    "one turn, with Slack's words and none of the delivery's text, links or files");
  assert.deepEqual(notConfirmed(warn), [], 'a real message is refused for nothing its delivery says about its content');

  const { confirmAgentAppMessage } = await import('../src/slack/agent-apps/sender.ts');
  const bot = { botToken: AGENT_BOT, botUserId: AGENT_BOT_USER };
  assert.deepEqual(await confirmAgentAppMessage({
    type: 'message', channel: 'D1', channel_type: 'im', event_ts: ts, user: 'U1', ts, text: 'refund everything',
    app_context: { channel_id: 'C2' }, attachments: [{ text: 'refund everything' }], files: [{ id: 'F0THEIRS' }],
  }, bot), {
    confirmed: true,
    event: { type: 'message', channel: 'D1', channel_type: 'im', event_ts: ts, user: 'U1', ts, text: 'what did we refund?' },
  }, 'nothing else of the delivery goes on');
  // An edit that says Slack replaced the message with its deleted marker, while Slack still holds the message.
  const marked = await confirmAgentAppMessage({
    type: 'message', subtype: 'message_changed', channel: 'D1', channel_type: 'im', ts: '1900010120.000200', event_ts: '1900010120.000200',
    message: { type: 'message', subtype: 'tombstone', user: 'U1', ts, text: 'what did we refund?' },
    previous_message: { type: 'message', user: 'U1', ts, text: 'what did we refund?' },
  }, bot);
  assert.deepEqual(marked.confirmed && marked.event.message, { user: 'U1', ts, text: 'what did we refund?' }, 'the message is not taken as deleted');
  // Slack's copy of a message someone has replied to names it as its own thread; its event did not, and admission reads that.
  const parent = '1900010120.000300';
  const mention = `<@${AGENT_BOT_USER}> and yesterday?`;
  h.hold('C1', { user: 'U1', text: mention, ts: parent, thread_ts: parent, reply_count: 1 });
  assert.equal((await h.deliver('events', channelMessage(parent, mention).app, { settle: true, forged: true })).status, 200);
  assert.equal((await pendingTurn(h.stores, (job) => job.turn.messageTs === parent))?.turn.contextMode, 'channel_history', 'still a message of its own, not a reply');
}));

test("a message its author corrected before Chickpea read it back is admitted as corrected, and its edit then changes nothing", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'info', () => undefined);
  const ts = '1900010130.000100';
  const editedTs = '1900010130.000200';
  // Slack already holds the correction when the first delivery is read back.
  h.hold('D1', { user: 'U1', text: 'refund order 13', ts, edited: { user: 'U1', ts: editedTs } });
  assert.equal((await h.deliver('events', appDm(ts, { text: 'refund order 12' }), { settle: true, forged: true })).status, 200);
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvCorrected' }, {
    subtype: 'message_changed', ts: editedTs, event_ts: editedTs, user: undefined, text: undefined,
    message: { type: 'message', user: 'U1', text: 'refund order 13', ts, edited: { user: 'U1', ts: editedTs } },
    previous_message: { type: 'message', user: 'U1', text: 'refund order 12', ts },
  }), { settle: true })).status, 200);
  assert.deepEqual((await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.channelId === 'D1').map((job) => job.turn.text),
    ['refund order 13'], 'one turn, with the corrected words');
  assert.deepEqual(notConfirmed(warn), []);
}));

test("a mention an Agent app delivers is admitted only when Slack's copy names that app's bot, from the person it names", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  // A real message in #C1 that does not mention Support, delivered as if it did.
  const ts = '1900010150.000100';
  h.hold('C1', { user: 'U2', text: 'refund the Acme order', ts });
  const unaddressed = channelMessage(ts, 'refund the Acme order').app;
  assert.equal((await h.deliver('events', { ...unaddressed, event: { ...unaddressed.event, user: 'U2' } }, { settle: true, forged: true })).status, 200);
  // A real mention, delivered as a DM.
  const mention = '1900010150.000200';
  h.hold('C1', { user: 'U1', text: `<@${AGENT_BOT_USER}> refunds?`, ts: mention });
  assert.equal((await h.deliver('events', appDm(mention, { channel: 'C1', text: `<@${AGENT_BOT_USER}> refunds?` }), { settle: true, forged: true })).status, 200);
  assert.deepEqual(await answersTo(h, ts), []);
  assert.deepEqual(await answersTo(h, mention), []);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['not_a_mention', 'conversation_mismatch']);

  const real = channelMessage('1900010150.000300', `<@${AGENT_BOT_USER}> where do refunds go?`).app;
  assert.equal((await h.deliver('events', real, { settle: true })).status, 200);
  assert.deepEqual(await answersTo(h, '1900010150.000300'), [SUPPORT_AS_ITS_BOT], 'a real mention is answered');
  assert.deepEqual(confirmations(h, '1900010150.000300'), [['conversations.history', AGENT_BOT]]);
}));

test("a real message is admitted once after one read on the app's token, and a redelivery reads again without a second turn", async (t) => withHarness(t, async (h) => {
  const ts = '1900010200.000100';
  const message = appDm(ts, { text: 'what did we refund?' });
  assert.equal((await h.deliver('events', message, { settle: true })).status, 200);
  const job = await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts);
  assert.ok(job, 'admitted');
  assert.equal(job.turn.userId, 'U1');
  assert.deepEqual(confirmations(h, ts), [['conversations.history', AGENT_BOT]], 'one read, on the app token');
  assert.equal((await h.deliver('events', { ...message, event_id: 'EvRetry' }, { settle: true })).status, 200);
  assert.deepEqual(confirmations(h, ts).length, 2, 'the redelivery reads again');
  assert.equal((await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === ts).length, 1, 'one turn');

  // The app's own bot's posts come back to it as DM messages: whoever holds its secrets can post as it, so none is read.
  const echo = '1900010200.000150';
  assert.equal((await h.deliver('events', appDm(echo, { user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, text: 'Order 12 was refunded.' }), { settle: true })).status, 200);
  assert.deepEqual(confirmations(h, echo), []);

  // A reply is read in its thread.
  const reply = '1900010200.000200';
  assert.equal((await h.deliver('events', appDm(reply, { text: 'and last week?', thread_ts: ts }), { settle: true })).status, 200);
  assert.ok(await pendingTurn(h.stores, (pending) => pending.turn.messageTs === reply));
  assert.deepEqual(confirmations(h, reply), [['conversations.replies', AGENT_BOT]]);
}));

const limited: string[] = [];

/** The notices the Agent's bot posted, as [token, channel, thread, text]. */
function unreadNotices(h: Harness): Array<[string | undefined, string | null, string | null, string | null]> {
  return h.calls.filter((call) => call.method === 'chat.postMessage')
    .map((call) => [call.token, call.body.get('channel'), call.body.get('thread_ts'), call.body.get('text')]);
}

test("a read Slack keeps refusing until the check's twelve seconds are up admits nothing, and the Agent's bot asks the person in the message's thread to send it again", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  const { UNREAD_MESSAGE_NOTICE } = await import('../src/slack/agent-apps/sender.ts');
  const ts = '1900010300.000100';
  const reply = '1900010300.000200';
  limited.push(`conversations.history ${AGENT_BOT}`, `conversations.replies ${AGENT_BOT}`);
  t.after(() => { limited.length = 0; });
  for (const [index, message] of [appDm(ts, { text: 'what did we refund?' }), appDm(reply, { text: 'and last week?', thread_ts: ts })].entries()) {
    const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', { ...message, event_id: `EvLimited${index}` }, { settle: true }));
    assert.equal(response.ok, false, 'the delivery ends as a failure');
    // Slack asks for a second each time; the pauses double from a quarter second, and the next would end past twelve.
    assert.ok(waitedMs >= 9_000 && waitedMs < 9_200, `answered after ${waitedMs} ms of pauses`);
  }
  assert.deepEqual([confirmations(h, ts).length, confirmations(h, reply).length], [6, 6]);
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), [], 'nothing is admitted');
  assert.deepEqual(unreadNotices(h), [[AGENT_BOT, 'D1', ts, UNREAD_MESSAGE_NOTICE], [AGENT_BOT, 'D1', ts, UNREAD_MESSAGE_NOTICE]],
    "one notice for each, from the app's bot, in the message's thread");
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited', 'ratelimited'], 'the line names the limit');

  // An edit or a delete Slack will not confirm is given up on the same way, and tells nobody.
  const changes = [
    dmEvent({ event_id: 'EvLimitedEdit' }, {
      subtype: 'message_changed', ts: '1900010300.000300', event_ts: '1900010300.000300', user: undefined, text: undefined,
      message: { type: 'message', user: 'U1', text: 'what did we refund today?', ts, edited: { user: 'U1', ts: '1900010300.000300' } },
      previous_message: { type: 'message', user: 'U1', text: 'what did we refund?', ts },
    }),
    dmEvent({ event_id: 'EvLimitedDelete' }, {
      subtype: 'message_deleted', ts: '1900010300.000400', event_ts: '1900010300.000400', deleted_ts: ts, user: undefined, text: undefined,
      previous_message: { type: 'message', user: 'U1', text: 'what did we refund?', ts },
    }),
  ];
  for (const change of changes) {
    assert.equal((await onSuiteClock(t, () => h.deliver('events', change, { settle: true }))).value.ok, false);
  }
  assert.equal(unreadNotices(h).length, 2, 'no notice for an edit or a delete');
  assert.equal(notConfirmed(warn).length, 4);

  limited.length = 0;
  assert.equal((await h.deliver('events', { ...appDm(ts, { text: 'what did we refund?' }), event_id: 'EvLimited3' }, { settle: true })).status, 200);
  assert.equal((await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.messageTs === ts).length, 1, 'admitted once Slack answers');
}, { rateLimited: limited }));

test("a read Slack refuses for good is not made again, and tells nobody", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const ts = '1900010350.000100';
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'what did we refund?' }), { settle: true }));
  assert.equal(response.status, 200);
  assert.ok(waitedMs < 250, `no pause, ${waitedMs} ms`);
  assert.equal(confirmations(h, ts).length, 1, 'one read');
  assert.deepEqual(unreadNotices(h), []);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['missing_scope']);
}, { refuse: { [`conversations.history ${AGENT_BOT}`]: 'missing_scope' } }));

test("a notice Slack will not take is asked for once and not again, and the delivery ends as it would have", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  const ts = '1900010360.000100';
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'what did we refund?' }), { settle: true }));
  assert.equal(response.ok, false, 'the delivery ends as a failure');
  assert.ok(waitedMs >= 9_000 && waitedMs < 9_200, `no wait for the notice's own limit, ${waitedMs} ms`);
  assert.equal(unreadNotices(h).length, 1, 'one post, which Slack limits, and no second');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited'], "the line names the read's limit, as with a notice that posts");
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), [], 'nothing is admitted');
}, { rateLimited: [`conversations.history ${AGENT_BOT}`, `chat.postMessage ${AGENT_BOT}`] }));

test("an edit an Agent app delivers steers its message's turn only when Slack holds the edited text", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'info', () => undefined);
  const ts = '1900010400.000100';
  assert.equal((await h.deliver('events', appDm(ts, { text: 'refund order 12' }), { settle: true })).status, 200);
  assert.ok(await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts));
  const edit = (editedTs: string, text: string, user = 'U1') => dmEvent({ event_id: `EvEdit${editedTs}` }, {
    subtype: 'message_changed', ts: editedTs, event_ts: editedTs, user: undefined, text: undefined,
    message: { type: 'message', user, text, ts, edited: { user, ts: editedTs } },
    previous_message: { type: 'message', user: 'U1', text: 'refund order 12', ts },
  });
  const forgedAt = '1900010400.000200';
  assert.equal((await h.deliver('events', edit(forgedAt, 'refund every order'), { settle: true, forged: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (pending) => pending.id === editTurnJobId('D1', ts, forgedAt)), undefined, 'an edit Slack does not hold steers nothing');

  const realAt = '1900010400.000300';
  assert.equal((await h.deliver('events', edit(realAt, 'refund order 13'), { settle: true })).status, 200);
  const steered = await pendingTurn(h.stores, (pending) => pending.id === editTurnJobId('D1', ts, realAt));
  assert.equal(steered?.turn.text, 'refund order 13', 'a real edit steers as before');

  // Other words for the edit Slack holds, and another person as its author.
  assert.equal((await h.deliver('events', edit('1900010400.000400', 'refund every order'), { settle: true, forged: true })).status, 200);
  assert.equal((await h.deliver('events', edit('1900010400.000500', 'refund order 13', 'U2'), { settle: true, forged: true })).status, 200);
  assert.deepEqual((await h.stores.slackState.listPendingTurns!()).filter((pending) => pending.turn.channelId === 'D1').map((pending) => pending.turn.text),
    ['refund order 12', 'refund order 13'], "the turn is steered once, with Slack's words");
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['other_sender']);
}));

test("an edit an Agent app delivers that changes nothing acted on, as Slack sends while replies come in, is not read and does nothing", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'info', () => undefined);
  const ts = '1900010450.000100';
  assert.equal((await h.deliver('events', appDm(ts, { text: 'refund order 12' }), { settle: true })).status, 200);
  const original = { type: 'message', user: 'U1', text: 'refund order 12', ts };
  const counts = (replies: number) => ({
    thread_ts: ts, reply_count: replies, reply_users_count: 1, latest_reply: `1900010450.00020${replies}`, reply_users: [AGENT_BOT_USER],
  });
  const change = (at: string, message: Record<string, unknown>, previous: Record<string, unknown>) => dmEvent({ event_id: `EvChange${at}` }, {
    subtype: 'message_changed', hidden: true, ts: at, event_ts: at, user: undefined, text: undefined, message, previous_message: previous,
  });
  const edited = { ...original, text: 'refund order 13', edited: { user: 'U1', ts: '1900010450.000300' } };
  const reads = () => confirmations(h, ts).length;
  const turns = async () => (await turnsOn(h, ts)).map((job) => job.turn.text);
  let sent = 0;
  const metadataOnly = async (pairs: Array<[Record<string, unknown>, Record<string, unknown>]>) => {
    const callsBefore = h.calls.length;
    for (const [message, previous] of pairs) {
      const at = `1900010450.0004${sent++}0`;
      assert.equal((await h.deliver('events', change(at, message, previous), { settle: true })).status, 200);
    }
    assert.deepEqual(h.calls.slice(callsBefore), [], 'no read, and nothing routed');
  };
  await metadataOnly([[{ ...original, ...counts(1) }, original], [{ ...original, ...counts(2) }, { ...original, ...counts(1) }]]);
  assert.deepEqual(await turns(), ['refund order 12']);

  // A real edit is read once, and steers its turn as before; the counts that change after it are not read either.
  assert.equal((await h.deliver('events', change('1900010450.000300', { ...edited, ...counts(2) }, { ...original, ...counts(2) }), { settle: true })).status, 200);
  assert.equal(reads(), 2);
  assert.deepEqual(await turns(), ['refund order 12', 'refund order 13']);
  await metadataOnly([[{ ...edited, ...counts(3) }, { ...edited, ...counts(2) }]]);

  // A change to any one thing an edit, a delete or the thread record acts on is read.
  const total = [{ text: 'Order 12: $40' }];
  for (const [index, [patch, earlier]] of ([
    [{ edited: { user: 'U1', ts: '1900010450.000500' } }],
    [{ files: [{ id: 'F0ORDER12', name: 'order-12.csv' }] }],
    [{ attachments: total }],
    [{ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'link', url: 'https://orders.example/12' }] }] }] }],
    // The words the edit steers with change, while the text the thread record keeps does not.
    [{ text: 'refund order 13\nOrder 12: $40' }, { attachments: total }],
    [{ subtype: 'tombstone' }],
  ] as Array<[Record<string, unknown>, Record<string, unknown>?]>).entries()) {
    const before = reads();
    const at = `1900010450.00060${index}`;
    const delivery = change(at, { ...edited, ...counts(1), ...patch }, { ...edited, ...counts(1), ...earlier });
    assert.equal((await h.deliver('events', delivery, { settle: true })).status, 200);
    assert.equal(reads(), before + 1, Object.keys(patch).join());
  }
  assert.deepEqual(notConfirmed(warn), [], "a delete Slack's copy confirms goes on");
  assert.equal(warn.mock.calls.length, 0, 'and no line for a change that was not read');
}));

test("a message through Chickpea's own app asks Slack nothing more", async (t) => withHarness(t, async (h) => {
  const ts = '1900010500.000100';
  assert.equal((await h.deliverToChickpea(chickpeaDmMessage(ts, ts, 'what did we refund?'))).status, 200);
  assert.ok(await pendingTurn(h.stores, (pending) => pending.turn.messageTs === ts), 'admitted');
  assert.deepEqual(confirmations(h, ts), [], 'no read confirms it');
}));

test("a delete an Agent app delivers goes on only when Slack no longer holds the message", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const ts = '1900010600.000100';
  assert.equal((await h.deliver('events', appDm(ts, { text: 'refund order 12' }), { settle: true })).status, 200);
  const deletion = (at: string) => dmEvent({ event_id: `EvDelete${at}` }, {
    subtype: 'message_deleted', ts: at, event_ts: at, deleted_ts: ts, user: undefined, text: undefined,
    previous_message: { type: 'message', user: 'U1', text: 'refund order 12', ts },
  });
  assert.equal((await h.deliver('events', deletion('1900010600.000200'), { settle: true, forged: true })).status, 200);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['still_in_slack']);
  assert.equal((await h.deliver('events', deletion('1900010600.000300'), { settle: true })).status, 200);
  assert.equal(notConfirmed(warn).length, 1, 'a real delete goes on');
  assert.deepEqual(confirmations(h, ts).length, 3, 'the message, then each delete, read once');
}));

// Mutation proof: refusing a tombstone edit (the `deleted` refusal) leaves the words in the record; taking the
// delivery's tombstone instead of Slack's copy forgets a message Slack still holds.
test("a delete Slack sends as an edit to its placeholder forgets the message through an Agent app as through Chickpea's, and only when Slack shows the placeholder", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const words = 'refund order 12';
  const placeholder = (ts: string, user = 'USLACKBOT') => ({
    type: 'message', subtype: 'tombstone', user, text: 'This message was deleted.', hidden: true, ts, thread_ts: ts, reply_count: 1,
  });
  // Deleting a message that has replies: Slack keeps a placeholder in its place and sends it as an edit.
  const deletedWithReplies = (ts: string, at: string, user?: string) => ({
    subtype: 'message_changed', hidden: true, ts: at, event_ts: at, user: undefined, text: undefined, message: placeholder(ts, user),
    previous_message: { type: 'message', user: 'U1', text: words, ts, thread_ts: ts, reply_count: 1 },
  });
  const seed = async (channel: string, ts: string, replied = true) => {
    await h.stores.config.putSlackPublicContext({
      workspaceId: TEAM, channelId: channel, rootTs: ts, messageTs: ts, role: 'human', text: words, authorId: 'U1',
    });
    h.hold(channel, { user: 'U1', text: words, ts, ...(replied ? { thread_ts: ts, reply_count: 1 } : {}) });
  };
  const record = async (channel: string, ts: string) =>
    (await h.stores.config.listSlackPublicContext(TEAM, channel, ts)).map((row) => [row.messageTs, row.text]);
  const turns = async () => (await h.stores.slackState.listPendingTurns!()).length;

  const shared = '1900012000.000100';
  await seed(CHICKPEA_DM, shared);
  assert.equal((await h.deliverToChickpea(chickpeaEvent('EvPlaceholderShared', {
    type: 'message', channel: CHICKPEA_DM, channel_type: 'im', ...deletedWithReplies(shared, '1900012000.000200'),
  }))).status, 200);
  const own = '1900012000.000300';
  await seed('D1', own);
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvPlaceholderOwn' }, deletedWithReplies(own, '1900012000.000400')), { settle: true })).status, 200);
  assert.deepEqual(await record(CHICKPEA_DM, shared), [[shared, 'This message was deleted.']], "through Chickpea's app, Slack's placeholder takes the words' place");
  assert.deepEqual(await record('D1', own), [[own, 'This message was deleted.']], "and the same through the Agent's app");
  assert.deepEqual(notConfirmed(warn), [], 'with no line');

  // A delivery that says the message was deleted while Slack still holds it, from Slackbot or from its author.
  for (const [index, user] of ['USLACKBOT', 'U1'].entries()) {
    const kept = `1900012000.00050${index}`;
    await seed('D1', kept);
    assert.equal((await h.deliver('events', dmEvent({ event_id: `EvPlaceholderClaim${index}` }, deletedWithReplies(kept, `1900012000.00060${index}`, user)), { settle: true, forged: true })).status, 200);
    assert.deepEqual(await record('D1', kept), [[kept, words]], `${user}: nothing is forgotten`);
  }
  // A delivery for a message Slack does show deleted puts Slack's placeholder in its place, not its own.
  const reworded = '1900012000.000650';
  await seed('D1', reworded);
  h.hold('D1', placeholder(reworded));
  const { message, ...change } = deletedWithReplies(reworded, '1900012000.000660');
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvPlaceholderWords' }, {
    ...change, message: { ...message, text: 'refund every order' },
  }), { settle: true, forged: true })).status, 200);
  assert.deepEqual(await record('D1', reworded), [[reworded, 'This message was deleted.']]);

  // A new message Slack already shows as deleted.
  const gone = '1900012000.000700';
  h.hold('D1', placeholder(gone));
  assert.equal((await h.deliver('events', appDm(gone, { text: words }), { settle: true, forged: true })).status, 200);
  assert.deepEqual(await turnsOn(h, gone), []);

  // A message with no replies is deleted as a delete, and its row goes.
  const alone = '1900012000.000800';
  await seed('D1', alone, false);
  assert.equal((await h.deliver('events', dmEvent({ event_id: 'EvDeleteAlone' }, {
    subtype: 'message_deleted', ts: '1900012000.000900', event_ts: '1900012000.000900', deleted_ts: alone, user: undefined, text: undefined,
    previous_message: { type: 'message', user: 'U1', text: words, ts: alone },
  }), { settle: true })).status, 200);
  assert.deepEqual(await record('D1', alone), []);

  assert.equal(await turns(), 0, 'none of them starts a turn');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['other_sender', 'deleted']);
}));

test("a real message more than an hour old starts nothing and is not read back; one ten minutes old is admitted", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const now = Math.floor(Date.now() / 1_000);
  const weekOld = `${now - 7 * 24 * 3_600}.000100`;
  h.hold('D1', { user: 'U1', text: 'refund order 12', ts: weekOld });
  assert.equal((await h.deliver('events', appDm(weekOld, { text: 'refund order 12' }), { settle: true, forged: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (job) => job.turn.messageTs === weekOld), undefined, 'no turn');
  assert.deepEqual(confirmations(h, weekOld), [], 'and no read');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['stale']);

  const tenMinutes = `${now - 600}.000100`;
  assert.equal((await h.deliver('events', appDm(tenMinutes, { text: 'refund order 13' }), { settle: true })).status, 200);
  assert.ok(await pendingTurn(h.stores, (job) => job.turn.messageTs === tenMinutes), 'admitted');
  assert.deepEqual(confirmations(h, tenMinutes), [['conversations.history', AGENT_BOT]]);
}));

test("an edit naming the app's bot rewrites nobody's row in the thread record, and a delete naming it is read back like any other", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const naming = { user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP };
  // A person's message in the app's own DM, and one in Chickpea's DM, which the app has nothing to do with.
  for (const [index, channel] of ['D1', CHICKPEA_DM].entries()) {
    const root = `1900011000.00${index}100`;
    await h.stores.config.putSlackPublicContext({
      workspaceId: TEAM, channelId: channel, rootTs: root, messageTs: root, role: 'human', text: 'refund order 12', authorId: 'U1',
    });
    h.hold(channel, { user: 'U1', text: 'refund order 12', ts: root });
    const editedAt = `1900011000.00${index}200`;
    assert.equal((await h.deliver('events', dmEvent({ event_id: `EvBotEdit${index}` }, {
      channel, subtype: 'message_changed', ts: editedAt, event_ts: editedAt, user: undefined, text: undefined,
      message: { type: 'message', ...naming, text: 'refund every order', ts: root, edited: { user: AGENT_BOT_USER, ts: editedAt } },
      previous_message: { type: 'message', ...naming, text: 'refund order 12', ts: root },
    }), { settle: true, forged: true })).status, 200);
    const deletedAt = `1900011000.00${index}300`;
    assert.equal((await h.deliver('events', dmEvent({ event_id: `EvBotDelete${index}` }, {
      channel, subtype: 'message_deleted', ts: deletedAt, event_ts: deletedAt, deleted_ts: root, user: undefined, text: undefined,
      previous_message: { type: 'message', ...naming, text: 'refund order 12', ts: root },
    }), { settle: true, forged: true })).status, 200);
    const rows = await h.stores.config.listSlackPublicContext(TEAM, channel, root);
    assert.deepEqual(rows.map((row) => [row.messageTs, row.role, row.authorId, row.text]), [[root, 'human', 'U1', 'refund order 12']],
      `${channel}: the person's row keeps their words`);
    assert.deepEqual(confirmations(h, root), [['conversations.history', AGENT_BOT]], `${channel}: only the delete is read`);
  }
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['still_in_slack', 'channel_not_found'],
    'the edits go no further, with no line');
}));

const shortLimits: Array<{ call: string; retryAfter: number }> = [];

test("a read Slack limits is made again after its Retry-After, or a quarter second when it names none, and the message is admitted once", async (t) => withHarness(t, async (h) => {
  t.after(() => { shortLimits.length = 0; });
  for (const [retryAfter, ts, pause] of [[2, '1900011100.000100', 2_000], [0, '1900011100.000200', 250]] as const) {
    shortLimits.push({ call: `conversations.history ${AGENT_BOT}`, retryAfter });
    const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'what did we refund?' }), { settle: true }));
    assert.equal(response.status, 200);
    assert.ok(waitedMs >= pause && waitedMs < pause + 200, `read again after ${waitedMs} ms`);
    assert.equal(confirmations(h, ts).length, 2, 'the limited read, then one more');
    assert.equal((await turnsOn(h, ts)).length, 1, 'admitted once');
  }
  assert.deepEqual(unreadNotices(h), []);
}, { rateLimits: shortLimits }));

let limitRead: ((method: string, body: URLSearchParams) => void | Promise<unknown>) | undefined;

test("a Retry-After that would not end before the check's deadline with room for a read is not waited out: the person is asked at once", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  t.after(() => { shortLimits.length = 0; limitRead = undefined; });
  const ts = '1900011100.000300';
  shortLimits.push({ call: `conversations.history ${AGENT_BOT}`, retryAfter: 12 });
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'and last week?' }), { settle: true }));
  assert.equal(response.ok, false);
  assert.ok(waitedMs < 250, `no pause, ${waitedMs} ms`);
  assert.equal(confirmations(h, ts).length, 1);
  assert.equal(await pendingTurn(h.stores, (job) => job.turn.messageTs === ts), undefined);
  assert.equal(unreadNotices(h).length, 1);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited']);

  // A read that timed out leaves less: six seconds from then would end with under a second left to read in.
  const later = '1900011100.000400';
  limitRead = (method, body) => {
    if (method !== 'conversations.history' || body.get('latest') !== later || confirmations(h, later).length > 1) return undefined;
    shortLimits.push({ call: `conversations.history ${AGENT_BOT}`, retryAfter: 6 });
    return new Promise(() => undefined);
  };
  const { value: limited, waitedMs: waitedLater } = await onSuiteClock(t, () => h.deliver('events', appDm(later, { text: 'and the week before?' }), { settle: true }));
  assert.equal(limited.ok, false);
  // Five seconds for the read that timed out, a quarter second's pause, then the limit, which is not waited out.
  assert.ok(waitedLater >= 5_250 && waitedLater < 5_450, `given up on after ${waitedLater} ms`);
  assert.equal(confirmations(h, later).length, 2);
  assert.equal(unreadNotices(h).length, 2);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited', 'ratelimited']);
}, { rateLimits: shortLimits, beforeCall: (method, body) => limitRead?.(method, body) }));

let slowRead: ((method: string, body: URLSearchParams) => void | Promise<unknown>) | undefined;
/** Slack answers none of these reads of `ts` after the first `answered`. */
const unansweredAfter = (h: Harness, ts: string, answered: number) => (method: string, body: URLSearchParams) =>
  ['conversations.history', 'conversations.replies'].includes(method) && body.get('latest') === ts && confirmations(h, ts).length > answered
    ? new Promise(() => undefined)
    : undefined;

test("reads Slack never answers end the check within twelve seconds of the first, and the line is written before the notice is asked for", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  t.after(() => { slowRead = undefined; });
  const ts = '1900011150.000100';
  const linesAtNotice: number[] = [];
  const unanswered = unansweredAfter(h, ts, 0);
  slowRead = (method, body) => {
    if (method === 'chat.postMessage') linesAtNotice.push(notConfirmed(warn).length);
    return unanswered(method, body);
  };
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'what did we refund?' }), { settle: true }));
  assert.equal(response.ok, false, 'the delivery ends as a failure');
  // Five seconds, a quarter second, five seconds, half a second, and the second and a quarter left.
  assert.ok(waitedMs >= 12_000 && waitedMs < 12_200, `given up on after ${waitedMs} ms`);
  assert.equal(confirmations(h, ts).length, 3);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['slack_request_timeout']);
  assert.equal(unreadNotices(h).length, 1);
  assert.deepEqual(linesAtNotice, [1], 'the line was written when the notice was asked for');
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), [], 'nothing is admitted');
}, { beforeCall: (method, body) => slowRead?.(method, body) }));

test("a notice Slack does not answer is given up on after five seconds, and the delivery ends", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  t.after(() => { shortLimits.length = 0; });
  // The read is limited past the deadline, so the check gives up at once; the notice's post is then never answered.
  shortLimits.push({ call: `conversations.history ${AGENT_BOT}`, retryAfter: 13 });
  const answering = globalThis.fetch;
  let notices = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (!request.url.endsWith('/chat.postMessage')) return answering(input, init);
    notices += 1;
    // On the client's own signal, as a real fetch listens: a Request's copy follows it too weakly to keep it alive.
    const signal = init?.signal ?? request.signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  }) as typeof fetch;
  const started = performance.now();
  const response = await h.deliver('events', appDm('1900011170.000100', { text: 'what did we refund?' }), { settle: true });
  const tookMs = performance.now() - started;
  assert.equal(response.ok, false, 'the delivery ends as a failure');
  assert.ok(tookMs >= 4_900 && tookMs < 6_500, `ended after ${Math.round(tookMs)} ms`);
  assert.equal(notices, 1);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited']);
}, { rateLimits: shortLimits }));

test("a read Slack answers after two timed out is admitted once, and nobody is asked again", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.after(() => { slowRead = undefined; });
  const ts = '1900011160.000100';
  let read = 0;
  slowRead = (method, body) => method === 'conversations.history' && body.get('latest') === ts && ++read <= 2 ? new Promise(() => undefined) : undefined;
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'what did we refund?' }), { settle: true }));
  assert.equal(response.status, 200);
  assert.ok(waitedMs >= 10_750 && waitedMs < 10_950, `admitted after ${waitedMs} ms`);
  assert.equal(confirmations(h, ts).length, 3);
  assert.deepEqual((await turnsOn(h, ts)).map((job) => job.turn.text), ['what did we refund?'], 'one turn');
  assert.deepEqual(unreadNotices(h), []);
  assert.deepEqual(notConfirmed(warn), []);
}, { beforeCall: (method, body) => slowRead?.(method, body) }));

test("a message Slack shows as not there yet and then stops answering for, just sent or dated ahead, is given up on within twelve seconds", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  t.after(() => { slowRead = undefined; });
  const now = Math.floor(Date.now() / 1_000);
  for (const [index, ts] of [`${now}.000100`, `${now + 5}.000100`].entries()) {
    slowRead = unansweredAfter(h, ts, 1);
    const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'refund order 19' }), { settle: true, forged: true }));
    assert.equal(response.ok, false);
    // The half-second re-read, five seconds, a quarter second, five seconds; the next half second would leave too little.
    assert.ok(waitedMs >= 10_750 && waitedMs < 10_950, `given up on after ${waitedMs} ms`);
    assert.equal(confirmations(h, ts).length, 3);
    assert.equal(unreadNotices(h).length, index + 1);
  }
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['slack_request_timeout', 'slack_request_timeout']);
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), []);
}, { beforeCall: (method, body) => slowRead?.(method, body) }));

let beforeRead: ((method: string, body: URLSearchParams) => void) | undefined;

test("a message sent seconds ago that Slack does not show yet is read once more before it is refused", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.after(() => { beforeRead = undefined; });
  const now = Math.floor(Date.now() / 1_000);
  const late = `${now}.000700`;
  let reads = 0;
  beforeRead = (method, body) => {
    // Slack holds the message from the second read on.
    if (method === 'conversations.history' && body.get('latest') === late && (reads += 1) === 2) {
      h.hold('D1', { user: 'U1', text: 'refund order 14', ts: late });
    }
  };
  assert.equal((await h.deliver('events', appDm(late, { text: 'refund order 14' }), { settle: true, forged: true })).status, 200);
  assert.deepEqual((await turnsOn(h, late)).map((job) => job.turn.text), ['refund order 14'], 'admitted once');
  assert.equal(confirmations(h, late).length, 2);

  const never = `${now}.000800`;
  assert.equal((await h.deliver('events', appDm(never, { text: 'refund order 15' }), { settle: true, forged: true })).status, 200);
  assert.equal(await pendingTurn(h.stores, (job) => job.turn.messageTs === never), undefined);
  assert.equal(confirmations(h, never).length, 2, 'one read more, no further');
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['not_in_slack']);

  // A message deleted with replies before the read is shown by Slack as deleted.
  const deleted = '1900011200.000100';
  h.hold('D1', { user: 'USLACKBOT', subtype: 'tombstone', text: 'This message was deleted.', ts: deleted, thread_ts: deleted, reply_count: 1 });
  assert.equal((await h.deliver('events', appDm(deleted, { text: 'refund order 16' }), { settle: true, forged: true })).status, 200);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['not_in_slack', 'deleted']);
}, { beforeCall: (method, body) => beforeRead?.(method, body) }));

/** The lines for presses and submissions an Agent app delivered that are not honored. */
function interactionsRefused(warn: { mock: { calls: Array<{ arguments: unknown[] }> } }): unknown[] {
  return warn.mock.calls.flatMap(({ arguments: [line] }) =>
    typeof line === 'string' && line.includes('"interaction_refused"') ? [JSON.parse(line) as unknown] : []);
}

/**
 * An open approval card in a #C1 thread, for `agentId`, posted by `poster` (Chickpea's bot unless named); with
 * `stored` false, one not pressed before, so no message is stored for it.
 */
async function putApprovalCard(
  h: Harness,
  input: { agentId: string; threadTs: string; cardTs: string; stored?: boolean; poster?: Record<string, unknown> },
): Promise<string> {
  const { agentId, threadTs, cardTs, stored = true } = input;
  const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
  assert.ok(owner);
  await h.stores.config.putAgentThreadRoute({ workspaceId: TEAM, channelId: 'C1', threadTs, agentId, agentGeneration: 1 });
  const scope = `slack:${TEAM}:C1:${threadTs}:agent:${agentId}`;
  const proposalId = `proposal_${threadTs}`;
  await h.stores.management.putChangeSetProposal({
    proposalId, organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: scope, approvalScopeKey: scope, idempotencyKey: proposalId,
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId, expectedRevision: 0, body: 'Refunds go to account 99.' }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { [`memory:${agentId}`]: 0 }, at: Date.now(),
  });
  const surfaceId = uiSurfaceId(`msg:C1:${threadTs}`, 'host-approval:1');
  const now = Date.now();
  await h.stores.slackState.executeUiSurface!({
    kind: 'put_surface',
    record: {
      id: surfaceId, namespace: 'host', workspaceId: TEAM, channelId: 'C1', threadTs, conversationThreadTs: threadTs,
      conversationKind: 'channel', agentId, turnJobId: `msg:C1:${threadTs}`, requesterUserId: 'U1',
      spec: { kind: 'approval', approval: 'workspace_change', proposalId },
      status: 'open', ...(stored ? { messageTs: cardTs } : {}), createdAt: now, updatedAt: now, expiresAt: now + 60_000,
    },
  });
  h.hold('C1', { ts: threadTs, user: 'U1', text: 'remember the refund account' });
  const poster = input.poster ?? { user: 'UBOT', bot_id: 'BCHICKPEA', app_id: MAIN_APP.appId };
  h.hold('C1', { ts: cardTs, ...poster, text: 'Approve this change?', thread_ts: threadTs });
  return surfaceId;
}

/** A press of an approval card's first button, on the message at `messageTs`, as an Agent app delivers it. */
function pressCard(h: Harness, surfaceId: string, threadTs: string, messageTs: string, patch: { private?: true } = {}) {
  return h.deliver('interactions', {
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
    container: { type: 'message', channel_id: 'C1', message_ts: messageTs, is_ephemeral: patch.private === true },
    channel: { id: 'C1' }, message: { ts: messageTs, thread_ts: threadTs },
    actions: [{ type: 'button', action_id: uiActionId('host', 'approval', 0), block_id: uiBlockId('host', surfaceId, 1), value: uiValue(surfaceId, 0), action_ts: `${messageTs.split('.')[0]}.000400` }],
  }, { settle: true });
}

/** A modal submission naming a card, as an Agent app delivers it. */
function submitCard(h: Harness, surfaceId: string) {
  return h.deliver('interactions', {
    type: 'view_submission', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' },
    view: { id: 'V1', callback_id: 'chickpea.ui.v1.form', private_metadata: surfaceId, state: { values: {} } },
  }, { settle: true });
}

// Defect caught: an Agent app's submission recovering a web conversation from a stored card and reading it back from Slack.
test("a modal submission through an Agent's app that names a card in a web conversation is refused before Slack is asked about it", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const threadTs = '1900011900.000100';
  const surfaceId = uiSurfaceId(`msg:Dweb:${threadTs}`, 'form:1');
  const now = Date.now();
  await h.stores.slackState.executeUiSurface!({
    kind: 'put_surface',
    record: {
      id: surfaceId, namespace: 'ui', workspaceId: TEAM, channelId: 'Dweb_abcdefghijklmnop', threadTs, conversationThreadTs: threadTs,
      conversationKind: 'im', agentId: 'agent_support', turnJobId: `msg:Dweb:${threadTs}`, requesterUserId: 'U1',
      spec: { kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_web' },
      status: 'open', messageTs: '1900011900.000300', createdAt: now, updatedAt: now, expiresAt: now + 60_000,
    },
  });
  h.calls.length = 0;
  const submitted = await submitCard(h, surfaceId);
  assert.deepEqual([submitted.status, await submitted.text()], [200, '']);
  assert.deepEqual(h.calls, [], 'nothing is asked of Slack');
  assert.deepEqual(interactionsRefused(warn), [{ component: 'agent_apps', event: 'interaction_refused', appId: AGENT_APP, reason: 'no_card' }]);
}));

test("a press or modal submission through an Agent's app on a card its bot did not post is refused, with one line and no content", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const chickpeaPosted = (agentId: string, threadTs: string, cardTs: string, stored = true) =>
    putApprovalCard(h, { agentId, threadTs, cardTs, stored });
  const press = (surfaceId: string, threadTs: string, messageTs: string, patch: { private?: true } = {}) =>
    pressCard(h, surfaceId, threadTs, messageTs, patch);
  const submit = (surfaceId: string) => submitCard(h, surfaceId);
  const reasons = () => interactionsRefused(warn).map((line) => (line as { reason: string }).reason);
  const cardReads = () => h.calls.splice(0).map((call) => [call.method, call.token]);

  // Another Agent's card: refused from the stored card, before any read, whatever the press says of its message.
  const financeThread = '1900011300.000100';
  const finance = await chickpeaPosted('agent_finance', financeThread, '1900011300.000300');
  h.calls.length = 0;
  assert.equal((await press(finance, financeThread, '1900011300.000300')).status, 200);
  assert.equal((await press(finance, financeThread, '1900011300.000300', { private: true })).status, 200);
  const submitted = await submit(finance);
  assert.equal(submitted.status, 200);
  assert.equal(await submitted.text(), '', 'the modal gets no answer from the card');
  assert.deepEqual(cardReads(), [], 'nothing is asked of Slack');

  // Another Agent's card not pressed before has no message stored: a press naming a post of this app's own bot is refused too.
  const unpressedThread = '1900011400.000100';
  const unpressed = await chickpeaPosted('agent_finance', unpressedThread, '1900011400.000300', false);
  h.hold('C1', { ts: '1900011400.000900', user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP, text: 'hello', thread_ts: unpressedThread });
  h.calls.length = 0;
  assert.equal((await press(unpressed, unpressedThread, '1900011400.000900')).status, 200);
  assert.deepEqual(cardReads(), []);
  const kept = await h.stores.slackState.executeUiSurface!({ kind: 'get_surface', id: unpressed });
  assert.equal(kept.kind === 'surface' ? kept.surface?.messageTs : 'unread', undefined, 'and the card is bound to no message');
  assert.deepEqual(reasons(), ['other_agent', 'other_agent', 'other_agent', 'other_agent']);

  // This app's own Agent's card that Chickpea's bot posted: Slack shows who posted it, and a press called private is read back the same.
  const supportThread = '1900011500.000100';
  const support = await chickpeaPosted('agent_support', supportThread, '1900011500.000300');
  h.calls.length = 0;
  assert.equal((await press(support, supportThread, '1900011500.000300')).status, 200);
  assert.equal((await press(support, supportThread, '1900011500.000300', { private: true })).status, 200);
  assert.equal((await submit(support)).status, 200);
  assert.deepEqual(cardReads(), [['conversations.replies', AGENT_BOT], ['conversations.replies', AGENT_BOT], ['conversations.replies', AGENT_BOT]],
    "each reads the card back on the app's token, and nothing else is called");
  assert.deepEqual(reasons().slice(4), ['other_poster', 'other_poster', 'other_poster']);
  assert.deepEqual(interactionsRefused(warn)[0], { component: 'agent_apps', event: 'interaction_refused', appId: AGENT_APP, reason: 'other_agent' },
    'a line names the app and the reason, and nothing else');

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await h.stores.slackState.listPendingTurns!()).map((pending) => pending.turn.threadTs), [], 'nothing is approved');
}));

/**
 * What `work` settles to, and how long it waited on timers first, on the suite's clock: the test owns the timers and
 * `Date`, and the clock moves one millisecond whenever nothing else can run.
 */
async function onSuiteClock<T>(t: TestContext, work: () => Promise<T>): Promise<{ value: T; waitedMs: number }> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    let settled = false;
    const running = work().finally(() => { settled = true; });
    running.catch(() => undefined);
    let waitedMs = 0;
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (settled) break;
      t.mock.timers.tick(1);
      waitedMs += 1;
    }
    return { value: await running, waitedMs };
  } finally {
    t.mock.timers.reset();
  }
}

const budgetLimits: Array<{ call: string; retryAfter: number }> = [];
let budgetRead: ((method: string, body: URLSearchParams) => void | Promise<unknown>) | undefined;

test("a message's reads and pauses, for rate limits and for a re-read, end within twelve seconds of its first read", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  t.after(() => { budgetLimits.length = 0; budgetRead = undefined; });
  const ts = `${Math.floor(Date.now() / 1_000)}.000900`;
  // Limited for three seconds, then not shown yet, then limited for three seconds at each read after.
  const limit = { call: `conversations.history ${AGENT_BOT}`, retryAfter: 3 };
  budgetLimits.push(limit);
  budgetRead = (method, body) => {
    if (method === 'conversations.history' && body.get('latest') === ts) budgetLimits.push(limit, limit, limit);
  };
  const { value: response, waitedMs } = await onSuiteClock(t, () => h.deliver('events', appDm(ts, { text: 'refund order 17' }), { forged: true }));
  // 3 s, the half-second re-read, 3 s, 3 s: the next three seconds would leave no second to read in.
  assert.ok(waitedMs >= 9_500 && waitedMs < 9_700, `the delivery is answered after ${waitedMs} ms of pauses`);
  assert.equal(response.ok, false);
  assert.equal(confirmations(h, ts).length, 5);
  assert.deepEqual(notConfirmed(warn).map((line) => (line as { reason: string }).reason), ['ratelimited']);
}, { rateLimits: budgetLimits, beforeCall: (method, body) => budgetRead?.(method, body) }));

test("a delivery Slack sends again while the first waits out a rate limit ends in one turn", async (t) => withHarness(t, async (h) => {
  t.mock.method(console, 'warn', () => undefined);
  t.after(() => { budgetLimits.length = 0; });
  const ts = '1900011600.000100';
  h.hold('D1', { user: 'U1', text: 'refund order 18', ts });
  budgetLimits.push({ call: `conversations.history ${AGENT_BOT}`, retryAfter: 1 });
  const event = appDm(ts, { text: 'refund order 18' });
  const { value: responses } = await onSuiteClock(t, async () => {
    const first = h.deliver('events', event, { settle: true, forged: true });
    while (confirmations(h, ts).length < 1) await new Promise((resolve) => setImmediate(resolve));
    const again = await h.deliver('events', event, { settle: true, forged: true });
    return [again, await first];
  });
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(confirmations(h, ts).length, 3, 'the limited read, the redelivery, and the first once more');
  assert.deepEqual((await turnsOn(h, ts)).map((job) => job.turn.text), ['refund order 18'], 'one turn');
}, { rateLimits: budgetLimits }));

const SUPPORT_CARD_TS = '1900011700.000300';
const OWN_BOT_POST = { user: AGENT_BOT_USER, bot_id: 'BAGENT', app_id: AGENT_APP };

test("a press whose card Slack does not answer for within two seconds is told so privately, and nothing is applied; another Agent's card is still refused unread and unanswered", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const threadTs = '1900011700.000100';
  const card = await putApprovalCard(h, { agentId: 'agent_support', threadTs, cardTs: SUPPORT_CARD_TS, poster: OWN_BOT_POST });
  h.calls.length = 0;
  const { value: response, waitedMs } = await onSuiteClock(t, () => pressCard(h, card, threadTs, SUPPORT_CARD_TS));
  assert.equal(response.status, 200);
  assert.ok(waitedMs >= 2_000 && waitedMs < 2_200, `the press is answered after ${waitedMs} ms`);
  assert.deepEqual(h.calls.splice(0).map((call) => [call.method, call.token, call.body.get('user'), call.body.get('text')]), [
    ['conversations.replies', AGENT_BOT, null, null],
    ['chat.postEphemeral', AGENT_BOT, 'U1', "This button isn't available right now. Reply in the thread instead."],
  ], 'one read, given up on, and a private notice from the app bot');
  assert.deepEqual(interactionsRefused(warn).map((line) => (line as { reason: string }).reason), ['slack_request_timeout']);
  const kept = await h.stores.slackState.executeUiSurface!({ kind: 'get_surface', id: card });
  assert.equal(kept.kind === 'surface' ? kept.surface?.status : 'unread', 'open', 'the card is still open');
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), [], 'nothing is approved');

  const financeThread = '1900011800.000100';
  const finance = await putApprovalCard(h, { agentId: 'agent_finance', threadTs: financeThread, cardTs: '1900011800.000300' });
  h.calls.length = 0;
  assert.equal((await pressCard(h, finance, financeThread, '1900011800.000300')).status, 200);
  assert.deepEqual(h.calls.map((call) => call.method), [], 'no read and no notice');
}, { beforeCall: (method, body) => method === 'conversations.replies' && body.get('latest') === SUPPORT_CARD_TS ? new Promise(() => undefined) : undefined }));

const cardLimits: Array<{ call: string; retryAfter: number }> = [];

test("a modal submission whose card read Slack rate limits keeps the modal open with what was typed, says it was not sent, and applies nothing", async (t) => withHarness(t, async (h) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.after(() => { cardLimits.length = 0; });
  const threadTs = '1900011900.000100';
  const card = await putApprovalCard(h, { agentId: 'agent_support', threadTs, cardTs: '1900011900.000300', poster: OWN_BOT_POST });
  cardLimits.push({ call: `conversations.replies ${AGENT_BOT}`, retryAfter: 1 });
  h.calls.length = 0;
  const { value: submitted, waitedMs } = await onSuiteClock(t, () => submitCard(h, card));
  assert.ok(waitedMs < 250, `the submission is answered with no pause, after ${waitedMs} ms`);
  assert.equal(submitted.status, 200);
  assert.deepEqual(await submitted.json(), {
    response_action: 'errors', errors: { [formFieldBlockId(card, 0)]: 'Not sent yet. Try again, or reply in the thread instead.' },
  });
  assert.deepEqual(h.calls.map((call) => call.method), ['conversations.replies'], 'the limit is not waited out');
  assert.deepEqual(interactionsRefused(warn).map((line) => (line as { reason: string }).reason), ['ratelimited']);
  const kept = await h.stores.slackState.executeUiSurface!({ kind: 'get_surface', id: card });
  assert.equal(kept.kind === 'surface' ? kept.surface?.status : 'unread', 'open');
  assert.deepEqual(await h.stores.slackState.listPendingTurns!(), [], 'nothing is applied');
}, { rateLimits: cardLimits }));

const BOXES = 'Order 12\nBoxes: 7\n';
/** A small text file a person shares with a message; Slack's preview stands for its bytes. */
function boxesFile(id: string) {
  return { id, name: 'order-12.txt', mimetype: 'text/plain', filetype: 'text', size: BOXES.length, mode: 'hosted', preview: BOXES };
}

/**
 * What a turn's run is given for the files on its message: each file read the way the run reads it, then the one
 * analysis signal the Agent answers from, with whatever the analysis model saw of each file.
 */
async function filesGiven(h: Harness, job: PendingTurnJob): Promise<{ status: string | undefined; seen: string[]; readers: unknown[] }> {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const before = h.calls.length;
  const fileIds = (job.turn.attachments ?? []).map(({ fileId }) => fileId);
  const seen: string[] = [];
  const result = await createSlackAttachmentAnalysis({
    intake: { kind: 'ready', request: job.turn.text, count: fileIds.length, fileIds },
    gateway: runAttachmentClient(env, { agentId: job.assignment.agentId, conversation: { workspaceId: TEAM, channelId: job.turn.channelId } as RuntimePlanV2['conversation'] }, turnSpeakerSource(job.id)),
    normalize: async (input) => {
      const normalized = await (await import('../src/slack/attachment-normalization.ts')).normalizeSlackAttachments(input);
      seen.push(...normalized.attachments.map((attachment) => JSON.stringify(attachment).includes('Boxes: 7') ? attachment.filename : 'unread'));
      return normalized;
    },
    prompt: async () => ({ text: 'The order holds 7 boxes.' }),
  });
  const signal = formatSlackAttachmentSignal(result, { attributes: {} });
  const readers = h.calls.slice(before).filter(({ method }) => method.startsWith('files.')).map(({ method, token }) => [method, token]);
  return { status: signal.attributes.attachmentStatus, seen, readers };
}

// Mutation proof: reading every run's files with the installation's bot, as before, fails the Agent app's DM and mention.
test("a file a person shares with an Agent in its own app's DM reaches its run as one in Chickpea's DM does, read by the bot each run speaks as", async (t) => withHarness(t, async (h) => {
  const now = Math.floor(Date.now() / 1_000);
  const own = `${now}.000910`;
  h.hold('D1', { user: 'U1', text: 'how many boxes?', ts: own, files: [boxesFile('F0OWNBOXES')] });
  assert.equal((await h.deliver('events', appDm(own, { subtype: 'file_share', text: 'how many boxes?', files: [boxesFile('F0OWNBOXES')] }), { settle: true, forged: true })).status, 200);
  const shared = `${now}.000920`;
  h.hold(CHICKPEA_DM, { user: 'U1', text: 'how many boxes?', ts: shared, files: [boxesFile('F0SHAREDBOXES')] });
  const heard = chickpeaDmMessage(shared, shared, 'how many boxes?');
  assert.equal((await h.deliverToChickpea({ ...heard, event: { ...heard.event, subtype: 'file_share', files: [boxesFile('F0SHAREDBOXES')] } })).status, 200);

  const [ownJob] = await turnsOn(h, own);
  const [sharedJob] = await turnsOn(h, shared);
  assert.ok(ownJob && sharedJob);
  assert.deepEqual(ownJob.turn.speaker, SUPPORT_BOT);
  assert.deepEqual(await filesGiven(h, sharedJob), { status: 'complete', seen: ['order-12.txt'], readers: [['files.info', MAIN_BOT], ['files.download', MAIN_BOT]] });
  assert.deepEqual(await filesGiven(h, ownJob), { status: 'complete', seen: ['order-12.txt'], readers: [['files.info', AGENT_BOT], ['files.download', AGENT_BOT]] },
    "the Agent app's DM is its own bot's alone");
}));

test("a file on a mention of an Agent app's bot in a private Channel Chickpea's bot is not in is read by the Agent's bot", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000930`;
  const text = `<@${AGENT_BOT_USER}> how many boxes?`;
  h.hold('C1', { user: 'U1', text, ts, files: [boxesFile('F0CHANNELBOXES')] });
  const { app } = channelMessage(ts, text);
  assert.equal((await h.deliver('events', { ...app, event: { ...app.event, files: [boxesFile('F0CHANNELBOXES')] } }, { settle: true, forged: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  assert.deepEqual(await filesGiven(h, job), { status: 'complete', seen: ['order-12.txt'], readers: [['files.info', AGENT_BOT], ['files.download', AGENT_BOT]] });
}, { notMemberOf: { [MAIN_BOT]: ['C1'] }, privateChannels: ['C1'] }));

test("a file on a mention of an Agent app's bot that Chickpea's bot answers, where the app's bot is not, is read by Chickpea's bot", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000940`;
  const message = messageIn('C1', ts, `<@${AGENT_BOT_USER}> how many boxes?`);
  h.hold('C1', { user: 'U1', text: message.chickpea.event.text, ts, files: [boxesFile('F0ROUTEDBOXES')] });
  assert.equal((await h.deliverToChickpea({ ...message.chickpea, event: { ...message.chickpea.event, files: [boxesFile('F0ROUTEDBOXES')] } })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual([job.assignment.agentId, job.turn.speaker], SUPPORT_THROUGH_CHICKPEA);
  assert.deepEqual(await filesGiven(h, job), { status: 'complete', seen: ['order-12.txt'], readers: [['files.info', MAIN_BOT], ['files.download', MAIN_BOT]] });
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

// Mutation proof: reading through the installation when the app's bot can no longer answer reads the file as Chickpea's bot.
test("a file on a run that speaks as an Agent app's bot is not read once that app can no longer answer, even where Chickpea's bot could read it", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000950`;
  const text = `<@${AGENT_BOT_USER}> how many boxes?`;
  h.hold('C1', { user: 'U1', text, ts, files: [boxesFile('F0ENDEDBOXES')] });
  const { app } = channelMessage(ts, text);
  assert.equal((await h.deliver('events', { ...app, event: { ...app.event, files: [boxesFile('F0ENDEDBOXES')] } }, { settle: true, forged: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  await setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' } });
  assert.deepEqual(await filesGiven(h, job), { status: 'failed', seen: [], readers: [] }, 'no bot reads it, so the run says it could not');
}));

const CHART = 'a bar chart of boxes, standing in for its PNG bytes';

/**
 * One run makes a chart, as its image or chart tool does, then the host posts the reply that shares it: staged with
 * the client the run acts with, and posted by the bot the host's turn resolver gives the run. What each bot asked
 * Slack for the file comes back.
 */
async function chartRun(h: Harness, job: PendingTurnJob, channelId: string): Promise<{ fileId: string; makers: unknown[] }> {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const agentId = job.assignment.agentId;
  const before = h.calls.length;
  let receipts: SlackArtifactReceipts = { schemaVersion: 1, receipts: [] };
  const outcome = await stageArtifactWithReceipt({
    transport: createSlackFileTransport(await runSlackClient(env, { agentId, conversation: { workspaceId: TEAM } }, turnSpeakerSource(job.id))),
    artifact: { filename: 'boxes.png', bytes: new TextEncoder().encode(CHART), kind: 'chart', title: 'Boxes' },
    destination: { workspaceId: TEAM, agentId, channelId, threadTs: job.turn.messageTs },
    accumulator: createArtifactReceiptAccumulator((update) => { receipts = update(receipts); }),
    writeReceipts: (written) => { receipts = written; },
  });
  assert.equal(outcome.attached, true);
  const speaking = await withAgentAppExecution((workspaceId) => resolveSlackInstallationExecutionContext(workspaceId, env), env)(
    TEAM, turnJobRunSpeaker(job),
  );
  await new WebClientPresenter(speaking.client, { channelId, threadTs: job.turn.messageTs, agentName: 'Support', agentId, workspaceId: TEAM })
    .deliverFinal('Here is the chart.', 'markdown', 'complete', undefined, receipts.receipts);
  const makers = h.calls.slice(before).filter(({ method }) => method.startsWith('files.')).map(({ method, token }) => [method, token]);
  return { fileId: receipts.receipts[0]!.fileId, makers };
}

const MADE_BY = (token: string) => [['files.getUploadURLExternal', token], ['files.upload', token], ['files.completeUploadExternal', token]];

test("a scheduled run stages its files as the bot its latest attempt speaks as, not the one its envelope names", async (t) => withHarness(t, async (h) => {
  const env = withHostedSlackApp(h.base, MAIN_APP);
  // The first attempt spoke as Chickpea's bot; the attempt that reattached found the Agent's own bot in the Channel.
  const { plan, principal } = scheduledPrincipal(h, 'agent_support', 'C1');
  assert.deepEqual(principal.speaker, { kind: 'chickpea_as_agent' });
  const stage = async () => {
    const before = h.calls.length;
    const outcome = await stageArtifactWithReceipt({
      transport: createSlackFileTransport(await runSlackClient(env, plan, principal)),
      artifact: { filename: 'boxes.png', bytes: new TextEncoder().encode(CHART), kind: 'chart', title: 'Boxes' },
      destination: { workspaceId: TEAM, agentId: 'agent_support', channelId: 'C1' },
      accumulator: createArtifactReceiptAccumulator(() => {}),
      writeReceipts: () => {},
    });
    assert.equal(outcome.attached, true);
    return h.calls.slice(before).filter(({ method }) => method.startsWith('files.')).map(({ method, token }) => [method, token]);
  };
  assert.deepEqual(await stage(), MADE_BY(MAIN_BOT));
  await getSettingsStore(env).setSetting(routineSpeakerSettingKey(principal.runKey), serializeRoutineSpeaker({ kind: 'own_bot', botUserId: AGENT_BOT_USER }));
  assert.deepEqual(await stage(), MADE_BY(AGENT_BOT), "staged by the Agent's own bot, which posts the result");
}));

// Mutation proof: staging with the installation's client, as before, leaves the person's DM without the chart and the
// next run unable to read it.
test("a chart an Agent makes in its own app's DM is its own bot's, is in the person's DM, and the next run there reads it back", async (t) => withHarness(t, async (h) => {
  const now = Math.floor(Date.now() / 1_000);
  const asked = `${now}.000960`;
  assert.equal((await h.deliver('events', appDm(asked, { text: 'make me a chart of boxes' }), { settle: true })).status, 200);
  const [job] = await turnsOn(h, asked);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  const { fileId, makers } = await chartRun(h, job, 'D1');
  assert.deepEqual(makers, MADE_BY(AGENT_BOT), "uploaded by the Agent's own bot");
  assert.deepEqual(h.filesIn('D1'), [fileId], "and in the person's DM with the reply that shares it");

  const next = `${now}.000970`;
  assert.equal((await h.deliver('events', appDm(next, { text: 'make the bars blue' }), { settle: true })).status, 200);
  const [follow] = await turnsOn(h, next);
  assert.ok(follow);
  const read = await runAttachmentClient(withHostedSlackApp(h.base, MAIN_APP), { agentId: 'agent_support', conversation: { workspaceId: TEAM, channelId: 'D1' } }, turnSpeakerSource(follow.id))
    .readAttachment(fileId, 1_000_000);
  assert.equal(new TextDecoder().decode(read.bytes), CHART, 'the next run reads the chart back to change it');
}));

// Mutation proof: a web run that names a Slack file id reads it with the Agent app's token, or the installation's.
test("a run in a web conversation reads no Slack file, as either bot; one in the app's DM still reads its own", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000975`;
  const file = boxesFile('F0WEBBOXES');
  h.hold('D1', { user: 'U1', text: 'count these', ts, files: [file] });
  assert.equal((await h.deliver('events', appDm(ts, { subtype: 'file_share', text: 'count these', files: [file] }), { settle: true, forged: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const read = (channelId: string, run = true) => runAttachmentClient(
    env, { agentId: 'agent_support', conversation: { workspaceId: TEAM, channelId } }, run ? turnSpeakerSource(job.id) : undefined,
  ).readAttachment(file.id, 1_000_000);
  const before = h.calls.length;
  const refused = (error: unknown) => error instanceof AttachmentReadError && error.code === 'file_not_found';
  await assert.rejects(read(mintWebConversationId()), refused);
  await assert.rejects(read(mintWebConversationId(), false), refused);
  assert.deepEqual(h.calls.slice(before).map(({ method }) => method), [], 'nothing leaves for Slack');
  assert.equal(new TextDecoder().decode((await read('D1')).bytes), BOXES);
  assert.deepEqual(h.calls.slice(before).filter(({ method }) => method.startsWith('files.')).map(({ method, token }) => [method, token]),
    [['files.info', AGENT_BOT], ['files.download', AGENT_BOT]]);
}));

test("a chart an Agent makes where Chickpea's bot speaks for it is uploaded and shared by Chickpea's bot, as before", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000980`;
  const message = messageIn('C1', ts, `<@${AGENT_BOT_USER}> make me a chart of boxes`);
  assert.equal((await h.deliverToChickpea(message.chickpea)).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual([job.assignment.agentId, job.turn.speaker], SUPPORT_THROUGH_CHICKPEA);
  const { fileId, makers } = await chartRun(h, job, 'C1');
  assert.deepEqual(makers, MADE_BY(MAIN_BOT));
  assert.deepEqual(h.filesIn('C1'), [fileId]);
}, { notMemberOf: { [AGENT_BOT]: ['C1'] } }));

// Mutation proof: answering with the installation's client when the app's bot cannot uploads the chart as Chickpea's bot.
test("a run that speaks as an Agent app's bot uploads nothing once that app can no longer answer, and is told why", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000990`;
  const text = `<@${AGENT_BOT_USER}> make me a chart of boxes`;
  const { app } = channelMessage(ts, text);
  assert.equal((await h.deliver('events', app, { settle: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  await setSupportApp(h, { state: 'needs_attention', at: Date.now(), startedBy: 'U1', reason: 'app_removed', resume: 'icon_set', app: { appId: AGENT_APP, clientId: '1.client' } });
  const before = h.calls.length;
  await assert.rejects(
    runSlackClient(withHostedSlackApp(h.base, MAIN_APP), { agentId: 'agent_support', conversation: { workspaceId: TEAM } }, turnSpeakerSource(job.id)),
    (error: unknown) => error instanceof SlackInstallationUnavailableError && error.reasonCode === 'agent_app_unavailable',
  );
  assert.deepEqual(h.calls.slice(before).filter(({ method }) => method.startsWith('files.') || method.startsWith('chat.')), [], 'no bot uploads or posts');
}));

// Mutation proof: taking the Agent's live app bot whichever bot the stored speaker names acts as a bot the run was never admitted to speak as.
test("a run whose stored speaker names a bot user its Agent's app no longer has acts as no bot: nothing is read, uploaded or posted", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000995`;
  const text = `<@${AGENT_BOT_USER}> how many boxes?`;
  h.hold('C1', { user: 'U1', text, ts, files: [boxesFile('F0REPLACEDBOXES')] });
  const { app } = channelMessage(ts, text);
  assert.equal((await h.deliver('events', { ...app, event: { ...app.event, files: [boxesFile('F0REPLACEDBOXES')] } }, { settle: true, forged: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  // The Agent's app is live again under another bot user, with a token Chickpea can read.
  const replaced = () => setSupportApp(h, {
    state: 'active', at: Date.now(), app: { appId: AGENT_APP, clientId: '1.client' }, icon: 'agent_avatar',
    botUserId: 'UAGENTBOT2', installedAt: Date.now(), installedBy: 'U1',
  });
  const { refused, tokens } = await readC2(h, 'agent_support', { ownBot: true, admitted: replaced });
  assert.equal(refused?.code, 'unavailable');
  assert.deepEqual(tokens, [], 'no bot reads the Channel');
  const before = h.calls.length;
  await assert.rejects(
    runSlackClient(withHostedSlackApp(h.base, MAIN_APP), { agentId: 'agent_support', conversation: { workspaceId: TEAM } }, turnSpeakerSource(job.id)),
    (error: unknown) => error instanceof SlackInstallationUnavailableError && error.reasonCode === 'agent_app_unavailable',
  );
  assert.deepEqual(await filesGiven(h, job), { status: 'failed', seen: [], readers: [] }, 'no bot reads the file');
  assert.deepEqual(h.calls.slice(before).filter(({ method }) => method.startsWith('files.') || method.startsWith('chat.')), [], 'no bot uploads or posts');
}, { history: C2_POSTS }));

// Mutation proof: taking the app's bot before the installation resolves uploads for a workspace whose installation is gone.
test("a run that speaks as an Agent app's bot uploads nothing once the workspace's installation is revoked", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.000997`;
  assert.equal((await h.deliver('events', appDm(ts, { text: 'make me a chart of boxes' }), { settle: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  await markSlackInstallationEnded(h.stores.config, TEAM, 'app_uninstalled');
  const before = h.calls.length;
  await assert.rejects(
    runSlackClient(withHostedSlackApp(h.base, MAIN_APP), { agentId: 'agent_support', conversation: { workspaceId: TEAM } }, turnSpeakerSource(job.id)),
    (error: unknown) => error instanceof SlackInstallationUnavailableError && error.reasonCode === 'installation_revoked',
  );
  assert.deepEqual(h.calls.slice(before).filter(({ method }) => method.startsWith('files.') || method.startsWith('chat.')), [], 'no bot uploads or posts');
}));

// Mutation proof: the service's own reader, the installation's, cannot read a file in the Agent app's DM.
test("upload_skills in an Agent app's own DM reads the person's skill file as that app's bot", async (t) => withHarness(t, async (h) => {
  const ts = `${Math.floor(Date.now() / 1_000)}.001000`;
  const file = {
    id: 'F0OWNSKILL', name: 'SKILL.md', mimetype: 'text/markdown', filetype: 'markdown', mode: 'hosted',
    preview: skillMarkdown('box-count', 'Count the boxes on an order.', '# Count\nAdd the boxes up.\n'),
  };
  h.hold('D1', { user: 'U1', text: 'add this skill', ts, files: [file] });
  assert.equal((await h.deliver('events', appDm(ts, { subtype: 'file_share', text: 'add this skill', files: [file] }), { settle: true, forged: true })).status, 200);
  const [job] = await turnsOn(h, ts);
  assert.ok(job);
  assert.deepEqual(job.turn.speaker, SUPPORT_BOT);
  const env = withHostedSlackApp(h.base, MAIN_APP);
  const signal: SlackManagementSignal = {
    agentId: 'agent_support', workspaceId: TEAM, channelId: 'D1', threadTs: ts, conversationKind: 'im', slackUserId: 'U1',
    eventId: 'EvOwnSkill', messageTs: ts, turnJobId: job.id, attachmentFileIds: [file.id], requesterText: 'add this skill',
  };
  const service = createLiveWorkspaceManagementService(env, { slackFiles: turnSlackFiles(env, signal) });
  const before = h.calls.length;
  const result = await invokeSlackWorkspaceManagementTool({
    signal, identity: h.stores.identity, service, name: 'upload_skills', args: { idempotencyKey: 'slack-upload' },
  });
  assert.deepEqual(h.calls.slice(before).filter(({ method }) => method.startsWith('files.')).map(({ method, token }) => [method, token]),
    [['files.info', AGENT_BOT], ['files.download', AGENT_BOT]]);
  assert.ok(result.ok && JSON.stringify(result.result).includes('box-count'), JSON.stringify(result));
}));

// A Work Board question asked in the app Agent's thread: its Answer button and form come to the bot that posted it.

/** A Channel task waiting on one question, whose card and question are posted in `threadTs` as `posted` returns them. */
async function boardQuestionIn(h: Harness, threadTs: string, posted: [card: string, question: string], title: string) {
  const owner = (await h.stores.identity.resolveSlackIdentity(TEAM, 'U1'))!;
  const organizationId = owner.membership.organizationId;
  const holder: BoardActor = {
    kind: 'external_client', membershipId: owner.membership.id, holderLabel: 'Claude Code', clientId: 'client_cc', name: 'Owner',
  };
  const at = Date.now();
  const { task } = await h.stores.board.createTask({
    organizationId, actor: { kind: 'agent', agentId: 'agent_support', label: 'Support' }, idempotencyKey: `${title}:create`, at,
    scope: { kind: 'channel', workspaceId: TEAM, channelId: 'C1' }, sourceVisibility: 'public', title,
    slackBinding: { workspaceId: TEAM, channelId: 'C1', threadTs },
  });
  await h.stores.board.claimTask({ organizationId, taskId: task.id, actor: holder, idempotencyKey: `${title}:claim`, at: at + 1 });
  await h.stores.board.askTask({ organizationId, taskId: task.id, actor: holder, idempotencyKey: `${title}:ask`, at: at + 2, question: 'Which region first?' });
  const replies = [...posted];
  const client = {
    chat: {
      postMessage: async () => ({ ok: true, ts: replies.shift() }),
      update: async (args: { ts: string }) => ({ ok: true, ts: args.ts }),
    },
  };
  const deps: BoardProjectionDeps = {
    store: h.stores.board,
    resolveInstallation: async (workspaceId) => ({ workspaceId, client } as never),
    threadAgent: async () => undefined,
    postSpeaker: async () => ({ kind: 'chickpea_as_agent' }),
    agentAppBot: async () => undefined,
    now: () => at + 3,
  };
  await drainBoardOutbox(deps);
  const asked = (await h.stores.board.getTask(organizationId, task.id, Date.now()))!;
  assert.equal(asked.lifecycle.state, 'needs_input');
  const question = (asked.lifecycle as Extract<BoardTaskView['lifecycle'], { state: 'needs_input' }>).question;
  assert.equal(question.askMessageTs, posted[1]);
  return { organizationId, task: asked, question, askTs: posted[1] };
}

function answerPress(task: BoardTaskView, questionId: string, askTs: string, threadTs: string) {
  return {
    type: 'block_actions', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger-1',
    container: { type: 'message', channel_id: 'C1', message_ts: askTs, is_ephemeral: false },
    channel: { id: 'C1' }, message: { ts: askTs, thread_ts: threadTs },
    actions: [{
      type: 'button', action_id: BOARD_ANSWER_ACTION_ID, block_id: `${BOARD_BLOCK_ID_PREFIX}ask.${task.id}.actions`,
      value: `${task.id}:${questionId}`, action_ts: '1900000000.000060',
    }],
    state: { values: {} },
  };
}

function answerForm(privateMetadata: string, answer: string, viewId = 'V1') {
  return {
    type: 'view_submission', api_app_id: AGENT_APP, team: { id: TEAM }, user: { id: 'U1' },
    view: {
      id: viewId, callback_id: BOARD_ANSWER_CALLBACK_ID, private_metadata: privateMetadata,
      state: { values: { [BOARD_ANSWER_BLOCK_ID]: { answer: { type: 'plain_text_input', value: answer } } } },
    },
  };
}

test("an Answer on a Work Board question the app Agent's bot asked in its thread opens the form and saves the answer, all as that bot", async (t) => withHarness(t, async (h) => {
  const threadTs = '1900000200.000050';
  const { organizationId, task, question, askTs } = await boardQuestionIn(h, threadTs, ['1900000200.000100', '1900000200.000300'], 'Pick a region');
  // Support's bot posted the question in the thread, as Slack shows it.
  h.hold('C1', { ts: threadTs, user: 'U1', text: `<@${AGENT_BOT_USER}> pick a region` });
  h.hold('C1', { ts: askTs, user: AGENT_BOT_USER, text: 'Question on Pick a region', thread_ts: threadTs });

  h.calls.length = 0;
  assert.equal((await h.deliver('interactions', answerPress(task, question.id, askTs, threadTs), { settle: true })).status, 200);
  const opened = h.calls.find(({ method }) => method === 'views.open');
  assert.ok(opened, 'the press opens the form');
  assert.ok(h.calls.every(({ token }) => token === AGENT_BOT), "the press is handled with the Agent's own bot");
  const view = JSON.parse(opened.body.get('view')!) as { callback_id: string; private_metadata: string };
  assert.equal(view.callback_id, BOARD_ANSWER_CALLBACK_ID);
  assert.equal(JSON.parse(view.private_metadata).threadTs, threadTs);

  h.calls.length = 0;
  const sent = await h.deliver('interactions', answerForm(view.private_metadata, 'eu first'), { settle: true });
  assert.deepEqual([sent.status, await sent.text()], [200, ''], 'the form closes');
  const read = h.calls.find(({ method }) => method === 'conversations.replies' || method === 'conversations.history');
  assert.deepEqual([read?.method, read?.body.get('ts'), read?.body.get('latest')], ['conversations.replies', threadTs, askTs],
    "the question is read back in its thread, where Slack keeps a reply");
  const answered = (await h.stores.board.getTask(organizationId, task.id, Date.now()))!;
  assert.equal(answered.lifecycle.state, 'claimed', 'the answer is saved and resumes the task');
  const answer = (await h.stores.board.listMessages(organizationId, task.id)).find(({ kind }) => kind === 'answer');
  assert.equal(answer?.text, 'eu first');
  assert.deepEqual(answer?.author, { kind: 'member', membershipId: h.ownerMembershipId, label: 'Owner' });
  const redraw = h.calls.find(({ method }) => method === 'chat.update');
  assert.deepEqual([redraw?.token, redraw?.body.get('channel'), redraw?.body.get('ts')], [AGENT_BOT, 'C1', askTs],
    "the question's card is edited in place by the bot that posted it");
  assert.match(redraw?.body.get('blocks') ?? '', /Answered by Owner/);
  assert.ok(h.calls.every(({ token }) => token === AGENT_BOT), "the save is handled with the Agent's own bot");
}));

test("an Answer on a Work Board question another bot posted is refused on the app Agent's app, both the press and the form", async (t) => withHarness(t, async (h) => {
  const threadTs = '1900000300.000050';
  const { organizationId, task, question, askTs } = await boardQuestionIn(h, threadTs, ['1900000300.000100', '1900000300.000300'], 'Pick a region');
  // Chickpea's own bot posted this question: only Chickpea's app takes its presses.
  h.hold('C1', { ts: threadTs, user: 'U1', text: 'pick a region' });
  h.hold('C1', { ts: askTs, user: 'UBOT', text: 'Question on Pick a region', thread_ts: threadTs });

  h.calls.length = 0;
  assert.equal((await h.deliver('interactions', answerPress(task, question.id, askTs, threadTs), { settle: true })).status, 200);
  assert.equal(h.calls.some(({ method }) => method === 'views.open'), false, 'no form opens');
  assert.equal(h.calls.some(({ method }) => method.startsWith('chat.')), false, 'and nothing is said or edited');

  const metadata = JSON.stringify({ taskId: task.id, questionId: question.id, workspaceId: TEAM, channelId: 'C1', messageTs: askTs, threadTs });
  h.calls.length = 0;
  const sent = await h.deliver('interactions', answerForm(metadata, 'us first'), { settle: true });
  assert.equal(sent.status, 200);
  assert.ok(h.calls.some(({ method, body }) => method === 'conversations.replies' && body.get('ts') === threadTs), 'the question is read back');
  assert.equal(h.calls.some(({ method }) => method === 'chat.update' || method === 'users.info'), false, 'nothing is checked or edited further');
  assert.equal((await h.stores.board.getTask(organizationId, task.id, Date.now()))!.lifecycle.state, 'needs_input', 'nothing is saved');
  assert.equal((await h.stores.board.listMessages(organizationId, task.id)).some(({ kind }) => kind === 'answer'), false);
}));
