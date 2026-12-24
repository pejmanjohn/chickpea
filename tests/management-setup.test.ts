import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import type { Hono } from 'hono';
import * as v from 'valibot';

import {
  connectionAccountSecretSettingKey,
  saveConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import { loadOrCreateNodeCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { useOfflineEngineLaneForTests } from '../src/config/model-routing.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import { testAdminAuthority } from './helpers/admin-auth.ts';
import { withEnv } from './helpers/env.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { GOOGLE_WORKSPACE_SCOPE_OPTIONS, googleWorkspaceApiPolicy } from '../src/config/api-oauth-policy.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import type {
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  ConnectionAccountPolicy,
} from '../src/config/types.ts';
import { resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { attentionNow, ConnectionAccountService, demoteConnectionAccount } from '../src/connections/store.ts';
import type { IdentityResolution } from '../src/identity/types.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import {
  META_ADS_OAUTH_DEFAULT_SCOPE,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
  saveConfiguredMcpOAuthClient,
} from '../src/config/mcp-oauth-clients.ts';
import {
  completeMcpOAuthAuthorization,
  mcpOAuthSettingKeys,
  startMcpOAuthAuthorization,
  type StartMcpOAuthInput,
} from '../src/config/mcp-oauth.ts';
import {
  describeProviderKeySources,
  PROVIDER_KEY_SETTING_KEYS,
  resolveProviderApiKey,
  saveProviderApiKey,
} from '../src/config/provider-keys.ts';
import { storedCredentialMetadata } from '../src/config/model-credential-refs.ts';
import { OPENAI_API_IMAGE_DEFAULT_MODEL_ID } from '../src/config/initial-image-default.ts';
import { GITHUB_SETTING_KEYS } from '../src/config/github-app.ts';
import {
  AgentConnectionCredentialConflictError,
  AgentRevisionConflictError,
  ConnectionAccountRevisionConflictError,
} from '../src/config/errors.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { getRoutineStore } from '../src/config/state-backend.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { CONNECTOR_PAGE_FONTS, fontFaceCss } from '../src/assets/fonts.ts';
import { formatManagementSetupReceipt, type SetupWakeRequest } from '../src/management/receipts.ts';
import { WorkspaceManagementService } from '../src/management/service.ts';
import { applyWorkspaceChangesValibotSchema } from '../src/management/schemas.ts';
import { createManagementSetupRoutes, safeFailureCode } from '../src/management/setup-routes.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import {
  ManagementError,
  type ApplyWorkspaceChangesResult,
  type ManagementApplyResult,
  type ManagementSetupRecord,
} from '../src/management/types.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { FAKE_AUTH_SERVER, fakeMcpOAuthProvider } from './helpers/fake-mcp-oauth-provider.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { unstyledClasses } from './helpers/unstyled-classes.ts';
import { CONFIRMATION_LIFETIME_MS } from '../src/management/mcp-v5/changes.ts';
import { listedTools, listedWithMore } from './helpers/mcp-listing.ts';

const START = 1_800_100_000_000;
const CAPABILITY = 'c'.repeat(43);

function requireMutationResult(
  result: ApplyWorkspaceChangesResult,
): asserts result is ManagementApplyResult {
  assert.notEqual(result.status, 'clarification_required');
}

function browserPrincipal(actor: {
  user: { id: string };
  membership: { id: string; organizationId: string; role: AuthPrincipal['role'] };
}): AuthPrincipal {
  return {
    userId: actor.user.id,
    membershipId: actor.membership.id,
    organizationId: actor.membership.organizationId,
    role: actor.membership.role,
    authenticatorKind: 'better_auth',
    credentialId: `session_${actor.membership.id}`,
    correlationId: 'setup_test',
    machine: false,
  };
}

const TASKS_POLICY: ConnectionAccountApiPolicy = {
  kind: 'api',
  allowedHosts: ['api.example.com'],
  pathPrefixes: ['/v1'],
  headerName: 'Authorization',
  headerValuePrefix: 'Bearer ',
  allowedMethods: ['GET'],
  authMode: 'credential',
};

const LINEAR_POLICY: ConnectionAccountMcpPolicy = {
  kind: 'mcp',
  url: 'https://mcp.linear.app/mcp',
  transport: 'streamable-http',
  authMode: 'oauth',
  headerNames: [],
  discoveredTools: [],
  allowedTools: [],
  oauthScope: 'read',
};

/** A team connection on the Agent that waits for its setup link, as a management edit leaves it. */
async function seedConnection(
  stores: { config: SqliteConfigStore; settings: SqliteSettingsStore },
  owner: IdentityResolution,
  agentId: string,
  input: { providerId: string; label: string; policy: ConnectionAccountPolicy },
): Promise<ConnectionAccount> {
  const { account } = await new ConnectionAccountService(stores).createForAgent({
    principal: browserPrincipal(owner),
    agentId,
    workspaceId: owner.user.slackTeamId,
    ownerKind: 'team',
    ...input,
    pendingSetup: true,
    allowedCapabilities: [],
  });
  assert.equal(account.lifecycle, 'pending');
  return account;
}

/** Whether a request carries a key these tests issued, not the random key a replacement check sends to see it refused. */
function issuedKey(request: StubbedRequest): boolean {
  return /^Bearer sk-/.test(request.headers.get('authorization') ?? '');
}

async function currentAccount(config: SqliteConfigStore, account: ConnectionAccount): Promise<ConnectionAccount> {
  const current = (await config.listConnectionAccounts(account.workspaceId)).find(({ id }) => id === account.id);
  assert.ok(current, `${account.id} still exists`);
  return current;
}

async function storedSecret(settings: SqliteSettingsStore, account: ConnectionAccount): Promise<string | undefined> {
  return settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId));
}

/** Why the account's saved key isn't in use, by its reason code, or undefined when none is waiting. */
async function pendingKeyCode(config: SqliteConfigStore, account: ConnectionAccount): Promise<string | undefined> {
  const { policy } = await currentAccount(config, account);
  return policy.kind === 'api' || policy.kind === 'mcp' ? policy.pendingKey?.code : undefined;
}

const SAVED_NOT_IN_USE = 'Chickpea saved this key, but it isn\'t in use yet.';

function receiptAccountLabel(setup: ManagementSetupRecord | undefined): string | undefined {
  const receipt = setup?.receipt;
  return receipt && 'accountLabel' in receipt ? receipt.accountLabel : undefined;
}

async function requestConnectionSetup(
  service: WorkspaceManagementService,
  owner: IdentityResolution,
  target: { kind: 'api_connection'; agentId: string; connectionId: string; path?: string }
    | { kind: 'mcp_connection'; agentId: string; connectionId: string },
): Promise<string> {
  const result = await service.applyWorkspaceChanges({
    context: {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp', clientId: 'codex' },
    },
    idempotencyKey: `setup-${target.agentId}-${target.connectionId}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  });
  requireMutationResult(result);
  assert.equal(result.outcomes[0]?.disposition, 'setup_required', JSON.stringify(result));
  return result.outcomes[0]!.setupOperationId!;
}

async function claimSetup(app: Hono, setupId: string): Promise<string> {
  const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: 'http://localhost', 'content-type': 'application/json' },
    body: JSON.stringify({ capability: CAPABILITY }),
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  return exchange.headers.get('set-cookie')!;
}

function postSetupForm(app: Hono, setupId: string, action: string, cookie: string, fields: Record<string, string>) {
  return app.request(`http://localhost/setup/${setupId}/${action}`, {
    method: 'POST',
    headers: { origin: 'http://localhost', cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

/**
 * The provider sign-in a setup form's POST departs to. Chrome applies the
 * setup page's form-action to a redirect that answers the POST, so the POST
 * gets a page under the same policy that refreshes on to the provider.
 */
async function providerDeparture(response: Response): Promise<URL> {
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.equal(response.headers.get('location'), null);
  const formAction = response.headers.get('content-security-policy')?.split(';')
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith('form-action '));
  assert.equal(formAction, "form-action 'self' https://github.com");
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1];
  assert.ok(refresh, html);
  assert.ok(html.includes(`<a href="${refresh}">`), html);
  return new URL(refresh.replaceAll('&amp;', '&'));
}

test('the initiating member claims one authenticated browser and completes an exact connector setup', async () => {
  let now = START;
  let sequence = 0;
  const identity = new SqliteIdentityStore(':memory:', { now: () => now });
  const owner = await createSlackOwner(identity, { now, suffix: 'delegated-setup' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent({
      id: 'agent_research',
      name: 'Customer Research',
      instructions: 'Research customer questions.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const gmail = await seedConnection({ config, settings }, owner, 'agent_research', {
      providerId: 'gmail',
      label: 'Gmail',
      policy: {
        kind: 'api',
        allowedHosts: ['gmail.googleapis.com'],
        pathPrefixes: ['/gmail/v1'],
        headerName: 'Authorization',
        allowedMethods: ['GET'],
        authMode: 'credential',
        presetId: 'gmail',
      },
    });
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      now: () => now,
      randomId: () => `id_${++sequence}`,
      randomCapability: () => CAPABILITY,
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: {
          kind: 'slack',
          workspaceId: owner.user.slackTeamId,
          channelId: 'C_ADMIN',
          threadTs: '1800100000.000100',
        },
      },
      idempotencyKey: 'connect_gmail',
      operations: [{
        itemId: 'gmail_setup',
        kind: 'request_setup',
        target: { kind: 'api_connection', agentId: 'agent_research', connectionId: 'gmail' },
      }],
    });
    requireMutationResult(result);
    const outcome = result.outcomes[0]!;
    assert.equal(outcome.disposition, 'setup_required');
    const setupUrl = new URL(outcome.setupUrl!);
    assert.equal(setupUrl.hash, `#setup=${CAPABILITY}`);
    const setupId = outcome.setupOperationId!;
    const durableRequest = await management.getRequest(result.operationId);
    assert.equal(durableRequest?.result?.outcomes[0]?.setupUrl, undefined);
    assert.doesNotMatch(JSON.stringify(durableRequest), new RegExp(CAPABILITY));

    const delivered: string[] = [];
    const presences: unknown[] = [];
    // A schedule action this installation's routine store holds, which the setup route's drain must be able to read.
    const previousStateDb = process.env.SLACK_STATE_DB_PATH;
    process.env.SLACK_STATE_DB_PATH = ':memory:';
    const scheduleAction = await getRoutineStore().reserveScheduleAction({
      actionId: 'rsaction_setup_drain', actionDigest: 'c'.repeat(64), requestOperationId: 'management_setup_drain',
      workspaceId: 'T_SETUP', actorUserId: owner.user.id, actorMembershipId: owner.membership.id, agentId: 'agent_research',
      conversationKind: 'im', channelId: 'D_SETUP', threadTs: '1800000000.000100', messageTs: '1800000000.000100', at: now,
    });
    const actions: unknown[] = [];
    let principal: AuthPrincipal | undefined;
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => now,
      randomCapability: () => 's'.repeat(43),
      authenticatePrincipal: async () => principal,
      deliverReceipt: async (record, input) => {
        delivered.push(formatManagementSetupReceipt(record.receipt));
        presences.push(await input.agentPresence?.('agent_research'), await input.agentPresence?.('agent_missing'));
        actions.push(await input.scheduleAction?.('rsaction_setup_drain'));
        return { deliveryRef: 'slack:C_ADMIN:receipt.1' };
      },
      connectionCheck: { cloudflare: true },
    });

    const initial = await app.request(`http://localhost/setup/${setupId}`);
    assert.equal(initial.status, 200);
    const claimHtml = await initial.text();
    assert.match(claimHtml, /Checking this one-use setup link/);
    assert.match(claimHtml, /data-connector-surface="setup-claim"/);
    assert.match(claimHtml, /role="img" aria-label="Chickpea"/);
    assert.deepEqual(unstyledClasses(claimHtml), []);
    assert.equal(initial.headers.get('referrer-policy'), 'no-referrer');
    assert.match(initial.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(initial.headers.get('content-security-policy') ?? '', /(?:^|; )font-src 'self'(?:;|$)/);
    assert.ok(claimHtml.includes(`<style>${fontFaceCss(CONNECTOR_PAGE_FONTS)}\n`), 'the page loads the fonts its style names');

    const crossOrigin = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: CAPABILITY }),
    });
    assert.equal(crossOrigin.status, 403);

    const signedOut = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: CAPABILITY }),
    });
    assert.equal(signedOut.status, 401);

    principal = {
      ...browserPrincipal(owner),
      userId: 'another_user',
      membershipId: 'another_membership',
    };
    const wrongMember = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: CAPABILITY }),
    });
    assert.equal(wrongMember.status, 403);
    const wrongMemberPage = await app.request(`http://localhost/setup/${setupId}`);
    assert.equal(wrongMemberPage.status, 410);
    const unavailableHtml = await wrongMemberPage.text();
    assert.match(unavailableHtml, /Setup link unavailable/);
    assert.match(unavailableHtml, /data-connector-surface="setup-unavailable"/);
    assert.deepEqual(unstyledClasses(unavailableHtml), []);

    principal = browserPrincipal(owner);

    const exchanged = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: CAPABILITY }),
    });
    assert.equal(exchanged.status, 200);
    const cookie = exchanged.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\/;/);
    assert.equal((await management.getSetup(setupId))?.tokenDigest, undefined);

    const replay = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: CAPABILITY }),
    });
    assert.equal(replay.status, 403);

    await settings.setSetting('slack.teamName', 'Workspace <East>');
    const summary = await app.request(`http://localhost/setup/${setupId}?workspace=Wrong`, {
      headers: { cookie },
    });
    const summaryHtml = await summary.text();
    assert.match(summaryHtml, /Connect Gmail/);
    assert.match(summaryHtml, /Chickpea for Workspace &lt;East&gt;/);
    assert.doesNotMatch(summaryHtml, /Wrong|Workspace <East>/);
    assert.match(summaryHtml, /data-connector-surface="setup-summary"/);
    assert.deepEqual(unstyledClasses(summaryHtml), []);
    assert.match(summaryHtml, /Customer Research/);
    assert.doesNotMatch(summaryHtml, new RegExp(owner.user.id));
    assert.doesNotMatch(summaryHtml, new RegExp(CAPABILITY));

    const credential = 'credential-value-only-the-browser-sees';
    const completed = await withConnectionNetwork(() => Response.json({}), async () =>
      app.request(`http://localhost/setup/${setupId}/complete`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          cookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ credential }).toString(),
      }));
    const completedBody = completed.status === 303 ? '' : await completed.clone().text();
    assert.equal(
      completed.status,
      303,
      `${completedBody}\n${JSON.stringify({
        setup: await management.getSetup(setupId),
        account: await currentAccount(config, gmail),
        outbox: await management.getOutboxForOperation(setupId),
      })}`,
    );
    assert.equal(await storedSecret(settings, gmail), credential);
    assert.equal((await currentAccount(config, gmail)).lifecycle, 'ready');
    assert.deepEqual((await config.getAgent('agent_research')).apiConnections, []);
    const setup = await management.getSetup(setupId);
    assert.equal(setup?.status, 'completed');
    assert.equal(setup?.browserSessionDigest, undefined);
    assert.equal(setup?.receipt?.connector, 'Gmail');
    assert.equal(delivered.length, 1);
    const stored = (await config.getAgent('agent_research')).slackPresence;
    assert.ok(stored);
    assert.deepEqual(presences, [stored, undefined],
      "the notice is given the Agent's Slack presence, so it posts as the bot that speaks for the Agent there");
    assert.deepEqual(actions, [scheduleAction],
      "a schedule receipt this drain takes can read its action, so it posts as the bot that can post where it was asked");
    if (previousStateDb === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStateDb;
    assert.match(delivered[0]!, /^✅ Gmail( \([^)]*\))? is now connected to Customer Research\.$/);
    assert.doesNotMatch(delivered[0]!, new RegExp(setupId), 'the notice carries no receipt ID');
    assert.doesNotMatch(delivered[0]!, /Scopes|Receipt|Initiated by/);
    assert.doesNotMatch(delivered[0]!, new RegExp(credential));
    assert.equal((await management.getOutboxForOperation(setupId))?.status, 'delivered');

    now += 24 * 60 * 60_000;
    const terminal = await app.request(`http://localhost/setup/${setupId}`);
    assert.equal(terminal.status, 200);
    const terminalHtml = await terminal.text();
    assert.match(terminalHtml, /Setup complete/);
    assert.match(terminalHtml, /data-connector-surface="setup-complete"/);
    assert.deepEqual(unstyledClasses(terminalHtml), []);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('expired and revoked setup capabilities cannot be claimed or resumed', async () => {
  const store = new SqliteManagementStore(':memory:');
  try {
    const record = {
      setupOperationId: 'setup_expiry',
      organizationId: 'org_1',
      actorUserId: 'user_1',
      actorMembershipId: 'member_1',
      origin: { kind: 'mcp' as const, clientId: 'client_1' },
      action: 'provider_credential' as const,
      target: {
        kind: 'provider_credential' as const,
        provider: 'openai',
        targetId: 'provider:openai',
        targetLabel: 'Workspace OpenAI model provider',
        expectedRevision: 0,
        replacement: false,
        formFields: ['apiKey'],
      },
      scopes: ['models:openai'],
      tokenDigest: 'd'.repeat(43),
      status: 'pending' as const,
      expiresAt: START + 1,
      createdAt: START,
      updatedAt: START,
    };
    await store.putSetup({ record });
    assert.equal((await store.getSetup(record.setupOperationId, START + 1))?.status, 'expired');
    await assert.rejects(
      () => store.exchangeSetup({
        setupOperationId: record.setupOperationId,
        tokenDigest: record.tokenDigest,
        browserSessionDigest: 's'.repeat(43),
        at: START + 1,
      }),
      (error: unknown) => error instanceof Error && /expired/i.test(error.message),
    );

    await store.putSetup({
      record: { ...record, setupOperationId: 'setup_revoked', expiresAt: START + 10_000 },
    });
    await store.revokeSetup({
      setupOperationId: 'setup_revoked',
      organizationId: 'org_1',
      actorUserId: 'user_1',
      at: START + 1,
    });
    assert.equal((await store.getSetup('setup_revoked'))?.tokenDigest, undefined);
    await assert.rejects(() => store.exchangeSetup({
      setupOperationId: 'setup_revoked',
      tokenDigest: record.tokenDigest,
      browserSessionDigest: 's'.repeat(43),
      at: START + 2,
    }));
  } finally {
    store.close();
  }
});

test('an Agent-owned managed setup commits once and emits one receipt', async () => {
  const store = new SqliteManagementStore(':memory:');
  const record = {
    setupOperationId: 'setup_reusable_connector',
    organizationId: 'org_shared',
    actorUserId: 'user_issuer',
    actorMembershipId: 'member_issuer',
    origin: {
      kind: 'slack' as const,
      workspaceId: 'T_SHARED',
      channelId: 'D_SHARED',
      threadTs: '1800100000.000200',
      agentId: 'agent_sprout',
    },
    action: 'managed_connection' as const,
    target: {
      kind: 'managed_connection' as const,
      provider: 'hubspot',
      targetId: 'agent:agent_sprout:managed:hubspot:member',
      targetLabel: 'HubSpot',
      expectedRevision: 1,
      agentId: 'agent_sprout',
      agentName: 'Sprout',
      replacement: false,
      ownerKind: 'member' as const,
      accessLane: 'read' as const,
      presetId: 'hubspot',
    },
    scopes: ['hubspot.objects.search'],
    tokenDigest: 'd'.repeat(64),
    status: 'pending' as const,
    expiresAt: START + 60_000,
    createdAt: START,
    updatedAt: START,
  };
  const receipt = {
    kind: 'connector_connected' as const,
    setupOperationId: record.setupOperationId,
    connector: 'HubSpot',
    toolkit: 'hubspot',
    agentId: 'agent_sprout',
    agentName: 'Sprout',
    ownerKind: 'member' as const,
    accessLane: 'read' as const,
    completedAt: START + 1,
  };
  const outbox = {
    outboxId: `receipt_${record.setupOperationId}`,
    operationId: record.setupOperationId,
    destination: {
      kind: 'thread' as const,
      workspaceId: 'T_SHARED',
      channelId: 'D_SHARED',
      threadTs: '1800100000.000200',
    },
    receipt,
    status: 'pending' as const,
    attempts: 0,
    nextAttemptAt: START + 1,
    createdAt: START + 1,
    updatedAt: START + 1,
  };
  try {
    await store.putSetup({ record });
    const completed = await store.completeSetup({
      setupOperationId: record.setupOperationId,
      browserSessionDigest: record.tokenDigest,
      completedByUserId: 'user_first',
      completedByMembershipId: 'member_first',
      connectionAccountId: 'account_first',
      receipt,
      outbox,
      at: START + 1,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.completedByUserId, 'user_first');
    assert.equal(completed.completedByMembershipId, 'member_first');
    assert.equal(completed.connectionAccountId, 'account_first');

    await assert.rejects(() => store.completeSetup({
      setupOperationId: record.setupOperationId,
      browserSessionDigest: record.tokenDigest,
      completedByUserId: 'user_second',
      completedByMembershipId: 'member_second',
      connectionAccountId: 'account_second',
      receipt: { ...receipt, completedAt: START + 2 },
      outbox: { ...outbox, updatedAt: START + 2 },
      at: START + 2,
    }), (error: unknown) => error instanceof ManagementError &&
      error.code === 'setup_unavailable');

    assert.equal((await store.getSetup(record.setupOperationId))?.connectionAccountId, 'account_first');
    assert.equal((await store.getOutboxForOperation(record.setupOperationId))?.outboxId, outbox.outboxId);
  } finally {
    store.close();
  }
});

test('public setup routes reject oversized streamed bodies before buffering', async () => {
  const management = new SqliteManagementStore(':memory:');
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const app = createManagementSetupRoutes({ management, config, settings });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20 * 1024));
        controller.close();
      },
    });
    const response = await app.request(new Request('http://localhost/setup/setup_missing/exchange', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body,
      // @ts-expect-error undici requires duplex for streamed request bodies
      duplex: 'half',
    }));
    assert.equal(response.status, 413);

    const falseLength = await app.request(new Request(
      'http://localhost/setup/setup_missing/exchange',
      {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          'content-type': 'application/json',
          'content-length': '1',
        },
        body: 'x'.repeat(20 * 1024),
      },
    ));
    assert.equal(falseLength.status, 413);
  } finally {
    management.close();
    config.close();
    settings.close();
  }
});

test('stored provider replacement issues its link directly and reissue invalidates the old link', async () => {
  let now = START;
  let sequence = 0;
  let capabilitySequence = 0;
  const identity = new SqliteIdentityStore(':memory:', { now: () => now });
  const owner = await createSlackOwner(identity, { now, suffix: 'provider-replacement' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  try {
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'https://chickpea.example',
      providerCredentialSource: async () => 'stored',
      now: () => now,
      randomId: () => `replacement_${++sequence}`,
      randomCapability: () => String(++capabilitySequence).padStart(43, 'a'),
    });
    const context = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'codex' },
    };
    const confirmed = await service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'replace_openai',
      operations: [{
        itemId: 'provider',
        kind: 'request_setup',
        target: { kind: 'provider_credential', providerId: 'openai' },
      }],
    });
    requireMutationResult(confirmed);
    assert.equal(confirmed.outcomes[0]?.disposition, 'setup_required');
    const firstId = confirmed.outcomes[0]!.setupOperationId!;
    const firstUrl = confirmed.outcomes[0]!.setupUrl!;
    assert.match(firstUrl, /#setup=/);
    assert.equal((await management.getSetup(firstId))?.target.replacement, true);

    now += 1;
    const reissued = await service.revokeSetupLink(context, firstId, true);
    assert.equal(reissued.revoked.status, 'revoked');
    assert.ok(reissued.replacement);
    assert.notEqual(reissued.replacement!.setupOperationId, firstId);
    assert.notEqual(reissued.replacement!.setupUrl, firstUrl);
    assert.equal(
      (await management.getSetup(reissued.replacement!.setupOperationId))?.supersedesSetupOperationId,
      firstId,
    );
  } finally {
    identity.close();
    config.close();
    management.close();
  }
});

test('management provider impact includes the Workspace default and inheriting Agents', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'provider-impact' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_support', name: 'Support', instructions: 'Help.', enabled: true,
      lifecycle: 'active', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId,
      transportMode: 'direct',
      defaultAgentId: agent.id,
    });
    await config.putWorkspaceModelDefault({
      workspaceId: installation.workspaceId,
      modelId: 'anthropic/claude-sonnet-4-6',
      provenance: 'admin_selected',
      lastChangedByMembershipId: owner.membership.id,
    }, 1);
    await config.updateWorkspaceInstallation(
      installation.workspaceId,
      { runtimeContract: 'chickpea-v1' },
      installation.revision,
    );
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      providerCredentialSource: async () => 'stored',
      randomId: () => 'provider_impact',
    });
    const context = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'codex' },
    };

    const snapshot = await service.inspectWorkspace(context);
    const anthropic = snapshot.providers.find(({ id }) => id === 'anthropic');
    assert.deepEqual(anthropic, {
      id: 'anthropic',
      // This service has no model sources, so it cannot say the key's models run.
      available: false,
      source: 'stored',
      mutable: true,
      workspaceDefaultAffected: true,
      inheritingAgentCount: 1,
      affectedAgents: [{ id: 'agent_support', name: 'Support' }],
    });

    const proposed = await service.applyWorkspaceChanges({
      context,
      confirmationLifetimeMs: CONFIRMATION_LIFETIME_MS,
      idempotencyKey: 'remove_anthropic_default',
      operations: [{
        itemId: 'remove_anthropic',
        kind: 'remove_provider_credential',
        providerId: 'anthropic',
      }],
    });
    requireMutationResult(proposed);
    assert.equal(proposed.status, 'confirmation_required');
    assert.match(
      proposed.presentation?.markdown ?? '',
      /^Remove the stored \*\*Anthropic\*\* key\. The Workspace default uses Anthropic, so Chickpea stops answering too\. \*\*Support\*\* uses Anthropic and stops answering until a key is available\.$/m,
    );
    assert.doesNotMatch(proposed.presentation?.markdown ?? '', /provider:|agent_support/);
  } finally {
    identity.close();
    config.close();
    management.close();
  }
});

for (const scenario of ['first key', 'blocked', 'offered', 'member'] as const) test(scenario === 'first key'
  ? 'first-key setup is the one storage exception to main: no redundant api_key selector'
  : 'browser provider setup keeps the old selector and secrets out of MCP state and receipts: ' + scenario, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-setup-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  let sequence = 0;
  const identity = new SqliteIdentityStore(path, { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'provider-add' });
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(path);
  const usage = new SqliteUsageStore(':memory:');
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId,
      transportMode: 'direct',
    });
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      providerCredentialSource: async () => 'missing',
      now: () => START,
      randomId: () => `provider_${++sequence}`,
      randomCapability: () => 'p'.repeat(43),
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'add_openai',
      operations: [{
        itemId: 'openai',
        kind: 'request_setup',
        target: { kind: 'provider_credential', providerId: 'openai' },
      }],
    });
    requireMutationResult(result);
    assert.equal(result.outcomes[0]?.disposition, 'setup_required');
    const setupId = result.outcomes[0]!.setupOperationId!;
    const selector = 'provider.openai.authMethod';
    if (scenario !== 'first key') await settings.setSetting(selector, 'subscription');
    const ring = loadOrCreateNodeCredentialKeyring({ path: join(directory, 'keyring.json') });
    await identity.ensureSlackCredentialControl({ currentKeyId: ring.currentKeyId });
    const seen: string[] = [];
    const principal = browserPrincipal(owner);
    const platformEnv = scenario === 'offered'
      ? { ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'codex' }]) } : undefined;
    if (platformEnv) t.after(useOfflineEngineLaneForTests(platformEnv));
    const admin = createAdminRoutes({
      settings,
      identity: testAdminAuthority('fixture', undefined, identity, principal).identity,
      authService: { async authenticateRequest(request) {
        assert.equal(request.headers.get('origin'), 'http://localhost');
        assert.equal(request.headers.get('cookie'), cookie);
        assert.equal((await resolveProviderApiKey('openai', undefined, settings)).source, 'stored');
        if (request.method === 'PUT') {
          assert.deepEqual(await request.clone().json(), { method: 'api_key', expectedRevision: null });
        }
        seen.push(request.method);
        // Lose permission between the status read and the actual choice.
        return scenario === 'member' && request.method === 'PUT' ? { ...principal, role: 'member' } : principal;
      } },
    });
    const app = createManagementSetupRoutes({
      admin,
      ...(platformEnv && { platformEnv }),
      management,
      config,
      settings,
      usage,
      identity,
      authenticatePrincipal: async () => browserPrincipal(owner),
      now: () => START,
      randomCapability: () => 'q'.repeat(43),
      validateProviderKey: async (provider, key) => {
        assert.equal(provider, 'openai');
        assert.equal(key, 'sk-browser-only');
        return [];
      },
      deliverReceipt: async () => ({ deliveryRef: 'slack:U1:provider.1' }),
    });
    const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'p'.repeat(43) }),
    });
    const cookie = exchange.headers.get('set-cookie')!;
    const completed = await withEnv({
      SLACK_STATE_DB_PATH: path, CHICKPEA_CREDENTIAL_KEYRING_PATH: join(directory, 'keyring.json'), OPENAI_API_KEY: undefined,
    }, () => app.request(`http://localhost/setup/${setupId}/complete`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost', cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ apiKey: 'sk-browser-only' }).toString(),
    }));
    assert.equal((await resolveProviderApiKey('openai', undefined, settings)).apiKey, 'sk-browser-only');
    assert.equal(await settings.getSetting(selector), scenario === 'first key' ? undefined : 'subscription');
    assert.deepEqual(seen, scenario === 'first key' ? [] : scenario === 'offered' ? ['GET'] : ['GET', 'PUT']);
    const choice = await settings.getSetting('provider.openai.connection');
    if (scenario === 'blocked') assert.equal(JSON.parse(choice!).method, 'api_key');
    else assert.equal(choice, undefined);
    assert.equal(completed.status, scenario === 'member' ? 422 : 303);
    const imageRole = await config.getWorkspaceModelRole(owner.user.slackTeamId, 'image');
    assert.equal(imageRole?.modelId, OPENAI_API_IMAGE_DEFAULT_MODEL_ID);
    assert.equal(imageRole?.revision, 1);
    assert.equal(imageRole?.lastChangedByMembershipId, owner.membership.id);
    const setup = await management.getSetup(setupId);
    assert.equal(setup?.status, scenario === 'member' ? 'failed' : 'completed');
    assert.doesNotMatch(JSON.stringify(setup), /sk-browser-only/);
    assert.doesNotMatch(JSON.stringify(await management.getRequest(result.operationId)), /sk-browser-only/);
    if (scenario === 'member') assert.equal(setup?.receipt, undefined);
    else assert.doesNotMatch(JSON.stringify(setup?.receipt), /sk-browser-only/);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
    usage.close();
  }
});

test('provider setup rechecks current Admin authority before claim and completion', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'provider-authority' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  try {
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      providerCredentialSource: async () => 'missing',
      now: () => START,
      randomId: () => 'provider_authority',
      randomCapability: () => 'a'.repeat(43),
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'provider-authority',
      operations: [{
        itemId: 'openai',
        kind: 'request_setup',
        target: { kind: 'provider_credential', providerId: 'openai' },
      }],
    });
    requireMutationResult(result);
    const setupId = result.outcomes[0]!.setupOperationId!;
    let principal: AuthPrincipal = { ...browserPrincipal(owner), role: 'member' };
    let validationCalls = 0;
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      usage,
      identity,
      now: () => START,
      randomCapability: () => 'b'.repeat(43),
      authenticatePrincipal: async () => principal,
      validateProviderKey: async () => {
        validationCalls += 1;
        return [];
      },
    });

    const deniedExchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'a'.repeat(43) }),
    });
    assert.equal(deniedExchange.status, 403);
    assert.equal((await management.getSetup(setupId))?.status, 'pending');
    assert.ok((await management.getSetup(setupId))?.tokenDigest);

    principal = browserPrincipal(owner);
    const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'a'.repeat(43) }),
    });
    assert.equal(exchange.status, 200, await exchange.clone().text());
    const cookie = exchange.headers.get('set-cookie')!;

    principal = { ...principal, role: 'member' };
    const deniedComplete = await app.request(`http://localhost/setup/${setupId}/complete`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ apiKey: 'sk-must-not-be-validated' }).toString(),
    });
    assert.equal(deniedComplete.status, 403);
    assert.equal(validationCalls, 0);
    assert.equal((await management.getSetup(setupId))?.status, 'claimed');
    assert.equal(await settings.getSetting(PROVIDER_KEY_SETTING_KEYS.openai), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
    usage.close();
  }
});

test('legacy Agent OAuth setup rechecks current edit authority before start and callback', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'legacy-oauth-authority' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent({
      id: 'agent_private_oauth',
      name: 'Private OAuth Agent',
      creatorMembershipId: 'membership_original_creator',
      editPolicy: 'creator_and_admins',
      instructions: 'Use the authorized connection.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const linear = await seedConnection({ config, settings }, owner, 'agent_private_oauth', {
      providerId: 'linear',
      label: 'Linear',
      policy: LINEAR_POLICY,
    });
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      now: () => START,
      randomId: () => 'legacy_oauth_authority',
      randomCapability: () => 'o'.repeat(43),
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'legacy-oauth-authority',
      operations: [{
        itemId: 'linear',
        kind: 'request_setup',
        target: {
          kind: 'mcp_connection',
          agentId: 'agent_private_oauth',
          connectionId: 'linear',
        },
      }],
    });
    requireMutationResult(result);
    const setupId = result.outcomes[0]!.setupOperationId!;
    let principal: AuthPrincipal = browserPrincipal(owner);
    let completeCalls = 0;
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      randomCapability: () => 's'.repeat(43),
      authenticatePrincipal: async () => principal,
      completeMcpOAuth: async () => {
        completeCalls += 1;
        return {
          ref: connectionAccountOAuthRef(linear.id),
          returnAgentId: 'agent_private_oauth',
        };
      },
    });
    const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'o'.repeat(43) }),
    });
    assert.equal(exchange.status, 200, await exchange.clone().text());
    const cookie = exchange.headers.get('set-cookie')!;

    principal = { ...principal, role: 'member' };
    const deniedStart = await app.request(`http://localhost/setup/${setupId}/authorize`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: '',
    });
    assert.equal(deniedStart.status, 403);
    assert.equal((await management.getSetup(setupId))?.status, 'claimed');
    assert.equal((await currentAccount(config, linear)).revision, linear.revision, 'no sign-in attempt started');

    await management.authorizeSetup({
      setupOperationId: setupId,
      browserSessionDigest: createHash('sha256')
        .update('s'.repeat(43))
        .digest('base64url'),
      at: START,
    });
    assert.equal((await management.getSetup(setupId))?.status, 'authorizing');

    principal = { ...principal, role: 'member' };
    const deniedCallback = await app.request(
      `http://localhost/setup/${setupId}/oauth/mcp/callback?state=opaque-state&code=accepted`,
      { headers: { cookie } },
    );
    assert.equal(deniedCallback.status, 403);
    assert.equal(completeCalls, 0);
    assert.equal((await management.getSetup(setupId))?.status, 'authorizing');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('connector setup refuses the Chickpea system Agent before issuing a sign-in link', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'system-agent-connector' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  try {
    await identity.updateOrganizationAuth({
      organizationId: owner.membership.organizationId,
      authMode: 'slack_active',
      canonicalAdminOrigin: 'https://admin.example.com',
    });
    const authControl = await identity.getAuthControl();
    assert.ok(authControl);
    await identity.updateAuthControl({
      expectedRevision: authControl.revision,
      canonicalAdminOrigin: 'https://admin.example.com',
    });
    assert.equal((await config.materializeChickpeaAgent()).kind, 'system');
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      now: () => START,
      randomId: () => 'system_agent_connector',
      randomCapability: () => 'm'.repeat(43),
    });
    await assert.rejects(service.prepareConnectorSetup({
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: {
        kind: 'slack',
        workspaceId: owner.user.slackTeamId,
        channelId: 'D_SYSTEM_AGENT',
        threadTs: '1800100000.000400',
        agentId: CHICKPEA_AGENT_ID,
      },
    }, { agentId: CHICKPEA_AGENT_ID, connector: 'Meta Ads', ownerKind: 'member' }),
    (error: unknown) => error instanceof ManagementError &&
      error.code === 'invalid_request' &&
      /The Chickpea system Agent cannot hold connections/.test(error.message));
    assert.equal(await management.getSetup('setup_system_agent_connector'), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
  }
});

test('Meta Ads management setup uses the canonical callback and requires explicit scoped access', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'meta-ads-review' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await identity.updateOrganizationAuth({
      organizationId: owner.membership.organizationId,
      authMode: 'slack_active',
      canonicalAdminOrigin: 'https://admin.example.com',
    });
    const authControl = await identity.getAuthControl();
    assert.ok(authControl);
    await identity.updateAuthControl({
      expectedRevision: authControl.revision,
      canonicalAdminOrigin: 'https://admin.example.com',
    });
    const agent = await config.createAgent({
      id: 'agent_meta_ads',
      name: 'Campaign Analyst',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Review campaigns.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    let setupSequence = 0;
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      now: () => START,
      randomId: () => `catalog_${++setupSequence}`,
      randomCapability: () => 'm'.repeat(43),
    });
    const prepared = await service.prepareConnectorSetup({
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: {
        kind: 'slack',
        workspaceId: owner.user.slackTeamId,
        channelId: 'C_META',
        threadTs: '1800100000.000300',
        agentId: agent.id,
      },
    }, { agentId: agent.id, connector: 'Meta Ads', ownerKind: 'member' });
    const setupId = prepared.setupOperationId;
    assert.ok(setupId);
    const startInputs: StartMcpOAuthInput[] = [];
    let completeCalls = 0;
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      startMcpOAuth: async (input) => {
        startInputs.push(input);
        return { authorizationUrl: new URL('https://www.facebook.com/dialog/oauth'), state: 'state' };
      },
      completeMcpOAuth: async () => {
        completeCalls += 1;
        const [account] = await config.listConnectionAccounts(owner.user.slackTeamId);
        assert.ok(account?.policy.kind === 'mcp' && account.policy.oauthAttemptId);
        return {
          ref: connectionAccountOAuthRef(account.id),
          accountRevision: account.revision,
          oauthAttemptId: account.policy.oauthAttemptId,
          authorizationAuthority: {
            organizationId: owner.membership.organizationId,
            workspaceId: owner.user.slackTeamId,
            membershipId: owner.membership.id,
            agentId: agent.id,
            ownerKind: 'member',
          },
        };
      },
      resolveMcpOAuthToken: async () => 'access-token',
      discoverMcp: async () => listedTools([{
          name: 'ads_get_ad_entities',
          description: 'Review campaigns for an ad account.',
          inputSchema: {
            accountFields: [{ name: 'ad_account_id', type: 'string', required: true }],
            ambiguous: false,
            fingerprint: 'a'.repeat(64),
            propertyNames: ['ad_account_id'],
          },
        }, {
          name: 'ads_create_campaign',
          description: 'Create a campaign in a paused state.',
          inputSchema: {
            accountFields: [{ name: 'ad_account_id', type: 'string', required: true }],
            ambiguous: false,
            fingerprint: 'c'.repeat(64),
            propertyNames: ['ad_account_id'],
          },
        }, {
          name: 'ads_account_get_activity_logs',
          description: 'Read the activity log for an ad account.',
          inputSchema: {
            accountFields: [{ name: 'ad_account_id', type: 'string', required: true }],
            ambiguous: false,
            fingerprint: 'd'.repeat(64),
            propertyNames: ['ad_account_id', 'end_time', 'event_category', 'limit', 'start_time'],
          },
        }, {
          name: 'ambiguous_tool',
          inputSchema: {
            accountFields: [],
            ambiguous: true,
            fingerprint: 'b'.repeat(64),
            propertyNames: [],
          },
        }]),
      deliverReceipt: async () => ({ deliveryRef: 'slack:C_META:receipt.1' }),
    });
    const exchanged = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'm'.repeat(43) }),
    });
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const cookie = exchanged.headers.get('set-cookie')!;
    assert.match(cookie, /Path=\/;/);
    const setupPage = await app.request(`http://localhost/setup/${setupId}`, { headers: { cookie } });
    const setupHtml = await setupPage.text();
    assert.match(setupHtml, /name="access" value="reporting" checked/);
    assert.match(setupHtml, /name="access" value="editing"/);

    const missingConfiguration = await app.request(`http://localhost/setup/${setupId}/authorize`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'x-requested-with': 'chickpea-setup',
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'ownerKind=member&access=editing',
    });
    assert.equal(missingConfiguration.status, 422);
    assert.equal((await missingConfiguration.json() as { error: string }).error, 'oauth_configuration_required');
    assert.deepEqual(await config.listConnectionAccounts(owner.user.slackTeamId), []);
    assert.equal(startInputs.length, 0);

    await saveConfiguredMcpOAuthClient(
      'https://mcp.facebook.com/ads',
      { clientId: '123456789' },
      settings,
      { randomId: () => 'configured_generation_1' },
    );

    const authorized = await app.request(`http://localhost/setup/${setupId}/authorize`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'x-requested-with': 'chickpea-setup',
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'ownerKind=member&access=editing',
    });
    assert.equal(authorized.status, 200, await authorized.clone().text());
    assert.equal(startInputs[0]?.callbackUrl, 'https://admin.example.com/oauth/callback');
    assert.equal(startInputs[0]?.setupOperationId, setupId);
    assert.equal(startInputs[0]?.scope, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    const [pending] = await config.listConnectionAccounts(owner.user.slackTeamId);
    assert.equal(pending?.lifecycle, 'pending');
    assert.equal(pending?.policy.kind === 'mcp' ? pending.policy.oauthScope : undefined, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    assert.deepEqual(pending?.policy.kind === 'mcp' ? pending.policy.allowedTools : undefined, []);

    assert.ok(pending && pending.policy.kind === 'mcp');
    const pendingSetup = await management.getSetup(setupId);
    const pendingBinding = await config.getAgentConnectionBindingForAccount(pending.id);
    assert.equal(pendingSetup?.status, 'authorizing');
    assert.equal(pending.providerId, pendingSetup?.target.presetId);
    assert.equal(pending.workspaceId, owner.user.slackTeamId);
    assert.equal(pending.ownerMembershipId, owner.membership.id);
    assert.equal(pendingBinding?.agentId, agent.id);
    const pendingResume = await app.request(`http://localhost/setup/${setupId}`, {
      headers: { cookie },
    });
    assert.equal(pendingResume.status, 200);
    assert.match(await pendingResume.text(), /Connect Meta Ads/);
    const ref = connectionAccountOAuthRef(pending.id);
    const state = Buffer.from(JSON.stringify({
      a: ref.agentId,
      c: ref.connectionId,
      n: 'management-continuation',
    })).toString('base64url');
    await settings.setSetting(mcpOAuthSettingKeys(ref)[1], JSON.stringify({
      state,
      expiresAt: START + 60_000,
      serverUrl: 'https://mcp.facebook.com/ads',
      callbackUrl: 'https://admin.example.com/oauth/callback',
      authorizationServerUrl: 'https://www.facebook.com/ads',
      metadata: {
        issuer: 'https://www.facebook.com/ads',
        authorization_endpoint: 'https://www.facebook.com/ads/authorize',
        token_endpoint: 'https://www.facebook.com/ads/token',
        response_types_supported: ['code'],
      },
      resource: 'https://mcp.facebook.com/ads',
      clientInformation: { client_id: '123456789' },
      codeVerifier: 'verifier',
      setupOperationId: setupId,
    }));
    const callback = await app.request(
      `https://admin.example.com/oauth/callback?state=${encodeURIComponent(state)}&code=accepted`,
      { headers: { cookie } },
    );
    assert.equal(callback.status, 303, `${await callback.clone().text()} completeCalls=${completeCalls}`);
    assert.equal(callback.headers.get('location'), `/setup/${setupId}?review=1`);

    const review = await app.request(`http://localhost/setup/${setupId}?review=1`, {
      headers: { cookie },
    });
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    assert.match(reviewHtml, /Choose what Campaign Analyst can use/);
    assert.match(reviewHtml, /ads_get_ad_entities/);
    assert.match(reviewHtml, /Not yet supported with ad account restrictions/);
    assert.ok(reviewHtml.indexOf('Ad accounts') < reviewHtml.indexOf('Tools'));
    assert.match(reviewHtml, /Reporting access/);
    assert.match(reviewHtml, /ads_create_campaign/);
    assert.match(reviewHtml, /May change ads/);
    assert.match(reviewHtml, /Create a paused campaign/);
    assert.doesNotMatch(reviewHtml, /name="tool:ads_create_campaign" checked/);
    // Chickpea's budget view of the activity log is offered beside it.
    assert.match(reviewHtml, /name="tool:chickpea_ads_budget_history"/);
    assert.match(reviewHtml, /<strong>Budget history<\/strong>/);
    assert.match(reviewHtml, /View campaign and ad set budget changes, without billing or other activity\./);
    assert.equal((await management.getSetup(setupId))?.status, 'authorizing');

    const [editingAccount] = await config.listConnectionAccounts(owner.user.slackTeamId);
    assert.ok(editingAccount?.policy.kind === 'mcp');
    if (!editingAccount || editingAccount.policy.kind !== 'mcp') throw new Error('expected MCP');
    const reportingAccount = await config.putConnectionAccount({
      ...editingAccount,
      policy: { ...editingAccount.policy, oauthScope: META_ADS_OAUTH_DEFAULT_SCOPE },
    }, editingAccount.revision);
    assert.equal(reportingAccount.policy.kind, 'mcp');
    if (reportingAccount.policy.kind !== 'mcp') throw new Error('expected MCP');
    const reportingReview = await app.request(`http://localhost/setup/${setupId}?review=1`, {
      headers: { cookie },
    });
    assert.match(await reportingReview.text(), /Reconnect with Reporting and editing access to select this tool/);
    const rejectedWrite = await app.request(`http://localhost/setup/${setupId}/mcp/access`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'tool%3Aads_create_campaign=on&adAccountIds=act_123456789',
    });
    assert.equal(rejectedWrite.status, 422);
    assert.match(await rejectedWrite.text(), /Reconnect with Reporting and editing access/);
    await config.putConnectionAccount({
      ...reportingAccount,
      policy: { ...reportingAccount.policy, oauthScope: META_ADS_OAUTH_MANAGEMENT_SCOPE },
    }, reportingAccount.revision);

    const saved = await app.request(`http://localhost/setup/${setupId}/mcp/access`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'tool%3Aads_get_ad_entities=on&tool%3Aads_create_campaign=on&tool%3Achickpea_ads_budget_history=on' +
        '&adAccountIds=act_123456789',
    });
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal((await management.getSetup(setupId))?.status, 'completed');
    const [ready] = await config.listConnectionAccounts(owner.user.slackTeamId);
    assert.deepEqual(ready?.policy.kind === 'mcp' ? ready.policy.allowedTools : undefined,
      ['ads_get_ad_entities', 'ads_create_campaign', 'chickpea_ads_budget_history']);
    assert.deepEqual(
      ready?.policy.kind === 'mcp'
        ? ready.policy.toolPolicies?.chickpea_ads_budget_history
        : undefined,
      { effect: 'read', argumentConstraints: { ad_account_id: ['act_123456789'] } },
    );
    assert.deepEqual(
      ready?.policy.kind === 'mcp'
        ? ready.policy.toolPolicies?.ads_get_ad_entities?.argumentConstraints
        : undefined,
      { ad_account_id: ['act_123456789'] },
    );
    const binding = await config.getAgentConnectionBindingForAccount(ready!.id);
    assert.deepEqual(binding?.allowedCapabilities, []);

    const linearPrepared = await service.prepareConnectorSetup({
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: {
        kind: 'slack',
        workspaceId: owner.user.slackTeamId,
        channelId: 'C_META',
        threadTs: '1800100000.000301',
        agentId: agent.id,
      },
    }, { agentId: agent.id, connector: 'Linear', ownerKind: 'member' });
    const linearSetupId = linearPrepared.setupOperationId;
    assert.ok(linearSetupId);
    const linearExchange = await app.request(`http://localhost/setup/${linearSetupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'm'.repeat(43) }),
    });
    assert.equal(linearExchange.status, 200);
    const linearCookie = linearExchange.headers.get('set-cookie')!;
    const linearAuthorize = await app.request(`http://localhost/setup/${linearSetupId}/authorize`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'x-requested-with': 'chickpea-setup',
        origin: 'http://localhost',
        cookie: linearCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'ownerKind=member',
    });
    assert.equal(linearAuthorize.status, 200, await linearAuthorize.clone().text());
    const linearResume = await app.request(`http://localhost/setup/${linearSetupId}`, {
      headers: { cookie: linearCookie },
    });
    assert.equal(linearResume.status, 200);
    assert.match(await linearResume.text(), /Connect Linear/);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('repository setup reserves workspace-global GitHub App creation for current Admins', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'repository-authority' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent({
      id: 'agent_shared_repository',
      name: 'Shared Repository Agent',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'all_workspace_members',
      instructions: 'Work in the configured repository.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [{
        id: 'repo_private',
        installationId: null,
        accountLogin: 'acme',
        fullName: 'acme/private',
        enabled: true,
      }],
    });
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      now: () => START,
      randomId: () => 'repository_authority',
      randomCapability: () => 'r'.repeat(43),
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'repository-authority',
      operations: [{
        itemId: 'repository',
        kind: 'request_setup',
        target: {
          kind: 'repository_access',
          agentId: 'agent_shared_repository',
          repositoryId: 'repo_private',
        },
      }],
    });
    requireMutationResult(result);
    const setupId = result.outcomes[0]!.setupOperationId!;
    const browserSession = 's'.repeat(43);
    const principal: AuthPrincipal = { ...browserPrincipal(owner), role: 'member' };
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      randomCapability: () => browserSession,
      authenticatePrincipal: async () => principal,
    });
    const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'r'.repeat(43) }),
    });
    assert.equal(exchange.status, 200, await exchange.clone().text());
    const cookie = exchange.headers.get('set-cookie')!;

    const deniedStart = await app.request(`http://localhost/setup/${setupId}/authorize`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ organization: 'acme' }).toString(),
    });
    assert.equal(deniedStart.status, 403);
    assert.equal((await management.getSetup(setupId))?.status, 'claimed');
    assert.equal(await settings.getSetting(`management.${setupId}.github-state`), undefined);

    await management.authorizeSetup({
      setupOperationId: setupId,
      browserSessionDigest: createHash('sha256').update(browserSession).digest('base64url'),
      at: START,
    });
    const callbackState = 'github-state-that-must-not-be-consumed';
    const stateKey = `management.${setupId}.github-state`;
    const stateDigest = createHash('sha256').update(callbackState).digest('base64url');
    await settings.setSetting(stateKey, stateDigest);
    const deniedCallback = await app.request(
      `http://localhost/setup/${setupId}/github/callback?code=must-not-exchange&state=${callbackState}`,
      { headers: { cookie } },
    );
    assert.equal(deniedCallback.status, 403);
    assert.equal(await settings.getSetting(stateKey), stateDigest);
    assert.equal(await settings.getSetting(GITHUB_SETTING_KEYS.appId), undefined);
    assert.equal(await settings.getSetting(GITHUB_SETTING_KEYS.privateKey), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an API setup cannot cross an Agent delete-recreate race before the ready transition', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'api-incarnation-race' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const agentInput = {
    id: 'agent_api_setup_race',
    name: 'API setup race',
    creatorMembershipId: owner.membership.id,
    editPolicy: 'creator_and_admins' as const,
    instructions: 'Keep setup credentials on the requested incarnation.',
    enabled: true,
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  };
  const connection = { providerId: 'tasks', label: 'Tasks', policy: TASKS_POLICY };
  try {
    await config.createAgent(agentInput);
    const issued = await seedConnection({ config, settings }, owner, agentInput.id, connection);
    const issuedAgent = await config.getAgent(agentInput.id);
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'api_incarnation_race', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'api_connection', agentId: agentInput.id, connectionId: 'tasks',
    });
    let replacement: ConnectionAccount | undefined;
    const racingConfig = new Proxy(config, {
      get(target, property, receiver) {
        if (property !== 'putConnectionAccount') return Reflect.get(target, property, receiver);
        return async (...args: Parameters<typeof config.putConnectionAccount>) => {
          if (!replacement) {
            // Disconnecting tombstones the slot before it marks the account revoked;
            // the setup's credential lands in between.
            const current = await currentAccount(config, issued);
            await config.putConnectionAccount({ ...current, lifecycle: 'revoked' }, current.revision);
            assert.equal(await config.deleteAgent(issuedAgent.id, issuedAgent.revision), true);
            const recreated = await config.createAgent(agentInput);
            assert.equal(recreated.revision, issuedAgent.revision);
            replacement = await seedConnection({ config, settings }, owner, recreated.id, connection);
            assert.notEqual(replacement.secretRefId, issued.secretRefId);
          }
          return config.putConnectionAccount(...args);
        };
      },
    });
    const app = createManagementSetupRoutes({
      management,
      config: racingConfig,
      settings,
      identity,
      now: () => START,
      randomCapability: () => 's'.repeat(43),
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => { throw new Error('must not deliver'); },
      connectionCheck: { cloudflare: true },
    });
    const cookie = await claimSetup(app, setupId);

    const response = await withConnectionNetwork(() => Response.json({}), async () =>
      postSetupForm(app, setupId, 'complete', cookie, { credential: 'must-not-cross-incarnations' }));
    assert.equal(response.status, 422, await response.clone().text());
    assert.ok(replacement);
    assert.equal(await storedSecret(settings, issued), undefined, 'the revoked account keeps no credential');
    assert.equal(await storedSecret(settings, replacement), undefined);
    assert.equal((await currentAccount(config, replacement)).lifecycle, 'pending');
    assert.equal((await management.getSetup(setupId))?.failureCode, 'target_changed');
    assert.equal(await management.getOutboxForOperation(setupId), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('a failed older API setup cannot erase a newer same-incarnation credential', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'api-same-ref-race' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_api_same_ref_race',
      name: 'API same-ref race',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Keep the newest credential when an older setup loses its revision.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const tasks = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'tasks', label: 'Tasks', policy: TASKS_POLICY,
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'api_same_ref_race', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'api_connection', agentId: agent.id, connectionId: 'tasks',
    });
    let raced = false;
    const racingConfig = new Proxy(config, {
      get(target, property, receiver) {
        if (property !== 'putConnectionAccount') return Reflect.get(target, property, receiver);
        return async (...args: Parameters<typeof config.putConnectionAccount>) => {
          if (!raced) {
            raced = true;
            const current = await currentAccount(config, tasks);
            await config.putConnectionAccount({ ...current, label: 'Tasks renamed' }, current.revision);
            await saveConnectionAccountSecret(tasks.secretRefId, 'newer-credential', undefined, settings);
          }
          return config.putConnectionAccount(...args);
        };
      },
    });
    const app = createManagementSetupRoutes({
      management,
      config: racingConfig,
      settings,
      identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => { throw new Error('must not deliver'); },
      connectionCheck: { cloudflare: true },
    });
    const cookie = await claimSetup(app, setupId);

    const response = await withConnectionNetwork(() => Response.json({}), async () =>
      postSetupForm(app, setupId, 'complete', cookie, { credential: 'older-credential' }));
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal(await storedSecret(settings, tasks), 'newer-credential');
    const current = await currentAccount(config, tasks);
    assert.equal(current.label, 'Tasks renamed');
    assert.equal(current.lifecycle, 'pending');
    assert.equal((await management.getSetup(setupId))?.failureCode, 'target_changed');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('a credential API connection added over MCP is ready to run once its setup link completes', async () => {
  const f = await createManagementAdapterFixture('setup-link-api', {}, { teamId: 'T_SETUP' });
  try {
    const agent = await f.config.createAgent({
      id: 'agent_billing',
      name: 'Billing',
      instructions: 'Check invoices.',
      enabled: true,
      creatorMembershipId: f.owner.membership.id,
      editPolicy: 'creator_and_admins',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const context = {
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'codex' },
    };
    const added = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'add-billing',
      operations: [{
        itemId: 'add',
        kind: 'update_agent',
        agentId: agent.id,
        expectedRevision: agent.revision,
        patch: {
          apiConnections: [{
            id: 'billing',
            displayName: 'Billing API',
            allowedHosts: ['billing.example.test'],
            pathPrefixes: ['/v1'],
            headerName: 'Authorization',
            headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET'],
            enabled: true,
            authMode: 'credential',
          }],
        },
      }],
    });
    requireMutationResult(added);
    assert.deepEqual(added.outcomes.map(({ disposition }) => disposition), ['applied'], JSON.stringify(added));
    const setupId = await requestConnectionSetup(f.service, f.owner, {
      kind: 'api_connection', agentId: agent.id, connectionId: 'billing',
    });
    const app = createManagementSetupRoutes({
      management: f.management,
      config: f.config,
      settings: f.settings,
      identity: f.identity,
      authenticatePrincipal: async () => browserPrincipal(f.owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      connectionCheck: { cloudflare: true },
    });
    const cookie = await claimSetup(app, setupId);
    const completed = await withConnectionNetwork(() => Response.json({}), async () =>
      postSetupForm(app, setupId, 'complete', cookie, { credential: 'sk-billing' }));
    assert.equal(completed.status, 303, await completed.clone().text());
    assert.equal(completed.headers.get('location'), `/setup/${setupId}`);
    const done = await (await app.request(`http://localhost${completed.headers.get('location')}`)).text();
    assert.match(done, /<h1>Key saved<\/h1><p>Chickpea checked it, and it works\. You can close this window\.<\/p>/,
      'a setup started over MCP wakes no Agent, so the page closes the loop itself');

    const [account] = await f.config.listConnectionAccounts('T_SETUP');
    assert.ok(account);
    assert.equal(account.lifecycle, 'ready');
    assert.equal(await storedSecret(f.settings, account), 'sk-billing');
    const effective = await resolveEffectiveConnectionAccounts({
      config: f.config,
      workspaceId: 'T_SETUP',
      agentId: agent.id,
      actorMembershipId: f.owner.membership.id,
    });
    assert.deepEqual(effective.map((entry) => [entry.account.id, entry.policy.kind]), [[account.id, 'api']]);
    assert.equal((await f.management.getSetup(setupId))?.status, 'completed');
  } finally {
    f.close();
  }
});

test('a setup link needs authority over its connection account, not only the Agent', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'account-authority' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_account_authority',
      name: 'Account authority',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Use the team connection.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const tasks = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'tasks', label: 'Tasks', policy: TASKS_POLICY,
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'account_authority', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'api_connection', agentId: agent.id, connectionId: 'tasks',
    });
    let principal = browserPrincipal(owner);
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      authenticatePrincipal: async () => principal,
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      connectionCheck: { cloudflare: true },
    });
    const cookie = await claimSetup(app, setupId);

    // As the Agent's creator, a member still edits the Agent but cannot manage a team connection.
    principal = { ...principal, role: 'member' };
    const denied = await postSetupForm(app, setupId, 'complete', cookie, { credential: 'sk-denied' });
    assert.equal(denied.status, 403);
    assert.equal(await storedSecret(settings, tasks), undefined);
    assert.equal((await currentAccount(config, tasks)).lifecycle, 'pending');
    assert.equal((await management.getSetup(setupId))?.status, 'claimed');

    principal = browserPrincipal(owner);
    const completed = await withConnectionNetwork(() => Response.json({}), async () =>
      postSetupForm(app, setupId, 'complete', cookie, { credential: 'sk-tasks' }));
    assert.equal(completed.status, 303, await completed.clone().text());
    assert.equal(await storedSecret(settings, tasks), 'sk-tasks');
    assert.equal((await currentAccount(config, tasks)).lifecycle, 'ready');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

/** A pending team Tasks connection, the service that issues its setup links, and routes whose check uses the stubbed network. */
async function tasksSetupStores(
  suffix: string,
  routes: Partial<Parameters<typeof createManagementSetupRoutes>[0]> = {},
  routeManagement: (management: SqliteManagementStore) => SqliteManagementStore = (management) => management,
) {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const agent = await config.createAgent({
    id: `agent_${suffix.replaceAll('-', '_')}`,
    name: 'Tasks helper',
    creatorMembershipId: owner.membership.id,
    editPolicy: 'creator_and_admins',
    instructions: 'Track tasks.',
    enabled: true,
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  });
  const tasks = await seedConnection({ config, settings }, owner, agent.id, {
    providerId: 'tasks', label: 'Tasks', policy: TASKS_POLICY,
  });
  const service = new WorkspaceManagementService({
    identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
    randomId: () => suffix, randomCapability: () => CAPABILITY,
  });
  const app = createManagementSetupRoutes({
    management: routeManagement(management),
    config,
    settings,
    identity,
    now: () => START,
    authenticatePrincipal: async () => browserPrincipal(owner),
    deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
    connectionCheck: { cloudflare: true },
    ...routes,
  });
  return {
    app, service, owner, agent, tasks, config, management, settings,
    close() {
      identity.close();
      config.close();
      management.close();
      settings.close();
    },
  };
}

/** The Tasks connection's setup link, issued with `path` when given, and claimed in the browser. */
async function claimedTasksSetup(suffix: string, path?: string) {
  const f = await tasksSetupStores(suffix);
  const setupId = await requestConnectionSetup(f.service, f.owner, {
    kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks', ...(path === undefined ? {} : { path }),
  });
  return { ...f, setupId, cookie: await claimSetup(f.app, setupId) };
}

// U4c: a key whose check fails is saved unused beside its reason, so fixing the connection needs no new key.
test('the setup page keeps a key the API rejects unused, names the host, and a working key on the same link replaces it', async () => {
  const f = await claimedTasksSetup('setup-key-rejected');
  try {
    const rejected = await withConnectionNetwork(
      () => Response.json({ message: 'Invalid token' }, { status: 401 }),
      async (requests) => {
        const response = await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wrong' });
        assert.deepEqual(requests.map(({ url, method, headers }) => [url, method, headers.get('authorization')]), [
          ['https://api.example.com/v1', 'GET', 'Bearer sk-wrong'],
        ]);
        return response;
      },
    );
    assert.equal(rejected.status, 422);
    const html = await rejected.text();
    assert.match(html, /Chickpea saved this key, but it isn&#39;t in use yet\. api\.example\.com rejected this key/);
    assert.doesNotMatch(html, /sk-wrong/);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-wrong');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'pending', 'an Agent never sends a key that failed its check');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'key_rejected');
    assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'key_rejected');

    const accepted = await withConnectionNetwork(() => Response.json({ data: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-right' }));
    assert.equal(accepted.status, 303, await accepted.clone().text());
    assert.equal(accepted.headers.get('location'), `/setup/${f.setupId}`);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-right');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
    assert.equal(await pendingKeyCode(f.config, f.tasks), undefined);
  } finally {
    f.close();
  }
});

test('the setup page shows where the key goes, and keeps a key the API answers 403 for unused beside its reason', async () => {
  const f = await claimedTasksSetup('setup-key-not-permitted');
  try {
    const summary = await (await f.app.request(`http://localhost/setup/${f.setupId}`, {
      headers: { cookie: f.cookie },
    })).text();
    assert.match(summary, /<dt>Key sent only to<\/dt><dd>https:\/\/api\.example\.com\/v1<\/dd>/);
    assert.match(summary, /<dt>Allowed requests<\/dt><dd>Read only \(GET\)<\/dd>/);
    assert.deepEqual(unstyledClasses(summary), []);

    const saved = await withConnectionNetwork(
      () => Response.json({ category: 'MISSING_SCOPES' }, { status: 403 }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-limited' }),
    );
    assert.equal(saved.status, 422);
    assert.match(setupErrorLine(await saved.text()), new RegExp(`^${SAVED_NOT_IN_USE} `));
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-limited');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'pending');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'not_permitted');
  } finally {
    f.close();
  }
});

test('a key the setup page checks where the API answers 404 is saved, never called accepted, and not in use', async () => {
  const f = await claimedTasksSetup('setup-key-path-not-found');
  try {
    const saved = await withConnectionNetwork(
      () => new Response(null, { status: 404 }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-unchecked' }),
    );
    assert.equal(saved.status, 422);
    const line = setupErrorLine(await saved.text());
    assert.match(line, new RegExp(`^${SAVED_NOT_IN_USE} `));
    assert.doesNotMatch(line, /accepted/);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-unchecked', 'the person typed this key on purpose');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'pending');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'path_not_found');
  } finally {
    f.close();
  }
});

// G0 and U1b: a 429 or 5xx saved the key as working, and get_setup_status read done with no reason.
// A typed key's check reads no Retry-After, which a service can send the key back in: the page's wait is Chickpea's own.
test('a key checked while the API limits requests is saved unused and says to wait; a server error is told apart', async () => {
  const f = await claimedTasksSetup('setup-key-rate-limited');
  try {
    const limited = await withConnectionNetwork(
      () => Response.json({ message: 'Slow down' }, { status: 429, headers: { 'retry-after': '120' } }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-busy' }),
    );
    assert.equal(limited.status, 422);
    assert.match(setupErrorLine(await limited.text()), new RegExp(`^${SAVED_NOT_IN_USE} .*Wait a minute, then try again\\.$`));
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-busy');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'pending');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'rate_limited');
    assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'rate_limited');

    const errored = await withConnectionNetwork(
      () => Response.json({ message: 'Bad gateway' }, { status: 502 }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-busy-again' }),
    );
    assert.equal(errored.status, 422);
    assert.match(setupErrorLine(await errored.text()), /had an error on its side/);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-busy-again', 'another key on the same link replaces the unused one');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'server_error');
  } finally {
    f.close();
  }
});

test('a failed key setup page loaded again says why the key was refused, not that setup did not complete', async () => {
  const f = await claimedTasksSetup('setup-key-reload');
  try {
    const rejected = await withConnectionNetwork(
      () => Response.json({ message: 'Invalid token' }, { status: 401 }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wrong' }),
    );
    assert.equal(rejected.status, 422);
    const reloaded = await (await f.app.request(`http://localhost/setup/${f.setupId}`, { headers: { cookie: f.cookie } })).text();
    // G1 finding 6b: a right key sent where the service doesn't read it was blamed on copying.
    assert.match(reloaded, /<p class="error">Chickpea saved this key, but it isn&#39;t in use yet\. Tasks rejected this key\. The key may be incomplete, or Chickpea may be sending it where the service doesn&#39;t look for it\. Paste the whole key and try again\. If it still fails, ask the Agent or coding agent that sent this link to check how the service takes its key\.<\/p>/);
    assert.doesNotMatch(reloaded, /Setup did not complete|Check that you copied/);
  } finally {
    f.close();
  }
});

test('the read endpoint a setup link checked becomes the connection\'s check, which a later link without one sends', async () => {
  const f = await claimedTasksSetup('setup-key-stored-check', '/v1/tasks');
  try {
    const saved = await withConnectionNetwork(
      (request) => new URL(request.url).pathname === '/v1/tasks' ? Response.json({ tasks: [] }) : new Response(null, { status: 404 }),
      async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-first' }),
    );
    assert.equal(saved.headers.get('location'), `/setup/${f.setupId}`);
    const { policy } = await currentAccount(f.config, f.tasks);
    assert.deepEqual(policy.kind === 'api' ? policy.checkRequest : undefined, { method: 'GET', path: '/v1/tasks' });

    // The fixture names every setup by its suffix; the second link needs a name of its own.
    (f.service as unknown as { randomId: () => string }).randomId = () => 'setup-key-stored-check-again';
    const reissued = await f.service.applyWorkspaceChanges({
      context: {
        userId: f.owner.user.id,
        membershipId: f.owner.membership.id,
        organizationId: f.owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'replace-tasks-key',
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks' } }],
    });
    requireMutationResult(reissued);
    const again = reissued.outcomes[0]!.setupOperationId!;
    const cookie = await claimSetup(f.app, again);
    const replaced = await withConnectionNetwork(
      (request) => !issuedKey(request) ? new Response(null, { status: 401 })
        : new URL(request.url).pathname === '/v1/tasks' ? Response.json({ tasks: [] }) : new Response(null, { status: 404 }),
      async (requests) => {
        const response = await postSetupForm(f.app, again, 'complete', cookie, { credential: 'sk-second' });
        // A replacement also checks that the address refuses a key that cannot work.
        assert.deepEqual(requests.map(({ url }) => url), ['https://api.example.com/v1/tasks', 'https://api.example.com/v1/tasks']);
        return response;
      },
    );
    assert.equal(replaced.headers.get('location'), `/setup/${again}`, 'checked where the first link was, not at the bare prefix');
  } finally {
    f.close();
  }
});

// Defect caught: a mistyped checkPath that answers 404 saved as the connection's check, so every later check reads "path not found".
// R1: on a connection whose key works, the 404 also leaves the key; once the key stopped working, the typed key saves.
test('a link\'s read endpoint the API has nothing at is never stored, and never replaces the check a connection has', async () => {
  const f = await claimedTasksSetup('setup-key-missing-check', '/v1/tasks');
  const tasksOnly = (request: { url: string }) =>
    new URL(request.url).pathname === '/v1/tasks' ? Response.json({ tasks: [] }) : new Response(null, { status: 404 });
  const checkOf = async () => {
    const { policy } = await currentAccount(f.config, f.tasks);
    return policy.kind === 'api' ? policy.checkRequest : undefined;
  };
  try {
    await withConnectionNetwork(tasksOnly, async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-first' }));
    assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/tasks' });

    const mistyped = async (suffix: string, credential: string) => {
      (f.service as unknown as { randomId: () => string }).randomId = () => `setup-key-missing-check-${suffix}`;
      const reissued = await f.service.applyWorkspaceChanges({
        context: {
          userId: f.owner.user.id,
          membershipId: f.owner.membership.id,
          organizationId: f.owner.membership.organizationId,
          origin: { kind: 'mcp', clientId: 'codex' },
        },
        idempotencyKey: `mistyped-tasks-path-${suffix}`,
        operations: [{
          itemId: 'setup', kind: 'request_setup',
          target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks', path: '/v1/taks' },
        }],
      });
      requireMutationResult(reissued);
      const again = reissued.outcomes[0]!.setupOperationId!;
      const response = await withConnectionNetwork(tasksOnly, async () =>
        postSetupForm(f.app, again, 'complete', await claimSetup(f.app, again), { credential }));
      return { again, response };
    };
    const kept = await mistyped('again', 'sk-second');
    assert.equal(kept.response.status, 422, 'a working key is replaced only by one whose check answers 2xx');
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-first');
    assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/tasks' }, 'the check that works stays');

    await demoteConnectionAccount(f.config, await currentAccount(f.config, f.tasks), attentionNow('key_rejected'));
    const saved = await mistyped('third', 'sk-third');
    assert.equal(saved.response.status, 422);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-third',
      'once the saved key stopped working, the person typed the key, so it is saved, unused beside its reason');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'path_not_found');
    assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/tasks' }, 'the check that works stays');
  } finally {
    f.close();
  }
});

// Defect caught: a mistyped checkPath an API answers 403, 405 or 5xx for replacing the read path the connection checks.
test('a link\'s read endpoint that does not answer 2xx is stored only while the connection checks no read path', async () => {
  const f = await claimedTasksSetup('setup-key-unproven-check', '/v1/me');
  const answers = (statuses: Record<string, number>) => (request: StubbedRequest) => {
    if (!issuedKey(request)) return new Response(null, { status: 401 });
    const status = statuses[new URL(request.url).pathname] ?? 404;
    return status === 200 ? Response.json({ tasks: [] }) : new Response(null, { status });
  };
  const checkOf = async () => {
    const { policy } = await currentAccount(f.config, f.tasks);
    return policy.kind === 'api' ? policy.checkRequest : undefined;
  };
  const relink = async (path: string, attempt = '') => {
    (f.service as unknown as { randomId: () => string }).randomId = () => `setup-key-unproven-check${path.replaceAll('/', '-')}${attempt}`;
    const reissued = await f.service.applyWorkspaceChanges({
      context: {
        userId: f.owner.user.id,
        membershipId: f.owner.membership.id,
        organizationId: f.owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: `relink${path}${attempt}`,
      operations: [{
        itemId: 'setup', kind: 'request_setup',
        target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks', path },
      }],
    });
    requireMutationResult(reissued);
    const again = reissued.outcomes[0]!.setupOperationId!;
    return { again, cookie: await claimSetup(f.app, again) };
  };
  try {
    // No read path yet: a 403 says the key lacks a scope there, and the path is still better than the bare prefix.
    await withConnectionNetwork(answers({ '/v1/me': 403 }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-first' }));
    assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/me' });
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'not_permitted');

    const proven = await relink('/v1/tasks');
    await withConnectionNetwork(answers({ '/v1/tasks': 200 }), async () =>
      postSetupForm(f.app, proven.again, 'complete', proven.cookie, { credential: 'sk-second' }));
    assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/tasks' }, 'a path that answers 2xx replaces the check');

    for (const [path, status] of [['/v1/tasks/new', 405], ['/v1/taks', 403], ['/v1/busy', 503]] as const) {
      const before = await storedSecret(f.settings, f.tasks);
      const working = await relink(path);
      const kept = await withConnectionNetwork(answers({ '/v1/tasks': 200, [path]: status }), async () =>
        postSetupForm(f.app, working.again, 'complete', working.cookie, { credential: `sk-kept-${status}` }));
      assert.equal(kept.status, 422, `${path}: a working key is replaced only by one whose check answers 2xx`);
      assert.equal(await storedSecret(f.settings, f.tasks), before);

      await demoteConnectionAccount(f.config, await currentAccount(f.config, f.tasks), attentionNow('key_rejected'));
      const link = await relink(path, '-demoted');
      const saved = await withConnectionNetwork(answers({ '/v1/tasks': 200, [path]: status }), async () =>
        postSetupForm(f.app, link.again, 'complete', link.cookie, { credential: `sk-${status}` }));
      assert.equal(saved.status, 422, path);
      assert.equal(await storedSecret(f.settings, f.tasks), `sk-${status}`, 'the person typed the key, so it is saved, unused');
      assert.deepEqual(await checkOf(), { method: 'GET', path: '/v1/tasks' }, `${path} (${status}) leaves the check that works`);
      const restored = await relink('/v1/tasks', `-restored-${status}`);
      await withConnectionNetwork(answers({ '/v1/tasks': 200 }), async () =>
        postSetupForm(f.app, restored.again, 'complete', restored.cookie, { credential: 'sk-second' }));
      assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
    }
  } finally {
    f.close();
  }
});

async function slackTasksSetup(suffix: string, wake: 'queued' | 'refused', options: { otherDrainHolds?: boolean } = {}) {
  const woken: SetupWakeRequest[] = [];
  const posted: string[] = [];
  const f = await tasksSetupStores(suffix, {
    wakeAgent: async (request) => {
      woken.push(request);
      return wake;
    },
    deliverReceipt: async (record) => {
      posted.push(formatManagementSetupReceipt(record.receipt));
      return { deliveryRef: 'slack:D1:1' };
    },
  }, options.otherDrainHolds ? drainHeldElsewhere : undefined);
  const result = await f.service.applyWorkspaceChanges({
    context: {
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      actingAgentId: f.agent.id,
      origin: {
        kind: 'slack', workspaceId: f.owner.user.slackTeamId, channelId: 'G1', threadTs: '100.000100',
        messageTs: '100.000200', conversationKind: 'mpim', agentId: f.agent.id, requestText: 'send me the Tasks setup link',
      },
    },
    idempotencyKey: `slack-setup-${suffix}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks' } }],
  });
  requireMutationResult(result);
  const [outcome] = result.outcomes;
  assert.equal(outcome?.disposition, 'setup_required', JSON.stringify(result));
  assert.match(outcome?.instruction ?? '', /you will continue as soon as they finish; do not ask them to message you/,
    'the Agent promises to carry on by itself');
  const setupId = outcome!.setupOperationId!;
  return { ...f, setupId, cookie: await claimSetup(f.app, setupId), woken, posted };
}

test('a key saved on the page wakes the Agent that asked from Slack, and the page says it is testing it', async () => {
  const f = await slackTasksSetup('setup-wake-key', 'queued');
  try {
    const saved = await withConnectionNetwork(() => Response.json({ tasks: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wake-123' }));
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal(f.woken.length, 1);
    const [request] = f.woken;
    assert.equal(request?.setupOperationId, f.setupId);
    assert.deepEqual([request?.workspaceId, request?.channelId, request?.threadTs], [f.owner.user.slackTeamId, 'G1', '100.000100']);
    assert.deepEqual([request?.wake.agentId, request?.wake.slackUserId, request?.wake.conversationKind],
      [f.agent.id, f.owner.user.slackUserId, 'mpim']);
    assert.match(request?.wake.note ?? '', /saved the key for Tasks on its setup page\. Chickpea checked it with one request, and the service accepted it\./);
    for (const secretOrId of ['sk-wake-123', f.setupId, f.agent.id, f.owner.user.slackUserId]) {
      assert.ok(!request?.wake.note.includes(secretOrId), `the note holds no ${secretOrId}`);
    }
    assert.equal(request?.notice, '✅ Tasks is now connected to Tasks helper.');
    assert.deepEqual(f.posted, [], 'no notice posts while the Agent continues');
    assert.equal((await f.management.getOutboxForOperation(f.setupId))?.deliveryRef, `wake:${f.setupId}`);
    const done = await (await f.app.request(`http://localhost${saved.headers.get('location')}`, {
      headers: { cookie: f.cookie },
    })).text();
    assert.match(done, /<h1>Key saved<\/h1><p>Tasks helper is testing it in Slack now\. You can close this window\.<\/p>/);
  } finally {
    f.close();
  }
});

/** The setup route's own drain finds nothing due, as when the state store's alarm drain already holds the receipt. */
function drainHeldElsewhere(management: SqliteManagementStore): SqliteManagementStore {
  return new Proxy(management, {
    get(target, property) {
      if (property === 'claimDueOutbox') return async () => [];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('the page says the Agent is testing the key while another drain still holds its wake', async () => {
  const f = await slackTasksSetup('setup-wake-held', 'queued', { otherDrainHolds: true });
  try {
    const saved = await withConnectionNetwork(() => Response.json({ tasks: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wake-held' }));
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.deepEqual([f.woken.length, f.posted.length], [0, 0], 'this drain left the receipt to the one holding it');
    assert.equal((await f.management.getOutboxForOperation(f.setupId))?.status, 'pending');
    const done = await (await f.app.request(`http://localhost${saved.headers.get('location')}`, {
      headers: { cookie: f.cookie },
    })).text();
    assert.match(done, /Tasks helper is testing it in Slack now\./);
  } finally {
    f.close();
  }
});

test('a setup whose wake cannot run posts its plain notice, and the page closes the loop itself', async () => {
  const f = await slackTasksSetup('setup-wake-refused', 'refused');
  try {
    const saved = await withConnectionNetwork(() => Response.json({ tasks: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wake-456' }));
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal(f.woken.length, 1);
    assert.match(f.woken[0]!.wake.note, /Chickpea checked it with one request, and the service accepted it\./);
    assert.deepEqual(f.posted, ['✅ Tasks is now connected to Tasks helper.']);
    const done = await (await f.app.request(`http://localhost${saved.headers.get('location')}`, {
      headers: { cookie: f.cookie },
    })).text();
    assert.match(done, /Chickpea checked it, and it works\. You can close this window\./);
    assert.doesNotMatch(done, /in Slack now/);
  } finally {
    f.close();
  }
});

// Review round 1: a setup link from Slack that saves a key unused woke no one, so the Agent never learned why.
test('a key a Slack setup link saves unused wakes the Agent that asked with the finding', async () => {
  const f = await slackTasksSetup('setup-wake-pending', 'queued');
  try {
    const page = await withConnectionNetwork(() => Response.json({ message: 'Invalid token' }, { status: 401 }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-wake-wrong' }));
    assert.equal(page.status, 422);
    assert.deepEqual(f.woken.map(({ setupOperationId }) => setupOperationId), [`${f.setupId}.pending`]);
    const [request] = f.woken;
    assert.deepEqual([request?.channelId, request?.threadTs, request?.wake.agentId], ['G1', '100.000100', f.agent.id]);
    assert.match(request!.wake.note, /gave a key for Tasks on its setup page\. Chickpea checked it with one request to api\.example\.com and got HTTP 401: .* Chickpea saved the key, but it is not in use until a check of it works\./);
    assert.match(request!.wake.note, /If the key itself is wrong, the setup page they have open takes another key\./);
    assert.equal(request!.notice, 'api.example.com didn\'t accept the key for Tasks. Chickpea saved it, but it isn\'t in use until it works.');
    assert.ok(!JSON.stringify(f.woken).includes('sk-wake-wrong'), 'the wake never holds the key');
    assert.deepEqual(f.posted, [], 'no receipt: the setup did not finish');
  } finally {
    f.close();
  }
});

// Review round 1: a connection that allows no read can't be checked, so its key waited unused for good.
test('a key for a connection that allows no read is used as typed, and the page says it could not be checked', async () => {
  const f = await claimedTasksSetup('setup-post-only');
  try {
    const current = await currentAccount(f.config, f.tasks);
    await f.config.putConnectionAccount({ ...current, policy: { ...TASKS_POLICY, allowedMethods: ['POST'] } }, current.revision);
    const saved = await withConnectionNetwork(() => Response.json({}), async (requests) => {
      const response = await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-post-only' });
      assert.deepEqual(requests, [], 'nothing could be sent');
      return response;
    });
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal(saved.headers.get('location'), `/setup/${f.setupId}?check=unchecked`);
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-post-only');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
    const done = await (await f.app.request(`http://localhost${saved.headers.get('location')}`)).text();
    assert.match(done, /<h1>Key saved<\/h1><p>This connection allows no reads, so Chickpea couldn&#39;t check the key\. Your Agent will use it on its next request\. You can close this window\.<\/p>/);
  } finally {
    f.close();
  }
});

test('a setup started over MCP wakes no Agent and posts its notice', async () => {
  const woken: SetupWakeRequest[] = [];
  const f = await tasksSetupStores('setup-wake-mcp', {
    wakeAgent: async (request) => {
      woken.push(request);
      return 'queued';
    },
  });
  try {
    const setupId = await requestConnectionSetup(f.service, f.owner, { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks' });
    const cookie = await claimSetup(f.app, setupId);
    const saved = await withConnectionNetwork(() => Response.json({ tasks: [] }), async () =>
      postSetupForm(f.app, setupId, 'complete', cookie, { credential: 'sk-wake-789' }));
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.deepEqual(woken, []);
    assert.equal((await f.management.getOutboxForOperation(setupId))?.deliveryRef, 'mcp:receipt');
  } finally {
    f.close();
  }
});

/** A Tasks API that answers 404 at its bare prefix whatever the key, as many APIs do, and lists tasks for `key`. */
function tasksApi(key: string) {
  return (request: StubbedRequest) => {
    if (new URL(request.url).pathname !== '/v1/tasks') return new Response(null, { status: 404 });
    return request.headers.get('authorization') === `Bearer ${key}`
      ? Response.json({ tasks: [] })
      : Response.json({ message: 'Invalid token' }, { status: 401 });
  };
}

/** Completes the setup with `credential` and returns the page's answer and every URL the check sent. */
async function completeTasksSetup(
  f: { app: Hono; setupId: string; cookie: string },
  credential: string,
): Promise<{ response: Response; sent: string[] }> {
  return withConnectionNetwork(tasksApi(credential), async (requests) => ({
    response: await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential }),
    sent: requests.map(({ method, url }) => `${method} ${url}`),
  }));
}

test('both doors take a check path on an API connection setup only', () => {
  const setup = (target: Record<string, string>) => ({
    idempotencyKey: 'setup-path',
    operations: [{ itemId: 'setup', kind: 'request_setup', target: { agentId: 'agent_tasks', ...target } }],
  });
  const api = setup({ kind: 'api_connection', connectionId: 'tasks', path: '/v1/tasks' });
  const mcp = setup({ kind: 'mcp_connection', connectionId: 'linear', path: '/v1/tasks' });
  assert.ok(v.safeParse(applyWorkspaceChangesValibotSchema, api).success);
  assert.equal(v.safeParse(applyWorkspaceChangesValibotSchema, mcp).success, false);
  const bare = setup({ kind: 'api_connection', connectionId: 'tasks', path: 'v1/tasks' });
  assert.equal(v.safeParse(applyWorkspaceChangesValibotSchema, bare).success, false);
});

test('a setup link issued with a read endpoint checks the key there, not at the bare prefix', async () => {
  const f = await claimedTasksSetup('setup-check-path', '/v1/tasks');
  try {
    assert.equal((await f.management.getSetup(f.setupId))?.target.checkPath, '/v1/tasks');
    const { response, sent } = await completeTasksSetup(f, 'sk-right');
    assert.deepEqual(sent, ['GET https://api.example.com/v1/tasks']);
    assert.equal(response.status, 303, await response.clone().text());
    assert.equal(response.headers.get('location'), `/setup/${f.setupId}`, 'the check found the key works');
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-right');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
  } finally {
    f.close();
  }
});

test('a setup link that wakes no Agent says to test the connection only after the person finishes it', async () => {
  const f = await tasksSetupStores('setup-mcp-test-after');
  try {
    const result = await f.service.applyWorkspaceChanges({
      context: {
        userId: f.owner.user.id,
        membershipId: f.owner.membership.id,
        organizationId: f.owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'setup-mcp-test-after',
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks' } }],
    });
    requireMutationResult(result);
    const [outcome] = result.outcomes;
    assert.equal(outcome?.disposition, 'setup_required', JSON.stringify(result));
    assert.ok(outcome?.setupUrl);
    assert.equal(outcome?.instruction,
      'Give the person this link. Test the connection only after they finish it: get_operation with this setupOperationId reports status completed.');
  } finally {
    f.close();
  }
});

test('request_setup refuses a check path outside the connection and issues no link', async () => {
  for (const [index, path] of ['/v2/tasks', '/v10', '/v1/../admin'].entries()) {
    const f = await tasksSetupStores(`setup-check-path-outside-${index}`);
    try {
      const result = await f.service.applyWorkspaceChanges({
        context: {
          userId: f.owner.user.id,
          membershipId: f.owner.membership.id,
          organizationId: f.owner.membership.organizationId,
          origin: { kind: 'mcp', clientId: 'codex' },
        },
        idempotencyKey: 'setup-outside',
        operations: [{
          itemId: 'setup',
          kind: 'request_setup',
          target: { kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks', path },
        }],
      });
      requireMutationResult(result);
      const [outcome] = result.outcomes;
      assert.deepEqual([outcome?.disposition, outcome?.code, outcome?.instruction, outcome?.setupUrl], [
        'failed',
        'invalid_request',
        'path must be inside the connection on its first host: https://api.example.com/v1.',
        undefined,
      ], path);
      assert.equal(await f.management.getSetup(`setup_setup-check-path-outside-${index}`), undefined);
    } finally {
      f.close();
    }
  }
});

test('a setup record without a check path still renders and checks the first prefix', async () => {
  const f = await claimedTasksSetup('setup-check-path-absent');
  try {
    const record = await f.management.getSetup(f.setupId);
    assert.ok(record);
    assert.equal('checkPath' in record.target, false, 'stored as records were before the field existed');
    const page = await f.app.request(`http://localhost/setup/${f.setupId}`, { headers: { cookie: f.cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<dt>Key sent only to<\/dt><dd>https:\/\/api\.example\.com\/v1<\/dd>/);
    const { response, sent } = await completeTasksSetup(f, 'sk-right');
    assert.deepEqual(sent, ['GET https://api.example.com/v1']);
    assert.equal(response.status, 422, 'the first prefix answers 404, so the key waits unused');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'path_not_found');
  } finally {
    f.close();
  }
});

test('a connection edited after its link was issued refuses the link and sends the key nowhere', async () => {
  const f = await claimedTasksSetup('setup-check-path-edited', '/v1/tasks');
  try {
    const current = await currentAccount(f.config, f.tasks);
    await f.config.putConnectionAccount({ ...current, policy: { ...TASKS_POLICY, pathPrefixes: ['/v2'] } }, current.revision);
    const { response, sent } = await completeTasksSetup(f, 'sk-right');
    assert.deepEqual(sent, [], 'neither the stale path nor the new prefix got the key');
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'target_changed');
    assert.equal(await storedSecret(f.settings, f.tasks), undefined);
  } finally {
    f.close();
  }
});

test('a stored check path outside the connection as it is now is never sent; the first prefix is checked', async () => {
  const f = await tasksSetupStores('setup-check-path-stale');
  try {
    const issued = await f.management.getSetup(await requestConnectionSetup(f.service, f.owner, {
      kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks', path: '/v1/tasks',
    }));
    assert.ok(issued);
    // The edit fence keeps an issued path inside its connection, so only a record written another way holds one outside it.
    const stale = await f.management.putSetup({
      record: {
        ...issued,
        setupOperationId: `${issued.setupOperationId}_stale`,
        target: { ...issued.target, checkPath: '/v2/tasks' },
      },
    });
    const setup = { app: f.app, setupId: stale.setupOperationId, cookie: await claimSetup(f.app, stale.setupOperationId) };
    const { response, sent } = await completeTasksSetup(setup, 'sk-right');
    assert.deepEqual(sent, ['GET https://api.example.com/v1']);
    assert.equal(response.status, 422, 'the first prefix answers 404, so the key waits unused');
    assert.equal(await pendingKeyCode(f.config, f.tasks), 'path_not_found');
  } finally {
    f.close();
  }
});

test('a check path that holds the typed key is never sent; the first prefix is checked', async () => {
  const f = await claimedTasksSetup('setup-check-path-key', '/v1/tasks?token=sk-typed');
  try {
    const { response, sent } = await completeTasksSetup(f, 'sk-typed');
    assert.deepEqual(sent, ['GET https://api.example.com/v1']);
    assert.equal(response.status, 422, 'the first prefix answers 404, so the key waits unused');
    const { policy } = await currentAccount(f.config, f.tasks);
    assert.equal(policy.kind === 'api' ? policy.checkRequest : undefined, undefined, 'a path holding the key is never stored');
  } finally {
    f.close();
  }
});

test('an MCP header setup stores one credential and records the tools the server offers', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-header-setup' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_tracker',
      name: 'Tracker',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Search the tracker.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const tracker = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'tracker',
      label: 'Tracker',
      policy: {
        kind: 'mcp',
        url: 'https://mcp.tracker.example/mcp',
        transport: 'streamable-http',
        authMode: 'none',
        headerNames: ['X-Api-Key'],
        credentialHeaderName: 'X-Api-Key',
        credentialValuePrefix: 'Token ',
        discoveredTools: [{ name: 'search' }],
        allowedTools: ['search'],
      },
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_header_setup', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'tracker',
    });
    assert.deepEqual((await management.getSetup(setupId))?.target.formFields, ['header:X-Api-Key']);
    const requestHeaders: Array<Record<string, string>> = [];
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      discoverMcp: async (input) => {
        requestHeaders.push(input.headers ?? {});
        // A listing writer: discovery keeps the granted tools wherever a large server lists them (listing-writers-keep-grant.test.ts).
        assert.deepEqual(input.grantedTools, ['search']);
        return listedWithMore([{ name: 'search' }, { name: 'delete_everything' }]);
      },
      identifyMcp: async () => ({ workspaceName: 'Tracker team' }),
    });
    const cookie = await claimSetup(app, setupId);
    const completed = await postSetupForm(app, setupId, 'complete', cookie, { 'header:X-Api-Key': 'abc123' });
    assert.equal(completed.status, 303, await completed.clone().text());

    assert.deepEqual(requestHeaders, [{ 'X-Api-Key': 'Token abc123' }]);
    assert.equal(await storedSecret(settings, tracker), 'abc123');
    const ready = await currentAccount(config, tracker);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.identity?.workspaceName, 'Tracker team');
    assert.ok(ready.policy.kind === 'mcp');
    assert.deepEqual(ready.policy.discoveredTools.map(({ name }) => name), ['search', 'delete_everything']);
    assert.deepEqual(ready.policy.allowedTools, ['search'], 'discovery never widens the granted tools');
    assert.deepEqual(ready.policy.toolsListed, { at: START, total: 70, more: true }, 'the key page records what the listing learned');
    assert.equal(receiptAccountLabel(await management.getSetup(setupId)), 'Tracker team');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('a saved optional MCP key, such as Exa\'s, is replaced on the key page in the same secret slot', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-optional-key-replace' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_research', name: 'Research', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Search the web.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    // An optional key's account is ready from the start, as Exa used without a key is.
    const { account: exa } = await new ConnectionAccountService({ config, settings }).createForAgent({
      principal: browserPrincipal(owner),
      agentId: agent.id,
      workspaceId: owner.user.slackTeamId,
      ownerKind: 'team',
      allowedCapabilities: [],
      providerId: 'exa',
      label: 'Exa',
      policy: {
        kind: 'mcp', url: 'https://mcp.exa.ai/mcp', transport: 'streamable-http', authMode: 'none',
        headerNames: ['x-api-key'], credentialHeaderName: 'x-api-key', credentialOptional: true,
        discoveredTools: [{ name: 'web_search_exa' }], allowedTools: ['web_search_exa'], presetId: 'exa',
      },
    });
    await saveConnectionAccountSecret(exa.secretRefId, 'old-exa-key', undefined, settings);
    const service = new WorkspaceManagementService({
      identity, config, management, settings, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_optional_key', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'exa',
    });
    const requestHeaders: Array<Record<string, string>> = [];
    const app = createManagementSetupRoutes({
      management, config, settings, identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      discoverMcp: async (input) => {
        requestHeaders.push(input.headers ?? {});
        return listedTools([{ name: 'web_search_exa' }]);
      },
      identifyMcp: async () => undefined,
    });
    const cookie = await claimSetup(app, setupId);
    const completed = await postSetupForm(app, setupId, 'complete', cookie, { 'header:x-api-key': 'new-exa-key' });
    assert.equal(completed.status, 303, await completed.clone().text());

    assert.deepEqual(requestHeaders, [{ 'x-api-key': 'new-exa-key' }], 'the new key is checked against the server');
    assert.equal(await storedSecret(settings, exa), 'new-exa-key');
    const ready = await currentAccount(config, exa);
    assert.equal(ready.lifecycle, 'ready');
    assert.ok(ready.policy.kind === 'mcp');
    assert.equal(ready.policy.credentialOptional, true, 'the key stays optional');
    assert.deepEqual(ready.policy.allowedTools, ['web_search_exa']);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an optional-key MCP connection that needs attention, its key gone, is ready again from the key page', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-optional-key-attention' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_research', name: 'Research', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Search the web.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const { account: created } = await new ConnectionAccountService({ config, settings }).createForAgent({
      principal: browserPrincipal(owner),
      agentId: agent.id,
      workspaceId: owner.user.slackTeamId,
      ownerKind: 'team',
      allowedCapabilities: [],
      providerId: 'search',
      label: 'Search',
      policy: {
        kind: 'mcp', url: 'https://mcp.search.example/mcp', transport: 'streamable-http', authMode: 'none',
        headerNames: ['x-api-key'], credentialHeaderName: 'x-api-key', credentialOptional: true,
        discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      },
    });
    // A removal that failed after retiring the key and before revoking the account leaves it so.
    const search = await config.putConnectionAccount({ ...created, lifecycle: 'needs_attention' }, created.revision);
    const service = new WorkspaceManagementService({
      identity, config, management, settings, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_optional_attention', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'search',
    });
    const app = createManagementSetupRoutes({
      management, config, settings, identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      discoverMcp: async () => listedTools([{ name: 'search' }]),
      identifyMcp: async () => undefined,
    });
    const cookie = await claimSetup(app, setupId);
    const completed = await postSetupForm(app, setupId, 'complete', cookie, { 'header:x-api-key': 'new-search-key' });
    assert.equal(completed.status, 303, await completed.clone().text());

    assert.equal(await storedSecret(settings, search), 'new-search-key');
    const ready = await currentAccount(config, search);
    assert.equal(ready.lifecycle, 'ready');
    assert.ok(ready.policy.kind === 'mcp');
    assert.equal(ready.policy.credentialOptional, true, 'the key stays optional');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an MCP header setup the server rejects names the host and keeps the key unused', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-header-rejected' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_tracker', name: 'Tracker', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Search the tracker.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const tracker = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'tracker',
      label: 'Tracker',
      policy: {
        kind: 'mcp', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http', authMode: 'none',
        headerNames: ['X-Api-Key'], credentialHeaderName: 'X-Api-Key', credentialValuePrefix: 'Token ',
        discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      },
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_header_rejected', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'tracker',
    });
    const app = createManagementSetupRoutes({
      management, config, settings, identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      discoverMcp: async () => { throw Object.assign(new Error('Unauthorized'), { code: 401 }); },
    });
    const cookie = await claimSetup(app, setupId);
    const rejected = await postSetupForm(app, setupId, 'complete', cookie, { 'header:X-Api-Key': 'wrong-key-123' });
    assert.equal(rejected.status, 422);
    const html = await rejected.text();
    assert.match(html, /Chickpea saved this key, but it isn&#39;t in use yet\. mcp\.tracker\.example rejected this key/);
    assert.doesNotMatch(html, /wrong-key-123/);
    assert.equal(await storedSecret(settings, tracker), 'wrong-key-123');
    assert.equal((await currentAccount(config, tracker)).lifecycle, 'pending');
    assert.equal(await pendingKeyCode(config, tracker), 'key_rejected');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

/** A key setup for a bearer MCP server, claimed, whose discovery runs against `server`. */
async function trackerKeySetup(suffix: string, server: typeof fetch) {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const agent = await config.createAgent({
    id: 'agent_tracker', name: 'Tracker', creatorMembershipId: owner.membership.id,
    editPolicy: 'creator_and_admins', instructions: 'Search the tracker.', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const tracker = await seedConnection({ config, settings }, owner, agent.id, {
    providerId: 'tracker',
    label: 'Tracker',
    policy: {
      kind: 'mcp', url: 'https://mcp.tracker.example/mcp?team=ops', transport: 'streamable-http', authMode: 'bearer',
      headerNames: [], discoveredTools: [], allowedTools: [],
    },
  });
  const service = new WorkspaceManagementService({
    identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
    randomId: () => suffix.replaceAll('-', '_'), randomCapability: () => CAPABILITY,
  });
  const setupId = await requestConnectionSetup(service, owner, {
    kind: 'mcp_connection', agentId: agent.id, connectionId: 'tracker',
  });
  const app = createManagementSetupRoutes({
    management, config, settings, identity,
    now: () => START,
    authenticatePrincipal: async () => browserPrincipal(owner),
    deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
    discoverMcp: (input) => discoverMcpTools(input, undefined, () => server),
    identifyMcp: async () => undefined,
  });
  const cookie = await claimSetup(app, setupId);
  return {
    app, setupId, cookie, config, management, settings, tracker,
    close() {
      identity.close();
      config.close();
      management.close();
      settings.close();
    },
  };
}

/** An MCP server that answers every JSON-RPC request with `response`. */
function mcpServerAnswering(response: () => Response): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await request.json() as { id?: number };
    return rpc.id === undefined ? new Response(null, { status: 202 }) : response();
  };
}

/** The setup page's error line, as text. */
function setupErrorLine(html: string): string {
  const line = /<p class="error">([^<]*)<\/p>/.exec(html)?.[1];
  assert.ok(line !== undefined, html);
  return line.replaceAll('&#39;', '\'').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

test('the MCP key page shows the one origin the key is sent to', async () => {
  const f = await trackerKeySetup('mcp-key-destination', mcpServerAnswering(() => new Response(null, { status: 500 })));
  try {
    const page = await f.app.request(`http://localhost/setup/${f.setupId}`, { headers: { cookie: f.cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<dt>Key sent only to<\/dt><dd>https:\/\/mcp\.tracker\.example<\/dd>/);
    assert.doesNotMatch(html, /team=ops/, 'the server URL\'s query never shows');
    assert.match(html, /<label>Bearer token<input type="password" name="bearerToken"/);
  } finally {
    f.close();
  }
});

test('an MCP server that wants a sign-in says so on the key page, stores why, and keeps the key unused', async () => {
  const f = await trackerKeySetup('mcp-key-needs-sign-in', mcpServerAnswering(() => Response.json(
    { error: 'invalid_token', error_description: 'Missing or invalid access token' },
    {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="OAuth", resource_metadata="https://mcp.tracker.example/.well-known/oauth-protected-resource/mcp"' },
    },
  )));
  try {
    const refused = await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { bearerToken: 'pat-tracker-123456' });
    assert.equal(refused.status, 422);
    const html = await refused.text();
    assert.equal(setupErrorLine(html),
      `${SAVED_NOT_IN_USE} mcp.tracker.example asked for a sign-in and didn't accept this key. ` +
      'If this service also takes keys, check that you copied the whole key. ' +
      'Otherwise, ask the Agent or coding agent that sent this link to set it up with a sign-in instead.');
    assert.doesNotMatch(setupErrorLine(html), /401|needs_sign_in|invalid_token|resource_metadata/);
    assert.match(html, /<dt>Key sent only to<\/dt><dd>https:\/\/mcp\.tracker\.example<\/dd>/, 'the failure page still says where the key goes');
    assert.doesNotMatch(html, /pat-tracker-123456/);
    assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'needs_sign_in');
    assert.equal(await storedSecret(f.settings, f.tracker), 'pat-tracker-123456');
    assert.equal((await currentAccount(f.config, f.tracker)).lifecycle, 'pending');
  } finally {
    f.close();
  }
});

test('an MCP key check that fails for any other reason shows its own sentence and stores its code', async () => {
  const cases: Array<[() => Response, string, string]> = [
    [() => Response.json({ error: 'Too Many Requests' }, { status: 429, headers: { 'retry-after': '30' } }), 'rate_limited',
      'mcp.tracker.example is limiting requests right now, so Chickpea couldn\'t finish its check. Wait a minute, then try again.'],
    [() => Response.json({ error: 'insufficient_scope' }, {
      status: 403, headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="tools:read"' },
    }), 'not_permitted',
    // A typed key's reason reads no scope from the server: a challenge can echo the key there.
    'mcp.tracker.example refused this key\'s request. The key may be missing a permission. Give the key the access this connection needs, or create one that has it, then try again.'],
    [() => new Response('Not Found', { status: 404 }), 'path_not_found',
      'mcp.tracker.example has no MCP server at this address. Ask the Agent or coding agent that sent this link to check the address.'],
    [() => new Response('<html>Tracker</html>', { headers: { 'content-type': 'text/html' } }), 'not_mcp',
      'mcp.tracker.example answered, but not as an MCP server. Ask the Agent or coding agent that sent this link to check that this is the service\'s MCP address.'],
    [() => Response.json({ error: 'Bad Gateway' }, { status: 502 }), 'server_error',
      'mcp.tracker.example had an error on its side, so Chickpea couldn\'t finish its check. Try again in a few minutes.'],
  ];
  for (const [response, code, sentence] of cases) {
    const f = await trackerKeySetup(`mcp-key-${code.replaceAll('_', '-')}`, mcpServerAnswering(response));
    try {
      const refused = await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { bearerToken: 'tracker-token-123' });
      assert.equal(refused.status, 422, code);
      assert.equal(setupErrorLine(await refused.text()), `${SAVED_NOT_IN_USE} ${sentence}`);
      assert.equal((await f.management.getSetup(f.setupId))?.failureCode, code);
      assert.equal(await storedSecret(f.settings, f.tracker), 'tracker-token-123');
      assert.equal(await pendingKeyCode(f.config, f.tracker), code);
    } finally {
      f.close();
    }
  }
});

test('an MCP OAuth setup signs in to its connection account and marks it ready', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-oauth-setup' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId,
      teamId: owner.user.slackTeamId,
      transportMode: 'gateway',
      appId: 'A_SETUP',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_setup',
    });
    const agent = await config.createAgent({
      id: 'agent_linear',
      name: 'Linear helper',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Triage issues.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const linear = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'linear', label: 'Linear', policy: LINEAR_POLICY,
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_oauth_setup', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'linear',
    });
    const starts: StartMcpOAuthInput[] = [];
    const provider = fakeMcpOAuthProvider('dcr');
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      startMcpOAuth: (input, dependencies) => {
        starts.push(input);
        return startMcpOAuthAuthorization(input, { ...dependencies, fetchFn: provider.fetchFn });
      },
      completeMcpOAuth: (input, dependencies) =>
        completeMcpOAuthAuthorization(input, { ...dependencies, fetchFn: provider.fetchFn }),
      discoverMcp: async (input) => {
        assert.equal(input.headers?.Authorization, 'Bearer linear-access');
        // A listing writer passes the grant, here none yet (listing-writers-keep-grant.test.ts).
        assert.deepEqual(input.grantedTools, []);
        return listedWithMore([{ name: 'list_issues' }]);
      },
      identifyMcp: async () => ({ workspaceName: 'Acme' }),
    });
    const cookie = await claimSetup(app, setupId);
    const authorizationUrl = await providerDeparture(
      await postSetupForm(app, setupId, 'authorize', cookie, {}),
    );
    assert.equal(authorizationUrl.origin, FAKE_AUTH_SERVER);
    assert.equal(authorizationUrl.searchParams.get('redirect_uri'), 'http://localhost/oauth/callback');
    assert.deepEqual(provider.registeredRedirects, [['http://localhost/oauth/callback']]);
    const pending = await currentAccount(config, linear);
    assert.ok(pending.policy.kind === 'mcp' && pending.policy.oauthAttemptId);
    assert.deepEqual(starts.map(({ ref, accountRevision, oauthAttemptId, callbackUrl, setupOperationId }) => ({
      ref, accountRevision, oauthAttemptId, callbackUrl, setupOperationId,
    })), [{
      ref: connectionAccountOAuthRef(linear.id),
      accountRevision: pending.revision,
      oauthAttemptId: pending.policy.oauthAttemptId,
      callbackUrl: 'http://localhost/oauth/callback',
      setupOperationId: setupId,
    }]);

    const state = authorizationUrl.searchParams.get('state')!;
    const callback = await app.request(
      `http://localhost/oauth/callback?state=${encodeURIComponent(state)}&code=provider-code`,
      { headers: { cookie } },
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(callback.headers.get('location'), `/setup/${setupId}`);
    assert.deepEqual(provider.exchanges, [{
      clientId: 'registered-client',
      redirectUri: 'http://localhost/oauth/callback',
    }]);
    const ready = await currentAccount(config, linear);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.identity?.workspaceName, 'Acme');
    assert.ok(ready.policy.kind === 'mcp');
    assert.deepEqual(ready.policy.allowedTools, ['list_issues']);
    assert.deepEqual(ready.policy.toolsListed, { at: START, total: 70, more: true }, 'the sign-in records what the listing learned');
    assert.equal((await management.getSetup(setupId))?.status, 'completed');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an MCP OAuth sign-in cancelled at the provider offers Continue again without mentioning secret fields', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-oauth-cancelled' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.ensureWorkspaceInstallation({ workspaceId: owner.user.slackTeamId, transportMode: 'direct' });
    const agent = await config.createAgent({
      id: 'agent_linear', name: 'Linear helper', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Triage issues.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'linear', label: 'Linear', policy: LINEAR_POLICY,
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_oauth_cancelled', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'linear',
    });
    const provider = fakeMcpOAuthProvider('dcr');
    const app = createManagementSetupRoutes({
      management, config, settings, identity, now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      startMcpOAuth: (input, dependencies) =>
        startMcpOAuthAuthorization(input, { ...dependencies, fetchFn: provider.fetchFn }),
    });
    const cookie = await claimSetup(app, setupId);
    const authorizationUrl = await providerDeparture(
      await postSetupForm(app, setupId, 'authorize', cookie, {}),
    );

    const callback = await app.request(
      `http://localhost/oauth/callback?state=${encodeURIComponent(authorizationUrl.searchParams.get('state')!)}&error=access_denied`,
      { headers: { cookie } },
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(callback.headers.get('location'), `/setup/${setupId}?status=cancelled`);
    const page = await app.request(`http://localhost/setup/${setupId}?status=cancelled`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<p class="error">Setup did not complete\. Try again\.<\/p>/);
    assert.doesNotMatch(html, /Secret fields/);
    assert.match(html, new RegExp(`<form method="post" action="/setup/${setupId}/authorize"`));
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an MCP OAuth setup link completes for an account stored with a bare-origin URL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-setup-bare-origin-'));
  const configPath = join(directory, 'config.db');
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-bare-origin' });
  const config = new SqliteConfigStore(configPath, agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId, teamId: owner.user.slackTeamId, transportMode: 'gateway',
      appId: 'A_SETUP', botUserId: 'U_BOT', gatewayBindingId: 'binding_setup',
    });
    const agent = await config.createAgent({
      id: 'agent_logs', name: 'Logs helper', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Search logs.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const logs = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'logs', label: 'Logs', policy: { ...LINEAR_POLICY, url: 'https://mcp.logs.example' },
    });
    // Stores now write the canonical URL, so restore the raw form an earlier version saved.
    const earlier = new DatabaseSync(configPath);
    earlier.prepare("UPDATE config_connection_accounts SET policy_json = json_set(policy_json, '$.url', ?) WHERE id = ?")
      .run('https://mcp.logs.example', logs.id);
    earlier.close();
    const stored = await currentAccount(config, logs);
    assert.equal(stored.policy.kind === 'mcp' ? stored.policy.url : undefined, 'https://mcp.logs.example');

    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_bare_origin_setup', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'logs',
    });
    const starts: StartMcpOAuthInput[] = [];
    const app = createManagementSetupRoutes({
      management, config, settings, identity, now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      startMcpOAuth: async (input) => {
        starts.push(input);
        return { authorizationUrl: new URL('https://auth.logs.example/authorize'), state: 'state' };
      },
      completeMcpOAuth: async () => {
        const [start] = starts;
        assert.ok(start);
        return {
          ref: start.ref,
          ...(start.accountRevision !== undefined ? { accountRevision: start.accountRevision } : {}),
          ...(start.oauthAttemptId ? { oauthAttemptId: start.oauthAttemptId } : {}),
          ...(start.authorizationAuthority ? { authorizationAuthority: start.authorizationAuthority } : {}),
        };
      },
      resolveMcpOAuthToken: async () => 'logs-access-token',
      discoverMcp: async () => listedTools([{ name: 'search_logs' }]),
      identifyMcp: async () => undefined,
    });
    const cookie = await claimSetup(app, setupId);
    const started = await postSetupForm(app, setupId, 'authorize', cookie, {});
    assert.equal((await providerDeparture(started)).href, 'https://auth.logs.example/authorize');

    const state = Buffer.from(JSON.stringify({ a: logs.id, c: 'account', n: 'nonce' })).toString('base64url');
    const callback = await app.request(
      `http://localhost/setup/${setupId}/oauth/mcp/callback?state=${state}&code=accepted`,
      { headers: { cookie } },
    );
    assert.equal(callback.headers.get('location'), `/setup/${setupId}`, await callback.clone().text());
    assert.equal((await management.getSetup(setupId))?.status, 'completed');
    const ready = await currentAccount(config, logs);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.policy.kind === 'mcp' ? ready.policy.url : undefined, 'https://mcp.logs.example/');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an API OAuth setup stores its client on the connection account and marks it ready', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'api-oauth-setup' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const originalFetch = globalThis.fetch;
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId,
      teamId: owner.user.slackTeamId,
      transportMode: 'gateway',
      appId: 'A_SETUP',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_setup',
    });
    const agent = await config.createAgent({
      id: 'agent_inbox',
      name: 'Inbox',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      instructions: 'Read mail.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const scope = GOOGLE_WORKSPACE_SCOPE_OPTIONS.gmail.read;
    const gmail = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'gmail',
      label: 'Gmail',
      policy: {
        kind: 'api',
        ...googleWorkspaceApiPolicy([scope]),
        authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: [scope],
      },
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'api_oauth_setup', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'api_connection', agentId: agent.id, connectionId: 'gmail',
    });
    assert.equal((await management.getSetup(setupId))?.action, 'api_oauth');
    const app = createManagementSetupRoutes({
      management,
      config,
      settings,
      identity,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
    });
    const cookie = await claimSetup(app, setupId);
    const incomplete = await postSetupForm(app, setupId, 'authorize', cookie, {
      clientId: 'client-id.apps.googleusercontent.com',
      clientSecret: '',
    });
    assert.equal(incomplete.status, 422);
    assert.match(await incomplete.text(), /Setup did not complete\. Secret fields were cleared; follow the steps and try again\./);

    const authorization = await providerDeparture(await postSetupForm(app, setupId, 'authorize', cookie, {
      clientId: 'client-id.apps.googleusercontent.com',
      clientSecret: 'client-secret',
    }));
    assert.equal(authorization.origin, 'https://accounts.google.com');
    assert.equal(authorization.searchParams.get('client_id'), 'client-id.apps.googleusercontent.com');
    // An Agent edit while the person signs in leaves the link working.
    await editAgentElsewhere(config, agent.id);

    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'google-access', refresh_token: 'google-refresh', token_type: 'Bearer', expires_in: 3600 });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return Response.json({ email: 'ops@example.com' });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const callback = await app.request(
      `http://localhost/setup/${setupId}/oauth/api/callback?state=${encodeURIComponent(authorization.searchParams.get('state')!)}&code=accepted`,
      { headers: { cookie } },
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(callback.headers.get('location'), `/setup/${setupId}`);
    const ready = await currentAccount(config, gmail);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.identity?.accountName, 'ops@example.com');
    assert.equal(receiptAccountLabel(await management.getSetup(setupId)), 'ops@example.com');
  } finally {
    globalThis.fetch = originalFetch;
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an older provider setup link cannot overwrite a newer rotation', async () => {
  let sequence = 0;
  let capability = 0;
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'provider-stale-link' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: owner.user.slackTeamId,
      transportMode: 'direct',
    });
    await saveProviderApiKey('openai', 'sk-initial', undefined, settings, usage);
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      providerCredentialSource: async (id) => (await describeProviderKeySources(undefined, settings))[id],
      providerCredentialRevision: async (id) => (await storedCredentialMetadata(id, settings))?.version ?? 0,
      now: () => START,
      randomId: () => `stale_provider_${++sequence}`,
      randomCapability: () => String(++capability).padStart(43, 'p'),
    });
    const context = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'codex' },
    };
    const issue = async (key: string) => {
      const issued = await service.applyWorkspaceChanges({
        context,
        idempotencyKey: key,
        operations: [{
          itemId: 'openai', kind: 'request_setup',
          target: { kind: 'provider_credential', providerId: 'openai' },
        }],
      });
      requireMutationResult(issued);
      return issued;
    };
    const older = await issue('older-provider-link');
    const newer = await issue('newer-provider-link');
    const app = createManagementSetupRoutes({
      management, config, settings, usage, identity,
      authenticatePrincipal: async () => browserPrincipal(owner),
      now: () => START,
      validateProviderKey: async () => [],
      deliverReceipt: async () => ({ deliveryRef: 'slack:U1:provider' }),
    });
    const complete = async (result: typeof newer, apiKey: string) => {
      const outcome = result.outcomes[0]!;
      const token = new URL(outcome.setupUrl!).hash.slice('#setup='.length);
      const exchanged = await app.request(`http://localhost/setup/${outcome.setupOperationId}/exchange`, {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ capability: token }),
      });
      return app.request(`http://localhost/setup/${outcome.setupOperationId}/complete`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          cookie: exchanged.headers.get('set-cookie')!,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ apiKey }).toString(),
      });
    };
    assert.equal((await complete(newer, 'sk-newer')).status, 303);
    assert.equal((await complete(older, 'sk-older')).status, 422);
    assert.equal((await resolveProviderApiKey('openai', undefined, settings)).apiKey, 'sk-newer');
    assert.equal(
      await config.getWorkspaceModelRole(owner.user.slackTeamId, 'image'),
      undefined,
    );
  } finally {
    identity.close(); config.close(); management.close(); settings.close(); usage.close();
  }
});

test('invalid replacement input is cleared while the prior provider credential stays active', async () => {
  let sequence = 0;
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'provider-invalid' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  try {
    await settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, 'sk-prior-active');
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      setupBaseUrl: 'http://localhost',
      providerCredentialSource: async () => 'stored',
      now: () => START,
      randomId: () => `invalid_${++sequence}`,
      randomCapability: () => 'i'.repeat(43),
    });
    const context = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'codex' },
    };
    const issued = await service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'invalid_replace',
      operations: [{
        itemId: 'openai', kind: 'request_setup',
        target: { kind: 'provider_credential', providerId: 'openai' },
      }],
    });
    requireMutationResult(issued);
    const setupId = issued.outcomes[0]!.setupOperationId!;
    const app = createManagementSetupRoutes({
      management, config, settings, usage, identity,
      authenticatePrincipal: async () => browserPrincipal(owner),
      now: () => START,
      randomCapability: () => 'j'.repeat(43),
      validateProviderKey: async () => { throw new Error('provider rejected'); },
      deliverReceipt: async () => { throw new Error('must not deliver'); },
    });
    const exchange = await app.request(`http://localhost/setup/${setupId}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'i'.repeat(43) }),
    });
    const cookie = exchange.headers.get('set-cookie')!;
    const rejectedValue = 'sk-rejected-browser-value';
    const response = await app.request(`http://localhost/setup/${setupId}/complete`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost', cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ apiKey: rejectedValue }).toString(),
    });
    assert.equal(response.status, 422);
    const html = await response.text();
    assert.doesNotMatch(html, new RegExp(rejectedValue));
    assert.equal((await resolveProviderApiKey('openai', undefined, settings)).apiKey, 'sk-prior-active');
    assert.equal((await management.getSetup(setupId))?.status, 'failed');
    assert.equal(await management.getOutboxForOperation(setupId), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
    usage.close();
  }
});

/** An edit that leaves every connection alone, as `update_agent` fixing a Slack handle does. */
async function editAgentElsewhere(config: SqliteConfigStore, agentId: string): Promise<void> {
  const agent = await config.getAgent(agentId);
  await config.updateAgent(agentId, { description: 'Tracks the team\'s tasks.' }, agent.revision);
}

test('an MCP key link still saves after an unrelated Agent edit', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'mcp-pin-agent-edit' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_tracker', name: 'Tracker', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Search the tracker.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const tracker = await seedConnection({ config, settings }, owner, agent.id, {
      providerId: 'tracker',
      label: 'Tracker',
      policy: {
        kind: 'mcp',
        url: 'https://mcp.tracker.example/mcp',
        transport: 'streamable-http',
        authMode: 'bearer',
        headerNames: [],
        discoveredTools: [{ name: 'search' }],
        allowedTools: ['search'],
      },
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'mcp_pin_agent_edit', randomCapability: () => CAPABILITY,
    });
    const setupId = await requestConnectionSetup(service, owner, {
      kind: 'mcp_connection', agentId: agent.id, connectionId: 'tracker',
    });
    const app = createManagementSetupRoutes({
      management, config, settings, identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      discoverMcp: async () => listedTools([{ name: 'search' }]),
      identifyMcp: async () => undefined,
    });
    const cookie = await claimSetup(app, setupId);
    await editAgentElsewhere(config, agent.id);

    const saved = await postSetupForm(app, setupId, 'complete', cookie, { bearerToken: 'tracker-token' });
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal(await storedSecret(settings, tracker), 'tracker-token');
    assert.equal((await currentAccount(config, tracker)).lifecycle, 'ready');
    assert.equal((await management.getSetup(setupId))?.status, 'completed');
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});

test('an API key link still saves after an unrelated Agent edit', async () => {
  const f = await claimedTasksSetup('api-pin-agent-edit');
  try {
    await editAgentElsewhere(f.config, f.agent.id);
    const saved = await withConnectionNetwork(() => Response.json({ data: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-after-edit' }));
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-after-edit');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
  } finally {
    f.close();
  }
});

/** Asserts the page says the link is out of date, offers no form, and saved nothing. */
async function assertStaleLink(
  f: Awaited<ReturnType<typeof claimedTasksSetup>>,
  response: Response,
): Promise<void> {
  assert.equal(response.status, 422, await response.clone().text());
  for (const html of [
    await response.text(),
    await (await f.app.request(`http://localhost/setup/${f.setupId}`, { headers: { cookie: f.cookie } })).text(),
  ]) {
    assert.match(html, /<h1>This setup link is out of date<\/h1>/);
    assert.match(html, /Ask the Agent or coding agent that sent it for a new link\./);
    assert.doesNotMatch(html, /try again/i);
    assert.doesNotMatch(html, /<form/);
  }
  assert.equal(await storedSecret(f.settings, f.tasks), undefined);
  assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'target_changed');
}

test('an API key link refuses once the connection it writes has changed, and says to ask for a new one', async () => {
  const changes: Array<[string, (f: Awaited<ReturnType<typeof claimedTasksSetup>>) => Promise<void>]> = [
    ['revoked', async (f) => {
      const current = await currentAccount(f.config, f.tasks);
      await f.config.putConnectionAccount({ ...current, lifecycle: 'revoked' }, current.revision);
    }],
    ['unbound from the Agent', async (f) => {
      const binding = await f.config.getAgentConnectionBindingForAccount(f.tasks.id);
      assert.ok(binding);
      await f.config.putAgentConnectionBinding({ ...binding, enabled: false });
    }],
    ['relabeled', async (f) => {
      const current = await currentAccount(f.config, f.tasks);
      await f.config.putConnectionAccount({ ...current, label: 'Tasks (old)' }, current.revision);
    }],
    ['pointed at another host', async (f) => {
      const current = await currentAccount(f.config, f.tasks);
      await f.config.putConnectionAccount({
        ...current,
        policy: { ...TASKS_POLICY, allowedHosts: ['api.elsewhere.example'] },
      }, current.revision);
    }],
    ['switched to OAuth', async (f) => {
      const current = await currentAccount(f.config, f.tasks);
      await f.config.putConnectionAccount({
        ...current,
        policy: { ...TASKS_POLICY, authMode: 'oauth', oauthProvider: 'google', oauthScopes: ['openid'] },
      }, current.revision);
    }],
  ];
  for (const [name, change] of changes) {
    const f = await claimedTasksSetup(`api-pin-${name.toLowerCase().replaceAll(' ', '-')}`);
    try {
      await change(f);
      const refused = await withConnectionNetwork(() => Response.json({ data: [] }), async (requests) => {
        const response = await postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-stale' });
        assert.deepEqual(requests, [], `${name}: no check runs`);
        return response;
      });
      await assertStaleLink(f, refused);
    } finally {
      f.close();
    }
  }
});

test('an API key link whose connection already changed opens on the out-of-date page, not the key form', async () => {
  const f = await claimedTasksSetup('api-pin-stale-on-open');
  try {
    const current = await currentAccount(f.config, f.tasks);
    await f.config.putConnectionAccount({ ...current, label: 'Tasks (old)' }, current.revision);
    const opened = await f.app.request(`http://localhost/setup/${f.setupId}`, { headers: { cookie: f.cookie } });
    assert.equal(opened.status, 410);
    const html = await opened.text();
    assert.match(html, /<h1>This setup link is out of date<\/h1>/);
    assert.doesNotMatch(html, /<form/);
  } finally {
    f.close();
  }
});

test('an API key save that races an unrelated write to its connection can be submitted again on the same link', async () => {
  const f = await claimedTasksSetup('api-pin-save-race');
  try {
    let raced = false;
    const first = await withConnectionNetwork(async () => {
      if (!raced) {
        raced = true;
        const current = await currentAccount(f.config, f.tasks);
        await f.config.putConnectionAccount({ ...current }, current.revision);
      }
      return Response.json({ data: [] });
    }, async () => postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-raced' }));
    assert.equal(first.status, 422, await first.clone().text());
    const html = await first.text();
    assert.doesNotMatch(html, /out of date/);
    assert.match(html, /<form/);
    assert.equal((await f.management.getSetup(f.setupId))?.failureCode, 'setup_failed');

    const again = await withConnectionNetwork(() => Response.json({ data: [] }), async () =>
      postSetupForm(f.app, f.setupId, 'complete', f.cookie, { credential: 'sk-raced' }));
    assert.equal(again.status, 303, await again.clone().text());
    assert.equal(await storedSecret(f.settings, f.tasks), 'sk-raced');
    assert.equal((await currentAccount(f.config, f.tasks)).lifecycle, 'ready');
  } finally {
    f.close();
  }
});

test('an API key link refuses an archived or deleted Agent and a requester who no longer manages the connection', async () => {
  const cases: Array<[string, (f: Awaited<ReturnType<typeof tasksSetupStores>>, principal: { role: AuthPrincipal['role'] }) => Promise<void>]> = [
    ['archived', async (f) => {
      await f.config.archiveAgent(f.agent.id);
    }],
    ['deleted', async (f) => {
      // The store refuses to delete an Agent that still holds a connection.
      const account = await currentAccount(f.config, f.tasks);
      await f.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
      const agent = await f.config.getAgent(f.agent.id);
      assert.equal(await f.config.deleteAgent(agent.id, agent.revision), true);
    }],
    ['demoted to Member on a team connection', async (_f, principal) => {
      principal.role = 'member';
    }],
  ];
  for (const [name, change] of cases) {
    let principal: AuthPrincipal | undefined;
    const f = await tasksSetupStores(`api-pin-authority-${name.split(' ')[0]}`, {
      authenticatePrincipal: async () => principal,
    });
    try {
      principal = browserPrincipal(f.owner);
      const setupId = await requestConnectionSetup(f.service, f.owner, {
        kind: 'api_connection', agentId: f.agent.id, connectionId: 'tasks',
      });
      const cookie = await claimSetup(f.app, setupId);
      await change(f, principal);
      const refused = await withConnectionNetwork(() => Response.json({ data: [] }), async (requests) => {
        const response = await postSetupForm(f.app, setupId, 'complete', cookie, { credential: 'sk-no-authority' });
        assert.deepEqual(requests, [], `${name}: no check runs`);
        return response;
      });
      assert.equal(refused.status, 403, `${name}: ${await refused.clone().text()}`);
      assert.deepEqual(await refused.json(), { error: 'setup_unavailable' });
      assert.equal(await storedSecret(f.settings, f.tasks), undefined, name);
    } finally {
      f.close();
    }
  }
});

test('only a change to what the setup writes is target_changed, not any message naming a revision', () => {
  assert.equal(safeFailureCode(new Error('target_changed')), 'target_changed');
  assert.equal(safeFailureCode(new AgentConnectionCredentialConflictError('agent_a', 'api', 'tasks')), 'target_changed');
  assert.equal(safeFailureCode(new AgentRevisionConflictError('agent_a', 3, 4)), 'target_changed');
  assert.equal(safeFailureCode(new ConnectionAccountRevisionConflictError('connection_a', 3, 4)), 'target_changed');
  assert.notEqual(safeFailureCode(new Error('Encrypted credential revision is invalid.')), 'target_changed');
  assert.notEqual(safeFailureCode(new Error('Flue dispatch target does not match its RuntimePlanV2.')), 'target_changed');
});

test('a repository link still pins its Agent revision, because the grant it writes lives in the Agent', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => START });
  const owner = await createSlackOwner(identity, { now: START, suffix: 'repository-pin' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const agent = await config.createAgent({
      id: 'agent_repository_pin', name: 'Repository Agent', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', instructions: 'Work in the repository.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [],
      repositories: [{ id: 'repo_app', installationId: null, accountLogin: 'acme', fullName: 'acme/app', enabled: true }],
    });
    const service = new WorkspaceManagementService({
      identity, config, management, setupBaseUrl: 'http://localhost', now: () => START,
      randomId: () => 'repository_pin', randomCapability: () => CAPABILITY,
    });
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'codex' },
      },
      idempotencyKey: 'repository-pin',
      operations: [{
        itemId: 'repository',
        kind: 'request_setup',
        target: { kind: 'repository_access', agentId: agent.id, repositoryId: 'repo_app' },
      }],
    });
    requireMutationResult(result);
    const setupId = result.outcomes[0]!.setupOperationId!;
    const app = createManagementSetupRoutes({
      management, config, settings, identity,
      now: () => START,
      authenticatePrincipal: async () => browserPrincipal(owner),
    });
    const cookie = await claimSetup(app, setupId);
    await config.updateAgent(agent.id, { description: 'Works in acme/app.' }, agent.revision);

    const refused = await postSetupForm(app, setupId, 'authorize', cookie, { organization: 'acme' });
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.match(await refused.text(), /<h1>This setup link is out of date<\/h1>/);
    assert.equal((await management.getSetup(setupId))?.failureCode, 'target_changed');
    assert.equal(await settings.getSetting(`management.${setupId}.github-state`), undefined);
  } finally {
    identity.close();
    config.close();
    management.close();
    settings.close();
  }
});
