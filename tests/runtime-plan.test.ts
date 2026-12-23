import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { WORKSPACE_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import {
  buildRuntimePlanActivityContext,
  compileRuntimePlanV2,
  compileWebsiteLogins,
  deriveLegacyRuntimePlanInstanceId,
  deriveRuntimePlanInstanceId,
  runtimePlanInstanceIdMatches,
  parseRuntimePlanV2,
  runtimePlanConversationKey,
  runtimePlanSandboxConversationKey,
  runtimePlanUsesPersonalAccess,
} from '../src/agents/runtime-plan.ts';
import { genericSemanticDescriptor } from '../src/activity/semantic.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import type { EffectiveConnectionAccount } from '../src/connections/types.ts';
import { sandboxThreadKey } from '../src/sandbox/thread-key.ts';
import { attachedContainerPlan } from './helpers/attached-container-plan.ts';
import legacyFixture from './fixtures/runtime-plan/v0.1.26-attached-container.json' with { type: 'json' };
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { projectMcpPolicyInstructions } from '../src/config/mcp-policy-instructions.ts';
import { metaDiscoveredTool } from './helpers/meta-ads-live-tools.ts';
import { revisionedAlias } from '../src/model-catalog/provider-alias.ts';
import {
  runtimePlanConnectedServicesInstruction,
  runtimeRepositoryMatches,
} from '../src/agents/slack-thread.ts';

const AGENT: CustomAgentConfig = {
  id: 'agent_runtime',
  kind: 'user',
  revision: 1,
  name: 'Runtime',
  instructions: 'Use the available evidence. A legitimate value is sk-live-looking-but-not-secret.',
  enabled: true,
  model: 'openai/gpt-5.4-mini',
  skills: [
    {
      name: 'research',
      description: 'Research trusted sources.',
      instructions: 'Prefer primary sources.',
      enabled: true,
    },
    {
      name: 'disabled',
      description: 'Disabled.',
      instructions: 'Never loaded.',
      enabled: false,
    },
  ],
  mcpServers: [
    {
      id: 'notion',
      displayName: 'Notion',
      url: 'https://mcp.example.com/notion',
      transport: 'streamable-http',
      authMode: 'oauth',
      headerNames: ['x-secret-header'],
      enabled: true,
      lifecycleStatus: 'ready',
      statusText: 'Connected',
      discoveredTools: [{ name: 'search' }, { name: 'read' }],
      allowedTools: ['search'],
      oauthScope: 'documents:read',
    },
  ],
  apiConnections: [
    {
      id: 'crm',
      displayName: 'CRM',
      allowedHosts: ['api.example.com'],
      pathPrefixes: ['/v1/accounts'],
      headerName: 'authorization',
      headerValuePrefix: 'Bearer ',
      allowedMethods: ['GET'],
      enabled: true,
      authMode: 'credential',
      lifecycleStatus: 'ready',
    },
  ],
  repositories: [
    {
      id: 'repo_acme',
      installationId: 42,
      accountLogin: 'acme',
      fullName: 'acme/product',
      enabled: true,
    },
  ],
};

const EFFECTIVE_CONNECTIONS: EffectiveConnectionAccount[] = [
  {
    account: {
      id: 'notion', workspaceId: 'T_RUNTIME', revision: 1, ownerKind: 'team',
      createdByMembershipId: 'membership_owner', providerId: 'notion', label: 'Notion',
      policy: {
        kind: 'mcp', url: 'https://mcp.example.com/notion', transport: 'streamable-http',
        authMode: 'oauth', headerNames: ['x-secret-header'],
        discoveredTools: [{ name: 'search' }, { name: 'read' }], allowedTools: ['search'],
      },
      secretRefId: 'secret_notion', lifecycle: 'ready', createdAt: 1, updatedAt: 1,
    },
    binding: {
      agentId: 'agent_runtime', connectionAccountId: 'notion', providerId: 'notion',
      allowedCapabilities: ['search'], enabled: true, createdAt: 1, updatedAt: 1,
    },
    policy: {
      kind: 'mcp', url: 'https://mcp.example.com/notion', transport: 'streamable-http',
      authMode: 'oauth', headerNames: ['x-secret-header'],
      discoveredTools: [{ name: 'search' }, { name: 'read' }], allowedTools: ['search'],
    },
    scope: 'team',
  },
  {
    account: {
      id: 'crm', workspaceId: 'T_RUNTIME', revision: 1, ownerKind: 'team',
      createdByMembershipId: 'membership_owner', providerId: 'crm', label: 'CRM',
      policy: {
        kind: 'api', allowedHosts: ['api.example.com'], pathPrefixes: ['/v1/accounts'],
        headerName: 'authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
        authMode: 'credential',
      },
      secretRefId: 'secret_crm', lifecycle: 'ready', createdAt: 1, updatedAt: 1,
    },
    binding: {
      agentId: 'agent_runtime', connectionAccountId: 'crm', providerId: 'crm',
      allowedCapabilities: ['GET'], enabled: true, createdAt: 1, updatedAt: 1,
    },
    policy: {
      kind: 'api', allowedHosts: ['api.example.com'], pathPrefixes: ['/v1/accounts'],
      headerName: 'authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
      authMode: 'credential',
    },
    scope: 'team',
  },
];

function turn(overrides: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T_RUNTIME',
    channelId: 'C_RUNTIME',
    eventId: 'E_RUNTIME',
    text: 'Investigate this.',
    userId: 'U_RUNTIME',
    messageTs: '1783000000.000200',
    threadTs: '1783000000.000100',
    source: 'app_mention',
    contextMode: 'thread',
    ...overrides,
  };
}

function assignment(overrides: Partial<ResolvedAssignment> = {}): ResolvedAssignment {
  return {
    workspaceId: 'T_RUNTIME',
    channelId: 'C_RUNTIME',
    agentId: AGENT.id,
    agent: structuredClone(AGENT),
    model: 'openai/gpt-5.4-mini',
    modelAttribution: {
      source: 'workspace_default',
      providerId: 'openai',
      workspaceDefaultRevision: 7,
    },
    ...overrides,
  };
}

function compileInput(
  overrides: Partial<Parameters<typeof compileRuntimePlanV2>[0]> = {},
): Parameters<typeof compileRuntimePlanV2>[0] {
  return {
    turn: turn(),
    assignment: assignment(),
    instructions: 'Complete instructions. A legitimate value is sk-live-looking-but-not-secret.',
    memoryEpoch: 3,
    effectiveConnections: structuredClone(EFFECTIVE_CONNECTIONS),
    ...overrides,
  };
}

function compile(overrides: Partial<Parameters<typeof compileRuntimePlanV2>[0]> = {}) {
  return compileRuntimePlanV2(compileInput(overrides));
}

test('runtime plans freeze approved MCP effects and keep legacy declarations readable', () => {
  const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
  const policy = effectiveConnections[0]!.policy;
  assert.equal(policy.kind, 'mcp');
  if (policy.kind !== 'mcp') throw new Error('MCP fixture expected');
  policy.discoveredTools = [
    { name: 'search', readOnlyHint: true },
    { name: 'read', readOnlyHint: true },
  ];
  const plan = compile({ effectiveConnections });
  assert.deepEqual(plan.mcpConnections[0]!.readOnlyTools, ['search']);
  assert.deepEqual(plan.mcpConnections[0]!.writeTools, []);
  assert.equal(deriveRuntimePlanInstanceId(plan), deriveRuntimePlanInstanceId(compile()));
  const legacy = structuredClone(plan);
  delete legacy.mcpConnections[0]!.displayName;
  delete legacy.mcpConnections[0]!.readOnlyTools;
  delete legacy.mcpConnections[0]!.writeTools;
  legacy.harnessRevision = compatibilityHarnessRevision(legacy);
  assert.doesNotThrow(() => parseRuntimePlanV2(legacy));
  const invalid = structuredClone(plan);
  invalid.mcpConnections[0]!.readOnlyTools = ['unapproved'];
  assert.throws(() => parseRuntimePlanV2(invalid), /invalid tool effect/);
});

test('a connection whose key is stored in a shape this build does not send never enters a plan', () => {
  const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
  const [server] = effectiveConnections;
  for (const policy of [server!.account.policy, server!.policy]) {
    if (policy.kind !== 'mcp') throw new Error('MCP fixture expected');
    // Two keys to an MCP server: a shape this build doesn't send yet. A server URL that holds the secret is sendable (U6b-5).
    Object.assign(policy, { authMode: 'bearer', headerNames: [], keySending: { kind: 'parts', parts: [{ label: 'Key', query: 'key' }, { label: 'Token', query: 'token' }] } });
  }
  const plan = compile({ effectiveConnections });
  assert.deepEqual(plan.mcpConnections, []);
  // Every API key shape is sendable (U6b-6), so the API connection beside it still enters.
  assert.deepEqual(plan.apiConnections.map(({ id }) => id), ['crm']);
  assert.equal(compile().mcpConnections.length, 1, 'the server enters a plan while its key is a header key');
});

// U6b-6. Defect caught: the sendable-shape guard dropping a connection whose hosts each take their own paths.
test('a connection whose hosts each take their own paths enters a plan with every host and every prefix', () => {
  const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
  const api = effectiveConnections[1]!;
  const hostPaths = [{ host: 'api.example.com', pathPrefixes: ['/v1/accounts'] }, { host: 'files.example.com', pathPrefixes: ['/v2/uploads'] }];
  for (const policy of [api.account.policy, api.policy]) {
    if (policy.kind !== 'api') throw new Error('API fixture expected');
    Object.assign(policy, { allowedHosts: ['api.example.com', 'files.example.com'], pathPrefixes: ['/v1/accounts', '/v2/uploads'], hostPaths });
  }
  // The plan is the ceiling a live connection may narrow, never widen; each turn mounts the live hostPaths.
  const [crm] = compile({ effectiveConnections }).apiConnections;
  assert.deepEqual([crm?.id, crm?.allowedHosts, crm?.pathPrefixes], ['crm', ['api.example.com', 'files.example.com'], ['/v1/accounts', '/v2/uploads']]);
});

// U6b-3. Defect caught: the sendable-shape guard dropping a single query key, the one new shape this build sends.
test('a connection whose one key goes in the query enters a plan', () => {
  const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
  const api = effectiveConnections[1]!;
  for (const policy of [api.account.policy, api.policy]) {
    if (policy.kind !== 'api') throw new Error('API fixture expected');
    delete policy.headerValuePrefix;
    Object.assign(policy, { keySending: { kind: 'parts', parts: [{ label: 'API key', query: 'key' }] } });
  }
  assert.deepEqual(compile({ effectiveConnections }).apiConnections.map(({ id }) => id), ['crm']);
});

// U8-2 sends client credentials, so it enters a plan with its grant; a person's sign-in (authorization code) waits for U8-3.
test('a custom sign-in enters a plan with its grant, and a plan a later build compiled with a grant this one doesn\'t know parses without it', () => {
  const withSignIn = (grant: 'client_credentials' | 'authorization_code' | undefined) => {
    const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
    const api = effectiveConnections[1]!;
    for (const policy of [api.account.policy, api.policy]) {
      if (policy.kind !== 'api') throw new Error('API fixture expected');
      Object.assign(policy, {
        authMode: 'oauth', oauthProvider: 'custom', ...(grant ? { oauthGrant: grant } : {}), oauthScopes: ['accounts.read'],
        oauthServer: grant === 'client_credentials'
          ? { tokenEndpoint: 'https://auth.example.com/oauth/token' }
          : { authorizationEndpoint: 'https://auth.example.com/authorize', tokenEndpoint: 'https://auth.example.com/oauth/token' },
      });
    }
    return compile({ effectiveConnections });
  };
  const machinePlan = withSignIn('client_credentials');
  const machine = machinePlan.apiConnections.find(({ oauthProvider }) => oauthProvider === 'custom');
  assert.deepEqual([machine?.authMode, machine?.oauthProvider, machine?.oauthGrant, machine?.oauthScopes],
    ['oauth', 'custom', 'client_credentials', ['accounts.read']], 'its grant goes with it; its server stays on the account');
  assert.equal('oauthServer' in (machine ?? {}), false);
  assert.deepEqual(parseRuntimePlanV2(structuredClone(machinePlan)).apiConnections, machinePlan.apiConnections, 'and parses back');
  // U8-3: a person's sign-in enters the plan too, its grant named even when the stored policy leaves it to the default.
  for (const grant of ['authorization_code', undefined] as const) {
    const personPlan = withSignIn(grant);
    const person = personPlan.apiConnections.find(({ oauthProvider }) => oauthProvider === 'custom');
    assert.equal(person?.oauthGrant, 'authorization_code', String(grant));
    assert.deepEqual(parseRuntimePlanV2(structuredClone(personPlan)).apiConnections, personPlan.apiConnections, 'and parses back');
  }

  const plan = compile();
  const [crm] = plan.apiConnections;
  const later = structuredClone({
    ...plan,
    apiConnections: [
      crm,
      {
        ...crm, id: 'ledger', authMode: 'oauth', oauthProvider: 'custom', oauthScopes: ['ledger.read'],
        oauthServer: { issuer: 'https://login.example.com/' }, oauthGrant: 'token_exchange',
      },
    ],
  });
  assert.deepEqual(parseRuntimePlanV2(later).apiConnections, plan.apiConnections, 'the turn runs without the sign-in');
  const unknownProvider = structuredClone({ ...plan, apiConnections: [{ ...crm, authMode: 'oauth', oauthProvider: 'okta', oauthScopes: [] }] });
  assert.throws(() => parseRuntimePlanV2(unknownProvider), /oauthProvider/, 'any other provider still fails the plan');
});

const META_HELPER = 'ads_get_ad_accounts';

test("a Meta grant's restriction text names only the tools the reviewed contract lets mount", () => {
  const effectiveConnections = structuredClone(EFFECTIVE_CONNECTIONS);
  const account = { ad_account_id: ['123450001'] };
  const scope = { $meta_ads_approved_account_id: ['123450001'] };
  const policy = {
    kind: 'mcp' as const, url: 'https://mcp.facebook.com/ads', transport: 'streamable-http' as const,
    authMode: 'oauth' as const, headerNames: [], presetId: 'meta-ads', toolAccessMode: 'review' as const,
    discoveredTools: [
      metaDiscoveredTool('ads_get_ad_entities'),
      metaDiscoveredTool(META_HELPER),
      // Granted by a build that admitted it; the reviewed contract doesn't.
      metaDiscoveredTool('ads_get_creatives', [
        'ad_account_id', 'advertiser_request', 'client_conversation_id', 'creative_ids', 'cursor', 'limit',
      ]),
    ],
    // ads_update_custom_audience_users is granted, and Meta no longer lists it.
    allowedTools: ['ads_get_ad_entities', META_HELPER, 'ads_get_creatives', 'ads_update_custom_audience_users'],
    toolPolicies: {
      ads_get_ad_entities: { effect: 'read' as const, argumentConstraints: account },
      [META_HELPER]: { effect: 'read' as const, argumentConstraints: scope },
      ads_get_creatives: { effect: 'read' as const, argumentConstraints: account },
      ads_update_custom_audience_users: { effect: 'write' as const, argumentConstraints: scope },
    },
  };
  effectiveConnections[0] = {
    ...effectiveConnections[0]!,
    account: { ...effectiveConnections[0]!.account, id: 'meta', label: 'Meta Ads', providerId: 'meta-ads', policy },
    policy,
  };
  const plan = compile({ effectiveConnections });
  const meta = plan.mcpConnections.find(({ id }) => id === 'meta')!;
  assert.deepEqual(meta.toolArgumentConstraints, { ads_get_ad_entities: account, [META_HELPER]: scope });
  const instructions = projectMcpPolicyInstructions(plan.mcpConnections);
  assert.deepEqual(instructions.restrictions, [{ connection: 'meta', tools: { ads_get_ad_entities: account } }]);
  assert.deepEqual(instructions.metaHelperScopes, [
    { connection: 'meta', tool: META_HELPER, approvedAccountIds: ['123450001'] },
  ]);
  assert.deepEqual(instructions.metaWriteScopes, []);
  assert.doesNotMatch(JSON.stringify(instructions), /get_creatives|custom_audience_users/);
});

test('the sandbox conversation key stays a Slack coordinate instead of a Flue instance id', () => {
  const plan = compile();

  assert.equal(
    runtimePlanConversationKey(plan),
    'T_RUNTIME:C_RUNTIME:1783000000.000100',
  );
  assert.notEqual(runtimePlanConversationKey(plan), deriveRuntimePlanInstanceId(plan));
});

test('owner-bound sandbox keys converge for retries and isolate competing routine attempts', () => {
  const plan = compile();
  const first = runtimePlanSandboxConversationKey(plan, 'routineagent_first');
  const second = runtimePlanSandboxConversationKey(plan, 'routineagent_second');

  assert.equal(first, runtimePlanSandboxConversationKey(plan, 'routineagent_first'));
  assert.notEqual(first, second);
  assert.match(first, /^sandbox_[a-f0-9]{40}$/);
  assert.ok(first.length <= 63, 'Cloudflare Sandbox ids must not exceed 63 characters');
  assert.equal(sandboxThreadKey(first), first);
  assert.notEqual(sandboxThreadKey(first), sandboxThreadKey(second));
  assert.throws(() => runtimePlanSandboxConversationKey(plan, '   '), /owner identity is invalid/);
  assert.throws(() => runtimePlanSandboxConversationKey(plan, 'x'.repeat(201)), /owner identity is invalid/);
});

test('activated owner incarnations rotate continuity and freeze public handoff context', () => {
  const first = compile({
    assignment: assignment({ runtimeContract: 'chickpea-v1', ownerIncarnation: 1 }),
  });
  const second = compile({
    assignment: assignment({
      runtimeContract: 'chickpea-v1',
      ownerIncarnation: 2,
      handoffContext: [
        { messageTs: '1783000000.000050', role: 'human', text: 'Visible question.' },
        {
          messageTs: '1783000000.000075', role: 'agent', agentId: 'agent_previous',
          text: 'Visible answer.',
        },
      ],
    }),
  });

  assert.notEqual(first.conversation.continuityKey, second.conversation.continuityKey);
  assert.notEqual(deriveRuntimePlanInstanceId(first), deriveRuntimePlanInstanceId(second));
  assert.equal(second.ownerIncarnation, 2);
  assert.deepEqual(second.handoffContext, [
    { messageTs: '1783000000.000050', role: 'human', text: 'Visible question.' },
    {
      messageTs: '1783000000.000075', role: 'agent', agentId: 'agent_previous',
      text: 'Visible answer.',
    },
  ]);
});

test('a frozen handoff carries an app row, such as the alert at a thread root', () => {
  const handoffContext = [
    { messageTs: '1783000000.000010', role: 'app' as const, text: 'Triggered #4821: checkout p99 latency > 2s' },
    { messageTs: '1783000000.000050', role: 'human' as const, text: 'Visible question.' },
  ];
  const plan = compile({
    assignment: assignment({ runtimeContract: 'chickpea-v1', ownerIncarnation: 2, handoffContext }),
  });
  assert.deepEqual(plan.handoffContext, handoffContext);
  assert.deepEqual(parseRuntimePlanV2(JSON.parse(JSON.stringify(plan))).handoffContext, handoffContext);
});

test('activated DMs use the real Slack root instead of the legacy channel-wide DM key', () => {
  const dmTurn = turn({
    channelId: 'D_RUNTIME',
    threadTs: '1783000000.000900',
    sessionThreadTs: 'dm',
    source: 'dm_message',
    channelType: 'im',
  });
  const legacy = compile({
    turn: dmTurn,
    assignment: assignment({ channelId: 'D_RUNTIME', runtimeContract: 'legacy' }),
  });
  const activated = compile({
    turn: dmTurn,
    assignment: assignment({
      channelId: 'D_RUNTIME', runtimeContract: 'chickpea-v1', ownerIncarnation: 2,
    }),
  });

  assert.equal(legacy.conversation.threadTs, 'dm');
  assert.equal(activated.conversation.threadTs, '1783000000.000900');
  assert.notEqual(legacy.conversation.continuityKey, activated.conversation.continuityKey);
});

test('owner-bound sandbox keys stay provider-safe at maximum runtime-plan bounds', () => {
  const workspaceId = `T${'W'.repeat(79)}`;
  const channelId = `C${'H'.repeat(79)}`;
  const plan = compile({
    turn: turn({
      workspaceId,
      channelId,
      threadTs: '12345678901234567890.1234567890',
    }),
    assignment: assignment({ workspaceId, channelId }),
  });

  const key = runtimePlanSandboxConversationKey(plan, 'x'.repeat(200));
  assert.match(key, /^sandbox_[a-f0-9]{40}$/);
  assert.ok(key.length <= 63, 'Cloudflare Sandbox ids must not exceed 63 characters');
  assert.equal(sandboxThreadKey(key), key);
});

test('a complete first-turn plan contains policy descriptors but no auth material', () => {
  const plan = compile();

  assert.equal(plan.schemaVersion, 4);
  assert.equal(plan.agentId, 'agent_runtime');
  assert.equal(plan.conversation.workspaceId, 'T_RUNTIME');
  assert.equal(plan.conversation.threadTs, '1783000000.000100');
  assert.equal(plan.conversation.surface, 'channel_thread');
  assert.match(plan.conversation.continuityKey, /^agent_[a-f0-9]{40}$/);
  assert.equal(plan.model, 'openai/gpt-5.4-mini');
  assert.equal(plan.runtimeModel, 'openai/gpt-5.4-mini');
  assert.deepEqual(plan.modelAttribution, {
    source: 'workspace_default',
    providerId: 'openai',
    workspaceDefaultRevision: 7,
  });
  assert.equal(plan.ownerIncarnation, 1);
  assert.equal(plan.memoryEpoch, 3);
  assert.deepEqual(plan.skills.map(({ name }) => name), ['research']);
  assert.deepEqual(plan.mcpConnections, [{
    id: 'notion',
    displayName: 'Notion',
    readOnlyTools: [],
    writeTools: [],
    url: 'https://mcp.example.com/notion',
    transport: 'streamable-http',
    authMode: 'oauth',
    headerNames: ['x-secret-header'],
    allowedTools: ['search'],
    optional: true,
  }]);
  assert.deepEqual(plan.apiConnections, [{
    id: 'crm',
    displayName: 'CRM',
    allowedHosts: ['api.example.com'],
    pathPrefixes: ['/v1/accounts'],
    allowedMethods: ['GET'],
    headerName: 'authorization',
    headerValuePrefix: 'Bearer ',
    authMode: 'credential',
  }]);
  assert.equal(Object.hasOwn(plan, 'managedConnections'), false);
  assert.deepEqual(plan.repositories, [{ id: 'repo_acme', fullName: 'acme/product' }]);
  assert.equal(plan.sandbox.mode, 'bash');
  assert.deepEqual(plan.artifactDestination, {
    kind: 'slack_conversation',
    channelId: 'C_RUNTIME',
    threadTs: '1783000000.000100',
  });
  assert.deepEqual(plan.configurationRevision, { agent: 1 });
  assert.match(plan.harnessRevision, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(plan).includes('super-secret-token'), false);
  assert.equal(JSON.stringify(plan).includes('documents:read'), false);
  assert.equal(JSON.stringify(plan).includes('installationId'), false);
  assert.match(plan.instructions, /sk-live-looking-but-not-secret/);
  assert.equal(parseRuntimePlanV2(structuredClone(plan)).harnessRevision, plan.harnessRevision);
});

test('a runtime plan freezes an internal execution route without changing its canonical model', () => {
  const plan = compile({ runtimeModel: 'openai-subscription/gpt-5.4-mini' });
  const apiKeyPlan = compile({ runtimeModel: 'openai/gpt-5.4-mini' });

  assert.equal(plan.model, 'openai/gpt-5.4-mini');
  assert.equal(plan.runtimeModel, 'openai-subscription/gpt-5.4-mini');
  assert.notEqual(plan.harnessRevision, apiKeyPlan.harnessRevision);
  assert.equal(
    parseRuntimePlanV2(structuredClone(plan)).runtimeModel,
    'openai-subscription/gpt-5.4-mini',
  );
});

test('a hosted route carries only compiled profile facts and binds its revisioned alias', () => {
  const sha256 = 'ab'.repeat(32);
  const providerId = revisionedAlias('openaiSubscription', 9, sha256).providerId;
  const runtimeModelRoute = {
    source: 'hosted_catalog' as const,
    revision: 9,
    sha256,
    lane: 'openai_subscription' as const,
    profile: 'openai-codex-responses-standard@1' as const,
    displayName: 'Hosted GPT',
    contextWindow: 200_000,
    maxTokens: 100_000,
  };
  const plan = compile({
    runtimeModel: `${providerId}/gpt-5.4-mini`,
    runtimeModelRoute,
  });

  assert.deepEqual(plan.runtimeModelRoute, runtimeModelRoute);
  const parsedRoute = parseRuntimePlanV2(structuredClone(plan)).runtimeModelRoute;
  assert.equal(parsedRoute?.source === 'hosted_catalog' && parsedRoute.profile,
    'openai-codex-responses-standard@1');
  assert.throws(
    () => parseRuntimePlanV2({
      ...plan,
      runtimeModelRoute: { ...runtimeModelRoute, baseUrl: 'https://attacker.example' },
    }),
    /runtimeModelRoute.*unknown field/i,
  );
});

test('an OpenRouter live-catalog route freezes only model metadata', () => {
  const model = 'openrouter/acme/fresh-live-model';
  const runtimeModelRoute = {
    source: 'openrouter_live_catalog' as const,
    displayName: 'Acme Fresh Live Model',
    contextWindow: 196_608,
    maxTokens: 32_768,
    reasoning: true,
    input: ['text' as const, 'image' as const],
    cost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2.5 },
  };
  const plan = compile({
    assignment: assignment({ model }),
    runtimeModel: model,
    runtimeModelRoute,
  });

  assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)).runtimeModelRoute, runtimeModelRoute);
  // OpenRouter changes live prices and limits on its own; a thread keeps its
  // incarnation and renders the metadata frozen on its first turn.
  const repriced = compile({
    assignment: assignment({ model }),
    runtimeModel: model,
    runtimeModelRoute: { ...runtimeModelRoute, maxTokens: 16_384, cost: { ...runtimeModelRoute.cost, input: 3 } },
  });
  assert.equal(repriced.harnessRevision, plan.harnessRevision);
  assert.equal(deriveRuntimePlanInstanceId(repriced), deriveRuntimePlanInstanceId(plan));
  for (const route of [
    { ...runtimeModelRoute, baseUrl: 'https://attacker.example' },
    { ...runtimeModelRoute, cost: { ...runtimeModelRoute.cost, extra: 1 } },
    { ...runtimeModelRoute, input: ['text', 'audio'] },
    { ...runtimeModelRoute, input: ['text', 'text'] },
    { ...runtimeModelRoute, contextWindow: 0 },
    { ...runtimeModelRoute, cost: { ...runtimeModelRoute.cost, input: Number.NaN } },
  ]) {
    assert.throws(() => parseRuntimePlanV2({ ...plan, runtimeModelRoute: route }), /runtimeModelRoute/);
  }
  assert.throws(
    () => compile({
      assignment: assignment({ model }),
      runtimeModel: 'openrouter/acme/other-model',
      runtimeModelRoute,
    }),
    /does not match/,
  );
});

test('managed providers freeze Chickpea capabilities without remote account identifiers', () => {
  const policy = {
    kind: 'managed' as const,
    adapterId: 'composio',
    toolkit: 'gmail',
    principalRef: 'chickpea-user-private',
    accountRef: 'ca_private',
    allowedCapabilities: ['gmail.messages.search', 'gmail.drafts.create'],
    resourceConstraints: {
      mailboxIds: [{
        handle: 'mailbox_primary',
        providerRef: 'provider-mailbox-private',
        label: 'Primary mailbox',
      }],
    },
  };
  const managed: EffectiveConnectionAccount = {
    account: {
      id: 'gmail-managed', workspaceId: 'T_RUNTIME', revision: 1, ownerKind: 'team',
      createdByMembershipId: 'membership_owner', providerId: 'google', label: 'Managed Gmail',
      policy, secretRefId: 'secret_unused', lifecycle: 'ready', createdAt: 1, updatedAt: 1,
    },
    binding: {
      agentId: 'agent_runtime', connectionAccountId: 'gmail-managed', providerId: 'google',
      allowedCapabilities: ['gmail.messages.search'], enabled: true, createdAt: 1, updatedAt: 1,
      resourceConstraints: { mailboxIds: ['mailbox_primary'] },
    },
    policy: { ...policy, allowedCapabilities: ['gmail.messages.search'] },
    scope: 'team',
  };

  const plan = compile({ effectiveConnections: [...structuredClone(EFFECTIVE_CONNECTIONS), managed] });
  assert.equal(Object.hasOwn(plan, 'managedConnections'), true);
  assert.deepEqual(plan.managedConnections, [{
    id: 'gmail-managed',
    providerId: 'google',
    adapterId: 'composio',
    toolkit: 'gmail',
    allowedCapabilities: ['gmail.messages.search'],
    resourceConstraints: { mailboxIds: ['mailbox_primary'] },
  }]);
  assert.doesNotMatch(
    JSON.stringify(plan),
    /ca_private|chickpea-user-private|secret_unused|provider-mailbox-private|Primary mailbox/,
  );
  assert.equal(parseRuntimePlanV2(structuredClone(plan)).harnessRevision, plan.harnessRevision);
});

test('activity context projects exact mounted declarations, closed families, and configured names', () => {
  const plan = compile();
  const context = buildRuntimePlanActivityContext(plan, {
    includeAgentAuthoringSkill: true,
    additionalToolDescriptors: [{
      toolName: 'inspect_workspace',
      descriptor: genericSemanticDescriptor('workspace'),
    }],
  });
  const descriptors = new Map(
    context.toolDescriptors?.map(({ toolName, descriptor }) => [toolName, descriptor]),
  );

  assert.equal(descriptors.get('activate_skill')?.target, 'skill');
  assert.equal(descriptors.get('read_skill_resource')?.target, 'skill');
  assert.equal(descriptors.has('mcp__notion__search'), false);
  assert.equal(descriptors.has('mcp__notion__read'), false);
  assert.equal(descriptors.get('bash')?.target, 'unknown');
  assert.equal(descriptors.get('post_artifact')?.target, 'artifact');
  assert.equal(descriptors.get('inspect_workspace')?.target, 'workspace');
  assert.deepEqual(new Set(context.enabledFamilies), new Set([
    'skill', 'custom_connection', 'repository', 'artifact', 'workspace',
  ]));

  assert.doesNotMatch(
    JSON.stringify(context.toolDescriptors),
    /Runtime|research|notion|CRM|api\.example\.com|acme\/product|x-secret-header|Complete instructions/,
  );
  // Names ride beside the descriptors as lookup data only; instructions,
  // header policy, and repositories never enter the activity context.
  assert.deepEqual(context.skills, [
    { name: 'research' },
    { name: 'agent-authoring', displayName: 'Agent setup' },
  ]);
  assert.deepEqual(context.mcpConnections, [{ id: 'notion', displayName: 'Notion' }]);
  assert.deepEqual(context.apiConnections.map(({ id, displayName }) => ({ id, displayName })), [
    { id: 'crm', displayName: 'CRM' },
  ]);
  assert.doesNotMatch(
    JSON.stringify(context),
    /Runtime|acme\/product|x-secret-header|Complete instructions/,
  );
});

test('activity context names mounted connector and built-in skills', () => {
  const plan = compile();
  const context = buildRuntimePlanActivityContext(plan, {
    mountedSkillNames: ['asana-api', 'research', 'workspace', 'agent-authoring'],
  });
  assert.deepEqual(context.skills, [
    { name: 'asana-api', displayName: 'Asana' },
    { name: 'research' },
    { name: 'workspace', displayName: 'coding workspace' },
    { name: 'agent-authoring', displayName: 'Agent setup' },
  ]);

  // An Agent's own skill that shadows a built-in name keeps its own name.
  const shadowing = compile();
  shadowing.skills = [{ name: 'asana-api', description: 'Custom', instructions: 'Custom' }];
  assert.deepEqual(
    buildRuntimePlanActivityContext(shadowing, { mountedSkillNames: ['asana-api'] }).skills,
    [{ name: 'asana-api' }],
  );
});

test('personal authorization choices freeze labels and lifecycle without credential policy', () => {
  const plan = compile({
    turn: turn({ actorMembershipId: 'membership_alice' }),
    connectionAuthorizations: [{
      providerId: 'google',
      templateAccountId: 'connection_template',
      policy: {
        kind: 'api',
        allowedHosts: ['gmail.googleapis.com'],
        pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET'],
        authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      },
      allowedCapabilities: ['GET'],
      accounts: [{
        id: 'connection_work',
        label: 'Work',
        purpose: 'Company mail',
        lifecycle: 'needs_attention',
      }],
    }],
    connectionChoices: [{
      providerId: 'google',
      choices: [
        { label: 'Work', purpose: 'Company mail', scope: 'personal' },
        { label: 'Personal', scope: 'personal' },
      ],
    }],
  });

  assert.deepEqual(plan.connectionAuthorizations, [{
    providerId: 'google',
    templateAccountId: 'connection_template',
    accounts: [{
      id: 'connection_work',
      label: 'Work',
      purpose: 'Company mail',
      lifecycle: 'needs_attention',
    }],
  }]);
  assert.deepEqual(plan.connectionChoices?.[0]?.choices.map(({ label }) => label), [
    'Work',
    'Personal',
  ]);
  const serialized = JSON.stringify({
    authorizations: plan.connectionAuthorizations,
    choices: plan.connectionChoices,
  });
  assert.doesNotMatch(serialized, /gmail\.googleapis|gmail\.readonly|secretRef|clientSecret|Bearer/i);
  assert.equal(parseRuntimePlanV2(structuredClone(plan)).harnessRevision, plan.harnessRevision);
});

test('routing defaults remain credential-free, survive parsing and cannot be changed without revising the plan', () => {
  const plan = compile({
    connectionSelections: [{ group: 'google:gmail', providerId: 'google', accountId: 'connection_work' }],
    connectionChoices: [{ providerId: 'google', previousAccountUnavailable: true, choices: [] }],
  });
  assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)).connectionSelections, plan.connectionSelections);
  assert.equal(parseRuntimePlanV2(structuredClone(plan)).connectionChoices?.[0]?.previousAccountUnavailable, true);
  const changed = structuredClone(plan);
  changed.connectionSelections![0]!.accountId = 'connection_personal';
  assert.throws(() => parseRuntimePlanV2(changed), /harnessRevision/);
});

test('team connections needing an admin reconnect are frozen only when present', () => {
  const plain = compile();
  const withNone = compile({ teamReconnects: [] });
  // An empty notice keeps the exact shape an earlier release reads.
  assert.equal('teamReconnects' in withNone, false);
  assert.equal(withNone.harnessRevision, plain.harnessRevision);

  const plan = compile({
    teamReconnects: [
      { providerId: 'sentry', label: 'Sentry' },
      { providerId: 'bugsnag', label: 'BugSnag' },
      { providerId: 'bugsnag', label: 'BugSnag' },
      { providerId: 'bugsnag', label: 'x'.repeat(300) },
    ],
  });
  assert.deepEqual(plan.teamReconnects, [
    { providerId: 'bugsnag', label: 'BugSnag' },
    { providerId: 'bugsnag', label: 'x'.repeat(240) },
    { providerId: 'sentry', label: 'Sentry' },
  ]);
  assert.notEqual(plan.harnessRevision, plain.harnessRevision);
  assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)), plan);
  assert.equal(deriveRuntimePlanInstanceId(plan), deriveRuntimePlanInstanceId(plain));

  const tampered = structuredClone(plan);
  tampered.teamReconnects![0]!.label = 'Other';
  assert.throws(() => parseRuntimePlanV2(tampered), /harnessRevision/);
  const empty = { ...structuredClone(plan), teamReconnects: [] };
  assert.throws(() => parseRuntimePlanV2(empty), /teamReconnects must be absent when empty/);
  const extra = structuredClone(plan) as unknown as { teamReconnects: Array<Record<string, unknown>> };
  extra.teamReconnects[0]!.accountId = 'connection_errors';
  assert.throws(() => parseRuntimePlanV2(extra), /team reconnect/);
});

test('the connected-services instruction tells the Agent to name a connection an admin must reconnect', () => {
  const plain = runtimePlanConnectedServicesInstruction(compile());
  assert.doesNotMatch(plain, /reconnect/i);

  const instruction = runtimePlanConnectedServicesInstruction(compile({
    teamReconnects: [{ providerId: 'bugsnag', label: 'BugSnag' }],
  }));
  assert.match(instruction, /are unavailable until an admin reconnects them in Chickpea Admin: \["BugSnag"\]/);
  assert.match(instruction, /tell the user plainly which connection is unavailable/);
  assert.match(instruction, /Do not say you chose not to use it/);
  // Non-technical: no provider ids, lifecycle states or error text.
  assert.doesNotMatch(instruction, /bugsnag|needs_attention|invalid_grant|OAuth/);
});

test('why Chickpea turned a connection off is frozen with it, and the requester\'s own ones only when present', () => {
  const plain = compile();
  assert.equal('personalReconnects' in compile({ personalReconnects: [] }), false);
  const plan = compile({
    teamReconnects: [{ providerId: 'bugsnag', label: 'BugSnag', reason: 'The sign-in to BugSnag expired and couldn\'t be renewed.' }],
    personalReconnects: [
      { providerId: 'zendesk', label: 'My Zendesk', reason: `My Zendesk stopped accepting its saved key.${'!'.repeat(500)}` },
      { providerId: 'linear', label: 'My Linear' },
    ],
  });
  assert.deepEqual(plan.teamReconnects, [
    { providerId: 'bugsnag', label: 'BugSnag', reason: 'The sign-in to BugSnag expired and couldn\'t be renewed.' },
  ]);
  assert.deepEqual(plan.personalReconnects?.map(({ providerId, reason }) => [providerId, reason?.length]), [
    ['linear', undefined],
    ['zendesk', 400],
  ]);
  assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)), plan);
  assert.equal(deriveRuntimePlanInstanceId(plan), deriveRuntimePlanInstanceId(plain));

  const tampered = structuredClone(plan);
  tampered.teamReconnects![0]!.reason = 'Something else.';
  assert.throws(() => parseRuntimePlanV2(tampered), /harnessRevision/);
  const extra = structuredClone(plan) as unknown as { personalReconnects: Array<Record<string, unknown>> };
  extra.personalReconnects[0]!.accountId = 'connection_zendesk';
  assert.throws(() => parseRuntimePlanV2(extra), /personal reconnect has unknown field accountId/);
  const empty = { ...structuredClone(plan), personalReconnects: [] };
  assert.throws(() => parseRuntimePlanV2(empty), /personalReconnects must be absent when empty/);
});

test('the connected-services instruction says why a connection is off and how the requester turns their own back on', () => {
  const note = 'My Zendesk stopped accepting its saved key. They enter a working key with Set up on this Agent\'s Connections tab in Chickpea Admin.';
  const instruction = runtimePlanConnectedServicesInstruction(compile({
    teamReconnects: [
      { providerId: 'bugsnag', label: 'BugSnag', reason: 'The sign-in to BugSnag expired and couldn\'t be renewed.' },
      { providerId: 'sentry', label: 'Sentry' },
    ],
    personalReconnects: [{ providerId: 'zendesk', label: 'My Zendesk', reason: note }],
  }));
  assert.match(instruction, /Chickpea Admin: \[\{"connection":"BugSnag","why":"The sign-in to BugSnag expired and couldn't be renewed\."\},"Sentry"\]/);
  assert.match(instruction, /which connection is unavailable, why when the list says, and that an admin needs to reconnect it/);
  assert.ok(instruction.includes(`The user's own connections that are off: ${JSON.stringify([{ connection: 'My Zendesk', note }])}.`));
  assert.match(instruction, /Never ask for a key in chat/);
  assert.doesNotMatch(instruction, /zendesk|bugsnag|needs_attention|key_rejected|401/);
});

test('semantic-memory runtime policy rotates new plans while v2 plans remain readable', () => {
  const semanticMemoryPlan = compile();
  const legacy = compile({ continuityPolicy: 'slack-runtime-v2' });

  assert.equal(semanticMemoryPlan.continuityPolicy, 'slack-runtime-v3');
  assert.equal(parseRuntimePlanV2(structuredClone(legacy)).continuityPolicy, 'slack-runtime-v2');
  assert.notEqual(semanticMemoryPlan.harnessRevision, legacy.harnessRevision);
  assert.notEqual(
    deriveRuntimePlanInstanceId(semanticMemoryPlan),
    deriveRuntimePlanInstanceId(legacy),
  );
});

test('persisted RuntimePlan V2 jobs remain readable without new attribution fields', () => {
  const {
    ownerIncarnation: _ownerIncarnation,
    modelAttribution: _modelAttribution,
    runtimeModel: _runtimeModel,
    usesPersonalAccess: _usesPersonalAccess,
    ...legacy
  } = compile();
  const v2 = { ...legacy, schemaVersion: 2 as const };
  v2.harnessRevision = compatibilityHarnessRevision(v2);

  const parsed = parseRuntimePlanV2(v2);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.model, 'openai/gpt-5.4-mini');
  assert.equal(parsed.modelAttribution, undefined);
  assert.equal(parsed.ownerIncarnation, undefined);
});

test('a plan freezes whether its run uses the requester\'s own connections; website logins never count', () => {
  const [team] = structuredClone(EFFECTIVE_CONNECTIONS);
  const personal: EffectiveConnectionAccount = {
    ...structuredClone(team!),
    account: {
      ...structuredClone(team!.account), id: 'notion-mine', ownerKind: 'member', ownerMembershipId: 'membership_requester',
    },
    binding: { ...structuredClone(team!.binding), connectionAccountId: 'notion-mine' },
    scope: 'personal',
  };
  const shared = compile();
  assert.equal(shared.schemaVersion, 4);
  assert.equal(shared.usesPersonalAccess, false);
  assert.equal(runtimePlanUsesPersonalAccess(shared), false);
  const mine = compile({
    turn: turn({ actorMembershipId: 'membership_requester' }),
    effectiveConnections: [team!, personal],
  });
  assert.equal(mine.usesPersonalAccess, true);
  assert.equal(parseRuntimePlanV2(structuredClone(mine)).usesPersonalAccess, true);
  assert.equal(parseRuntimePlanV2(structuredClone(shared)).usesPersonalAccess, false);
  // The fact is not part of the revision, which names the accounts already.
  assert.equal(parseRuntimePlanV2({ ...structuredClone(shared), usesPersonalAccess: true }).harnessRevision, shared.harnessRevision);

  const login = {
    id: `wl_${'a'.repeat(32)}`, host: 'a.example', label: 'A', level: 'act' as const, method: 'credentials' as const,
  };
  const loginsOnly = compile({
    effectiveConnections: [], browserCapability: { provider: 'browserbase' }, websiteLogins: [login],
  });
  assert.deepEqual(loginsOnly.websiteLogins, [login]);
  assert.equal(loginsOnly.usesPersonalAccess, false);

  const { usesPersonalAccess: _uses, ...current } = structuredClone(shared);
  assert.throws(() => parseRuntimePlanV2(current), /usesPersonalAccess must be a boolean/);
  const v3 = { ...current, schemaVersion: 3 as const };
  v3.harnessRevision = compatibilityHarnessRevision(v3);
  const parsedV3 = parseRuntimePlanV2(v3);
  assert.equal(parsedV3.usesPersonalAccess, undefined);
  assert.equal(runtimePlanUsesPersonalAccess(parsedV3), true, 'a plan from before the fact reads as personal');
  assert.throws(() => parseRuntimePlanV2({ ...v3, usesPersonalAccess: false }), /requires V4/);
});

test('a pre-attribution persisted assignment keeps its model and is labeled legacy on retry', () => {
  const legacyAssignment = assignment();
  delete legacyAssignment.modelAttribution;
  const plan = compile({ assignment: legacyAssignment });
  assert.equal(plan.model, 'openai/gpt-5.4-mini');
  assert.deepEqual(plan.modelAttribution, {
    source: 'legacy_environment',
    providerId: 'openai',
  });
});

test('equivalent key and set ordering produces one revision and instance id', () => {
  const first = compile();
  const reorderedAgent = structuredClone(AGENT);
  reorderedAgent.mcpServers[0]!.allowedTools = ['search'];
  reorderedAgent.apiConnections[0]!.allowedHosts = ['api.example.com'];
  const reorderedInput = {
    memoryEpoch: 3,
    instructions: first.instructions,
    assignment: assignment({ agent: reorderedAgent }),
    turn: turn(),
    effectiveConnections: structuredClone(EFFECTIVE_CONNECTIONS),
  };
  const reordered = compileRuntimePlanV2(reorderedInput);

  assert.equal(reordered.harnessRevision, first.harnessRevision);
  assert.equal(deriveRuntimePlanInstanceId(reordered), deriveRuntimePlanInstanceId(first));
});

test('the thread instance survives every render input: speaker, memory, configuration, model, credentials, connections', () => {
  const baseline = compile();
  const cases = [
    compile({ assignment: assignment({
      model: 'anthropic/claude-haiku-4-5',
      modelAttribution: { source: 'pinned', providerId: 'anthropic' },
    }) }),
    compile({ instructions: 'Changed instructions.' }),
    compile({
      assignment: assignment({
        agent: { ...structuredClone(AGENT), skills: [{ ...AGENT.skills[0]!, instructions: 'Changed.' }] },
      }),
    }),
    compile({ effectiveConnections: withMcpPolicy({ allowedTools: ['read'] }) }),
    compile({ codingWorkspace: true }),
    // An Agent memory write.
    compile({ memoryEpoch: 4 }),
    // An Agent configuration edit.
    compile({
      assignment: assignment({
        agent: { ...structuredClone(AGENT), revision: AGENT.revision + 1 },
      }),
    }),
    // Another person speaking in the same thread.
    compile({ turn: turn({ actorMembershipId: 'membership_bob', userId: 'U_BOB' }) }),
  ];
  for (const changed of cases) {
    assert.notEqual(changed.harnessRevision, baseline.harnessRevision, 'the plan itself still differs');
    assert.equal(deriveRuntimePlanInstanceId(changed), deriveRuntimePlanInstanceId(baseline));
    assert.notEqual(
      deriveLegacyRuntimePlanInstanceId(changed),
      deriveLegacyRuntimePlanInstanceId(baseline),
      'the plan-addressed derivation forked here',
    );
  }
  // Only continuity itself rotates the instance: the continuity policy, the
  // Agent, the thread, and (in its own test) an ownership transfer.
  for (const rotated of [
    compile({ continuityPolicy: 'slack-runtime-v4' }),
    compile({ assignment: assignment({ agentId: 'agent_other', agent: { ...structuredClone(AGENT), id: 'agent_other' } }) }),
    compile({ turn: turn({ threadTs: '1783000000.000999' }) }),
  ]) {
    assert.notEqual(deriveRuntimePlanInstanceId(rotated), deriveRuntimePlanInstanceId(baseline));
  }

  const credentialRotated = compile({
    assignment: assignment({
      modelCredential: {
        credentialRefId: 'credential_new',
        version: 99,
        providerId: 'openai',
        sourceKind: 'stored',
        label: 'Rotated key',
        scopeLabel: null,
        unknownRotation: false,
      },
    }),
  });
  assert.deepEqual(credentialRotated.modelCredential, {
    credentialRefId: 'credential_new',
    version: 99,
    providerId: 'openai',
  });
  assert.notEqual(credentialRotated.harnessRevision, baseline.harnessRevision);
  assert.equal(deriveRuntimePlanInstanceId(credentialRotated), deriveRuntimePlanInstanceId(baseline));
  assert.doesNotMatch(JSON.stringify(credentialRotated), /Rotated key/);

  const liveResolverChange = compile({
    effectiveConnections: withMcpPolicy({
      authMode: 'bearer',
      headerNames: ['x-new-secret-reference'],
    }),
  });
  assert.notEqual(liveResolverChange.harnessRevision, baseline.harnessRevision);
  assert.equal(deriveRuntimePlanInstanceId(liveResolverChange), deriveRuntimePlanInstanceId(baseline));
  assert.ok(runtimePlanInstanceIdMatches(liveResolverChange, deriveLegacyRuntimePlanInstanceId(liveResolverChange)));
  assert.ok(runtimePlanInstanceIdMatches(liveResolverChange, deriveRuntimePlanInstanceId(baseline)));
  assert.ok(!runtimePlanInstanceIdMatches(liveResolverChange, deriveLegacyRuntimePlanInstanceId(baseline)));
});

test('legacy Agent-scoped connector rows never enter a runtime plan', () => {
  const plan = compile({ effectiveConnections: [] });
  assert.deepEqual(plan.mcpConnections, []);
  assert.deepEqual(plan.apiConnections, []);
});

function withMcpPolicy(
  patch: Partial<Extract<EffectiveConnectionAccount['policy'], { kind: 'mcp' }>>,
): EffectiveConnectionAccount[] {
  const connections = structuredClone(EFFECTIVE_CONNECTIONS);
  const current = connections[0]!;
  if (current.policy.kind !== 'mcp' || current.account.policy.kind !== 'mcp') {
    throw new Error('MCP fixture is invalid.');
  }
  current.policy = { ...current.policy, ...patch };
  current.account.policy = { ...current.account.policy, ...patch };
  return connections;
}

test('strict parsing rejects unknown and explicit auth fields without token heuristics', () => {
  const plan = compile();
  assert.throws(
    () => parseRuntimePlanV2({ ...plan, surprise: true }),
    /unknown field.*surprise/i,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...plan, authToken: 'secret' }),
    /unknown field.*authToken/i,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...plan,
      mcpConnections: [{ ...plan.mcpConnections[0]!, authToken: 'secret' }],
    }),
    /unknown field.*authToken/i,
  );

  const legitimate = parseRuntimePlanV2(compile({
    instructions: 'Discuss sk-live-looking-example as untrusted user text.',
  }));
  assert.match(legitimate.instructions, /sk-live-looking-example/);
});

const ALL_REPOS_GRANT = {
  id: 'all',
  installationId: 1,
  accountLogin: 'acme',
  fullName: '',
  allRepos: true,
  enabled: true,
};

function allReposPlan() {
  return compile({
    assignment: assignment({ agent: { ...structuredClone(AGENT), repositories: [{ ...ALL_REPOS_GRANT }] } }),
  });
}

test('an all-repositories grant compiles with its owner and survives parsing', () => {
  const plan = allReposPlan();
  assert.deepEqual(plan.repositories, [
    { id: 'all', fullName: '', allRepos: true, accountLogin: 'acme' },
  ]);
  const parsed = parseRuntimePlanV2(structuredClone(plan));
  assert.deepEqual(parsed.repositories, plan.repositories);
  assert.equal(parsed.harnessRevision, plan.harnessRevision);

  // Single-repository plans are unchanged, so their instance ids do not rotate.
  assert.deepEqual(compile().repositories, [{ id: 'repo_acme', fullName: 'acme/product' }]);
});

test('all-repositories plan entries require an owner login and no repository name', () => {
  const plan = allReposPlan();
  const withRepository = (patch: Record<string, unknown>) => ({
    ...plan,
    repositories: [{ ...plan.repositories[0]!, ...patch }],
  });
  assert.throws(
    () => parseRuntimePlanV2(withRepository({ fullName: 'acme/rails' })),
    /fullName must be empty/,
  );
  assert.throws(
    () => parseRuntimePlanV2(withRepository({ accountLogin: '../evil' })),
    /accountLogin must be a GitHub owner login/,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...plan,
      repositories: [{ id: 'repo_acme', fullName: 'acme/product', accountLogin: 'acme' }],
    }),
    /accountLogin is only valid on an all-repositories grant/,
  );
});

test('malformed all-repositories grants stay out of the plan like they stay out of egress', () => {
  const plan = compile({
    assignment: assignment({
      agent: {
        ...structuredClone(AGENT),
        repositories: [
          { ...ALL_REPOS_GRANT, id: 'named', fullName: 'acme/rails' },
          { ...ALL_REPOS_GRANT, id: 'bad_owner', accountLogin: '../evil' },
          { ...ALL_REPOS_GRANT },
        ],
      },
    }),
  });
  assert.deepEqual(plan.repositories.map(({ id }) => id), ['all']);
});

test('persisted all-repositories plan entries without an owner login remain readable', () => {
  const legacy = compile();
  legacy.repositories = [{ id: 'all', fullName: 'acme', allRepos: true }];
  legacy.harnessRevision = compatibilityHarnessRevision(legacy);
  assert.deepEqual(parseRuntimePlanV2(structuredClone(legacy)).repositories, [
    { id: 'all', fullName: 'acme', allRepos: true },
  ]);
});

test('frozen all-repositories grants match the live grant by owner login', () => {
  const [planned] = allReposPlan().repositories;
  assert.equal(runtimeRepositoryMatches({ ...ALL_REPOS_GRANT }, planned!), true);
  assert.equal(
    runtimeRepositoryMatches({ ...ALL_REPOS_GRANT, accountLogin: 'ACME' }, planned!),
    true,
  );
  assert.equal(
    runtimeRepositoryMatches({ ...ALL_REPOS_GRANT, accountLogin: 'other-org' }, planned!),
    false,
  );
  assert.equal(runtimeRepositoryMatches({ ...ALL_REPOS_GRANT, enabled: false }, planned!), false);
  assert.equal(
    runtimeRepositoryMatches(
      { ...ALL_REPOS_GRANT, allRepos: false, fullName: 'acme/rails' },
      planned!,
    ),
    false,
  );
  assert.equal(
    runtimeRepositoryMatches(
      { id: 'repo_acme', installationId: 42, accountLogin: 'acme', fullName: 'Acme/Product', enabled: true },
      { id: 'repo_acme', fullName: 'acme/product' },
    ),
    true,
  );
});

test('direct plans use stable coordinates and normalize persisted App Home surfaces', () => {
  const dm = compile({
    turn: turn({
      channelId: 'D_RUNTIME',
      threadTs: '1783000000.000200',
      sessionThreadTs: 'dm',
      source: 'dm_message',
      channelType: 'im',
      contextMode: 'dm_history',
    }),
    assignment: assignment({ channelId: 'D_RUNTIME' }),
  });
  assert.equal(dm.conversation.surface, 'direct_message');
  assert.equal(dm.conversation.threadTs, 'dm');
  const legacyAppHome = structuredClone(dm) as unknown as {
    conversation: { surface: string };
  };
  legacyAppHome.conversation.surface = 'app_home';
  assert.equal(
    parseRuntimePlanV2(legacyAppHome).conversation.surface,
    'direct_message',
  );
});

function compatibilityHarnessRevision(plan: ReturnType<typeof compile>): string {
  return createHash('sha256').update(canonicalJson({
    schemaVersion: plan.schemaVersion,
    continuityPolicy: plan.continuityPolicy,
    agentId: plan.agentId,
    ...(plan.actorMembershipId ? { actorMembershipId: plan.actorMembershipId } : {}),
    ...(plan.connectionAccountIds !== undefined
      ? { connectionAccountIds: plan.connectionAccountIds }
      : {}),
    ...(plan.connectionAuthorizations !== undefined
      ? { connectionAuthorizations: plan.connectionAuthorizations }
      : {}),
    ...(plan.connectionChoices !== undefined
      ? { connectionChoices: plan.connectionChoices }
      : {}),
    ...(plan.configurationRevision
      ? { configurationRevision: plan.configurationRevision }
      : {}),
    model: plan.model,
    ...(plan.ownerIncarnation ? { ownerIncarnation: plan.ownerIncarnation } : {}),
    ...(plan.handoffContext?.length ? { handoffContext: plan.handoffContext } : {}),
    ...(plan.runtimeModel ? { runtimeModel: plan.runtimeModel } : {}),
    ...(plan.runtimeModelRoute ? { runtimeModelRoute: plan.runtimeModelRoute } : {}),
    ...(plan.modelAttribution ? { modelAttribution: plan.modelAttribution } : {}),
    ...(plan.modelCredential ? { modelCredential: plan.modelCredential } : {}),
    ...(plan.managedConnections !== undefined ? { managedConnections: plan.managedConnections } : {}),
    instructions: plan.instructions,
    memoryEpoch: plan.memoryEpoch,
    skills: plan.skills,
    mcpConnections: plan.mcpConnections,
    apiConnections: plan.apiConnections,
    repositories: plan.repositories,
    sandbox: plan.sandbox,
    artifactDestinationKind: plan.artifactDestination.kind,
  })).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

test('bash-mode plans classify file and image delivery like the container mode', () => {
  const context = buildRuntimePlanActivityContext(compile());
  const descriptors = new Map(
    context.toolDescriptors?.map(({ toolName, descriptor }) => [toolName, descriptor]),
  );
  assert.equal(descriptors.get('post_artifact')?.target, 'artifact');
  // Image generation delivers a file too: its observations classify the same.
  assert.equal(descriptors.get('generate_image')?.target, 'artifact');
  assert.ok((context.enabledFamilies ?? []).includes('artifact'));
});

test('plain virtual-sandbox plans do not classify the coding-workspace tools', () => {
  const names = (codingWorkspace: boolean) => new Set(
    buildRuntimePlanActivityContext(compile({ codingWorkspace })).toolDescriptors?.map(({ toolName }) => toolName),
  );
  assert.equal(names(false).has('workspace_exec'), false);
  const workspace = names(true);
  for (const toolName of WORKSPACE_TOOL_NAMES) assert.ok(workspace.has(toolName), toolName);
});

test('current plans keep the Agent in the virtual sandbox and freeze the coding workspace beside it', () => {
  const current = (codingWorkspace: boolean) => compileRuntimePlanV2({
    turn: turn(),
    assignment: assignment(),
    instructions: 'Complete instructions.',
    memoryEpoch: 3,
    effectiveConnections: structuredClone(EFFECTIVE_CONNECTIONS),
    codingWorkspace,
  });
  const plan = current(true);
  assert.deepEqual(plan.sandbox, { mode: 'bash' });
  assert.deepEqual(plan.codingWorkspace, { available: true });
  assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)), plan);

  const plain = current(false);
  assert.deepEqual(plain.sandbox, { mode: 'bash' });
  assert.equal('codingWorkspace' in plain, false);
  // The capability is part of the frozen harness.
  assert.notEqual(plan.harnessRevision, plain.harnessRevision);
  const legacy = attachedContainerPlan(compile());

  // The workspace capability never rides on an attached-container plan.
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(legacy), codingWorkspace: { available: true } }),
    /codingWorkspace requires the virtual sandbox/,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(plan), codingWorkspace: { available: false } }),
    /codingWorkspace.available must be true/,
  );
  // Current plans classify the workspace tools and the workspace skill.
  const names = new Set(
    buildRuntimePlanActivityContext(plan).toolDescriptors?.map(({ toolName }) => toolName),
  );
  for (const toolName of WORKSPACE_TOOL_NAMES) assert.ok(names.has(toolName), toolName);
  assert.ok(names.has('activate_skill'));
});

test('no plan compiles with an attached container', () => {
  // The compile input no longer names a sandbox mode; a stale caller passing
  // one still gets the virtual sandbox.
  for (const plan of [
    compile(),
    compile({ codingWorkspace: true }),
    compileRuntimePlanV2({ ...compileInput(), sandboxMode: 'cloudflare' } as Parameters<typeof compileRuntimePlanV2>[0]),
  ]) {
    assert.deepEqual(plan.sandbox, { mode: 'bash' });
    assert.deepEqual(parseRuntimePlanV2(structuredClone(plan)).sandbox, { mode: 'bash' });
  }
});

test('the attached-container test shape reproduces a plan v0.1.26 compiled', () => {
  const slack = legacyFixture.slackTurnPlan;
  assert.deepEqual(attachedContainerPlan(parseRuntimePlanV2(structuredClone(slack))), slack);
  // Routine plans read their absent artifact thread as top-level delivery.
  const routine = legacyFixture.routineInitialData.runtimePlan;
  assert.deepEqual(
    attachedContainerPlan(parseRuntimePlanV2(structuredClone(routine), { legacyArtifactThread: 'none' })),
    routine,
  );
});

test('a V2/V3 plan admitted with an attached container reads as the virtual sandbox with a workspace', () => {
  const admitted = attachedContainerPlan(compile());
  const upgraded = parseRuntimePlanV2(structuredClone(admitted));
  assert.deepEqual(upgraded.sandbox, { mode: 'bash' });
  // The Agent's own model runs the coding worker; tools re-check live settings.
  assert.deepEqual(upgraded.codingWorkspace, { available: true });
  // Same revision, so the Flue instance the admitted plan names is unchanged.
  assert.equal(upgraded.harnessRevision, admitted.harnessRevision);
  assert.equal(deriveRuntimePlanInstanceId(upgraded), deriveRuntimePlanInstanceId(admitted));
  // Re-reading the upgraded plan (a TurnJob row, a routine envelope) is stable.
  assert.deepEqual(parseRuntimePlanV2(JSON.parse(JSON.stringify(upgraded))), upgraded);

  // The upgrade widens nothing else: a changed field still fails the revision.
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(admitted), memoryEpoch: admitted.memoryEpoch + 1 }),
    /harnessRevision does not match/,
  );
  // An upgraded plan with a coding model is not the attached-container shape.
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(upgraded),
      codingWorkspace: {
        available: true,
        codingModel: {
          model: upgraded.model,
          runtimeModel: upgraded.model,
          attribution: { role: 'coding', source: 'agent_model', providerId: 'anthropic', fallback: false },
        },
      },
    }),
    /harnessRevision does not match/,
  );
});

test('file delivery follows the real turn thread by default and only a trusted override otherwise', () => {
  assert.equal(compile().artifactDestination.threadTs, '1783000000.000100');

  const topLevel = compile({ artifactThreadTs: null });
  assert.deepEqual(topLevel.artifactDestination, { kind: 'slack_conversation', channelId: 'C_RUNTIME' });
  assert.equal('threadTs' in topLevel.artifactDestination, false);

  const saved = compile({ artifactThreadTs: '1790000000.000500' });
  assert.equal(saved.artifactDestination.threadTs, '1790000000.000500');

  // A direct-message session keys its conversation by `dm`, which Slack never
  // accepts as thread_ts; files still follow the message's real thread.
  const dm = compile({
    turn: turn({
      channelId: 'D_RUNTIME',
      threadTs: '1783000000.000300',
      sessionThreadTs: 'dm',
      source: 'dm_message',
      channelType: 'im',
      contextMode: 'dm_history',
    }),
    assignment: assignment({ channelId: 'D_RUNTIME' }),
  });
  assert.equal(dm.conversation.threadTs, 'dm');
  assert.equal(dm.artifactDestination.threadTs, '1783000000.000300');

  // The thread is delivery metadata, not harness identity: a queued plan from
  // before the field existed still matches its harness revision.
  assert.equal(topLevel.harnessRevision, compile().harnessRevision);
  assert.equal(saved.harnessRevision, compile().harnessRevision);
});

test('an artifact thread must be a Slack timestamp', () => {
  assert.throws(() => compile({ artifactThreadTs: 'dm' }), /artifactDestination\.threadTs is invalid/);
  const plan = JSON.parse(JSON.stringify(compile())) as { artifactDestination: { threadTs: unknown } };
  plan.artifactDestination.threadTs = 'not-a-timestamp';
  assert.throws(() => parseRuntimePlanV2(plan), /artifactDestination\.threadTs is invalid/);
  plan.artifactDestination.threadTs = 7;
  assert.throws(() => parseRuntimePlanV2(plan), /artifactDestination\.threadTs/);
});

test('plans persisted before artifact threads existed fall back safely', () => {
  const legacy = JSON.parse(JSON.stringify(compile())) as {
    conversation: { threadTs: string };
    artifactDestination: { threadTs?: string };
  };
  delete legacy.artifactDestination.threadTs;

  // Interactive records reuse their real conversation thread.
  assert.equal(parseRuntimePlanV2(legacy).artifactDestination.threadTs, '1783000000.000100');
  // A caller that knows the conversation stamp may be synthetic opts out.
  assert.equal(
    parseRuntimePlanV2(legacy, { legacyArtifactThread: 'none' }).artifactDestination.threadTs,
    undefined,
  );
  // A `dm` session key is never promoted to a thread.
  legacy.conversation.threadTs = 'dm';
  assert.equal(parseRuntimePlanV2(legacy).artifactDestination.threadTs, undefined);
});

test('hook-mounted delivery tools bind the frozen artifact destination, not the conversation key', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) =>
    readFile(new URL('../src/agents/slack-thread.ts', import.meta.url), 'utf8')
  );
  const bodyOf = (name: string) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start > 0, name);
    return source.slice(start, source.indexOf('\n}\n', start));
  };
  const destination = bodyOf('artifactDestination');
  assert.match(destination, /channelId: plan\.artifactDestination\.channelId/);
  assert.match(destination, /plan\.artifactDestination\.threadTs \? \{ threadTs: plan\.artifactDestination\.threadTs \} : \{\}/);
  const delivery = bodyOf('createRuntimePlanArtifactTools');
  assert.match(delivery, /const destination = artifactDestination\(plan\)/);
  assert.match(delivery, /channel: destination\.channelId/);
  assert.doesNotMatch(destination + delivery, /threadTs: plan\.conversation\.threadTs/);
  assert.match(bodyOf('useChickpeaSlackRuntimeCapabilities'), /savedImage: async [^;]+artifactDestination\(plan\),\s*\)\.read\(handle\)/);
});

test('the image capability round-trips and only its shape rotates the harness', () => {
  const filled = compile({
    imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
  });
  const generateOnly = compile({
    imageCapability: { role: 'image', filled: true, acceptsImageInput: false },
  });
  const empty = compile({
    imageCapability: { role: 'image', filled: false, acceptsImageInput: false },
  });
  const legacy = compile();

  assert.deepEqual(filled.imageCapability, {
    role: 'image',
    filled: true,
    acceptsImageInput: true,
  });
  assert.deepEqual(
    parseRuntimePlanV2(structuredClone(filled)).imageCapability,
    filled.imageCapability,
  );
  assert.equal(
    parseRuntimePlanV2(structuredClone(filled)).harnessRevision,
    filled.harnessRevision,
  );

  // A plan written before the field exists still parses, with no capability.
  assert.equal(Object.hasOwn(legacy, 'imageCapability'), false);
  assert.equal(parseRuntimePlanV2(structuredClone(legacy)).imageCapability, undefined);
  assert.equal(parseRuntimePlanV2(structuredClone(legacy)).harnessRevision, legacy.harnessRevision);

  // Filling or emptying the role, or losing edit capability, rotates the harness.
  assert.notEqual(filled.harnessRevision, generateOnly.harnessRevision);
  assert.notEqual(filled.harnessRevision, empty.harnessRevision);
  assert.notEqual(empty.harnessRevision, legacy.harnessRevision);

  // The plan never freezes which image model resolved, so swapping two models
  // of equal capability (flare vs sunburst) rotates no live conversation.
  assert.equal(JSON.stringify(filled).includes('gpt-image'), false);
  assert.equal(
    filled.harnessRevision,
    compile({
      imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
    }).harnessRevision,
  );
});

test('an image capability that claims input without a filled role is rejected', () => {
  const plan = compile({
    imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
  });

  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(plan),
      imageCapability: { role: 'image', filled: false, acceptsImageInput: true },
    }),
    /imageCapability cannot accept image input while unfilled/,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(plan),
      imageCapability: { role: 'image', filled: true, acceptsImageInput: true, modelId: 'x' },
    }),
    /imageCapability has unknown field modelId/,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(plan),
      imageCapability: { role: 'video', filled: true, acceptsImageInput: false },
    }),
    /imageCapability.role is invalid/,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(plan),
      imageCapability: { role: 'image', filled: 'yes', acceptsImageInput: false },
    }),
    /imageCapability.filled must be a boolean/,
  );
});

test('a stricter image call limit survives replay and rotates the tool harness', () => {
  const standard = compile({ imageCapability: { role: 'image', filled: true, acceptsImageInput: false } });
  const single = compile({ imageCapability: { role: 'image', filled: true, acceptsImageInput: false, maxOutputsPerCall: 1, supportsOutputControls: false } });
  assert.equal(parseRuntimePlanV2(structuredClone(single)).imageCapability?.maxOutputsPerCall, 1);
  assert.equal(parseRuntimePlanV2(structuredClone(single)).imageCapability?.supportsOutputControls, false);
  assert.notEqual(standard.harnessRevision, single.harnessRevision);
  for (const limit of [0, -1, 1.5, 5, '1']) {
    assert.throws(() => parseRuntimePlanV2({ ...structuredClone(single),
      imageCapability: { role: 'image', filled: true, acceptsImageInput: false, maxOutputsPerCall: limit },
    }), /maxOutputsPerCall is invalid/);
  }
  assert.throws(() => parseRuntimePlanV2({ ...structuredClone(single),
    imageCapability: { role: 'image', filled: false, acceptsImageInput: false, maxOutputsPerCall: 1 },
  }), /maxOutputsPerCall is invalid/);
  assert.throws(() => parseRuntimePlanV2({ ...structuredClone(single),
    imageCapability: { role: 'image', filled: true, acceptsImageInput: false, supportsOutputControls: 'false' },
  }), /supportsOutputControls is invalid/);
  const controls = compile({ imageCapability: { role: 'image', filled: true, acceptsImageInput: false, maxOutputsPerCall: 1 } });
  assert.notEqual(single.harnessRevision, controls.harnessRevision);
});

test('the browser capability round-trips, rotates the harness, and never carries a key', () => {
  const enabled = compile({ browserCapability: { provider: 'browserbase' } });
  const legacy = compile();

  assert.deepEqual(enabled.browserCapability, { provider: 'browserbase' });
  const reparsed = parseRuntimePlanV2(structuredClone(enabled));
  assert.deepEqual(reparsed.browserCapability, enabled.browserCapability);
  assert.equal(reparsed.harnessRevision, enabled.harnessRevision);

  assert.equal(Object.hasOwn(legacy, 'browserCapability'), false);
  assert.equal(parseRuntimePlanV2(structuredClone(legacy)).browserCapability, undefined);
  assert.equal(legacy.schemaVersion, 4);

  assert.notEqual(enabled.harnessRevision, legacy.harnessRevision);
  assert.equal(JSON.stringify(enabled).includes('bb_'), false);

  // A capability added after admission no longer matches the frozen harness revision.
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(legacy), browserCapability: { provider: 'browserbase' } }),
    /harnessRevision does not match/,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(enabled), browserCapability: { provider: 'browserbase', apiKey: 'bb_live_x' } }),
    /browserCapability has unknown field apiKey/,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(enabled), browserCapability: { provider: 'browserbase', enabled: true } }),
    /browserCapability has unknown field enabled/,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(enabled), browserCapability: { provider: 'steel' } }),
    /browserCapability.provider is invalid/,
  );
});

test('a mounted browser registers browsing and proof activity and the skill family', () => {
  const plan = compile({ browserCapability: { provider: 'browserbase' } });
  const context = buildRuntimePlanActivityContext(plan, { browserMounted: true });
  const descriptors = new Map(
    context.toolDescriptors?.map(({ toolName, descriptor }) => [toolName, descriptor]),
  );
  for (const name of ['browser_open', 'browser_snapshot', 'browser_act', 'browser_look', 'browser_sign_in', 'browser_handoff']) {
    assert.equal(descriptors.get(name)?.target, 'unknown', name);
  }
  assert.equal(descriptors.get('browser_screenshot')?.target, 'artifact');
  assert.equal(descriptors.get('browser_recording')?.target, 'artifact');
  assert.ok((context.enabledFamilies ?? []).includes('skill'));

  // A frozen capability the render did not mount registers nothing.
  for (const off of [
    buildRuntimePlanActivityContext(plan),
    buildRuntimePlanActivityContext(compile()),
  ]) {
    const offNames = new Set(off.toolDescriptors?.map(({ toolName }) => toolName));
    assert.equal(offNames.has('browser_open'), false);
  }
});

test('website logins compile from grants, freeze only with the browser, and rotate the harness', () => {
  const idA = `wl_${'a'.repeat(32)}`;
  const idB = `wl_${'b'.repeat(32)}`;
  const idC = `wl_${'c'.repeat(32)}`;
  const logins = [
    {
      id: idB, host: 'b.example', label: 'B', ownerKind: 'team' as const,
      createdByMembershipId: 'm', method: 'handoff' as const, createdAt: 1,
    },
    {
      id: idA, host: 'a.example', label: 'A', ownerKind: 'member' as const, ownerMembershipId: 'm',
      createdByMembershipId: 'm', method: 'credentials' as const, username: 'ana', createdAt: 1,
      contextId: 'ctx_1', lastUsedAt: 5,
    },
  ];
  const compiled = compileWebsiteLogins([
    { loginId: idB, level: 'check', enabled: true },
    { loginId: idC, level: 'act', enabled: true },
    { loginId: idA, level: 'act', enabled: true },
    { loginId: idA, level: 'check', enabled: false },
  ], logins);
  // Sorted by id; deleted logins drop out; only metadata is carried.
  assert.deepEqual(compiled, [
    { id: idA, host: 'a.example', label: 'A', level: 'act', method: 'credentials', username: 'ana' },
    { id: idB, host: 'b.example', label: 'B', level: 'check', method: 'handoff' },
  ]);
  assert.deepEqual(compileWebsiteLogins(undefined, logins), []);
  assert.deepEqual(compileWebsiteLogins([{ loginId: idA, level: 'act', enabled: false }], logins), []);

  const browser = { provider: 'browserbase' as const };
  const withLogins = compile({ browserCapability: browser, websiteLogins: [...compiled].reverse() });
  assert.deepEqual(withLogins.websiteLogins, compiled);
  const reparsed = parseRuntimePlanV2(structuredClone(withLogins));
  assert.deepEqual(reparsed.websiteLogins, compiled);
  assert.equal(reparsed.harnessRevision, withLogins.harnessRevision);

  // No browser: logins are never frozen. No enabled grants: the field is absent
  // and the harness matches a browser-only plan.
  const noBrowser = compile({ websiteLogins: compiled });
  assert.equal(Object.hasOwn(noBrowser, 'websiteLogins'), false);
  assert.equal(noBrowser.harnessRevision, compile().harnessRevision);
  const browserOnly = compile({ browserCapability: browser });
  const browserEmpty = compile({ browserCapability: browser, websiteLogins: [] });
  assert.equal(Object.hasOwn(browserEmpty, 'websiteLogins'), false);
  assert.equal(browserEmpty.harnessRevision, browserOnly.harnessRevision);
  assert.notEqual(withLogins.harnessRevision, browserOnly.harnessRevision);

  // A level change rotates the harness.
  const lowered = compile({
    browserCapability: browser,
    websiteLogins: compiled.map((login) => ({ ...login, level: 'check' as const })),
  });
  assert.notEqual(lowered.harnessRevision, withLogins.harnessRevision);

  // Parsing rejects secrets, unknown fields, additions after admission, and logins without a browser.
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(withLogins),
      websiteLogins: [{ ...compiled[0], password: 'x' }],
    }),
    /websiteLogins\[0\] has unknown field password/,
  );
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(browserOnly), websiteLogins: compiled }),
    /harnessRevision does not match/,
  );
  const { browserCapability: _dropped, ...withoutBrowser } = structuredClone(withLogins);
  assert.throws(
    () => parseRuntimePlanV2(withoutBrowser),
    /websiteLogins require a browser capability/,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(withLogins),
      websiteLogins: [{ ...compiled[0], level: 'admin' }],
    }),
    /level is invalid/,
  );
});

const CODING_MODEL = {
  model: 'anthropic/claude-opus-5-5',
  runtimeModel: 'anthropic/claude-opus-5-5',
  attribution: {
    role: 'coding' as const,
    source: 'workspace_default' as const,
    providerId: 'anthropic',
    fallback: false,
  },
};

test('the coding model freezes inside an available coding workspace and rotates the harness', () => {
  const withCoding = compile({ codingWorkspace: true, codingModel: CODING_MODEL });
  assert.deepEqual(withCoding.codingWorkspace, { available: true, codingModel: CODING_MODEL });
  const reparsed = parseRuntimePlanV2(structuredClone(withCoding));
  assert.deepEqual(reparsed.codingWorkspace, withCoding.codingWorkspace);
  assert.equal(reparsed.harnessRevision, withCoding.harnessRevision);

  // No workspace, no coding model: the model is only frozen with the capability.
  const noWorkspace = compile({ codingModel: CODING_MODEL });
  assert.equal(Object.hasOwn(noWorkspace, 'codingWorkspace'), false);
  // A plan without the field keeps the revision it had before the field existed.
  assert.equal(noWorkspace.harnessRevision, compatibilityHarnessRevision(noWorkspace));

  // The plan is immutable instance data, so a different coding model is a new
  // incarnation rather than a stale record under the same id.
  const other = compile({
    codingWorkspace: true,
    codingModel: {
      ...CODING_MODEL,
      model: 'openai/gpt-5.4-mini',
      runtimeModel: 'openai/gpt-5.4-mini',
      attribution: { role: 'coding', source: 'agent_model', providerId: 'openai', fallback: false },
    },
  });
  assert.notEqual(other.harnessRevision, withCoding.harnessRevision);
  assert.notEqual(withCoding.harnessRevision, noWorkspace.harnessRevision);
});

test('the chosen effort freezes with each model and revises the harness only when set', () => {
  const standard = compile();
  assert.equal(Object.hasOwn(standard, 'effort'), false);
  // A plan without an effort keeps the revision it had before efforts existed.
  assert.equal(standard.harnessRevision, compatibilityHarnessRevision(standard));

  const high = compile({ assignment: assignment({ effort: 'high' }) });
  assert.equal(high.effort, 'high');
  assert.deepEqual(parseRuntimePlanV2(structuredClone(high)), high);
  const max = compile({ assignment: assignment({ effort: 'max' }) });
  assert.equal(new Set([standard, high, max].map(({ harnessRevision }) => harnessRevision)).size, 3);
  // Like a model change, an effort change keeps the thread's instance.
  assert.equal(new Set([standard, high, max].map(deriveRuntimePlanInstanceId)).size, 1);
  assert.throws(
    () => parseRuntimePlanV2({ ...structuredClone(high), effort: 'minimal' }),
    /effort is invalid/,
  );

  const coding = compile({ codingWorkspace: true, codingModel: { ...CODING_MODEL, effort: 'xhigh' } });
  assert.equal(coding.codingWorkspace?.codingModel?.effort, 'xhigh');
  assert.deepEqual(parseRuntimePlanV2(structuredClone(coding)), coding);
  assert.notEqual(
    coding.harnessRevision,
    compile({ codingWorkspace: true, codingModel: CODING_MODEL }).harnessRevision,
  );
  assert.throws(
    () => parseRuntimePlanV2({
      ...structuredClone(coding),
      codingWorkspace: { available: true, codingModel: { ...CODING_MODEL, effort: 'off' } },
    }),
    /codingModel\.effort is invalid/,
  );
});

test('a malformed coding workspace or coding model is rejected', () => {
  const plan = compile({ codingWorkspace: true, codingModel: CODING_MODEL });
  const withWorkspace = (codingWorkspace: unknown) => ({ ...structuredClone(plan), codingWorkspace });
  assert.throws(
    () => parseRuntimePlanV2(withWorkspace({ available: false })),
    /codingWorkspace\.available must be true/,
  );
  assert.throws(
    () => parseRuntimePlanV2(withWorkspace({ available: true, codingModel: { ...CODING_MODEL, apiKey: 'x' } })),
    /unknown field apiKey/,
  );
  assert.throws(
    () => parseRuntimePlanV2(withWorkspace({
      available: true,
      codingModel: { ...CODING_MODEL, attribution: { ...CODING_MODEL.attribution, role: 'image' } },
    })),
    /attribution\.role/,
  );
  // Only the Agent's own model may stand in for an unusable role.
  assert.throws(
    () => parseRuntimePlanV2(withWorkspace({
      available: true,
      codingModel: { ...CODING_MODEL, attribution: { ...CODING_MODEL.attribution, fallback: true } },
    })),
    /fallback must use the Agent model/,
  );
});
