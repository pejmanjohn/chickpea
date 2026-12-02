import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { inspectConnectionUrl } from '../src/connections/inspect.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { WORKSPACE_CONNECTION_INSPECTIONS } from '../src/management/service.ts';
import { invokeWorkspaceManagementTool } from '../src/management/tool-adapter.ts';
import {
  createFixtureAgent,
  createManagementAdapterFixture,
  ownerSlackDmContext,
} from './helpers/management-adapter-fixture.ts';

/**
 * inspect_connection on both doors, and connect_service's next-only check of
 * a custom MCP server, against the gauntlet target in process.
 */

const ORIGIN = 'https://gauntlet.inspect-door.example';
const HOST = new URL(ORIGIN).host;
const AGENT_ID = 'agent_inspect';

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};

async function harness(t: TestContext, suffix: string, options: { member?: boolean } = {}) {
  const target = createGauntletTarget();
  t.after(() => target.closeStreams());
  const sent: Request[] = [];
  const platform = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push(request.clone());
    return target.app.fetch(request);
  }) as typeof fetch;
  let looks = 0;
  const f = await createManagementAdapterFixture(suffix, {
    inspectConnection: (input) => inspectConnectionUrl(input.url, {
      ...input,
      createGuardedFetch: (guard) => createMcpGuardedFetch({ ...guard, cloudflare: true, fetch: platform }),
    }),
    takeConnectionInspection: async () => {
      looks += 1;
      return looks > WORKSPACE_CONNECTION_INSPECTIONS.looks ? undefined : WORKSPACE_CONNECTION_INSPECTIONS.looks - looks;
    },
  });
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT_ID);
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
  const as = (who: 'owner' | 'admin', surface: McpSurface = 'next') => {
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
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test', surface }),
      { legacy: 'stateless' },
    );
    return async (method: string, params: Record<string, unknown> = {}): Promise<ToolResult & { tools?: any[] }> => {
      const response = await handler.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }));
      const body = await response.text();
      const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
      const message = JSON.parse(json) as { result?: ToolResult; error?: { message: string } };
      return message.result ?? { isError: true, content: [{ type: 'text', text: message.error?.message ?? body }] };
    };
  };
  const owner = as('owner');
  const call = (name: string, args: Record<string, unknown>) => owner('tools/call', { name, arguments: args });
  const version = async () => (await call('get_agent', { agentId: AGENT_ID })).structuredContent!.version as string;
  return { f, as, call, version, sent, looks: () => looks };
}

const connect = (custom: Record<string, unknown>, version: string, key = 'connect') => ({
  agentId: AGENT_ID, version, idempotencyKey: key, custom: { kind: 'mcp', name: 'Docs', ...custom },
});

test('next lists inspect_connection as a read that reaches the open world; the frozen surface neither lists nor runs it', async (t) => {
  const { as } = await harness(t, 'listing');
  const listed = (await as('owner')('tools/list')).tools!.find(({ name }) => name === 'inspect_connection');
  assert.deepEqual(listed?.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.match(listed.description, /sends no credential, and changes nothing/);
  const frozen = as('owner', FROZEN_MCP_SURFACE);
  assert.equal((await frozen('tools/list')).tools!.some(({ name }) => name === 'inspect_connection'), false);
  const refused = await frozen('tools/call', { name: 'inspect_connection', arguments: { url: `${ORIGIN}/mcp/open` } });
  assert.equal(refused.isError, true);
});

test('inspect_connection returns what is at the URL, with Chickpea\'s redirect URI for a sign-in', async (t) => {
  const { call, looks } = await harness(t, 'result');
  const open = (await call('inspect_connection', { url: `${ORIGIN}/mcp/open` })).structuredContent!;
  assert.equal(open.kind, 'mcp');
  assert.equal(open.mcp.toolsTotal, 2);
  assert.deepEqual(open.suggested, { custom: { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/open`, auth: 'none' } });
  const dcr = (await call('inspect_connection', { url: `${ORIGIN}/mcp/oauth-dcr` })).structuredContent!;
  assert.deepEqual(dcr.auth.oauth, {
    issuer: `${ORIGIN}/oauth/dcr`, registration: 'dcr', scopesSupported: [], redirectUri: 'http://localhost/oauth/callback',
  });
  assert.equal(looks(), 2, 'each look takes one of the workspace\'s');
});

// Defect caught: a digest field the output schema lacks, or a suggestion connect_service refuses.
test('an OpenAPI digest over MCP: its suggestion and check path go straight into connect_service', async (t) => {
  const { call, version, looks } = await harness(t, 'openapi');
  const result = await call('inspect_connection', { url: `${ORIGIN}/docs/openapi.json` });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const found = result.structuredContent!;
  assert.equal(found.kind, 'openapi');
  assert.equal(found.openapi.operationsTotal, 7);
  assert.equal(found.openapi.securitySchemes[0].headerValuePrefix, 'Bearer ');
  assert.equal(found.suggested.checkPath, '/rest/bearer/v1/me');
  const { custom, checkPath } = found.suggested;
  const made = await call('connect_service', { agentId: AGENT_ID, version: await version(), idempotencyKey: 'openapi', custom, checkPath });
  assert.equal(made.structuredContent?.status, 'needs_setup', JSON.stringify(made));
  const agent = (await call('get_agent', { agentId: AGENT_ID })).structuredContent!;
  assert.match(JSON.stringify(agent.connections), /Gauntlet REST API/);
  assert.equal(looks(), 1, 'an API connection takes no second look');
});

// U6b-2. Defect caught: a Basic API suggested with a header the coding agent restates, or a Slack suggestion its door can't take.
test('an API that takes HTTP Basic is suggested with keyFormat basic here, and with its header and prefix on Slack', async (t) => {
  const { f, call, version } = await harness(t, 'basic');
  const found = (await call('inspect_connection', { url: `${ORIGIN}/docs/openapi-basic.json` })).structuredContent!;
  assert.deepEqual(found.suggested, {
    custom: { kind: 'api', name: 'Gauntlet Basic API', hosts: [HOST], pathPrefixes: ['/rest/basic/v1'], methods: ['GET', 'HEAD'], keyFormat: 'basic' },
    checkPath: '/rest/basic/v1/me',
  });
  const made = await call('connect_service', { agentId: AGENT_ID, version: await version(), idempotencyKey: 'basic', ...found.suggested });
  assert.equal(made.structuredContent?.status, 'needs_setup', JSON.stringify(made));
  const custom = (await call('get_agent', { agentId: AGENT_ID })).structuredContent!.connections[0].custom;
  assert.deepEqual([custom.headerName, custom.headerValuePrefix, custom.keyFormat], ['Authorization', 'Basic ', 'basic']);

  const response = await invokeWorkspaceManagementTool({
    service: f.service,
    resolveContext: async () => ownerSlackDmContext(f),
  }, 'inspect_connection', { url: `${ORIGIN}/rest/basic/v1/me` });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual((response as { result: Record<string, any> }).result.suggested.custom, {
    kind: 'api', name: HOST, hosts: [HOST], headerName: 'Authorization', headerValuePrefix: 'Basic ',
  });
});

test('a URL with a secret is refused unsent, and takes no look', async (t) => {
  const { call, sent, looks } = await harness(t, 'secret');
  const result = await call('inspect_connection', { url: `${ORIGIN}/mcp/url-secret/${GAUNTLET.urlSecret}` });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.error?.code, 'invalid_input');
  assert.match(result.structuredContent?.error?.message, /looks like it carries a key or token/);
  assert.ok(!JSON.stringify(result).includes(GAUNTLET.urlSecret), 'the refusal never repeats the secret');
  assert.equal(sent.length, 0);
  assert.equal(looks(), 0);
});

test('a workspace gets 30 looks a window; the next is refused before anything is sent', async (t) => {
  const { call, sent } = await harness(t, 'budget');
  for (let look = 0; look < WORKSPACE_CONNECTION_INSPECTIONS.looks; look += 1) {
    assert.notEqual((await call('inspect_connection', { url: `${ORIGIN}/docs/api` })).isError, true);
  }
  const before = sent.length;
  const spent = await call('inspect_connection', { url: `${ORIGIN}/docs/api` });
  assert.equal(spent.isError, true);
  assert.match(spent.structuredContent?.error?.message, /Nothing was sent: this workspace used all 30 inspect_connection looks/);
  assert.equal(sent.length, before);
});

test('the Slack door inspects through the same service', async (t) => {
  const { f, looks } = await harness(t, 'slack');
  const response = await invokeWorkspaceManagementTool({
    service: f.service,
    resolveContext: async () => ownerSlackDmContext(f),
  }, 'inspect_connection', { url: `${ORIGIN}/mcp/sse-only/sse` });
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = (response as { result: Record<string, any> }).result;
  assert.equal(result.mcp.transport, 'sse');
  assert.deepEqual(result.suggested.custom, { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/sse-only/sse`, auth: 'none', mcpTransport: 'sse' });
  assert.equal(looks(), 1);
});

test('the Slack door gets the digest of the spec a docs page links', async (t) => {
  const { f } = await harness(t, 'slack-openapi');
  const response = await invokeWorkspaceManagementTool({
    service: f.service,
    resolveContext: async () => ownerSlackDmContext(f),
  }, 'inspect_connection', { url: `${ORIGIN}/docs/api-reference` });
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = (response as { result: Record<string, any> }).result;
  assert.equal(result.kind, 'docs');
  assert.equal(result.openapi.specUrl, `${ORIGIN}/docs/openapi.json`);
  assert.deepEqual(result.suggested.custom.hosts, [HOST]);
  assert.equal(result.suggested.checkPath, '/rest/bearer/v1/me');
});

test('connect_service on next refuses a key for a sign-in server with the corrected custom, and adds nothing', async (t) => {
  const { call, version } = await harness(t, 'contradiction');
  const refused = await call('connect_service', connect({ url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'key' }, await version()));
  assert.equal(refused.isError, true);
  const error = refused.structuredContent!.error!;
  assert.equal(error.code, 'invalid_input');
  assert.equal(error.message, `${HOST} asks for a sign-in, so a key won't work. Docs wasn't added.`);
  assert.deepEqual(error.fix, {
    label: 'Connect with a sign-in',
    tool: 'connect_service',
    arguments: { agentId: AGENT_ID, version: await version(), custom: { kind: 'mcp', name: 'Docs', url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'sign_in' } },
  });
  const agent = (await call('get_agent', { agentId: AGENT_ID })).structuredContent!;
  assert.equal(JSON.stringify(agent.connections ?? []).includes('Docs'), false, 'nothing was added');
  const fixed = await call('connect_service', { ...error.fix.arguments, idempotencyKey: 'fixed' });
  assert.equal(fixed.structuredContent?.status, 'needs_setup', JSON.stringify(fixed));
});

// Defect caught: a corrected block that kept the key's header and prefix beside auth sign_in, which connect_service refuses.
test('the corrected custom for a sign-in server drops a key header and prefix, so connect_service takes it', async (t) => {
  const { call, version } = await harness(t, 'contradiction-key-shape');
  const refused = await call('connect_service', connect(
    { url: `${ORIGIN}/mcp/oauth-dcr`, mcpKeyHeader: 'X-Api-Key', mcpKeyPrefix: 'Token ' }, await version(),
  ));
  const { fix } = refused.structuredContent!.error!;
  assert.deepEqual(fix.arguments.custom, { kind: 'mcp', name: 'Docs', url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'sign_in' });
  const fixed = await call('connect_service', { ...fix.arguments, idempotencyKey: 'fixed' });
  assert.equal(fixed.structuredContent?.status, 'needs_setup', JSON.stringify(fixed));
});

test('connect_service on next corrects the transport of an SSE-only server and stores the one it takes', async (t) => {
  const { f, call, version } = await harness(t, 'transport');
  const refused = await call('connect_service', connect({ url: `${ORIGIN}/mcp/sse-only/sse`, auth: 'none' }, await version()));
  assert.equal(refused.structuredContent?.error?.message, `${HOST} speaks only the older SSE transport. Docs wasn't added.`);
  assert.deepEqual(refused.structuredContent?.error?.fix?.arguments?.custom?.mcpTransport, 'sse');
  const added = await call('connect_service', { ...refused.structuredContent!.error!.fix.arguments, idempotencyKey: 'sse' });
  assert.equal(added.structuredContent?.status, 'done', JSON.stringify(added));
  const account = (await f.config.listConnectionAccounts(f.owner.binding.slackTeamId!)).find(({ label }) => label === 'Docs');
  assert.equal(account?.policy.kind === 'mcp' ? account.policy.transport : undefined, 'sse');
});

test('a retried connect_service replays the add it made: no second check and no stale version', async (t) => {
  const { call, version, looks } = await harness(t, 'replay');
  const args = connect({ url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'sign_in' }, await version());
  const first = await call('connect_service', args);
  assert.equal(first.structuredContent?.status, 'needs_setup', JSON.stringify(first));
  const again = await call('connect_service', args);
  assert.equal(again.structuredContent?.status, 'needs_setup', JSON.stringify(again));
  assert.equal(looks(), 1, 'the replay takes no look');
});

test('the frozen surface keeps connect_service as it was: no check, and the link it always made', async (t) => {
  const { as, version, sent } = await harness(t, 'frozen');
  const frozen = as('owner', FROZEN_MCP_SURFACE);
  const made = await frozen('tools/call', {
    name: 'connect_service',
    arguments: connect({ url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'key' }, await version()),
  });
  assert.equal(made.structuredContent?.status, 'needs_setup', JSON.stringify(made));
  assert.equal(sent.length, 0, 'the frozen surface contacts nothing before it makes the link');
});

test('connect_service checks nothing for a person who may not edit the Agent', async (t) => {
  const { as, version, sent, looks } = await harness(t, 'authority', { member: true });
  const member = as('admin');
  const refused = await member('tools/call', {
    name: 'connect_service',
    arguments: connect({ url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'key' }, await version()),
  });
  assert.equal(refused.isError, true);
  assert.equal(sent.length, 0);
  assert.equal(looks(), 0);
});

test('connect_service with no looks left adds the server as asked', async (t) => {
  const { call, version, looks } = await harness(t, 'spent');
  for (let look = 0; look < WORKSPACE_CONNECTION_INSPECTIONS.looks; look += 1) await call('inspect_connection', { url: `${ORIGIN}/docs/api` });
  const made = await call('connect_service', connect({ url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'key' }, await version()));
  assert.equal(made.structuredContent?.status, 'needs_setup', JSON.stringify(made));
  assert.equal(looks(), WORKSPACE_CONNECTION_INSPECTIONS.looks + 1);
});
