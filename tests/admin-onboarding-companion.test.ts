import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { NodeBetterAuthBackend } from '../src/auth/better-auth-node.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { ONBOARDING_SETUP_KEY } from '../src/config/onboarding-setup.ts';
import { ONBOARDING_JOURNEY_KEY, readOnboardingJourney } from '../src/config/onboarding-state.ts';
import type { ManagementReceiptOutboxRecord } from '../src/management/types.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { createFixtureAgent, createManagementAdapterFixture, type ManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * Onboarding's Connect agent step and setup companion, through Admin's own
 * routes: the stage a viewer's grants put them at, the companion's rows, Skip
 * and its back link, and the Connect form that answers with a fresh setup link.
 */

const ORIGIN = 'http://localhost';
const TEAM = 'TTEST';
const SECRET = Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => index + 5)).toString('base64url');
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const TOKEN = 'onboarding-companion';

type View = Record<string, any> & { stage: string; revision: string };

async function harness(t: TestContext, options: { connected?: boolean } = {}) {
  const f = await createManagementAdapterFixture('companion', {}, { teamId: TEAM });
  const backend = new NodeBetterAuthBackend(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  t.after(() => {
    f.close();
    backend.close();
    usage.close();
  });
  if (options.connected !== false) grant(f, backend);
  await f.config.ensureWorkspaceInstallation({
    workspaceId: TEAM, teamId: TEAM, appId: 'ACOMPANION', botUserId: 'UCOMPANIONBOT',
    gatewayBindingId: 'companion-gateway-binding', transportMode: 'gateway', runtimeContract: 'chickpea-v1',
  });
  await f.settings.setSetting(ONBOARDING_JOURNEY_KEY, JSON.stringify({
    version: 2, state: 'active', startedAt: 100, agentId: 'agent_chickpea', selectedWorkspaceId: TEAM,
    selectedProviderId: 'anthropic', selectedModelId: 'anthropic/claude-sonnet-5',
    trySlackUserId: f.owner.user.slackUserId, tryStartedAt: 300, slackAppsStepAt: 300, githubStepAt: 300,
  }));
  const principal: AuthPrincipal = {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: 'owner',
    authenticatorKind: 'test_slack_session',
    credentialId: 'credential_owner',
    correlationId: 'request_owner',
    machine: false,
  };
  const authority = testAdminAuthority(TOKEN, ORIGIN, f.identity, principal);
  // The helper's organization names a fixed team; this one is the fixture's.
  const identity = new Proxy(authority.identity, {
    get(target, property, receiver) {
      if (property === 'getOrganization') return async () => ({ ...(await target.getOrganization())!, slackTeamId: TEAM });
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const app = new Hono();
  app.route('/', createAdminRoutes({
    store: f.config,
    settings: f.settings,
    management: f.management,
    memory: f.memory,
    routines: f.routines,
    usage,
    betterAuthEnvironment: { backend, baseURL: ORIGIN, secret: SECRET },
    knownProviders: new Set(['local-stub']),
    identity,
    authService: authority.authService,
  }));
  const read = async () => {
    const response = await app.request(`${ORIGIN}/admin/api/onboarding`, { headers: testAdminHeaders(TOKEN) });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as View;
  };
  const connectAgent = (body: unknown) => app.request(`${ORIGIN}/admin/api/onboarding/connect-agent`, {
    method: 'POST',
    headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const connectForm = (connection: string, headers: Record<string, string> = {}) => {
    const body = new URLSearchParams({ connection }).toString();
    return app.request(`${ORIGIN}/admin/onboarding/connect`, {
      method: 'POST',
      headers: testAdminHeaders(TOKEN, {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(body.length),
        ...headers,
      }),
      body,
    });
  };
  return { f, app, read, connectAgent, connectForm };
}

/** The Owner connected Claude Code: a consent and a refresh token for their Better Auth user. */
function grant(f: ManagementAdapterFixture, backend: NodeBetterAuthBackend): void {
  const db = backend.database;
  const at = '2026-12-03T09:00:00.000Z';
  const owner = f.owner.binding.betterAuthUserId!;
  db.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
    .run(owner, owner, `${owner}@example.test`, at, at);
  db.prepare('INSERT INTO oauthClient (id, clientId, name, redirectUris, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .run('row_claude_code', CLAUDE_CODE, 'Claude Code', '["http://127.0.0.1:1/cb"]', at, at);
  db.prepare('INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .run('consent_claude_code', CLAUDE_CODE, owner, '["chickpea:workspace"]', at, at);
  db.prepare('INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('refresh_claude_code', 'token_claude_code', CLAUDE_CODE, owner, '2027-01-30T00:00:00.000Z', at, '["chickpea:workspace","offline_access"]');
}

/** A teammate with one connection that waits for its sign-in and one that is ready. */
async function teammate(f: ManagementAdapterFixture, id: string, creatorMembershipId = f.owner.membership.id) {
  await createFixtureAgent(f, id, { name: id === 'agent_orders' ? 'Order Desk' : 'Theirs', creatorMembershipId });
  const api = (host: string) => ({
    kind: 'api' as const, allowedHosts: [host], pathPrefixes: [], headerName: 'Authorization',
    allowedMethods: ['GET' as const], authMode: 'credential' as const,
  });
  const name = id.replace('agent_', '');
  for (const account of [
    { id: `connection_${name}_shop`, providerId: `${name}-shop`, label: 'Shop', lifecycle: 'pending' as const, policy: api('api.shop.example') },
    { id: `connection_${name}_mail`, providerId: `${name}-mail`, label: 'Mail', lifecycle: 'ready' as const, policy: api('api.mail.example') },
  ]) {
    await f.config.putConnectionAccount({
      ...account, workspaceId: TEAM, ownerKind: 'team', createdByMembershipId: creatorMembershipId, secretRefId: `secret_${account.id}`,
    } as never, 0, 'system');
    await f.config.putAgentConnectionBinding({
      agentId: id, connectionAccountId: account.id, providerId: account.providerId, allowedCapabilities: [], enabled: true,
    }, 'system');
  }
}

test('without a connected coding agent the Owner is at Connect agent, with this origin\'s commands and no companion', async (t) => {
  const { read } = await harness(t, { connected: false });
  const view = await read();
  assert.equal(view.stage, 'connect_agent');
  assert.equal(view.connectAgentSkipped, false);
  assert.equal(view.companion, undefined);
  assert.equal(view.connectAgent.prompt, `Connect to my Chickpea and set up my first Slack teammate using ${ORIGIN}/onboard.md`);
  assert.deepEqual(view.connectAgent.clients.map((client: { id: string }) => client.id), ['claude-code', 'codex', 'grok-build', 'antigravity', 'other']);
  assert.doesNotMatch(JSON.stringify(view.connectAgent), /plugin/i, 'this origin is not the one the published plugin serves');
  for (const field of ['revision', 'agentId', 'workspace', 'providerId', 'modelId', 'tryStartedAt', 'completedAt']) {
    assert.ok(field in view, `${field} is still in the view`);
  }
});

test('a connected coding agent opens the companion, named in Chickpea\'s words, and it fills in from the agent\'s work', async (t) => {
  const { f, read } = await harness(t);
  const first = await read();
  assert.equal(first.stage, 'agent_setup');
  assert.equal(first.connectAgent, undefined);
  assert.deepEqual(first.companion, {
    app: 'Claude Code', drafted: false, teammate: null, connections: [], practice: { state: 'unavailable' }, replied: false,
  });

  await f.settings.setSetting(ONBOARDING_SETUP_KEY, JSON.stringify({ version: 1, draftedAt: 400 }));
  assert.equal((await read()).companion.drafted, true);

  await teammate(f, 'agent_orders');
  const companion = (await read()).companion;
  assert.equal(companion.teammate.name, 'Order Desk');
  // ref is the public connectionId get_agent gives each connection.
  assert.deepEqual(new Set(companion.connections.map(JSON.stringify)), new Set([
    { ref: 'orders-shop', service: 'Shop', state: 'pending' },
    { ref: 'orders-mail', service: 'Mail', state: 'connected' },
  ].map((row) => JSON.stringify(row))));
  assert.doesNotMatch(JSON.stringify(companion), /\/setup\/|token|secret_/i, 'no setup link or secret in the companion');
});

test('the teammate onboarding recorded is shown over an older Agent of the Owner\'s, until it is archived', async (t) => {
  const { f, read, connectForm } = await harness(t);
  // Sorts before agent_orders, as an Agent the Owner made before onboarding might.
  await createFixtureAgent(f, 'agent_aaa_older', { name: 'Older Agent' });
  await teammate(f, 'agent_orders');
  assert.equal((await read()).companion.teammate.name, 'Older Agent', 'unrecorded: the first by ID, as before');
  assert.equal((await connectForm('orders-shop')).headers.get('location'), '/admin/onboarding');

  await f.settings.setSetting(ONBOARDING_SETUP_KEY, JSON.stringify({ version: 1, draftedAt: 400, teammateAgentId: 'agent_orders' }));
  const companion = (await read()).companion;
  assert.equal(companion.teammate.name, 'Order Desk');
  assert.deepEqual(companion.connections.map(({ ref }: { ref: string }) => ref).sort(), ['orders-mail', 'orders-shop']);
  assert.ok((await connectForm('orders-shop')).headers.get('location')?.startsWith(`${ORIGIN}/setup/`), 'its Connect button works');

  await f.config.archiveAgent('agent_orders', undefined, 'system');
  assert.equal((await read()).companion.teammate.name, 'Older Agent', 'archived: back to the first by ID');
});

test('a recorded teammate someone else created is not the Owner\'s', async (t) => {
  const { f, read } = await harness(t);
  await createFixtureAgent(f, 'agent_zzz_mine', { name: 'Mine' });
  await teammate(f, 'agent_theirs', f.admin.membership.id);
  await f.settings.setSetting(ONBOARDING_SETUP_KEY, JSON.stringify({ version: 1, teammateAgentId: 'agent_theirs' }));
  assert.equal((await read()).companion.teammate.name, 'Mine');
});

/** Now, so retention keeps the delivered hellos. */
const NOW = Date.now();

/** The teammate's hello in the Owner's DM with Chickpea, delivered as `persona`. */
async function deliverHello(f: ManagementAdapterFixture, input: {
  outboxId: string; agentId: string; at: number; persona: 'agent' | 'chickpea'; deliveryRef: string; requesterMembershipId?: string;
}): Promise<void> {
  const welcome: ManagementReceiptOutboxRecord = {
    outboxId: input.outboxId,
    operationId: `op_${input.outboxId}`,
    destination: { kind: 'initiator_dm', organizationId: f.owner.membership.organizationId, userId: f.owner.user.id },
    receipt: {
      kind: 'agent_created_welcome',
      creationOperationId: `op_${input.outboxId}`,
      agentId: input.agentId,
      agentName: 'Order Desk',
      requesterMembershipId: input.requesterMembershipId ?? f.owner.membership.id,
      surface: 'direct',
      persona: { name: 'Order Desk' },
    },
    status: 'pending',
    attempts: 0,
    nextAttemptAt: input.at,
    createdAt: input.at,
    updatedAt: input.at,
  };
  await f.management.putOutbox(welcome);
  await f.management.claimDueOutbox(input.at, 1, input.at + 60_000);
  await f.management.settleOutbox({
    outboxId: input.outboxId, outcome: 'delivered', at: input.at + 1, deliveryRef: input.deliveryRef, deliveryPersona: input.persona,
  });
}

test('Try it in Slack opens the teammate\'s hello thread once the hello went out as the teammate, from the stored delivery', async (t) => {
  const { f, read } = await harness(t);
  await teammate(f, 'agent_orders');
  const appLink = 'https://slack.com/app_redirect?team=TTEST&app=ACOMPANION';
  assert.deepEqual(
    (({ slackUrl, slackThread }) => ({ slackUrl, slackThread }))((await read()).companion.teammate),
    { slackUrl: appLink, slackThread: false },
    'before the hello, the Chickpea app',
  );

  await deliverHello(f, { outboxId: 'hello_as_chickpea', agentId: 'agent_orders', at: NOW, persona: 'chickpea', deliveryRef: 'slack:D0HELLO:1796371200.000100' });
  assert.equal((await read()).companion.teammate.slackThread, false, 'a hello posted as Chickpea hands no thread to the teammate');

  await deliverHello(f, {
    outboxId: 'hello_theirs', agentId: 'agent_orders', at: NOW + 10, persona: 'agent', deliveryRef: 'slack:D0HELLO:1796371250.000100',
    requesterMembershipId: f.admin.membership.id,
  });
  assert.equal((await read()).companion.teammate.slackThread, false, 'another member\'s hello is not the Owner\'s');

  await deliverHello(f, { outboxId: 'hello_other_agent', agentId: 'agent_other', at: NOW + 15, persona: 'agent', deliveryRef: 'slack:D0HELLO:1796371260.000100' });
  assert.equal((await read()).companion.teammate.slackThread, false, 'another Agent\'s hello is not this teammate\'s');

  await deliverHello(f, { outboxId: 'hello_as_agent', agentId: 'agent_orders', at: NOW + 20, persona: 'agent', deliveryRef: 'slack:D0HELLO:1796371295.028349' });
  const companion = (await read()).companion;
  assert.equal(companion.teammate.slackUrl, 'https://slack.com/archives/D0HELLO/p1796371295028349?thread_ts=1796371295.028349&cid=D0HELLO');
  assert.equal(companion.teammate.slackThread, true);
});

test('another person\'s Agent is never the Owner\'s teammate', async (t) => {
  const { f, read } = await harness(t);
  await teammate(f, 'agent_theirs', f.admin.membership.id);
  const companion = (await read()).companion;
  assert.equal(companion.teammate, null);
  assert.deepEqual(companion.connections, []);
});

test('Skip for now, a stale press, and the back link', async (t) => {
  const { f, read, connectAgent } = await harness(t);
  const before = await read();

  const stale = await connectAgent({ expectedRevision: 'stale', skipped: true });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'onboarding_changed' });
  assert.equal((await connectAgent({ expectedRevision: before.revision, skipped: 'yes' })).status, 400);
  assert.equal((await connectAgent({ expectedRevision: before.revision, skipped: true, extra: 1 })).status, 400, 'strict body');

  const skipped = await connectAgent({ expectedRevision: before.revision, skipped: true });
  assert.equal(skipped.status, 200);
  const atTry = await skipped.json() as View;
  assert.equal(atTry.stage, 'try', 'skipped stays on Try even with an app connected');
  assert.equal(atTry.connectAgentSkipped, true);
  assert.equal(atTry.companion, undefined);
  assert.ok((await readOnboardingJourney(f.settings))?.journey.connectAgentSkippedAt);

  const back = await connectAgent({ expectedRevision: atTry.revision, skipped: false });
  const again = await back.json() as View;
  assert.equal(again.stage, 'agent_setup');
  assert.equal(again.connectAgentSkipped, false);
});

test('Connect agent waits for the model, and a missing journey is not found', async (t) => {
  const { f, connectAgent } = await harness(t);
  const early = JSON.stringify({ version: 2, state: 'active', startedAt: 100, selectedWorkspaceId: TEAM, selectedProviderId: 'anthropic' });
  await f.settings.setSetting(ONBOARDING_JOURNEY_KEY, early);
  const refused = await connectAgent({ expectedRevision: early, skipped: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'onboarding_try_required' });
  assert.equal(await f.settings.getSetting(ONBOARDING_JOURNEY_KEY), early, 'nothing written');

  await f.settings.deleteSetting(ONBOARDING_JOURNEY_KEY);
  assert.equal((await connectAgent({ expectedRevision: early, skipped: true })).status, 404);
});

test('the retired Slack apps and Connect GitHub routes are gone', async (t) => {
  const { app, read } = await harness(t);
  const { revision } = await read();
  for (const path of ['/admin/api/onboarding/github', '/admin/api/onboarding/slack-apps']) {
    const response = await app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json' }),
      body: JSON.stringify({ expectedRevision: revision }),
    });
    assert.equal(response.status, 404, path);
  }
});

test('the Connect form sends the tab to a setup link minted now, for a connection that waits for the viewer', async (t) => {
  const { f, connectForm } = await harness(t);
  await teammate(f, 'agent_orders');
  const response = await connectForm('orders-shop');
  assert.equal(response.status, 303, await response.clone().text());
  const location = response.headers.get('location') ?? '';
  assert.ok(location.startsWith(`${ORIGIN}/setup/`), location);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const body = await response.text();
  assert.ok(!body.includes(location), 'the link travels only in the redirect');
  assert.doesNotMatch(body, /setup|token/i);

  const second = await connectForm('orders-shop');
  assert.notEqual(second.headers.get('location'), location, 'each press mints its own link');
});

test('the Connect form refuses a ready connection, another Agent\'s, or a made-up one, and any cross-site post', async (t) => {
  const { f, connectForm } = await harness(t);
  await teammate(f, 'agent_orders');
  await teammate(f, 'agent_theirs', f.admin.membership.id);
  for (const ref of ['orders-mail', 'theirs-shop', 'connection_nope', '']) {
    const response = await connectForm(ref);
    assert.equal(response.status, 303, ref);
    assert.equal(response.headers.get('location'), '/admin/onboarding', ref);
  }
  const crossSite = await connectForm('orders-shop', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  const json = await connectForm('orders-shop', { 'content-type': 'application/json' });
  assert.equal(json.status, 415);
});

test('the Connect form does nothing once the journey is complete', async (t) => {
  const { f, connectForm } = await harness(t);
  await teammate(f, 'agent_orders');
  const stored = JSON.parse((await f.settings.getSetting(ONBOARDING_JOURNEY_KEY))!);
  await f.settings.setSetting(ONBOARDING_JOURNEY_KEY, JSON.stringify({ ...stored, state: 'complete', completedAt: 900 }));
  const response = await connectForm('orders-shop');
  assert.equal(response.headers.get('location'), '/admin/onboarding');
});
