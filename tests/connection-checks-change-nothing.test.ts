import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { META_ADS_MCP_SERVER_URL, saveConfiguredMcpOAuthClient } from '../src/config/mcp-oauth-clients.ts';
import { mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import type { ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { testManagedConnection } from '../src/management/discovery.ts';
import { createLiveWorkspaceManagementService } from '../src/management/live-service.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * check_agent and test_connection say they change nothing (B4). Each case
 * runs both tools through the service production builds, on the Workers
 * network lane with only the platform fetch faked, and compares the
 * connection's account, its sign-in's stored settings and the schedule that
 * needs it before and after. Each OAuth case also runs the same check the way
 * the runtime retires a sign-in, to show the case reaches a path that changes
 * state.
 */

const AGENT = 'agent_ops';
const SCHEDULE = 'schedule_ops_digest';
const SERVER_URL = 'https://mcp.tracker.example/mcp';
const ISSUER = 'https://auth.tracker.example';
const KEY = ['tracker', 'key', '0123456789abcdef'].join('_');

type ToolResult = { structuredContent?: Record<string, any>; isError?: boolean };

function tokenBundle(serverUrl: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    serverUrl,
    authorizationServerUrl: ISSUER,
    metadata: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
    },
    resource: serverUrl,
    clientInformation: { client_id: 'registered-client' },
    // Issued long ago and expired, so any use renews it first.
    tokens: { access_token: 'access-old', token_type: 'Bearer', refresh_token: 'refresh-old', expires_in: 60 },
    obtainedAt: 1_000,
    ...extra,
  });
}

/** The tracker's MCP server, which wants a key or a token, and its authorization server, which rejects every renewal. */
function tracker(request: Request): Response {
  if (request.url === `${ISSUER}/token`) {
    return Response.json({ error: 'invalid_grant', error_description: 'refresh token revoked' }, { status: 400 });
  }
  return Response.json({ error: 'invalid_token' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
}

/**
 * Run as a Worker does: the guarded fetch resolves hosts over DNS over HTTPS,
 * which answers a public address, and the tracker answers everything else.
 */
async function onWorkers<T>(run: (requests: Request[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(request.url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    requests.push(request);
    return tracker(request);
  }) as typeof fetch;
  try {
    return await withCloudflareUserAgent(() => run(requests));
  } finally {
    globalThis.fetch = previous;
  }
}

async function harness(t: TestContext, suffix: string) {
  const f = await createManagementAdapterFixture(suffix);
  t.after(() => f.close());
  const workspaceId = f.owner.binding.slackTeamId;
  await f.config.createAgent({
    id: AGENT, name: 'Ops', instructions: 'Report on the tracker.', enabled: true, lifecycle: 'active',
    creatorMembershipId: f.owner.membership.id, editPolicy: 'all_workspace_members', configurationGeneration: 1,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const service = createLiveWorkspaceManagementService(undefined, {
    identity: f.identity,
    settings: f.settings,
    overrides: { config: f.config, management: f.management, memory: f.memory, routines: f.routines, setupBaseUrl: 'http://localhost' },
  });
  const principal: McpAuthenticatedPrincipal = {
    betterAuthUserId: f.owner.binding.betterAuthUserId ?? `ba_${f.owner.membership.id}`,
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: f.owner.membership.role,
    clientId: `client_${suffix}`,
  };
  const handler = createMcpHandler(
    () => createWorkspaceManagementMcpServer({ principal, service, baseUrl: 'https://chickpea.example.test' }),
    { legacy: 'stateless' },
  );
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    const { result } = JSON.parse(json) as { result: ToolResult };
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent!;
  };

  /** A team MCP connection that worked, bound to the Agent, with a schedule that needs it. */
  const connect = async (policy: Partial<ConnectionAccountMcpPolicy>, credential?: string) => {
    const full: ConnectionAccountMcpPolicy = {
      kind: 'mcp', url: SERVER_URL, transport: 'streamable-http', authMode: 'oauth',
      headerNames: [], discoveredTools: [{ name: 'list_issues' }], allowedTools: ['list_issues'], ...policy,
    };
    const account = credential
      ? (await new ConnectionAccountService({ config: f.config, settings: f.settings }).createForAgent({
          principal: {
            userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
            role: f.owner.membership.role, authenticatorKind: 'session', credentialId: 'session:owner',
            correlationId: 'b4', machine: false,
          },
          agentId: AGENT, workspaceId, ownerKind: 'team', providerId: 'tracker', label: 'Tracker',
          policy: full, credential, allowedCapabilities: ['list_issues'],
        })).account
      : await f.config.putConnectionAccount({
          id: 'connection_tracker', workspaceId, ownerKind: 'team', createdByMembershipId: f.owner.membership.id,
          providerId: 'tracker', label: 'Tracker', lifecycle: 'ready', secretRefId: 'secret_tracker', policy: full,
        }, 0, 'system');
    if (!credential) {
      await f.config.putAgentConnectionBinding({
        agentId: AGENT, connectionAccountId: account.id, providerId: 'tracker', allowedCapabilities: ['list_issues'], enabled: true,
      }, 'system');
    }
    assert.equal(account.lifecycle, 'ready');
    await f.config.putAgentScheduleReference({
      scheduleId: SCHEDULE, agentId: AGENT, workspaceId, channelId: 'C_OPS',
      createdByMembershipId: f.owner.membership.id, runsAsMembershipId: f.owner.membership.id,
      authorityReceiptId: 'authority_ops', requiredConnectionAccountIds: [account.id], state: 'active',
    }, undefined, 'system');
    return account;
  };

  /** Everything a check could change: the account, its sign-in's stored settings, and the schedule. */
  const state = async (accountId: string) => ({
    account: (await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === accountId),
    signIn: await Promise.all(mcpOAuthSettingKeys(connectionAccountOAuthRef(accountId)).map((key) => f.settings.getSetting(key))),
    schedule: await f.config.getAgentScheduleReference(SCHEDULE),
  });

  /** Both tools on the connection: each says it fails, and changes nothing. */
  const checkBoth = async (accountId: string) => {
    const before = await state(accountId);
    const checked = await call('check_agent', { agentId: AGENT });
    const row = (checked.checks as Array<Record<string, any>>).find(({ part }) => part === 'connection');
    assert.equal(row?.status, 'failing', JSON.stringify(row));
    const tested = await call('test_connection', { agentId: AGENT, connectionId: 'tracker' });
    assert.equal(tested.works, false, JSON.stringify(tested));
    assert.deepEqual(await state(accountId), before);
    return { row, tested };
  };

  /** The same check as the runtime's renewal treats a sign-in: what a check must not do. */
  const retire = (accountId: string) => testManagedConnection({
    agentId: AGENT, connectionId: accountId,
    actor: { workspaceId, actorMembershipId: f.owner.membership.id },
    failedRenewal: 'retire', config: f.config, identity: f.identity, settings: f.settings,
  });
  return { f, connect, state, checkBoth, retire };
}

test('a check of a connection whose saved key the service rejects changes nothing', async (t) => {
  const h = await harness(t, 'b4key');
  const account = await h.connect({ authMode: 'bearer', headerNames: ['Authorization'], credentialHeaderName: 'Authorization', credentialValuePrefix: 'Bearer ' }, KEY);
  await onWorkers(async (requests) => {
    await h.checkBoth(account.id);
    assert.ok(requests.some(({ headers }) => headers.get('authorization') === `Bearer ${KEY}`), 'the checks sent the saved key');
  });
});

test('a check of a sign-in the service no longer renews changes nothing; the runtime still retires it', async (t) => {
  const h = await harness(t, 'b4grant');
  const account = await h.connect({ oauthAttemptId: '6f1c1f5e-7a55-4c55-9a4c-3f1f2d8b9e10' });
  const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(account.id))[2];
  await h.f.settings.setSetting(tokenKey, tokenBundle(SERVER_URL));
  await onWorkers(async (requests) => {
    const { row } = await h.checkBoth(account.id);
    assert.match(row!.detail, /sign-in to the server has expired or was revoked/);
    assert.equal(requests.filter(({ url }) => url === `${ISSUER}/token`).length, 2, 'each check asked to renew it');

    await h.retire(account.id);
    const retired = await h.state(account.id);
    assert.equal(retired.signIn[2], undefined, 'the runtime deletes a sign-in it can no longer renew');
    assert.equal(retired.account?.lifecycle, 'needs_attention');
    assert.equal(retired.account?.policy.kind === 'mcp' && retired.account.policy.attention?.code, 'sign_in_expired');
    assert.equal(retired.schedule?.state, 'needs_attention');
  });
});

test('a check of a ready sign-in with no stored token changes nothing; the runtime still turns it off', async (t) => {
  const h = await harness(t, 'b4missing');
  const account = await h.connect({});
  await onWorkers(async () => {
    await h.checkBoth(account.id);
    await h.retire(account.id);
    const retired = await h.state(account.id);
    assert.equal(retired.account?.lifecycle, 'needs_attention');
    assert.equal(retired.schedule?.state, 'needs_attention');
  });
});

test('a check of a sign-in whose configured app changed changes nothing; the runtime still deletes it', async (t) => {
  const h = await harness(t, 'b4drift');
  const account = await h.connect({ url: META_ADS_MCP_SERVER_URL });
  await saveConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, { clientId: '1234567890' }, h.f.settings);
  const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(account.id))[2];
  await h.f.settings.setSetting(tokenKey, tokenBundle(META_ADS_MCP_SERVER_URL, {
    configurationGeneration: '00000000-0000-4000-8000-000000000000',
    tokens: { access_token: 'access-live', token_type: 'Bearer', refresh_token: 'refresh-live', expires_in: 3600 },
    obtainedAt: Date.now(),
  }));
  await onWorkers(async () => {
    await h.checkBoth(account.id);
    await h.retire(account.id);
    assert.equal((await h.state(account.id)).signIn[2], undefined, 'the runtime deletes a token the configured app no longer covers');
  });
});
