import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createFlueContext } from '@flue/runtime/internal';
import {
  ChickpeaSlack,
  runtimeApiDeclarationStillAllowed,
  runtimePlanConnectedServicesInstruction,
} from '../src/agents/slack-thread.ts';
import { SLACK_LIST_TOOL_NAMES } from '../src/slack/lists/tools.ts';
import { ChickpeaRoutineExecution } from '../src/agents/routine-execution.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { getConfigStore, getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { googleWorkspaceApiPolicy } from '../src/config/api-oauth-policy.ts';
import { resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { CONNECTION_REQUEST_TOOL_NAME } from '../src/connections/request-tool.ts';
import * as v from 'valibot';

/** Call the mounted connection_request tool the way the harness does. */
async function callConnection(harness: unknown, data: Record<string, unknown>): Promise<any> {
  const tool = (harness as any).agentTools.find((candidate: any) => candidate.name === CONNECTION_REQUEST_TOOL_NAME);
  assert.ok(tool, 'connection_request is mounted');
  const result = await tool.run({
    data: v.parse(tool.input as v.GenericSchema, data),
    toolCallId: 'call_connection',
    log: { info() {}, warn() {}, error() {} },
  });
  return JSON.parse(JSON.stringify(result.output));
}

const basePolicy = { kind: 'api' as const, authMode: 'credential' as const, allowedHosts: ['93.184.216.34', 'app.asana.com'], pathPrefixes: ['/v1'], headerName: 'X-Test-Key', headerValuePrefix: 'Token ', allowedMethods: ['GET', 'HEAD', 'POST'] };

for (const scenario of ['live', 'empty', 'wider', 'routine', 'routine-scheduled', 'routine-scheduled-top', 'personal-custom'] as const) {
test(`native REST session: ${scenario}`, async (t) => {
  const policy = { ...basePolicy, allowedHosts: scenario === 'personal-custom' ? ['93.184.216.34'] : [...basePolicy.allowedHosts] };
  const store = getConfigStore();
  const identity = getIdentityStore();
  const agent = { id: 'agent_rest_test', kind: 'user', revision: 1, name: 'REST', instructions: 'Read the API', enabled: true, model: 'local-stub/proof', skills: [], mcpServers: [], apiConnections: [], repositories: [] };
  const account = { id: 'connection_rest', workspaceId: 'T_TEST', revision: 1, ownerKind: scenario === 'personal-custom' ? 'member' : 'team', ownerMembershipId: scenario === 'personal-custom' ? 'member' : undefined, createdByMembershipId: 'member', providerId: 'custom', label: 'REST', policy, secretRefId: 'rest_test', lifecycle: 'ready', createdAt: 1, updatedAt: 1 };
  const binding = { agentId: agent.id, connectionAccountId: account.id, providerId: 'custom', allowedCapabilities: ['GET', 'HEAD', 'POST'], enabled: true, createdAt: 1, updatedAt: 1 };
  t.mock.method(store, 'getAgent', async () => agent);
  const accountReads = t.mock.method(store, 'listConnectionAccounts', async () => [account]);
  const bindingReads = t.mock.method(store, 'listAgentConnectionBindings', async () => [binding]);
  t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: 'T_TEST' }));
  let membershipStatus = 'active';
  t.mock.method(identity, 'getMembership', async () => ({ id: 'member', organizationId: 'org', status: membershipStatus, userId: 'user' }));
  t.mock.method(identity, 'getMembershipAccessOverlay', async () => undefined);
  t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: 'T_TEST', slackUserId: 'U_TEST' }));
  t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: 'member' }, binding: { membershipId: 'member' } }));
  const settings = getSettingsStore();
  const settingReads = t.mock.method(settings, 'getSetting', async (key: string) => key === connectionAccountSecretSettingKey('rest_test') ? 'fixture-secret' : key === 'egress.policy' ? JSON.stringify({ mode: 'open', domains: [] }) : undefined);
  const calls: { url: string; headers: Headers; method: string; nonce: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const nonce = randomUUID();
    calls.push({ url: String(url), headers: new Headers(options.headers), method: options.method ?? 'GET', nonce });
    return String(url).endsWith('/redirect')
      ? new Response(null, { status: 302, headers: { location: 'https://93.184.216.35/v1/data' } })
      : Response.json({ nonce });
  });
  const plan = compileRuntimePlanV2({ turn: { workspaceId: 'T_TEST', channelId: 'C_TEST', eventId: 'E_TEST', text: 'Read', userId: 'U_TEST', actorMembershipId: 'member', messageTs: '1787000000.000200', threadTs: '1787000000.000100', source: 'app_mention', contextMode: 'thread' }, assignment: { workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: agent.id, agent, model: agent.model, modelAttribution: { source: 'workspace_default', providerId: 'local-stub', workspaceDefaultRevision: 1 } }, instructions: agent.instructions, memoryEpoch: 1, effectiveConnections: scenario === 'empty' ? [] : [{ account, binding, policy, scope: 'team' }], ...(scenario === 'empty' ? { connectionChoices: [{ providerId: 'linear', choices: [{ label: 'Linear workspace', scope: 'team' }] }] } : {}) } as any);
  if (scenario === 'wider') account.policy = { ...policy, allowedHosts: [...policy.allowedHosts, '93.184.216.35'] };
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.doesNotMatch(JSON.stringify(plan), /fixture-secret/);
  const context = createFlueContext({ id: 'rest-test', agentName: 'chickpea-slack-v2', env: {}, agentConfig: { resolveModel: () => ({}) } as any });
  const signal = { kind: 'signal', type: 'slack.message', tagName: 'slack_message', body: serializeCurrentRequestEnvelope('Read', false, 'U_TEST', '1787000000.000200', { schemaVersion: 2, progressiveStreamingOffered: true }), attributes: { workspaceId: 'T_TEST', channelId: 'C_TEST', threadTs: plan.conversation.threadTs, slackUserId: 'U_TEST', eventId: 'E_TEST', messageTs: '1787000000.000200', turnJobId: 'proof' } } as any;
  const scheduled = scenario.startsWith('routine-scheduled');
  const routineSignal = scheduled ? {
    kind: 'signal', type: 'schedule', body: 'Create and attach a chart.',
    attributes: {
      workspaceId: 'T_TEST', conversationId: 'C_TEST', ownerAgentId: agent.id,
      destinationKind: 'channel', threadTs: scenario === 'routine-scheduled-top' ? '' : '1786999999.000900',
      // The host's principal: the occurrence acts as its runs-as member.
      routineId: 'routine_rest', occurrenceId: 'rrun_rest', ownerMembershipId: 'member', actorSlackUserId: 'U_TEST',
      scheduledFor: '1787000000000', startedAt: '1787000001000',
    },
  } as const : signal;
  const harness = scenario.startsWith('routine')
    ? await context.initializeRootHarness(ChickpeaRoutineExecution, routineSignal, { runtimePlan: plan, requestedModel: plan.model })
    : await context.initializeRootHarness(ChickpeaSlack, signal, plan);
  try {
    const instructions = String((harness as any).config.instructions);
    const mountedToolNames = (harness as any).agentTools.map((tool: any) => tool.name);
    const connectedServices = runtimePlanConnectedServicesInstruction(plan);
    assert.match(instructions, /Active connected-service access selected and configured for this turn:/);
    assert.match(instructions, /not a guarantee of remote service health/);
    if (scenario === 'routine') {
      // A live message delivered to the routine agent is not a schedule: it acts as nobody.
      assert.doesNotMatch(instructions, /Native Slack Lists action tools mounted for this turn/);
    } else {
      const declaredListTools = instructions.match(
        /Native Slack Lists action tools mounted for this turn \(closed set\): (\[[^\n]+?\])\./,
      );
      assert.ok(declaredListTools);
      const declared = JSON.parse(declaredListTools[1]!);
      assert.deepEqual(declared, SLACK_LIST_TOOL_NAMES.filter((toolName) => mountedToolNames.includes(toolName)));
      if (scheduled) {
        // A scheduled run reads Lists as its runs-as member and declares exactly that, beside its management reads.
        assert.deepEqual(declared, ['read_slack_list', 'read_slack_list_item']);
        assert.match(instructions, /Workspace-management tools are also mounted/);
      } else {
        assert.deepEqual(declared, SLACK_LIST_TOOL_NAMES);
        assert.match(instructions, /no action to delete a Slack task or whole List/i);
        assert.match(instructions, /deletion operation in those schemas applies only to the named Agent configuration or routine/i);
        assert.match(instructions, /proposal or approval cannot execute or unlock a native Slack Lists action/i);
      }
    }
    if (scenario === 'empty') {
      assert.doesNotMatch(instructions, /API connections are declared/);
      assert.equal(mountedToolNames.includes(CONNECTION_REQUEST_TOOL_NAME), false);
      assert.match(connectedServices, /Active connected-service access selected and configured for this turn: none\./);
      assert.match(connectedServices, /"providerId":"linear","status":"account_selection_required"/);
      assert.match(connectedServices, /"label":"Linear workspace","scope":"team"/);
      assert.match(connectedServices, /pending selection, not unavailable/);
      assert.match(instructions, /Ask the user to choose one of these labels before using that provider/);
    }
    else {
      assert.match(connectedServices, /\{"kind":"api","id":"connection_rest","name":"REST"\}/);
      assert.match(instructions, /API connections are declared/);
      assert.match(instructions, /connection_request tool/);
      assert.doesNotMatch(instructions, /curl -sS/);
      assert.match(instructions, /Credentials are added automatically/);
      assert.ok(mountedToolNames.includes(CONNECTION_REQUEST_TOOL_NAME));
      assert.match(instructions, /93\.184\.216\.34/);
      assert.match(instructions, /"id":"connection_rest"/);
      assert.match(instructions, /"displayName":"REST"/);
      assert.doesNotMatch(instructions, /fixture-secret|X-Test-Key|Token /);
    }
    assert.equal(settingReads.mock.calls.filter(({ arguments: args }) => args[0] === 'egress.policy').length, 0);
    if (scenario === 'empty' || scenario === 'wider') {
      assert.notEqual((await harness.sandbox.exec('curl -sS https://93.184.216.34/v1/data')).exitCode, 0);
      if (scenario === 'wider') {
        const widened = await callConnection(harness, { url: 'https://93.184.216.34/v1/data' });
        assert.equal(widened.sent, false);
        assert.equal(widened.reason, 'no_connection');
      }
      assert.equal(calls.length, 0);
      if (scenario === 'empty') {
        assert.equal(accountReads.mock.callCount(), 0);
        assert.equal(bindingReads.mock.callCount(), 0);
      } else {
        assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[0]).includes('unavailable under frozen policy')));
      }
      return;
    }
    if (scenario.startsWith('routine')) {
      assert.ok(mountedToolNames.includes('submit_routine_result'));
      assert.equal(mountedToolNames.includes('post_artifact'), scheduled);
      if (scheduled) assert.doesNotMatch(instructions, /old queued occurrence has no verified file destination/);
      else assert.match(instructions, /old queued occurrence has no verified file destination/);
    }
    if (scenario !== 'personal-custom') assert.ok((harness as any).config.skills['asana-api']);
    else assert.equal((harness as any).config.skills?.['asana-api'], undefined);
    // The shell no longer reaches API connections; the tool does.
    assert.notEqual((await harness.sandbox.exec('curl -sS https://93.184.216.34/v1/data')).exitCode, 0);
    assert.equal(calls.length, 0);
    const first = await callConnection(harness, { url: 'https://93.184.216.34/v1/data' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.connection, 'connection_rest');
    assert.equal(first.response.nonce, calls[0]?.nonce);
    assert.equal(calls[0]?.headers.get('x-test-key'), 'Token fixture-secret');
    assert.doesNotMatch(JSON.stringify(first), /fixture-secret/);
    const head = await callConnection(harness, { method: 'HEAD', url: 'https://93.184.216.34/v1/data' });
    assert.equal(head.ok, true, JSON.stringify(head));
    assert.equal(calls[1]?.method, 'HEAD');
    const created = await callConnection(harness, { method: 'POST', url: 'https://93.184.216.34/v1/data', json: { name: 'x' } });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(calls[2]?.method, 'POST');
    assert.equal(calls[2]?.headers.get('content-type'), 'application/json');
    const denied = await callConnection(harness, { method: 'DELETE', url: 'https://93.184.216.34/v1/data' });
    assert.equal(denied.reason, 'method_not_allowed');
    assert.equal(calls.length, 3);
    assert.equal((await callConnection(harness, { url: 'https://93.184.216.35/v1/data' })).reason, 'url_not_allowed');
    assert.equal((await callConnection(harness, { url: 'https://93.184.216.34/v1/redirect' })).reason, 'url_not_allowed');
    assert.equal(calls.length, 4, 'the redirect hop to another host is refused by the scope');
    membershipStatus = 'suspended';
    const revokedActor = await callConnection(harness, { url: 'https://93.184.216.34/v1/data' });
    assert.equal(revokedActor.sent, false, JSON.stringify(revokedActor));
    assert.equal(calls.length, 4);
    membershipStatus = 'active';
    binding.allowedCapabilities = ['GET'];
    const narrowed = await callConnection(harness, { method: 'POST', url: 'https://93.184.216.34/v1/data', json: {} });
    assert.equal(narrowed.reason, 'method_not_allowed', JSON.stringify(narrowed));
    assert.equal(calls.length, 4);
    binding.allowedCapabilities = ['GET', 'HEAD', 'POST'];
    binding.enabled = false;
    const disabled = await callConnection(harness, { url: 'https://93.184.216.34/v1/data' });
    assert.equal(disabled.reason, 'no_connection', JSON.stringify(disabled));
    assert.equal(calls.length, 4);
  } finally { await harness.close(); }
});
}

test('native Slack capability declaration follows an actor-less Lists mount', async (t) => {
  const agent = {
    id: 'agent_no_actor', kind: 'user', revision: 1, name: 'No actor', instructions: 'Help.',
    enabled: true, model: 'local-stub/proof', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
  const plan = compileRuntimePlanV2({
    turn: {
      workspaceId: 'T_TEST', channelId: 'C_TEST', eventId: 'E_NO_ACTOR', text: 'What can you do?',
      userId: 'U_TEST', messageTs: '1787000000.000200', threadTs: '1787000000.000100',
      source: 'app_mention', contextMode: 'thread',
    },
    assignment: {
      workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: agent.id, agent,
      model: agent.model, modelAttribution: {
        source: 'workspace_default', providerId: 'local-stub', workspaceDefaultRevision: 1,
      },
    },
    instructions: agent.instructions,
    memoryEpoch: 1,
    effectiveConnections: [],
  } as any);
  t.mock.method(getConfigStore(), 'getAgent', async () => agent);
  const signal = {
    kind: 'signal', type: 'slack.message', tagName: 'slack_message',
    body: serializeCurrentRequestEnvelope(
      'What can you do?', false, 'U_TEST', '1787000000.000200',
      { schemaVersion: 2, progressiveStreamingOffered: true },
    ),
    attributes: {
      workspaceId: 'T_TEST', channelId: 'C_TEST', threadTs: plan.conversation.threadTs,
      slackUserId: 'U_TEST', eventId: 'E_NO_ACTOR', messageTs: '1787000000.000200',
      turnJobId: 'no_actor',
    },
  } as any;
  const context = createFlueContext({
    id: 'no-actor-test', agentName: 'chickpea-slack-v2', env: {},
    agentConfig: { resolveModel: () => ({}) } as any,
  });
  const harness = await context.initializeRootHarness(ChickpeaSlack, signal, plan);
  try {
    const instructions = String((harness as any).config.instructions);
    const mountedToolNames = (harness as any).agentTools.map((tool: any) => tool.name);
    assert.match(
      instructions,
      /Native Slack Lists action tools mounted for this turn \(closed set\): none\./,
    );
    assert.match(instructions, /No native Slack Lists action is available in this turn/i);
    assert.match(instructions, /Workspace-management tools are also mounted/);
    for (const toolName of SLACK_LIST_TOOL_NAMES) {
      assert.equal(mountedToolNames.includes(toolName), false, toolName);
    }
    assert.ok(mountedToolNames.includes('inspect_workspace'));
  } finally {
    await harness.close();
  }
});

test('connected-service declaration names each frozen connection family without copying action policy', () => {
  const instruction = runtimePlanConnectedServicesInstruction({
    apiConnections: [{
      id: 'connection_asana', displayName: 'Asana', allowedHosts: ['app.asana.com'],
      pathPrefixes: ['/api/1.0'], allowedMethods: ['GET'], headerName: 'authorization',
      authMode: 'credential',
    }],
    mcpConnections: [{
      id: 'connection_docs', displayName: 'Docs MCP', url: 'https://mcp.example.com',
      transport: 'streamable-http', authMode: 'bearer', headerNames: ['authorization'],
      allowedTools: ['search_docs'], optional: true,
    }],
    managedConnections: [{
      id: 'connection_linear', providerId: 'linear', adapterId: 'composio', toolkit: 'linear',
      allowedCapabilities: ['linear.issues.create'],
    }],
  });

  assert.match(instruction, /\{"kind":"api","id":"connection_asana","name":"Asana"\}/);
  assert.match(instruction, /\{"kind":"managed","id":"connection_linear","name":"linear"\}/);
  assert.match(instruction, /\{"kind":"mcp","id":"connection_docs","name":"Docs MCP"\}/);
  assert.match(instruction, /Pending connected-service account selections: none\./);
  assert.doesNotMatch(instruction, /app\.asana\.com|search_docs|linear\.issues\.create|mcp\.example\.com/);

  const unavailable = runtimePlanConnectedServicesInstruction({
    apiConnections: [],
    mcpConnections: [],
    managedConnections: [],
    connectionChoices: [{ providerId: 'google', previousAccountUnavailable: true, choices: [] }],
  });
  assert.match(unavailable, /"providerId":"google","status":"no_eligible_account"/);
  assert.match(unavailable, /"previousAccountUnavailable":true/);
});

for (const oauthState of ['ready', 'invalid_grant', 'temporarily_unavailable'] as const) {
test(`native Google session: ${oauthState}`, async (t) => {
  const store = getConfigStore();
  const identity = getIdentityStore();
  const scopes = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/drive.readonly'];
  const policy = { kind: 'api' as const, authMode: 'oauth' as const, oauthProvider: 'google' as const, oauthScopes: scopes, ...googleWorkspaceApiPolicy(scopes) };
  const agent = { id: 'agent_google_test', kind: 'user', revision: 1, name: 'Google', instructions: 'Read Drive', enabled: true, model: 'local-stub/proof', skills: [], mcpServers: [], apiConnections: [], repositories: [] };
  const account = { id: 'connection_google', workspaceId: 'T_TEST', revision: 1, ownerKind: 'member', ownerMembershipId: 'member', createdByMembershipId: 'member', providerId: 'google', label: 'Google', policy, lifecycle: 'ready', createdAt: 1, updatedAt: 1 };
  const binding = { agentId: agent.id, connectionAccountId: account.id, providerId: 'google', allowedCapabilities: [scopes[1]!], enabled: true, createdAt: 1, updatedAt: 1 };
  t.mock.method(store, 'getAgent', async () => agent);
  t.mock.method(store, 'listConnectionAccounts', async () => [account]);
  t.mock.method(store, 'listAgentConnectionBindings', async () => [binding]);
  t.mock.method(store, 'listAgents', async () => [agent]);
  t.mock.method(store, 'listAgentScheduleReferences', async () => []);
  const accountWrites = t.mock.method(store, 'putConnectionAccount', async (updated: typeof account, revision: number) => {
    assert.equal(revision, account.revision);
    Object.assign(account, updated, { revision: revision + 1 });
    return account;
  });
  t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: 'T_TEST' }));
  t.mock.method(identity, 'getMembership', async () => ({ id: 'member', organizationId: 'org', status: 'active', userId: 'user' }));
  t.mock.method(identity, 'getMembershipAccessOverlay', async () => undefined);
  t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: 'T_TEST', slackUserId: 'U_TEST' }));
  t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: 'member' }, binding: { membershipId: 'member' } }));
  const settings = getSettingsStore();
  const keys = apiOAuthSettingKeys(connectionAccountOAuthRef(account.id));
  const tokenKey = keys[2];
  await settings.setSetting(keys[0], JSON.stringify({ provider: 'google', clientId: 'fixture-client', clientSecret: 'fixture-secret' }));
  await settings.setSetting(tokenKey, JSON.stringify({ provider: 'google', accessToken: 'fixture-google-token', refreshToken: 'fixture-refresh', tokenType: 'Bearer', obtainedAt: oauthState === 'ready' ? Date.now() : 1, expiresIn: 3600 }));
  const calls: { url: string; authorization: string | null; nonce: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const nonce = randomUUID();
    calls.push({ url: String(url), authorization: new Headers(options.headers).get('authorization'), nonce });
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return Response.json({ error: oauthState }, { status: oauthState === 'invalid_grant' ? 400 : 503 });
    }
    return Response.json({ files: [], nonce });
  });
  const effectiveConnections = await resolveEffectiveConnectionAccounts({ config: store, workspaceId: 'T_TEST', agentId: agent.id, actorMembershipId: 'member' });
  const plan = compileRuntimePlanV2({ turn: { workspaceId: 'T_TEST', channelId: 'C_TEST', eventId: 'E_GOOGLE', text: 'Read', userId: 'U_TEST', actorMembershipId: 'member', messageTs: '1787000000.000200', threadTs: '1787000000.000100', source: 'app_mention', contextMode: 'thread' }, assignment: { workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: agent.id, agent, model: agent.model, modelAttribution: { source: 'workspace_default', providerId: 'local-stub', workspaceDefaultRevision: 1 } }, instructions: agent.instructions, memoryEpoch: 1, effectiveConnections } as any);
  assert.deepEqual(plan.apiConnections[0]?.allowedHosts, ['www.googleapis.com']);
  assert.deepEqual(plan.apiConnections[0]?.pathPrefixes, ['/drive/v3']);
  assert.deepEqual(plan.apiConnections[0]?.allowedMethods, ['GET', 'HEAD']);
  assert.doesNotMatch(JSON.stringify(plan), /fixture-google-token/);
  const context = createFlueContext({ id: 'google-test', agentName: 'chickpea-slack-v2', env: {}, agentConfig: { resolveModel: () => ({}) } as any });
  const signal = { kind: 'signal', type: 'slack.message', tagName: 'slack_message', body: serializeCurrentRequestEnvelope('Read', false, 'U_TEST', '1787000000.000200', { schemaVersion: 2, progressiveStreamingOffered: true }), attributes: { workspaceId: 'T_TEST', channelId: 'C_TEST', threadTs: plan.conversation.threadTs, slackUserId: 'U_TEST', eventId: 'E_GOOGLE', messageTs: '1787000000.000200', turnJobId: 'google-proof' } } as any;
  const harness = await context.initializeRootHarness(ChickpeaSlack, signal, plan);
  try {
    assert.doesNotMatch(String((harness as any).config.instructions), /fixture-google-token/);
    assert.notEqual((await harness.sandbox.exec('curl -sS "https://www.googleapis.com/drive/v3/files?pageSize=1"')).exitCode, 0);
    const read = await callConnection(harness, { url: 'https://www.googleapis.com/drive/v3/files', query: { pageSize: 1 } });
    if (oauthState !== 'ready') {
      assert.equal(read.reason, 'no_connection', JSON.stringify(read));
      assert.deepEqual(calls.map(({ url }) => url), ['https://oauth2.googleapis.com/token']);
      assert.equal(account.lifecycle, oauthState === 'invalid_grant' ? 'needs_attention' : 'ready');
      assert.equal(accountWrites.mock.callCount(), oauthState === 'invalid_grant' ? 1 : 0);
      assert.equal((await settings.getSetting(tokenKey)) === undefined, oauthState === 'invalid_grant');
      const nextTurn = await resolveEffectiveConnectionAccounts({ config: store, workspaceId: 'T_TEST', agentId: agent.id, actorMembershipId: 'member' });
      assert.equal(nextTurn.length, oauthState === 'invalid_grant' ? 0 : 1);
      return;
    }
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.url, 'https://www.googleapis.com/drive/v3/files?pageSize=1');
    assert.equal(read.response.nonce, calls[0]?.nonce);
    assert.equal(calls[0]?.authorization, 'Bearer fixture-google-token');
    assert.doesNotMatch(JSON.stringify(read), /fixture-google-token/);
    const post = await callConnection(harness, { method: 'POST', url: 'https://www.googleapis.com/drive/v3/files', json: {} });
    assert.equal(post.reason, 'method_not_allowed');
    for (const url of ['https://www.googleapis.com/upload/drive/v3/files', 'https://gmail.googleapis.com/gmail/v1/users/me/messages']) {
      const denied = await callConnection(harness, { url });
      assert.equal(denied.reason, 'url_not_allowed', url);
    }
    assert.equal(calls.length, 1);
  } finally {
    await harness.close();
    for (const key of keys) await settings.deleteSetting(key);
  }
});
}

test('REST frozen ceiling rejects wider or changed identity and permits narrowing', () => {
  const frozen = { id: 'rest', ...basePolicy };
  assert.equal(runtimeApiDeclarationStillAllowed({ ...frozen, allowedMethods: ['GET'], pathPrefixes: ['/v1/data'] }, frozen), true);
  for (const change of [{ allowedMethods: ['DELETE'] }, { allowedHosts: ['evil.example'] }, { headerName: 'Other' }, { headerValuePrefix: 'Other ' }, { pathPrefixes: ['/v10'] }, { oauthScopes: ['extra'] }]) {
    assert.equal(runtimeApiDeclarationStillAllowed({ ...frozen, ...change }, frozen), false);
  }
});
