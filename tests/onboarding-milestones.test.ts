import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { ONBOARDING_SETUP_KEY, readOnboardingSetup } from '../src/config/onboarding-setup.ts';
import { ONBOARDING_JOURNEY_KEY } from '../src/config/onboarding-state.ts';
import { workspaceManagementMcpFetch } from '../src/management/mcp.ts';
import { onboardingMilestoneOf } from '../src/management/mcp-v5/onboarding-milestones.ts';
import { createManagementAdapterFixture, FIXTURE_NOW, type ManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

const BASE_URL = 'https://chickpea.example.test';

const PROPOSAL = {
  name: 'Invoice Chaser',
  handle: 'invoices',
  job: 'Chases overdue invoices.',
  instructions: 'Chase invoices more than 30 days overdue.',
  sampleAsk: 'who is overdue?',
  promisedAnswer: 'Two customers are overdue.',
};

type Who = 'owner' | 'admin';

async function harness(t: TestContext, options: { failingSettings?: boolean } = {}) {
  // One suffix for every harness, so two of them return the same bytes for the same call.
  const f = await createManagementAdapterFixture('milestones', ({ settings }) => ({
    settings: options.failingSettings
      ? Object.assign(Object.create(settings), {
          getSetting: async () => { throw new Error('settings unavailable'); },
        })
      : settings,
  }));
  t.after(() => f.close());
  const callAs = async (who: Who, name: string, args: Record<string, unknown>): Promise<string> => {
    const person = who === 'owner' ? f.owner : f.admin;
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${who}`,
      userId: person.user.id,
      membershipId: person.membership.id,
      organizationId: person.membership.organizationId,
      role: who,
      clientId: 'client_milestones',
    };
    const fetch = workspaceManagementMcpFetch({ principal, service: f.service, baseUrl: BASE_URL });
    const response = await fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    return response.text();
  };
  return { f, callAs };
}

/** The Owner's journey, at Try since FIXTURE_NOW. */
async function seedJourney(f: ManagementAdapterFixture, state: 'active' | 'complete' = 'active'): Promise<void> {
  await f.settings.setSetting(ONBOARDING_JOURNEY_KEY, JSON.stringify({
    version: 2,
    state,
    startedAt: FIXTURE_NOW - 60_000,
    agentId: 'agent_chickpea',
    selectedWorkspaceId: f.owner.user.slackTeamId,
    selectedProviderId: 'anthropic',
    selectedModelId: 'anthropic/claude-sonnet-5',
    trySlackUserId: f.owner.user.slackUserId,
    tryStartedAt: FIXTURE_NOW - 30_000,
    ...(state === 'complete' ? { completedAt: FIXTURE_NOW - 1_000 } : {}),
  }));
}

function structured(body: string): Record<string, any> {
  const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
  return (JSON.parse(json) as { result: { structuredContent: Record<string, any>; isError?: boolean } }).result;
}

test('the journey\'s Owner drafting a teammate records drafted, once', async (t) => {
  const { f, callAs } = await harness(t);
  await seedJourney(f);
  const result = structured(await callAs('owner', 'propose_agent', PROPOSAL));
  assert.notEqual(result.isError, true);
  assert.deepEqual(await readOnboardingSetup(f.settings), { version: 1, draftedAt: FIXTURE_NOW });
});

test('another member, a complete journey, or no journey records nothing', async (t) => {
  const member = await harness(t);
  await seedJourney(member.f);
  assert.notEqual(structured(await member.callAs('admin', 'propose_agent', PROPOSAL)).isError, true);
  assert.equal(await member.f.settings.getSetting(ONBOARDING_SETUP_KEY), undefined, 'a teammate\'s coding agent never moves the Owner\'s page');

  const complete = await harness(t);
  await seedJourney(complete.f, 'complete');
  await complete.callAs('owner', 'propose_agent', PROPOSAL);
  assert.equal(await complete.f.settings.getSetting(ONBOARDING_SETUP_KEY), undefined, 'complete journey');

  const none = await harness(t);
  await none.callAs('owner', 'propose_agent', PROPOSAL);
  assert.equal(await none.f.settings.getSetting(ONBOARDING_SETUP_KEY), undefined, 'no journey');
});

test('the hook changes no byte of the result, and a failing settings store does not fail the tool', async (t) => {
  const noted = await harness(t);
  await seedJourney(noted.f);
  const unnoted = await harness(t);
  const failing = await harness(t, { failingSettings: true });

  // propose_agent draws its idempotency key, and the picture seeded from it, at random.
  t.mock.method(crypto, 'randomUUID', () => '00000000-0000-4000-8000-000000000000');
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  const withNote = await noted.callAs('owner', 'propose_agent', PROPOSAL);
  const withoutNote = await unnoted.callAs('owner', 'propose_agent', PROPOSAL);
  const withFailure = await failing.callAs('owner', 'propose_agent', PROPOSAL);

  assert.ok((await readOnboardingSetup(noted.f.settings)).draftedAt, 'the first call recorded');
  assert.equal(await unnoted.f.settings.getSetting(ONBOARDING_SETUP_KEY), undefined, 'the second did not');
  assert.notEqual(structured(withNote).isError, true);
  assert.equal(withNote, withoutNote);
  assert.equal(withFailure, withoutNote);
});

test('only a draft to create and an answered practice run are milestones', () => {
  assert.equal(onboardingMilestoneOf('propose_agent', { proposal: {}, create: { tool: 'create_agent', arguments: {} } }), 'drafted');
  assert.equal(onboardingMilestoneOf('propose_agent', { proposal: {} }), undefined);
  for (const tool of ['practice_agent', 'get_practice_run']) {
    assert.equal(onboardingMilestoneOf(tool, { status: 'answered', runToken: 'r' }), 'practiced', tool);
    assert.equal(onboardingMilestoneOf(tool, { status: 'running', runToken: 'r' }), undefined, tool);
    assert.equal(onboardingMilestoneOf(tool, { status: 'failed', runToken: 'r' }), undefined, tool);
  }
  for (const tool of ['create_agent', 'list_practice_runs', 'get_account', 'toString', '__proto__']) {
    assert.equal(onboardingMilestoneOf(tool, { status: 'answered', create: { tool: 'create_agent' } }), undefined, tool);
  }
});
