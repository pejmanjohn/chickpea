import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { projectMcpToolInputSchema } from '../src/config/mcp-test.ts';
import {
  resolveProfileMcpConnections,
  resolveRuntimePlanMcpConnections,
} from '../src/config/profile-mcp.ts';
import { META_ADS_OWNERSHIP_ORIGIN } from '../src/config/meta-ads-write-guard.ts';
import { MetaAdsBudgetDrafts } from '../src/config/meta-ads-budget-drafts.ts';
import { McpConnectionChangedError } from '../src/config/mcp-errors.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { projectEffectiveMcpConnections } from '../src/connections/runtime.ts';
import {
  closeNodeStateStores,
  getConfigStore,
} from '../src/config/state-backend.ts';
import type { McpConnectionConfig } from '../src/config/types.ts';
import type { RuntimePlanMcpConnectionV2 } from '../src/agents/runtime-plan.ts';
import type { EffectiveConnectionAccount } from '../src/connections/types.ts';
import { withEnv } from './helpers/env.ts';
import { metaDiscoveredTool, metaToolSchema } from './helpers/meta-ads-live-tools.ts';

const WRITE_TOOL = 'ads_update_entity';
const META_URL = 'https://mcp.facebook.com/ads';
const MANAGEMENT_SCOPE = 'ads_mcp_management ads_management';
const TOKEN = 'meta-write-token';
const ARGUMENTS = {
  ad_account_id: 'act_123',
  entity_id: '987654321',
  entity_type: 'campaign',
};
type GuardedFetchFactory = NonNullable<
  Parameters<typeof resolveProfileMcpConnections>[1]['createGuardedFetch']
>;
const NO_SECRETS_ENV = undefined;

function writeInputProjection() {
  const projection = projectMcpToolInputSchema({
    type: 'object',
    required: ['ad_account_id', 'entity_id', 'entity_type'],
    properties: {
      ad_account_id: { type: 'string' },
      entity_id: { type: 'string' },
      entity_type: { type: 'string', enum: ['campaign', 'ad_set', 'ad'] },
      fields: { type: 'object', properties: {
        daily_budget: { type: 'string' },
        status: { type: 'string' },
      } },
    },
    additionalProperties: false,
  }, WRITE_TOOL);
  assert.equal(projection.ambiguous, false, 'synthetic provider-shaped write schema must be admitted');
  return projection;
}

function metaWriteServer(overrides: Partial<McpConnectionConfig> = {}): McpConnectionConfig {
  return {
    id: 'meta',
    displayName: 'Meta Ads',
    url: META_URL,
    transport: 'streamable-http',
    authMode: 'oauth',
    headerNames: [],
    enabled: true,
    lifecycleStatus: 'ready',
    statusText: '',
    presetId: 'meta-ads',
    oauthAttemptId: '11111111-1111-4111-8111-111111111111',
    oauthScope: MANAGEMENT_SCOPE,
    discoveredTools: [{ name: WRITE_TOOL, inputSchema: writeInputProjection() }],
    allowedTools: [WRITE_TOOL],
    toolPolicies: {
      [WRITE_TOOL]: {
        effect: 'write',
        argumentConstraints: { ad_account_id: ['act_123'] },
      },
    },
    ...overrides,
  };
}

function effectiveMetaConnection(oauthAttemptId: string): EffectiveConnectionAccount {
  const server = metaWriteServer({ oauthAttemptId });
  const policy = {
    kind: 'mcp' as const,
    url: server.url,
    transport: server.transport,
    authMode: server.authMode,
    headerNames: [...server.headerNames],
    discoveredTools: [...server.discoveredTools],
    toolPolicies: server.toolPolicies!,
    allowedTools: [...server.allowedTools],
    oauthScope: MANAGEMENT_SCOPE,
    oauthAttemptId,
    presetId: 'meta-ads',
  };
  return {
    account: {
      id: 'connection_meta',
      workspaceId: 'T_TEST',
      revision: 1,
      ownerKind: 'team',
      createdByMembershipId: 'membership_owner',
      providerId: 'meta-ads',
      label: 'Meta Ads',
      policy,
      secretRefId: 'connection-account:connection_meta',
      lifecycle: 'ready',
      createdAt: 1,
      updatedAt: 1,
    },
    binding: {
      agentId: 'agent_meta',
      connectionAccountId: 'connection_meta',
      providerId: 'meta-ads',
      allowedCapabilities: [WRITE_TOOL],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    },
    policy,
    scope: 'team',
  };
}

function toolCall(name = WRITE_TOOL, argumentsValue: unknown = ARGUMENTS): Request {
  return new Request(META_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: argumentsValue },
    }),
  });
}

function orderedProvider(
  ownerAccountId = '123',
  beforeOwnershipResponse?: () => void | Promise<void>,
  configuredStatus?: unknown,
) {
  const events: string[] = [];
  const requests: Request[] = [];
  const createGuardedFetch = ((options: { allowedOrigin: string }) => {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      requests.push(request);
      if (options.allowedOrigin === META_ADS_OWNERSHIP_ORIGIN) {
        events.push('ownership GET');
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.get('authorization'), `Bearer ${TOKEN}`);
        await beforeOwnershipResponse?.();
        return Response.json({
          id: ARGUMENTS.entity_id,
          account_id: ownerAccountId,
          ...(configuredStatus === undefined ? {} : { configured_status: configuredStatus }),
        });
      }
      events.push('MCP POST');
      assert.equal(request.method, 'POST');
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    };
  }) as GuardedFetchFactory;
  return { events, requests, createGuardedFetch };
}

function runtimeDeclaration(server: McpConnectionConfig): RuntimePlanMcpConnectionV2 {
  return {
    id: server.id,
    ...(server.credentialRef ? { credentialRef: server.credentialRef } : {}),
    presetId: server.presetId!,
    displayName: server.displayName,
    url: server.url,
    transport: server.transport,
    authMode: server.authMode,
    headerNames: [...server.headerNames],
    oauthScope: server.oauthScope!,
    oauthAttemptId: server.oauthAttemptId!,
    allowedTools: [WRITE_TOOL],
    writeTools: [WRITE_TOOL],
    toolArgumentConstraints: {
      [WRITE_TOOL]: { ad_account_id: ['act_123'] },
    },
    optional: true,
  };
}

test('native direct profile MCP verifies ownership before sending a selected write', async () => {
  const server = metaWriteServer();
  const provider = orderedProvider();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_direct_meta_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  assert.deepEqual(definition?.tools, [WRITE_TOOL]);
  await definition!.fetch!(toolCall());
  assert.deepEqual(provider.events, ['ownership GET', 'MCP POST']);
});

test('native direct profile MCP rejects a bundled budget and pause before any provider egress', async () => {
  const server = metaWriteServer();
  const provider = orderedProvider();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_direct_meta_mixed_status_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall(WRITE_TOOL, {
    ...ARGUMENTS,
    fields: { daily_budget: '22500', status: 'PAUSED' },
  })), /status-only update/);
  assert.deepEqual(provider.events, []);
});

test('native direct profile MCP blocks an active budget update before MCP dispatch', async () => {
  const server = metaWriteServer();
  const provider = orderedProvider('123', undefined, 'ACTIVE');
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_direct_meta_active_budget_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall(WRITE_TOOL, {
    ...ARGUMENTS,
    fields: { daily_budget: '22500' },
  })), /may pause an active campaign.*Ads Manager/);
  assert.deepEqual(provider.events, ['ownership GET']);
  assert.equal(new URL(provider.requests[0]!.url).searchParams.get('fields'),
    'id,account_id,configured_status');
});

test('RuntimePlanV2 verifies ownership before sending a selected write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-plan-'));
  const agentId = 'agent_runtime_plan_meta_write';
  const server = metaWriteServer();
  const provider = orderedProvider();
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: agentId,
        name: 'Runtime Meta writer',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [server],
        apiConnections: [],
        repositories: [],
      });
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [runtimeDeclaration(created.mcpServers[0]!)],
        undefined,
        undefined,
        { createGuardedFetch: provider.createGuardedFetch },
      );
      await definition!.fetch!(toolCall());
      assert.deepEqual(provider.events, ['ownership GET', 'MCP POST']);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('RuntimePlanV2 blocks a write when Graph reports the wrong owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-owner-'));
  const agentId = 'agent_runtime_plan_wrong_owner';
  const server = metaWriteServer();
  const provider = orderedProvider('999');
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: agentId,
        name: 'Runtime Meta owner check',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [server],
        apiConnections: [],
        repositories: [],
      });
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [runtimeDeclaration(created.mcpServers[0]!)],
        undefined,
        undefined,
        { createGuardedFetch: provider.createGuardedFetch },
      );
      await assert.rejects(definition!.fetch!(toolCall()), /could not verify.*No ad changes were sent/i);
      assert.deepEqual(provider.events, ['ownership GET']);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a test run refuses a Meta Ads tool that is not a reviewed read, even one declared a read', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-test-run-'));
  const agentId = 'agent_runtime_plan_test_run';
  const server = metaWriteServer({
    toolPolicies: { [WRITE_TOOL]: { effect: 'read', argumentConstraints: { ad_account_id: ['act_123'] } } },
  });
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: agentId,
        name: 'Runtime Meta test run',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [server],
        apiConnections: [],
        repositories: [],
      });
      assert.equal(created.mcpServers[0]!.toolPolicies?.[WRITE_TOOL]?.effect, 'read', 'the Admin declared it a read');
      const call = async (readsOnly: boolean) => {
        const provider = orderedProvider();
        const [definition] = resolveRuntimePlanMcpConnections(
          agentId,
          [runtimeDeclaration(created.mcpServers[0]!)],
          undefined,
          undefined,
          { readsOnly, createGuardedFetch: provider.createGuardedFetch },
        );
        await definition!.fetch!(toolCall()).catch((error: unknown) => provider.events.push(String(error)));
        return provider.events;
      };
      assert.deepEqual(await call(false), ['ownership GET', 'MCP POST']);
      assert.deepEqual(await call(true), ['Error: MCP connection policy changed; a new agent instance is required.']);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('RuntimePlanV2 revocation during ownership preflight blocks MCP dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-revoked-'));
  const agentId = 'agent_runtime_plan_revoked';
  const frozen = metaWriteServer();
  const provider = orderedProvider('123', async () => {
    await getConfigStore().updateAgent(agentId, {
      mcpServers: [{ ...frozen, allowedTools: [] }],
    }, undefined, 'system');
  });
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: agentId,
        name: 'Runtime Meta revoked writer',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [frozen],
        apiConnections: [],
        repositories: [],
      });
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [runtimeDeclaration(created.mcpServers[0]!)],
        undefined,
        undefined,
        { createGuardedFetch: provider.createGuardedFetch },
      );
      await assert.rejects(definition!.fetch!(toolCall()), /policy changed/);
      assert.deepEqual(provider.events, ['ownership GET']);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('RuntimePlanV2 rejects OAuth reconnection after admission before Graph or MCP', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-reconnected-'));
  const agentId = 'agent_runtime_plan_reconnected';
  const frozen = metaWriteServer();
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const config = getConfigStore();
      const created = await config.createAgent({
        id: agentId,
        name: 'Runtime Meta reconnected writer',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [frozen],
        apiConnections: [],
        repositories: [],
      });
      const provider = orderedProvider();
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [runtimeDeclaration(created.mcpServers[0]!)],
        undefined,
        undefined,
        { createGuardedFetch: provider.createGuardedFetch },
      );
      await config.updateAgent(agentId, {
        mcpServers: [{
          ...frozen,
          oauthAttemptId: '22222222-2222-4222-8222-222222222222',
        }],
      }, undefined, 'system');
      await assert.rejects(definition!.fetch!(toolCall()), /policy changed/);
      assert.deepEqual(provider.events, []);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('RuntimePlanV2 rejects a dropped Meta preset marker before any outbound request', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-write-runtime-preset-'));
  const agentId = 'agent_runtime_plan_dropped_preset';
  const server = metaWriteServer({ url: 'https://mcp.example.com/mcp' });
  const provider = orderedProvider();
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: agentId,
        name: 'Runtime Meta missing preset',
        instructions: 'Exercise synthetic Meta write policy.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [server],
        apiConnections: [],
        repositories: [],
      });
      const declarationWithoutPreset = runtimeDeclaration(created.mcpServers[0]!);
      delete declarationWithoutPreset.presetId;
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [declarationWithoutPreset],
        undefined,
        undefined,
        { createGuardedFetch: provider.createGuardedFetch },
      );
      await assert.rejects(definition!.fetch!(toolCall()), /policy changed/);
      assert.deepEqual(provider.events, []);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a wrong owner blocks the MCP write', async () => {
  const server = metaWriteServer();
  const provider = orderedProvider('999');
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_wrong_owner',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall()), /could not verify.*No ad changes were sent/i);
  assert.deepEqual(provider.events, ['ownership GET']);
});

test('revocation during ownership preflight blocks MCP dispatch', async () => {
  const frozen = metaWriteServer();
  let current = frozen;
  const provider = orderedProvider('123', () => {
    current = { ...frozen, allowedTools: [] };
  });
  const [definition] = resolveProfileMcpConnections([frozen], {
    agentId: 'agent_revoked_during_preflight',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => current,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall()), /policy changed/);
  assert.deepEqual(provider.events, ['ownership GET']);
});

test('direct Meta ownership check reauthorizes after Graph DNS before credential egress', async () => {
  const frozen = metaWriteServer();
  let current = frozen;
  let releaseDns: (() => void) | undefined;
  let reachedDns: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { releaseDns = resolve; });
  const reached = new Promise<void>((resolve) => { reachedDns = resolve; });
  let outbound = 0;
  const createGuardedFetch = ((options: Parameters<typeof createMcpGuardedFetch>[0]) => {
    if (!options) throw new Error('guarded fetch options are required');
    return createMcpGuardedFetch({
      ...options,
      cloudflare: false,
      resolveAddresses: async () => {
        if (options.allowedOrigin === META_ADS_OWNERSHIP_ORIGIN) {
          reachedDns?.();
          await released;
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      pinnedFetch: async () => {
        outbound += 1;
        return Response.json({ id: ARGUMENTS.entity_id, account_id: '123' });
      },
    });
  }) as GuardedFetchFactory;
  const [definition] = resolveProfileMcpConnections([frozen], {
    agentId: 'agent_direct_graph_dns_fence',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => current,
    createGuardedFetch,
  });
  try {
    const pending = definition!.fetch!(toolCall());
    await reached;
    current = { ...frozen, enabled: false };
    releaseDns?.();
    await assert.rejects(pending, /could not verify/);
    assert.equal(outbound, 0);
  } finally {
    releaseDns?.();
  }
});

test('RuntimePlan Meta ownership check reauthorizes after Graph DNS before credential egress', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-graph-dns-fence-'));
  const agentId = 'agent_runtime_graph_dns_fence';
  const frozen = metaWriteServer();
  let releaseDns: (() => void) | undefined;
  let reachedDns: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { releaseDns = resolve; });
  const reached = new Promise<void>((resolve) => { reachedDns = resolve; });
  let outbound = 0;
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const config = getConfigStore();
      const created = await config.createAgent({
        id: agentId,
        name: 'Runtime Graph DNS fence',
        instructions: 'Reauthorize Meta ownership probes after DNS.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [frozen],
        apiConnections: [],
        repositories: [],
      });
      const createGuardedFetch = ((options: Parameters<typeof createMcpGuardedFetch>[0]) => {
        if (!options) throw new Error('guarded fetch options are required');
        return createMcpGuardedFetch({
          ...options,
          cloudflare: false,
          resolveAddresses: async () => {
            if (options.allowedOrigin === META_ADS_OWNERSHIP_ORIGIN) {
              reachedDns?.();
              await released;
            }
            return [{ address: '93.184.216.34', family: 4 }];
          },
          pinnedFetch: async () => {
            outbound += 1;
            return Response.json({ id: ARGUMENTS.entity_id, account_id: '123' });
          },
        });
      }) as GuardedFetchFactory;
      const [definition] = resolveRuntimePlanMcpConnections(
        agentId,
        [runtimeDeclaration(created.mcpServers[0]!)],
        undefined,
        undefined,
        { createGuardedFetch },
      );
      const pending = definition!.fetch!(toolCall());
      await reached;
      await config.updateAgent(agentId, {
        mcpServers: [{ ...created.mcpServers[0]!, enabled: false }],
      }, created.revision, 'system');
      releaseDns?.();
      await assert.rejects(pending, /could not verify/);
      assert.equal(outbound, 0);
    });
  } finally {
    releaseDns?.();
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('read-only OAuth scope blocks writes before Graph or Meta MCP', async () => {
  const server = metaWriteServer({ oauthScope: 'ads_mcp_management ads_read' });
  const provider = orderedProvider();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_read_scope_meta_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall()), /Reconnect Meta Ads with Reporting and editing access/);
  assert.deepEqual(provider.events, []);
});

test('bearer authentication blocks Meta writes before Graph or Meta MCP', async () => {
  const server = metaWriteServer({ authMode: 'bearer' });
  const provider = orderedProvider();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_bearer_meta_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall()), /Reconnect Meta Ads with Reporting and editing access/);
  assert.deepEqual(provider.events, []);
});

test('OAuth reconnection during ownership preflight blocks MCP dispatch', async () => {
  const effective = effectiveMetaConnection('11111111-1111-4111-8111-111111111111');
  const [frozen] = projectEffectiveMcpConnections([effective]);
  assert.ok(frozen);
  let current = frozen;
  const provider = orderedProvider('123', () => {
    const reconnected = effectiveMetaConnection('22222222-2222-4222-8222-222222222222');
    const [projected] = projectEffectiveMcpConnections([reconnected]);
    assert.ok(projected);
    current = projected;
  });
  const [definition] = resolveProfileMcpConnections([frozen], {
    agentId: 'agent_reconnected_during_preflight',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => current,
    createGuardedFetch: provider.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(toolCall()), /policy changed/);
  assert.deepEqual(provider.events, ['ownership GET']);
});

test('unselected and unknown tools never reach Meta MCP', async () => {
  const server = metaWriteServer();
  const provider = orderedProvider();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_unselected_meta_write',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: provider.createGuardedFetch,
  });
  for (const name of ['ads_activate_entity', 'ads_future_write']) {
    await assert.rejects(definition!.fetch!(toolCall(name)), /not selected/);
  }
  assert.deepEqual(provider.events, []);
});

test('a custom server marked with the Meta preset never sends its credential to Graph', async () => {
  const customUrl = 'https://mcp.example.com/mcp';
  const server = metaWriteServer({ url: customUrl });
  const captured: Request[] = [];
  const origins: string[] = [];
  const createGuardedFetch = ((options: { allowedOrigin: string }) => {
    origins.push(options.allowedOrigin);
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      captured.push(new Request(input, init));
      return Response.json({});
    };
  }) as GuardedFetchFactory;
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_custom_meta_spoof',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(new Request(customUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: WRITE_TOOL,
      arguments: ARGUMENTS,
    } }),
  })), /official Meta Ads endpoint/);
  assert.deepEqual(origins, ['https://mcp.example.com']);
  assert.deepEqual(captured, []);
});

const ACTIVATE_TOOL = 'ads_activate_entity';
const READ_TOOL = 'ads_get_ad_entities';
const BUDGET_TOOLS = [WRITE_TOOL, ACTIVATE_TOOL, READ_TOOL];
const CAMPAIGN = ARGUMENTS.entity_id;
const STAGE = { ...ARGUMENTS, fields: JSON.stringify({ daily_budget: 1900 }) };
const PUBLISH = { ...ARGUMENTS, object_ids: [CAMPAIGN] };
const UNSTAGED = 'Chickpea publishes only a budget change this Agent staged in this conversation. Stage the approved change first. Nothing was published.';
const STAGE_UNREADABLE = "Meta's answer to this budget change could not be read, so the change may be staged. Read the campaign and its pending draft before any other write.";
const NOTHING_CONFIRMED = "Meta Ads could not confirm this campaign's pending edits. No ad changes were sent.";
const GRAPH_CAMPAIGN = `graph ${CAMPAIGN} id,account_id,configured_status,daily_budget,objective`;
const GRAPH_CURRENCY = 'graph act_123 id,currency';
const STAGED_FLOW = [GRAPH_CAMPAIGN, GRAPH_CURRENCY, `mcp ${READ_TOOL}`, `mcp ${WRITE_TOOL}`];
const PUBLISH_FLOW = [GRAPH_CAMPAIGN, `mcp ${READ_TOOL}`, `mcp ${ACTIVATE_TOOL}`];

type Draft = Record<string, unknown>;

/** A staged edit of the campaign's daily budget, as Meta's draft read lists it. */
function campaignDraft(dailyBudget: unknown, extra: Draft = {}): Draft {
  return {
    ad_object_id: CAMPAIGN, parent_ad_object_id: '123', action: 'modify', status: 'EDITING',
    validation_status: 'VALIDATED', active_errors: '[]', values: { daily_budget: { new: dailyBudget } }, ...extra,
  };
}

/** Meta's answer fields to a stage, which it sends inside a `result` JSON string. */
function stageAnswer(dailyBudget: number, extra: Record<string, unknown> = {}) {
  return {
    success: true, is_draft: true, updated_fields: JSON.stringify({ daily_budget: dailyBudget }), active_errors: '[]',
    status_forced_to_paused: false, ...extra,
  };
}

/**
 * Graph and Meta's Ads MCP for one campaign: its live state, the drafts the
 * calling user staged, and every request in order. A stage stages, and a
 * publish applies the campaign's own draft at once.
 */
class FakeMeta {
  status = 'ACTIVE';
  dailyBudget: number | undefined = 2000;
  currency = 'USD';
  drafts: Draft[] = [];
  nextCursor: string | undefined;
  wire: 'sse' | 'json' = 'sse';
  readonly log: string[] = [];
  readonly calls: Array<{ request: Request; body: { id: unknown; params: { name: string; arguments: Record<string, unknown> } } }> = [];
  /** Each MCP answer's body as sent, in order. */
  readonly replies: string[] = [];
  readonly answers = new Map<string, (args: Record<string, unknown>, id: unknown) => Response | Promise<Response>>();
  beforeGraph: (() => Promise<void>) | undefined;
  /** Off for an answer whose body is still streaming when its headers arrive. */
  recordReplies = true;

  readonly createGuardedFetch = ((options: { allowedOrigin: string }) =>
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      return options.allowedOrigin === META_ADS_OWNERSHIP_ORIGIN ? this.graph(request) : this.mcp(request);
    }) as GuardedFetchFactory;

  private async graph(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace('/v26.0/', '');
    this.log.push(`graph ${path} ${url.searchParams.get('fields')}`);
    await this.beforeGraph?.();
    if (path === 'act_123') return Response.json({ id: 'act_123', currency: this.currency });
    return Response.json({
      id: path, account_id: '123', configured_status: this.status, objective: 'OUTCOME_SALES',
      ...(this.dailyBudget === undefined ? {} : { daily_budget: String(this.dailyBudget) }),
    });
  }

  private async mcp(request: Request): Promise<Response> {
    const body = await request.clone().json() as FakeMeta['calls'][number]['body'] & { method: string };
    if (body.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: {
        tools: BUDGET_TOOLS.map((name) => ({ name, inputSchema: metaToolSchema(name) })),
      } });
    }
    this.log.push(`mcp ${body.params.name}`);
    this.calls.push({ request, body });
    const response = await this.answer(body.params.name, body.params.arguments, body.id);
    if (this.recordReplies) this.replies.push(await response.clone().text());
    return response;
  }

  private async answer(name: string, args: Record<string, unknown>, id: unknown): Promise<Response> {
    const custom = this.answers.get(name);
    if (custom) return custom(args, id);
    if (name === READ_TOOL) {
      return this.reply(id, { ad_drafts: JSON.stringify(this.drafts), ...(this.nextCursor ? { next_cursor: this.nextCursor } : {}) });
    }
    if (name === WRITE_TOOL) {
      const dailyBudget = Number(JSON.parse(String(args.fields)).daily_budget);
      this.stage(dailyBudget);
      return this.reply(id, { result: JSON.stringify(stageAnswer(dailyBudget)) });
    }
    this.publish();
    return this.reply(id, { result: JSON.stringify({ ad_account_id: '123', entity_id: CAMPAIGN, status: 'PUBLISHING', success: null }) });
  }

  stage(dailyBudget: number): void {
    this.drafts = [...this.drafts.filter((draft) => draft.ad_object_id !== CAMPAIGN), campaignDraft(dailyBudget)];
  }

  publish(): void {
    const own = this.drafts.find((draft) => draft.ad_object_id === CAMPAIGN);
    if (own) this.dailyBudget = Number((own.values as { daily_budget: { new: unknown } }).daily_budget.new);
    this.drafts = this.drafts.filter((draft) => draft.ad_object_id !== CAMPAIGN);
  }

  reply(id: unknown, structured: Record<string, unknown>): Response {
    const json = JSON.stringify({
      jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text: JSON.stringify(structured) }], isError: false, structuredContent: structured },
    });
    return this.wire === 'sse'
      ? new Response(`event: message\ndata: ${json}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : new Response(json, { headers: { 'content-type': 'application/json' } });
  }

  sent(name: string): Array<Record<string, unknown>> {
    return this.calls.filter(({ body }) => body.params.name === name).map(({ body }) => body.params.arguments);
  }
}

function budgetServer(overrides: Partial<McpConnectionConfig> = {}, accounts = ['act_123']): McpConnectionConfig {
  return metaWriteServer({
    discoveredTools: BUDGET_TOOLS.map((name) => metaDiscoveredTool(name)),
    allowedTools: [...BUDGET_TOOLS],
    toolPolicies: Object.fromEntries(BUDGET_TOOLS.map((name) => [name, {
      effect: name === READ_TOOL ? 'read' as const : 'write' as const,
      argumentConstraints: { ad_account_id: accounts },
    }])),
    ...overrides,
  });
}

function budgetDeclaration(server: McpConnectionConfig): RuntimePlanMcpConnectionV2 {
  return {
    ...runtimeDeclaration(server),
    allowedTools: [...server.allowedTools],
    writeTools: server.allowedTools.filter((name) => server.toolPolicies?.[name]?.effect === 'write'),
    readOnlyTools: server.allowedTools.filter((name) => server.toolPolicies?.[name]?.effect === 'read'),
    toolArgumentConstraints: Object.fromEntries(server.allowedTools.map((name) =>
      [name, server.toolPolicies![name]!.argumentConstraints!])),
  };
}

/** A Flue tool call as it reaches the connection: its token, session, protocol version and length. */
function budgetCall(name: string, argumentsValue: unknown, id: number): Request {
  const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: argumentsValue } });
  return new Request(META_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'content-length': String(new TextEncoder().encode(body).byteLength),
      'mcp-session-id': 'synthetic-session',
      'mcp-protocol-version': '2025-06-18',
    },
    body,
  });
}

type BudgetCall = (name: string, argumentsValue: unknown) => Promise<Response>;

async function withBudgetConnection(
  meta: FakeMeta,
  run: (call: BudgetCall) => Promise<void>,
  options: { server?: McpConnectionConfig; readsOnly?: boolean; declared?: string[] } = {},
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-budget-edit-'));
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(directory, 'state.db'),
      CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
    }, async () => {
      const created = await getConfigStore().createAgent({
        id: 'agent_meta_budget',
        name: 'Runtime Meta budget editor',
        instructions: 'Exercise synthetic Meta budget edits.',
        enabled: true,
        model: 'local-stub/meta-write',
        skills: [],
        mcpServers: [options.server ?? budgetServer()],
        apiConnections: [],
        repositories: [],
      });
      // A conversation keeps the grant it started with, even after an Admin adds a tool.
      const declared = options.declared ?? created.mcpServers[0]!.allowedTools;
      const declaration = budgetDeclaration({ ...created.mcpServers[0]!, allowedTools: declared });
      const [definition] = resolveRuntimePlanMcpConnections(
        'agent_meta_budget',
        [declaration],
        undefined,
        undefined,
        { createGuardedFetch: meta.createGuardedFetch, ...(options.readsOnly ? { readsOnly: true } : {}) },
      );
      // Flue lists the tools first, which closes the listing's window on tool-call answers. A test run refuses it.
      if (!options.readsOnly && created.mcpServers[0]!.transport === 'streamable-http') {
        const listing = await definition!.fetch!(new Request(META_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }),
        }));
        assert.deepEqual((await listing.json() as { result: { tools: Array<{ name: string }> } }).result.tools
          .map(({ name }) => name), declared);
      }
      let id = 0;
      await run((name, argumentsValue) => definition!.fetch!(budgetCall(name, argumentsValue, ++id)));
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
}

const refusal = (message: string) => (error: unknown) => {
  assert.ok(error instanceof Error);
  assert.equal(error.message, message);
  return true;
};

test('an approved daily budget is staged and published with exact requests, on event-stream and JSON answers', async (t) => {
  for (const wire of ['sse', 'json'] as const) {
    const lines: unknown[] = [];
    t.mock.method(console, 'info', (line: unknown) => { lines.push(line); });
    const meta = new FakeMeta();
    meta.wire = wire;
    await withBudgetConnection(meta, async (call) => {
      // Flue reads Meta's own answers, byte for byte.
      assert.equal(await (await call(WRITE_TOOL, STAGE)).text(), meta.replies[1], wire);
      assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE], wire);
      assert.equal(await (await call(ACTIVATE_TOOL, PUBLISH)).text(), meta.replies[3], wire);
      assert.match(meta.replies[3]!, /PUBLISHING/);
    });
    assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW], wire);
    assert.deepEqual(meta.sent(ACTIVATE_TOOL), [PUBLISH], wire);
    const reads = meta.calls.filter(({ body }) => body.params.name === READ_TOOL);
    assert.equal(reads.length, 2);
    for (const { request, body } of reads) {
      assert.match(String(body.id), /^chickpea-meta-drafts-[0-9a-f-]{36}$/);
      assert.deepEqual(body.params.arguments, {
        ad_account_id: 'act_123', level: 'campaign', object_ids: [CAMPAIGN], object_state: 'draft',
      });
      assert.equal(request.headers.get('authorization'), `Bearer ${TOKEN}`);
      assert.equal(request.headers.get('mcp-session-id'), 'synthetic-session');
      assert.equal(request.headers.get('mcp-protocol-version'), '2025-06-18');
      assert.equal(request.headers.get('content-length'), null);
    }
    assert.notEqual(reads[0]!.body.id, reads[1]!.body.id);
    assert.equal(meta.dailyBudget, 1900);
    // The budget edit's log names the connection, the step and its outcome, never an account, campaign or amount.
    const events = lines.filter((line) => (line as { event?: string }).event === 'chickpea.meta_ads.budget_edit');
    assert.deepEqual(events, [
      { event: 'chickpea.meta_ads.budget_edit', connectionId: 'meta', phase: 'stage', outcome: 'sent' },
      { event: 'chickpea.meta_ads.budget_edit', connectionId: 'meta', phase: 'stage', outcome: 'staged' },
      { event: 'chickpea.meta_ads.budget_edit', connectionId: 'meta', phase: 'publish', outcome: 'sent' },
    ]);
    t.mock.restoreAll();
  }
});

test('a live budget that changed after staging, or a paused campaign, blocks the publish after Graph alone', async () => {
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    meta.dailyBudget = 2500;
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal("The campaign's live daily budget changed from $20.00 to " +
      '$25.00 after the change was staged. Nothing was published; the staged change is still in Ads Manager.'));
    meta.dailyBudget = 2000;
    meta.status = 'PAUSED';
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal('Chickpea publishes a staged budget change only for an ' +
      "active campaign, so publishing can't turn a paused campaign on. Nothing was published."));
    // Neither refusal unbinds the staged change.
    meta.status = 'ACTIVE';
    await call(ACTIVATE_TOOL, PUBLISH);
  });
  assert.deepEqual(meta.log, [...STAGED_FLOW, GRAPH_CAMPAIGN, GRAPH_CAMPAIGN, ...PUBLISH_FLOW]);
});

test('pending edits on the campaign refuse the stage unless they are exactly the requested budget', async () => {
  for (const [label, drafts, fields] of [
    ['other fields', [campaignDraft(1800, { values: { name: { new: 'Renamed' }, daily_budget: { new: 1800 } } })], 'name, daily_budget'],
    ['another budget', [campaignDraft(1800)], 'daily_budget'],
    ['an unvalidated budget', [campaignDraft(1900, { validation_status: 'INVALID' })], 'daily_budget'],
    ['a budget with errors', [campaignDraft(1900, { active_errors: '[{"code":1}]' })], 'daily_budget'],
    ['a cleared budget', [campaignDraft(null)], 'daily_budget'],
    ['a new campaign', [campaignDraft(1900, { action: 'create' })], 'daily_budget'],
    ['a draft being published', [campaignDraft(1900, { status: 'PUBLISHING' })], 'daily_budget'],
    ['two records', [campaignDraft(1900), campaignDraft(1900)], 'daily_budget'],
  ] as const) {
    const meta = new FakeMeta();
    meta.drafts = [...drafts];
    await withBudgetConnection(meta, async (call) => {
      await assert.rejects(call(WRITE_TOOL, STAGE), refusal(`This campaign already has unpublished edits in Ads Manager (${fields}). ` +
        'No ad changes were sent. Ask the person to publish or discard them in Ads Manager first.'), label);
    });
    assert.deepEqual(meta.log, [GRAPH_CAMPAIGN, GRAPH_CURRENCY, `mcp ${READ_TOOL}`], label);
  }
});

test('the exact budget already staged is adopted without a second update, then published', async () => {
  for (const staged of [1900, '1900']) {
    const meta = new FakeMeta();
    meta.drafts = [campaignDraft(staged)];
    await withBudgetConnection(meta, async (call) => {
      await assert.rejects(call(WRITE_TOOL, STAGE), refusal('This campaign already has this change staged and unpublished: ' +
        'a daily budget of $19.00. Nothing new was sent. Publish it to finish.'));
      await call(ACTIVATE_TOOL, PUBLISH);
    });
    assert.deepEqual(meta.log, [GRAPH_CAMPAIGN, GRAPH_CURRENCY, `mcp ${READ_TOOL}`, ...PUBLISH_FLOW], String(staged));
    assert.deepEqual(meta.sent(WRITE_TOOL), []);
    assert.equal(meta.dailyBudget, 1900);
  }
});

test("a newer approval replaces this conversation's own staged budget, and only the newer one publishes", async () => {
  const meta = new FakeMeta();
  const eighteen = { ...ARGUMENTS, fields: JSON.stringify({ daily_budget: 1800 }) };
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    await call(WRITE_TOOL, eighteen);
    // Staged by someone else, the same value is a pending edit that this conversation can't replace.
    meta.drafts = [campaignDraft(1700)];
    await assert.rejects(call(WRITE_TOOL, STAGE), /unpublished edits in Ads Manager \(daily_budget\)/);
    meta.drafts = [campaignDraft(1800)];
    await call(ACTIVATE_TOOL, PUBLISH);
  });
  assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE, eighteen]);
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...STAGED_FLOW, GRAPH_CAMPAIGN, GRAPH_CURRENCY, `mcp ${READ_TOOL}`, ...PUBLISH_FLOW]);
  assert.equal(meta.dailyBudget, 1800);
});

test('a staged budget needs the read and activation tools for its account, refused before any MCP request', async () => {
  const missingGrants = "To change an active campaign's budget, this Agent needs Meta Ads' campaign read and activation " +
    'tools for this ad account, as well as the update tool. No ad changes were sent. An Admin can add them in Chickpea Admin.';
  const without = (tool: string) => {
    const server = budgetServer();
    return { ...server, allowedTools: server.allowedTools.filter((name) => name !== tool),
      toolPolicies: Object.fromEntries(Object.entries(server.toolPolicies!).filter(([name]) => name !== tool)) };
  };
  const otherAccount = budgetServer();
  otherAccount.toolPolicies![READ_TOOL] = { effect: 'read', argumentConstraints: { ad_account_id: ['act_456'] } };
  const noDraftArguments = budgetServer({ discoveredTools: [
    metaDiscoveredTool(WRITE_TOOL), metaDiscoveredTool(ACTIVATE_TOOL),
    metaDiscoveredTool(READ_TOOL, undefined, { omit: ['object_state'] }),
  ] });
  for (const [label, server, declared] of [
    ['no read', without(READ_TOOL)], ['no activation', without(ACTIVATE_TOOL)], ['read for another account', otherAccount],
    ['read without draft arguments', noDraftArguments],
    ['activation granted after the conversation began', budgetServer(), [WRITE_TOOL, READ_TOOL]],
  ] as const) {
    const meta = new FakeMeta();
    await withBudgetConnection(meta, async (call) => {
      await assert.rejects(call(WRITE_TOOL, STAGE), refusal(missingGrants), label);
    }, { server, ...(declared ? { declared: [...declared] } : {}) });
    assert.deepEqual(meta.log, [GRAPH_CAMPAIGN, GRAPH_CURRENCY], label);
  }
});

test('a publish names only its own staged campaign: other IDs, batches, accounts and unrelated drafts', async () => {
  const meta = new FakeMeta();
  // Another campaign's draft and an ad set staged under this one stay untouched.
  const unrelated = [
    { ...campaignDraft(5000), ad_object_id: '111' },
    { ...campaignDraft(5000), ad_object_id: '222', parent_ad_object_id: CAMPAIGN, values: { name: { new: 'Child' } } },
  ];
  meta.drafts = [...unrelated];
  const oneCampaign = "Meta Ads publication here covers one campaign: object_ids must hold only this campaign's ID. Nothing was published.";
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    const before = meta.log.length;
    await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, object_ids: ['111'] }), refusal(oneCampaign));
    await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, object_ids: [CAMPAIGN, '111'] }), refusal(oneCampaign));
    await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, entity_type: 'ad_set' }), refusal(oneCampaign));
    await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, ad_account_id: 'act_456' }), refusal(UNSTAGED));
    await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, entity_id: '111', object_ids: ['111'] }), refusal(UNSTAGED));
    assert.equal(meta.log.length, before, 'no refused publish reaches Graph or Meta');
    await call(ACTIVATE_TOOL, PUBLISH);
  }, { server: budgetServer({}, ['act_123', 'act_456']) });
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW]);
  assert.deepEqual(meta.drafts, unrelated);
});

test('publishing never sends the fields that could turn a campaign on, publish part of it, or skip validation', async () => {
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    const before = meta.log.length;
    for (const [extra, message] of [
      [{ publish_as_active: true }, 'Chickpea never sends publish_as_active: publishing a staged change must not turn a campaign on.'],
      [{ publish_as_active: false }, 'Chickpea never sends publish_as_active: publishing a staged change must not turn a campaign on.'],
      [{ allow_partial_publish: true }, 'Chickpea never sends allow_partial_publish: publishing a staged change must publish only the one campaign.'],
      [{ ignore_validation_errors: true }, 'Chickpea publishes only a validated change. Nothing was published.'],
    ] as const) {
      await assert.rejects(call(ACTIVATE_TOOL, { ...PUBLISH, ...extra }), refusal(message), JSON.stringify(extra));
    }
    // Named on a plain activation too, ahead of the key check's generic refusal.
    await assert.rejects(call(ACTIVATE_TOOL, { ...ARGUMENTS, publish_as_active: true }),
      refusal('Chickpea never sends publish_as_active: publishing a staged change must not turn a campaign on.'));
    assert.equal(meta.log.length, before);
  });
});

test('Meta publishes asynchronously: PUBLISHING passes through and a second publish is refused with no egress', async () => {
  const meta = new FakeMeta();
  meta.answers.set(ACTIVATE_TOOL, (_args, id) => meta.reply(id, { result: JSON.stringify({ status: 'PUBLISHING', success: null }) }));
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    assert.equal(await (await call(ACTIVATE_TOOL, PUBLISH)).text(), meta.replies.at(-1));
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
  });
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW]);
});

test('a lost or unreadable stage answer keeps the change publishable once a draft read matches it', async () => {
  const lost: Array<[string, (meta: FakeMeta) => (args: Record<string, unknown>, id: unknown) => Response | Promise<Response>]> = [
    ['a thrown fetch', (meta) => () => { meta.stage(1900); throw new TypeError('network'); }],
    ['plain text', (meta) => () => { meta.stage(1900); return new Response('staged', { headers: { 'content-type': 'text/plain' } }); }],
    ['a server error', (meta) => () => { meta.stage(1900); return new Response('{}', { status: 502, headers: { 'content-type': 'application/json' } }); }],
    ['no answer fields', (meta) => (_args, id) => { meta.stage(1900); return meta.reply(id, { result: '{}' }); }],
    ['another id', (meta) => () => { meta.stage(1900); return meta.reply(99, { result: JSON.stringify(stageAnswer(1900)) }); }],
    ['another budget echoed', (meta) => (_args, id) => { meta.stage(1900); return meta.reply(id, { result: JSON.stringify(stageAnswer(1800)) }); }],
    ['disagreeing copies', (meta) => (_args, id) => {
      meta.stage(1900);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: {
        content: [{ type: 'text', text: JSON.stringify(stageAnswer(1900)) }],
        structuredContent: stageAnswer(1900, { is_draft: false }),
      } }), { headers: { 'content-type': 'application/json' } });
    }],
  ];
  for (const [label, answer] of lost) {
    const meta = new FakeMeta();
    meta.answers.set(WRITE_TOOL, answer(meta));
    await withBudgetConnection(meta, async (call) => {
      await assert.rejects(call(WRITE_TOOL, STAGE), refusal(STAGE_UNREADABLE), label);
      meta.answers.delete(WRITE_TOOL);
      await call(ACTIVATE_TOOL, PUBLISH);
    });
    assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW], label);
    assert.equal(meta.dailyBudget, 1900, label);
  }
});

test('a lost publish answer leaves nothing to publish again', async () => {
  const meta = new FakeMeta();
  meta.answers.set(ACTIVATE_TOOL, () => { throw new TypeError('network'); });
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), /network/);
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
  });
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW]);
});

test('a stage Meta paused, applied or refused passes through and leaves nothing to publish', async () => {
  const answers: Array<[string, Record<string, unknown>, boolean?]> = [
    ['paused', stageAnswer(1900, { status_forced_to_paused: true, is_draft: false })],
    ['paused while staged', stageAnswer(1900, { status_forced_to_paused: true })],
    ['applied', stageAnswer(1900, { is_draft: false })],
    ['unsuccessful', stageAnswer(1900, { success: false })],
    ['active errors', stageAnswer(1900, { active_errors: JSON.stringify([{ message: 'synthetic' }]) })],
    ['a tool error', { message: 'synthetic' }, true],
  ];
  for (const [label, fields, isError] of answers) {
    const meta = new FakeMeta();
    meta.answers.set(WRITE_TOOL, (_args, id) => {
      const response = meta.reply(id, { result: JSON.stringify(fields) });
      return isError ? new Response(JSON.stringify({ jsonrpc: '2.0', id, result: {
        content: [{ type: 'text', text: JSON.stringify(fields) }], isError: true,
      } }), { headers: { 'content-type': 'application/json' } }) : response;
    });
    await withBudgetConnection(meta, async (call) => {
      assert.equal(await (await call(WRITE_TOOL, STAGE)).text(), meta.replies.at(-1), label);
      meta.drafts = [campaignDraft(1900)];
      await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED), label);
    });
    assert.deepEqual(meta.log, STAGED_FLOW, label);
  }
  // A JSON-RPC error is a refusal too.
  const meta = new FakeMeta();
  meta.answers.set(WRITE_TOOL, (_args, id) => Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'synthetic' } }));
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
  });
});

test('a repeated approval after the change went live is refused as a no-op', async () => {
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    await call(ACTIVATE_TOOL, PUBLISH);
    await assert.rejects(call(WRITE_TOOL, STAGE), refusal("This campaign's daily budget is already $19.00. No ad changes were sent."));
  });
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...PUBLISH_FLOW, GRAPH_CAMPAIGN, GRAPH_CURRENCY]);
});

test('a second stage or publish on a campaign while one is being sent is refused before any request', async () => {
  const inFlight = 'Another change to this campaign is still being sent. Read the campaign before trying again. No ad changes were sent.';
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atGraph = new Promise<void>((resolve) => { reached = resolve; });
    meta.beforeGraph = async () => { reached(); await gate; };
    const first = call(WRITE_TOOL, STAGE);
    await atGraph;
    await assert.rejects(call(WRITE_TOOL, STAGE), refusal(inFlight));
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(inFlight));
    assert.deepEqual(meta.log, [GRAPH_CAMPAIGN]);
    meta.beforeGraph = undefined;
    release();
    await first;
    // Both arrive in one turn: the first claims the campaign, the other is refused.
    const [stage, publish] = await Promise.allSettled([
      call(WRITE_TOOL, { ...ARGUMENTS, fields: JSON.stringify({ daily_budget: 1800 }) }), call(ACTIVATE_TOOL, PUBLISH),
    ]);
    assert.equal(stage.status, 'fulfilled');
    assert.equal(publish.status, 'rejected');
    assert.equal((publish as PromiseRejectedResult).reason.message, inFlight);
  });
  assert.deepEqual(meta.sent(WRITE_TOOL).length, 2);
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), []);
});

test('a refused token releases the campaign and undoes the binding, so the retry goes through', async () => {
  const meta = new FakeMeta();
  let rejections = 0;
  for (const tool of [WRITE_TOOL, ACTIVATE_TOOL]) {
    meta.answers.set(tool, () => {
      meta.answers.delete(tool);
      rejections += 1;
      return new Response(null, { status: 401 });
    });
  }
  await withBudgetConnection(meta, async (call) => {
    assert.equal((await call(WRITE_TOOL, STAGE)).status, 401);
    // A publish now would publish nothing this conversation staged.
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
    assert.equal((await call(WRITE_TOOL, STAGE)).status, 200);
    assert.equal((await call(ACTIVATE_TOOL, PUBLISH)).status, 401);
    assert.equal((await call(ACTIVATE_TOOL, PUBLISH)).status, 200);
  });
  assert.equal(rejections, 2);
  assert.deepEqual(meta.log, [...STAGED_FLOW, ...STAGED_FLOW, ...PUBLISH_FLOW, ...PUBLISH_FLOW]);
  assert.equal(meta.dailyBudget, 1900);
});

test('a test run refuses both budget writes before any request', async () => {
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    for (const [name, args] of [[WRITE_TOOL, STAGE], [ACTIVATE_TOOL, { ...ARGUMENTS }]] as const) {
      await assert.rejects(call(name, args), /MCP connection policy changed/, name);
    }
  }, { readsOnly: true });
  assert.deepEqual(meta.log, []);
});

test('the profile path keeps the active-budget refusal and never publishes', async () => {
  const meta = new FakeMeta();
  const server = budgetServer();
  const [definition] = resolveProfileMcpConnections([server], {
    agentId: 'agent_profile_meta_budget',
    env: NO_SECRETS_ENV,
    resolveCurrentConnection: async () => server,
    createGuardedFetch: meta.createGuardedFetch,
  });
  await assert.rejects(definition!.fetch!(budgetCall(WRITE_TOOL, STAGE, 1)), /may pause an active campaign/);
  await assert.rejects(definition!.fetch!(budgetCall(ACTIVATE_TOOL, PUBLISH, 2)), refusal(UNSTAGED));
  assert.deepEqual(meta.log, [`graph ${CAMPAIGN} id,account_id,configured_status`]);
});

test("a draft read that can't confirm the campaign's edits refuses the stage and the publish", async () => {
  const cases: Array<[string, (meta: FakeMeta) => void]> = [
    ['a further page', (meta) => { meta.drafts = [{ ...campaignDraft(5000), ad_object_id: '111' }]; meta.nextCursor = 'synthetic-cursor'; }],
    ['a further page, with the cursor where live reads put it', (meta) => meta.answers.set(READ_TOOL, (_args, id) => meta.reply(id, {
      ad_drafts: JSON.stringify([{ ...campaignDraft(5000), ad_object_id: '111' }]), pagination: { next_cursor: 'synthetic-cursor' },
    }))],
    ['a tool error', (meta) => meta.answers.set(READ_TOOL, (_args, id) => Response.json({ jsonrpc: '2.0', id, result: {
      content: [{ type: 'text', text: 'not enabled' }], structuredContent: { ad_drafts: '[]' }, isError: true,
    } }))],
    ['a cursor that is not text', (meta) => meta.answers.set(READ_TOOL, (_args, id) => meta.reply(id, { ad_drafts: '[]', next_cursor: 5 }))],
    ['copies that disagree', (meta) => meta.answers.set(READ_TOOL, (_args, id) => Response.json({ jsonrpc: '2.0', id, result: {
      content: [{ type: 'text', text: JSON.stringify({ ad_drafts: JSON.stringify([campaignDraft(1800)]) }) }],
      structuredContent: { ad_drafts: '[]' },
    } }))],
    ['two answers to the read', (meta) => meta.answers.set(READ_TOOL, (_args, id) => {
      const answer = `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: { ad_drafts: '[]' } } })}\n\n`;
      return new Response(answer + answer, { headers: { 'content-type': 'text/event-stream' } });
    })],
    ['a JSON-RPC error', (meta) => meta.answers.set(READ_TOOL, (_args, id) => Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'synthetic' } }))],
    ['no drafts field', (meta) => meta.answers.set(READ_TOOL, (_args, id) => meta.reply(id, { ad_entities: '[]' }))],
    ['a record without an ID', (meta) => meta.answers.set(READ_TOOL, (_args, id) => meta.reply(id, { ad_drafts: JSON.stringify([{ action: 'modify' }]) }))],
    ['an answer to another request', (meta) => meta.answers.set(READ_TOOL, () => meta.reply('another', { ad_drafts: '[]' }))],
    ['a failed fetch', (meta) => meta.answers.set(READ_TOOL, () => { throw new TypeError('network'); })],
    ['a server error', (meta) => meta.answers.set(READ_TOOL, (_args, id) => new Response(JSON.stringify({
      jsonrpc: '2.0', id, result: { structuredContent: { ad_drafts: '[]' } },
    }), { status: 500, headers: { 'content-type': 'application/json' } }))],
  ];
  for (const [label, setUp] of cases) {
    const meta = new FakeMeta();
    setUp(meta);
    await withBudgetConnection(meta, async (call) => {
      await assert.rejects(call(WRITE_TOOL, STAGE), refusal(NOTHING_CONFIRMED), label);
    });
    assert.deepEqual(meta.log, [GRAPH_CAMPAIGN, GRAPH_CURRENCY, `mcp ${READ_TOOL}`], label);
  }
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    meta.nextCursor = 'synthetic-cursor';
    meta.drafts = [];
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(NOTHING_CONFIRMED));
    meta.nextCursor = undefined;
    for (const [drafts, reason] of [
      [[], 'no staged change was found'],
      [[campaignDraft(1700)], 'it now holds a daily budget of $17.00'],
      [[campaignDraft(1900, { values: { name: { new: 'Renamed' }, daily_budget: { new: 1900 } } })],
        'it holds other edits or validation errors (name, daily_budget)'],
    ] as const) {
      meta.drafts = [...drafts];
      await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(`The campaign's pending draft no longer matches the staged ` +
        `change (${reason}). Nothing was published.`));
    }
  });
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), []);
});

test('a legacy SSE connection is refused a budget stage before any MCP request', async () => {
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await assert.rejects(call(WRITE_TOOL, STAGE), refusal("This Meta Ads connection can't change an active campaign's " +
      'budget. Use Ads Manager to change it. No ad changes were sent.'));
  }, { server: budgetServer({ transport: 'sse' }) });
  assert.deepEqual(meta.log, [GRAPH_CAMPAIGN, GRAPH_CURRENCY]);
});

test('after a stale refusal, staging the same change again keeps the budget it was first staged over', async () => {
  const meta = new FakeMeta();
  const stale = refusal("The campaign's live daily budget changed from $20.00 to $25.00 after the change was staged. " +
    'Nothing was published; the staged change is still in Ads Manager.');
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    meta.dailyBudget = 2500;
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), stale);
    await assert.rejects(call(WRITE_TOOL, STAGE), /already has this change staged and unpublished/);
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), stale);
  });
  assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE]);
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), []);
});

test('a deadline spent after the reads refuses the dispatch and binds nothing', async () => {
  const meta = new FakeMeta();
  const server = budgetServer();
  const drafts = new MetaAdsBudgetDrafts('meta');
  const controller = new AbortController();
  const edit = drafts.claim(WRITE_TOOL, STAGE, controller.signal)!;
  await edit.prepare({
    kind: 'stage-daily-budget', edit: { accountId: '123', campaignId: CAMPAIGN, dailyBudget: 1900 }, liveDailyBudget: 2000,
  }, {
    server, grant: server.allowedTools, transport: 'streamable-http', url: META_URL,
    fetch: meta.createGuardedFetch({ allowedOrigin: 'https://mcp.facebook.com' }),
    headers: new Headers({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }),
  });
  assert.deepEqual(meta.log, [`mcp ${READ_TOOL}`]);
  controller.abort();
  let dispatched = false;
  await assert.rejects(edit.send(async () => { dispatched = true; return new Response(); }), refusal(NOTHING_CONFIRMED));
  assert.equal(dispatched, false);
  edit.release();
  assert.throws(() => drafts.claim(ACTIVATE_TOOL, PUBLISH, new AbortController().signal), refusal(UNSTAGED));
});

test('a lost or refused replacement of a staged budget can be staged again, and only the newest publishes', async () => {
  const stage1800 = { ...ARGUMENTS, fields: JSON.stringify({ daily_budget: 1800 }) };
  for (const loss of ['thrown', 'refused'] as const) {
    const meta = new FakeMeta();
    await withBudgetConnection(meta, async (call) => {
      await call(WRITE_TOOL, STAGE);
      meta.answers.set(WRITE_TOOL, (_args, id) => {
        if (loss === 'thrown') throw new TypeError('synthetic network loss');
        return meta.reply(id, { result: JSON.stringify(stageAnswer(1800, { success: false })) });
      });
      if (loss === 'thrown') await assert.rejects(call(WRITE_TOOL, stage1800), refusal(STAGE_UNREADABLE), loss);
      else await call(WRITE_TOOL, stage1800);
      assert.deepEqual(meta.drafts, [campaignDraft(1900)], loss);
      const before = meta.log.length;
      // The draft still holds the older budget, which no longer publishes.
      await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(loss === 'thrown'
        ? "The campaign's pending draft no longer matches the staged change (it now holds a daily budget of $19.00). Nothing was published."
        : UNSTAGED), loss);
      assert.deepEqual(meta.log.slice(before), loss === 'thrown' ? [GRAPH_CAMPAIGN, `mcp ${READ_TOOL}`] : [], loss);
      meta.answers.delete(WRITE_TOOL);
      await call(WRITE_TOOL, stage1800);
      await call(ACTIVATE_TOOL, PUBLISH);
    });
    assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE, stage1800, stage1800], loss);
    assert.deepEqual(meta.sent(ACTIVATE_TOOL), [PUBLISH], loss);
    assert.equal(meta.dailyBudget, 1800, loss);
  }
});

test("another edit of a campaign is refused while its publish is being sent, so it can't join the draft", async () => {
  const inFlight = 'Another change to this campaign is still being sent. Read the campaign before trying again. No ad changes were sent.';
  const meta = new FakeMeta();
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atGraph = new Promise<void>((resolve) => { reached = resolve; });
    // Only the publish's own Graph read waits, so an unclaimed edit would go straight through.
    meta.beforeGraph = async () => { meta.beforeGraph = undefined; reached(); await gate; };
    const publish = call(ACTIVATE_TOOL, PUBLISH);
    await atGraph;
    const before = meta.log.length;
    await assert.rejects(call(WRITE_TOOL, { ...ARGUMENTS, fields: JSON.stringify({ name: 'Synthetic rename' }) }), refusal(inFlight));
    await assert.rejects(call(ACTIVATE_TOOL, ARGUMENTS), refusal(inFlight));
    assert.equal(meta.log.length, before);
    release();
    await publish;
  });
  assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE]);
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), [PUBLISH]);
});

test('a connection change before the stage reaches Meta keeps its own error and binds nothing', async () => {
  const meta = new FakeMeta();
  meta.answers.set(WRITE_TOOL, () => { throw new McpConnectionChangedError('synthetic connection change'); });
  await withBudgetConnection(meta, async (call) => {
    await assert.rejects(call(WRITE_TOOL, STAGE), (error: unknown) => error instanceof McpConnectionChangedError);
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
  });
  assert.deepEqual(meta.log, STAGED_FLOW);
});

test('a claimed publish never dispatches unless its checks ran for a publish plan', async () => {
  const meta = new FakeMeta();
  const server = budgetServer();
  const drafts = new MetaAdsBudgetDrafts('meta');
  const io = {
    server, grant: server.allowedTools, transport: 'streamable-http' as const, url: META_URL,
    fetch: meta.createGuardedFetch({ allowedOrigin: 'https://mcp.facebook.com' }),
    headers: new Headers({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }),
  };
  const stagePlan = {
    kind: 'stage-daily-budget' as const, edit: { accountId: '123', campaignId: CAMPAIGN, dailyBudget: 1900 }, liveDailyBudget: 2000,
  };
  const stage = drafts.claim(WRITE_TOOL, STAGE, new AbortController().signal)!;
  await stage.prepare(stagePlan, io);
  await stage.send(async () => new Response());
  stage.release();
  let dispatched = false;
  const dispatch = async () => { dispatched = true; return new Response(); };
  const unchecked = drafts.claim(ACTIVATE_TOOL, PUBLISH, new AbortController().signal)!;
  await assert.rejects(unchecked.send(dispatch), refusal(UNSTAGED));
  unchecked.release();
  const misplanned = drafts.claim(ACTIVATE_TOOL, PUBLISH, new AbortController().signal)!;
  await assert.rejects(misplanned.prepare(stagePlan, io), refusal(UNSTAGED));
  await assert.rejects(misplanned.send(dispatch), refusal(UNSTAGED));
  misplanned.release();
  assert.equal(dispatched, false);
  assert.deepEqual(meta.log, [`mcp ${READ_TOOL}`]);
});

test("a campaign stays claimed until Meta has answered another edit of it, so a publish can't start mid-write", async () => {
  const inFlight = 'Another change to this campaign is still being sent. Read the campaign before trying again. No ad changes were sent.';
  const meta = new FakeMeta();
  const rename = { ...ARGUMENTS, fields: JSON.stringify({ name: 'Synthetic rename' }) };
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    // Meta sends the rename's headers at once and its answer only once the draft is written.
    meta.recordReplies = false;
    meta.answers.set(WRITE_TOOL, (_args, id) => {
      const answer = new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0', id, result: { content: [], structuredContent: { result: JSON.stringify(stageAnswer(1900)) } },
      })}\n\n`);
      return new Response(new ReadableStream({
        async start(controller) {
          await finished;
          controller.enqueue(answer);
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const renaming = call(WRITE_TOOL, rename);
    while (meta.sent(WRITE_TOOL).length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    const before = meta.log.length;
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(inFlight));
    assert.equal(meta.log.length, before);
    finish();
    await (await renaming).text();
  });
  assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE, rename]);
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), []);
});

test("an unreadable answer to another edit releases the campaign but leaves its staged budget unpublishable", async () => {
  const meta = new FakeMeta();
  const rename = { ...ARGUMENTS, fields: JSON.stringify({ name: 'Synthetic rename' }) };
  await withBudgetConnection(meta, async (call) => {
    await call(WRITE_TOOL, STAGE);
    meta.recordReplies = false;
    // An answer over the 512 kB bound can't be read through.
    meta.answers.set(WRITE_TOOL, () => new Response('x'.repeat(600_000), { headers: { 'content-type': 'text/event-stream' } }));
    await assert.rejects(call(WRITE_TOOL, rename), refusal(
      "Meta's answer to this change could not be read, so it may have been made. Read the campaign before any other write.",
    ));
    const before = meta.log.length;
    await assert.rejects(call(ACTIVATE_TOOL, PUBLISH), refusal(UNSTAGED));
    assert.equal(meta.log.length, before);
    meta.answers.delete(WRITE_TOOL);
    meta.recordReplies = true;
    // The campaign is no longer claimed: the next edit goes through.
    await call(WRITE_TOOL, rename);
  });
  assert.deepEqual(meta.sent(WRITE_TOOL), [STAGE, rename, rename]);
  assert.deepEqual(meta.sent(ACTIVATE_TOOL), []);
});
