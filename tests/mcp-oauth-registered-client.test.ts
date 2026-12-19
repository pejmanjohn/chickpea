import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  cancelMcpOAuthAuthorization,
  completeMcpOAuthAuthorization,
  McpOAuthError,
  mcpOAuthSettingKeys,
  readRegisteredMcpOAuthClient,
  resolveMcpOAuthAccessToken,
  saveRegisteredMcpOAuthClientId,
  startMcpOAuthAuthorization,
  type McpOAuthDependencies,
  type RegisteredMcpOAuthClientInput,
} from '../src/config/mcp-oauth.ts';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';

const REF = { agentId: 'connection_0123456789abcdef0123456789abcdef', connectionId: 'account' };
const SERVER_URL = 'https://mcp.example.test/mcp';
const ISSUER = 'https://auth.example.test';
const OTHER_ISSUER = 'https://login.example.test';
const CALLBACK_URL = 'https://chickpea.example.test/oauth/callback';
const CLIENT_ID = 'app-0001';
// Built at runtime, so no token-shaped literal sits in the repository.
const CLIENT_SECRET = ['secret', 'for', 'tests', String(Date.now() % 7)].join('_');

type AuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

interface FakeServerOptions {
  /** The authorization server the server's protected-resource metadata names. */
  issuer?: string;
  /** Omitted from metadata when undefined. */
  authMethods?: AuthMethod[] | undefined;
  registration?: boolean;
  cimd?: boolean;
  issParameter?: boolean;
  /** The secret the token endpoint takes; undefined takes a public client. */
  acceptSecret?: string;
  /** Where the metadata says the token endpoint is, when not on the issuer's host. */
  tokenOrigin?: string;
  /** The app's client ID the token endpoint takes. */
  clientId?: string;
}

interface TokenRequest {
  body: URLSearchParams;
  authorization: string | undefined;
  url: string;
}

/** An MCP server and its authorization server that issue tokens to one app the person registered. */
function fakeServer(options: FakeServerOptions = {}) {
  const issuer = options.issuer ?? ISSUER;
  const tokenRequests: TokenRequest[] = [];
  let currentIssuer = issuer;
  let registration = options.registration === true;
  let registrations = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === 'https://mcp.example.test/.well-known/oauth-protected-resource/mcp') {
      return Response.json({ resource: SERVER_URL, authorization_servers: [currentIssuer], scopes_supported: ['read'] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server' && url.origin === new URL(currentIssuer).origin) {
      return Response.json({
        issuer: currentIssuer,
        authorization_endpoint: `${currentIssuer}/authorize`,
        token_endpoint: options.tokenOrigin ? `${options.tokenOrigin}/token` : `${currentIssuer}/token`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        ...(options.authMethods ? { token_endpoint_auth_methods_supported: options.authMethods } : {}),
        ...(registration ? { registration_endpoint: `${currentIssuer}/register` } : {}),
        ...(options.cimd ? { client_id_metadata_document_supported: true } : {}),
        ...(options.issParameter ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url.pathname === '/register' && registration) {
      registrations += 1;
      return Response.json({ client_id: `dcr-client-${registrations}`, redirect_uris: [CALLBACK_URL] }, { status: 201 });
    }
    if (url.pathname === '/token') {
      const body = new URLSearchParams(await request.text());
      const authorization = request.headers.get('authorization') ?? undefined;
      tokenRequests.push({ body, authorization, url: url.href });
      // RFC 6749 §2.3.1: the ID ends at the first colon, and each part is form-decoded.
      const basic = authorization?.startsWith('Basic ') ? atob(authorization.slice(6)) : undefined;
      const formDecoded = (part: string) => decodeURIComponent(part.replaceAll('+', ' '));
      const [basicId, basicSecret] = basic === undefined ? []
        : [formDecoded(basic.slice(0, basic.indexOf(':'))), formDecoded(basic.slice(basic.indexOf(':') + 1))];
      const clientId = body.get('client_id') ?? basicId;
      const secret = body.get('client_secret') ?? basicSecret;
      if (clientId?.startsWith('dcr-client-')) {
        return Response.json({ access_token: `access-${tokenRequests.length}`, token_type: 'Bearer', expires_in: 3600 });
      }
      if (clientId !== (options.clientId ?? CLIENT_ID) || secret !== options.acceptSecret) {
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      }
      return Response.json({
        access_token: `access-${tokenRequests.length}`,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: `refresh-${tokenRequests.length}`,
      });
    }
    return new Response('not found', { status: 404 });
  };
  return {
    fetchFn,
    tokenRequests,
    moveTo(next: string) {
      currentIssuer = next;
    },
    stopRegistering() {
      registration = false;
    },
    registrations: () => registrations,
  };
}

function dependencies(fetchFn: typeof fetch, settings = encryptedSettingsStore()): McpOAuthDependencies & { settings: ReturnType<typeof encryptedSettingsStore> } {
  let n = 0;
  return { settings, fetchFn, now: () => 1_700_000_000_000, randomId: () => `random-${(n += 1)}` };
}

async function signIn(
  deps: ReturnType<typeof dependencies>,
  registeredClient: RegisteredMcpOAuthClientInput | undefined,
  iss?: string | null,
) {
  const started = await startMcpOAuthAuthorization({
    ref: REF,
    serverUrl: SERVER_URL,
    callbackUrl: CALLBACK_URL,
    ...(registeredClient ? { registeredClient } : {}),
  }, deps);
  return {
    started,
    completed: await completeMcpOAuthAuthorization({ code: 'the-code', state: started.state, ...(iss !== undefined ? { iss } : {}) }, deps),
  };
}

async function rejects(promise: Promise<unknown>, code: string, reason?: string): Promise<McpOAuthError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof McpOAuthError, String(error));
    assert.equal(error.code, code, error.message);
    if (reason) assert.equal(error.clientRequirement?.reason, reason);
    return error;
  }
  assert.fail(`expected ${code}`);
}

test('a public app the person registered signs in with its client ID and no secret', async () => {
  const server = fakeServer({ authMethods: ['none'] });
  const deps = dependencies(server.fetchFn);
  const { started } = await signIn(deps, { clientId: CLIENT_ID, expectedIssuer: ISSUER });
  assert.equal(started.authorizationUrl.origin, ISSUER);
  assert.equal(started.authorizationUrl.searchParams.get('client_id'), CLIENT_ID);
  const [exchange] = server.tokenRequests;
  assert.equal(exchange?.body.get('client_id'), CLIENT_ID);
  assert.equal(exchange?.body.has('client_secret'), false);
  assert.equal(exchange?.authorization, undefined);
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: ISSUER, secretSaved: false });
  assert.equal(await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, deps), 'access-1');
});

test('a confidential app sends its secret by HTTP Basic when the server takes it, and never in the body', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic', 'client_secret_post'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  const [exchange] = server.tokenRequests;
  assert.equal(exchange?.authorization, `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
  assert.equal(exchange?.body.has('client_secret'), false);
});

test('a confidential app sends its secret in the body when that is the only way the server lists', async () => {
  const server = fakeServer({ authMethods: ['client_secret_post'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  const [exchange] = server.tokenRequests;
  assert.equal(exchange?.authorization, undefined);
  assert.equal(exchange?.body.get('client_secret'), CLIENT_SECRET);
  // The refresh authenticates the same way, with the same app.
  const refreshed = await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, now: () => 1_700_000_000_000 + 120_000,
  });
  assert.equal(refreshed, 'access-2');
  assert.equal(server.tokenRequests[1]?.body.get('client_secret'), CLIENT_SECRET);
  assert.equal(server.tokenRequests[1]?.body.get('grant_type'), 'refresh_token');
});

test('the secret lives only in the encrypted realm, never in a plaintext settings row', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  for (const key of mcpOAuthSettingKeys(REF)) {
    const plain = await deps.settings.raw.getSetting(key);
    assert.ok(!plain?.includes(CLIENT_SECRET), `${key} holds no plaintext secret`);
  }
  assert.ok(!JSON.stringify(await readRegisteredMcpOAuthClient(REF, deps.settings)).includes(CLIENT_SECRET));
});

test('a blank secret keeps the one saved for the same app at the same issuer, and no other', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  await signIn(deps, { clientId: CLIENT_ID, expectedIssuer: ISSUER });
  assert.equal(server.tokenRequests[1]?.authorization, `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
  // Another client ID never carries the saved secret: with none typed it is a public client, which this server refuses.
  await rejects(startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: 'another-app', expectedIssuer: ISSUER },
  }, deps), 'oauth_client_required', 'secret_required');
});

test('a sign-in from a door with no client fields reuses the saved app at its own issuer', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  const { started } = await signIn(deps, undefined);
  assert.equal(started.authorizationUrl.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(server.tokenRequests.length, 2);
});

test('the page must show the authorization server before a secret goes to it', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  const error = await rejects(startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
  }, deps), 'oauth_client_required', 'confirm_issuer');
  assert.equal(error.clientRequirement?.issuer, ISSUER);
  assert.equal(server.tokenRequests.length, 0);
  assert.equal(await readRegisteredMcpOAuthClient(REF, deps.settings), undefined, 'nothing saved');
});

test('an issuer change requires the app again, and a secret saved for the old issuer never goes to the new one', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic', 'none'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  server.moveTo(OTHER_ISSUER);
  const viaAdmin = await rejects(startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps),
    'oauth_client_required', 'issuer_changed');
  assert.equal(viaAdmin.clientRequirement?.issuer, OTHER_ISSUER);
  await rejects(startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: ISSUER },
  }, deps), 'oauth_client_required', 'issuer_changed');
  // The person confirms the new issuer without retyping the secret: the old one stays behind.
  const started = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: OTHER_ISSUER },
  }, deps);
  assert.equal(started.authorizationUrl.origin, OTHER_ISSUER);
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: OTHER_ISSUER, secretSaved: false });
});

test('a server that registers no client itself asks for the person\'s app instead of failing', async () => {
  const server = fakeServer({ authMethods: ['client_secret_post'] });
  const deps = dependencies(server.fetchFn);
  const error = await rejects(startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps),
    'oauth_client_required', 'no_registration');
  assert.equal(error.clientRequirement?.issuer, ISSUER);
});

test('the person\'s app wins over dynamic registration and CIMD', async () => {
  const server = fakeServer({ authMethods: ['none'], registration: true, cimd: true });
  const deps = dependencies(server.fetchFn);
  const { started } = await signIn(deps, { clientId: CLIENT_ID, expectedIssuer: ISSUER });
  assert.equal(started.authorizationUrl.searchParams.get('client_id'), CLIENT_ID);
});

test('connect_service\'s client ID is saved for the page, bound to the issuer inspection found, and a retry keeps a saved secret', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await saveRegisteredMcpOAuthClientId(REF, { clientId: CLIENT_ID, issuer: ISSUER }, deps.settings, 'system');
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: ISSUER, secretSaved: false });
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  await saveRegisteredMcpOAuthClientId(REF, { clientId: CLIENT_ID, issuer: ISSUER }, deps.settings, 'system');
  assert.equal((await readRegisteredMcpOAuthClient(REF, deps.settings))?.secretSaved, true);
  // Without an issuer, the page has none to show, so the first sign-in shows the one it finds.
  const fresh = dependencies(server.fetchFn);
  await saveRegisteredMcpOAuthClientId(REF, { clientId: CLIENT_ID }, fresh.settings, 'system');
  await rejects(startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, fresh),
    'oauth_client_required', 'confirm_issuer');
});

test('invalid_client on the code exchange says the app was rejected and forgets only its secret', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: 'the-right-one' });
  const deps = dependencies(server.fetchFn);
  const started = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER },
  }, deps);
  const error = await rejects(completeMcpOAuthAuthorization({ code: 'the-code', state: started.state }, deps), 'oauth_client_rejected');
  assert.equal(error.message, 'The service rejected the OAuth app\'s client ID or secret');
  assert.ok(error.callbackContext, 'the callback can still route the person back');
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: ISSUER, secretSaved: false });
});

test('invalid_client from Chickpea\'s own registration is not the person\'s app', async () => {
  const server = fakeServer({ authMethods: ['none'], registration: true });
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === '/register') {
      return Response.json({ client_id: 'dcr-client', redirect_uris: [CALLBACK_URL] }, { status: 201 });
    }
    return server.fetchFn(request);
  };
  const deps = dependencies(fetchFn);
  const started = await startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps);
  await rejects(completeMcpOAuthAuthorization({ code: 'the-code', state: started.state }, deps), 'oauth_unavailable');
});

test('a refresh the server refuses as invalid_client keeps the app\'s client ID and issuer for the page, not its secret', async () => {
  let accept = true;
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!accept && new URL(request.url).pathname === '/token') return Response.json({ error: 'invalid_client' }, { status: 401 });
    return server.fetchFn(request);
  };
  const deps = dependencies(fetchFn);
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  accept = false;
  await rejects(resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, now: () => 1_700_000_000_000 + 120_000,
  }), 'reauthorization_required');
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: ISSUER, secretSaved: false });
});

// Defect caught: a person's app whose client ID is an https URL read as Chickpea's client metadata document on
// refresh, so invalid_client looked transient: the dead secret stayed and the sign-in was never asked for again.
test('a refresh refused as invalid_client asks again for an app whose client ID is an https URL', async () => {
  const clientId = 'https://apps.example.test/clients/reports';
  let accept = true;
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET, clientId });
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!accept && new URL(request.url).pathname === '/token') return Response.json({ error: 'invalid_client' }, { status: 401 });
    return server.fetchFn(request);
  };
  const deps = dependencies(fetchFn);
  await signIn(deps, { clientId, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  accept = false;
  await rejects(resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, now: () => 1_700_000_000_000 + 120_000,
  }), 'reauthorization_required');
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId, issuer: ISSUER, secretSaved: false });
});

// Defect caught: a refresh that can't read the client record guessing its kind by shape, so a person's colon-ID
// app sent its ID raw, drew invalid_client, and lost its sign-in over a read that may work a moment later.
test('a refresh that can\'t read the app\'s client record now fails as unavailable and keeps the sign-in; one that never opens ends it', async () => {
  const colonId = 'tenant:app-0001';
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET, clientId: colonId });
  const deps = dependencies(server.fetchFn);
  await signIn(deps, { clientId: colonId, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  const [clientKey, , tokenKey] = mcpOAuthSettingKeys(REF);
  const unreadable = new Proxy(deps.settings, {
    get(target, property) {
      if (property === 'getSetting') {
        return async (key: string) => {
          if (key === clientKey) throw new Error('settings unavailable');
          return target.getSetting(key);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await rejects(resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, settings: unreadable, now: () => 1_700_000_000_000 + 120_000,
  }), 'oauth_unavailable');
  assert.equal(server.tokenRequests.length, 1, 'nothing was sent with a guessed client kind');
  assert.ok(await deps.settings.getSetting(tokenKey), 'the sign-in stays for a later refresh');

  // An envelope that will never open is a record that is gone: the token's own client decides, and the sign-in ends.
  const neverOpens = new Proxy(deps.settings, {
    get(target, property) {
      if (property === 'getSetting') {
        return async (key: string) => {
          if (key === clientKey) throw Object.assign(new Error('A stored connection secret could not be read.'), { name: 'ConnectionSecretUnreadableError' });
          return target.getSetting(key);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await rejects(resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, settings: neverOpens, now: () => 1_700_000_000_000 + 120_000,
  }), 'reauthorization_required');
});

// Defect caught: client_secret_basic joining a client ID that holds a colon as it is, so the server reads a shorter ID.
test('a person\'s app whose client ID has a colon is sent as RFC 6749 encodes it; any other client keeps the header it had', async () => {
  const colonId = 'tenant:app-0001';
  const secret = `${CLIENT_SECRET}+/=`;
  const colon = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: secret, clientId: colonId });
  const deps = dependencies(colon.fetchFn);
  await signIn(deps, { clientId: colonId, clientSecret: secret, expectedIssuer: ISSUER });
  await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-1' }, {
    ...deps, now: () => 1_700_000_000_000 + 120_000,
  });
  const encoded = `Basic ${btoa(`tenant%3Aapp-0001:${CLIENT_SECRET}%2B%2F%3D`)}`;
  assert.deepEqual(colon.tokenRequests.map(({ body, authorization }) => [body.get('grant_type'), authorization]), [
    ['authorization_code', encoded],
    ['refresh_token', encoded],
  ]);

  const plain = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  await signIn(dependencies(plain.fetchFn), { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  assert.equal(plain.tokenRequests[0]!.authorization, `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`, 'the SDK\'s own header');

  // A server that takes the secret in the body gets it there, as before.
  const post = fakeServer({ authMethods: ['client_secret_post'], acceptSecret: secret, clientId: colonId });
  await signIn(dependencies(post.fetchFn), { clientId: colonId, clientSecret: secret, expectedIssuer: ISSUER });
  assert.deepEqual([post.tokenRequests[0]!.authorization, post.tokenRequests[0]!.body.get('client_id')], [undefined, colonId]);

  // A registration a server issued with a colon keeps the header the SDK sends: that server may read it raw today.
  const issued = { client_id: 'dcr:client-1', client_secret: secret };
  const authorizations: Array<string | undefined> = [];
  const registering = fakeServer({ authMethods: ['client_secret_basic'], registration: true });
  const dcr = dependencies(async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === '/register') return Response.json({ ...issued, redirect_uris: [CALLBACK_URL] }, { status: 201 });
    if (pathname === '/token') {
      authorizations.push(request.headers.get('authorization') ?? undefined);
      return Response.json({ access_token: 'access-dcr', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-dcr' });
    }
    return registering.fetchFn(request);
  });
  await signIn(dcr, undefined);
  await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken: 'access-dcr' }, {
    ...dcr, now: () => 1_700_000_000_000 + 120_000,
  });
  assert.deepEqual(authorizations, [`Basic ${btoa(`dcr:client-1:${secret}`)}`, `Basic ${btoa(`dcr:client-1:${secret}`)}`]);
});

test('RFC 9207: a response naming another issuer is refused before any exchange', async () => {
  const server = fakeServer({ authMethods: ['none'] });
  const deps = dependencies(server.fetchFn);
  const started = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: ISSUER },
  }, deps);
  const error = await rejects(completeMcpOAuthAuthorization({ code: 'the-code', state: started.state, iss: OTHER_ISSUER }, deps),
    'oauth_issuer_mismatch');
  assert.ok(!error.message.includes(OTHER_ISSUER), 'the other server\'s answer is not repeated');
  assert.equal(server.tokenRequests.length, 0);
  // The attempt stays: the right server's answer still finishes it.
  await completeMcpOAuthAuthorization({ code: 'the-code', state: started.state, iss: ISSUER }, deps);
  assert.equal(server.tokenRequests.length, 1);
});

test('RFC 9207: a matching iss signs in, compared exactly; none is accepted unless the server says it always sends one', async () => {
  const quiet = fakeServer({ authMethods: ['none'] });
  await signIn(dependencies(quiet.fetchFn), { clientId: CLIENT_ID, expectedIssuer: ISSUER }, ISSUER);
  await signIn(dependencies(quiet.fetchFn), { clientId: CLIENT_ID, expectedIssuer: ISSUER }, null);
  const deps = dependencies(quiet.fetchFn);
  const started = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: ISSUER },
  }, deps);
  await rejects(completeMcpOAuthAuthorization({ code: 'the-code', state: started.state, iss: `${ISSUER}/` }, deps), 'oauth_issuer_mismatch');

  const announced = fakeServer({ authMethods: ['none'], issParameter: true });
  const strict = dependencies(announced.fetchFn);
  const strictStart = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: ISSUER },
  }, strict);
  await rejects(completeMcpOAuthAuthorization({ code: 'the-code', state: strictStart.state, iss: null }, strict), 'oauth_issuer_mismatch');
  // A caller that doesn't read the response's parameters checks nothing, as before.
  await signIn(dependencies(announced.fetchFn), { clientId: CLIENT_ID, expectedIssuer: ISSUER });
});

test('RFC 9207: an error answer from another issuer cancels nothing', async () => {
  const server = fakeServer({ authMethods: ['none'] });
  let cancelled = 0;
  const deps = { ...dependencies(server.fetchFn), onAuthorizationCancelled: () => { cancelled += 1; } };
  const started = await startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, expectedIssuer: ISSUER },
  }, deps);
  await rejects(cancelMcpOAuthAuthorization(started.state, deps, OTHER_ISSUER), 'oauth_issuer_mismatch');
  assert.equal(cancelled, 0);
  await completeMcpOAuthAuthorization({ code: 'the-code', state: started.state, iss: ISSUER }, deps);
  assert.equal(server.tokenRequests.length, 1, 'the attempt survived the foreign answer');
});

test('a client ID or secret that is not printable ASCII is refused before any request', async () => {
  const server = fakeServer({ authMethods: ['none'] });
  const deps = dependencies(server.fetchFn);
  for (const registeredClient of [
    { clientId: 'has\nnewline', expectedIssuer: ISSUER },
    { clientId: CLIENT_ID, clientSecret: 'tab\there', expectedIssuer: ISSUER },
    { clientId: 'x'.repeat(513), expectedIssuer: ISSUER },
  ]) {
    await rejects(startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL, registeredClient }, deps),
      'oauth_unavailable');
  }
  assert.equal(server.tokenRequests.length, 0);
});

test('a secret goes to a token endpoint on another host only once the page has shown that host', async () => {
  const tokenOrigin = 'https://tokens.elsewhere.test';
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET, tokenOrigin });
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    // The token endpoint lives on another host; the fake answers it there.
    return server.fetchFn(new URL(request.url).origin === tokenOrigin ? new Request(`${ISSUER}/token`, request) : request);
  };
  const deps = dependencies(fetchFn);
  const unseen = await rejects(startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER },
  }, deps), 'oauth_client_required', 'confirm_token_endpoint');
  assert.equal(unseen.clientRequirement?.tokenEndpointHost, 'tokens.elsewhere.test');
  assert.equal(server.tokenRequests.length, 0);
  await rejects(startMcpOAuthAuthorization({
    ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    registeredClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER, expectedTokenEndpointHost: 'tokens.other.test' },
  }, deps), 'oauth_client_required', 'confirm_token_endpoint');
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER, expectedTokenEndpointHost: 'tokens.elsewhere.test' });
  assert.equal(server.tokenRequests.length, 1);
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings),
    { clientId: CLIENT_ID, issuer: ISSUER, tokenEndpointHost: 'tokens.elsewhere.test', secretSaved: true });
  // The saved app goes on to the host the person saw, with no page in between.
  await signIn(deps, undefined);
  assert.equal(server.tokenRequests.length, 2);
  // A public client sends no secret, so it needs no confirmation.
  const publicServer = fakeServer({ authMethods: ['none'], tokenOrigin });
  const publicFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    return publicServer.fetchFn(new URL(request.url).origin === tokenOrigin ? new Request(`${ISSUER}/token`, request) : request);
  };
  await signIn(dependencies(publicFetch), { clientId: CLIENT_ID, expectedIssuer: ISSUER });
});

test('a registration saved while the server offered one is reused after it stops offering registration', async () => {
  const server = fakeServer({ authMethods: ['none'], registration: true });
  const deps = dependencies(server.fetchFn);
  const first = await startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps);
  assert.equal(first.authorizationUrl.searchParams.get('client_id'), 'dcr-client-1');
  server.stopRegistering();
  const again = await startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps);
  assert.equal(again.authorizationUrl.searchParams.get('client_id'), 'dcr-client-1');
  assert.equal(server.registrations(), 1);
});

test('a client record from before client kinds reads by its shape: a registration is reused, and no app shows', async () => {
  const server = fakeServer({ authMethods: ['none'], registration: true });
  const deps = dependencies(server.fetchFn);
  const [clientKey] = mcpOAuthSettingKeys(REF);
  await deps.settings.setSetting(clientKey, JSON.stringify({
    authorizationServerUrl: ISSUER, callbackUrl: CALLBACK_URL, clientInformation: { client_id: 'registered-before' },
  }));
  assert.equal(await readRegisteredMcpOAuthClient(REF, deps.settings), undefined);
  const started = await startMcpOAuthAuthorization({ ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL }, deps);
  assert.equal(started.authorizationUrl.searchParams.get('client_id'), 'registered-before');
  assert.equal(server.registrations(), 0);
});

test('a retried connect_service never replaces an app a sign-in already used', async () => {
  const server = fakeServer({ authMethods: ['client_secret_basic'], acceptSecret: CLIENT_SECRET });
  const deps = dependencies(server.fetchFn);
  await saveRegisteredMcpOAuthClientId(REF, { clientId: 'typo', issuer: ISSUER }, deps.settings, 'system');
  await signIn(deps, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: ISSUER });
  await saveRegisteredMcpOAuthClientId(REF, { clientId: 'typo', issuer: ISSUER }, deps.settings, 'system');
  assert.deepEqual(await readRegisteredMcpOAuthClient(REF, deps.settings), { clientId: CLIENT_ID, issuer: ISSUER, secretSaved: true });
});
