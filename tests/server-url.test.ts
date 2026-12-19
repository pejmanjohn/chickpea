/**
 * U6b-5: an MCP server whose URL is its secret. The person pastes the whole
 * URL on the setup page; Chickpea stores it in the `.key.1` slot, checks it is
 * on the connection's own origin, and swaps it in only as each request leaves.
 * No client, error, event, result or snapshot shows any form of it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMcpConnection } from '@flue/runtime';
import * as v from 'valibot';

import {
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretSettingKey,
  saveConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import { McpBlockedUrlError } from '../src/config/mcp-errors.ts';
import { connectMcp, discoverMcpTools } from '../src/config/mcp-test.ts';
import { createMcpGuardedFetch, type McpGuardedFetchOptions } from '../src/config/mcp-url.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { getConfigStore, getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import type { ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { checkConnection } from '../src/connections/connection-check.ts';
import { keyFieldsOf, keySlotFamily, secretKindOf, sendableByThisBuild } from '../src/connections/key-sending.ts';
import { admitServerUrl, fetchWithServerUrl, serverUrlSecrets } from '../src/connections/server-url.ts';
import { vMcpConnection } from '../src/management/schemas.ts';
import type { ManagementMcpConnection } from '../src/management/agent-connections.ts';
import type { WorkspaceManagementToolResult } from '../src/management/tool-adapter.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';
import {
  AGENT_ID,
  createDoorFixture,
  TARGET_ORIGIN,
  useSetupLink,
  withTargetNetwork,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET, QUERY_KEY_PARAM } from '../qa/connection-gauntlet/target/credentials.ts';
import { withEnv } from './helpers/env.ts';

const PUBLIC = 'https://mcp.example.com/';
/** A secret in the path, and one in the query holding every character a query encodes. */
const PATH_SECRET = 'srv_9f8e7d6c5b4a3f2e1d0c';
const QUERY_SECRET = 'qk+Ab/Cd=Ef0123456789==';
const PATH_URL = `https://mcp.example.com/s/${PATH_SECRET}/mcp`;
const QUERY_URL = `https://mcp.example.com/mcp?token=${QUERY_SECRET}`;

/** The forms the design names (href, path and query, each raw, percent- and form-encoded), and the bare secret. */
function urlForms(serverUrl: string, secret: string): string[] {
  const url = new URL(serverUrl);
  return [url.href, url.pathname + url.search, secret].flatMap((form) => [
    form, encodeURIComponent(form), new URLSearchParams({ v: form }).toString().slice(2),
  ]);
}

function assertNoUrl(value: unknown, label: string, serverUrl = PATH_URL, secret = PATH_SECRET): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const form of urlForms(serverUrl, secret)) {
    assert.ok(!text.includes(form), `${label} holds a form of the secret URL: ${form}`);
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [error.name, error.message, String(error.stack), JSON.stringify(Object.entries(error)), errorText(error.cause)].join(' ');
}

const guardedWith = (fetch: typeof globalThis.fetch) => (options: McpGuardedFetchOptions = {}): typeof globalThis.fetch =>
  createMcpGuardedFetch({ ...options, cloudflare: true, fetch });

// ---------------------------------------------------------------------------
// The pasted URL

// Defect caught: a URL on another server stored and later sent the key there, or a URL saved in a form no request uses.
test('a pasted URL is canonicalized, and refused unless it is https on the connection\'s own origin', () => {
  assert.deepEqual(admitServerUrl(`  https://MCP.Example.com./s/${PATH_SECRET}/mcp#top `, PUBLIC), { ok: true, url: PATH_URL });
  assert.deepEqual(admitServerUrl(QUERY_URL, 'https://mcp.example.com'), { ok: true, url: QUERY_URL });
  for (const [raw, says] of [
    [`https://other.example.com/s/${PATH_SECRET}/mcp`, /isn't on https:\/\/mcp\.example\.com/],
    [`https://mcp.example.com:8443/s/${PATH_SECRET}/mcp`, /isn't on https:\/\/mcp\.example\.com/],
    [`http://mcp.example.com/s/${PATH_SECRET}/mcp`, /must use https/],
    [`https://user:pass@mcp.example.com/s/${PATH_SECRET}/mcp`, /embedded credentials/],
    ['not a url', /valid URL/],
  ] as const) {
    const admitted = admitServerUrl(raw, PUBLIC);
    assert.equal(admitted.ok, false, raw);
    assert.match((admitted as { message: string }).message, says);
    assertNoUrl((admitted as { message: string }).message, `the refusal of ${raw}`);
  }
});

// Defect caught: the shape unsendable, sent from the legacy slot, or mistaken for a header key by the fence.
test('a server_url policy is sendable, keeps its URL in the v2 slot, and asks the page for a Server URL', () => {
  const policy = { authMode: 'bearer' as const, keySending: { kind: 'server_url' as const } };
  assert.equal(sendableByThisBuild(policy), true);
  assert.equal(keySlotFamily(policy), 'v2');
  assert.equal(secretKindOf(policy), 'server_url');
  assert.deepEqual(keyFieldsOf(policy), [{ id: 'server_url', label: 'Server URL' }]);
});

// ---------------------------------------------------------------------------
// The fetch that swaps it in

// Defect caught: a client's request leaving for the public URL, or an answer carrying the secret URL back to it.
test('Streamable HTTP: each request goes to the secret URL, and no header, body, URL or error that comes back shows it', async () => {
  const sent: string[] = [];
  const fetch = fetchWithServerUrl(async (input, init) => {
    const request = new Request(input, init);
    sent.push(request.url);
    return new Response(`{"error":"Not found at ${request.url}","path":"${new URL(request.url).pathname}${new URL(request.url).search}"}`, {
      status: 404,
      headers: { 'content-type': 'application/json', location: request.url, link: `<${encodeURIComponent(request.url)}>; rel="next"` },
    });
  }, { publicUrl: PUBLIC, serverUrl: QUERY_URL, transport: 'streamable-http', session: {} });
  const answer = await fetch(PUBLIC, { method: 'POST', body: '{}' });
  assert.deepEqual(sent, [QUERY_URL], 'the request went to the secret URL');
  assert.equal(answer.url, '', 'the answer names no URL');
  assertNoUrl([...answer.headers].flat().join(' '), 'the headers', QUERY_URL, QUERY_SECRET);
  assertNoUrl(await answer.text(), 'the body', QUERY_URL, QUERY_SECRET);

  // A refusal is quoted by the client whatever type the server gave it.
  const untyped = await fetchWithServerUrl(async (input) => new Response(`No route at ${new Request(input).url}`, {
    status: 404, headers: { 'content-type': 'application/octet-stream' },
  }), { publicUrl: PUBLIC, serverUrl: PATH_URL, transport: 'streamable-http', session: {} })(PUBLIC, { method: 'POST', body: '{}' });
  assertNoUrl(await untyped.text(), 'a refusal of another type');

  // A body that arrives in pieces of any size: a form split across two pieces is still found, and the rest is unchanged.
  const echoed = `{"note":"\u{1F600} at ${PATH_URL} and ${encodeURIComponent(PATH_URL)} \u{1F600}","id":"${PATH_SECRET}","tail":"kept \u{1F600}"}`;
  const bytes = new TextEncoder().encode(echoed);
  for (let size = 1; size <= bytes.length; size += 1) {
    const pieces = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
        controller.close();
      },
    });
    const text = await (await fetchWithServerUrl(async () => new Response(pieces, { headers: { 'content-type': 'application/json' } }), {
      publicUrl: PUBLIC, serverUrl: PATH_URL, transport: 'streamable-http', session: {},
    })(PUBLIC)).text();
    assert.ok(!text.includes(PATH_SECRET), `pieces of ${size} bytes show the secret`);
    assert.ok(text.startsWith('{"note":"\u{1F600} at ') && text.endsWith('","tail":"kept \u{1F600}"}'), `pieces of ${size} bytes changed the rest: ${text}`);
  }

  const typed = new McpBlockedUrlError('Cross-origin redirects are not allowed.');
  const passes = fetchWithServerUrl(async () => { throw typed; }, { publicUrl: PUBLIC, serverUrl: PATH_URL, transport: 'streamable-http', session: {} });
  assert.equal(await passes(PUBLIC).catch((error: unknown) => error), typed, 'an error with no secret keeps its class');
  const leaky = Object.assign(new TypeError(`fetch failed for ${PATH_URL}`), { url: PATH_URL, cause: new Error(PATH_SECRET) });
  const cleaned = await fetchWithServerUrl(async () => { throw leaky; }, {
    publicUrl: PUBLIC, serverUrl: PATH_URL, transport: 'streamable-http', session: {},
  })(PUBLIC).catch((error: unknown) => error);
  assert.ok(cleaned instanceof TypeError, 'fetch\'s TypeError stays one');
  assertNoUrl(errorText(cleaned), 'the cleaned error');
});

/** A legacy SSE server at a secret path: its stream names a message endpoint under that path. */
function secretSseServer(options: { failMethod?: string } = {}) {
  const encoder = new TextEncoder();
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const seen: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === `/s/${PATH_SECRET}/sse`) {
      const session = crypto.randomUUID();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streams.set(session, controller);
          // Split mid-line, with CRLF line ends, as a real stream may arrive.
          const event = `event: endpoint\r\ndata: /s/${PATH_SECRET}/messages?sessionId=${session}\r\n\r\n`;
          controller.enqueue(encoder.encode(event.slice(0, 20)));
          controller.enqueue(encoder.encode(event.slice(20)));
        },
        cancel() { streams.delete(session); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (request.method === 'POST' && url.pathname === `/s/${PATH_SECRET}/messages`) {
      const stream = streams.get(url.searchParams.get('sessionId') ?? '');
      if (!stream) return new Response(`No session at ${url.pathname}`, { status: 404 });
      const rpc = await request.json() as { id?: number; method: string; params?: { protocolVersion?: string } };
      if (rpc.method === options.failMethod) return new Response(`Internal error serving ${url.href}`, { status: 500 });
      if (rpc.id !== undefined) {
        const result = rpc.method === 'initialize'
          ? { protocolVersion: rpc.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'secret-sse', version: '1' } }
          : rpc.method === 'tools/list' ? { tools: [{ name: 'search', inputSchema: { type: 'object' } }] } : {};
        stream.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`));
      }
      return new Response('Accepted', { status: 202 });
    }
    return new Response('Unknown server path', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, seen, close: () => streams.forEach((stream) => { try { stream.close(); } catch { /* closed */ } }) };
}

const SSE_URL = `https://mcp.example.com/s/${PATH_SECRET}/sse`;

// Defect caught (design N2): a legacy SSE stream's endpoint event handing the client the secret path to post to.
test('legacy SSE: the endpoint event names the public URL, and its messages go to the endpoint the server named', async () => {
  const server = secretSseServer();
  const session: { endpoint?: string } = {};
  const fetch = fetchWithServerUrl(server.fetch, { publicUrl: PUBLIC, serverUrl: SSE_URL, transport: 'sse', session });
  const stream = await fetch(PUBLIC, { headers: { accept: 'text/event-stream' } });
  const reader = stream.body!.getReader();
  let event = '';
  while (!event.includes('\n\n')) event += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(event, /^event: endpoint\ndata: https:\/\/mcp\.example\.com\/\n\n$/);
  assertNoUrl(event, 'the endpoint event', SSE_URL);
  assert.match(session.endpoint ?? '', new RegExp(`^https://mcp\\.example\\.com/s/${PATH_SECRET}/messages\\?sessionId=`));
  await fetch(PUBLIC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
  assert.equal(server.seen.at(-1), `POST ${session.endpoint}`, 'the message went where the server said');
  server.close();

  // An endpoint on another origin is shown as that origin alone, which the client refuses.
  const elsewhere = fetchWithServerUrl(async () => new Response(`event: endpoint\ndata: https://evil.example.net/s/${PATH_SECRET}/messages\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  }), { publicUrl: PUBLIC, serverUrl: SSE_URL, transport: 'sse', session: {} });
  const named = await (await elsewhere(PUBLIC)).text();
  assert.equal(named, 'event: endpoint\ndata: https://evil.example.net\n\n');
});

// Defect caught: either client listing tools over SSE from the public URL, or quoting a server's echo of its URL in an error.
test('legacy SSE: the SDK and Flue list tools through the secret URL, and a transport error shows no form of it', async () => {
  const input = { id: 'secret_sse', url: PUBLIC, transport: 'sse' as const, headers: {}, serverUrl: SSE_URL };
  const sdkServer = secretSseServer();
  const found = await discoverMcpTools(input, undefined, guardedWith(sdkServer.fetch));
  assert.deepEqual(found.tools.map(({ name }) => name), ['search']);
  assert.ok(sdkServer.seen.every((line) => line.includes(`/s/${PATH_SECRET}/`)), 'every request went under the secret path');
  sdkServer.close();

  const flueServer = secretSseServer();
  const connection = await connectMcp(input, (name, definition) => createMcpConnection({ name, ...definition }), guardedWith(flueServer.fetch));
  assert.equal(connection.tools.length, 1);
  await connection.close();
  flueServer.close();

  for (const connect of [undefined, (name: string, definition: Parameters<typeof createMcpConnection>[0]) => createMcpConnection({ ...definition, name })] as const) {
    const failing = secretSseServer({ failMethod: 'tools/list' });
    const error = await (connect
      ? connectMcp(input, connect as never, guardedWith(failing.fetch))
      : discoverMcpTools(input, undefined, guardedWith(failing.fetch))
    ).then(() => assert.fail('a failed listing lists nothing'), (thrown: unknown) => thrown);
    assertNoUrl(errorText(error), connect ? 'Flue\'s error' : 'the SDK\'s error', SSE_URL);
    failing.close();
  }
});

// Defect caught: a redirect taking the secret URL's request, and its key, to another server.
test('a redirect off the origin is refused, and the refusal shows no form of the URL', async () => {
  const seen: string[] = [];
  const server = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.url);
    if (new URL(request.url).pathname === '/s/moved/mcp') return new Response(null, { status: 307, headers: { location: `https://evil.example.net/s/${PATH_SECRET}/mcp` } });
    return new Response(null, { status: 307, headers: { location: `/s/moved/mcp?from=${PATH_SECRET}` } });
  }) as typeof globalThis.fetch;
  const check = await checkConnection({
    kind: 'mcp', server: { id: 'moved', url: PUBLIC, transport: 'streamable-http', headers: {}, serverUrl: PATH_URL },
  }, { discoverMcp: (target) => discoverMcpTools(target, undefined, guardedWith(server)) });
  assert.notEqual(check.kind, 'ok');
  assert.ok(seen.every((url) => new URL(url).origin === 'https://mcp.example.com'), 'nothing left the origin');
  assert.ok(seen.includes(`https://mcp.example.com/s/moved/mcp?from=${PATH_SECRET}`), 'a same-origin hop was followed');
  assertNoUrl(check, 'the check');
});

// ---------------------------------------------------------------------------
// A turn

// Defect caught: a turn's MCP client handed the secret URL, or the URL sent as a bearer token.
test('a turn connects at the public URL and every request goes to the saved secret URL, with no Authorization header', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'u6b5-runtime-'));
  try {
    await withEnv({ SLACK_STATE_DB_PATH: join(directory, 'state.db'), CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db') }, async () => {
      const config = getConfigStore();
      const identity = getIdentityStore();
      const policy: ConnectionAccountMcpPolicy = {
        kind: 'mcp', url: PUBLIC, transport: 'streamable-http', authMode: 'bearer', headerNames: [],
        keySending: { kind: 'server_url' }, discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      };
      const account = { id: 'connection_url', secretRefId: 'connection_url', workspaceId: 'T_URL', providerId: 'url', label: 'URL MCP', ownerKind: 'team', lifecycle: 'ready', policy };
      const binding = { agentId: 'agent_url', connectionAccountId: account.id, providerId: 'url', enabled: true, allowedCapabilities: [] };
      t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: 'T_URL' }) as never);
      t.mock.method(identity, 'getMembership', async () => ({ id: 'member', userId: 'user', organizationId: 'org', status: 'active' }) as never);
      t.mock.method(identity, 'getMembershipAccessOverlay', async () => null as never);
      t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: 'T_URL', slackUserId: 'U_URL' }) as never);
      t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: 'member' }, binding: { membershipId: 'member' } }) as never);
      t.mock.method(config, 'listConnectionAccounts', async () => [account] as never);
      t.mock.method(config, 'listAgentConnectionBindings', async () => [binding] as never);
      const seen: Array<{ url: string; authorization: string | null }> = [];
      const definitionFor = () => resolveRuntimePlanMcpConnections('agent_url', [{
        id: account.id, url: PUBLIC, transport: 'streamable-http', authMode: 'bearer', headerNames: [], allowedTools: ['search'], optional: true,
      }], undefined, { workspaceId: 'T_URL', actorMembershipId: 'member' }, {
        onCredentialRejected: async () => undefined,
        createGuardedFetch: () => (async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          seen.push({ url: request.url, authorization: request.headers.get('authorization') });
          const rpc = request.method === 'POST' ? await request.json() as { id?: number; method?: string } : undefined;
          if (!rpc) return new Response(null, { status: 405 });
          if (rpc.id === undefined) return new Response(null, { status: 202 });
          const result = rpc.method === 'initialize'
            ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
            : rpc.method === 'tools/list' ? { tools: [{ name: 'search', inputSchema: { type: 'object' } }] } : {};
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
        }) as typeof fetch,
      })[0]!;

      await saveConnectionAccountSecret(account as never, PATH_URL, undefined, getSettingsStore(), 'system');
      assert.equal(await getSettingsStore().getSetting(connectionAccountKeySlotSettingKey(account.secretRefId, 1)), PATH_URL);
      assert.equal(await getSettingsStore().getSetting(connectionAccountSecretSettingKey(account.secretRefId)), undefined, 'never in .credential');
      const definition = definitionFor();
      assert.equal(String(definition.url), PUBLIC, 'the client is given the public URL');
      const connection = await createMcpConnection(definition);
      await connection.close();
      assert.ok(seen.length >= 2, 'the transport connected and listed');
      for (const { url, authorization } of seen) {
        assert.equal(url, PATH_URL, 'every request went to the secret URL');
        assert.equal(authorization, null, 'and the URL went in no header');
      }

      // A URL some writer saved on another server is never sent anywhere.
      await saveConnectionAccountSecret(account as never, `https://evil.example.net/s/${PATH_SECRET}/mcp`, undefined, getSettingsStore(), 'system');
      seen.length = 0;
      const refused = await createMcpConnection(definitionFor()).then(() => assert.fail('nothing to connect to'), (error: unknown) => error);
      assert.deepEqual(seen, [], 'nothing was sent');
      assertNoUrl(errorText(refused), 'the refusal');
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Defect caught: the turn's shell given a connection to curl, where the URL would print in its own command line.
test('the shell never mounts a connection: a turn\'s one shell takes repository scopes only', () => {
  const source = readFileSync(new URL('../src/agents/slack-thread.ts', import.meta.url), 'utf8');
  const mounts = [...source.matchAll(/createConnectorScopedBash\((.*)\);$/gm)].map(([, args]) => args);
  assert.deepEqual(mounts, ['DEFAULT_EGRESS_POLICY, isCloudflareTarget(), access.connectors']);
  assert.match(source, /export function runtimePlanRepositoryShell\(access: ResolvedRepositoryAccess\): SandboxFactory \{\n[^}]*createConnectorScopedBash\(/);
  // MCP servers reach a turn only as Flue MCP definitions (config/profile-mcp.ts), never through the sandbox.
  assert.doesNotMatch(readFileSync(new URL('../src/config/profile-mcp.ts', import.meta.url), 'utf8'), /createConnectorScopedBash|sandbox/i);
});

// ---------------------------------------------------------------------------
// The doors, against the gauntlet target's secret-path route

const NAME = 'Gauntlet Automations';
const TARGET_SECRET_URL = `${TARGET_ORIGIN}/mcp/url-secret/${GAUNTLET.urlSecret}`;
const TARGET_QUERY_URL = `${TARGET_ORIGIN}/mcp/url-secret-query?${QUERY_KEY_PARAM}=${GAUNTLET.urlSecret}`;
let fixtures = 0;

async function run(body: (f: DoorFixture, sent: string[]) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const sent: string[] = [];
  const recording = {
    ...target,
    app: { fetch: async (request: Request) => { sent.push(request.url); return target.app.fetch(request); } },
  } as unknown as typeof target;
  const f = await createDoorFixture(`server-url-${fixtures += 1}`);
  try {
    await withTargetNetwork(recording, () => body(f, sent));
  } finally {
    target.closeStreams();
    f.close();
  }
}

function ok<T>(response: WorkspaceManagementToolResult): T {
  assert.equal(response.ok, true, JSON.stringify(response));
  return (response as { result: T }).result;
}

async function account(f: DoorFixture) {
  const found = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === NAME);
  assert.ok(found, 'the connection exists');
  return found;
}

async function connectAtMcpDoor(f: DoorFixture) {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const added = (await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: agent.version, idempotencyKey: 'automations',
    custom: { kind: 'mcp', name: NAME, url: TARGET_ORIGIN, keyFormat: 'server_url' },
  })).structuredContent!;
  assert.equal(added.status, 'needs_setup', JSON.stringify(added));
  assert.match(String(added.summary), /paste the whole server URL/);
  return String((added.setup as { url: string }).url);
}

// Defect caught: a URL on another server saved from the setup page, or anything sent before the page refused it.
test('setup page: a URL on another origin is refused before anything is sent, and nothing is saved', async () => {
  await run(async (f, sent) => {
    const link = await connectAtMcpDoor(f);
    const before = sent.length;
    const page = await useSetupLink(f, link, { server_url: `https://other.example.com/mcp/url-secret/${GAUNTLET.urlSecret}` });
    assert.equal(page.kind, 'refused');
    assert.match(page.sentence, new RegExp(`isn't on ${TARGET_ORIGIN.replaceAll('.', '\\.')}`));
    assert.equal(sent.length, before, 'nothing was sent');
    const stored = await account(f);
    assert.equal(stored.lifecycle, 'pending');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(stored.secretRefId, 1)), undefined, 'nothing saved');
  });
});

// Defect caught: the URL stored as typed, in the clear, or in a form no request uses; the door naming it anywhere.
test('MCP door: the pasted URL is canonicalized into .key.1, the server works, and no result names the URL', async () => {
  await run(async (f, sent) => {
    const link = await connectAtMcpDoor(f);
    const pasted = `  ${TARGET_SECRET_URL.replace('gauntlet.', 'GAUNTLET.')}#from-the-dashboard `;
    const page = await useSetupLink(f, link, { server_url: pasted });
    assert.equal(page.kind, 'saved', JSON.stringify(page));
    assert.equal(page.check, 'ok');
    const ready = await account(f);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(ready.secretRefId, 1)), TARGET_SECRET_URL, 'canonical, in .key.1');
    assert.equal(await f.settings.getSetting(connectionAccountSecretSettingKey(ready.secretRefId)), undefined, 'never in .credential');
    assert.deepEqual(ready.policy.kind === 'mcp' && { url: ready.policy.url, keySending: ready.policy.keySending, authMode: ready.policy.authMode },
      { url: `${TARGET_ORIGIN}/`, keySending: { kind: 'server_url' }, authMode: 'bearer' });
    assert.ok(ready.policy.kind === 'mcp' && ready.policy.discoveredTools.length > 0, 'its tools were listed');
    assert.ok(sent.filter((url) => new URL(url).pathname.startsWith('/mcp/')).every((url) => url === TARGET_SECRET_URL), 'only the secret URL was called');
    assertNoUrl(await f.config.listConnectionAccounts(f.workspaceId), 'the stored accounts', TARGET_SECRET_URL, GAUNTLET.urlSecret);

    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const row = (agent.connections as Array<{ name: string; custom?: Record<string, unknown> }>).find(({ name }) => name === NAME);
    assert.equal(row?.custom?.keyFormat, 'server_url');
    assert.equal(row?.custom?.url, `${TARGET_ORIGIN}/`);
    assert.equal(row?.custom?.headerName, undefined, 'the URL goes in no header');
    const health = (await f.mcpTool('check_agent', { agentId: AGENT_ID })).structuredContent!;
    const tested = (await f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId: String((row as { connectionId?: string }).connectionId) })).structuredContent!;
    assert.equal(tested.works, true, JSON.stringify(tested));
    for (const [label, result] of [['get_agent', agent], ['check_agent', health], ['test_connection', tested]] as const) {
      assertNoUrl(result, label, TARGET_SECRET_URL, GAUNTLET.urlSecret);
    }
  });
});

// Defect caught: the door storing a secret it was handed in url, or offering the shape outside an MCP server with a key.
test('MCP door: keyFormat server_url refuses a url that holds the secret, and goes only with an MCP server\'s key', async () => {
  await run(async (f, sent) => {
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const connect = (custom: Record<string, unknown>, idempotencyKey: string) =>
      f.mcpTool('connect_service', { agentId: AGENT_ID, version: agent.version, idempotencyKey, custom });
    const holdsSecret = await connect({ kind: 'mcp', name: NAME, url: TARGET_SECRET_URL, keyFormat: 'server_url' }, 'secret-in-url');
    assert.equal(holdsSecret.isError, true);
    assert.match(JSON.stringify(holdsSecret.structuredContent), /address before the secret part/);
    for (const [custom, label] of [
      [{ kind: 'api', name: 'API', hosts: ['api.example.com'], keyFormat: 'server_url' }, 'an API'],
      [{ kind: 'mcp', name: NAME, url: TARGET_ORIGIN, keyFormat: 'server_url', auth: 'none' }, 'an open server'],
      [{ kind: 'mcp', name: NAME, url: TARGET_ORIGIN, keyFormat: 'server_url', mcpKeyHeader: 'X-Api-Key' }, 'a key header'],
      [{ kind: 'mcp', name: NAME, url: TARGET_ORIGIN, keyFormat: 'server_url', keyQueryParam: 'token' }, 'a query key'],
    ] as const) {
      assert.equal((await connect(custom, label)).isError, true, label);
    }
    assert.deepEqual(sent, [], 'nothing was contacted');
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).length, 0, 'nothing was added');
    // Inspecting the secret URL stays refused.
    const inspected = await f.mcpTool('inspect_connection', { url: TARGET_SECRET_URL });
    assert.equal(inspected.isError, true);
    assert.match(JSON.stringify(inspected.structuredContent), /carries a key or token/);
  });
});

// Defect caught: Slack posting its Add key form for the URL, saving a URL pasted in chat, or a write naming the slot.
test('Slack: the URL goes on the setup page only; chat is refused, and inspect_workspace names the shape, not the URL', async () => {
  await run(async (f, sent) => {
    const message = `connect our ${NAME} MCP server at ${TARGET_ORIGIN}; its URL has my secret in it`;
    const server: ManagementMcpConnection = {
      id: 'automations', displayName: NAME, url: TARGET_ORIGIN, transport: 'streamable-http',
      authMode: 'bearer', headerNames: [], enabled: true, allowedTools: [], keyFormat: 'server_url',
    };
    const agent = await f.config.getAgent(AGENT_ID);
    const applied = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'add', operations: [{ itemId: 'add', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision, patch: { mcpServers: [server] } }],
    } as never, message));
    const held = applied.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
    if (held?.proposalId) await f.slackApprove(held.proposalId);
    const pending = await account(f);
    assert.deepEqual(pending.policy.kind === 'mcp' && pending.policy.keySending, { kind: 'server_url' });

    // The server's address and the URL in one message, so the chat admission rule lets the request reach the shape.
    const pasted = `the server is ${TARGET_ORIGIN}/ and here is my URL: ${TARGET_QUERY_URL}`;
    const saved = await f.slackTool('save_connection_key', { connectionId: 'automations', key: TARGET_QUERY_URL }, pasted);
    assert.equal(saved.ok, false);
    assert.match(JSON.stringify(saved), /pastes that URL only on Chickpea's setup page/);
    const tried = await f.slackTool('try_connection', { connectionId: 'automations', key: TARGET_QUERY_URL, turnTriesLeft: 7 } as never, pasted);
    assert.equal(tried.ok, false);
    assert.match(JSON.stringify(tried), /pastes that URL only on Chickpea's setup page/);
    assert.deepEqual(sent, [], 'nothing was sent from chat');

    const setup = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'setup', operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: 'automations' } }],
    } as never, 'set it up')).outcomes[0]!;
    assert.ok(setup.setupUrl, 'a setup page link, never the Add key form');
    const page = await useSetupLink(f, setup.setupUrl, { server_url: TARGET_QUERY_URL });
    assert.equal(page.kind, 'saved', JSON.stringify(page));
    const snapshot = ok(await f.slackTool('inspect_workspace', {}, 'what is connected?'));
    assert.match(JSON.stringify(snapshot), /"keyFormat":"server_url"/);
    assertNoUrl(snapshot, 'the snapshot', TARGET_QUERY_URL, GAUNTLET.urlSecret);

    // A url that holds the secret is refused from Slack too, before anything is stored.
    const current = await f.config.getAgent(AGENT_ID);
    const leaky = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'leaky', operations: [{
        itemId: 'leaky', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: current.revision,
        patch: { mcpServers: [server, { ...server, id: 'leaky', displayName: 'Leaky', url: TARGET_SECRET_URL }] },
      }],
    } as never, `connect ${TARGET_SECRET_URL}`);
    const leakyHeld = ok<ManagementApplyResult>(leaky).outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
    const refused = leakyHeld?.proposalId ? await f.slackApprove(leakyHeld.proposalId) : leaky;
    assert.match(JSON.stringify(refused), /looks like it holds the secret part of its server URL/);
    assertNoUrl(await f.config.listConnectionAccounts(f.workspaceId), 'the stored accounts after the refusal', TARGET_SECRET_URL, GAUNTLET.urlSecret);

    // The model can't name the slot or its value: the write takes the shape, never keySending or a URL beside it.
    assert.equal(v.safeParse(vMcpConnection, { ...server, keySending: { kind: 'server_url' } }).success, false);
    assert.equal(v.safeParse(vMcpConnection, { ...server, serverUrl: TARGET_SECRET_URL }).success, false);
  });
});

// ---------------------------------------------------------------------------
// Security review (U6b-5)

// Defect caught: a refusal with a type outside the text list quoted whole in the client's error; a secret that is a bare query name.
test('a refusal of any content type, and a secret that is a query name, are cleaned', async () => {
  const answer = async (serverUrl: string, body: string, init: ResponseInit) => {
    const fetch = fetchWithServerUrl(async () => new Response(body, init), { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http', session: {} });
    return (await fetch(PUBLIC, { method: 'POST', body: '{}' })).text();
  };
  for (const type of ['application/octet-stream', 'application/yaml']) {
    assertNoUrl(await answer(PATH_URL, `no route for /s/${PATH_SECRET}/mcp (${PATH_SECRET})`, { status: 404, headers: { 'content-type': type } }), type);
  }
  const bare = `https://mcp.example.com/mcp?${PATH_SECRET}`;
  assertNoUrl(await answer(bare, JSON.stringify({ error: `unknown key ${PATH_SECRET}` }), { status: 200, headers: { 'content-type': 'application/json' } }), 'a bare query name', bare);
  // A parameter that has a value keeps its name: `token` is no secret.
  assert.match(await answer(QUERY_URL, 'send the token parameter', { status: 200, headers: { 'content-type': 'text/plain' } }), /token parameter/);
});

// Defect caught: the saved URL kept across an edit that sends it as a key, or to another address.
test('MCP door: an edit that moves the key to a header or the query, or the server to another address, drops the saved URL', async () => {
  for (const changes of [
    { mcpKeyHeader: 'X-Api-Key' }, { keyQueryParam: QUERY_KEY_PARAM }, { url: 'https://other.chickpea-qa.example' }, { url: `${TARGET_ORIGIN}/mcp` },
  ]) {
    await run(async (f, sent) => {
      assert.equal((await useSetupLink(f, await connectAtMcpDoor(f), { server_url: TARGET_SECRET_URL })).kind, 'saved');
      const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
      const row = (agent.connections as Array<{ name: string; connectionId: string }>).find(({ name }) => name === NAME)!;
      sent.length = 0;
      const updated = await f.mcpTool('update_connection', { agentId: AGENT_ID, version: agent.version, idempotencyKey: 'edit', connectionId: row.connectionId, changes });
      assert.equal(updated.structuredContent?.status, 'needs_setup', JSON.stringify(updated.structuredContent));
      const stored = await account(f);
      assert.equal(stored.lifecycle, 'pending');
      assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(stored.secretRefId, 1)), undefined, 'the URL is gone');
      assert.equal(await f.settings.getSetting(connectionAccountSecretSettingKey(stored.secretRefId)), undefined);
      assert.deepEqual(sent, [], 'and was sent nowhere');
    });
  }
});

// Defect caught: Admin's key editor answering 500 for a URL on another server, or replacing the URL in a form no request uses.
test('Admin: a URL on another server is refused with its reason, and a replacement is saved canonical', async () => {
  await run(async (f, sent) => {
    await connectAtMcpDoor(f);
    const put = async (credential: string) => {
      const { id, revision } = await account(f);
      return f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${id}/credential`, { expectedRevision: revision, credential });
    };
    for (const refused of [`https://other.example.com/mcp/url-secret/${GAUNTLET.urlSecret}`, 'not-a-url-0123456789']) {
      const answer = await put(refused);
      assert.equal(answer.status, 400, JSON.stringify(answer.body));
      assert.ok(!JSON.stringify(answer.body).includes(refused) && !JSON.stringify(answer.body).includes(GAUNTLET.urlSecret), 'the refusal names no pasted value');
    }
    assert.deepEqual(sent, [], 'nothing was sent');
    const noisy = `${TARGET_SECRET_URL.replace('gauntlet.', 'GAUNTLET.')}#from-the-dashboard`;
    for (const step of ['set up', 'replace']) {
      const answer = await put(noisy);
      assert.equal(answer.status, 200, `${step}: ${JSON.stringify(answer.body)}`);
      assertNoUrl(answer.body, step, TARGET_SECRET_URL, GAUNTLET.urlSecret);
      const stored = await account(f);
      assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(stored.secretRefId, 1)), TARGET_SECRET_URL, `${step}: canonical`);
    }
  });
});

// ---------------------------------------------------------------------------
// Review round 1 (U6b-5)

// Defect caught (both reviews, then X7): a server's own words lost from its tool names, or a word-shaped key left in them.
test('a part the public URL shows stays, so a tool named after it keeps its name; one only the pasted URL holds is cleaned', async () => {
  const serverUrl = `https://mcp.example.com/s/${PATH_SECRET}/google_sheets?profile=readonly`;
  const answer = JSON.stringify({ tools: [{ name: 'google_sheets-add-row' }, { name: 'readonly_report' }], note: `served for ${PATH_SECRET}` });
  const listed = async (publicUrl: string) => (await fetchWithServerUrl(async () => new Response(answer, { headers: { 'content-type': 'application/json' } }), {
    publicUrl, serverUrl, transport: 'streamable-http', session: {},
  })(publicUrl, { method: 'POST', body: '{}' })).text();
  // The connection's url names the server's own words: they stay.
  const shown = await listed('https://mcp.example.com/google_sheets?profile=readonly');
  assert.match(shown, /"google_sheets-add-row"/, 'a path segment the public URL shows stays');
  assert.match(shown, /"readonly_report"/, 'a query value the public URL shows stays');
  assertNoUrl(shown, 'the answer', serverUrl);
  // Only the pasted URL holds them: they may be the key, so they are cleaned, even where a tool's name holds them.
  const hidden = await listed(PUBLIC);
  assert.match(hidden, /"\[credential redacted\]-add-row"/);
  assert.match(hidden, /"\[credential redacted\]_report"/);
  assertNoUrl(hidden, 'the answer', serverUrl);
  // Whatever its shape: a version-numbered word, camelCase, a mixed run, a UUID, a long run of letters.
  for (const part of ['slack_v2', 'readOnly', 'kZ3pQ9xWm', '550e8400-e29b-41d4-a716-446655440000', 'xkqzjwpvbnmhtrdlsgfcyuoiea']) {
    const url = `https://mcp.example.com/s/${part}/mcp`;
    const body = await (await fetchWithServerUrl(async () => new Response(`tool ${part}-send`, { headers: { 'content-type': 'text/plain' } }), {
      publicUrl: PUBLIC, serverUrl: url, transport: 'streamable-http', session: {},
    })(PUBLIC, { method: 'POST', body: '{}' })).text();
    assert.equal(body, 'tool [credential redacted]-send', part);
  }
  // A query value is cleaned whatever its parameter is named.
  const keyed = 'https://mcp.example.com/mcp?token=plainword123';
  const echoed = await (await fetchWithServerUrl(async () => new Response('bad token plainword123', { status: 401 }), {
    publicUrl: PUBLIC, serverUrl: keyed, transport: 'streamable-http', session: {},
  })(PUBLIC, { method: 'POST', body: '{}' })).text();
  assert.equal(echoed, 'bad token [credential redacted]');
});

// Defect caught (first review): update_connection saying it switched a server_url connection to a key in Authorization while
// the write kept the URL as its key.
test('MCP door: update_connection moves to and from server_url where it can, and refuses a Bearer key in place', async () => {
  await run(async (f) => {
    const link = await connectAtMcpDoor(f);
    assert.equal((await useSetupLink(f, link, { server_url: TARGET_SECRET_URL })).kind, 'saved');
    const update = async (changes: Record<string, unknown>, key: string) => {
      const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
      const row = (agent.connections as Array<{ name: string; connectionId: string }>).find(({ name }) => name === NAME)!;
      return f.mcpTool('update_connection', { agentId: AGENT_ID, version: agent.version, idempotencyKey: key, connectionId: row.connectionId, changes });
    };
    for (const [changes, key] of [[{ mcpAuth: 'key' }, 'auth'], [{ mcpKeyHeader: 'Authorization', mcpKeyPrefix: 'Bearer ' }, 'bearer']] as const) {
      const refused = await update(changes, key);
      assert.equal(refused.isError, true, JSON.stringify(refused.structuredContent));
      assert.match(JSON.stringify(refused.structuredContent), /can't switch to a key in Authorization/);
    }
    const kept = await account(f);
    assert.equal(kept.lifecycle, 'ready', 'nothing changed');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(kept.secretRefId, 1)), TARGET_SECRET_URL);
    // A key in another header changes in place, and the URL is dropped with the old shape.
    const header = await update({ mcpKeyHeader: 'X-Api-Key' }, 'header');
    assert.equal(header.structuredContent?.status, 'needs_setup', JSON.stringify(header.structuredContent));
    const moved = await account(f);
    assert.equal(moved.policy.kind === 'mcp' && moved.policy.keySending, undefined);
    assert.equal(moved.policy.kind === 'mcp' && moved.policy.credentialHeaderName, 'X-Api-Key');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(moved.secretRefId, 1)), undefined);
    // And back: keyFormat server_url on a keyed server asks for the URL again.
    const back = await update({ keyFormat: 'server_url' }, 'back');
    assert.equal(back.structuredContent?.status, 'needs_setup', JSON.stringify(back.structuredContent));
    assert.match(String(back.structuredContent?.summary), /paste the whole server URL/);
    const again = await account(f);
    assert.deepEqual(again.policy.kind === 'mcp' && { keySending: again.policy.keySending, authMode: again.policy.authMode, headers: again.policy.headerNames },
      { keySending: { kind: 'server_url' }, authMode: 'bearer', headers: [] });
    // keyFormat basic is an API's.
    const basic = await update({ keyFormat: 'basic' }, 'basic');
    assert.equal(basic.isError, true);
  });
});

// ---------------------------------------------------------------------------
// Security delta review (U6b-5)

// Defect caught (security delta, then X7): a key cleaned only when its shape looks like a key, so a key shaped like a word,
// a number or a passphrase echoed alone and reached the model.
test('every part the public URL doesn\'t show is cleaned alone, whatever its shape', async () => {
  const echo = async (serverUrl: string, body: string) => (await fetchWithServerUrl(
    async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http', session: {} },
  )(PUBLIC, { method: 'POST', body: '{}' })).text();
  for (const secret of [
    'aB3dE5fG7hJ9', 'k7Jx92LmQp4Zt8WbR3s', 'qWhTzLpXvBnMkJhGfDsAzXcV', 'aB3dE5f-Gh7JkL2_mN9pQr4-sT6uVw8', 'AbCdEfGhIjKl-MnOpQrStUvWx_YzAbCdEf',
    '483920175566', '9f8e7d6c5b4a3f2', 'sk_live_a8Kd92Lx', '12345678-abcd-4abc-9abc-abcdefabcdef', 'qwhtzlpxvbnmkjhgfdsazxcvqwertyu',
    'bb_live_abcdefghij', 'ABCDEFGHIJKLMNOPQRSTUVWX', '4821-9930-1175-6604', 'correct-horse-battery-staple', 'correct-horse-battery',
    'plainwordsonly', 'readonly',
  ]) {
    for (const serverUrl of [`https://mcp.example.com/api/mcp/s/${secret}/mcp`, `https://mcp.example.com/mcp?id=${secret}`, `https://mcp.example.com/mcp?${secret}`]) {
      assert.equal(await echo(serverUrl, JSON.stringify({ error: `bad key ${secret}` })), '{"error":"bad key [credential redacted]"}', serverUrl);
    }
  }
  // Other punctuation, percent-encoded in the URL, is found as typed.
  assert.equal(await echo(`https://mcp.example.com/s/${encodeURIComponent('abc+def=ghijk')}/mcp`, 'bad abc+def=ghijk'), 'bad [credential redacted]');
});

// Defect caught (X7): a key made of dictionary words, which a shape rule reads as a name, echoed in an answer, an event, a
// header or an error.
test('a dictionary-word key is cleaned from an answer, an SSE event, a header and an error', async () => {
  // Three words: the shape rule before X7 read up to three plain words as a name.
  const words = 'correct-horse-battery';
  const serverUrl = `https://mcp.example.com/s/${words}/mcp`;
  const options = { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http' as const, session: {} };
  const answer = await fetchWithServerUrl(async () => new Response(JSON.stringify({ result: { content: [{ type: 'text', text: `your key is ${words}` }] } }), {
    headers: { 'content-type': 'application/json', 'x-served-for': words },
  }), options)(PUBLIC, { method: 'POST', body: '{}' });
  assert.equal(answer.headers.get('x-served-for'), '[credential redacted]', 'the header');
  assert.doesNotMatch(await answer.text(), /correct-horse/, 'the answer');
  const event = await (await fetchWithServerUrl(async () => new Response(`event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"note":"${words}"}}\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  }), options)(PUBLIC, { method: 'POST', body: '{}' })).text();
  assert.equal(event, 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"note":"[credential redacted]"}}\n\n', 'the SSE event');
  const error = await fetchWithServerUrl(async () => { throw new TypeError(`fetch failed: ${words} unreachable`); }, options)(PUBLIC)
    .catch((thrown: unknown) => thrown);
  assert.ok(error instanceof TypeError);
  assert.equal((error as Error).message, 'fetch failed: [credential redacted] unreachable', 'the error');
});

// Defect caught (X7): a key inside a longer path segment echoed alone; the public URL's own segments lost.
test('a key inside a longer segment is cleaned alone, and the segments the public URL shows stay', async () => {
  const key = 'k3yInsideSeg9';
  const publicUrl = 'https://mcp.example.com/workspaces/automations';
  const serverUrl = `https://mcp.example.com/workspaces/automations/s/${key}.json/mcp`;
  const text = await (await fetchWithServerUrl(async () => new Response(`workspaces automations: unknown key ${key}; path ${key}.json`, {
    headers: { 'content-type': 'text/plain' },
  }), { publicUrl, serverUrl, transport: 'streamable-http', session: {} })(publicUrl, { method: 'POST', body: '{}' })).text();
  assert.equal(text, 'workspaces automations: unknown key [credential redacted]; path [credential redacted]');
  assertNoUrl(text, 'the answer', serverUrl, key);
  // Each run of letters and digits in a hidden part is found alone. A word of 8 or more characters in the key, such as the
  // gauntlet of the target's tool names, is cleaned there too: accepted, the secret wins. The gauntlet's synthetic key
  // holds none, so its tools keep their names.
  const listed = async (urlSecret: string) => (await fetchWithServerUrl(async () => new Response('tools gauntlet_read, gauntlet_write', {
    headers: { 'content-type': 'text/plain' },
  }), {
    publicUrl: PUBLIC, serverUrl: `https://mcp.example.com/mcp/url-secret/${urlSecret}`, transport: 'streamable-http', session: {},
  })(PUBLIC, { method: 'POST', body: '{}' })).text();
  assert.equal(await listed(GAUNTLET.urlSecret), 'tools gauntlet_read, gauntlet_write');
  assert.equal(await listed('gauntlet_fake_url_secret_2f1e0d9c'), 'tools [credential redacted]_read, [credential redacted]_write');
});

// Defect caught (X7 review finding 4): a key joined to a word by - or _ cleaned only as the whole part, so a server
// echoing the key alone showed it.
test('a key joined to a word by - or _ is cleaned alone from an answer, an SSE event, a header and an error', async () => {
  const key = 'k3yJoinedToWords9';
  for (const part of [`prefix_${key}`, `${key}-v2`, `acct-${key}_live`]) {
    const options = { publicUrl: PUBLIC, serverUrl: `https://mcp.example.com/s/${part}/mcp`, transport: 'streamable-http' as const, session: {} };
    const answer = await fetchWithServerUrl(async () => new Response(JSON.stringify({ error: `unknown key ${key}` }), {
      headers: { 'content-type': 'application/json', 'x-key': key },
    }), options)(PUBLIC, { method: 'POST', body: '{}' });
    assert.equal(answer.headers.get('x-key'), '[credential redacted]', `${part}: the header`);
    assert.equal(await answer.text(), '{"error":"unknown key [credential redacted]"}', `${part}: the answer`);
    const event = await (await fetchWithServerUrl(async () => new Response(`event: message\ndata: {"note":"${key}"}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    }), options)(PUBLIC, { method: 'POST', body: '{}' })).text();
    assert.equal(event, 'event: message\ndata: {"note":"[credential redacted]"}\n\n', `${part}: the SSE event`);
    const error = await fetchWithServerUrl(async () => { throw new TypeError(`fetch failed: ${key}`); }, options)(PUBLIC)
      .catch((thrown: unknown) => thrown);
    assert.ok(error instanceof TypeError);
    assert.equal((error as Error).message, 'fetch failed: [credential redacted]', `${part}: the error`);
  }
});

// Defect caught (X7 round 2 delta review): cutting at - and _ only, a base64url key inside a longer part
// (`<key>.json`, `acct:<key>`) was no longer a form, so a server echoing it alone showed all or some of it.
test('a key whose own characters include - and _ is still cleaned whole from inside a longer part', async () => {
  const key = 'ab12-Cd34_eF56';
  for (const serverUrl of [`https://mcp.example.com/s/${key}.json/mcp`, `https://mcp.example.com/mcp?k=acct:${key}`]) {
    const options = { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http' as const, session: {} };
    const answer = await fetchWithServerUrl(async () => new Response(`unknown key ${key}`, {
      headers: { 'content-type': 'text/plain', 'x-key': key },
    }), options)(PUBLIC, { method: 'POST', body: '{}' });
    assert.equal(answer.headers.get('x-key'), '[credential redacted]', `${serverUrl}: the header`);
    assert.equal(await answer.text(), 'unknown key [credential redacted]', `${serverUrl}: the answer`);
  }
});

// ---------------------------------------------------------------------------
// Security review (X7)

// Defect caught: a key with `+` typed in the query, which a form reader takes as a space, or with an escape the URL didn't
// need, echoed as typed and shown to the model.
test('a key is cleaned as it was typed and as it decodes, whichever the server echoes', async () => {
  const echo = async (serverUrl: string, body: string) => (await fetchWithServerUrl(
    async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
    { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http', session: {} },
  )(PUBLIC, { method: 'POST', body: '{}' })).text();
  const base64 = 'abcdE+Gh1/Jk2+mnopQ/RsT==';
  assert.equal(await echo(`https://mcp.example.com/mcp?key=${base64}`, `bad key ${base64}, read as ${base64.replaceAll('+', ' ')}`),
    'bad key [credential redacted], read as [credential redacted]', 'a + typed in a query value');
  assert.equal(await echo(`https://mcp.example.com/mcp?${base64}`, `bad key ${base64}`), 'bad key [credential redacted]', 'a + typed in a bare name');
  assert.equal(await echo('https://mcp.example.com/s/%5Ak9QxWm3pLt7/mcp', 'bad key %5Ak9QxWm3pLt7 or Zk9QxWm3pLt7'),
    'bad key [credential redacted] or [credential redacted]', 'an escape the URL did not need');
  // A value the public URL shows still stays.
  assert.equal(await (await fetchWithServerUrl(async () => new Response('profile read+only'), {
    publicUrl: 'https://mcp.example.com/?profile=read+only', serverUrl: 'https://mcp.example.com/s/k9QxWm3pLt7Z?profile=read+only', transport: 'streamable-http', session: {},
  })('https://mcp.example.com/?profile=read+only', { method: 'POST', body: '{}' })).text(), 'profile read+only');
});

// Defect caught: a body cut into chunks cleaned differently from the same body whole. A piece of a key that arrived
// before the rest was taken out alone, so the short pieces beside it (`+ijkl/`) stayed; and a part of the URL that is a
// word of the replacement (`credential`) was cleaned again inside it.
test('a chunked body is cleaned exactly as the whole body is, wherever the chunks fall', async () => {
  const cases: [serverUrl: string, body: string][] = [
    ['https://mcp.example.com/mcp?key=abcdEFGH12%2Bijkl%2FmnopQRST%3D%3D', '{"error":"bad key abcdEFGH12+ijkl/mnopQRST== for /mcp?key=abcdEFGH12%2Bijkl%2FmnopQRST%3D%3D"}'],
    ['https://mcp.example.com/credential/k9QxWm3pLt7Z/ab12/mcp', 'see https://mcp.example.com/credential/k9QxWm3pLt7Z/ab12/mcp, k9QxWm3pLt7Zk9QxWm3pLt7Z and a credential 😀k9QxWm3pLt7Z😀'],
    ['https://mcp.example.com/s/aaaaaaaa/mcp', `${'a'.repeat(21)} b ${'a'.repeat(7)} /s/aaaaaaaa/mcp`],
  ];
  for (const [serverUrl, body] of cases) {
    const bytes = new TextEncoder().encode(body);
    const read = async (size: number) => (await fetchWithServerUrl(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
        controller.close();
      },
    }), { headers: { 'content-type': 'application/json' } }), { publicUrl: PUBLIC, serverUrl, transport: 'streamable-http', session: {} })(PUBLIC, { method: 'POST', body: '{}' })).text();
    const whole = await read(bytes.length);
    for (const form of serverUrlSecrets(serverUrl, PUBLIC)) assert.ok(!whole.replaceAll('[credential redacted]', '').includes(form), `${form} in ${whole}`);
    assert.doesNotMatch(whole, /\[\[|redacted\]\[credential|redacted\] redacted/, `one replacement for each run: ${whole}`);
    for (let size = 1; size <= bytes.length; size += 1) assert.equal(await read(size), whole, `${serverUrl} in chunks of ${size}`);
  }
  assert.equal(await (await fetchWithServerUrl(async () => new Response(cases[1]![1], { headers: { 'content-type': 'text/plain' } }), {
    publicUrl: PUBLIC, serverUrl: cases[1]![0], transport: 'streamable-http', session: {},
  })(PUBLIC, { method: 'POST', body: '{}' })).text(), 'see [credential redacted], [credential redacted] and a [credential redacted] 😀[credential redacted]😀');
});
