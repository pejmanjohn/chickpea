import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clientCredentialsClient,
  customApiOAuthClientRaw,
  CustomApiTokenError,
  CustomSignInDestinationChangedError,
  oauthClientBinding,
  parseCustomApiOAuthClient,
  parseCustomApiOAuthTokens,
  requestClientCredentialsToken,
  resolveCustomApiAccessToken,
  storeClientCredentialsApp,
  type CustomApiOAuthTokens,
} from '../src/config/api-oauth-custom.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { ConnectionAccount, ConnectionAccountApiPolicy } from '../src/config/types.ts';

const ACCOUNT_ID = 'connection_shipping';
const ATTEMPT = '4d9f3a2b-0c5e-4f8a-9b7d-2e3f4a5b6c7d';
const OTHER_ATTEMPT = '5e0a4b3c-1d6f-4a9b-8c8e-3f4a5b6c7d8e';
const TOKEN_URL = 'https://auth.shipping-id.example.net/oauth/token';
const [CLIENT_KEY, PENDING_KEY, TOKENS_KEY, LEASE_KEY] = apiOAuthSettingKeys(connectionAccountOAuthRef(ACCOUNT_ID));

const POLICY: ConnectionAccountApiPolicy = {
  kind: 'api', allowedHosts: ['api.shipping.example.com'], pathPrefixes: ['/'], headerName: 'Authorization',
  headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'oauth', oauthProvider: 'custom',
  oauthGrant: 'client_credentials', oauthServer: { tokenEndpoint: TOKEN_URL, audience: 'https://api.shipping.example.com' },
  oauthScopes: ['shipments:read'], oauthAttemptId: ATTEMPT,
};

function account(overrides: Partial<ConnectionAccount> = {}, policy: Partial<ConnectionAccountApiPolicy> = {}): ConnectionAccount {
  return {
    id: ACCOUNT_ID, workspaceId: 'T_SHIP', ownerKind: 'team', createdByMembershipId: 'membership_owner', providerId: ACCOUNT_ID,
    label: 'Shipping', lifecycle: 'ready', secretRefId: 'secret_shipping', revision: 4, policy: { ...POLICY, ...policy },
    ...overrides,
  } as ConnectionAccount;
}

const CLIENT = clientCredentialsClient({ clientId: 'ship:m2m', clientSecret: 'synthetic-client-secret', tokenEndpoint: TOKEN_URL });
const CLIENT_RAW = customApiOAuthClientRaw(CLIENT);

function bundle(overrides: Partial<CustomApiOAuthTokens> = {}): CustomApiOAuthTokens {
  return {
    provider: 'custom', grant: 'client_credentials', clientKind: 'registered', clientBinding: oauthClientBinding(CLIENT_RAW),
    oauthAttemptId: ATTEMPT, accessToken: 'synthetic-access-old', tokenType: 'Bearer', expiresIn: 3_600,
    obtainedAt: 1_000_000, tokenEndpoint: TOKEN_URL, ...overrides,
  };
}

interface Sent { url: string; authorization: string | null; body: URLSearchParams }

/** A token endpoint: each request is recorded, and answered by `answer` in turn. */
function tokenEndpoint(...answers: Array<(sent: Sent) => Response | Promise<Response>>) {
  const sent: Sent[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const record = { url: request.url, authorization: request.headers.get('authorization'), body: new URLSearchParams(await request.text()) };
    sent.push(record);
    const answer = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    return answer(record);
  }) as typeof fetch;
  return { sent, fetchFn };
}

const token = (accessToken: string, extra: Record<string, unknown> = {}) => () =>
  Response.json({ access_token: accessToken, token_type: 'bearer', expires_in: 3_600, ...extra });
const oauthError = (status: number, error: string) => () => Response.json({ error }, { status });

async function settingsWith(entries: Record<string, string>) {
  const settings = new SqliteSettingsStore(':memory:');
  for (const [key, value] of Object.entries(entries)) await settings.setSetting(key, value);
  return settings;
}

test('a token request sends the app in Basic, each half form-encoded, and the form body once more on invalid_client', async () => {
  const endpoint = tokenEndpoint(oauthError(401, 'invalid_client'), token('synthetic-access'));
  const result = await requestClientCredentialsToken({
    tokenEndpoint: TOKEN_URL, clientId: 'ship:m2m', clientSecret: 'p@ss word', scopes: ['shipments:read', 'rates:read'],
    audience: 'https://api.shipping.example.com',
  }, { fetchFn: endpoint.fetchFn });
  assert.deepEqual(result, { token: { accessToken: 'synthetic-access', expiresIn: 3_600 }, method: 'client_secret_post' });
  assert.equal(endpoint.sent.length, 2);
  assert.equal(endpoint.sent[0]!.authorization, `Basic ${btoa('ship%3Am2m:p%40ss+word')}`);
  assert.deepEqual(Object.fromEntries(endpoint.sent[0]!.body), {
    grant_type: 'client_credentials', scope: 'shipments:read rates:read', audience: 'https://api.shipping.example.com',
  });
  assert.equal(endpoint.sent[1]!.authorization, null);
  assert.equal(endpoint.sent[1]!.body.get('client_secret'), 'p@ss word');
  assert.ok(endpoint.sent.every(({ url }) => url === TOKEN_URL), 'both to the same endpoint');
});

test('a redirect from the token endpoint is refused and never followed', async () => {
  const endpoint = tokenEndpoint(() => new Response(null, { status: 302, headers: { Location: 'https://auth.shipping-id.example.net/elsewhere' } }));
  await assert.rejects(
    requestClientCredentialsToken({ tokenEndpoint: TOKEN_URL, clientId: 'ship', clientSecret: 'synthetic-client-secret', scopes: [] }, { fetchFn: endpoint.fetchFn }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'redirected' && error.evidence.status === 302,
  );
  assert.equal(endpoint.sent.length, 1, 'the secret went to the token URL only');
});

test('a token endpoint\'s failures read by what they mean, and none carries the secret', async () => {
  const cases: Array<[() => Response, string]> = [
    [oauthError(400, 'unauthorized_client'), 'grant_refused'],
    [oauthError(400, 'invalid_scope'), 'request_refused'],
    [() => new Response('<html>down</html>', { status: 503 }), 'unavailable'],
    [() => new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }), 'unavailable'],
    [() => Response.json({ access_token: 'synthetic-mac', token_type: 'mac' }), 'unsupported_token'],
    [() => Response.json({ token_type: 'bearer' }), 'unavailable'],
  ];
  for (const [answer, failure] of cases) {
    const endpoint = tokenEndpoint(answer);
    await assert.rejects(
      requestClientCredentialsToken({ tokenEndpoint: TOKEN_URL, clientId: 'ship', clientSecret: 'synthetic-client-secret', scopes: [], method: 'client_secret_basic' }, { fetchFn: endpoint.fetchFn }),
      (error) => error instanceof CustomApiTokenError && error.failure === failure && !error.message.includes('synthetic'),
      failure,
    );
  }
});

test('concurrent requests share one renewal when the token expires mid-turn', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(bundle()) });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const endpoint = tokenEndpoint(async () => { await held; return token('synthetic-access-new')(); });
  const now = 1_000_000 + 3_600_000; // the old token's expiry
  const resolve = () => resolveCustomApiAccessToken({ account: async () => account() }, {
    settings, fetchFn: endpoint.fetchFn, now: () => now, sleep: async () => { release(); await new Promise((done) => setTimeout(done, 1)); },
  });
  const tokens = await Promise.all([resolve(), resolve(), resolve()]);
  assert.deepEqual(tokens, ['synthetic-access-new', 'synthetic-access-new', 'synthetic-access-new']);
  assert.equal(endpoint.sent.length, 1, 'one renewal');
  const stored = parseCustomApiOAuthTokens((await settings.getSetting(TOKENS_KEY))!);
  assert.equal(stored?.oauthAttemptId, ATTEMPT);
  assert.equal(stored?.clientBinding, oauthClientBinding(CLIENT_RAW));
  assert.equal(await settings.getSetting(LEASE_KEY), undefined, 'the lease is released');
  settings.close();
});

test('a 401 renews its token once, and not again within a minute or after another request renewed it', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(bundle()) });
  const endpoint = tokenEndpoint(token('synthetic-access-new'));
  let now = 1_000_000 + 120_000;
  const resolve = (rejectedToken?: string) => resolveCustomApiAccessToken({ account: async () => account(), rejectedToken }, {
    settings, fetchFn: endpoint.fetchFn, now: () => now,
  });
  assert.equal(await resolve(), 'synthetic-access-old', 'a token inside its lifetime is used as stored');
  assert.equal(await resolve('synthetic-access-old'), 'synthetic-access-new', 'a 401 renews it');
  assert.equal(await resolve('synthetic-access-old'), 'synthetic-access-new', 'another 401 on the old token takes the renewed one');
  now += 30_000;
  assert.equal(await resolve('synthetic-access-new'), 'synthetic-access-new', 'a token minted less than a minute ago is not renewed');
  assert.equal(endpoint.sent.length, 1);
  settings.close();
});

test('a bundle or an account with no attempt is never used or renewed (R8)', async () => {
  const { oauthAttemptId: _attempt, ...withoutAttempt } = bundle();
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(withoutAttempt) });
  const endpoint = tokenEndpoint(token('synthetic-access-new'));
  assert.equal(parseCustomApiOAuthTokens(JSON.stringify(withoutAttempt)), undefined, 'a bundle without an attempt doesn\'t parse');
  const { oauthAttemptId: _accountAttempt, ...policyWithoutAttempt } = POLICY;
  const noAttempt = { ...account(), policy: policyWithoutAttempt };
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => noAttempt }, { settings, fetchFn: endpoint.fetchFn, now: () => 1_100_000 }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable',
  );
  assert.equal(endpoint.sent.length, 0, 'nothing is minted for an account with no attempt');
  await settings.setSetting(TOKENS_KEY, JSON.stringify(bundle({ oauthAttemptId: OTHER_ATTEMPT })));
  assert.equal(await resolveCustomApiAccessToken({ account: async () => account() }, {
    settings, fetchFn: endpoint.fetchFn, now: () => 1_100_000,
  }), 'synthetic-access-new', 'a token from another attempt is replaced, never used');
  settings.close();
});

test('a mint that races a hosts edit leaves no usable token', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW });
  let current = account();
  const endpoint = tokenEndpoint(async () => {
    // The edit lands during the mint: the fence deletes the app and rotates the attempt.
    current = account({ lifecycle: 'pending', revision: 5 }, { allowedHosts: ['api.elsewhere.example.com'], oauthAttemptId: OTHER_ATTEMPT });
    await settings.applySettingsPatch({ delete: [CLIENT_KEY, TOKENS_KEY] });
    return token('synthetic-access-raced')();
  });
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => current }, { settings, fetchFn: endpoint.fetchFn, now: () => 1_100_000 }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable',
  );
  assert.equal(await settings.getSetting(TOKENS_KEY), undefined, 'the raced token was never stored');

  // The same race where the app write lands after the fence's delete: the token is stored under the old attempt and never used.
  await settings.setSetting(CLIENT_KEY, CLIENT_RAW);
  await settings.setSetting(TOKENS_KEY, JSON.stringify(bundle({ accessToken: 'synthetic-access-raced', obtainedAt: 1_100_000 })));
  const later = tokenEndpoint(token('synthetic-access-new'));
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => current }, { settings, fetchFn: later.fetchFn, now: () => 1_100_000 }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable',
    'a pending account after the edit uses no token and mints none',
  );
  assert.equal(later.sent.length, 0);
  settings.close();
});

// Defect caught: a token minted while the attempt rotated, with the app record unchanged, handed to the request that
// asked for it: that request's route was admitted before the edit.
test('a mint whose attempt rotated meanwhile returns no token, even with the app record unchanged', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW });
  let current = account();
  const endpoint = tokenEndpoint(async () => {
    current = account({ revision: 5 }, { oauthAttemptId: OTHER_ATTEMPT });
    return token('synthetic-access-rotated')();
  });
  await assert.rejects(
    resolveCustomApiAccessToken({ account: async () => current }, { settings, fetchFn: endpoint.fetchFn, now: () => 1_100_000 }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable',
  );
  assert.equal(await settings.getSetting(TOKENS_KEY), undefined, 'and stores none');
  settings.close();
});

test('invalid_client forgets the secret and unauthorized_client keeps it, on the runtime path only', async () => {
  for (const [error, forgets] of [['invalid_client', true], ['unauthorized_client', false]] as const) {
    const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(bundle()) });
    const now = () => 1_000_000 + 3_600_000;
    // A check: it reports the refusal and changes nothing.
    await assert.rejects(resolveCustomApiAccessToken({ account: async () => account() }, {
      settings, fetchFn: tokenEndpoint(oauthError(400, error)).fetchFn, now,
    }), CustomApiTokenError);
    assert.equal(await settings.getSetting(CLIENT_KEY), CLIENT_RAW, `${error}: a check keeps the app`);
    // The runtime: it demotes, and invalid_client forgets the secret first.
    const refused: string[] = [];
    await assert.rejects(resolveCustomApiAccessToken({
      account: async () => account(),
      onRenewalRefused: async (_account, failure) => { refused.push(failure); },
    }, { settings, fetchFn: tokenEndpoint(oauthError(400, error)).fetchFn, now }), CustomApiTokenError);
    assert.deepEqual(refused, [error === 'invalid_client' ? 'client_rejected' : 'grant_refused']);
    const client = parseCustomApiOAuthClient((await settings.getSetting(CLIENT_KEY))!);
    assert.equal(client?.clientInformation.client_id, 'ship:m2m', `${error}: the client ID stays`);
    assert.equal(client?.clientInformation.client_secret === undefined, forgets, `${error}: the secret`);
    assert.equal(await settings.getSetting(TOKENS_KEY) === undefined, forgets);
    settings.close();
  }
});

// Defect caught (U8-2 reviews): a gateway's 401 with no OAuth error deleted a working secret.
test('a 401 that names no OAuth error turns the connection off and keeps the secret', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(bundle()) });
  const refused: string[] = [];
  await assert.rejects(resolveCustomApiAccessToken({
    account: async () => account(),
    onRenewalRefused: async (_account, failure) => { refused.push(failure); },
  }, { settings, fetchFn: tokenEndpoint(() => new Response('<html>401</html>', { status: 401 })).fetchFn, now: () => 1_000_000 + 3_600_000 }),
  (error) => error instanceof CustomApiTokenError && error.failure === 'client_rejected' && error.evidence.error === undefined);
  assert.deepEqual(refused, ['client_rejected']);
  assert.equal(parseCustomApiOAuthClient((await settings.getSetting(CLIENT_KEY))!)?.clientInformation.client_secret, 'synthetic-client-secret');
  settings.close();
});

test('a 5xx at the token endpoint never demotes or forgets anything', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW, [TOKENS_KEY]: JSON.stringify(bundle()) });
  const refused: string[] = [];
  await assert.rejects(resolveCustomApiAccessToken({
    account: async () => account(),
    onRenewalRefused: async (_account, failure) => { refused.push(failure); },
  }, { settings, fetchFn: tokenEndpoint(() => new Response('oops', { status: 502 })).fetchFn, now: () => 1_000_000 + 3_600_000 }),
  (error) => error instanceof CustomApiTokenError && error.failure === 'unavailable');
  assert.deepEqual(refused, []);
  assert.equal(await settings.getSetting(CLIENT_KEY), CLIENT_RAW);
  settings.close();
});

test('the secret goes only to the token endpoint the app was entered for', async () => {
  const settings = await settingsWith({ [CLIENT_KEY]: CLIENT_RAW });
  const endpoint = tokenEndpoint(token('synthetic-access-new'));
  const moved = account({}, { oauthServer: { tokenEndpoint: 'https://auth.attacker.example.org/token' } });
  await assert.rejects(resolveCustomApiAccessToken({ account: async () => moved }, { settings, fetchFn: endpoint.fetchFn, now: () => 1 }),
    (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable');
  assert.equal(endpoint.sent.length, 0);
  settings.close();
});

test('an app is stored only while the connection still sends its token where the page showed, and removed if it moved meanwhile', async () => {
  const settings = await settingsWith({ [PENDING_KEY]: 'stale', [LEASE_KEY]: 'stale' });
  const minted = { minted: { accessToken: 'synthetic-access', expiresIn: 60 }, tokenEndpoint: TOKEN_URL, oauthAttemptId: ATTEMPT, obtainedAt: 5 };
  await assert.rejects(storeClientCredentialsApp({
    agentEdit: 'system',
    settings, accountId: ACCOUNT_ID, expectedClientRaw: null, client: CLIENT, token: minted, retired: async () => undefined,
  }), CustomSignInDestinationChangedError, 'an unreadable connection stores nothing');
  assert.equal(await settings.getSetting(CLIENT_KEY), undefined);
  let reads = 0;
  await assert.rejects(storeClientCredentialsApp({
    agentEdit: 'system',
    settings, accountId: ACCOUNT_ID, expectedClientRaw: null, client: CLIENT, token: minted, retired: async () => (reads += 1) > 1,
  }), CustomSignInDestinationChangedError);
  assert.deepEqual(await settings.getSettings([CLIENT_KEY, TOKENS_KEY]), [undefined, undefined], 'removed after the edit moved it');
  await storeClientCredentialsApp({
    agentEdit: 'system',
    settings, accountId: ACCOUNT_ID, expectedClientRaw: null, client: CLIENT, token: minted, retired: async () => false,
  });
  const tokens = parseCustomApiOAuthTokens((await settings.getSetting(TOKENS_KEY))!);
  assert.deepEqual([tokens?.clientBinding, tokens?.oauthAttemptId], [oauthClientBinding(CLIENT_RAW), ATTEMPT]);
  assert.deepEqual(await settings.getSettings([PENDING_KEY, LEASE_KEY]), [undefined, undefined]);
  settings.close();
});
