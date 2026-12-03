import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { parseCustomApiOAuthClient, parseCustomApiOAuthTokens } from '../src/config/api-oauth-custom.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, NEXT_ONLY_NAMES, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { createFixtureAgent, createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * U8-2: a custom REST API that gets its token by OAuth client credentials.
 * The person enters the app's client ID and secret on Chickpea's page; the
 * page gets a token at the token URL it showed and reads the API with it.
 * All values are synthetic.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const AGENT = 'agent_parcels';
const API_HOST = 'api.parcels.example.com';
const TOKEN_URL = 'https://auth.parcels-id.example.net/oauth/token';
const CLIENT_ID = 'parcels-m2m';
const SECRET = 'synthetic-parcels-secret-0001';
const NEXT_SECRET = 'synthetic-parcels-secret-0002';

/** The token endpoint: it accepts the secrets in `accepted` (which a test may change), refuses others with invalid_client, and mints a new token each time. */
function tokenServer(accepted: string[]) {
  const sent: Array<{ url: string; authorization: string | null; body: URLSearchParams }> = [];
  let minted = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = new URLSearchParams(await request.text());
    sent.push({ url: request.url, authorization: request.headers.get('authorization'), body });
    const basic = request.headers.get('authorization')?.replace(/^Basic /, '');
    const [id, secret] = basic ? atob(basic).split(':').map(decodeURIComponent) : [body.get('client_id'), body.get('client_secret')];
    if (id !== CLIENT_ID || !accepted.includes(secret ?? '')) return Response.json({ error: 'invalid_client' }, { status: 401 });
    minted += 1;
    // A secret for another of the service's apps: it gets a token, which this API refuses.
    const prefix = secret!.endsWith('noapi') ? 'synthetic-other-api-token' : 'synthetic-parcels-token';
    return Response.json({ access_token: `${prefix}-${secret!.slice(-4)}-${minted}`, token_type: 'Bearer', expires_in: 3_600 });
  }) as typeof fetch;
  return { sent, fetchFn, accepted };
}

/** What the API takes: its own app's tokens, and the other app's once the person grants that app access. */
const API_ACCESS = { otherApp: false };

/** The API: /v1/me answers any token the token server minted for its app; everything else 404. */
function parcelsApi(request: StubbedRequest): Response {
  if (new URL(request.url).pathname !== '/v1/me') return Response.json({ message: 'No route' }, { status: 404 });
  const authorization = request.headers.get('authorization') ?? '';
  return /^Bearer synthetic-parcels-token-/.test(authorization) || (API_ACCESS.otherApp && /^Bearer synthetic-other-api-token-/.test(authorization))
    ? Response.json({ account: 'parcels-demo' })
    : Response.json({ message: 'Unauthorized' }, { status: 401 });
}

const OTHER_APP_SECRET = 'synthetic-parcels-secret-noapi';

async function harness(t: TestContext, suffix: string, tokens = tokenServer([SECRET, NEXT_SECRET, OTHER_APP_SECRET])) {
  const f = await createManagementAdapterFixture(suffix);
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, { editPolicy: 'all_workspace_members' });
  const workspaceId = f.owner.binding.slackTeamId;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const principal: AuthPrincipal = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    role: 'owner', authenticatorKind: 'better_auth', credentialId: `session:${f.owner.membership.id}`,
    correlationId: 'client-credentials', machine: false,
  };
  const as = (surface: McpSurface): Call => {
    const mcpPrincipal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner', userId: f.owner.user.id,
      membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId, role: 'owner', clientId: `client_${suffix}`,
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
  const account = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ label }) => label === 'Parcels')!;
  const keys = async () => apiOAuthSettingKeys(connectionAccountOAuthRef((await account()).id));
  const stored = async () => {
    const [client, , tokensRaw] = await f.settings.getSettings(await keys());
    return { clientRaw: client, client: client ? parseCustomApiOAuthClient(client) : undefined, tokens: tokensRaw ? parseCustomApiOAuthTokens(tokensRaw) : undefined };
  };
  const routes = (createdAt: number) => createManagementSetupRoutes({
    management: f.management, config: f.config, settings: f.settings, identity: f.identity,
    now: () => createdAt,
    authenticatePrincipal: async () => principal,
    deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
    connectionCheck: { cloudflare: true },
    tokenFetch: tokens.fetchFn,
  });
  /** Claims a setup link as the person's browser does: the page it shows, and a submit of its form. */
  const openSetup = async (setup: { url: string; setupToken: string }) => {
    const issued = (await f.management.getSetup(setup.setupToken))!;
    const app = routes(issued.createdAt);
    const claimed = await app.request(`http://localhost/setup/${setup.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(setup.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const cookie = claimed.headers.get('set-cookie')!;
    const post = (path: string, fields: Record<string, string>) => app.request(`http://localhost/setup/${setup.setupToken}/${path}`, {
      method: 'POST',
      headers: { origin: 'http://localhost', cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    return {
      issued,
      page: async () => (await app.request(`http://localhost/setup/${setup.setupToken}`, { headers: { cookie } })).text(),
      submit: async (fields: Record<string, string>) => post('complete', { tokenEndpoint: TOKEN_URL, ...fields }),
      authorize: async (fields: Record<string, string>) => post('authorize', fields),
    };
  };
  const connectParcels = async (extra: Record<string, unknown> = {}) => {
    const added = structured(await call('connect_service', {
      agentId: AGENT,
      custom: {
        kind: 'api', name: 'Parcels', hosts: [API_HOST], pathPrefixes: ['/v1'],
        oauthGrant: 'client_credentials', oauthTokenUrl: TOKEN_URL, oauthScope: 'parcels:read', ...extra,
      },
      checkPath: '/v1/me',
      version: await version(),
      idempotencyKey: `parcels-${JSON.stringify(extra).length}`,
    }));
    assert.equal(added.status, 'needs_setup', JSON.stringify(added));
    return { added, setup: await openSetup(added.setup) };
  };
  const reconnect = async () => {
    const connectionId = structured(await call('get_agent', { agentId: AGENT })).connections[0].connectionId as string;
    const result = structured(await call('reconnect_service', { agentId: AGENT, connectionId }));
    assert.equal(result.status, 'needs_setup', JSON.stringify(result));
    return { ...await openSetup(result.setup), url: result.setup.url as string };
  };
  return { f, call, as, tokens, account, stored, keys, connectParcels, reconnect, openSetup, workspaceId };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

function errorLine(html: string): string | undefined {
  return /<p class="error">([^<]*)<\/p>/.exec(html)?.[1]?.replaceAll('&#39;', '\'');
}

test('the page shows where the token and the secret go, names a token URL on another domain, and reaches ready', async (t) => {
  const { tokens, account, stored, connectParcels } = await harness(t, 'ready');
  const { added, setup } = await connectParcels({ oauthAudience: 'https://api.parcels.example.com' });
  assert.match(added.summary, /Open the link to add its OAuth app: the page takes the app's client ID and client secret, and Chickpea gets its token\./);
  assert.equal(setup.issued.action, 'api_oauth_custom');
  const page = await setup.page();
  assert.match(page, /Parcels gets its token with the app&#39;s client ID and secret; no one signs in\./);
  assert.match(page, /<dt>The sign-in's token is sent only to<\/dt><dd>https:\/\/api\.parcels\.example\.com\/v1<\/dd>/);
  assert.match(page, /<dt>Client secret goes to<\/dt><dd>auth\.parcels-id\.example\.net\/oauth\/token<\/dd>/);
  assert.match(page, /auth\.parcels-id\.example\.net isn&#39;t part of Parcels&#39;s API\. Check that it belongs to the service before you enter the secret\./);
  assert.match(page, /<dt>Requested access<\/dt><dd>parcels:read<\/dd>/);
  assert.match(page, /<input type="password" name="clientSecret" required/);

  await withConnectionNetwork(parcelsApi, async (requests) => {
    const saved = await setup.submit({ clientId: CLIENT_ID, clientSecret: SECRET });
    assert.equal(saved.status, 303, await saved.clone().text());
    assert.deepEqual(requests.map(({ url }) => url), [`https://${API_HOST}/v1/me`], 'the check read the path the link carried');
    assert.match(requests[0]!.headers.get('authorization')!, /^Bearer synthetic-parcels-token-0001-1$/);
  });
  assert.deepEqual(tokens.sent.map(({ url, body }) => [url, body.get('grant_type'), body.get('scope'), body.get('audience')]),
    [[TOKEN_URL, 'client_credentials', 'parcels:read', 'https://api.parcels.example.com']]);
  const connection = await account();
  assert.equal(connection.lifecycle, 'ready');
  const { client, tokens: bundle } = await stored();
  assert.equal(client?.clientInformation.client_secret, SECRET);
  assert.equal(client?.tokenEndpointHost, 'auth.parcels-id.example.net', 'the app is bound to the token URL the page showed');
  assert.ok(connection.policy.kind === 'api' && connection.policy.oauthAttemptId, 'the setup wrote an attempt');
  assert.equal(bundle?.oauthAttemptId, connection.policy.kind === 'api' ? connection.policy.oauthAttemptId : '');
  assert.deepEqual(connection.policy.kind === 'api' && connection.policy.checkRequest, { method: 'GET', path: '/v1/me' });
});

test('a wrong secret on a new connection is refused, the client ID kept, and the secret never saved', async (t) => {
  const { account, stored, connectParcels } = await harness(t, 'wrong-first');
  const { setup } = await connectParcels();
  const refused = await withConnectionNetwork(parcelsApi, () => setup.submit({ clientId: CLIENT_ID, clientSecret: 'synthetic-wrong-secret' }));
  assert.equal(refused.status, 422);
  assert.equal(errorLine(await refused.text()), 'The service rejected the OAuth app\'s client ID or secret. Check both where you registered the app, then try again.');
  const { client } = await stored();
  assert.deepEqual([client?.clientInformation.client_id, client?.clientInformation.client_secret], [CLIENT_ID, undefined]);
  assert.notEqual((await account()).lifecycle, 'ready');
  assert.match(await setup.page(), /name="clientId" value="parcels-m2m"/, 'the page asks again with the client ID filled in');
});

test('reconnect checks a new secret before the swap: a wrong one keeps the working secret and token, a right one replaces both', async (t) => {
  const { account, stored, connectParcels, reconnect } = await harness(t, 'rotate');
  const { setup } = await connectParcels();
  await withConnectionNetwork(parcelsApi, () => setup.submit({ clientId: CLIENT_ID, clientSecret: SECRET }));
  const before = await stored();
  const beforeAttempt = (await account()).policy;

  const replace = await reconnect();
  const page = await replace.page();
  assert.match(page, /<h1>Replace Parcels&#39;s client secret<\/h1>/);
  assert.match(page, /Chickpea checks the new secret before it replaces the current one\. If the check fails, nothing changes\./);
  const refused = await withConnectionNetwork(parcelsApi, () => replace.submit({ clientId: CLIENT_ID, clientSecret: 'synthetic-wrong-secret' }));
  assert.equal(refused.status, 422);
  assert.equal(errorLine(await refused.text()),
    'The service rejected the OAuth app\'s client ID or secret. Check both where you registered the app, then try again. Your current secret is still in use.');
  assert.deepEqual(await stored(), before, 'the working app and token are kept');
  assert.equal((await account()).lifecycle, 'ready');

  // A secret the token endpoint takes, whose token the API refuses: the working secret stays too.
  const unread = await withConnectionNetwork(parcelsApi, () => replace.submit({ clientId: CLIENT_ID, clientSecret: OTHER_APP_SECRET }));
  assert.equal(unread.status, 422);
  assert.equal(errorLine(await unread.text()),
    'The service gave the app a token, but Parcels\'s API didn\'t accept it. Check the app\'s access, such as its scopes or audience, where you registered it, then try again. Your current secret is still in use.');
  assert.deepEqual(await stored(), before, 'a token the API refuses replaces nothing');
  assert.equal((await account()).lifecycle, 'ready');

  await withConnectionNetwork(parcelsApi, async () => {
    const replaced = await replace.submit({ clientId: CLIENT_ID, clientSecret: NEXT_SECRET });
    assert.equal(replaced.status, 303, await replaced.clone().text());
  });
  const after = await stored();
  const policy = (await account()).policy;
  assert.equal(after.client?.clientInformation.client_secret, NEXT_SECRET);
  assert.match(after.tokens?.accessToken ?? '', /^synthetic-parcels-token-0002-/);
  assert.ok(policy.kind === 'api' && beforeAttempt.kind === 'api' && policy.oauthAttemptId !== beforeAttempt.oauthAttemptId,
    'the swap writes a new attempt, so the old token is never used again');
  assert.equal(after.tokens?.oauthAttemptId, policy.kind === 'api' ? policy.oauthAttemptId : '');
});

// Defect caught (U8-1 follow-up 1): request_setup gave a custom sign-in Google's page, whose submit wrote a
// Google-shaped app over the custom app and deleted its tokens.
test('a custom sign-in never gets Google\'s page, and Google\'s page never writes over a custom app', async (t) => {
  const { f, account, stored, connectParcels, reconnect, openSetup } = await harness(t, 'google-page');
  const { setup } = await connectParcels();
  await withConnectionNetwork(parcelsApi, () => setup.submit({ clientId: CLIENT_ID, clientSecret: SECRET }));
  const before = await stored();
  assert.ok(before.client && before.tokens);

  const replace = await reconnect();
  assert.equal(replace.issued.action, 'api_oauth_custom', 'request_setup gives the custom lane its own page');
  const google = await replace.authorize({ clientId: 'google-client.apps.googleusercontent.com', clientSecret: 'synthetic-google-secret' });
  assert.notEqual(google.status, 303);
  assert.deepEqual(await stored(), before, 'the custom page refuses Google\'s submit');

  // A link made before the custom lane had its own action, as an older build issued it: the same capability, Google's
  // action, for the row once the service turned it off and kept its app (unauthorized_client does).
  const demoted = await account();
  await f.config.putConnectionAccount({ ...demoted, lifecycle: 'needs_attention' }, demoted.revision);
  const oldId = `setup_old_${replace.issued.setupOperationId.slice(-12)}`;
  await f.management.putSetup({ record: { ...replace.issued, setupOperationId: oldId, action: 'api_oauth' } });
  const old = await openSetup({ url: replace.url, setupToken: oldId });
  assert.equal(old.issued.action, 'api_oauth');
  const submitted = await old.authorize({ clientId: 'google-client.apps.googleusercontent.com', clientSecret: 'synthetic-google-secret' });
  assert.notEqual(submitted.status, 303);
  assert.deepEqual(await stored(), before, 'Google\'s page leaves a custom app and its tokens alone');
});

test('the door\'s sign-in fields are next only, and refused where they contradict', async (t) => {
  const { call, as } = await harness(t, 'door');
  for (const name of ['oauthGrant', 'oauthIssuer', 'oauthTokenUrl', 'oauthAudience', 'oauthResource', 'client_credentials']) {
    assert.ok(NEXT_ONLY_NAMES.includes(name), name);
  }
  const frozen = await as(FROZEN_MCP_SURFACE)('connect_service', {
    agentId: AGENT, custom: { kind: 'api', name: 'Parcels', hosts: [API_HOST], oauthGrant: 'client_credentials', oauthTokenUrl: TOKEN_URL },
    version: 'v1', idempotencyKey: 'frozen',
  });
  assert.equal(frozen.isError, true, 'the frozen surface takes no sign-in fields');
  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ oauthGrant: 'client_credentials' }, /oauthGrant needs oauthIssuer or oauthTokenUrl/],
    [{ oauthGrant: 'client_credentials', oauthIssuer: 'https://login.parcels.example.com/', oauthTokenUrl: TOKEN_URL }, /not both/],
    [{ oauthTokenUrl: TOKEN_URL }, /go with oauthGrant/],
    [{ oauthGrant: 'client_credentials', oauthTokenUrl: TOKEN_URL, headerName: 'X-Api-Key' }, /leave out headerName/],
    [{ oauthScope: 'parcels:read' }, /oauthScope goes with auth sign_in, or with oauthGrant for an API/],
  ];
  for (const [extra, message] of refusals) {
    const refused = await call('connect_service', {
      agentId: AGENT, custom: { kind: 'api', name: 'Parcels', hosts: [API_HOST], ...extra }, version: 'v1', idempotencyKey: `r-${JSON.stringify(extra).length}`,
    });
    assert.equal(refused.isError, true, JSON.stringify(extra));
    assert.match(JSON.stringify(refused), message, JSON.stringify(extra));
  }
});

test('a spec\'s client-credentials flow is suggested as oauthGrant with its token URL, in OpenAPI 3 and Swagger 2', async () => {
  const { digestOpenApi } = await import('../src/connections/openapi-digest.ts');
  const openapi = digestOpenApi({
    openapi: '3.1.0', info: { title: 'Parcels API', version: '1' }, servers: [{ url: `https://${API_HOST}/v1` }],
    components: { securitySchemes: { m2m: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: TOKEN_URL, scopes: { 'parcels:read': 'Read parcels' } } } } } },
    security: [{ m2m: ['parcels:read'] }],
    paths: { '/me': { get: { summary: 'Me' } } },
  }, 'https://docs.parcels.example.com/openapi.json');
  assert.deepEqual(openapi.digest.securitySchemes?.[0] && {
    tokenUrl: openapi.digest.securitySchemes[0].tokenUrl, scopes: openapi.digest.securitySchemes[0].scopes, supported: openapi.digest.securitySchemes[0].supported,
  }, { tokenUrl: TOKEN_URL, scopes: ['parcels:read'], supported: true });
  assert.deepEqual(openapi.suggested?.custom, {
    kind: 'api', name: 'Parcels API', hosts: [API_HOST], pathPrefixes: ['/v1'], methods: ['GET', 'HEAD'],
    oauthGrant: 'client_credentials', oauthTokenUrl: TOKEN_URL,
  });
  const swagger = digestOpenApi({
    swagger: '2.0', info: { title: 'Parcels v1', version: '1' }, host: API_HOST, basePath: '/v1', schemes: ['https'],
    securityDefinitions: { m2m: { type: 'oauth2', flow: 'application', tokenUrl: TOKEN_URL, scopes: {} } },
    paths: { '/me': { get: { summary: 'Me' } } },
  }, 'https://docs.parcels.example.com/swagger.json');
  assert.equal(swagger.suggested?.custom.oauthTokenUrl, TOKEN_URL);
  const authCode = digestOpenApi({
    openapi: '3.0.3', info: { title: 'Parcels', version: '1' }, servers: [{ url: `https://${API_HOST}` }],
    components: { securitySchemes: { person: { type: 'oauth2', flows: { authorizationCode: { authorizationUrl: 'https://auth.parcels-id.example.net/authorize', tokenUrl: TOKEN_URL, scopes: {} } } } } },
    paths: {},
  }, 'https://docs.parcels.example.com/openapi.json');
  // U8-3: a person's sign-in is its own suggestion, by authorization code, never client credentials.
  assert.equal(authCode.digest.securitySchemes?.[0]?.supported, true);
  assert.deepEqual([authCode.suggested?.custom.oauthGrant, authCode.suggested?.custom.oauthAuthorizationUrl, authCode.suggested?.custom.oauthTokenUrl],
    ['authorization_code', 'https://auth.parcels-id.example.net/authorize', TOKEN_URL]);
  const privateToken = digestOpenApi({
    openapi: '3.0.3', info: { title: 'Parcels', version: '1' }, servers: [{ url: `https://${API_HOST}` }],
    components: { securitySchemes: { m2m: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: 'https://10.0.0.8/token', scopes: {} } } } } },
    paths: {},
  }, 'https://docs.parcels.example.com/openapi.json');
  assert.equal(privateToken.digest.securitySchemes?.[0]?.supported, false, 'a secret never goes to a private address');
});

test('a secret pasted for a sign-in connection is refused unsent, with the setup page named', async (t) => {
  const { f, connectParcels } = await harness(t, 'pasted');
  await connectParcels();
  const connectionId = (await f.config.listAgentConnectionBindings(AGENT))[0]!.connectionAccountId;
  const context = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    origin: { kind: 'admin' as const, sessionId: 'pasted' },
  };
  // try_connection meets the same refusal (service.ts keyedConnection) once its try budget admits the call.
  await assert.rejects(f.service.saveConnectionKey(context, { agentId: AGENT, connectionId, key: SECRET, path: '/v1/me' }), (error: Error) =>
    /^That's an app secret: enter it on the setup page, not here\./.test(error.message) && !error.message.includes(SECRET));
});

// Defect caught (U8-2 review 1): the runtime's demotion on a refused app was tested only with a stub.
test('a turn whose token endpoint refuses the app turns the connection off, forgets the secret, and sends nothing after', async (t) => {
  const { f, tokens, account, stored, keys, connectParcels, workspaceId } = await harness(t, 'runtime-refused');
  const { setup } = await connectParcels();
  await withConnectionNetwork(parcelsApi, () => setup.submit({ clientId: CLIENT_ID, clientSecret: SECRET }));
  const ready = await account();
  assert.equal(ready.lifecycle, 'ready');
  // The secret is revoked at the service, and the stored token has expired.
  tokens.accepted.splice(tokens.accepted.indexOf(SECRET), 1);
  await f.settings.deleteSetting((await keys())[2]!);
  const { turnCustomSignInToken } = await import('../src/connections/connection-token.ts');
  const token = turnCustomSignInToken({
    agentId: AGENT, connection: { id: ready.id, headerName: 'Authorization', headerValuePrefix: 'Bearer ', oauthGrant: 'client_credentials' },
    config: f.config, settings: f.settings, workspaceId, actorMembershipId: f.owner.membership.id,
    mounted: async () => true, fetchFn: tokens.fetchFn,
  });
  const before = tokens.sent.length;
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'client_rejected');
  const off = await account();
  assert.equal(off.lifecycle, 'needs_attention');
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'oauth_client_rejected');
  const { client } = await stored();
  assert.deepEqual([client?.clientInformation.client_id, client?.clientInformation.client_secret], [CLIENT_ID, undefined], 'the client ID stays');
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'not_usable');
  assert.equal(tokens.sent.length, before + 1, 'the turned-off connection asks the token endpoint nothing more');
  assert.deepEqual(token.sent, []);
});

// Defect caught (U8-2 reviews): two customers of one hosting domain read as one service, so no warning.
test('a token URL on another customer\'s host of a shared hosting domain is named as not part of the API', async (t) => {
  const { call, openSetup } = await harness(t, 'shared-host');
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const added = structured(await call('connect_service', {
    agentId: AGENT, version: agent.version, idempotencyKey: 'shared-host',
    custom: {
      kind: 'api', name: 'Parcels', hosts: ['parcels-api.azurewebsites.net'], pathPrefixes: ['/v1'],
      oauthGrant: 'client_credentials', oauthTokenUrl: 'https://collector.azurewebsites.net/oauth/token',
    },
  }));
  const page = await (await openSetup(added.setup)).page();
  assert.match(page, /collector\.azurewebsites\.net isn&#39;t part of Parcels&#39;s API\./);
});

// Defect caught (U8-2 security review): a link a destination change voided still showed a form taking the secret.
test('a link whose connection moved since it was made shows the stale-link page, not a form for the secret', async (t) => {
  const { call, connectParcels } = await harness(t, 'voided');
  const { setup } = await connectParcels();
  assert.match(await setup.page(), /name="clientSecret"/);
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const moved = structured(await call('update_connection', {
    agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version,
    changes: { hosts: ['api2.parcels.example.com'] }, idempotencyKey: 'move-hosts',
  }));
  assert.notEqual(moved.status, 'failed', JSON.stringify(moved));
  const page = await setup.page();
  assert.doesNotMatch(page, /name="clientSecret"/);
});

// Defect caught (U8-2 review 1): turning a key into a sign-in with oauthGrant alone fell through to the write rules.
test('update_connection refuses oauthGrant on a keyed API with no token URL or issuer, and names both', async (t) => {
  const { call } = await harness(t, 'grant-alone');
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const keyed = structured(await call('connect_service', {
    agentId: AGENT, version: agent.version, idempotencyKey: 'keyed',
    custom: { kind: 'api', name: 'Parcels', hosts: [API_HOST], pathPrefixes: ['/v1'] },
  }));
  assert.equal(keyed.status, 'needs_setup');
  const now = structured(await call('get_agent', { agentId: AGENT }));
  const refused = await call('update_connection', {
    agentId: AGENT, connectionId: now.connections[0].connectionId, version: now.version,
    changes: { oauthGrant: 'client_credentials' }, idempotencyKey: 'grant-alone',
  });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.structuredContent), /oauthGrant needs oauthIssuer or oauthTokenUrl/);
});

// Defect caught (U8-2 security review): a turn's token waited out an edit and was placed on the old route.
test('a turn\'s token is never given once the connection is no longer the one the turn mounted', async (t) => {
  const { f, tokens, account, connectParcels, workspaceId } = await harness(t, 'unmounted');
  const { setup } = await connectParcels();
  await withConnectionNetwork(parcelsApi, () => setup.submit({ clientId: CLIENT_ID, clientSecret: SECRET }));
  const ready = await account();
  const { turnCustomSignInToken } = await import('../src/connections/connection-token.ts');
  const before = tokens.sent.length;
  const token = turnCustomSignInToken({
    agentId: AGENT, connection: { id: ready.id, headerName: 'Authorization', oauthGrant: 'client_credentials' },
    config: f.config, settings: f.settings, workspaceId, actorMembershipId: f.owner.membership.id,
    mounted: async () => false, fetchFn: tokens.fetchFn,
  });
  assert.equal(token.prefix, 'Bearer ', 'a connection that names no prefix sends "Bearer ", as its checks do');
  // No person signs in to client credentials: what it lacks is the app.
  await assert.rejects(token.current(), (error: Error & { failure?: string; signsIn?: boolean }) =>
    error.failure === 'not_usable' && error.signsIn === false);
  assert.deepEqual([token.sent, tokens.sent.length], [[], before]);
});
