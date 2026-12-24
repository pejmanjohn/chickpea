import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { AuthorizationError } from '../src/auth/permissions.ts';
import { signInGroupPolicy } from '../src/config/sign-in-group.ts';
import { beginOnboardingJourney, selectOnboardingProvider, startOnboardingTry } from '../src/config/onboarding-state.ts';
import { AGENT as RECIPE, WORKSPACE, recipeAgent, recipeKit, waitingSetup } from './helpers/agent-recipe-setup.ts';
import { configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';
import { primeProviderModelCache, invalidateProviderModelCache } from '../src/config/provider-models.ts';
import type { ConnectionAccount, ConnectionAccountManagedPolicy } from '../src/config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../src/connections/catalog/index.ts';
import { createManagedConnectionProviderRegistry } from '../src/connections/managed.ts';
import { projectEffectiveManagedConnections, resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { ConnectionAccountService, ManagedCapabilityChoiceError } from '../src/connections/store.ts';
import type { ManagedMcpListing } from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { ManagementError } from '../src/management/types.ts';
import { createFixtureAgent, createManagementAdapterFixture, type ManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { createLoadedManagedConnectionTools } from './helpers/managed-tools.ts';

/**
 * update_connection's addTools on a managed connection, and get_agent's
 * availableTools on its row, through the MCP door as a client calls them.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const AGENT = 'agent_ads_desk';
const OTHER = 'agent_other';
const ADS = 'connection_ads_team';
const OTHER_ADS = 'connection_ads_other';
const REPORT = 'google_ads_report_budget_changes';
/** What a read sign-in granted before the change report was a default: every read but it. */
const READS = MANAGED_CONNECTOR_CATALOG.capabilities('googleads', 'read').map(({ id }) => id)
  .filter((id) => id !== 'ads.budgets.changes');
const CUSTOMERS = {
  customerIds: [{
    handle: 'customer_synthetic', providerRef: '1234567890',
    label: 'Synthetic Ads · 1234567890 · USD · ENABLED', currencyCode: 'USD',
  }],
};
const CHOSEN = { customerIds: ['customer_synthetic'] };

async function harness(t: TestContext, suffix: string, options: { member?: boolean; service?: Parameters<typeof createManagementAdapterFixture>[1]; teamId?: string } = {}) {
  const f = await createManagementAdapterFixture(suffix, options.service, options);
  t.after(() => f.close());
  if (options.member) {
    await f.identity.updateMembershipAuthority({
      membershipId: f.admin.membership.id,
      role: 'member',
      actorMembershipId: f.owner.membership.id,
      correlationId: `${suffix}-demotion`,
      authenticationSurface: 'better_auth',
      reasonCode: 'mcp_v5_test',
    });
  }
  const as = (who: 'owner' | 'admin'): Call => {
    const person = who === 'owner' ? f.owner : f.admin;
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${who}`,
      userId: person.user.id,
      membershipId: person.membership.id,
      organizationId: person.membership.organizationId,
      role: who === 'owner' ? 'owner' : options.member ? 'member' : 'admin',
      clientId: `client_${suffix}`,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test' }),
      { legacy: 'stateless' },
    );
    return async (name, args = {}) => {
      const response = await handler.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }));
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const json = body.trimStart().startsWith('{')
        ? body
        : body.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
      return (JSON.parse(json) as { result: ToolResult }).result;
    };
  };
  const teamId = f.owner.binding.slackTeamId!;
  await seedAds(f, teamId);
  return { f, as, call: as('owner'), teamId };
}

/**
 * A team Google Ads sign-in on the read lane with one chosen customer, bound
 * to AGENT, and a second Agent with a Google Ads connection of its own.
 */
async function seedAds(f: ManagementAdapterFixture, teamId: string): Promise<void> {
  await createFixtureAgent(f, AGENT, { name: 'Ads Desk', editPolicy: 'all_workspace_members' });
  await createFixtureAgent(f, OTHER, { name: 'Other Desk' });
  await f.config.ensureWorkspaceInstallation({ workspaceId: teamId, transportMode: 'direct', defaultAgentId: AGENT });
  for (const [agentId, id, accountRef] of [[AGENT, ADS, 'ca_ads_synthetic'], [OTHER, OTHER_ADS, 'ca_ads_other']] as const) {
    await f.config.putConnectionAccount({
      id, workspaceId: teamId, ownerKind: 'team', providerId: 'google', label: 'Google Ads · Team',
      lifecycle: 'ready', createdByMembershipId: f.owner.membership.id, secretRefId: `secret_${id}`,
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'googleads', principalRef: 'chickpea:organization:test',
        accountRef, allowedCapabilities: READS, resourceConstraints: CUSTOMERS,
        signIn: { accessLane: 'read', signedBy: f.owner.membership.id },
      },
    });
    await f.config.putAgentConnectionBinding({
      agentId, connectionAccountId: id, providerId: 'google',
      allowedCapabilities: READS, resourceConstraints: CHOSEN, enabled: true,
    });
  }
}

/** Moves AGENT's sign-in to `change`, as a reconnect does. */
async function resignIn(f: ManagementAdapterFixture, teamId: string, change: Partial<ConnectionAccountManagedPolicy>) {
  const current = (await f.config.listConnectionAccounts(teamId)).find(({ id }) => id === ADS)!;
  const policy = current.policy as ConnectionAccountManagedPolicy;
  await f.config.applySignInGroup({
    adapterId: 'composio',
    accountRef: policy.accountRef,
    members: [{ connectionAccountId: ADS, expectedRevision: current.revision }],
    shared: signInGroupPolicy({ ...policy, ...change }),
  });
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function errorOf(result: ToolResult, code: string): Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.ok(error, JSON.stringify(result));
  assert.equal(error.code, code, JSON.stringify(error));
  return error;
}

/** Both Agents' Google Ads accounts and bindings as stored. */
async function stored(f: ManagementAdapterFixture, teamId: string) {
  const accounts = await f.config.listConnectionAccounts(teamId);
  const account = (id: string) => accounts.find((candidate) => candidate.id === id)!;
  return {
    ads: account(ADS),
    adsBinding: (await f.config.getAgentConnectionBindingForAccount(ADS))!,
    other: account(OTHER_ADS),
    otherBinding: (await f.config.getAgentConnectionBindingForAccount(OTHER_ADS))!,
  };
}

function capabilitiesOf(account: ConnectionAccount): string[] {
  assert.equal(account.policy.kind, 'managed');
  return (account.policy as ConnectionAccountManagedPolicy).allowedCapabilities;
}

async function adsRow(call: Call, agentId = AGENT): Promise<Record<string, any>> {
  const agent = structured(await call('get_agent', { agentId }));
  return agent.connections.find(({ connectionId }: { connectionId: string }) => connectionId === (agentId === AGENT ? ADS : OTHER_ADS));
}

async function version(call: Call): Promise<string> {
  return structured(await call('get_agent', { agentId: AGENT })).version;
}

/** The tool names an Agent's next run mounts from its managed connections. */
async function mountedTools(f: ManagementAdapterFixture, teamId: string, agentId: string): Promise<string[]> {
  const effective = await resolveEffectiveConnectionAccounts({
    config: f.config, workspaceId: teamId, agentId, actorMembershipId: f.owner.membership.id,
  });
  const tools = await createLoadedManagedConnectionTools({
    connections: projectEffectiveManagedConnections(effective),
    workspaceId: teamId,
    agentId,
    actorMembershipId: f.owner.membership.id,
    resolvePlatformEnv: async () => undefined,
  });
  return tools.map(({ name }) => name);
}

/** The store's capabilities_added lines from here on, as logged. */
function addsLogged(t: TestContext): string[] {
  const lines: string[] = [];
  const info = console.info.bind(console);
  t.mock.method(console, 'info', (...parts: unknown[]) => {
    const line = parts.join(' ');
    if (line.includes('capabilities_added')) lines.push(line);
    else info(...parts);
  });
  return lines;
}

const NEW_WRITE_SIGN_IN = 'Ask before calling reconnect_service. If Allow write access is missing, ask an Owner or Admin to check write authorization. ' +
  'Otherwise select it and sign in again. Then read get_agent and use update_connection with addTools for only the agreed tools.';
/** Every Google Ads write, in catalog order. */
const WRITES = MANAGED_CONNECTOR_CATALOG.connector('googleads')!.capabilities.filter(({ accessLane }) => accessLane === 'write');

test('only the creator sets DM access before placement, with stale edit protection and exact replay', async (t) => {
  const { call, as, f } = await harness(t, 'dm-choice');
  const read = structured(await call('get_agent', { agentId: AGENT }));
  assert.equal(read.dmAccess, 'creator_only');
  const input = { agentId: AGENT, version: read.version, dmAccess: 'creator_and_admins', idempotencyKey: 'allow' };
  errorOf(await as('admin')('set_agent_dm_access', input), 'not_allowed');
  structured(await call('set_agent_dm_access', input));
  assert.equal((await f.config.getAgent(AGENT)).unplacedDmAccess, 'creator_and_admins');
  errorOf(await call('set_agent_dm_access', { ...input, dmAccess: 'creator_only', idempotencyKey: 'stale' }), 'changed_since_read');
  structured(await call('set_agent_dm_access', { ...input, version: await version(call), dmAccess: 'creator_only', idempotencyKey: 'limit' }));
  structured(await call('set_agent_dm_access', input));
  assert.equal((await f.config.getAgent(AGENT)).unplacedDmAccess, 'creator_only');
});

test('a private Channel placement closes the unplaced DM setting even if the Agent version stayed the same', async (t) => {
  const { call, f, teamId } = await harness(t, 'private-placement');
  const before = await version(call);
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_PRIVATE', label: 'private', lifecycle: 'active' });
  await f.config.putAgentChannelGrant({
    workspaceId: teamId, channelId: 'C_PRIVATE', agentId: AGENT, status: 'active',
    createdByMembershipId: f.admin.membership.id, channelLabel: 'private', channelIsPrivate: true,
  });
  const read = structured(await call('get_agent', { agentId: AGENT }));
  assert.equal(read.dmAccess, undefined);
  assert.equal(read.links.dmAccess, undefined);
  errorOf(await call('set_agent_dm_access', {
    agentId: AGENT, version: before, dmAccess: 'creator_and_admins', idempotencyKey: 'placed',
  }), 'not_allowed');
});

test('only the Owner can finish onboarding and only after choosing a model', async (t) => {
  const { call, as, f, teamId } = await harness(t, 'onboard', { service: ({ settings }) => ({ settings }) });
  const initial = await beginOnboardingJourney(f.settings);
  const read = async () => structured(await call('get_onboarding'));
  errorOf(await as('admin')('get_onboarding'), 'not_allowed');
  const before = await read();
  assert.equal(before.status, 'choose_model');
  assert.equal((await call('update_onboarding', { action: 'complete', version: before.version, idempotencyKey: 'early' })).isError, true);
  const selected = await selectOnboardingProvider(f.settings, { expectedRevision: initial.revision, workspaceId: teamId, providerId: 'anthropic' });
  await startOnboardingTry(f.settings, {
    expectedRevision: selected.revision, modelId: 'anthropic/test', slackUserId: f.owner.user.slackUserId!, agentId: AGENT,
  });
  for (const action of ['skip', 'resume', 'complete']) {
    const current = await read();
    assert.equal(current.status, 'active');
    const proposal = structured(await call('update_onboarding', { action, version: current.version, idempotencyKey: action }));
    assert.equal((await read()).version, current.version);
    assert.equal(structured(await call('confirm_change', { confirmToken: proposal.confirmation.confirmToken })).status, 'done');
    assert.equal((await read()).skipped, action === 'skip');
  }
  assert.equal((await read()).status, 'complete');
});

test('the creator starts only ready schedules after confirmation, then clears the remaining checklist', async (t) => {
  const kit = recipeKit();
  t.after(() => kit.db.close());
  const { f, call, as } = await harness(t, 'checklist', {
    teamId: WORKSPACE, service: { config: kit.config, pendingSetup: kit.dependencies, routines: kit.routines },
  });
  kit.dependencies.identity = f.identity;
  await kit.create(undefined, recipeAgent({ creatorMembershipId: f.owner.membership.id }));
  await kit.join();
  const target = { agentId: RECIPE };
  const read = async () => structured(await call('get_agent_setup', target));
  errorOf(await as('admin')('get_agent_setup', target), 'not_allowed');
  errorOf(await as('admin')('show_agent_setup', target), 'not_allowed');
  const checklist = structured(await call('show_agent_setup', target));
  assert.deepEqual(checklist.schedules, (await read()).schedules);
  assert.equal(checklist.agentId, RECIPE);
  assert.deepEqual(kit.liveRoutines(), []);
  const original = await read();
  assert.deepEqual(original.schedules[0].needs, [{ service: 'linear', state: 'not_connected' }]);
  const propose = async (action: string, extra = {}) => structured(await call('change_agent_setup', {
    ...target, version: (await read()).version, action, idempotencyKey: action, ...extra,
  })).confirmation.confirmToken;
  const start = await propose('start');
  assert.deepEqual(kit.liveRoutines(), []);
  const started = structured(await call('confirm_change', { confirmToken: start }));
  assert.equal(started.status, 'done');
  assert.match(started.summary, /Schedules started: 1. Still waiting: 1/);
  assert.equal(kit.liveRoutines().length, 1);
  assert.equal((await read()).schedules.length, 1);
  const remove = await propose('remove_schedule', { key: 'weekly' });
  structured(await call('confirm_change', { confirmToken: remove }));
  const dismiss = await propose('dismiss');
  const agent = await kit.config.getAgent(RECIPE);
  await kit.config.updateAgent(RECIPE, { instructions: 'Summarize the latest totals.' }, agent.revision);
  assert.equal((await call('confirm_change', { confirmToken: dismiss })).isError, true);
  assert.equal((await read()).services.length, 1);
  const final = structured(await call('change_agent_setup', {
    ...target, version: (await read()).version, action: 'dismiss', idempotencyKey: 'fresh',
  }));
  structured(await call('confirm_change', { confirmToken: final.confirmation.confirmToken }));
  assert.equal((await read()).status, 'complete');
  assert.equal(kit.liveRoutines().length, 1);
});

test('a schedule start cannot silently switch accounts, and the creator can inspect a complete long task', async (t) => {
  const kit = recipeKit();
  t.after(() => kit.db.close());
  const { f, call } = await harness(t, 'setup-account', {
    teamId: WORKSPACE, service: { config: kit.config, pendingSetup: kit.dependencies, routines: kit.routines },
  });
  kit.dependencies.identity = f.identity;
  const setup = waitingSetup();
  setup.schedules[0]!.task = '🌍'.repeat(401) + ' Read my list.';
  await kit.create(setup, recipeAgent({ creatorMembershipId: f.owner.membership.id }));
  await kit.join();
  await kit.connect('first');
  const target = { agentId: RECIPE };
  const original = structured(await call('get_agent_setup', target));
  const [first] = original.schedules;
  const more = structured(await call('get_agent_setup', { ...target, key: first.key, taskOffset: first.nextTaskOffset }));
  assert.equal(first.task + more.schedules[0].task, setup.schedules[0]!.task);
  assert.deepEqual(first.needs, []);
  const start = structured(await call('change_agent_setup', {
    ...target, version: original.version, action: 'start', idempotencyKey: 'start-original',
  }));
  const prior = (await kit.config.listConnectionAccounts(WORKSPACE))[0]!;
  await kit.config.putConnectionAccount({ ...prior, lifecycle: 'needs_attention' }, prior.revision);
  await kit.connect('second');
  const fresh = structured(await call('get_agent_setup', target));
  assert.deepEqual(fresh.schedules, original.schedules);
  assert.notEqual(fresh.version, original.version);
  assert.equal((await call('confirm_change', { confirmToken: start.confirmation.confirmToken })).isError, true);
  assert.deepEqual(kit.liveRoutines(), []);
});

test('the provider catalog includes unstarred models and supports search and continuation for administrators', async (t) => {
  const { call, as } = await harness(t, 'catalog', { member: true, service: ({ settings }) => ({ settings }) });
  const provider = 'openrouter';
  t.after(() => invalidateProviderModelCache(provider));
  primeProviderModelCache(provider, Array.from({ length: 31 }, (_, i) => ({
    id: 'model-' + i, display_name: i === 30 ? 'Newest' : 'Other',
  })), undefined);
  errorOf(await as('admin')('list_provider_models', { provider }), 'not_allowed');
  const first = structured(await call('list_provider_models', { provider }));
  assert.equal(first.total, 31);
  assert.equal(first.models.length, 30);
  const last = structured(await call('list_provider_models', { provider, offset: first.nextOffset }));
  assert.deepEqual(last.models, [{ id: 'model-30', name: 'Newest', model: 'openrouter/model-30' }]);
  assert.deepEqual(structured(await call('list_provider_models', { provider, query: 'NEW' })).models, last.models);
});

test('standalone sandbox configuration needs confirmation, compares every setting and never accepts an arbitrary host', async (t) => {
  const { call, f, as } = await harness(t, 'sandbox', { member: true, service: ({ settings }) => ({ settings }) });
  errorOf(await as('admin')('get_installation'), 'not_allowed');
  const read = async () => structured(await call('get_installation')).sandbox;
  const before = await read();
  const input = { version: before.version, action: 'configure', allowedHosts: ['pypi.org'], monthlySessionCap: 12, idempotencyKey: 'limits' };
  assert.equal((await call('change_sandbox_settings', { ...input, allowedHosts: ['example.org'] })).isError, true);
  errorOf(await call('change_sandbox_settings', { version: before.version, action: 'enable', idempotencyKey: 'early' }), 'invalid_input');
  const proposal = structured(await call('change_sandbox_settings', input));
  assert.match(proposal.confirmation.preview, /pypi.org.*12/);
  assert.deepEqual(await read(), before);
  await f.settings.setSetting('sandbox.enabled', 'false');
  assert.equal((await call('confirm_change', { confirmToken: proposal.confirmation.confirmToken })).isError, true);
  assert.equal(await f.settings.getSetting('sandbox.monthlySessionCap'), undefined);
  const fresh = structured(await call('change_sandbox_settings', { ...input, version: (await read()).version, idempotencyKey: 'fresh' }));
  structured(await call('confirm_change', { confirmToken: fresh.confirmation.confirmToken }));
  assert.deepEqual((await read()).allowedHosts, ['pypi.org']);
  assert.equal((await read()).monthlySessionCap, 12);
});

test('only an Owner can see and confirm Slack app mode when the host offers it', async (t) => {
  configureAgentSlackApps({ requestUrls: () => ({ events: '', interactions: '' }), redirectUri: '', allowUrl: () => '', addUrl: () => '' });
  t.after(() => configureAgentSlackApps(undefined));
  const { call, as } = await harness(t, 'slack-mode', { service: ({ settings }) => ({ settings }) });
  const read = async () => structured(await call('get_installation')).slackApps;
  const { version, mode } = await read();
  assert.equal(mode, 'shared');
  assert.equal(structured(await as('admin')('get_installation')).slackApps, undefined);
  const edit = { mode: 'own_app', version, idempotencyKey: 'switch' };
  assert.equal((await as('admin')('set_slack_app_mode', edit)).isError, true);
  const proposal = structured(await call('set_slack_app_mode', edit));
  assert.equal((await read()).mode, 'shared');
  structured(await call('confirm_change', { confirmToken: proposal.confirmation.confirmToken }));
  assert.equal((await read()).mode, 'own_app');
});

test('a failed Slack placement leaves shared mode saved and can be retried', async (t) => {
  configureAgentSlackApps({ requestUrls: () => ({ events: '', interactions: '' }), redirectUri: '', allowUrl: () => '', addUrl: () => '' });
  t.after(() => configureAgentSlackApps(undefined));
  const kit = recipeKit();
  t.after(() => kit.db.close());
  await kit.create();
  let attempts = 0;
  const { call } = await harness(t, 'retry-shared', { teamId: WORKSPACE, service: ({ settings }) => ({
    settings, config: kit.config, async placeWaitingAgents() {
      if (++attempts === 1) throw new Error('test failure');
    },
  }) });
  for (const idempotencyKey of ['first', 'second']) {
    const { version, mode, waitingAgents } = structured(await call('get_installation')).slackApps;
    assert.equal(mode, 'shared');
    assert.equal(waitingAgents, 1);
    const proposal = structured(await call('set_slack_app_mode', { mode, version, idempotencyKey }));
    const result = structured(await call('confirm_change', { confirmToken: proposal.confirmation.confirmToken }));
    assert.match(result.summary, idempotencyKey === 'first' ? /could not be confirmed/ : /still waiting: 1/);
  }
  assert.equal(attempts, 2);
});

test('hosted installations cannot read or change Workers AI', async (t) => {
  const { call, f } = await harness(t, 'hosted-preferences', { service: ({ settings }) => ({
    settings, env: { CHICKPEA_TENANCY: 'installation' },
  }) });
  const target = { provider: 'workers-ai' };
  const hosted = structured(await call('get_installation'));
  assert.equal(hosted.sandbox, undefined);
  assert.equal(hosted.browserConnected, undefined);
  assert.equal(hosted.links.sandbox, undefined);
  assert.equal((await call('change_sandbox_settings', { action: 'disable', version: '0123456789abcdef', idempotencyKey: 'hosted' })).isError, true);
  errorOf(await call('get_model_preferences', target), 'not_allowed');
  errorOf(await call('set_model_preferences', {
    ...target, version: '0000000000000000', enabled: false, idempotencyKey: 'disable',
  }), 'not_allowed');
  assert.equal(await f.settings.getSetting('provider.workers-ai.enabled'), undefined);
  const read = structured(await call('get_model_preferences', { provider: 'openrouter' }));
  assert.equal(read.enabled, undefined);
  assert.deepEqual(read.favorites, []);
});

test('only a fresh removal can take over an abandoned disconnect, fencing the late response', async (t) => {
  const { f, teamId } = await harness(t, 'abandoned');
  await seedSharedNotion(f, teamId, { unusedFirst: true });
  const { account } = await notion(f, teamId, NOTION);
  const abandoned = await f.config.beginUnusedDisconnect(account.id, account.revision);
  assert.ok(abandoned);
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, 'now', () => later);
  await assert.rejects(f.config.putConnectionAccount({ ...abandoned, lifecycle: 'ready' }, abandoned.revision));
  const retry = await f.config.beginUnusedDisconnect(account.id, abandoned.revision);
  assert.ok(retry && retry.revision > abandoned.revision);
  assert.equal(retry.lifecycle, 'needs_attention');
  await assert.rejects(f.config.finishUnusedDisconnect(account.id, abandoned.revision, 'ready'));
  await assert.rejects(f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'notion', allowedCapabilities: NOTION_READS, enabled: true,
  }));
  assert.equal((await f.config.releaseSignInReference({ connectionAccountId: account.id, expectedRevision: retry.revision })).kind, 'released');
});

test('a reserved disconnect excludes a new binding and leaves a shared sign-in in use', async (t) => {
  const { f, teamId } = await harness(t, 'reserved');
  await seedSharedNotion(f, teamId, { unusedFirst: true });
  const { account: sibling } = await notion(f, teamId, NOTION);
  const reserved = await f.config.beginUnusedDisconnect(sibling.id, sibling.revision);
  assert.ok(reserved);
  assert.equal(await f.config.beginUnusedDisconnect(sibling.id, reserved.revision), undefined);
  await assert.rejects(f.config.putConnectionAccount({ ...reserved, lifecycle: 'ready' }, reserved.revision));
  await assert.rejects(f.config.finishUnusedDisconnect(sibling.id, sibling.revision, 'ready'));
  await assert.rejects(f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: sibling.id, providerId: 'notion', allowedCapabilities: NOTION_READS, enabled: true,
  }), /cannot be attached/);
  const restored = await f.config.finishUnusedDisconnect(sibling.id, reserved.revision, 'ready');
  assert.equal(restored.lifecycle, 'ready');
  const retry = await f.config.beginUnusedDisconnect(sibling.id, restored.revision);
  assert.ok(retry);
  assert.equal((await f.config.releaseSignInReference({ connectionAccountId: sibling.id, expectedRevision: retry.revision })).kind, 'released');
  assert.equal((await notion(f, teamId, NOTION_SIBLING)).account.lifecycle, 'ready');
});

for (const attach of [false, true]) test('unused account removal requires confirmation and checks attachments again: ' + attach, async (t) => {
  const { call, f, teamId, as } = await harness(t, 'unused-' + attach, { member: true });
  const { ads, adsBinding } = await stored(f, teamId);
  await f.config.putConnectionAccount({
    ...ads, id: 'unused', label: 'Unused desk', secretRefId: 'unused_secret', providerId: 'custom',
    policy: { kind: 'mcp', url: 'https://example.com/mcp', authMode: 'none', allowedTools: [], transport: 'streamable-http', headerNames: [], discoveredTools: [] },
  });
  const list = async () => structured(await call('list_workspace_connections')).connections as Array<{
    connectionId: string; unusedVersion?: string;
  }>;
  const before = await list();
  assert.equal(before.find(x => x.connectionId === ADS)?.unusedVersion, undefined);
  const version = before.find(x => x.connectionId === 'unused')?.unusedVersion;
  assert.ok(version);
  const input = { connectionId: 'unused', version, idempotencyKey: 'remove-unused' };
  errorOf(await as('admin')('remove_unused_connection', input), 'not_allowed');
  const proposal = structured(await call('remove_unused_connection', input));
  assert.equal(proposal.status, 'needs_confirmation');
  assert.match(proposal.confirmation.preview, /Unused desk/);
  assert.ok((await list()).some(x => x.connectionId === 'unused'));
  if (attach) await f.config.putAgentConnectionBinding({ ...adsBinding, connectionAccountId: 'unused', providerId: 'custom' });
  const result = await call('confirm_change', { confirmToken: proposal.confirmation.confirmToken });
  if (attach) assert.equal(result.isError, true);
  else assert.equal(structured(result).status, 'done');
  assert.equal((await list()).some(x => x.connectionId === 'unused'), attach);
  assert.equal((await stored(f, teamId)).ads.lifecycle, 'ready');
});

test('workspace accounts include unused team accounts, exclude other personal accounts and require admin authority', async (t) => {
  const { call, as, f, teamId } = await harness(t, 'workspace-accounts', { member: true });
  const { ads } = await stored(f, teamId);
  assert.equal(ads.policy.kind, 'managed');
  for (const id of ['unused', 'private']) {
    await f.config.putConnectionAccount({
      ...ads, id, secretRefId: 'secret_' + id, policy: { ...ads.policy, accountRef: 'account_' + id },
      ...(id === 'private' ? { ownerKind: 'member', ownerMembershipId: f.admin.membership.id } : {}),
    });
  }
  errorOf(await as('admin')('list_workspace_connections'), 'not_allowed');
  const result = structured(await call('list_workspace_connections'));
  const connections: Array<{ connectionId: string; agentId?: string }> = result.connections;
  assert.deepEqual(connections.map((row) => row.connectionId).sort(), [ADS, OTHER_ADS, 'unused'].sort());
  assert.equal(connections.find((row) => row.connectionId === ADS)?.agentId, AGENT);
  assert.doesNotMatch(JSON.stringify(result), /private|secret_|ca_ads|account_unused/);
});

test('provider preferences require admin authority, round trip and reject a concurrent edit', async (t) => {
  const { call, as, f } = await harness(t, 'preferences', { member: true, service: ({ settings }) => ({ settings }) });
  const target = { provider: 'workers-ai' };
  errorOf(await as('admin')('get_model_preferences', target), 'not_allowed');
  const before = structured(await call('get_model_preferences', target));
  assert.equal(await f.settings.getSetting('provider.workers-ai.favorites'), undefined);
  const edit = { ...target, version: before.version, favorites: ['model-one'], enabled: false, idempotencyKey: 'provider' };
  errorOf(await as('admin')('set_model_preferences', edit), 'not_allowed');
  structured(await call('set_model_preferences', edit));
  const after = structured(await call('get_model_preferences', target));
  assert.equal(after.enabled, false);
  assert.deepEqual(after.favorites, ['model-one']);
  errorOf(await call('set_model_preferences', { ...edit, enabled: true, idempotencyKey: 'old' }), 'changed_since_read');
  assert.equal(await f.settings.getSetting('provider.workers-ai.enabled'), 'false');
});

test('Slack repair retries the selected Agent once and reports a failed reconciliation', async (t) => {
  let calls = 0;
  const { call, f } = await harness(t, 'retry-presence', { service: ({ config }) => ({
    publishAgentPresence: async ({ agentId }) => {
      assert.equal(agentId, AGENT);
      calls++;
      return { agent: await config.getAgent(agentId), warning: 'private failure detail' };
    },
  }) });
  await f.config.updateAgent(AGENT, { slackPresence: {
    requestedHandle: 'ads', normalizedHandle: 'ads', desiredState: 'active', health: 'healthy', userGroupId: 'S_ADS',
    avatar: { kind: 'generated', revision: 1, seed: 'ads' },
  } });
  const edit = { agentId: AGENT, version: await version(call), idempotencyKey: 'retry' };
  for (let i = 0; i < 2; i++) {
    const result = structured(await call('retry_agent_slack', edit));
    assert.equal(result.ready, false);
    assert.doesNotMatch(JSON.stringify(result), /private failure detail/);
  }
  assert.equal(calls, 1);
});

test('resource choices use opaque handles, preserve siblings, and reject stale or misaddressed writes', async (t) => {
  const { call, f, teamId, as } = await harness(t, 'resource-choice', { member: true, service: ({ config, settings }) => ({
    connectionAccounts: new ConnectionAccountService({ config, settings, managedProviders: createManagedConnectionProviderRegistry([{
      id: 'composio',
      async discoverResources() { return { resources: [{ providerRef: '2222222222', label: 'Second' }, { providerRef: '1234567890', label: 'First' }] }; },
      async validate() {}, async execute() { return { data: {} }; }, async revoke() {},
    }]) }),
  }) });
  const target = { agentId: AGENT, connectionId: ADS };
  const first = 'resource_' + createHash('sha256').update('customerIds\u00001234567890').digest('hex').slice(0, 32);
  await f.config.putAgentConnectionBinding({ ...(await stored(f, teamId)).adsBinding, resourceConstraints: { customerIds: [first] } });
  errorOf(await as('admin')('get_connection_access', target), 'not_allowed');
  errorOf(await call('get_connection_access', { ...target, connectionId: OTHER_ADS }), 'not_found');
  const read = structured(await call('get_connection_access', target));
  assert.doesNotMatch(JSON.stringify(read), /2222222222|ca_ads|providerRef/);
  const handle = read.choices[0].handle;
  const edit = { ...target, version: read.version, choice: { kind: 'resources', resources: [{ key: 'customerIds', handles: [handle] }] }, idempotencyKey: 'pick' };
  structured(await call('set_connection_access', edit));
  const saved = await stored(f, teamId);
  assert.deepEqual(saved.adsBinding.resourceConstraints, { customerIds: [handle] });
  assert.deepEqual(saved.otherBinding.resourceConstraints, CHOSEN);
  errorOf(await call('set_connection_access', { ...edit, idempotencyKey: 'old-choice' }), 'changed_since_read');
  const after = structured(await call('get_connection_access', target));
  structured(await call('set_connection_access', {
    ...edit, version: after.version, idempotencyKey: 'clear',
    choice: { kind: 'resources', resources: [{ key: 'customerIds', handles: [] }] },
  }));
  const pending = await adsRow(call);
  assert.equal(pending.resourcePicker, 'resources');
  assert.equal(pending.connectionHealth.fix.tool, 'get_connection_access');
  structured(await call('set_connection_access', edit));
  assert.equal((await stored(f, teamId)).ads.lifecycle, 'pending');
});

test('a shutdown while the provider responds cannot commit half a resource edit', async (t) => {
  const { call, f, teamId } = await harness(t, 'atomic-resources', { service: ({ config, settings }) => ({
    connectionAccounts: new ConnectionAccountService({ config, settings, managedProviders: createManagedConnectionProviderRegistry([{
      id: 'composio',
      async discoverResources() { return { resources: [{ providerRef: '2222222222', label: 'Second' }] }; },
      async validate() { await config.updateAgent(AGENT, { enabled: false }); },
      async execute() { return { data: {} }; }, async revoke() {},
    }]) }),
  }) });
  const target = { agentId: AGENT, connectionId: ADS };
  await f.config.putAgentConnectionBinding({ ...(await stored(f, teamId)).adsBinding, resourceConstraints: {} });
  const before = await stored(f, teamId);
  const read = structured(await call('get_connection_access', target));
  const edit = { ...target, version: read.version, idempotencyKey: 'shutdown',
    choice: { kind: 'resources', resources: [{ key: 'customerIds', handles: [read.choices[0].handle] }] } };
  errorOf(await call('set_connection_access', edit), 'changed_since_read');
  assert.equal((await f.config.getAgent(AGENT)).enabled, false);
  errorOf(await call('set_connection_access', { ...edit, idempotencyKey: 'off' }), 'not_allowed');
  assert.deepEqual(await stored(f, teamId), before);
});

test('Notion choices page safely and an incomplete listing cannot silently drop the chosen page', async (t) => {
  let complete = true;
  const pages = Array.from({ length: 18 }, (_, i) => ({
    id: '00000000-0000-0000-0000-' + String(i + 1).padStart(12, '0'), label: 'Page ' + i, kind: 'page' as const,
  }));
  const { call, f, teamId } = await harness(t, 'notion-picker', { service: ({ config, settings }) => ({
    connectionAccounts: new ConnectionAccountService({ config, settings, managedProviders: createManagedConnectionProviderRegistry([{
      id: 'composio',
      async listPages() { return { pages, complete }; },
      async validate() {}, async execute() { return { data: {} }; }, async revoke() {},
    }]) }),
  }) });
  await seedSharedNotion(f, teamId);
  const target = { agentId: AGENT, connectionId: NOTION };
  const picker = structured(await call('show_access_picker', { agentId: AGENT }));
  assert.ok(picker.connections.some((item: { connectionId: string; resourcePicker: string }) =>
    item.connectionId === NOTION && item.resourcePicker === 'pages'));
  assert.equal('instructions' in picker, false);
  const read = structured(await call('get_connection_access', target));
  assert.equal(read.complete, false);
  assert.doesNotMatch(JSON.stringify(read), /00000000-0000|ca_notion/);
  const rest = structured(await call('get_connection_access', { ...target, offset: read.nextOffset }));
  assert.equal(rest.complete, true);
  assert.equal(rest.choices.length + read.choices.length, 18);
  const chosen = rest.choices[0].handle;
  const choice = { kind: 'pages', mode: 'only', pages: [chosen] };
  structured(await call('set_connection_access', { ...target, version: read.version, choice, idempotencyKey: 'page' }));
  const after = structured(await call('get_connection_access', { ...target, offset: read.nextOffset }));
  assert.equal(after.mode, 'only');
  assert.equal(after.choices[0].chosen, true);
  assert.equal(after.choices[1].chosen, false);
  const before = await notion(f, teamId, NOTION);
  complete = false;
  errorOf(await call('set_connection_access', { ...target, version: after.version,
    choice: { ...choice, pages: [] }, idempotencyKey: 'lost-page' }), 'changed_since_read');
  assert.deepEqual(await notion(f, teamId, NOTION), before);
  assert.equal((await notion(f, teamId, NOTION_SIBLING)).binding.resourceConstraints?.notionPages, undefined);
});

test('Google file search, narrow, readback, and concurrent removal never restore an old choice', async (t) => {
  const id = 'synthetic_google_file';
  const mimeType = 'application/vnd.google-apps.spreadsheet';
  const { call, f, teamId } = await harness(t, 'file-picker', { service: ({ config, settings }) => ({
    connectionAccounts: new ConnectionAccountService({ config, settings, managedProviders: createManagedConnectionProviderRegistry([{
      id: 'composio',
      googleFiles: {
        async canSearch() { return true; },
        async search() { return [{ id: id as import('../src/connections/google-files.ts').GoogleFileId, name: 'Budget', mimeType }]; },
        async describe() { return { kind: 'found', name: 'Budget', mimeType }; },
      },
      async validate() {}, async execute() { return { data: {} }; }, async revoke() {},
    }]) }),
  }) });
  const target = { agentId: AGENT, connectionId: 'connection_google' };
  const { ads } = await stored(f, teamId);
  assert.equal(ads.policy.kind, 'managed');
  const allowedCapabilities = ['sheets.values.get'];
  await f.config.putConnectionAccount({ ...ads, id: target.connectionId, secretRefId: 'other_secret',
    policy: { ...ads.policy, toolkit: 'googlesheets', accountRef: 'ca_sheets', allowedCapabilities, resourceConstraints: {} },
  });
  await f.config.putAgentConnectionBinding({ agentId: AGENT, connectionAccountId: target.connectionId,
    providerId: 'google', allowedCapabilities, enabled: true });
  const found = structured(await call('get_connection_access', { ...target, query: 'Budget' }));
  const link = found.choices[0].handle;
  assert.match(link, /^https:\/\/docs.google.com/);
  const choice = { kind: 'files', mode: 'only', add: [link], remove: [] };
  structured(await call('set_connection_access', { ...target, choice, version: found.version, idempotencyKey: 'limit' }));
  const selected = structured(await call('get_connection_access', target));
  assert.equal(selected.mode, 'only');
  assert.equal(selected.choices[0].handle, link);
  const save = f.config.putAgentConnectionBindingIfUnchanged.bind(f.config);
  t.mock.method(f.config, 'putAgentConnectionBindingIfUnchanged', async (...args: Parameters<typeof save>) => {
    await f.config.putAgentConnectionBinding({ ...args[0], resourceConstraints: { googleFiles: [] } });
    return save(...args);
  });
  errorOf(await call('set_connection_access', { ...target, version: selected.version,
    choice: { kind: 'files', mode: 'all' }, idempotencyKey: 'racing' }), 'changed_since_read');
  const final = structured(await call('get_connection_access', target));
  assert.equal(final.mode, 'only');
  assert.deepEqual(final.choices, []);
});

test('get_agent treats a legacy empty managed binding as having no selected tools', async (t) => {
  const { f, call, teamId } = await harness(t, 'empty-binding');
  await f.config.putAgentConnectionBinding({ ...(await stored(f, teamId)).adsBinding, allowedCapabilities: [] });
  assert.deepEqual(await mountedTools(f, teamId, AGENT), []);
  assert.deepEqual((await adsRow(call)).managedTools.names, []);
});

test('a lost managed replacement response can be replayed only for that exact call', async (t) => {
  const { f, call, teamId } = await harness(t, 'replace-retry');
  const selection = (await adsRow(call)).managedTools;
  const input = {
    agentId: AGENT, connectionId: ADS, version: await version(call), idempotencyKey: 'replace',
    changes: { managedTools: { version: selection.version, names: [selection.names[0]] } },
  };
  const result = structured(await call('update_connection', input));
  assert.equal(result.status, 'done');
  const saved = await stored(f, teamId);
  assert.deepEqual(structured(await call('update_connection', input)), result);
  errorOf(await call('update_connection', { ...input, idempotencyKey: 'different' }), 'changed_since_read');
  errorOf(await call('update_connection', { ...input, changes: { managedTools: {
    version: (await adsRow(call)).managedTools.version, names: [selection.names[1]],
  } } }), 'key_reused');
  assert.deepEqual(await stored(f, teamId), saved);
});

test('the plugin can narrow managed tools without altering chosen customers, other Agents or a later edit', async (t) => {
  const { f, call, teamId } = await harness(t, 'select-tools');
  const before = await stored(f, teamId);
  const selection = (await adsRow(call)).managedTools;
  assert.deepEqual([...selection.names].sort(), (await mountedTools(f, teamId, AGENT)).sort());
  const change = async (names: string[], idempotencyKey: string) => call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call), idempotencyKey,
    changes: { managedTools: { version: selection.version, names } },
  });
  errorOf(await change(['google_ads_pause_campaign'], 'no-upgrade'), 'invalid_input');
  errorOf(await change([], 'no-empty'), 'invalid_input');
  const kept = [selection.names[0]];
  assert.equal(structured(await change(kept, 'keep-one')).status, 'done');
  assert.deepEqual(await mountedTools(f, teamId, AGENT), kept);
  errorOf(await change(selection.names, 'stale'), 'changed_since_read');
  const after = await stored(f, teamId);
  assert.deepEqual(after.adsBinding.resourceConstraints, CHOSEN);
  assert.deepEqual(after.otherBinding, before.otherBinding);
  assert.deepEqual(after.ads.policy, before.ads.policy);
  assert.deepEqual((await adsRow(call)).managedTools.names, kept);
});

test('addTools grants a managed connection\'s missing report on its account and this Agent\'s binding only, and the next run mounts it', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-report');
  const before = await stored(f, teamId);
  assert.equal((await mountedTools(f, teamId, AGENT)).includes(REPORT), false);

  // The only read this Agent lacks is the report its connection predates.
  assert.deepEqual((await adsRow(call)).availableTools, [{ name: REPORT }]);

  const logged = addsLogged(t);
  const added = structured(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT] }, idempotencyKey: 'add-report',
  }));
  assert.equal(added.status, 'done', JSON.stringify(added));
  assert.equal(added.summary, `Ads Desk can now use ${REPORT} on Google Ads · Team.`);
  assert.equal(added.agent.agentId, AGENT);
  // One line for operators: who added what to which connection and Agent, and nothing from the provider.
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [{
    event: 'chickpea.managed_connection.capabilities_added',
    connectionAccountId: ADS,
    agentId: AGENT,
    actorMembershipId: f.owner.membership.id,
    capabilities: ['ads.budgets.changes'],
  }]);
  assert.doesNotMatch(logged.join('\n'), /ca_ads|1234567890|customer_synthetic|secret_/);

  const after = await stored(f, teamId);
  assert.deepEqual(capabilitiesOf(after.ads), [...READS, 'ads.budgets.changes']);
  assert.deepEqual(after.adsBinding.allowedCapabilities, [...READS, 'ads.budgets.changes']);
  // Its chosen customers and its sign-in stay exactly as they were.
  const { allowedCapabilities: _was, ...keptPolicy } = before.ads.policy as ConnectionAccountManagedPolicy;
  const { allowedCapabilities: _now, ...nowPolicy } = after.ads.policy as ConnectionAccountManagedPolicy;
  assert.deepEqual(nowPolicy, keptPolicy);
  assert.deepEqual(after.adsBinding.resourceConstraints, CHOSEN);
  assert.equal(after.ads.lifecycle, 'ready');
  // The other Agent's own Google Ads connection keeps its ceiling and binding.
  assert.deepEqual(after.other, before.other);
  assert.deepEqual(after.otherBinding, before.otherBinding);

  assert.ok((await mountedTools(f, teamId, AGENT)).includes(REPORT));
  assert.equal((await mountedTools(f, teamId, OTHER)).includes(REPORT), false);

  assert.equal((await adsRow(call)).availableTools, undefined, 'nothing left to add');
  assert.deepEqual((await adsRow(call, OTHER)).availableTools, [{ name: REPORT }]);

  // A tool it already has is a no-op, not an error.
  const again = structured(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT] }, idempotencyKey: 'add-report-again',
  }));
  assert.equal(again.status, 'unchanged');
  assert.equal(again.summary, `Ads Desk already has ${REPORT} on Google Ads · Team, so nothing changed.`);
  assert.equal((await stored(f, teamId)).ads.revision, after.ads.revision);
  assert.equal(logged.length, 1, 'a tool it already has logs nothing');
});

// The maintainer's 2026-12-15 ruling: the plugin turns on what Admin's tool editor could, writes included (#1007's promotion writes).
test('a sign-in issued for writing takes a write from addTools, as in Admin, and the next run mounts it', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-write');
  // A sign-in recorded on the write lane, as one Composio issued for writing.
  await resignIn(f, teamId, { signIn: { accessLane: 'write', signedBy: f.owner.membership.id } });
  assert.deepEqual((await adsRow(call)).availableTools, [{ name: REPORT }, ...WRITES.map(({ toolName }) => ({ name: toolName }))],
    'every tool the write sign-in covers is offered, in catalog order');
  const before = await stored(f, teamId);
  const logged = addsLogged(t);

  const added = structured(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT, 'google_ads_schedule_promotions', 'google_ads_unschedule_promotion'] }, idempotencyKey: 'add-write',
  }));
  assert.equal(added.status, 'done', JSON.stringify(added));
  assert.equal(added.summary,
    `Ads Desk can now use ${REPORT}, google_ads_schedule_promotions, google_ads_unschedule_promotion on Google Ads · Team.`);
  const granted = ['ads.budgets.changes', 'ads.promotions.schedule', 'ads.promotions.unschedule'];
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [{
    event: 'chickpea.managed_connection.capabilities_added',
    connectionAccountId: ADS, agentId: AGENT, actorMembershipId: f.owner.membership.id, capabilities: granted,
  }]);
  const after = await stored(f, teamId);
  assert.deepEqual(capabilitiesOf(after.ads), [...READS, ...granted]);
  assert.deepEqual(after.adsBinding.allowedCapabilities, [...READS, ...granted]);
  // Its sign-in, its lane and its chosen customers stay; the other Agent's connection is untouched.
  const { allowedCapabilities: _was, ...keptPolicy } = before.ads.policy as ConnectionAccountManagedPolicy;
  const { allowedCapabilities: _now, ...nowPolicy } = after.ads.policy as ConnectionAccountManagedPolicy;
  assert.deepEqual(nowPolicy, keptPolicy);
  assert.deepEqual(after.adsBinding.resourceConstraints, CHOSEN);
  assert.deepEqual(after.other, before.other);
  assert.deepEqual(after.otherBinding, before.otherBinding);

  const mounted = await mountedTools(f, teamId, AGENT);
  assert.ok(mounted.includes('google_ads_schedule_promotions') && mounted.includes('google_ads_unschedule_promotion'), mounted.join());
  assert.equal((await mountedTools(f, teamId, OTHER)).includes('google_ads_schedule_promotions'), false);
  assert.deepEqual((await adsRow(call)).availableTools,
    WRITES.filter(({ id }) => !granted.includes(id)).map(({ toolName }) => ({ name: toolName })));
});

test('addTools refuses an unknown tool, a write on a read sign-in, a connection that is not ready, and an actor without authority, before any write', async (t) => {
  const { f, as, call, teamId } = await harness(t, 'add-refusals', { member: true });
  const before = await stored(f, teamId);
  const add = (addTools: string[], key: string, caller = call) => version(call).then((current) => caller('update_connection', {
    agentId: AGENT, connectionId: ADS, version: current, changes: { addTools }, idempotencyKey: key,
  }));
  const unchanged = async () => {
    const now = await stored(f, teamId);
    assert.deepEqual(now.ads, before.ads);
    assert.deepEqual(now.adsBinding, before.adsBinding);
  };

  const unknown = errorOf(await add(['google_ads_delete_everything', REPORT], 'unknown'), 'invalid_input');
  assert.equal(unknown.message, 'Google Ads has no tool called google_ads_delete_everything, so nothing changed.');
  assert.equal(unknown.nextStep, `Add only a tool get_agent lists in this connection's availableTools: ${REPORT}.`);
  await unchanged();

  assert.deepEqual((await adsRow(call)).availableTools, [{ name: REPORT }], 'a read sign-in offers no write');
  const write = errorOf(await add([REPORT, 'google_ads_schedule_promotions'], 'write'), 'invalid_input');
  assert.equal(write.message,
    'google_ads_schedule_promotions changes things in Google Ads, and Google Ads · Team was signed in to read only, so nothing changed.');
  assert.equal(write.nextStep, NEW_WRITE_SIGN_IN);
  const writes = errorOf(await add(['google_ads_schedule_promotions', 'google_ads_unschedule_promotion'], 'writes'), 'invalid_input');
  assert.match(writes.message, /^google_ads_schedule_promotions, google_ads_unschedule_promotion change things in Google Ads,/);
  assert.equal(writes.nextStep, NEW_WRITE_SIGN_IN);
  await unchanged();

  const stale = errorOf(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: structured(await call('get_agent', { agentId: OTHER })).version,
    changes: { addTools: [REPORT] }, idempotencyKey: 'stale',
  }), 'changed_since_read');
  assert.equal(stale.message, 'Ads Desk changed since you read it, so nothing changed.');
  await unchanged();

  const member = errorOf(await add([REPORT], 'member', as('admin')), 'not_allowed');
  assert.equal(member.message, 'Only an Owner or Admin can add tools to Google Ads · Team, a team connection.');
  await unchanged();

  // Not ready: it needs to be signed in again.
  const ads = (await stored(f, teamId)).ads;
  await f.config.putConnectionAccount({ ...ads, lifecycle: 'needs_attention' }, ads.revision);
  const broken = (await stored(f, teamId)).ads;
  assert.equal((await adsRow(call)).availableTools, undefined, 'a connection that is not ready offers nothing');
  const notReady = errorOf(await add([REPORT], 'not-ready'), 'invalid_input');
  assert.equal(notReady.message, 'Google Ads · Team isn\'t ready, so no tool was added.');
  assert.match(notReady.nextStep, /reconnect_service/);
  const now = await stored(f, teamId);
  assert.deepEqual(now.ads, broken);
  assert.deepEqual(now.adsBinding, before.adsBinding);
});

test('addTools on a managed connection goes alone', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-shape');
  const before = await stored(f, teamId);
  const mixed = errorOf(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT], readTools: [REPORT] }, idempotencyKey: 'mixed',
  }), 'invalid_input');
  assert.equal(mixed.message, 'addTools goes alone in changes, without checkPath, so nothing changed.');
  const after = await stored(f, teamId);
  assert.deepEqual(after.ads, before.ads);
  assert.deepEqual(after.adsBinding, before.adsBinding);
});

// Defect caught: every addTools went to the managed handler, which refused a custom MCP server's and any sent beside refreshTools.
test('addTools reaches each kind\'s handler: a managed service\'s catalog read, and a custom MCP server\'s tool beside refreshTools', async (t) => {
  const listings: Array<readonly string[]> = [];
  const { f, call, teamId } = await harness(t, 'add-route', {
    service: {
      listConnectionTools: async ({ grantedTools }): Promise<ManagedMcpListing> => {
        listings.push(grantedTools);
        return { ok: true, listing: { tools: [{ name: 'docs_search' }, { name: 'docs_fetch' }], total: 2 } };
      },
    },
  });
  const docs = await f.config.putConnectionAccount({
    id: `connection_${'e'.repeat(32)}`, workspaceId: teamId, ownerKind: 'team', providerId: 'docs', label: 'Synthetic Docs',
    lifecycle: 'ready', createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_docs',
    policy: {
      kind: 'mcp', url: 'https://mcp.docs.example/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: [{ name: 'docs_search' }, { name: 'docs_fetch' }], allowedTools: ['docs_search'],
      toolsListed: { at: Date.now() - 60 * 60_000, total: 2 },
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: docs.id, providerId: 'docs', allowedCapabilities: [], enabled: true,
  });
  const docsGrant = async () => {
    const account = (await f.config.listConnectionAccounts(teamId)).find(({ id }) => id === docs.id)!;
    return account.policy.kind === 'mcp' ? account.policy.allowedTools : undefined;
  };
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const custom = agent.connections.find(({ kind }: { kind: string }) => kind === 'custom_mcp');
  const before = await stored(f, teamId);

  const listed = structured(await call('update_connection', {
    agentId: AGENT, connectionId: custom.connectionId, version: agent.version,
    changes: { addTools: ['docs_fetch'], refreshTools: true }, idempotencyKey: 'route-custom',
  }));
  assert.equal(listed.summary, 'Added docs_fetch to the tools the Agent may use.', JSON.stringify(listed));
  assert.deepEqual(await docsGrant(), ['docs_search', 'docs_fetch']);
  assert.equal(listings.length, 1, 'refreshTools listed the server');
  assert.deepEqual(await stored(f, teamId), before, 'the managed connection is untouched');

  const added = structured(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT] }, idempotencyKey: 'route-managed',
  }));
  assert.equal(added.summary, `Ads Desk can now use ${REPORT} on Google Ads · Team.`);
  const after = await stored(f, teamId);
  assert.deepEqual(capabilitiesOf(after.ads), [...READS, 'ads.budgets.changes']);
  assert.deepEqual(after.adsBinding.allowedCapabilities, [...READS, 'ads.budgets.changes']);
  assert.deepEqual(await docsGrant(), ['docs_search', 'docs_fetch'], 'the MCP server is untouched');
  assert.equal(listings.length, 1, 'a managed add lists no MCP server');
});

test('a reconnect between addTools\' read and its write wins, and nothing is half-written', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-race');
  const before = await stored(f, teamId);
  const put = f.config.putConnectionAccount.bind(f.config);
  let raced = false;
  t.mock.method(f.config, 'putConnectionAccount', async (...args: Parameters<typeof put>) => {
    if (!raced && args[0].id === ADS) {
      raced = true;
      // A reconnect lands first: a new remote account on the same lane, with the ceiling it had.
      await resignIn(f, teamId, { accountRef: 'ca_ads_reconnected' });
    }
    return put(...args);
  });
  const lost = errorOf(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT] }, idempotencyKey: 'race',
  }), 'changed_since_read');
  assert.equal(lost.message, 'Google Ads · Team changed while its tools were being added, so Ads Desk didn\'t get them.');
  assert.equal(lost.retryable, true);
  assert.ok(raced);

  const after = await stored(f, teamId);
  assert.equal((after.ads.policy as ConnectionAccountManagedPolicy).accountRef, 'ca_ads_reconnected');
  assert.deepEqual(capabilitiesOf(after.ads), READS);
  assert.deepEqual(after.adsBinding, before.adsBinding);
  assert.equal((await mountedTools(f, teamId, AGENT)).includes(REPORT), false);
});

test('a binding changed between addTools\' read and its write is kept, and this Agent gains nothing', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-binding-race');
  const put = f.config.putConnectionAccount.bind(f.config);
  const narrowed = { ...(await stored(f, teamId)).adsBinding, allowedCapabilities: READS.slice(0, 2) };
  t.mock.method(f.config, 'putConnectionAccount', async (...args: Parameters<typeof put>) => {
    // Admin's tool editor narrows this Agent first.
    if (args[0].id === ADS) await f.config.putAgentConnectionBinding(narrowed);
    return put(...args);
  });
  errorOf(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: [REPORT] }, idempotencyKey: 'binding-race',
  }), 'changed_since_read');
  assert.deepEqual((await stored(f, teamId)).adsBinding.allowedCapabilities, READS.slice(0, 2));
  assert.equal((await mountedTools(f, teamId, AGENT)).includes(REPORT), false);
});

for (const change of ['selection', 'account'] as const) {
  test(`a managed replacement never overwrites a concurrent ${change} change after saving the ceiling`, async (t) => {
    const { f, call, teamId } = await harness(t, `replace-race-${change}`);
    const selection = (await adsRow(call)).managedTools;
    const put = f.config.putAgentConnectionBindingIfUnchanged.bind(f.config);
    let raced = false;
    t.mock.method(f.config, 'putAgentConnectionBindingIfUnchanged', async (...args: Parameters<typeof put>) => {
      if (!raced) {
        raced = true;
        const { ads, adsBinding } = await stored(f, teamId);
        if (change === 'selection') {
          await f.config.putAgentConnectionBinding({ ...adsBinding, allowedCapabilities: READS.slice(0, 1) });
        } else {
          await f.config.putConnectionAccount({ ...ads, label: 'Edited' }, ads.revision);
        }
      }
      return put(...args);
    });
    errorOf(await call('update_connection', {
      agentId: AGENT, connectionId: ADS, version: await version(call), idempotencyKey: 'replace-race',
      changes: { managedTools: { version: selection.version, names: [selection.names[1]] } },
    }), 'changed_since_read');
    assert.ok(raced);
    assert.deepEqual((await stored(f, teamId)).adsBinding.allowedCapabilities, change === 'selection' ? READS.slice(0, 1) : READS);
  });
}

test('the store refuses a capability its connector lacks, none at all, and another member\'s personal connection, before any write', async (t) => {
  const { f, teamId } = await harness(t, 'add-store');
  // The Admin's own Google Ads, bound to the same Agent.
  const personal = await f.config.putConnectionAccount({
    id: 'connection_ads_personal', workspaceId: teamId, ownerKind: 'member', ownerMembershipId: f.admin.membership.id,
    providerId: 'google', label: 'Google Ads · Personal', lifecycle: 'ready', createdByMembershipId: f.admin.membership.id,
    secretRefId: 'secret_ads_personal',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'googleads', principalRef: 'chickpea:membership:admin',
      accountRef: 'ca_ads_personal', allowedCapabilities: READS, resourceConstraints: CUSTOMERS,
      signIn: { accessLane: 'read', signedBy: f.admin.membership.id },
    },
  });
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: personal.id, providerId: 'google',
    allowedCapabilities: READS, resourceConstraints: CHOSEN, enabled: true,
  });
  const before = await stored(f, teamId);
  const ownerPrincipal = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    role: 'owner' as const, authenticatorKind: 'mcp', credentialId: 'test', correlationId: 'test', machine: false,
  };
  const accounts = new ConnectionAccountService({ config: f.config, settings: f.settings });
  for (const [capabilities, code] of [
    [['gmail.messages.send'], 'not_allowed'],
    [[], 'empty'],
    [['ads.budgets.changes', 'ads.budgets.update_amount'], 'read_sign_in'],
  ] as const) {
    await assert.rejects(
      accounts.addManagedCapabilities({ principal: ownerPrincipal, agentId: AGENT, connectionAccountId: ADS, capabilities }),
      (error: unknown) => error instanceof ManagedCapabilityChoiceError && error.code === code,
    );
  }
  // An Owner may narrow a member's personal connection in Admin, but widening its sign-in's use is its owner's call.
  await assert.rejects(
    accounts.addManagedCapabilities({
      principal: ownerPrincipal, agentId: AGENT, connectionAccountId: personal.id, capabilities: ['ads.budgets.changes'],
    }),
    AuthorizationError,
  );
  const after = await stored(f, teamId);
  assert.deepEqual(after.ads, before.ads);
  assert.deepEqual(after.adsBinding, before.adsBinding);
  const kept = (await f.config.listConnectionAccounts(teamId)).find(({ id }) => id === personal.id)!;
  assert.deepEqual(capabilitiesOf(kept), READS);
  assert.deepEqual((await f.config.getAgentConnectionBindingForAccount(personal.id))!.allowedCapabilities, READS);
  assert.deepEqual(
    await accounts.addManagedCapabilities({
      principal: { ...ownerPrincipal, userId: f.admin.user.id, membershipId: f.admin.membership.id, role: 'admin' },
      agentId: AGENT, connectionAccountId: personal.id, capabilities: ['ads.budgets.changes'],
    }),
    ['ads.budgets.changes'],
    'its owner may',
  );
});

const NOTION = 'connection_notion_desk';
const NOTION_SIBLING = 'connection_notion_other';
const NOTION_READS = ['notion.content.search', 'notion.pages.get'];

/**
 * AGENT's and OTHER's Notion accounts on one shared sign-in, as reuseSignIn
 * leaves them. With no `lane`, a sign-in from before its lane was recorded.
 */
async function seedSharedNotion(
  f: ManagementAdapterFixture,
  teamId: string,
  options: { lane?: 'read' | 'write'; siblingAlso?: string[]; unusedFirst?: boolean } = {},
): Promise<void> {
  const row = (agentId: string, id: string, capabilities: string[]) => ({
    account: {
      id, workspaceId: teamId, ownerKind: 'team' as const, providerId: 'notion', label: 'Notion · Team',
      lifecycle: 'ready' as const, createdByMembershipId: f.owner.membership.id, secretRefId: `secret_${id}`,
      policy: {
        kind: 'managed' as const, adapterId: 'composio', toolkit: 'notion', principalRef: 'chickpea:organization:test',
        accountRef: 'ca_notion_synthetic', allowedCapabilities: capabilities,
        ...(options.lane
          ? { signIn: { accessLane: options.lane, signedBy: f.owner.membership.id, person: `member:${f.owner.membership.id}` } }
          : {}),
      },
    },
    binding: { agentId, connectionAccountId: id, providerId: 'notion', allowedCapabilities: capabilities, enabled: true },
  });
  const first = row(AGENT, NOTION, NOTION_READS);
  const created = await f.config.putConnectionAccount(first.account);
  if (!options.unusedFirst) await f.config.putAgentConnectionBinding(first.binding);
  await f.config.applySignInGroup({
    adapterId: 'composio',
    accountRef: 'ca_notion_synthetic',
    members: [{ connectionAccountId: NOTION, expectedRevision: created.revision }],
    shared: signInGroupPolicy(created.policy as ConnectionAccountManagedPolicy),
    join: row(OTHER, NOTION_SIBLING, [...NOTION_READS, ...(options.siblingAlso ?? [])]),
  });
}

async function notion(f: ManagementAdapterFixture, teamId: string, id: string) {
  return {
    account: (await f.config.listConnectionAccounts(teamId)).find((candidate) => candidate.id === id)!,
    binding: (await f.config.getAgentConnectionBindingForAccount(id))!,
  };
}

function addToNotion(call: Call, tool: string, key: string): Promise<ToolResult> {
  return version(call).then((current) => call('update_connection', {
    agentId: AGENT, connectionId: NOTION, version: current, changes: { addTools: [tool] }, idempotencyKey: key,
  }));
}

test('addTools on a shared sign-in changes this Agent\'s account and binding, never the other Agent\'s on it', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-shared');
  await seedSharedNotion(f, teamId, { lane: 'read' });
  const sibling = await notion(f, teamId, NOTION_SIBLING);

  assert.equal(structured(await addToNotion(call, 'notion_get_database', 'shared')).status, 'done');

  const mine = await notion(f, teamId, NOTION);
  assert.deepEqual(capabilitiesOf(mine.account), [...NOTION_READS, 'notion.databases.get']);
  assert.deepEqual(mine.binding.allowedCapabilities, [...NOTION_READS, 'notion.databases.get']);
  assert.deepEqual(await notion(f, teamId, NOTION_SIBLING), sibling);
  assert.equal((await mountedTools(f, teamId, OTHER)).includes('notion_get_database'), false);
});

test('a sign-in from before its lane was recorded takes a write when an account on it already writes, as in Admin, and only reads otherwise', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-legacy-write');
  // No account on the sign-in writes, so it was issued for reading.
  await seedSharedNotion(f, teamId);
  const before = await notion(f, teamId, NOTION);
  const refused = errorOf(await addToNotion(call, 'notion_create_page', 'legacy-read'), 'invalid_input');
  assert.equal(refused.message, 'notion_create_page changes things in Notion, and Notion · Team was signed in to read only, so nothing changed.');
  assert.deepEqual(await notion(f, teamId, NOTION), before);
});

test('a sign-in from before its lane was recorded, on which another Agent\'s account writes, gives this Agent the write', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-legacy-shared-write');
  // The other Agent's account on the same sign-in creates pages, so the sign-in was issued for writing.
  await seedSharedNotion(f, teamId, { siblingAlso: ['notion.pages.create'] });
  const sibling = await notion(f, teamId, NOTION_SIBLING);
  assert.equal(structured(await addToNotion(call, 'notion_create_page', 'legacy-write')).status, 'done');
  const mine = await notion(f, teamId, NOTION);
  assert.deepEqual(capabilitiesOf(mine.account), [...NOTION_READS, 'notion.pages.create']);
  assert.deepEqual(mine.binding.allowedCapabilities, [...NOTION_READS, 'notion.pages.create']);
  assert.deepEqual(await notion(f, teamId, NOTION_SIBLING), sibling);
});

test('addTools turns back on a write the account allows for this Agent, and takes no capability ID or other casing for a tool name', async (t) => {
  const { f, call, teamId } = await harness(t, 'add-write-off');
  // A write sign-in whose account allows every write, with this Agent narrowed to reads, as Admin's tool editor leaves it.
  await resignIn(f, teamId, { signIn: { accessLane: 'write', signedBy: f.owner.membership.id } });
  const account = (await stored(f, teamId)).ads;
  const ceiling = [...READS, ...WRITES.map(({ id }) => id)];
  await f.config.putConnectionAccount({
    ...account,
    policy: { ...(account.policy as ConnectionAccountManagedPolicy), allowedCapabilities: ceiling },
  }, account.revision);
  const before = await stored(f, teamId);
  assert.deepEqual(before.adsBinding.allowedCapabilities, READS);

  const logged = addsLogged(t);
  for (const [addTools, message] of [
    [['ads.budgets.update_amount'], /^Google Ads has no tool called ads\.budgets\.update_amount,/],
    [[REPORT, 'GOOGLE_ADS_UPDATE_BUDGET'], /^Google Ads has no tool called GOOGLE_ADS_UPDATE_BUDGET,/],
  ] as const) {
    const refused = errorOf(await call('update_connection', {
      agentId: AGENT, connectionId: ADS, version: await version(call),
      changes: { addTools }, idempotencyKey: `write-off-${addTools.join()}`.slice(0, 60),
    }), 'invalid_input');
    assert.match(refused.message, message);
    assert.deepEqual(await stored(f, teamId), before, addTools.join());
  }
  assert.deepEqual(logged, []);

  assert.equal(structured(await call('update_connection', {
    agentId: AGENT, connectionId: ADS, version: await version(call),
    changes: { addTools: ['google_ads_update_budget', 'google_ads_update_budget'] }, idempotencyKey: 'write-on',
  })).status, 'done');
  const after = await stored(f, teamId);
  assert.deepEqual(capabilitiesOf(after.ads), ceiling, 'the ceiling already allowed it');
  assert.deepEqual(after.adsBinding.allowedCapabilities, [...READS, 'ads.budgets.update_amount']);
  assert.deepEqual(logged.map((line) => JSON.parse(line).capabilities), [['ads.budgets.update_amount']]);
});

test('a write on a personal connection is added by its owner only', async (t) => {
  const { f, as, call, teamId } = await harness(t, 'add-personal-write');
  // The Admin's own Google Ads, signed in for writing, bound to the same Agent.
  const personal = await f.config.putConnectionAccount({
    id: 'connection_ads_personal', workspaceId: teamId, ownerKind: 'member', ownerMembershipId: f.admin.membership.id,
    providerId: 'google', label: 'Google Ads · Personal', lifecycle: 'ready', createdByMembershipId: f.admin.membership.id,
    secretRefId: 'secret_ads_personal',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'googleads', principalRef: 'chickpea:membership:admin',
      accountRef: 'ca_ads_personal', allowedCapabilities: READS, resourceConstraints: CUSTOMERS,
      signIn: { accessLane: 'write', signedBy: f.admin.membership.id },
    },
  });
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: personal.id, providerId: 'google',
    allowedCapabilities: READS, resourceConstraints: CHOSEN, enabled: true,
  });
  const read = async () => ({
    account: (await f.config.listConnectionAccounts(teamId)).find(({ id }) => id === personal.id)!,
    binding: (await f.config.getAgentConnectionBindingForAccount(personal.id))!,
  });
  const before = await read();
  const addAs = async (caller: Call, key: string) => caller('update_connection', {
    agentId: AGENT, connectionId: personal.id, version: structured(await caller('get_agent', { agentId: AGENT })).version,
    changes: { addTools: ['google_ads_schedule_promotions'] }, idempotencyKey: key,
  });

  // The Owner doesn't see another member's own connection, so the plugin refuses before the store's owner check.
  errorOf(await addAs(call, 'personal-owner'), 'not_found');
  assert.deepEqual(await read(), before);
  const ownerPrincipal = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    role: 'owner' as const, authenticatorKind: 'mcp', credentialId: 'test', correlationId: 'test', machine: false,
  };
  await assert.rejects(new ConnectionAccountService({ config: f.config, settings: f.settings }).addManagedCapabilities({
    principal: ownerPrincipal, agentId: AGENT, connectionAccountId: personal.id, capabilities: ['ads.promotions.schedule'],
  }), AuthorizationError);
  assert.deepEqual(await read(), before);

  assert.equal(structured(await addAs(as('admin'), 'personal-its-owner')).status, 'done');
  const after = await read();
  assert.deepEqual(capabilitiesOf(after.account), [...READS, 'ads.promotions.schedule']);
  assert.deepEqual(after.binding.allowedCapabilities, [...READS, 'ads.promotions.schedule']);
});

test('get_agent lists the connections as they are when reading the tools they could add fails', async (t) => {
  const { f, call } = await harness(t, 'available-fails');
  assert.deepEqual((await adsRow(call)).availableTools, [{ name: REPORT }]);
  // Its edit rights went between the workspace read and this one.
  t.mock.method(f.service, 'agentReader', async () => {
    throw new ManagementError('forbidden', 'You can no longer change this Agent.');
  });
  const row = await adsRow(call);
  assert.equal(row.status, 'ready');
  assert.equal('availableTools' in row, false);
});
