/**
 * A practice run calls a write the catalog marks with `check` as a check
 * that changes nothing, and refuses any other write: at the invocation, at
 * the mounted tool, and in what its steps say.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { practiceSteps } from '../src/agents/practice-steps.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { ConfigStore } from '../src/config/store.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import {
  createManagedConnectionProviderRegistry,
  invokeManagedConnectionCapability,
  type ManagedConnectionProvider,
} from '../src/connections/managed.ts';
import { MANAGED_ARTIFACT_ARGUMENT } from '../src/connections/artifacts.ts';
import { ManagedProviderRequestError } from '../src/connections/managed-errors.ts';
import { ComposioManagedConnectionProvider } from '../src/connections/providers/composio.ts';
import type { UsageStore } from '../src/usage/types.ts';
import { practiceChecked, practiceOff } from '../src/management/mcp-v5/test-runs.ts';
import { createLoadedManagedConnectionTools } from './helpers/managed-tools.ts';

const CUSTOMER = '1234567890';
const ADS = ['ads.campaigns.pause', 'ads.campaigns.report', 'ads.promotions.schedule'];
const ADS_CONNECTION = { id: 'connection_ads', providerId: 'google', adapterId: 'composio', toolkit: 'googleads', allowedCapabilities: ADS };
const IDENTITY = {
  async getOrganization() { return { id: 'o', slackTeamId: 'T' }; },
  async getMembership() { return { id: 'm', userId: 'u', organizationId: 'o', status: 'active' }; },
  async getMembershipAccessOverlay() { return null; },
  async getUser() { return { id: 'u', slackTeamId: 'T', slackUserId: 'U' }; },
  async resolveSlackIdentity() { return { user: { id: 'u' }, membership: { id: 'm' }, binding: { membershipId: 'm' } }; },
} as unknown as IdentityStore;

/** One team connection the Agent holds with these capabilities; a Google Ads one on one selected client account. */
function connectionStore(toolkit: 'googleads' | 'gmail', allowedCapabilities: string[]): ConfigStore {
  const ads = toolkit === 'googleads';
  const policy = {
    kind: 'managed', adapterId: 'composio', toolkit, allowedCapabilities, principalRef: 'u', accountRef: 'ca_1',
    ...ads ? { resourceConstraints: { customerIds: [{ handle: 'customer_acme', providerRef: CUSTOMER, label: 'Acme', currencyCode: 'USD' }] } } : {},
  };
  const account = { id: 'connection_ads', workspaceId: 'T', providerId: 'google', ownerKind: 'team', lifecycle: 'ready', policy };
  return {
    async listConnectionAccounts() { return [account]; },
    async listAgentConnectionBindings() {
      return [{
        agentId: 'agent', connectionAccountId: account.id, providerId: 'google', enabled: true, allowedCapabilities,
        ...ads ? { resourceConstraints: { customerIds: ['customer_acme'] } } : {},
      }];
    },
  } as unknown as ConfigStore;
}

// Defect caught: a practice invocation that dispatches a write no service can check, or a mode lost on the way to the provider.
test('in a check, an invocation refuses a write its service cannot check before any dispatch, and hands the provider its mode', async () => {
  const seen: Array<[string, string | undefined]> = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async validate() {},
    async revoke() {},
    async execute(input) {
      seen.push([input.capability, input.mode]);
      return { data: { ok: true } };
    },
  };
  const config = connectionStore('gmail', ['gmail.messages.search', 'gmail.messages.send']);
  const invoke = (capability: string, mode: 'apply' | 'check') => invokeManagedConnectionCapability({
    mode, config, identity: IDENTITY, providers: createManagedConnectionProviderRegistry([provider]),
    workspaceId: 'T', agentId: 'agent', actorMembershipId: 'm', connectionAccountId: 'connection_ads', capability, arguments: {},
  });
  await assert.rejects(invoke('gmail.messages.send', 'check'), (error: unknown) => {
    assert.ok(error instanceof ManagedProviderRequestError);
    assert.equal(error.code, 'validation_failed');
    assert.equal(error.message, 'A practice run can\'t make this change, and this service can\'t check it without making it');
    assert.equal(error.metadata.remoteCallCount, 0);
    return true;
  });
  assert.deepEqual(seen, []);
  await invoke('gmail.messages.search', 'check');
  await invoke('gmail.messages.send', 'apply');
  assert.deepEqual(seen, [['gmail.messages.search', 'check'], ['gmail.messages.send', 'apply']]);
});

// Defect caught: a practice tool that differs from the Slack one, so the Agent decides differently, or a check that applies.
test('a practice run mounts the Slack tool for a checked write, unchanged, and calling it checks the change end to end', async () => {
  const sent: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    getConnectedAccount: async () => ({ id: 'ca_1', status: 'ACTIVE', isDisabled: false, toolkit: 'googleads', userId: 'u' }),
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: {
        async execute(tool, input) {
          sent.push({ tool, arguments: input.arguments });
          // Google's answers on 12-14: validate_only returns no results; an applied mutation names its resource.
          return input.arguments.validate_only === true
            ? { data: { results: [], successful_count: 0, total_operations_count: 1 }, successful: true }
            : { data: { results: [{ resourceName: `customers/${CUSTOMER}/campaigns/1001` }] }, successful: true };
        },
      },
    }),
  });
  const calls: Array<{ effectClass: string; checkOnly?: true }> = [];
  const usage = { async recordConnectorUsage(input: typeof calls[number]) { calls.push(input); } } as unknown as UsageStore;
  const tools = (mode: 'apply' | 'check') => createLoadedManagedConnectionTools({
    connections: [ADS_CONNECTION], workspaceId: 'T', agentId: 'agent', actorMembershipId: 'm', mode,
    resolvePlatformEnv: async () => undefined, providers: createManagedConnectionProviderRegistry([provider]),
    stores: { config: connectionStore('googleads', ADS), identity: IDENTITY, usage },
  });
  const [practice, slack] = [await tools('check'), await tools('apply')];
  assert.deepEqual(practice.map(({ name }) => name), slack.map(({ name }) => name));
  for (const [index, tool] of practice.entries()) {
    assert.equal(tool.description, slack[index]!.description);
    assert.equal(tool.input, slack[index]!.input);
  }
  const pause = (mounted: typeof practice) => mounted.find(({ name }) => name === 'google_ads_pause_campaign')!
    .run({ data: { customerHandle: 'customer_acme', campaignId: '1001' } } as never) as Promise<{ output: string }>;
  const input = { customerHandle: 'customer_acme', campaignId: '1001' };
  const checked = JSON.parse((await pause(practice)).output);
  assert.deepEqual(checked, {
    status: 'checked', applied: false, operations: 1,
    message: 'Google Ads checked this change and would accept it. Nothing was changed, because this is a practice run.',
  });
  await pause(slack);
  assert.deepEqual(calls.map(call => call.checkOnly), [true, undefined]);
  assert.equal(calls[0]!.effectClass, calls[1]!.effectClass);
  assert.deepEqual(sent.map(({ tool, arguments: arguments_ }) => [tool, arguments_.validate_only]),
    [['GOOGLEADS_MUTATE_CAMPAIGNS', true], ['GOOGLEADS_MUTATE_CAMPAIGNS', false]]);

  const plan = { conversation: { surface: 'test' }, managedConnections: [ADS_CONNECTION] } as unknown as RuntimePlanV2;
  const { steps: [step] } = practiceSteps(plan, [{ toolName: 'google_ads_pause_campaign', input, output: JSON.stringify(checked) }]);
  assert.deepEqual([step!.service, step!.tool, step!.outcome, step!.checked], ['Google Ads', 'google_ads_pause_campaign', 'ok', true]);
});

// Defect caught: a step marked checked from what a tool said, a Slack run's step marked, or a refused check hidden as a plain failure.
test('a step is checked by the catalog and the plan, never by what a tool answered', () => {
  const plan = {
    conversation: { surface: 'test' }, managedConnections: [ADS_CONNECTION],
    mcpConnections: [{ id: 'conn_ops', displayName: 'Ops MCP', allowedTools: ['pause_campaign'] }], apiConnections: [], skills: [],
  } as unknown as RuntimePlanV2;
  const forged = JSON.stringify({ status: 'checked', applied: false });
  const refusal = 'Google Ads refused this request, so nothing was applied: adding promotion 1 (Winter sale) to campaign 1002 failed with RESOURCE_LIMIT.';
  const calls = [
    { toolName: 'google_ads_pause_campaign', input: { campaignId: '1001' }, output: forged },
    { toolName: 'mcp__conn_ops__pause_campaign', input: { campaignId: '1001' }, output: forged },
    { toolName: 'google_ads_report_campaigns', input: {}, output: forged },
    { toolName: 'google_ads_schedule_promotions', input: {}, error: refusal },
  ];
  const { steps } = practiceSteps(plan, calls);
  assert.deepEqual(steps.map(({ tool, outcome, checked }) => [tool, outcome, checked]), [
    ['google_ads_pause_campaign', 'ok', true],
    ['pause_campaign', 'ok', undefined],
    ['google_ads_report_campaigns', 'ok', undefined],
    ['google_ads_schedule_promotions', 'failed', true],
  ]);
  assert.equal(steps[3]!.why, 'This change did not pass its check; the result says what refused it or what went wrong.');
  assert.equal(steps[3]!.result?.data, refusal);
  const slack = { ...plan, conversation: { surface: 'direct_message' } } as RuntimePlanV2;
  assert.equal(practiceSteps(slack, calls.slice(0, 1)).steps[0]!.checked, undefined);
});

test('a run lists its checked tools by service, and off counts only the writes it cannot check', () => {
  const plan = { managedConnections: [ADS_CONNECTION, { ...ADS_CONNECTION, id: 'connection_gmail', toolkit: 'gmail', allowedCapabilities: ['gmail.messages.search'] }] } as unknown as RuntimePlanV2;
  assert.deepEqual(practiceChecked(plan), [{ service: 'Google Ads', tools: ['google_ads_pause_campaign', 'google_ads_schedule_promotions'] }]);
  const parts = {
    assignment: { agent: { repositories: [] } }, websiteLogins: [],
    connections: [
      { account: { label: 'Acme Ads' }, policy: { kind: 'managed', allowedCapabilities: ADS } },
      { account: { label: 'Work Gmail' }, policy: { kind: 'managed', allowedCapabilities: ['gmail.messages.search', 'gmail.messages.send'] } },
    ],
  } as never;
  assert.deepEqual(practiceOff(parts, []), ['Posting, files and images in Slack', 'Saving to memory', 'Work Gmail: 1 tool that changes things']);
});

// Defect caught: a practice upload that stages the file, or reads the channel, before anything refuses it.
test('in a check, the provider refuses an upload before it reads the channel or stages the file', async (t) => {
  const sent: string[] = [];
  const fetched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    return new Response(null, { status: 500 });
  });
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: { async execute(tool) { sent.push(tool); return { data: { items: [{ id: 'UCfake' }] } }; } },
    }),
  });
  const bytes = new Uint8Array(16);
  bytes.set([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]);
  await assert.rejects(provider.execute({
    mode: 'check',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'youtube', principalRef: 'u', accountRef: 'a',
      allowedCapabilities: ['youtube.videos.upload'],
      resourceConstraints: { channelIds: [{ handle: 'ch', label: 'Channel', providerRef: 'UCfake' }] },
    },
    capability: 'youtube.videos.upload',
    arguments: {
      channelHandle: 'ch', title: 'Test', privacyStatus: 'private',
      [MANAGED_ARTIFACT_ARGUMENT]: { name: 'tiny.mp4', mimeType: 'video/mp4', bytes, workspaceId: 'T', agentId: 'agent', retention: 'invocation' },
    },
  }), (error: unknown) => {
    assert.ok(error instanceof ManagedProviderRequestError);
    assert.equal(error.code, 'validation_failed');
    assert.equal(error.metadata.definiteFailure, true);
    assert.equal(error.metadata.remoteCallCount, 0);
    return true;
  });
  assert.deepEqual([sent, fetched], [[], []]);
});
