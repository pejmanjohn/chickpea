import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import { buildConnectionAccess } from '../src/connections/access.ts';
import { checkConnection } from '../src/connections/connection-check.ts';
import {
  basicCredentialSecrets,
  basicFieldsProblem,
  composeBasicCredential,
  keyFieldsOf,
} from '../src/connections/key-sending.ts';
import { redactConnectionText } from '../src/connections/response.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, NEXT_ONLY_NAMES, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { createFixtureAgent, createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * U6b-2: HTTP Basic auth. Each door takes a username and a password or token
 * as two fields, and Chickpea composes the one value the Authorization header
 * sends after "Basic ". The legacy fields say Basic, so nothing new is
 * stored: the slot holds only the composed value.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const AGENT = 'agent_tickets';
const HOST = 'tickets.example.com';
const USER = 'ana@example.com';
const TOKEN = 'tickets-token-first-0123456789';
const NEXT_TOKEN = 'tickets-token-second-9876543210';
const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;

/** A Basic API whose identity read takes any of `accepted`, and answers everything else 401. */
function ticketsApi(accepted: ReadonlyArray<readonly [string, string]>) {
  return (request: StubbedRequest): Response => {
    if (new URL(request.url).pathname !== '/rest/api/3/myself') return Response.json({ message: 'No route' }, { status: 404 });
    return accepted.some(([username, password]) => request.headers.get('authorization') === basic(username, password))
      ? Response.json({ emailAddress: USER })
      : Response.json({ message: 'Unauthorized' }, { status: 401, headers: { 'www-authenticate': 'Basic realm="tickets"' } });
  };
}

async function harness(t: TestContext, suffix: string) {
  const f = await createManagementAdapterFixture(suffix);
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, { editPolicy: 'all_workspace_members' });
  const workspaceId = f.owner.binding.slackTeamId;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const principal: AuthPrincipal = {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: 'owner',
    authenticatorKind: 'better_auth',
    credentialId: `session:${f.owner.membership.id}`,
    correlationId: 'basic-auth',
    machine: false,
  };
  const as = (surface: McpSurface): Call => {
    const mcpPrincipal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner',
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      role: 'owner',
      clientId: `client_${suffix}`,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal: mcpPrincipal, service: f.service, baseUrl: 'https://chickpea.example.test', surface }),
      { legacy: 'stateless' },
    );
    return async (name, args = {}) => {
      const response = await handler.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }));
      const body = await response.text();
      const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
      return (JSON.parse(json) as { result: ToolResult }).result;
    };
  };
  const call = as('next');
  const version = async () => structured(await call('get_agent', { agentId: AGENT })).version as string;
  const account = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ label }) => label === 'Tickets')!;
  const connectionId = async () => structured(await call('get_agent', { agentId: AGENT })).connections[0].connectionId as string;
  const storedKey = async () => f.settings.getSetting(connectionAccountSecretSettingKey((await account()).secretRefId));
  /** Claims a setup link as the person's browser does: the page it shows, and a submit of its form. */
  const openSetup = async (setup: { url: string; setupToken: string }) => {
    const issued = (await f.management.getSetup(setup.setupToken))!;
    const app = createManagementSetupRoutes({
      management: f.management, config: f.config, settings: f.settings, identity: f.identity,
      now: () => issued.createdAt,
      authenticatePrincipal: async () => principal,
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      connectionCheck: { cloudflare: true },
    });
    const claimed = await app.request(`http://localhost/setup/${setup.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(setup.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const cookie = claimed.headers.get('set-cookie')!;
    return {
      page: async () => (await app.request(`http://localhost/setup/${setup.setupToken}`, { headers: { cookie } })).text(),
      submit: async (fields: Record<string, string>): Promise<Response> => app.request(`http://localhost/setup/${setup.setupToken}/complete`, {
        method: 'POST',
        headers: { origin: 'http://localhost', cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      }),
    };
  };
  /** The Tickets API connected with keyFormat basic, its link opened. */
  const connectTickets = async () => {
    const added = structured(await call('connect_service', {
      agentId: AGENT,
      custom: { kind: 'api', name: 'Tickets', hosts: [HOST], pathPrefixes: ['/rest/api/3'], keyFormat: 'basic' },
      checkPath: '/rest/api/3/myself',
      version: await version(),
      idempotencyKey: 'tickets',
    }));
    assert.equal(added.status, 'needs_setup', JSON.stringify(added));
    assert.match(added.summary, /Open the link to add its username and password or token\./);
    return openSetup(added.setup);
  };
  /** A Replace key link for the connected Tickets API. */
  const replaceTickets = async () => {
    const reconnect = structured(await call('reconnect_service', { agentId: AGENT, connectionId: await connectionId() }));
    assert.equal(reconnect.status, 'needs_setup', JSON.stringify(reconnect));
    return openSetup(reconnect.setup);
  };
  return { f, call, as, version, account, connectionId, storedKey, connectTickets, replaceTickets };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

function refusal(result: ToolResult): Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.error?.code, 'invalid_input', JSON.stringify(result));
  return result.structuredContent!.error!;
}

/** The setup page's error line. */
function errorLine(html: string): string | undefined {
  return /<p class="error">([^<]*)<\/p>/.exec(html)?.[1]?.replaceAll('&#39;', '\'');
}

test('Basic credentials are base64 of UTF-8 username:password, as RFC 7617 encodes them', () => {
  assert.equal(composeBasicCredential({ username: 'Aladdin', password: 'open sesame' }), 'QWxhZGRpbjpvcGVuIHNlc2FtZQ==');
  assert.equal(composeBasicCredential({ username: 'test', password: '123£' }), 'dGVzdDoxMjPCow==');
  assert.equal(composeBasicCredential({ username: 'key_as_username', password: '' }), btoa('key_as_username:'), 'a key as the username has an empty password');
  assert.deepEqual(keyFieldsOf({ allowedHosts: [HOST], pathPrefixes: [], headerName: 'authorization', headerValuePrefix: 'Basic ' }), [
    { id: 'username', label: 'Username' },
    { id: 'password', label: 'Password or token', optional: true },
  ]);
});

// Defect caught: a value the person encoded by hand encoded again, a colon that moves the password, or a key refused as "encoded".
test('a username Basic cannot send, or one already encoded, is refused with the field to fix', () => {
  const encoded = btoa(`${USER}:${TOKEN}`);
  const cases: Array<[string, string, string | undefined]> = [
    ['', TOKEN, 'username'],
    [`${USER}:${TOKEN}`, '', 'username'],
    [`${USER}\n`, TOKEN, 'username'],
    [USER, `${TOKEN}\r\nX-Other: 1`, 'password'],
    [encoded, '', 'username'],
    [`Basic ${encoded}`, '', 'username'],
    [encoded, TOKEN, undefined],
    [USER, TOKEN, undefined],
    // Keys a service takes as the username: never mistaken for an encoded pair.
    ['tk_51H8abcdefghijklmnopqrstuvwxyz0123', '', undefined],
    ['dGhpc2lzYXJhbmRvbWtleXdpdGhub2NvbG9u', '', undefined],
    [btoa(String.fromCharCode(0, 1, 2, 58, 200, 201, 202, 203, 204)), '', undefined],
  ];
  for (const [username, password, field] of cases) {
    assert.equal(basicFieldsProblem({ username, password })?.field, field, JSON.stringify([username, password]));
  }
  assert.match(basicFieldsProblem({ username: encoded, password: '' })!.message, /already encoded together.*Chickpea encodes them/);
  assert.match(basicFieldsProblem({ username: `${USER}:x`, password: '' })!.message, /can't contain a colon/);
});

// Defect caught: a password a service echoes reaching the model, or an account's own username redacted out of every answer.
test('redaction removes the password of Basic credentials in each form, or the key used as the username', async () => {
  // Percent-encoded with either case of hex, form-encoded, and inside a JSON string with its slash escaped (secretForms).
  assert.deepEqual(basicCredentialSecrets(composeBasicCredential({ username: USER, password: 'p@ss word+1/2' })),
    ['p@ss word+1/2', 'p%40ss%20word%2B1%2F2', 'p%40ss+word%2B1%2F2', 'p%40ss%20word%2b1%2f2', 'p%40ss+word%2b1%2f2', 'p@ss word+1\\/2']);
  assert.deepEqual(basicCredentialSecrets(composeBasicCredential({ username: 'tk_0123456789abcdef', password: '' })), ['tk_0123456789abcdef']);
  assert.deepEqual(basicCredentialSecrets('not base64!'), []);
  // Freshdesk takes the key as the username and "X" as the password: a placeholder too short to redact leaves the key.
  assert.deepEqual(basicCredentialSecrets(composeBasicCredential({ username: 'fd_0123456789abcdef', password: 'X' })), ['fd_0123456789abcdef', 'X']);
  // The floor's two sides: 7 characters is a placeholder and brings the username; 8 is a password and stands alone.
  assert.ok(basicCredentialSecrets(composeBasicCredential({ username: USER, password: '1234567' })).includes(USER));
  assert.deepEqual(basicCredentialSecrets(composeBasicCredential({ username: USER, password: '12345678' })), ['12345678']);
  // A JSON answer holds a quote or a backslash escaped, and answers are redacted as text before they are parsed.
  assert.deepEqual(basicCredentialSecrets(composeBasicCredential({ username: USER, password: 'pa"ss\\word-long' })),
    ['pa"ss\\word-long', 'pa%22ss%5Cword-long', 'pa%22ss%5cword-long', 'pa\\"ss\\\\word-long']);
  // A pair someone encoded by hand as ISO-8859-1, as curl does.
  assert.deepEqual(basicCredentialSecrets(btoa(`${USER}:passw\u00f6rd-latin1`)).slice(0, 1), ['passw\u00f6rd-latin1']);

  const access = buildConnectionAccess([{
    policy: { id: 'tickets', displayName: 'Tickets', headerName: 'Authorization' },
    connectors: [{
      allowedHosts: [HOST], pathPrefixes: ['/rest/api/3'], headerName: 'Authorization',
      headerValue: basic(USER, TOKEN), allowedMethods: ['GET'],
    }],
  }], { cloudflare: true, timeoutMs: 1_000 });
  const { secrets } = (await access.fetchFor('tickets'))!;
  const echoed = redactConnectionText(JSON.stringify({ user: USER, debug: `token=${TOKEN}` }), secrets);
  assert.ok(!echoed.includes(TOKEN), echoed);
  assert.ok(echoed.includes(USER), 'the account\'s username stays readable');

  const check = await withConnectionNetwork(
    () => Response.json({ message: `Token ${TOKEN} is revoked` }, { status: 401 }),
    () => checkConnection({
      kind: 'api',
      connection: { allowedHosts: [HOST], pathPrefixes: [], headerName: 'Authorization', headerValuePrefix: 'Basic ', allowedMethods: ['GET'] },
      credential: composeBasicCredential({ username: USER, password: TOKEN }),
    }, { cloudflare: true }),
  );
  assert.equal(check.kind, 'key_rejected');
  assert.ok(!JSON.stringify(check).includes(TOKEN), JSON.stringify(check));
});

test('the setup page asks for a username and a password, and sends them composed as HTTP Basic credentials', async (t) => {
  const { call, as, account, storedKey, connectTickets } = await harness(t, 'compose');
  const setup = await connectTickets();
  const page = await setup.page();
  assert.match(page, /<label>Username<input type="text" name="username" required autocomplete="off"><\/label>/);
  assert.match(page, /<label>Password or token<input type="password" name="password" autocomplete="off"><\/label>/);
  assert.match(page, /If the service takes only a key, enter it as the username and leave the password empty\./);
  assert.doesNotMatch(page, /name="credential"/);

  await withConnectionNetwork(ticketsApi([[USER, TOKEN]]), async (requests) => {
    const saved = await setup.submit({ username: ` ${USER} `, password: TOKEN });
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.deepEqual(requests.map(({ url, headers }) => [url, headers.get('authorization')]), [
      [`https://${HOST}/rest/api/3/myself`, basic(USER, TOKEN)],
    ]);
  });
  assert.equal(await storedKey(), composeBasicCredential({ username: USER, password: TOKEN }), 'only the composed value is stored');
  const { policy, lifecycle } = await account();
  assert.equal(lifecycle, 'ready');
  assert.deepEqual(policy.kind === 'api' && [policy.headerName, policy.headerValuePrefix], ['Authorization', 'Basic ']);

  const custom = structured(await call('get_agent', { agentId: AGENT })).connections[0].custom;
  assert.deepEqual([custom.headerName, custom.headerValuePrefix, custom.keyFormat], ['Authorization', 'Basic ', 'basic']);
  const frozen = structured(await as(FROZEN_MCP_SURFACE)('get_agent', { agentId: AGENT })).connections[0].custom;
  assert.deepEqual([frozen.headerName, 'headerValuePrefix' in frozen, 'keyFormat' in frozen], ['Authorization', false, false]);
});

test('a key the service takes as the username works with the password left empty', async (t) => {
  const { storedKey, connectTickets } = await harness(t, 'key-username');
  const setup = await connectTickets();
  const key = 'tk_0123456789abcdef';
  await withConnectionNetwork(ticketsApi([[key, '']]), async () => {
    const saved = await setup.submit({ username: key, password: '' });
    assert.equal(saved.status, 303, await saved.clone().text());
  });
  assert.equal(await storedKey(), btoa(`${key}:`));
});

// Defect caught: a Replace key page with one field for a Basic connection, or a failed pair that drops the working one.
test('Replace key takes both fields again: a pair the service rejects keeps the current key, and a working pair replaces it', async (t) => {
  const { storedKey, connectTickets, replaceTickets } = await harness(t, 'rotate');
  const first = await connectTickets();
  await withConnectionNetwork(ticketsApi([[USER, TOKEN]]), () => first.submit({ username: USER, password: TOKEN }));
  const current = await storedKey();

  const replace = await replaceTickets();
  const page = await replace.page();
  assert.match(page, /<h1>Replace the Tickets key<\/h1>/);
  assert.match(page, /name="username"[^>]*>.*name="password"/s);

  const rejected = await withConnectionNetwork(ticketsApi([[USER, TOKEN], [USER, NEXT_TOKEN]]),
    () => replace.submit({ username: USER, password: 'tickets-token-mistyped-000000' }));
  assert.equal(rejected.status, 422);
  assert.match(errorLine(await rejected.text())!, /Your current key is still in use\.$/);
  assert.equal(await storedKey(), current, 'a rejected pair changes nothing');

  await withConnectionNetwork(ticketsApi([[USER, TOKEN], [USER, NEXT_TOKEN]]), async () => {
    const replaced = await replace.submit({ username: USER, password: NEXT_TOKEN });
    assert.equal(replaced.status, 303, await replaced.clone().text());
  });
  assert.equal(await storedKey(), composeBasicCredential({ username: USER, password: NEXT_TOKEN }));
});

// Defect caught: a pair the person encoded by hand, as Basic connections needed before, encoded twice and sent.
test('an encoded username:password pasted as the username is refused unsent, and the current key is kept', async (t) => {
  const { storedKey, connectTickets, replaceTickets } = await harness(t, 'encoded');
  const first = await connectTickets();
  await withConnectionNetwork(ticketsApi([[USER, TOKEN]]), () => first.submit({ username: USER, password: TOKEN }));
  const current = await storedKey();

  const replace = await replaceTickets();
  for (const username of [btoa(`${USER}:${NEXT_TOKEN}`), `Basic ${btoa(`${USER}:${NEXT_TOKEN}`)}`]) {
    await withConnectionNetwork(ticketsApi([[USER, NEXT_TOKEN]]), async (requests) => {
      const refused = await replace.submit({ username, password: '' });
      assert.equal(refused.status, 422);
      assert.match(errorLine(await refused.text())!, /already encoded together\. Enter the username and the password or token as you got them; Chickpea encodes them\./);
      assert.equal(requests.length, 0, 'nothing is sent');
    });
  }
  const colon = await withConnectionNetwork(ticketsApi([]), () => replace.submit({ username: `${USER}:${NEXT_TOKEN}`, password: '' }));
  assert.match(errorLine(await colon.text())!, /can't contain a colon/);
  assert.equal(await storedKey(), current);

  // The page still takes the pair as it came.
  await withConnectionNetwork(ticketsApi([[USER, TOKEN], [USER, NEXT_TOKEN]]), async () => {
    assert.equal((await replace.submit({ username: USER, password: NEXT_TOKEN })).status, 303);
  });
  assert.equal(await storedKey(), composeBasicCredential({ username: USER, password: NEXT_TOKEN }));
});

test('keyFormat is next only, takes no header or prefix beside it, and is for an API', async (t) => {
  const { call, as, version, account, connectionId } = await harness(t, 'surface');
  assert.ok(NEXT_ONLY_NAMES.includes('keyFormat'));
  const custom = { kind: 'api', name: 'Tickets', hosts: [HOST], pathPrefixes: ['/rest/api/3'], keyFormat: 'basic' };
  const frozen = as(FROZEN_MCP_SURFACE);
  refusal(await frozen('connect_service', { agentId: AGENT, custom, version: await version(), idempotencyKey: 'frozen' }));
  assert.deepEqual(structured(await call('get_agent', { agentId: AGENT })).connections, [], 'the frozen surface added nothing');

  const beside = refusal(await call('connect_service', {
    agentId: AGENT, custom: { ...custom, headerValuePrefix: 'Bearer ' }, version: await version(), idempotencyKey: 'beside',
  }));
  assert.match(beside.nextStep, /keyFormat basic sends Authorization with "Basic " itself, so leave out headerName and headerValuePrefix\./);
  const mcp = refusal(await call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Tickets MCP', url: `https://${HOST}/mcp`, keyFormat: 'basic' }, version: await version(), idempotencyKey: 'mcp',
  }));
  assert.match(mcp.nextStep, /A custom MCP connection has no keyFormat/);

  // A Bearer API switched to Basic on next: the header and prefix it stands for.
  structured(await call('connect_service', {
    agentId: AGENT, custom: { kind: 'api', name: 'Tickets', hosts: [HOST], pathPrefixes: ['/rest/api/3'] }, version: await version(), idempotencyKey: 'bearer',
  }));
  const id = await connectionId();
  refusal(await frozen('update_connection', {
    agentId: AGENT, connectionId: id, version: await version(), changes: { keyFormat: 'basic' }, idempotencyKey: 'frozen-update',
  }));
  structured(await call('update_connection', {
    agentId: AGENT, connectionId: id, version: await version(), changes: { keyFormat: 'basic' }, idempotencyKey: 'update',
  }));
  const { policy } = await account();
  assert.deepEqual(policy.kind === 'api' && [policy.headerName, policy.headerValuePrefix], ['Authorization', 'Basic ']);
  refusal(await call('update_connection', {
    agentId: AGENT, connectionId: id, version: await version(), changes: { keyFormat: 'basic', headerName: 'X-Api-Key' }, idempotencyKey: 'contradiction',
  }));

  // An MCP server takes mcpKeyHeader and mcpKeyPrefix; keyFormat basic is an API's (server_url is an MCP server's, U6b-5).
  structured(await call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Tickets MCP', url: `https://${HOST}/mcp`, auth: 'none' }, version: await version(), idempotencyKey: 'mcp-open',
  }));
  const mcpId = (structured(await call('get_agent', { agentId: AGENT })).connections as Array<{ connectionId: string; name: string }>)
    .find(({ name }) => name === 'Tickets MCP')!.connectionId;
  const onMcp = refusal(await call('update_connection', {
    agentId: AGENT, connectionId: mcpId, version: await version(), changes: { keyFormat: 'basic' }, idempotencyKey: 'mcp-key-format',
  }));
  assert.match(onMcp.message, /is an MCP server, and keyFormat basic is for an API connection/);
});
