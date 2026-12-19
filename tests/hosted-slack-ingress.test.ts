import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { Hono, type ExecutionContext } from 'hono';

import type { BetterAuthDatabaseBackend } from '../src/auth/better-auth-backend.ts';
import { withBetterAuthBackend } from '../src/auth/better-auth-environment.ts';
import { START_AGENT_ACTION_ID } from '../src/slack/app-home.ts';
import { channel as slackChannel } from '../src/channels/slack.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  closeNodeStateStores,
  getSlackCredentialResolutionDependencies,
  resolveStores,
  type AppStores,
  type PlatformEnv,
} from '../src/config/state-backend.ts';
import {
  HOSTED_SLACK_INSTALLATION_ID,
  WORKSPACE_SLACK_INSTALLATION_ID,
} from '../src/config/types.ts';
import {
  describeSlackCredentialSources,
  invalidateStoredSlackPublicUrl,
  readSlackConnectionRevision,
  readStoredSlackTeamInfo,
  resolveSlackCredentials,
} from '../src/slack/credentials.ts';
import { generateCredentialKeyring, loadCredentialKeyring } from '../src/slack/credential-keyring.ts';
import {
  backfillHostedWorkspaceInstallation,
  syncHostedWorkspaceInstallation,
} from '../src/slack/hosted-installation.ts';
import { withHostedSlackApp } from '../src/slack/hosted-slack-app.ts';
import { answerSlackInteractionBy, createSlackInteractionAck, withSlackInteractionAck } from '../src/slack/interaction-ack.ts';
import { SLACK_PENDING_ENVELOPE_SETTING } from '../src/slack/installation-handshake.ts';
import {
  invalidateSlackInstallationCredentialCache,
  promoteSlackCredentialBundle,
  stageSlackCredentialBundle,
  writeHostedSlackBotCredentials,
} from '../src/slack/installation-credentials.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { CREDITS_ASK_ADMIN_ACTION, CREDITS_ASK_ADMIN_BLOCK } from '../src/slack/credits-ask.ts';
import { creditsAskOwnerDmText, fundingRefusalReply } from '../src/slack/funding-refusal-reply.ts';
import { resolveSlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import { stopNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { repairSlackInteractionProgress } from '../src/slack/run-turn.ts';
import {
  PRIVATE_CHANNEL_SETUP_ADD_ACTION,
  PRIVATE_CHANNEL_SETUP_AGENT_ACTION,
  PRIVATE_CHANNEL_SETUP_CHOICE_BLOCK,
} from '../src/slack/private-channel-setup.ts';
import { validateRequestForm } from '../src/slack/ui/presentation-tools.ts';
import { formFieldActionId, formFieldBlockId } from '../src/slack/ui/render-form.ts';
import { uiActionId, uiBlockId, uiSurfaceId, type UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { withDirectSlackInstall } from './helpers/direct-slack-install.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

/**
 * A host serving many installations verifies each Slack delivery with its one
 * app's signing secret, routes it by the workspace that received it, and
 * hands Core that installation's env with the app attached. Core verifies
 * again, acts only for the host's app and its own workspace record, and
 * reaches Slack only with the installation's own bot.
 */

const APP = { appId: 'AHOSTED1', signingSecret: 'hosted-app-signing-secret' };
const TEAM = 'TTENANT1';
const BOT_TOKEN = 'xoxb-hosted-tenant-bot';
const HOSTED = { CHICKPEA_TENANCY: 'installation', SLACK_TAG_PUBLIC_URL: 'https://hosted.example' };

interface SlackCall {
  method: string;
  token: string | undefined;
  body: URLSearchParams;
}

interface Harness {
  env: PlatformEnv;
  stores: AppStores;
  calls: SlackCall[];
  ownerMembershipId: string;
  /** POST a signed delivery through Core's Slack route. */
  deliver(kind: 'events' | 'interactions', body: Record<string, unknown>, options?: {
    secret?: string;
    timestamp?: number;
    env?: PlatformEnv;
    /** The request's execution context, as a Worker has; Core detaches its work there. */
    ctx?: ExecutionContext;
  }): Promise<Response>;
  /** A signed Events API envelope for this installation's team. */
  event(event: Record<string, unknown>, patch?: Record<string, unknown>): Record<string, unknown>;
  settle(until: () => boolean | Promise<boolean>): Promise<void>;
}

async function withHostedInstallation(
  t: TestContext,
  run: (harness: Harness) => Promise<void>,
  options: { installationId?: string; record?: boolean } = {},
): Promise<void> {
  await stopNodeTurnRelay();
  const keys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH', 'CHICKPEA_CREDENTIAL_KEYRING_PATH'] as const;
  const previous = keys.map((key) => process.env[key]);
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-hosted-slack-'));
  process.env.TAG_DB_PATH = ':memory:';
  process.env.SLACK_STATE_DB_PATH = ':memory:';
  process.env.CHICKPEA_AUTH_DB_PATH = ':memory:';
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(directory, 'credential-keyring.json');
  const previousFetch = globalThis.fetch;
  closeNodeStateStores();
  invalidateSlackInstallationCredentialCache();
  invalidateStoredSlackPublicUrl();
  t.after(() => {
    globalThis.fetch = previousFetch;
    closeNodeStateStores();
    invalidateSlackInstallationCredentialCache();
    invalidateStoredSlackPublicUrl();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(directory, { recursive: true, force: true });
  });

  const env = withHostedSlackApp(
    scopeInstallationEnv(HOSTED, { installationId: options.installationId ?? 'inst_tenant_a' }),
    APP,
  );
  const stores = resolveStores(env);
  const owner = await createSlackOwner(stores.identity, { teamId: TEAM, userId: 'U1' });
  await writeHostedSlackBotCredentials({ state: stores.identity, keyring: loadCredentialKeyring() }, null, {
    botToken: BOT_TOKEN, botUserId: 'UBOT', appId: APP.appId, teamId: TEAM,
    grantedScopes: ['chat:write', 'users:read'], validatedAt: Date.now(),
  });
  if (options.record !== false) {
    await syncHostedWorkspaceInstallation(env, { teamId: TEAM, appId: APP.appId, botUserId: 'UBOT' });
  }

  const calls: SlackCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    assert.equal(url.hostname, 'slack.com', `no call leaves for ${url.hostname}`);
    const method = url.pathname.split('/').at(-1)!;
    const body = new URLSearchParams(await request.clone().text().catch(() => ''));
    const authorization = request.headers.get('authorization') ?? undefined;
    calls.push({ method, token: authorization?.replace(/^Bearer /, '') ?? body.get('token') ?? undefined, body });
    const user = body.get('user') ?? 'U1';
    const answer = method === 'auth.test'
      ? { ok: true, team_id: TEAM, user_id: 'UBOT', bot_id: 'BBOT', app_id: APP.appId, team: 'Tenant' }
      : method === 'users.info'
        ? {
            ok: true,
            user: {
              id: user, team_id: TEAM, name: user, deleted: false, is_bot: false, is_app_user: false,
              is_restricted: false, is_ultra_restricted: false, is_stranger: false,
            },
          }
        : method === 'conversations.info'
          ? {
              ok: true,
              channel: body.get('channel')?.startsWith('C')
                ? { id: body.get('channel'), name: 'ops', is_channel: true, is_private: false, is_member: true, is_archived: false }
                : { id: body.get('channel'), is_im: true, user: 'U1' },
            }
          : method === 'conversations.members'
            ? { ok: true, members: ['U1', 'UBOT'], response_metadata: { next_cursor: '' } }
            : method === 'conversations.open'
              ? { ok: true, channel: { id: 'DHOME' } }
              : method.startsWith('chat.')
                ? { ok: true, ts: '1900000000.000100', channel: body.get('channel') ?? 'D1' }
                : { ok: true };
    return Response.json(answer, { headers: { 'x-oauth-scopes': 'chat:write,users:read' } });
  }) as typeof fetch;

  const ingress = new Hono();
  ingress.route('/channels/slack', slackChannel.route());
  let eventCount = 0;
  await run({
    env,
    stores,
    calls,
    ownerMembershipId: owner.membership.id,
    async deliver(kind, body, deliveryOptions = {}) {
      const raw = kind === 'events'
        ? JSON.stringify(body)
        : new URLSearchParams({ payload: JSON.stringify(body) }).toString();
      const timestamp = String(deliveryOptions.timestamp ?? Math.floor(Date.now() / 1_000));
      const signature = createHmac('sha256', deliveryOptions.secret ?? APP.signingSecret)
        .update(`v0:${timestamp}:${raw}`).digest('hex');
      return ingress.request(`/channels/slack/${kind}`, {
        method: 'POST',
        headers: {
          'content-type': kind === 'events' ? 'application/json' : 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': `v0=${signature}`,
        },
        body: raw,
      }, deliveryOptions.env ?? env, deliveryOptions.ctx);
    },
    event(event, patch = {}) {
      eventCount += 1;
      return {
        token: '', team_id: TEAM, api_app_id: APP.appId, type: 'event_callback',
        event_id: `EvHosted${eventCount}`, event_time: Math.floor(Date.now() / 1_000),
        authorizations: [{ team_id: TEAM, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
        event, ...patch,
      };
    },
    async settle(until) {
      for (let tries = 0; tries < 200; tries += 1) {
        if (await until()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('detached Slack work did not settle');
    },
  });
}

const tokensUsed = (calls: SlackCall[]) => [...new Set(calls.map(({ token }) => token))];

test('a hosted delivery verifies only with the host app\'s signing secret, and only for its app', async (t) => {
  await withHostedInstallation(t, async (h) => {
    // A bundle-style signing secret in the installation's store is never a verifier.
    const credentials = { state: h.stores.identity, keyring: loadCredentialKeyring() };
    const legacy = await stageSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, identityClass: 'workspace_installation',
      purpose: 'connected_credentials', expectedActiveRevision: null, appId: APP.appId, teamId: TEAM,
      secrets: { signingSecret: 'bundle-signing-secret', botToken: 'xoxb-bundle' },
    });
    await promoteSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, candidateRevision: legacy.revision, expectedActiveRevision: null,
    });
    const home = h.event({ type: 'app_home_opened', user: 'U1', channel: 'DHOME', tab: 'home' });
    assert.equal((await h.deliver('events', home, { secret: 'bundle-signing-secret' })).status, 401);
    assert.equal((await h.deliver('events', home, { secret: 'wrong-secret' })).status, 401);
    assert.equal((await h.deliver('events', home, {
      timestamp: Math.floor(Date.now() / 1_000) - 301,
    })).status, 401, 'a stale signature is refused');
    const unconfigured = scopeInstallationEnv(HOSTED, { installationId: 'inst_tenant_a' });
    const missing = await h.deliver('events', home, { env: unconfigured });
    assert.equal(missing.status, 401);
    assert.deepEqual(await missing.json(), { error: 'slack_not_configured' });
    assert.equal((await h.deliver('interactions', { type: 'block_actions', team: { id: TEAM } }, {
      env: unconfigured,
    })).status, 401);

    // Another app's delivery, even signed with this secret, is acknowledged and dropped.
    const otherApp = await h.deliver('events', { ...home, api_app_id: 'AOTHERAPP' });
    assert.equal(otherApp.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(h.calls, [], 'nothing reached Slack');

    assert.equal((await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }))).status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'views.publish'));
    assert.deepEqual(tokensUsed(h.calls), [BOT_TOKEN], 'the installation\'s own bot published App Home');
  });
});

test('opening a hosted Messages tab sets the first prompts with the installation\'s bot and queues the introduction', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const opened = h.event({ type: 'app_home_opened', user: 'U1', channel: 'DHOME', tab: 'messages' });
    assert.equal((await h.deliver('events', opened)).status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'views.publish'));
    assert.deepEqual(h.calls.filter(({ method }) => method === 'assistant.threads.setSuggestedPrompts')
      .map(({ token, body }) => ({
        token,
        channel: body.get('channel_id'),
        thread: body.get('thread_ts'),
        prompts: JSON.parse(body.get('prompts') ?? 'null'),
      })), [{
      token: BOT_TOKEN,
      channel: 'DHOME',
      thread: null,
      prompts: [
        { title: 'Create my first Agent', message: 'Help me create my first Agent. Ask me what my team works on.' },
        { title: 'Ideas for my team', message: 'What kinds of Agents could help my team?' },
        { title: 'Connect a tool', message: 'Which tools can my Agents connect to?' },
      ],
    }]);
    const now = Date.now();
    assert.deepEqual((await h.stores.management.claimDueOutbox(now + 1, 10, now + 30_000))
      .map(({ destination, receipt }) => ({ destination, receipt })), [{
      destination: { kind: 'slack_dm', workspaceId: TEAM, slackUserId: 'U1' },
      receipt: { kind: 'chickpea_introduction', trigger: 'first_interaction', usable: { agents: [], more: 0 } },
    }]);
  });
});

test('a hosted delivery with a bad signature is refused before any store is read', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const reads: string[] = [];
    const spy = (store: object, name: string) => {
      const target = store as Record<string, (...args: unknown[]) => unknown>;
      const original = target[name]!;
      target[name] = (...args: unknown[]) => {
        reads.push(name);
        return original.apply(store, args);
      };
      t.after(() => { delete target[name]; });
    };
    for (const name of ['getActiveSlackCredentialRevision', 'getSlackCredentialControl', 'getAuthControl']) {
      spy(h.stores.identity, name);
    }
    spy(h.stores.config, 'getWorkspaceInstallation');
    spy(h.stores.settings, 'getSetting');
    const home = h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' });
    assert.equal((await h.deliver('events', home, { secret: 'forged-secret' })).status, 401);
    assert.equal((await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' }, actions: [],
    }, { secret: 'forged-secret' })).status, 401);
    assert.equal(reads.length, 0, reads.join());
    // A verified delivery reads the installation's own state as before.
    assert.equal((await h.deliver('events', home)).status, 200);
    assert.ok(reads.includes('getWorkspaceInstallation'));
  });
});

test('a standalone delivery reads its installation beside its credentials, once each; a forged one never waits on that read', async () => {
  await withDirectSlackInstall({}, async (install) => {
    const reads: string[] = [];
    const hold = (store: object, name: string) => {
      const target = store as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const original = target[name]!.bind(store);
      const held = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      target[name] = async (...args) => {
        reads.push(name);
        reached.resolve();
        await held.promise;
        return original(...args);
      };
      return { read: reached.promise, release: held.resolve };
    };
    const event = (eventId: string) => ({
      token: '', team_id: 'T1', api_app_id: 'A1', type: 'event_callback', event_id: eventId,
      event_time: Math.floor(Date.now() / 1_000), event: { type: 'app_context_changed' },
    });

    const installation = hold(install.stores.config, 'getWorkspaceInstallation');
    const forged = await Promise.race([
      install.deliver('events', event('EvForged'), undefined, 'forged-secret'),
      new Promise<'waited'>((resolve) => setTimeout(resolve, 1_000, 'waited')),
    ]);
    assert.notEqual(forged, 'waited', 'a forged delivery is answered without its installation read');
    assert.equal((forged as Response).status, 401);
    installation.release();

    reads.length = 0;
    const credentials = hold(install.stores.identity, 'getActiveSlackCredentialRevision');
    const signed = install.deliver('events', event('EvSigned'));
    await credentials.read;
    assert.ok(reads.includes('getWorkspaceInstallation'), 'the installation is read while the credentials are');
    credentials.release();
    assert.equal((await signed).status, 200);
    assert.deepEqual(reads.toSorted(), ['getActiveSlackCredentialRevision', 'getWorkspaceInstallation'],
      'the handler reuses both reads');
  });
});

test('a hosted app\'s url_verification is answered without recording a challenge or finishing a setup', async (t) => {
  await withHostedInstallation(t, async (h) => {
    // Nor does it look for a standalone credential recovery, which a host never runs.
    const identity = h.stores.identity as unknown as Record<string, () => unknown>;
    let recoveryLookups = 0;
    identity.getWaitingSlackRecoverySession = () => { recoveryLookups += 1; return Promise.resolve(undefined); };
    t.after(() => { delete identity.getWaitingSlackRecoverySession; });
    const response = await h.deliver('events', { token: '', type: 'url_verification', challenge: 'challenge-value' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { challenge: 'challenge-value' });
    assert.equal(recoveryLookups, 0);
    assert.equal(await h.stores.settings.getSetting(SLACK_PENDING_ENVELOPE_SETTING), undefined);
    assert.equal(await h.stores.identity.getSlackSetupTransaction('setup_default'), undefined);
  });
});

test('Core drops a hosted event routed to the wrong workspace, an org-wide install or a shared channel without authorization', async (t) => {
  await withHostedInstallation(t, async (h) => {
    // A record written to wait for events before installations started healthy.
    await h.stores.config.updateWorkspaceInstallation(TEAM, {
      health: 'needs_attention', healthDetail: 'events_verification_pending',
    });
    const home = { type: 'app_home_opened', user: 'U1', tab: 'home' };
    for (const patch of [
      { context_team_id: 'TOTHER' },
      { authorizations: [{ team_id: null, is_enterprise_install: true }] },
      { authorizations: [{ team_id: 'TOTHER', is_enterprise_install: false }] },
      { authorizations: undefined, is_ext_shared_channel: true },
    ]) {
      assert.equal((await h.deliver('events', h.event(home, patch))).status, 200, JSON.stringify(patch));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(h.calls, []);
    assert.equal((await h.stores.config.getWorkspaceInstallation(TEAM))?.health, 'needs_attention',
      'a dropped delivery is not the installation\'s first event');
  });
});

test('every runtime Slack path of a hosted installation acts as its own bot', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const failures: string[] = [];
    const errors = console.error;
    const warnings = console.warn;
    console.error = (...args: unknown[]) => { failures.push(args.map(String).join(' ')); };
    console.warn = (...args: unknown[]) => { failures.push(args.map(String).join(' ')); };
    t.after(() => { console.error = errors; console.warn = warnings; });
    const ofMethod = (method: string) => h.calls.filter((call) => call.method === method);

    // App Home.
    assert.equal((await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }))).status, 200);
    await h.settle(() => ofMethod('views.publish').length === 1);

    // A direct message reaches admission with the installation's bot.
    const before = h.calls.length;
    assert.equal((await h.deliver('events', h.event({
      type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', ts: '1800000001.000100', text: 'hello',
    }))).status, 200);
    await h.settle(() => h.calls.length > before);

    // A modal button without its card is refused privately, through the same bot.
    const click = (actionId: string) => ({
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' },
      trigger_id: 'trigger1', container: { type: 'message', channel_id: 'C1', message_ts: '1800000002.000100' },
      channel: { id: 'C1' }, message: { ts: '1800000002.000100' },
      actions: [{
        action_id: actionId, block_id: uiBlockId('ui', 'a'.repeat(32), 1), type: 'button',
        value: `${'a'.repeat(32)}:0`, action_ts: '1800000003.000100',
      }],
    });
    assert.equal((await h.deliver('interactions', click(uiActionId('ui', 'form_open', 0)))).status, 200);
    await h.settle(() => ofMethod('chat.postEphemeral').length === 1);

    // A form submission whose card is gone keeps the modal open with Slack's errors.
    const submission = await h.deliver('interactions', {
      type: 'view_submission', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' },
      view: { id: 'V1', callback_id: 'chickpea.ui.v1.form', private_metadata: 'b'.repeat(32), state: { values: {} } },
    });
    assert.equal(submission.status, 200);
    assert.ok(((await submission.json()) as { response_action?: string }).response_action);

    // Private Channel setup (an unknown card ends quietly after its credentials).
    assert.equal((await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' },
      channel: { id: 'GPRIVATE1' }, container: { type: 'message', is_ephemeral: true, channel_id: 'GPRIVATE1' },
      actions: [{ action_id: PRIVATE_CHANNEL_SETUP_ADD_ACTION, value: 'setup1', action_ts: '1800000004.000100' }],
      state: { values: { [PRIVATE_CHANNEL_SETUP_CHOICE_BLOCK]: {
        [PRIVATE_CHANNEL_SETUP_AGENT_ACTION]: { type: 'static_select', selected_option: null },
      } } },
    })).status, 200);

    // Slack's Stop button stops the Agent's running turn in its thread.
    const rootTs = '1800000000.000100';
    await h.stores.config.createAgent({
      id: 'agent_ops', name: 'ops', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/hosted', creatorMembershipId: h.ownerMembershipId, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'ops', normalizedHandle: 'ops', desiredState: 'active', health: 'healthy',
        userGroupId: 'SOPS', avatar: { kind: 'generated', revision: 1, seed: 'ops' },
      },
    });
    const agent = await h.stores.config.getAgent('agent_ops');
    await h.stores.config.putChannel({ workspaceId: TEAM, channelId: 'C1', label: 'ops', lifecycle: 'active' }, 0);
    await h.stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: 'C1', agentId: 'agent_ops', status: 'active',
      createdByMembershipId: h.ownerMembershipId, channelLabel: 'ops', channelIsPrivate: false,
    }, 0, 'system');
    await h.stores.config.putAgentThreadRoute({
      workspaceId: TEAM, channelId: 'C1', threadTs: rootTs, agentId: 'agent_ops',
      agentGeneration: agent.configurationGeneration ?? agent.revision, ownerIncarnation: 1,
    }, 0);
    const jobId = `msg:C1:${rootTs}`;
    await h.stores.slackState.enqueueTurn!({
      id: jobId, evtKey: `evt:${rootTs}`, msgKey: jobId,
      turn: {
        workspaceId: TEAM, channelId: 'C1', userId: 'U1', text: 'Investigate.', eventId: 'EvRoot',
        messageTs: rootTs, threadTs: rootTs, source: 'app_mention', channelType: 'channel', contextMode: 'thread',
      },
      assignment: { runtimeContract: 'chickpea-v1', agentId: 'agent_ops', agent: { id: 'agent_ops' } },
    } as unknown as Parameters<NonNullable<AppStores['slackState']['enqueueTurn']>>[0]);
    assert.equal((await h.deliver('events', h.event({
      type: 'agent_session_stopped', channel: 'C1', thread_ts: rootTs, user: 'U1',
      event_ts: '1800000005.000100', streaming_message_ts: [],
    }))).status, 200);
    await h.settle(async () => Boolean((await h.stores.slackState.listPendingTurns!())
      .find((job) => job.id === jobId)?.stop));

    // The relay's execution context for a durable turn.
    const context = await resolveSlackInstallationExecutionContext(TEAM, h.env);
    assert.equal(context.botToken, BOT_TOKEN);
    assert.equal(context.transportMode, 'direct');

    // The shared readers behind turns, memory, routines, attachments and Admin.
    assert.equal((await resolveSlackCredentials(h.env)).botToken, BOT_TOKEN);
    assert.deepEqual(await describeSlackCredentialSources(h.env),
      { botToken: 'stored', signingSecret: 'missing', botUserId: 'stored' });
    assert.equal((await readStoredSlackTeamInfo(h.env)).teamId, TEAM);
    const dependencies = getSlackCredentialResolutionDependencies(h.env);
    const active = await h.stores.identity.getActiveSlackCredentialRevision(HOSTED_SLACK_INSTALLATION_ID);
    assert.equal(await readSlackConnectionRevision(h.stores.settings, dependencies), active?.revision);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(tokensUsed(h.calls), [BOT_TOKEN], JSON.stringify(h.calls.map(({ method }) => method)));
    assert.deepEqual(failures.filter((line) => /installation|standalone|credential/i.test(line)), [],
      'no path asked for another slot');
  });
});

const FEEDBACK_THREAD = '1800000000.000100';

/** Support's two-field feedback form, open in C1's thread unless patched. */
async function putFeedbackForm(h: Harness, key: string, patch: Partial<UiSurfaceRecord> = {}): Promise<string> {
  const now = Date.now();
  const surfaceId = uiSurfaceId(`msg:C1:${FEEDBACK_THREAD}`, key);
  await h.stores.slackState.executeUiSurface!({
    kind: 'put_surface',
    record: {
      id: surfaceId, namespace: 'ui', workspaceId: TEAM, channelId: 'C1',
      threadTs: FEEDBACK_THREAD, conversationThreadTs: FEEDBACK_THREAD, conversationKind: 'channel',
      agentId: 'agent_ops', turnJobId: `msg:C1:${FEEDBACK_THREAD}`, requesterUserId: 'U1',
      spec: {
        kind: 'form',
        form: validateRequestForm({
          title: 'Support feedback',
          fields: [
            { key: 'experience', label: 'Overall experience', type: 'text', required: true },
            { key: 'email', label: 'Your email', type: 'email' },
          ],
        }),
      },
      status: 'open', messageTs: '1800000000.000200', createdAt: now, updatedAt: now, expiresAt: now + 60_000,
      ...patch,
    },
  });
  return surfaceId;
}

function feedbackSubmission(surfaceId: string, email: string): Record<string, unknown> {
  return {
    type: 'view_submission', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' },
    view: {
      id: 'V1', callback_id: 'chickpea.ui.v1.form', private_metadata: surfaceId,
      state: {
        values: {
          [formFieldBlockId(surfaceId, 0)]: { [formFieldActionId(0)]: { type: 'plain_text_input', value: 'Great' } },
          [formFieldBlockId(surfaceId, 1)]: { [formFieldActionId(1)]: { type: 'email_text_input', value: email } },
        },
      },
    },
  };
}

/** An acknowledgement the host's deadline already holds: Slack has its empty 200. */
function heldByHost() {
  const ack = createSlackInteractionAck(new Request('https://hosted.example'));
  assert.equal(ack.claim(), true);
  return ack;
}

const notices = (h: Harness) => h.calls.filter(({ method }) => method === 'chat.postEphemeral').map(({ body }) => body.get('text'));
const surfaceStatus = async (h: Harness, id: string) => {
  const read = await h.stores.slackState.executeUiSurface!({ kind: 'get_surface', id });
  return read.kind === 'surface' ? read.surface?.status : undefined;
};

test('a hosted modal\'s field errors are Slack\'s answer only while the host has not acknowledged it', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const surfaceId = await putFeedbackForm(h, 'form:1');
    const invalid = feedbackSubmission(surfaceId, 'not an email');
    const errors = { response_action: 'errors', errors: { [formFieldBlockId(surfaceId, 1)]: 'Enter an email address.' } };

    // No host racing it (a direct install): the errors are the answer, as before.
    assert.deepEqual(await (await h.deliver('interactions', invalid)).json(), errors);

    // Checked in time: Core claims the acknowledgement, so the host waits for
    // its errors and the modal stays open showing them.
    const inTime = createSlackInteractionAck(new Request('https://hosted.example'));
    assert.deepEqual(await (await h.deliver('interactions', invalid, { env: withSlackInteractionAck(h.env, inTime) })).json(), errors);
    assert.equal(inTime.claim(), false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(notices(h), []);

    // Checked just after the host's deadline: the host has already closed the
    // modal with its empty 200, so Core's answer is empty too and the person
    // hears privately what to fix.
    const closed = await h.deliver('interactions', invalid, { env: withSlackInteractionAck(h.env, heldByHost()) });
    assert.deepEqual([closed.status, await closed.text()], [200, '']);
    await h.settle(() => notices(h).length === 1);
    assert.deepEqual(notices(h), ['Not sent yet. Press Fill in, fix these, then press Submit again:\n• Your email: Enter an email address.']);
    assert.equal(await surfaceStatus(h, surfaceId), 'open');
  });
});

test('a resolved or expired hosted card whose acknowledgement the host holds is told privately, and starts nothing', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const answered = await putFeedbackForm(h, 'form:answered', { status: 'resolved' });
    const expired = await putFeedbackForm(h, 'form:expired', { expiresAt: Date.now() - 1 });
    for (const surfaceId of [answered, expired]) {
      const response = await h.deliver('interactions', feedbackSubmission(surfaceId, 'ap@acme.test'), {
        env: withSlackInteractionAck(h.env, heldByHost()),
      });
      assert.deepEqual([response.status, await response.text()], [200, '']);
    }
    await h.settle(() => notices(h).length === 2);
    assert.deepEqual(notices(h).sort(), ['This has closed. Reply in the thread instead.', 'This was already answered.']);
    assert.equal(await surfaceStatus(h, answered), 'resolved');
    assert.equal(await surfaceStatus(h, expired), 'expired');
    assert.deepEqual(await h.stores.slackState.listPendingTurns!(), []);
  });
});

test('a valid hosted modal Core answers after the host\'s deadline is admitted once, kept alive only by waitUntil', async (t) => {
  await withHostedInstallation(t, async (h) => {
    await h.stores.config.createAgent({
      id: 'agent_ops', name: 'ops', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/hosted', creatorMembershipId: h.ownerMembershipId, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'ops', normalizedHandle: 'ops', desiredState: 'active', health: 'healthy',
        userGroupId: 'SOPS', avatar: { kind: 'generated', revision: 1, seed: 'ops' },
      },
    });
    const agent = await h.stores.config.getAgent('agent_ops');
    await h.stores.config.putChannel({ workspaceId: TEAM, channelId: 'C1', label: 'ops', lifecycle: 'active' }, 0);
    await h.stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: 'C1', agentId: 'agent_ops', status: 'active',
      createdByMembershipId: h.ownerMembershipId, channelLabel: 'ops', channelIsPrivate: false,
    }, 0, 'system');
    await h.stores.config.putAgentThreadRoute({
      workspaceId: TEAM, channelId: 'C1', threadTs: FEEDBACK_THREAD, agentId: 'agent_ops',
      agentGeneration: agent.configurationGeneration ?? agent.revision, ownerIncarnation: 1,
    }, 0);
    const surfaceId = await putFeedbackForm(h, 'form:valid');

    // Only what reaches waitUntil outlives the response, as on Workers.
    const kept: Promise<unknown>[] = [];
    const ctx: ExecutionContext = { waitUntil: (promise) => { kept.push(promise); }, passThroughOnException() {}, props: {} };
    // A cold start: Core begins only after the host's deadline has passed.
    const ack = createSlackInteractionAck(new Request('https://hosted.example'), Date.now() - 3_000);
    const core = new Promise((resolve) => setTimeout(resolve, 20)).then(() => h.deliver(
      'interactions', feedbackSubmission(surfaceId, 'ap@acme.test'), { env: withSlackInteractionAck(h.env, ack), ctx },
    ));
    const answered = await answerSlackInteractionBy(ack, core, () => new Response(null, { status: 200 }), ctx.waitUntil);
    assert.deepEqual([answered.status, await answered.text()], [200, '']);
    assert.ok(kept.includes(core), 'Core\'s answer was handed to waitUntil');
    assert.equal(await surfaceStatus(h, surfaceId), 'open', 'nothing admitted before the response');

    while (kept.length) await kept.shift();
    assert.equal(await surfaceStatus(h, surfaceId), 'resolved');
    const turns = (await h.stores.slackState.listPendingTurns!()).filter((job) => job.turn.uiResponse?.kind === 'form');
    assert.equal(turns.length, 1);
    assert.deepEqual(JSON.parse(turns[0]!.turn.uiResponse!.values![0]!), { experience: 'Great', email: 'ap@acme.test' });
    assert.deepEqual(notices(h), []);
  });
});

test('a hosted Ask an Owner click DMs the Owner through the installation\'s own bot', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const components = (await fundingRefusalReply({
      env: h.env, identity: h.stores.identity, workspaceId: TEAM, userId: 'U2', refusal: { kind: 'credits_exhausted' },
    }))?.components;
    assert.ok(components);
    const replyTs = '1800000002.000100';
    const response = await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U2' },
      trigger_id: 'trigger1', channel: { id: 'C1' },
      container: { type: 'message', channel_id: 'C1', message_ts: replyTs },
      message: { ts: replyTs, text: 'Out of credits.', blocks: [{ type: 'rich_text', elements: [] }, ...components.blocks] },
      actions: [{
        action_id: CREDITS_ASK_ADMIN_ACTION, block_id: CREDITS_ASK_ADMIN_BLOCK, type: 'button',
        value: TEAM, action_ts: '1800000003.000100',
      }],
    });
    assert.equal(response.status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'chat.update'));
    const of = (method: string) => h.calls.filter((call) => call.method === method).map(({ body }) => body);
    assert.deepEqual(of('conversations.open').map((body) => body.get('users')), ['U1']);
    assert.deepEqual(of('chat.postMessage').map((body) => [body.get('channel'), body.get('text')]),
      [['DHOME', creditsAskOwnerDmText('U2', 'C1', { kind: 'credits_exhausted' })]]);
    const update = of('chat.update')[0]!;
    assert.equal(update.get('ts'), replyTs);
    assert.ok(update.get('blocks')?.includes('I asked'));
    assert.ok(update.get('blocks')?.includes("once they've added usage"));
    assert.equal(update.get('blocks')?.includes(CREDITS_ASK_ADMIN_ACTION), false);
    assert.deepEqual(tokensUsed(h.calls), [BOT_TOKEN]);
  });
});

test('a hosted Owner\'s Ask an Owner click asks the host why now and tells only that Owner the private cause', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const asked: Array<{ installationId: string; runId: string }> = [];
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED,
      ...NO_RUN_FEES,
      funding: async () => 'platform',
      admit: async () => 'admitted',
      charge: async () => {},
      admitTask: async (run) => {
        asked.push(run);
        return { kind: 'credits_exhausted', cause: { kind: 'top_up_declined' } };
      },
    });
    t.after(() => resetPlatformFundingForTests());
    const components = (await fundingRefusalReply({
      env: h.env, identity: h.stores.identity, workspaceId: TEAM, userId: 'U2', refusal: { kind: 'credits_exhausted' },
    }))?.components;
    assert.ok(components);
    assert.equal(JSON.stringify(components).includes('card'), false, 'the thread reply names no cause');
    const replyTs = '1800000002.000300';
    const response = await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' },
      trigger_id: 'trigger1', channel: { id: 'C1' },
      container: { type: 'message', channel_id: 'C1', message_ts: replyTs },
      message: { ts: replyTs, thread_ts: '1800000002.000100', text: 'Out of usage.', blocks: [{ type: 'rich_text', elements: [] }, ...components.blocks] },
      actions: [{
        action_id: CREDITS_ASK_ADMIN_ACTION, block_id: CREDITS_ASK_ADMIN_BLOCK, type: 'button',
        value: TEAM, action_ts: '1800000003.000300',
      }],
    });
    assert.equal(response.status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'chat.postEphemeral'));
    const [note] = h.calls.filter(({ method }) => method === 'chat.postEphemeral').map(({ body }) => body);
    assert.deepEqual([note!.get('channel'), note!.get('user'), note!.get('thread_ts')], ['C1', 'U1', '1800000002.000100']);
    assert.equal(note!.get('text'), "Auto top-up couldn't charge your card. Update it or add usage, then send this again.");
    assert.deepEqual(asked.map(({ installationId, runId }) => [installationId, runId.startsWith('ask_owner_')]),
      [['inst_tenant_a', true]], 'one read-only ask, for a run ID that names no run');
    assert.deepEqual(h.calls.filter(({ method }) => ['chat.postMessage', 'chat.update', 'conversations.open'].includes(method)), [],
      'no Owner is messaged and the reply is not redrawn');
  });
});

test('a hosted daily-limit Ask an Owner click DMs the Owner when Chickpea resumes', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const resumesAt = Date.UTC(2026, 10, 5);
    const components = (await fundingRefusalReply({
      env: h.env, identity: h.stores.identity, workspaceId: TEAM, userId: 'U2',
      refusal: { kind: 'daily_limit', scope: 'workspace', resumesAt },
    }))?.components;
    assert.ok(components);
    const button = (components.blocks.find(({ type }) => type === 'actions')!.elements as Array<Record<string, unknown>>)[0]!;
    const replyTs = '1800000002.000200';
    const response = await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U2' },
      trigger_id: 'trigger1', channel: { id: 'C1' },
      container: { type: 'message', channel_id: 'C1', message_ts: replyTs },
      message: { ts: replyTs, text: 'Daily limit.', blocks: [{ type: 'rich_text', elements: [] }, ...components.blocks] },
      actions: [{
        action_id: button.action_id, block_id: CREDITS_ASK_ADMIN_BLOCK, type: 'button',
        value: button.value, action_ts: '1800000003.000200',
      }],
    });
    assert.equal(response.status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'chat.update'));
    const of = (method: string) => h.calls.filter((call) => call.method === method).map(({ body }) => body);
    assert.deepEqual(of('chat.postMessage').map((body) => [body.get('channel'), body.get('text')]),
      [['DHOME', creditsAskOwnerDmText('U2', 'C1', { kind: 'daily_limit', scope: 'workspace', resumesAt })]]);
    assert.ok(of('chat.update')[0]!.get('blocks')?.includes("once they've chosen a plan"));
  });
});

test('a hosted deactivation suspends the member through the installation\'s bot revision and ends their access', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const revoked: string[] = [];
    const backend = {
      async deleteSessionsForUser(userId: string) { revoked.push(`sessions:${userId}`); return 1; },
      async revokeOAuthGrantsForUser(userId: string) {
        revoked.push(`grants:${userId}`);
        return { consents: 0, accessTokens: 0, refreshTokens: 0 };
      },
    } as unknown as BetterAuthDatabaseBackend;
    const control = await h.stores.identity.ensureAuthControl();
    await h.stores.identity.updateAuthControl({
      expectedRevision: control.revision, authMode: 'slack_active',
      canonicalAdminOrigin: 'https://hosted.example', betterAuthOrganizationId: '11111111-1111-4111-8111-111111111111',
    });
    const env = withBetterAuthBackend({ ...h.env, CHICKPEA_AUTH_SECRET: Buffer.alloc(32, 7).toString('base64url') }, backend);
    const owner = await h.stores.identity.resolveSlackIdentity(TEAM, 'U1');
    assert.ok(owner?.binding.betterAuthUserId);
    const response = await h.deliver('events', h.event({
      type: 'user_change', event_ts: '1800000006.000100',
      user: { id: 'U1', team_id: TEAM, deleted: true, is_bot: false, is_app_user: false },
    }), { env });
    assert.equal(response.status, 200);
    await h.settle(async () =>
      (await h.stores.identity.getMembershipAccessOverlay(h.ownerMembershipId))?.accessStatus === 'suspended');
    await h.settle(() => revoked.length === 2);
    assert.deepEqual(revoked, [`grants:${owner.binding.betterAuthUserId}`, `sessions:${owner.binding.betterAuthUserId}`]);
  });
});

test('a hosted installation is healthy from its install, and a record still waiting turns healthy at its first signed delivery, once', async (t) => {
  await withHostedInstallation(t, async (h) => {
    const record = async () => h.stores.config.getWorkspaceInstallation(TEAM);
    assert.deepEqual(
      { health: (await record())?.health, detail: (await record())?.healthDetail ?? null },
      { health: 'healthy', detail: null },
      'no per-install Events URL verification is awaited',
    );
    const installed = await record();
    await h.deliver('events', h.event({ type: 'app_context_changed' }));
    assert.equal((await record())?.revision, installed?.revision, 'a delivery to a healthy record writes nothing');

    // A record written to wait for events before installations started healthy.
    await h.stores.config.updateWorkspaceInstallation(TEAM, {
      health: 'needs_attention', healthDetail: 'events_verification_pending',
    });
    await h.deliver('events', h.event({ type: 'app_context_changed' }));
    const healthy = await record();
    assert.equal(healthy?.health, 'healthy');
    assert.equal(healthy?.healthDetail, undefined);
    await h.deliver('events', h.event({ type: 'app_context_changed' }));
    assert.equal((await record())?.revision, healthy?.revision, 'later deliveries write nothing');

    // An interaction is a first delivery as well.
    await h.stores.config.updateWorkspaceInstallation(TEAM, {
      health: 'needs_attention', healthDetail: 'events_verification_pending',
    });
    await h.deliver('interactions', { type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' }, actions: [] });
    assert.equal((await record())?.health, 'healthy');

    // A revoked record never flips.
    await h.stores.config.updateWorkspaceInstallation(TEAM, { health: 'revoked', healthDetail: 'app_uninstalled' });
    await h.deliver('events', h.event({ type: 'app_context_changed' }));
    assert.equal((await record())?.health, 'revoked');
  });
});

test('a standalone installation waiting for its events proof is not promoted by a delivery', async (t) => {
  await stopNodeTurnRelay();
  const keys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH', 'CHICKPEA_CREDENTIAL_KEYRING_PATH'] as const;
  const previous = keys.map((key) => process.env[key]);
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-standalone-slack-'));
  for (const key of keys.slice(0, 3)) process.env[key] = ':memory:';
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(directory, 'credential-keyring.json');
  closeNodeStateStores();
  invalidateSlackInstallationCredentialCache();
  t.after(() => {
    closeNodeStateStores();
    invalidateSlackInstallationCredentialCache();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(directory, { recursive: true, force: true });
  });
  const stores = resolveStores();
  const credentials = { state: stores.identity, keyring: loadCredentialKeyring() };
  const bundle = await stageSlackCredentialBundle(credentials, {
    identityId: WORKSPACE_SLACK_INSTALLATION_ID, identityClass: 'workspace_installation',
    purpose: 'connected_credentials', expectedActiveRevision: null, appId: 'A1', teamId: 'T1', botUserId: 'UBOT',
    secrets: { signingSecret: 'standalone-secret', botToken: 'xoxb-standalone' },
  });
  await promoteSlackCredentialBundle(credentials, {
    identityId: WORKSPACE_SLACK_INSTALLATION_ID, candidateRevision: bundle.revision, expectedActiveRevision: null,
  });
  const created = await stores.config.ensureWorkspaceInstallation({
    workspaceId: 'T1', transportMode: 'direct', teamId: 'T1', appId: 'A1', botUserId: 'UBOT',
  });
  await stores.config.updateWorkspaceInstallation('T1', {
    health: 'needs_attention', healthDetail: 'events_verification_pending',
  }, created.revision);
  const body = JSON.stringify({
    token: '', team_id: 'T1', api_app_id: 'A1', type: 'event_callback', event_id: 'EvStandalone',
    event_time: Math.floor(Date.now() / 1_000), event: { type: 'app_context_changed' },
  });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const ingress = new Hono();
  ingress.route('/channels/slack', slackChannel.route());
  const response = await ingress.request('/channels/slack/events', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-slack-request-timestamp': timestamp,
      'x-slack-signature': `v0=${createHmac('sha256', 'standalone-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`,
    },
    body,
  });
  assert.equal(response.status, 200);
  assert.equal((await stores.config.getWorkspaceInstallation('T1'))?.healthDetail, 'events_verification_pending');
});

test('an installation provisioned before hosts wrote the record is backfilled from its own bot bundle', async (t) => {
  await withHostedInstallation(t, async (h) => {
    assert.equal(await h.stores.config.getWorkspaceInstallation(TEAM), undefined);
    const home = h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' });
    assert.equal((await h.deliver('events', home)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(h.calls, [], 'without its record an installation acts on nothing');

    await assert.rejects(
      backfillHostedWorkspaceInstallation(h.env, { teamId: TEAM, appId: 'AOTHERAPP' }),
      /no bot credentials/,
    );
    const { installation, botUserId } = await backfillHostedWorkspaceInstallation(h.env, { teamId: TEAM, appId: APP.appId });
    assert.equal(botUserId, 'UBOT');
    assert.equal(installation.health, 'healthy');
    assert.equal((await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }))).status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'views.publish'));
  }, { record: false });
});

test('only the installation\'s own bot token ends it, in either order, and older events are ignored', async (t) => {
  for (const order of [['tokens_revoked', 'app_uninstalled'], ['app_uninstalled', 'tokens_revoked']] as const) {
    await t.test(order.join(' then '), async (t) => {
      await withHostedInstallation(t, async (h) => {
        const record = () => h.stores.config.getWorkspaceInstallation(TEAM);
        const lifecycle = (type: string, patch: Record<string, unknown> = {}) => h.event(type === 'tokens_revoked'
          ? { type, tokens: { oauth: [], bot: ['UBOT'] } }
          : { type }, patch);
        // A person's user token revoked: the installation stays.
        await h.deliver('events', h.event({ type: 'tokens_revoked', tokens: { oauth: ['U1'] } }));
        assert.notEqual((await record())?.health, 'revoked');
        // Retries of an uninstall from before this installation: ignored.
        await h.deliver('events', lifecycle(order[0], { event_time: 1_700_000_000 }));
        assert.notEqual((await record())?.health, 'revoked');

        await h.deliver('events', lifecycle(order[0]));
        const ended = await record();
        assert.equal(ended?.health, 'revoked');
        assert.equal(ended?.healthDetail, order[0]);
        await h.deliver('events', lifecycle(order[1]));
        await h.deliver('events', lifecycle(order[0]));
        assert.equal((await record())?.revision, ended?.revision, 'the terminal state is reached once');
        // Nothing an ended installation receives reaches Slack.
        await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.deepEqual(h.calls, []);
      });
    });
  }
});

test('two installations with colliding channel, event and message IDs each admit only their own, once', async (t) => {
  await stopNodeTurnRelay();
  const keys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH', 'CHICKPEA_CREDENTIAL_KEYRING_PATH'] as const;
  const previous = keys.map((key) => process.env[key]);
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-hosted-pair-'));
  const previousFetch = globalThis.fetch;
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(directory, 'deployment-keyring.json');
  t.after(() => {
    globalThis.fetch = previousFetch;
    closeNodeStateStores();
    invalidateSlackInstallationCredentialCache();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(directory, { recursive: true, force: true });
  });
  // Each installation's store is its own database, as each has its own state object.
  const tenants = ['a', 'b'].map((name) => ({
    name,
    team: `TTENANT${name.toUpperCase()}`,
    token: `xoxb-tenant-${name}`,
    database: join(directory, `${name}.db`),
    env: withHostedSlackApp(scopeInstallationEnv(HOSTED, { installationId: `inst_tenant_${name}` }), APP),
  }));
  const open = (tenant: typeof tenants[number]) => {
    for (const key of keys.slice(0, 3)) process.env[key] = tenant.database;
    return resolveStores(tenant.env);
  };
  const calls: Array<{ method: string; token: string | undefined }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const method = new URL(request.url).pathname.split('/').at(-1)!;
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    const tenant = tenants.find((candidate) => candidate.token === token);
    calls.push({ method, token });
    const body = new URLSearchParams(await request.clone().text().catch(() => ''));
    return Response.json(method === 'users.info'
      ? { ok: true, user: { id: body.get('user'), team_id: tenant?.team, name: 'Person', deleted: false, is_bot: false,
          is_app_user: false, is_restricted: false, is_ultra_restricted: false, is_stranger: false } }
      : method === 'conversations.info'
        ? { ok: true, channel: { id: body.get('channel'), is_im: true, user: 'U1' } }
        : { ok: true, ts: '1900000000.000100', channel: 'D1' });
  }) as typeof fetch;
  for (const tenant of tenants) {
    const stores = open(tenant);
    await createSlackOwner(stores.identity, { teamId: tenant.team, userId: 'U1' });
    await writeHostedSlackBotCredentials({ state: stores.identity, keyring: loadCredentialKeyring() }, null, {
      botToken: tenant.token, botUserId: 'UBOT', appId: APP.appId, teamId: tenant.team,
      grantedScopes: ['chat:write'], validatedAt: Date.now(),
    });
    await syncHostedWorkspaceInstallation(tenant.env, { teamId: tenant.team, appId: APP.appId, botUserId: 'UBOT' });
  }

  const ingress = new Hono();
  ingress.route('/channels/slack', slackChannel.route());
  const deliver = (tenant: typeof tenants[number], team: string) => {
    const raw = JSON.stringify({
      token: '', team_id: team, api_app_id: APP.appId, type: 'event_callback', event_id: 'EvColliding',
      event_time: Math.floor(Date.now() / 1_000),
      authorizations: [{ team_id: team, user_id: 'UBOT', is_bot: true, is_enterprise_install: false }],
      event: { type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', ts: '1800000001.000100', text: 'Hello' },
    });
    const timestamp = String(Math.floor(Date.now() / 1_000));
    return ingress.request('/channels/slack/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${createHmac('sha256', APP.signingSecret).update(`v0:${timestamp}:${raw}`).digest('hex')}`,
      },
      body: raw,
    }, tenant.env);
  };
  const admitted = async (stores: AppStores) => (await stores.slackState.listPendingTurns!())
    .filter((job) => job.id === 'msg:D1:1800000001.000100');
  const settle = async (until: () => Promise<boolean>) => {
    for (let tries = 0; tries < 300 && !await until(); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  for (const tenant of tenants) {
    const stores = open(tenant);
    assert.equal((await deliver(tenant, tenant.team)).status, 200);
    await settle(async () => (await admitted(stores)).length === 1);
    // The other tenant's event arriving here is dropped before anything runs.
    const before = calls.length;
    const other = tenants.find((candidate) => candidate !== tenant)!;
    assert.equal((await deliver(tenant, other.team)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.length, before, 'another workspace\'s event reached nothing here');
    // Slack's retry of the same event admits nothing new.
    assert.equal((await deliver(tenant, tenant.team)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const jobs = await admitted(stores);
    assert.equal(jobs.length, 1, `${tenant.name} admitted its event once`);
    assert.equal(jobs[0]!.turn.workspaceId, tenant.team);
  }
  assert.deepEqual([...new Set(calls.map(({ token }) => token))].sort(), tenants.map(({ token }) => token).sort());
});

test('a hosted Agent posts with an avatar URL that names its installation', async (t) => {
  await withHostedInstallation(t, async (h) => {
    await h.stores.config.createAgent({
      id: 'agent_ops', name: 'Ops', instructions: '', enabled: true, lifecycle: 'active',
      creatorMembershipId: h.ownerMembershipId, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'ops', normalizedHandle: 'ops', desiredState: 'unpublished', health: 'unpublished',
        avatar: { kind: 'generated', revision: 1, seed: 'ops' },
      },
    });
    assert.equal((await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger2',
      actions: [{ action_id: 'chickpea.agent.start', value: 'agent_ops', action_ts: '1800000007.000100' }],
    })).status, 200);
    await h.settle(() => h.calls.some(({ method }) => method === 'chat.postMessage'));
    const posted = h.calls.find(({ method }) => method === 'chat.postMessage')!;
    assert.equal(posted.token, BOT_TOKEN);
    assert.equal(posted.body.get('icon_url'), 'https://hosted.example/assets/i/inst_tenant_a/agents/agent_ops/avatar/1');
  });
});

test('progress repair edits an Agent\'s delivered messages in place and never names a sender', async () => {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const record = (method: string) => async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    return { ok: true };
  };
  const client = {
    chat: { update: record('chat.update'), delete: record('chat.delete') },
    reactions: { remove: record('reactions.remove') },
  } as unknown as Parameters<typeof repairSlackInteractionProgress>[3];
  const turn = {
    workspaceId: TEAM, channelId: 'C_OPS', eventId: 'Ev_repair', text: 'Do the work', userId: 'U1',
    messageTs: '1800000008.000100', threadTs: '1800000008.000100', source: 'app_mention' as const,
    contextMode: 'thread' as const, channelType: 'channel',
    interactionIntent: { disposition: 'work' as const, reason: 'substantive_request' as const, checklist: ['Check it'] },
  };
  const presence = {
    requestedHandle: 'ops', normalizedHandle: 'ops', desiredState: 'active' as const, health: 'healthy' as const,
  };
  for (const avatar of [
    { kind: 'generated' as const, revision: 1, seed: 'ops' },
    { kind: 'uploaded' as const, revision: 2, url: 'https://hosted.example/assets/agents/agent_ops/avatar/2' },
  ]) {
    calls.length = 0;
    await repairSlackInteractionProgress(turn, {
      workspaceId: TEAM, channelId: 'C_OPS', agentId: 'agent_ops',
      agent: {
        id: 'agent_ops', kind: 'user', revision: 1, name: 'Ops', instructions: '', enabled: true,
        skills: [], mcpServers: [], apiConnections: [], repositories: [],
        slackPresence: { ...presence, avatar },
      },
    }, {
      checklist: { channelId: 'C_OPS', threadTs: turn.threadTs, messageTs: '1800000008.000200', cleanup: 'pending', terminal: 'success' },
      acknowledgment: { channelId: 'C_OPS', messageTs: turn.messageTs, name: 'eyes', created: true, cleanup: 'pending' },
    }, client, () => {});
    assert.deepEqual(calls.map(({ method }) => method), ['chat.update', 'reactions.remove'], avatar.kind);
    assert.equal(calls[0]!.args.ts, '1800000008.000200', 'the checklist is edited where it was posted');
    for (const { method, args } of calls) {
      assert.equal('icon_url' in args || 'username' in args, false, `${method} keeps the sender it was posted with`);
    }
  }
});

test('a hosted bot bundle that latches recovery on a direct delivery is answered not found, never a server error', async (t) => {
  await withHostedInstallation(t, async (h) => {
    t.mock.method(console, 'error', () => {});
    // The bundle's key slot is gone from the deployment keyring: reading it latches recovery.
    writeFileSync(process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH!,
      `${JSON.stringify({ version: 1, ...generateCredentialKeyring('key_unrelated') })}\n`, { mode: 0o600 });
    invalidateSlackInstallationCredentialCache();
    const home = await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }));
    assert.equal(home.status, 404, 'as the app\'s recovery gate answers');
    assert.equal((await h.stores.identity.getAuthControl())?.healthGate, 'recovery_only');
    const start = await h.deliver('interactions', {
      type: 'block_actions', api_app_id: APP.appId, team: { id: TEAM }, user: { id: 'U1' }, trigger_id: 'trigger_home',
      actions: [{ action_id: START_AGENT_ACTION_ID, value: 'agent_home', action_ts: '1800000006.000100' }],
    });
    assert.equal(start.status, 404);
    assert.deepEqual(h.calls, [], 'nothing reached Slack');
  });
});

test('a hosted keyring that will not load stays a server error on a direct delivery, for Slack to retry', async (t) => {
  await withHostedInstallation(t, async (h) => {
    t.mock.method(console, 'error', () => {});
    writeFileSync(process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH!, 'not a keyring', { mode: 0o600 });
    invalidateSlackInstallationCredentialCache();
    const home = await h.deliver('events', h.event({ type: 'app_home_opened', user: 'U1', tab: 'home' }));
    assert.equal(home.status, 500);
    assert.notEqual((await h.stores.identity.getAuthControl())?.healthGate, 'recovery_only', 'nothing latched');
  });
});
