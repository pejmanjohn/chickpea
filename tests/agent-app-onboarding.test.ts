import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { configureHostedGithub, configureHostedGithubConnect, resetHostedGithubForTests } from '../src/config/hosted-github.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { rotateInstallationModelCredential } from '../src/config/model-credential-refs.ts';
import {
  beginOnboardingJourney,
  ONBOARDING_JOURNEY_KEY,
  parseOnboardingJourney,
  readOnboardingJourney,
  selectOnboardingProvider,
  startOnboardingTry,
} from '../src/config/onboarding-state.ts';
import { invalidateProviderKeyCache } from '../src/config/provider-keys.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { type AgentSlackAppsHost, configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { V0146_JOURNEYS } from './helpers/onboarding-journeys.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

/**
 * Hosted onboarding's optional Slack apps and Connect GitHub steps are
 * retired: Connect agent follows the model wherever the host offers either.
 * Journeys stored at those steps still read, and starting Try still writes
 * both of their fields for an older Worker in a canary.
 */

const TOKEN = 'agent-app-onboarding-token';
const TEAM = 'TONBOARD';
const HOSTED = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: `inst_${'0123456789abcdef'.repeat(2)}` });
const HOST: AgentSlackAppsHost = {
  requestUrls: () => ({ events: 'https://cloud.test/e', interactions: 'https://cloud.test/i' }),
  redirectUri: 'https://cloud.test/slack/agent-apps/callback',
  allowUrl: (agentId) => `https://cloud.test/slack/agent-apps/allow/${agentId}`,
  addUrl: (agentId) => `https://cloud.test/slack/agent-apps/add/${agentId}`,
};
const GITHUB_APP = { appId: '900100', appSlug: 'chickpea-test', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----', botUserId: 900_200 };

type Env = Record<string, unknown> | null;
type View = { stage: string; revision: string } & Record<string, unknown>;

function principal(role: AuthPrincipal['role'], ids: Partial<AuthPrincipal> = {}): AuthPrincipal {
  return {
    userId: `user_${role}`, membershipId: `membership_${role}`, organizationId: 'org_test', role,
    authenticatorKind: 'test_slack_session', credentialId: `session_${role}`, correlationId: `request_${role}`, machine: false, ...ids,
  };
}

/** The host's ports: Agent apps unless `port` is false, and Connect GitHub when `github` is true. */
function host(t: TestContext, options: { port?: boolean; github?: boolean } = {}) {
  configureAgentSlackApps(options.port === false ? undefined : HOST);
  resetHostedGithubForTests();
  if (options.github) {
    configureHostedGithub({ app: () => GITHUB_APP, bindings: { list: async () => [], disconnect: async () => false, reportGone() {} } });
    configureHostedGithubConnect({ path: '/github/connect' });
  }
  t.after(() => {
    configureAgentSlackApps(undefined);
    configureHostedGithub(undefined);
    configureHostedGithubConnect(undefined);
  });
}

function admin(t: TestContext, as: { role?: AuthPrincipal['role']; agents?: CustomAgentConfig[]; identity?: SqliteIdentityStore; principal?: AuthPrincipal } = {}) {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: as.agents ?? [] });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { store.close(); settings.close(); });
  const app = new Hono();
  app.route('/', createAdminRoutes({
    store, settings, knownProviders: new Set(['local-stub']),
    ...testAdminAuthority(TOKEN, undefined, as.identity, as.principal ?? principal(as.role ?? 'owner')),
  }));
  // `null` is standalone: an omitted env is the hosted one.
  const request = (path: string, init: RequestInit = {}, env: Env = HOSTED) => app.request(path, {
    ...init, headers: { ...testAdminHeaders(TOKEN), 'content-type': 'application/json', ...init.headers },
  }, env ?? undefined);
  const read = async (env: Env = HOSTED) => await (await request('/admin/api/onboarding', {}, env)).json() as View;
  const retired = (path: 'slack-apps' | 'github', expectedRevision: string, env: Env = HOSTED) =>
    request(`/admin/api/onboarding/${path}`, { method: 'POST', body: JSON.stringify({ expectedRevision }) }, env);
  return { store, settings, request, read, retired };
}

/** A journey whose Owner chose the model: Try has started. */
async function atTry(t: TestContext, as: Parameters<typeof admin>[1] = {}) {
  const hosted = admin(t, as);
  await hosted.store.ensureWorkspaceInstallation({
    workspaceId: TEAM, teamId: TEAM, appId: 'AONBOARD', botUserId: 'UONBOARDBOT',
    gatewayBindingId: 'onboarding-gateway-binding', transportMode: 'gateway', runtimeContract: 'chickpea-v1',
  });
  const begun = await beginOnboardingJourney(hosted.settings, 100);
  const provider = await selectOnboardingProvider(hosted.settings, { expectedRevision: begun.revision, workspaceId: TEAM, providerId: 'anthropic' });
  await startOnboardingTry(hosted.settings, {
    expectedRevision: provider.revision, agentId: 'agent_chickpea', modelId: 'anthropic/claude-sonnet-5', slackUserId: 'UONBOARD', tryStartedAt: 300,
  });
  return hosted;
}

const journey = async (settings: SqliteSettingsStore) => (await readOnboardingJourney(settings))!.journey;

test('Connect agent follows the model wherever the host offers Agent apps or GitHub, for every role and standalone', async (t) => {
  host(t, { github: true });
  for (const role of ['owner', 'admin'] as const) {
    const view = await (await atTry(t, { role })).read();
    assert.equal(view.stage, 'connect_agent', role);
    assert.equal('slackFreePlan' in view, false, `${role}: no Slack apps step line`);
    assert.equal('githubConnectPath' in view, false, `${role}: no GitHub step path`);
  }
  assert.equal((await (await atTry(t)).read(null)).stage, 'connect_agent', 'standalone');
});

test('the retired steps cannot be settled, and pressing one writes nothing', async (t) => {
  host(t, { github: true });
  const hosted = await atTry(t);
  const before = await hosted.read();
  for (const path of ['slack-apps', 'github'] as const) {
    assert.equal((await hosted.retired(path, before.revision)).status, 404, path);
  }
  assert.equal((await readOnboardingJourney(hosted.settings))?.revision, before.revision);
});

/** An Owner (or another role) at Choose model, signed in as a Slack user of the workspace, and the request that starts Try. */
async function atModel(t: TestContext, role: AuthPrincipal['role'], env: Env = HOSTED) {
  const identity = new SqliteIdentityStore(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  t.after(() => { identity.close(); usage.close(); invalidateProviderKeyCache(); });
  invalidateProviderKeyCache();
  const person = await createSlackOwner(identity, { teamId: TEAM, userId: 'UONBOARD', suffix: `onboarding-${role}` });
  const hosted = admin(t, {
    identity,
    principal: principal(role, { userId: person.user.id, membershipId: person.membership.id, organizationId: person.membership.organizationId }),
  });
  await hosted.store.ensureWorkspaceInstallation({
    workspaceId: TEAM, teamId: TEAM, appId: 'AONBOARD', botUserId: 'UONBOARDBOT',
    gatewayBindingId: 'onboarding-gateway-binding', transportMode: 'gateway', runtimeContract: 'chickpea-v1',
  });
  await rotateInstallationModelCredential('anthropic', { kind: 'save', apiKey: 'onboarding-test-key' }, { env: env ?? undefined, settings: hosted.settings, usage });
  const begun = await beginOnboardingJourney(hosted.settings, 100);
  const provider = await selectOnboardingProvider(hosted.settings, { expectedRevision: begun.revision, workspaceId: TEAM, providerId: 'anthropic' });
  const workspace = await (await hosted.request('/admin/api/workspace-model-default', {}, env)).json() as { workspaceDefault: { revision: number } };
  const tried = await hosted.request('/admin/api/onboarding/try', {
    method: 'POST',
    body: JSON.stringify({ expectedRevision: provider.revision, modelId: 'anthropic/claude-sonnet-5', expectedDefaultRevision: workspace.workspaceDefault.revision }),
  }, env);
  assert.equal(tried.status, 200, await tried.clone().text());
  return { stage: (await tried.json() as View).stage, journey: await journey(hosted.settings) };
}

test('choosing the model goes to Connect agent and writes both retired step fields at Try, whatever the host offers', async (t) => {
  useDeploymentKeyring(t);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network in this test'); });
  const cases: Array<[string, () => void, AuthPrincipal['role'], Env]> = [
    ['Owner with Agent apps and GitHub', () => host(t, { github: true }), 'owner', HOSTED],
    ['Admin with Agent apps', () => host(t), 'admin', HOSTED],
    ['Owner with no Agent apps', () => host(t, { port: false }), 'owner', HOSTED],
    ['standalone', () => host(t), 'owner', null],
  ];
  for (const [name, configure, role, env] of cases) {
    configure();
    const started = await atModel(t, role, env);
    assert.equal(started.stage, 'connect_agent', name);
    assert.equal(started.journey.slackAppsStepAt, started.journey.tryStartedAt, `${name}: an older Worker reads Slack apps as settled`);
    assert.equal(started.journey.githubStepAt, started.journey.tryStartedAt, `${name}: and Connect GitHub too`);
  }
});

test('a journey v0.1.46 stored at or past either retired step lands on Connect agent, and reading leaves it as stored', async (t) => {
  host(t, { github: true });
  for (const [name, stored] of Object.entries(V0146_JOURNEYS)) {
    const hosted = await atTry(t);
    const raw = { ...JSON.parse(stored) as Record<string, unknown>, selectedWorkspaceId: TEAM };
    await hosted.settings.setSetting(ONBOARDING_JOURNEY_KEY, JSON.stringify(raw));
    const view = await hosted.read();
    assert.equal(view.stage, 'connect_agent', name);
    assert.equal(view.revision, JSON.stringify(raw), `${name}: the revision is the stored text`);
    assert.equal(await hosted.settings.getSetting(ONBOARDING_JOURNEY_KEY), JSON.stringify(raw), `${name}: nothing rewritten`);
  }
});

test('a journey an older build stored before the model, or finished, is where it was', async (t) => {
  host(t, { github: true });
  const stored = async (raw: Record<string, unknown>) => {
    const hosted = await atTry(t);
    await hosted.settings.setSetting(ONBOARDING_JOURNEY_KEY, JSON.stringify(raw));
    return hosted;
  };
  const early = await stored({ version: 2, state: 'active', startedAt: 100, selectedWorkspaceId: TEAM, selectedProviderId: 'anthropic' });
  assert.equal((await early.read()).stage, 'choose_model');

  const tried = { version: 2, state: 'complete', startedAt: 100, agentId: 'agent_chickpea', selectedWorkspaceId: TEAM, selectedProviderId: 'anthropic',
    selectedModelId: 'anthropic/claude-sonnet-5', trySlackUserId: 'UONBOARD', tryStartedAt: 300, completedAt: 500 };
  for (const raw of [{ ...tried, githubStepAt: 400 }, { ...tried, slackAppsStepAt: 350 }, tried]) {
    const done = await stored(raw);
    assert.equal((await done.read()).stage, 'complete');
    assert.equal(await done.settings.getSetting(ONBOARDING_JOURNEY_KEY), JSON.stringify(raw), 'stored as the older build left it');
  }
});

test('a journey still reads the retired fields: one with them and no Try is invalid, and a new provider clears them', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  try {
    assert.throws(() => parseOnboardingJourney(JSON.stringify({ version: 2, state: 'active', startedAt: 100, slackAppsStepAt: 400 })), /invalid/);
    assert.throws(() => parseOnboardingJourney(JSON.stringify({ version: 2, state: 'active', startedAt: 100, githubStepAt: 400 })), /invalid/);
    const begun = await beginOnboardingJourney(settings, 100);
    const provider = await selectOnboardingProvider(settings, { expectedRevision: begun.revision, workspaceId: 'T1', providerId: 'anthropic' });
    const trying = await startOnboardingTry(settings, {
      expectedRevision: provider.revision, agentId: 'agent_chickpea', modelId: 'anthropic/claude-sonnet-5', slackUserId: 'U1', tryStartedAt: 300,
    });
    assert.deepEqual([trying.journey.slackAppsStepAt, trying.journey.githubStepAt], [300, 300]);
    const reselected = await selectOnboardingProvider(settings, { expectedRevision: trying.revision, workspaceId: 'T1', providerId: 'openai' });
    assert.deepEqual([reselected.journey.slackAppsStepAt, reselected.journey.githubStepAt], [undefined, undefined]);
  } finally {
    settings.close();
  }
});

test('while the host pauses creating Agent apps, Admin still offers the section, and the bar has no Slack apps step', async (t) => {
  host(t, { github: true });
  configureAgentSlackApps({ ...HOST, mayCreateApps: false });
  const { request } = await atTry(t);
  const page = await request('/admin/onboarding');
  assert.equal(page.status, 200);
  const config = JSON.parse((await page.text()).match(/<script id="chickpea-admin-config" type="application\/json">([\s\S]*?)<\/script>/)![1]!) as {
    agentSlackAppsOffered: boolean; onboarding: { steps: Array<{ id: string }>; githubConnectPath?: unknown };
  };
  assert.equal(config.agentSlackAppsOffered, true, 'the section that serves the apps that exist is still offered');
  assert.deepEqual(config.onboarding.steps.map((step) => step.id), ['slack', 'provider', 'model', 'agent', 'try']);
  assert.equal('githubConnectPath' in config.onboarding, false);
});
