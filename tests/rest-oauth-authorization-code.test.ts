import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import {
  CustomApiTokenError,
  parseCustomApiOAuthClient,
  parseCustomApiOAuthTokens,
  resolveCustomApiAccessToken,
} from '../src/config/api-oauth-custom.ts';
import { apiOAuthSettingKeys, completeApiOAuthAuthorization, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { runOAuthKeepAliveSweep } from '../src/connections/oauth-keepalive.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { createFixtureAgent, createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * U8-3: a custom REST API a person signs in to with their own OAuth app
 * (the authorization code grant). The page takes the app, the person signs
 * in at the service, and the service returns to Chickpea's fixed
 * /oauth/api/callback. All values are synthetic.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};

const AGENT = 'agent_ledger';
const API_HOST = 'api.ledger.example.com';
const AUTHORIZE_URL = 'https://auth.ledger.example.com/oauth/authorize';
const TOKEN_URL = 'https://auth.ledger.example.com/oauth/token';
const ISSUER = 'https://id.ledger.example.com';
const CLIENT_ID = 'ledger-web';
const SECRET = 'synthetic-ledger-secret-0001';
const CODE = 'synthetic-ledger-code';
const CALLBACK = 'http://localhost/oauth/api/callback';

interface ServerOptions {
  /** Whether a token response carries a refresh token. */
  refresh?: boolean;
  /** The token lifetime it gives; null gives none. */
  expiresIn?: number | null;
  /** The app has no secret; PKCE alone protects its code. */
  publicClient?: boolean;
  /** false: a refresh answers without a new refresh token (RFC 6749 §6), so the old one stays good. */
  rotatesRefreshToken?: boolean;
  /** Refuses a wrong secret as GitHub does: 200 with an OAuth error in place of a token. */
  refusesWith200?: boolean;
  /** The issuer's metadata says its token endpoint takes the secret only in the form body, and it answers Basic with invalid_request. */
  postOnly?: boolean;
  /** Refuses a refresh token as GitHub does: 200 with bad_refresh_token. */
  refreshRefusedWith200?: boolean;
}

/**
 * The service's authorization server: issuer metadata that promises `iss`
 * on every response, and a token endpoint for both grants that mints a new
 * token each time. A test may refuse refresh tokens, or run a step while a
 * request is in flight.
 */
function authServer(options: ServerOptions = {}) {
  const {
    refresh = true, expiresIn = 3_600, publicClient = false, rotatesRefreshToken = true, refusesWith200 = false, postOnly = false,
    refreshRefusedWith200 = false,
  } = options;
  const sent: Array<{ url: string; authorization: string | null; body: URLSearchParams }> = [];
  const control = {
    refreshRefused: false,
    /** A 401 with no body to every token request, as a gateway in front of the endpoint might send. */
    bare401: false,
    duringRefresh: undefined as undefined | (() => Promise<void>),
    duringExchange: undefined as undefined | (() => Promise<void>),
    /** Where the issuer's metadata says tokens come from, when a test moves it. */
    metadataTokenEndpoint: `${ISSUER}/token`,
  };
  let minted = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === 'GET') {
      if (url.host !== new URL(ISSUER).host || !url.pathname.startsWith('/.well-known/')) return Response.json({}, { status: 404 });
      return Response.json({
        issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: control.metadataTokenEndpoint,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
        ...(postOnly ? { token_endpoint_auth_methods_supported: ['client_secret_post'] } : {}),
      });
    }
    const body = new URLSearchParams(await request.text());
    sent.push({ url: request.url, authorization: request.headers.get('authorization'), body });
    if (body.get('grant_type') === 'authorization_code') await control.duringExchange?.();
    if (control.bare401) return new Response(null, { status: 401 });
    if (postOnly && request.headers.has('authorization')) return Response.json({ error: 'invalid_request' }, { status: 400 });
    const basic = request.headers.get('authorization')?.replace(/^Basic /, '');
    const [id, secret] = basic ? atob(basic).split(':').map(decodeURIComponent) : [body.get('client_id'), body.get('client_secret')];
    if (id !== CLIENT_ID || (publicClient ? secret !== null && secret !== undefined : secret !== SECRET)) {
      return refusesWith200
        ? Response.json({ error: 'incorrect_client_credentials', error_description: 'The client_id and/or client_secret passed are incorrect.' })
        : Response.json({ error: 'invalid_client' }, { status: 401 });
    }
    const grant = body.get('grant_type');
    if (grant === 'authorization_code') {
      if (body.get('code') !== CODE || !body.get('code_verifier') || body.get('redirect_uri') !== CALLBACK) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
    } else if (grant === 'refresh_token') {
      await control.duringRefresh?.();
      if (control.refreshRefused || !body.get('refresh_token')?.startsWith('synthetic-ledger-refresh-')) {
        return refreshRefusedWith200
          ? Response.json({ error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' })
          : Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
    } else {
      return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
    }
    minted += 1;
    return Response.json({
      access_token: `synthetic-ledger-token-${minted}`, token_type: 'Bearer',
      ...(expiresIn !== null ? { expires_in: expiresIn } : {}),
      ...(refresh && (grant === 'authorization_code' || rotatesRefreshToken) ? { refresh_token: `synthetic-ledger-refresh-${minted}` } : {}),
    });
  }) as typeof fetch;
  return { sent, fetchFn, control, grants: () => sent.map(({ body }) => body.get('grant_type')) };
}

/** The API: /v1/me answers any token the server minted; everything else 404. */
function ledgerApi(request: StubbedRequest): Response {
  if (new URL(request.url).pathname !== '/v1/me') return Response.json({ message: 'No route' }, { status: 404 });
  return /^Bearer synthetic-ledger-token-\d+$/.test(request.headers.get('authorization') ?? '')
    ? Response.json({ account: 'ledger-demo' })
    : Response.json({ message: 'Unauthorized' }, { status: 401 });
}

async function harness(t: TestContext, suffix: string, server = authServer()) {
  // As live-service.ts builds it: the service reads the sign-in's token record for get_setup_status.
  const f = await createManagementAdapterFixture(suffix, ({ settings }) => ({ settings }));
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, { editPolicy: 'all_workspace_members' });
  const workspaceId = f.owner.binding.slackTeamId;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const owner: AuthPrincipal = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    role: 'owner', authenticatorKind: 'better_auth', credentialId: `session:${f.owner.membership.id}`,
    correlationId: 'authorization-code', machine: false,
  };
  const mcpPrincipal: McpAuthenticatedPrincipal = {
    betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner', userId: f.owner.user.id,
    membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId, role: 'owner', clientId: `client_${suffix}`,
  };
  const handler = createMcpHandler(
    () => createWorkspaceManagementMcpServer({ principal: mcpPrincipal, service: f.service, baseUrl: 'https://chickpea.example.test', surface: 'next' }),
    { legacy: 'stateless' },
  );
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
    return (JSON.parse(json) as { result: ToolResult }).result;
  };
  const version = async () => structured(await call('get_agent', { agentId: AGENT })).version as string;
  const account = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ label }) => label === 'Ledger')!;
  const keys = async () => apiOAuthSettingKeys(connectionAccountOAuthRef((await account()).id));
  const stored = async () => {
    const [client, pending, tokensRaw] = await f.settings.getSettings(await keys());
    return {
      client: client ? parseCustomApiOAuthClient(client) : undefined,
      pending,
      tokensRaw,
      tokens: tokensRaw ? parseCustomApiOAuthTokens(tokensRaw) : undefined,
    };
  };
  let signedIn: AuthPrincipal = owner;
  const routes = (createdAt: number) => createManagementSetupRoutes({
    management: f.management, config: f.config, settings: f.settings, identity: f.identity,
    now: () => createdAt,
    authenticatePrincipal: async () => signedIn,
    deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
    connectionCheck: { cloudflare: true },
    tokenFetch: server.fetchFn,
  });
  /** The person's browser on a setup link: the page, Continue with the app, the service's sign-in, and its return. */
  const openSetup = async (setup: { url: string; setupToken: string }) => {
    const issued = (await f.management.getSetup(setup.setupToken))!;
    const app = routes(issued.createdAt);
    const claimed = await app.request(`http://localhost/setup/${setup.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(setup.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const cookie = claimed.headers.get('set-cookie')!.split(';')[0]!;
    const page = async () => withConnectionNetwork(ledgerApi, async () =>
      (await Promise.resolve(app.request(`http://localhost/setup/${setup.setupToken}`, { headers: { cookie } }))).text());
    /** Continue with the app; the service signs the person in and answers with these parameters. */
    const signIn = async (fields: Record<string, string>, answer: (authorizationUrl: URL) => Record<string, string> = () => ({ code: CODE })) => {
      const form = hiddenFields(await page());
      const departed = await withConnectionNetwork(ledgerApi, () => Promise.resolve(app.request(`http://localhost/setup/${setup.setupToken}/authorize`, {
        method: 'POST',
        headers: { origin: 'http://localhost', cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...form, ...fields }).toString(),
      })));
      const html = await departed.text();
      const href = /href="(https:[^"]+)"/.exec(html.replaceAll('&amp;', '&'))?.[1];
      assert.ok(href, `the page departs to the service: ${html.slice(0, 400)}`);
      const authorizationUrl = new URL(href);
      const callback = new URL(authorizationUrl.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', authorizationUrl.searchParams.get('state')!);
      for (const [name, value] of Object.entries(answer(authorizationUrl))) callback.searchParams.set(name, value);
      return { authorizationUrl, callback };
    };
    const returnTo = (callback: URL, browser: { cookie?: string } = { cookie }) => withConnectionNetwork(ledgerApi, async (requests) => ({
      response: await app.request(callback.href, { headers: { accept: 'text/html', ...(browser.cookie ? { cookie: browser.cookie } : {}) } }),
      requests,
    }));
    const landing = async (location: string) =>
      (await app.request(new URL(location, 'http://localhost').href, { headers: { cookie } })).text();
    return { issued, cookie, page, signIn, returnTo, landing };
  };
  const connectLedger = async (custom: Record<string, unknown> = { oauthAuthorizationUrl: AUTHORIZE_URL, oauthTokenUrl: TOKEN_URL }) => {
    const added = structured(await call('connect_service', {
      agentId: AGENT,
      custom: {
        kind: 'api', name: 'Ledger', hosts: [API_HOST], pathPrefixes: ['/v1'],
        oauthGrant: 'authorization_code', oauthScope: 'ledger:read', ...custom,
      },
      checkPath: '/v1/me',
      version: await version(),
      idempotencyKey: `ledger-${JSON.stringify(custom).length}`,
    }));
    assert.equal(added.status, 'needs_setup', JSON.stringify(added));
    return { added, setup: await openSetup(added.setup) };
  };
  /** Connects and signs in with the app's secret, to a ready connection. */
  const connectedLedger = async () => {
    const { added, setup } = await connectLedger();
    const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
    const { response } = await setup.returnTo(callback);
    assert.equal(response.status, 303, await response.clone().text());
    assert.equal((await account()).lifecycle, 'ready');
    return { added, setup, location: response.headers.get('location')! };
  };
  const turnToken = async (fetchFn = server.fetchFn) => {
    const ready = await account();
    const { turnCustomSignInToken } = await import('../src/connections/connection-token.ts');
    return turnCustomSignInToken({
      agentId: AGENT, connection: { id: ready.id, headerName: 'Authorization', headerValuePrefix: 'Bearer ' },
      config: f.config, settings: f.settings, workspaceId, actorMembershipId: f.owner.membership.id,
      mounted: async () => true, fetchFn,
    });
  };
  /** Moves the stored token's issue time back by `ms`: a day by default, so it has expired. */
  const expireToken = async (ms = 24 * 3_600_000) => {
    const [, , tokensKey] = await keys();
    const raw = (await f.settings.getSetting(tokensKey!))!;
    const bundle = JSON.parse(raw) as { obtainedAt: number };
    await f.settings.setSetting(tokensKey!, JSON.stringify({ ...bundle, obtainedAt: bundle.obtainedAt - ms }));
  };
  return {
    f, call, server, account, stored, keys, connectLedger, connectedLedger, openSetup, turnToken, expireToken, workspaceId, owner,
    signInAs: (principal: AuthPrincipal) => { signedIn = principal; },
  };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

function authMethod(client: { clientInformation: object } | undefined): string | undefined {
  return (client?.clientInformation as { token_endpoint_auth_method?: string } | undefined)?.token_endpoint_auth_method;
}

function hiddenFields(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)]
    .map(([, name, value]) => [name!, value!.replaceAll('&amp;', '&')]));
}

function errorLine(html: string): string | undefined {
  return /<p class="error">([^<]*)<\/p>/.exec(html)?.[1]?.replaceAll('&#39;', '\'');
}

test('the page shows where the person signs in and where the token and secret go, and a sign-in returns to the fixed callback, ready', async (t) => {
  const { call, server, account, stored, connectLedger } = await harness(t, 'ready');
  const { setup } = await connectLedger();
  assert.equal(setup.issued.action, 'api_oauth_custom');
  const page = await setup.page();
  assert.match(page, /<dt>The sign-in's token is sent only to<\/dt><dd>https:\/\/api\.ledger\.example\.com\/v1<\/dd>/);
  assert.match(page, /<dt>Signs in at<\/dt><dd>auth\.ledger\.example\.com\/oauth\/authorize<\/dd>/);
  assert.match(page, /<dt>Client secret goes to<\/dt><dd>auth\.ledger\.example\.com\/oauth\/token<\/dd>/);
  assert.match(page, /id="oauth-redirect-uri" type="text" value="http:\/\/localhost\/oauth\/api\/callback"/, 'the fixed callback, the same for every link');
  assert.doesNotMatch(page, /isn&#39;t part of Ledger&#39;s API/, 'a token URL on the API\'s own domain needs no warning');

  const { authorizationUrl, callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  assert.equal(authorizationUrl.origin + authorizationUrl.pathname, AUTHORIZE_URL);
  assert.deepEqual(
    ['response_type', 'client_id', 'redirect_uri', 'scope', 'code_challenge_method'].map((name) => authorizationUrl.searchParams.get(name)),
    ['code', CLIENT_ID, CALLBACK, 'ledger:read', 'S256'],
  );
  assert.equal(authorizationUrl.searchParams.get('client_secret'), null, 'the authorization endpoint gets no secret');
  assert.equal((await account()).lifecycle, 'pending', 'Continue moves the connection to a new attempt');

  const { response, requests } = await setup.returnTo(callback);
  assert.equal(response.status, 303, await response.clone().text());
  assert.equal(response.headers.get('location'), `/setup/${setup.issued.setupOperationId}`);
  assert.deepEqual(requests.map(({ url }) => url), [`https://${API_HOST}/v1/me`], 'the stored check read the path the link carried');
  assert.equal(requests[0]!.headers.get('authorization'), 'Bearer synthetic-ledger-token-1');
  const exchange = server.sent[0]!;
  assert.deepEqual([exchange.url, exchange.body.get('grant_type'), exchange.body.get('code'), exchange.body.get('redirect_uri')],
    [TOKEN_URL, 'authorization_code', CODE, CALLBACK]);
  assert.ok((exchange.body.get('code_verifier')?.length ?? 0) >= 43, 'the exchange proves the PKCE verifier');
  assert.match(exchange.authorization ?? '', /^Basic /, 'the secret goes to the token endpoint in Basic');

  const ready = await account();
  assert.equal(ready.lifecycle, 'ready');
  const { client, tokens, pending } = await stored();
  assert.equal(pending, undefined, 'the attempt is used once');
  assert.equal(authMethod(client), 'client_secret_basic', 'the app keeps the method that worked');
  assert.ok(ready.policy.kind === 'api' && tokens?.oauthAttemptId === ready.policy.oauthAttemptId, 'the token is bound to the attempt');
  assert.equal(tokens?.refreshToken, 'synthetic-ledger-refresh-1');

  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const custom = agent.connections[0].custom;
  assert.deepEqual([custom.oauthGrant, custom.oauthAuthorizationUrl, custom.oauthTokenUrl, custom.oauthScope],
    ['authorization_code', AUTHORIZE_URL, TOKEN_URL, 'ledger:read']);
  assert.doesNotMatch(JSON.stringify(agent), /synthetic-ledger-(secret|token|refresh)/, 'get_agent names no secret or token');
});

test('a public client signs in with PKCE alone: its client ID in the body, no secret anywhere', async (t) => {
  const server = authServer({ publicClient: true });
  const { account, stored, connectLedger } = await harness(t, 'public', server);
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: '' });
  const { response } = await setup.returnTo(callback);
  assert.equal(response.status, 303, await response.clone().text());
  const exchange = server.sent[0]!;
  assert.equal(exchange.authorization, null);
  assert.deepEqual([exchange.body.get('client_id'), exchange.body.get('client_secret')], [CLIENT_ID, null]);
  assert.ok(exchange.body.get('code_verifier'));
  assert.equal((await account()).lifecycle, 'ready');
  assert.equal(authMethod((await stored()).client), 'none');
});

test('a foreign iss is refused before the attempt is used, and the attempt still finishes with the issuer\'s own answer', async (t) => {
  const { server, account, stored, connectLedger } = await harness(t, 'iss-foreign');
  const { setup } = await connectLedger({ oauthIssuer: ISSUER });
  const { authorizationUrl, callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${ISSUER}/authorize`, 'the issuer\'s metadata names where to sign in');

  const foreign = new URL(callback);
  foreign.searchParams.set('iss', 'https://id.other-service.example.com');
  const refused = await setup.returnTo(foreign);
  assert.equal(refused.response.status, 422);
  assert.equal(errorLine(await refused.response.text()),
    'The sign-in answer didn\'t come from the service the sign-in started at, so Chickpea didn\'t use it. Try again.');
  assert.deepEqual(server.grants(), [], 'no code was exchanged');
  assert.ok((await stored()).pending, 'the attempt stays');

  const own = new URL(callback);
  own.searchParams.set('iss', ISSUER);
  const finished = await setup.returnTo(own);
  assert.equal(finished.response.status, 303, await finished.response.clone().text());
  assert.equal((await account()).lifecycle, 'ready');
});

test('a response missing the iss its issuer promised is refused before any exchange', async (t) => {
  const { server, account, stored, connectLedger } = await harness(t, 'iss-missing');
  const { setup } = await connectLedger({ oauthIssuer: ISSUER });
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  assert.equal(callback.searchParams.get('iss'), null);
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.deepEqual(server.grants(), []);
  assert.ok((await stored()).pending, 'the attempt stays');
  assert.notEqual((await account()).lifecycle, 'ready');
});

test('a callback without the setup\'s cookie exchanges nothing and stores no tokens (R10)', async (t) => {
  const { server, account, stored, connectLedger } = await harness(t, 'no-cookie');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  const elsewhere = await setup.returnTo(callback, {});
  assert.equal(elsewhere.response.status, 403);
  const forged = await setup.returnTo(callback, { cookie: setup.cookie.replace(/=.*/, '=forged-session-value-0000000000') });
  assert.equal(forged.response.status, 403);
  assert.deepEqual(server.grants(), [], 'no code was exchanged');
  const { tokens, pending } = await stored();
  assert.equal(tokens, undefined);
  assert.ok(pending, 'the attempt stays for the browser that started it');
  assert.notEqual((await account()).lifecycle, 'ready');
});

test('a setup sign-in completes only under its own principal: another person\'s session gets nothing, and Admin\'s handler never takes the state', async (t) => {
  const { server, account, stored, connectLedger, signInAs, owner, f, keys } = await harness(t, 'other-principal');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  signInAs({ ...owner, userId: 'user_someone_else', membershipId: 'membership_someone_else', credentialId: 'session:other' });
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 403);
  assert.deepEqual(server.grants(), []);
  assert.equal((await stored()).tokens, undefined);
  // Admin's /oauth/api/callback reads states with Google's codec, which refuses a custom sign-in's.
  await assert.rejects(
    completeApiOAuthAuthorization({ code: CODE, state: callback.searchParams.get('state')! }, { settings: f.settings }),
    (error: Error & { code?: string }) => error.code === 'invalid_state',
  );
  assert.ok((await f.settings.getSetting((await keys())[1]!)), 'Google\'s codec leaves the attempt as it was');
  signInAs(owner);
  const finished = await setup.returnTo(callback);
  assert.equal(finished.response.status, 303, await finished.response.clone().text());
  assert.equal((await account()).lifecycle, 'ready');
});

test('a wrong secret at the token endpoint is refused on the page, the client ID kept and the secret forgotten', async (t) => {
  const { account, stored, connectLedger } = await harness(t, 'client-rejected');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: 'synthetic-wrong-secret' });
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.equal(errorLine(await refused.response.text()),
    'The service rejected the OAuth app\'s client ID or secret. Check both where you registered the app, then try again.');
  const { client, tokens } = await stored();
  assert.deepEqual([client?.clientInformation.client_id, client?.clientInformation.client_secret], [CLIENT_ID, undefined]);
  assert.equal(tokens, undefined);
  assert.notEqual((await account()).lifecycle, 'ready');
  const page = await setup.page();
  assert.match(page, /name="clientId" value="ledger-web"/, 'the page asks again with the client ID filled in');
  assert.match(page, /Leave this blank if the app has no secret\./, 'no secret is saved to keep');
});

test('a sign-in with no refresh token says how long it lasts, then turns off as not renewable at expiry', async (t) => {
  const server = authServer({ refresh: false, expiresIn: 3_600 });
  const { call, account, connectedLedger, turnToken, expireToken } = await harness(t, 'no-refresh', server);
  const { added, setup, location } = await connectedLedger();
  assert.equal(location, `/setup/${setup.issued.setupOperationId}`, 'the page reads the lifetime from the stored token');
  const notice = 'Signed in. Ledger\'s sign-in lasts about 1 hour, because the service gave Chickpea no way to renew it. To stay signed in, the app usually needs offline access (often the offline_access scope).';
  assert.match((await setup.landing(location)).replaceAll('&#39;', '\''), new RegExp(notice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const status = structured(await call('get_setup_status', { setupToken: added.setup.setupToken }));
  assert.equal(status.status, 'done');
  assert.equal(status.signInNotice, notice);

  const token = await turnToken();
  assert.equal(await token.current(), 'synthetic-ledger-token-1', 'the token serves while it lasts');
  await expireToken();
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'not_renewable');
  const off = await account();
  assert.equal(off.lifecycle, 'needs_attention');
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'sign_in_not_renewable');
  assert.deepEqual(server.grants(), ['authorization_code'], 'nothing asked the token endpoint for a renewal it can\'t give');
});

test('a 401 on a token with no expiry and no refresh token never turns the connection off (R9)', async (t) => {
  const server = authServer({ refresh: false, expiresIn: null });
  const { account, connectedLedger, turnToken, expireToken } = await harness(t, 'r9', server);
  const { setup, location } = await connectedLedger();
  assert.doesNotMatch(await setup.landing(`${location}?lasts=60`), /sign-in lasts about/, 'a token with no expiry gets no notice, whatever the URL says');
  // Older than the minute a 401 waits before it renews a token, so the 401 does try to renew it.
  await expireToken(5 * 60_000);
  const token = await turnToken();
  const current = await token.current();
  assert.equal(await token.current(current), current, 'the refused token stands: there is nothing to renew it with');
  assert.equal((await account()).lifecycle, 'ready');
  assert.deepEqual(server.grants(), ['authorization_code']);
});

test('an expired token refreshes once, keeping the refresh token the service didn\'t replace', async (t) => {
  const { stored, connectedLedger, turnToken, expireToken, server } = await harness(t, 'refresh', authServer({ rotatesRefreshToken: false }));
  await connectedLedger();
  await expireToken();
  const token = await turnToken();
  const [first, second] = await Promise.all([token.current(), token.current()]);
  assert.deepEqual([first, second], ['synthetic-ledger-token-2', 'synthetic-ledger-token-2'], 'concurrent requests share one refresh');
  const refresh = server.sent.at(-1)!;
  assert.deepEqual([refresh.url, refresh.body.get('grant_type'), refresh.body.get('refresh_token')],
    [TOKEN_URL, 'refresh_token', 'synthetic-ledger-refresh-1']);
  assert.deepEqual(server.grants(), ['authorization_code', 'refresh_token']);
  assert.deepEqual([(await stored()).tokens?.accessToken, (await stored()).tokens?.refreshToken],
    ['synthetic-ledger-token-2', 'synthetic-ledger-refresh-1'], 'the refresh token the service didn\'t replace stays');
});

test('a refused refresh token changes nothing on a check, and turns the connection off on a turn', async (t) => {
  const { f, account, stored, connectedLedger, turnToken, expireToken, server } = await harness(t, 'refresh-refused');
  await connectedLedger();
  await expireToken();
  server.control.refreshRefused = true;
  const ready = await account();
  // A check resolves with no demotion, as check_agent and test_connection do (management/custom-sign-in-check.ts).
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => account() }, { settings: f.settings, fetchFn: server.fetchFn }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'sign_in_expired',
  );
  assert.equal((await account()).revision, ready.revision, 'a check changes nothing');
  assert.ok((await stored()).tokens, 'a check keeps the token');

  const token = await turnToken();
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'sign_in_expired');
  const off = await account();
  assert.equal(off.lifecycle, 'needs_attention');
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'sign_in_expired');
  assert.equal((await stored()).tokens, undefined, 'the refused refresh token is deleted');
});

test('the keepalive renews an aging sign-in, and turns off one whose refresh token is refused', async (t) => {
  const { f, account, stored, connectedLedger, server } = await harness(t, 'keepalive');
  await connectedLedger();
  const obtainedAt = (await stored()).tokens!.obtainedAt;
  const sweep = (hours: number) => runOAuthKeepAliveSweep({
    config: f.config, settings: f.settings, fetchFn: server.fetchFn, now: () => obtainedAt + hours * 3_600_000, emit: () => undefined,
  });
  const renewed = await sweep(9);
  assert.equal(renewed.renewed, 1, JSON.stringify(renewed));
  assert.equal((await stored()).tokens?.accessToken, 'synthetic-ledger-token-2');
  server.control.refreshRefused = true;
  const rejected = await sweep(18);
  assert.equal(rejected.rejected, 1, JSON.stringify(rejected));
  const off = await account();
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'sign_in_expired');
});

test('the keepalive turns off a sign-in with no refresh token once its token expires, and not before', async (t) => {
  const server = authServer({ refresh: false, expiresIn: 3_600 });
  const { f, account, stored, connectedLedger } = await harness(t, 'keepalive-no-refresh', server);
  await connectedLedger();
  const obtainedAt = (await stored()).tokens!.obtainedAt;
  const sweep = (minutes: number) => runOAuthKeepAliveSweep({
    config: f.config, settings: f.settings, fetchFn: server.fetchFn, now: () => obtainedAt + minutes * 60_000, emit: () => undefined,
  });
  assert.equal((await sweep(30)).due, 0);
  assert.equal((await account()).lifecycle, 'ready');
  const expired = await sweep(61);
  assert.equal(expired.rejected, 1, JSON.stringify(expired));
  const off = await account();
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'sign_in_not_renewable');
});

test('a refresh racing a token-endpoint edit leaves no usable token', async (t) => {
  const { call, f, account, stored, connectedLedger, turnToken, expireToken, server } = await harness(t, 'refresh-race');
  await connectedLedger();
  await expireToken();
  server.control.duringRefresh = async () => {
    server.control.duringRefresh = undefined;
    const agent = structured(await call('get_agent', { agentId: AGENT }));
    const moved = structured(await call('update_connection', {
      agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version, idempotencyKey: 'move-token-url',
      changes: { oauthAuthorizationUrl: 'https://auth2.ledger.example.com/oauth/authorize', oauthTokenUrl: 'https://auth2.ledger.example.com/oauth/token' },
    }));
    assert.notEqual(moved.status, 'failed', JSON.stringify(moved));
  };
  const token = await turnToken();
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'not_usable');
  assert.equal(server.control.duringRefresh, undefined, 'the edit landed while the refresh was in flight');
  assert.deepEqual(token.sent, [], 'no token was given');
  assert.equal((await stored()).tokens, undefined, 'the refresh stored nothing');
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => account() }, { settings: f.settings, fetchFn: server.fetchFn }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable',
  );
});

test('Continue refuses a sign-in or token URL the page didn\'t show, and starts nothing', async (t) => {
  const { f, account, stored, connectLedger, openSetup: _open } = await harness(t, 'unshown-url');
  const { setup } = await connectLedger();
  const before = await account();
  const form = hiddenFields(await setup.page());
  const app = createManagementSetupRoutes({
    management: f.management, config: f.config, settings: f.settings, identity: f.identity,
    now: () => setup.issued.createdAt,
    authenticatePrincipal: async () => ({
      userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
      role: 'owner', authenticatorKind: 'better_auth', credentialId: `session:${f.owner.membership.id}`, correlationId: 'unshown', machine: false,
    }),
  });
  const refused = await app.request(`http://localhost/setup/${setup.issued.setupOperationId}/authorize`, {
    method: 'POST',
    headers: { origin: 'http://localhost', cookie: setup.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...form, authorizationEndpoint: 'https://signin.attacker.example/authorize', clientId: CLIENT_ID, clientSecret: SECRET }).toString(),
  });
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /This setup link is out of date/);
  const after = await account();
  assert.deepEqual([after.revision, after.lifecycle], [before.revision, before.lifecycle], 'the connection was left as it was');
  assert.equal((await stored()).pending, undefined, 'no sign-in started');
});

test('a sign-in whose connection was renamed while the person signed in exchanges nothing', async (t) => {
  const { call, server, f, connectLedger, workspaceId } = await harness(t, 'renamed');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const renamed = structured(await call('update_connection', {
    agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version, idempotencyKey: 'rename',
    changes: { name: 'Ledger Books' },
  }));
  assert.notEqual(renamed.status, 'failed', JSON.stringify(renamed));
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  // The link is pinned to its target as every setup link is, so the edit ends it.
  assert.match(await refused.response.clone().text(), /This setup link is out of date/);
  assert.deepEqual(server.grants(), [], 'no code was exchanged');
  const account = (await f.config.listConnectionAccounts(workspaceId)).find(({ label }) => label === 'Ledger Books');
  const [, , tokensKey] = apiOAuthSettingKeys(connectionAccountOAuthRef(account!.id));
  assert.equal(await f.settings.getSetting(tokensKey!), undefined);
});

test('a sign-in whose scopes were edited while the person signed in has ended, and exchanges nothing', async (t) => {
  const { call, server, stored, connectLedger } = await harness(t, 'scope-edit');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const edited = structured(await call('update_connection', {
    agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version, idempotencyKey: 'scope-edit',
    changes: { oauthScope: 'ledger:read ledger:write' },
  }));
  assert.notEqual(edited.status, 'failed', JSON.stringify(edited));
  const ended = await setup.returnTo(callback);
  assert.equal(ended.response.status, 400);
  assert.match(await ended.response.text(), /This sign-in has ended/);
  assert.deepEqual(server.grants(), []);
  assert.equal((await stored()).tokens, undefined);
});

test('a sign-in whose app record was replaced while the person signed in exchanges nothing', async (t) => {
  const { f, server, stored, keys, connectLedger } = await harness(t, 'app-replaced');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  const [clientKey] = await keys();
  const raw = JSON.parse((await f.settings.getSetting(clientKey!))!) as { clientInformation: Record<string, string> };
  await f.settings.setSetting(clientKey!, JSON.stringify({ ...raw, clientInformation: { ...raw.clientInformation, client_secret: 'synthetic-other-secret' } }));
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.deepEqual(server.grants(), [], 'the other app\'s secret never went anywhere');
  assert.equal((await stored()).tokens, undefined);
});

/** The platform fetch a check runs through: DoH, the authorization server (which reads bodies), and the API. */
async function withLedgerNetwork<T>(server: ReturnType<typeof authServer>, run: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://cloudflare-dns.com') {
      return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    if (url.host === API_HOST) {
      const request = new Request(input, init);
      return ledgerApi({ url: request.url, method: request.method, headers: request.headers });
    }
    return server.fetchFn(input, init);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

for (const [ending, options, expected] of [
  ['a refused refresh token', {}, 'refused'],
  ['an expiry with no refresh token', { refresh: false }, 'not_renewable'],
] as const) {
  test(`test_connection reports ${ending} and changes nothing, as check_agent does`, async (t) => {
    const server = authServer(options);
    const { f, account, stored, connectedLedger, expireToken, workspaceId } = await harness(t, `check-${expected}`, server);
    await connectedLedger();
    await expireToken();
    server.control.refreshRefused = true;
    const before = await account();
    const tokensBefore = (await stored()).tokensRaw;
    const { testManagedConnection } = await import('../src/management/discovery.ts');
    const check = await withLedgerNetwork(server, () => testManagedConnection({
      agentId: AGENT, connectionId: before.id, actor: { workspaceId, actorMembershipId: f.owner.membership.id },
      failedRenewal: 'report', config: f.config, identity: f.identity, settings: f.settings, connectionCheck: { cloudflare: true },
    }));
    assert.equal(check.kind, 'key_rejected', JSON.stringify(check));
    assert.match('reason' in check ? check.reason?.summary ?? '' : '',
      expected === 'refused' ? /expired and couldn't be renewed/ : /gave Chickpea no way to renew it/);
    const after = await account();
    assert.deepEqual([after.revision, after.lifecycle], [before.revision, 'ready'], 'a check never turns the connection off');
    assert.equal((await stored()).tokensRaw, tokensBefore, 'and keeps its token');
  });
}

test('an edit that lands while the code is exchanged stores no token', async (t) => {
  const { call, server, f, connectLedger, workspaceId } = await harness(t, 'edit-during-exchange');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  server.control.duringExchange = async () => {
    server.control.duringExchange = undefined;
    const agent = structured(await call('get_agent', { agentId: AGENT }));
    const renamed = structured(await call('update_connection', {
      agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version, idempotencyKey: 'rename-mid-exchange',
      changes: { name: 'Ledger Books' },
    }));
    assert.notEqual(renamed.status, 'failed', JSON.stringify(renamed));
  };
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.match(await refused.response.clone().text(), /This setup link is out of date/);
  assert.deepEqual(server.grants(), ['authorization_code'], 'the exchange ran while the edit landed');
  const account = (await f.config.listConnectionAccounts(workspaceId)).find(({ label }) => label === 'Ledger Books')!;
  assert.equal(account.lifecycle, 'pending');
  const [, , tokensKey] = apiOAuthSettingKeys(connectionAccountOAuthRef(account.id));
  assert.equal(await f.settings.getSetting(tokensKey!), undefined, 'the token is never stored');
});

test('the setup router leaves every state but a custom sign-in\'s to Admin\'s handler behind it', async (t) => {
  const { f } = await harness(t, 'router-order');
  const { Hono } = await import('hono');
  const app = new Hono()
    .route('/', createManagementSetupRoutes({ management: f.management, config: f.config, settings: f.settings, identity: f.identity }))
    .get('/oauth/api/callback', (c) => c.text('admin handler'));
  const state = (provider: string) => Buffer.from(JSON.stringify({ a: 'connection_00000000000000000000000000000001', c: 'account', p: provider, n: 'nonce' }))
    .toString('base64url');
  const google = await app.request(`http://localhost/oauth/api/callback?state=${state('google')}&code=x`);
  assert.equal(await google.text(), 'admin handler', 'a Google state goes on to Admin');
  const custom = await app.request(`http://localhost/oauth/api/callback?state=${state('custom')}&code=x`, { headers: { accept: 'text/html' } });
  assert.notEqual(await custom.clone().text(), 'admin handler', 'a custom state never reaches Admin');
  assert.match(await custom.text(), /This sign-in has ended/);
});

test('a token endpoint that refuses the secret with 200 and an OAuth error, as GitHub does, is a refused app', async (t) => {
  const { stored, connectLedger } = await harness(t, 'github-style', authServer({ refusesWith200: true }));
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: 'synthetic-wrong-secret' });
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.equal(errorLine(await refused.response.text()),
    'The service rejected the OAuth app\'s client ID or secret. Check both where you registered the app, then try again.');
  const { client, tokens } = await stored();
  assert.deepEqual([client?.clientInformation.client_id, client?.clientInformation.client_secret, tokens], [CLIENT_ID, undefined, undefined]);
});

test('a bare 401 from the token endpoint at the return keeps the secret, as a turn does', async (t) => {
  const { server, stored, connectLedger } = await harness(t, 'bare-401');
  const { setup } = await connectLedger();
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  server.control.bare401 = true;
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  assert.equal((await stored()).client?.clientInformation.client_secret, SECRET, 'a 401 that names no error never forgets the secret');
  assert.match(await setup.page(), /A secret is saved for this app\. Leave this blank to keep it\./);
});

test('an issuer whose token endpoint takes the secret only in the form body gets it there first', async (t) => {
  const server = authServer({ postOnly: true });
  const { account, connectLedger } = await harness(t, 'post-only', server);
  const { setup } = await connectLedger({ oauthIssuer: ISSUER });
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET }, () => ({ code: CODE, iss: ISSUER }));
  const done = await setup.returnTo(callback);
  assert.equal(done.response.status, 303, await done.response.clone().text());
  assert.deepEqual(server.sent.map(({ authorization, body }) => [authorization, body.get('client_secret')]), [[null, SECRET]],
    'one exchange, with the secret in the body and no Basic try that would spend the code');
  assert.equal((await account()).lifecycle, 'ready');
});

test('issuer metadata that moved since the page loaded shows the page again with the new places, and starts nothing', async (t) => {
  const { f, owner, server, stored, connectLedger } = await harness(t, 'metadata-moved');
  const { setup } = await connectLedger({ oauthIssuer: ISSUER });
  const form = hiddenFields(await setup.page());
  server.control.metadataTokenEndpoint = 'https://tokens.ledger-elsewhere.example.net/token';
  const app = createManagementSetupRoutes({
    management: f.management, config: f.config, settings: f.settings, identity: f.identity,
    now: () => setup.issued.createdAt, authenticatePrincipal: async () => owner, tokenFetch: server.fetchFn,
  });
  const again = await withConnectionNetwork(ledgerApi, async () => app.request(`http://localhost/setup/${setup.issued.setupOperationId}/authorize`, {
    method: 'POST',
    headers: { origin: 'http://localhost', cookie: setup.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...form, clientId: CLIENT_ID, clientSecret: SECRET }).toString(),
  }));
  assert.equal(again.status, 422);
  const html = await again.text();
  assert.equal(errorLine(html), 'Where Ledger signs in, or where its secret goes, changed since this page loaded. Check them below, then continue.');
  assert.match(html, /<dt>Client secret goes to<\/dt><dd>tokens\.ledger-elsewhere\.example\.net\/token<\/dd>/);
  assert.equal((await stored()).pending, undefined, 'no sign-in started');
});

test('a refresh token refused with 200, as GitHub does, turns the connection off instead of asking again on every request', async (t) => {
  const server = authServer({ refreshRefusedWith200: true });
  const { account, stored, connectedLedger, turnToken, expireToken } = await harness(t, 'github-refresh', server);
  await connectedLedger();
  await expireToken();
  server.control.refreshRefused = true;
  const token = await turnToken();
  await assert.rejects(token.current(), (error: Error & { failure?: string }) => error.failure === 'sign_in_expired');
  const off = await account();
  assert.equal(off.policy.kind === 'api' && off.policy.attention?.code, 'sign_in_expired');
  assert.equal((await stored()).tokens, undefined);
  // The account is gone from the turn now, and the error still says a person signs in (U8-3 follow-up).
  await assert.rejects(token.current(), (error: Error & { failure?: string; signsIn?: boolean }) =>
    error.failure === 'not_usable' && error.signsIn === true);
  assert.deepEqual(server.grants(), ['authorization_code', 'refresh_token'], 'the token endpoint is asked once, not on every request');
});

test('a refused secret at one tab\'s return never forgets the secret a newer Continue in another tab saved', async (t) => {
  const { server, stored, connectLedger } = await harness(t, 'two-tabs');
  const { setup } = await connectLedger();
  const first = await setup.signIn({ clientId: CLIENT_ID, clientSecret: 'synthetic-wrong-secret' });
  server.control.duringExchange = async () => {
    server.control.duringExchange = undefined;
    await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  };
  const refused = await setup.returnTo(first.callback);
  assert.equal(refused.response.status, 422);
  assert.equal((await stored()).client?.clientInformation.client_secret, SECRET, 'the newer app record keeps its secret');
  assert.ok((await stored()).pending, 'and its sign-in can still finish');
});

test('a sign-in superseded by an edit the link doesn\'t pin shows the form again, and the same link signs in', async (t) => {
  const { call, server, account, connectLedger } = await harness(t, 'superseded');
  const { added, setup } = await connectLedger();
  assert.match(added.summary, /sign it in with the person's OAuth app: the page takes the app's client ID, and its client secret if it has one, then the person signs in at the service/);
  const { callback } = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  server.control.duringExchange = async () => {
    server.control.duringExchange = undefined;
    const agent = structured(await call('get_agent', { agentId: AGENT }));
    const narrowed = structured(await call('update_connection', {
      agentId: AGENT, connectionId: agent.connections[0].connectionId, version: agent.version, idempotencyKey: 'methods-mid-exchange',
      changes: { methods: ['GET'] },
    }));
    assert.notEqual(narrowed.status, 'failed', JSON.stringify(narrowed));
  };
  const refused = await setup.returnTo(callback);
  assert.equal(refused.response.status, 422);
  const html = await refused.response.text();
  assert.equal(errorLine(html), 'The connection changed while you signed in, so Chickpea didn\'t use that sign-in. Sign in again.');
  assert.match(html, /name="clientSecret"/, 'the form is still there');
  assert.notEqual((await account()).lifecycle, 'ready');
  const again = await setup.signIn({ clientId: CLIENT_ID, clientSecret: SECRET });
  const done = await setup.returnTo(again.callback);
  assert.equal(done.response.status, 303, await done.response.clone().text());
  assert.equal((await account()).lifecycle, 'ready');
});
