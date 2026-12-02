import assert from 'node:assert/strict';
import test from 'node:test';

import * as v from 'valibot';

import {
  createConnectionScopedFetch,
  createConnectorScopedBash,
  DEFAULT_EGRESS_POLICY,
  type ConnectorToken,
  type ResolvedApiConnection,
} from '../src/config/egress.ts';
import {
  clientCredentialsClient,
  customApiOAuthClientRaw,
  CustomApiTokenError,
  oauthClientBinding,
} from '../src/config/api-oauth-custom.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { ConnectionAccount } from '../src/config/types.ts';
import { buildConnectionAccess } from '../src/connections/access.ts';
import { customSignInToken } from '../src/connections/connection-token.ts';
import { createConnectionRequestTool } from '../src/connections/request-tool.ts';
import { secretForms } from '../src/connections/response.ts';

/**
 * U8-2: a custom API's client-credentials token goes on each request at the
 * placement point U6b-3 added (config/egress.ts), after every check, and comes
 * off everything that comes back. Synthetic values only.
 */

const HOST = 'api.parcels.example.com';
const TOKEN_URL = 'https://auth.parcels-id.example.net/oauth/token';
const ACCOUNT_ID = 'connection_parcels';
const ATTEMPT = '4d9f3a2b-0c5e-4f8a-9b7d-2e3f4a5b6c7d';
const [CLIENT_KEY, , TOKENS_KEY] = apiOAuthSettingKeys(connectionAccountOAuthRef(ACCOUNT_ID));

/** A token that hands out `values` in turn and records each renewal it was asked for. */
function stubToken(...values: string[]): ConnectorToken & { asked: Array<string | undefined> } {
  const sent: string[] = [];
  const asked: Array<string | undefined> = [];
  let index = 0;
  return {
    header: 'Authorization', prefix: 'Bearer ', sent, asked,
    async current(rejected) {
      asked.push(rejected);
      if (rejected !== undefined) index = Math.min(index + 1, values.length - 1);
      const value = values[index]!;
      if (!sent.includes(value)) sent.push(value);
      return value;
    },
  };
}

function connector(token: ConnectorToken): ResolvedApiConnection {
  return { allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'Authorization', token, allowedMethods: ['GET', 'HEAD', 'POST'] };
}

interface Sent { url: string; authorization: string | null; body?: string }

/** Stub the platform fetch: DoH answers a public address, and `respond` answers every other request. */
async function withStubbedNetwork<T>(respond: (sent: Sent) => Response | Promise<Response>, run: (sent: Sent[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    const record: Sent = { url, authorization: new Headers(init?.headers).get('authorization') };
    sent.push(record);
    return respond(record);
  }) as typeof fetch;
  try {
    return await run(sent);
  } finally {
    globalThis.fetch = previous;
  }
}

function assertNoToken(value: unknown, label: string, ...tokens: string[]): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const token of tokens) {
    for (const form of secretForms(token)) assert.ok(!text.includes(form), `${label} holds ${token} as ${form}: ${text}`);
  }
}

function requestTool(token: ConnectorToken) {
  const tool = createConnectionRequestTool({
    agentId: 'agent_parcels',
    resolveAccess: async () => buildConnectionAccess(
      [{ policy: { id: 'parcels', displayName: 'Parcels', headerName: 'Authorization' }, connectors: [connector(token)] }],
      { cloudflare: true, timeoutMs: 60_000 },
    ),
    log: () => undefined,
  });
  return async (data: Record<string, unknown>): Promise<any> => {
    const parsed = v.parse(tool.input as v.GenericSchema, data);
    const result = await (tool.run as (context: unknown) => Promise<{ output: unknown }>)({
      data: parsed, toolCallId: 'call_1', log: { info() {}, warn() {}, error() {} },
    });
    return JSON.parse(JSON.stringify(result.output));
  };
}

// Defect caught: a token placed before the route and method checks, or a request with no token at all.
test('the token goes in its header after the checks, and a refused URL or method never asks for one', async () => {
  const token = stubToken('synthetic-parcels-token-1');
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    const fetch = (await createConnectionScopedFetch([connector(token)], { cloudflare: true, timeoutMs: 5_000 }))!;
    const answered = await fetch(`https://${HOST}/v1/me`);
    assert.equal(answered.status, 200);
    assert.equal(sent[0]!.authorization, 'Bearer synthetic-parcels-token-1');
    await assert.rejects(fetch(`https://${HOST}/v2/me`), { name: 'BlockedUrlError' });
    await assert.rejects(fetch(`https://${HOST}/v1/me`, { method: 'DELETE' }), { name: 'MethodNotAllowedError' });
    assert.equal(sent.length, 1);
    assert.deepEqual(token.asked, [undefined], 'only the request that left asked for a token');
  });
});

// Defect caught: a 401 that sends the request again with the same token, again and again, or a stream sent twice.
test('a 401 renews the token and sends the request once more, but a streamed body only once, saying so', async () => {
  const token = stubToken('synthetic-parcels-token-old', 'synthetic-parcels-token-new');
  await withStubbedNetwork(
    ({ authorization }) => authorization === 'Bearer synthetic-parcels-token-new'
      ? Response.json({ ok: true }) : new Response('expired', { status: 401 }),
    async (sent) => {
      const fetch = (await createConnectionScopedFetch([connector(token)], { cloudflare: true, timeoutMs: 5_000 }))!;
      const retried = await fetch(`https://${HOST}/v1/shipments`, { method: 'POST', body: new TextEncoder().encode('{"a":1}') });
      assert.equal(retried.status, 200);
      assert.deepEqual(sent.map(({ authorization }) => authorization),
        ['Bearer synthetic-parcels-token-old', 'Bearer synthetic-parcels-token-new']);
      assert.deepEqual(token.asked, [undefined, 'synthetic-parcels-token-old']);
    },
  );
  const streamed = stubToken('synthetic-parcels-token-a', 'synthetic-parcels-token-b');
  await withStubbedNetwork(() => new Response('expired', { status: 401 }), async (sent) => {
    const fetch = (await createConnectionScopedFetch([connector(streamed)], { cloudflare: true, timeoutMs: 5_000 }))!;
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.close(); } });
    const answered = await fetch(`https://${HOST}/v1/upload`, { method: 'POST', body });
    assert.equal(answered.status, 401);
    assert.equal(answered.tokenRenewedNotResent, true, 'the answer says the token was renewed and the upload not sent again');
    assert.equal(sent.length, 1);
    assert.deepEqual(streamed.asked, [undefined, 'synthetic-parcels-token-a'], 'the token was still renewed for the next try');
  });
  const unchanged = stubToken('synthetic-parcels-token-same');
  await withStubbedNetwork(() => new Response('no', { status: 401 }), async (sent) => {
    const fetch = (await createConnectionScopedFetch([connector(unchanged)], { cloudflare: true, timeoutMs: 5_000 }))!;
    assert.equal((await fetch(`https://${HOST}/v1/me`)).status, 401);
    assert.equal(sent.length, 1, 'a renewal that gives the same token sends nothing again');
  });
});

// Defect caught: a token the service echoes reaching the model through the URL, Location, Link, body or an error.
test('no token appears in a result, a location, a link or an error', async () => {
  const old = 'synthetic-parcels-token-old';
  const fresh = 'synthetic-parcels-token-new';
  const token = stubToken(old, fresh);
  await withStubbedNetwork(({ authorization }) => authorization === `Bearer ${old}`
    ? new Response(`bad token ${old}`, { status: 401, headers: { 'www-authenticate': `Bearer error="invalid_token" token="${old}"` } })
    : Response.json({ echo: fresh, old, escaped: JSON.stringify(fresh) }, {
      headers: {
        location: `https://${HOST}/v1/items/9?access_token=${encodeURIComponent(fresh)}`,
        link: `<https://${HOST}/v1/items?page=2&t=${fresh}>; rel="next"`,
      },
    }), async () => {
    const output = await requestTool(token)({ url: `https://${HOST}/v1/items` });
    assert.equal(output.ok, true, JSON.stringify(output));
    assertNoToken(output, 'the result', old, fresh);
  });
  // The connection fetch itself, which the upload tool reads: its URL and every header come back without the token.
  const direct = stubToken('synthetic-parcels-token-direct');
  await withStubbedNetwork(() => Response.json({}, {
    headers: { location: `https://${HOST}/v1/x?t=synthetic-parcels-token-direct`, link: '<https://x/?synthetic-parcels-token-direct>' },
  }), async () => {
    const fetch = (await createConnectionScopedFetch([connector(direct)], { cloudflare: true, timeoutMs: 5_000 }))!;
    const answered = await fetch(`https://${HOST}/v1/me`);
    assertNoToken({ url: answered.url, headers: answered.headers }, 'the fetch\'s answer', 'synthetic-parcels-token-direct');
  });
  const failing = stubToken('synthetic-parcels-token-err');
  await withStubbedNetwork(() => { throw new TypeError(`connect failed with Bearer synthetic-parcels-token-err`); }, async () => {
    const fetch = (await createConnectionScopedFetch([connector(failing)], { cloudflare: true, timeoutMs: 5_000 }))!;
    await assert.rejects(fetch(`https://${HOST}/v1/me`), (error: Error) => {
      assertNoToken(error.message, 'the error', 'synthetic-parcels-token-err');
      return true;
    });
  });
});

test('the shell never mounts a connection whose token Chickpea gets', async () => {
  const token = stubToken('synthetic-parcels-token-shell');
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    const sandbox = await createConnectorScopedBash(DEFAULT_EGRESS_POLICY, true, [connector(token)]).createSandbox({} as never);
    const result = await sandbox.exec(`curl -sS https://${HOST}/v1/me`);
    assert.notEqual(result.exitCode, 0);
    assert.deepEqual(sent, []);
    assert.deepEqual(token.asked, [], 'no token was asked for');
  });
});

// Defect caught: each request minting its own token mid-turn, or a token used from before an edit.
test('concurrent requests through the turn\'s token share one renewal at expiry, and a token from another attempt is never sent', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const client = clientCredentialsClient({ clientId: 'parcels-m2m', clientSecret: 'synthetic-parcels-secret', tokenEndpoint: TOKEN_URL });
  const raw = customApiOAuthClientRaw(client);
  await settings.setSetting(CLIENT_KEY, raw);
  await settings.setSetting(TOKENS_KEY, JSON.stringify({
    provider: 'custom', grant: 'client_credentials', clientKind: 'registered', clientBinding: oauthClientBinding(raw),
    oauthAttemptId: ATTEMPT, accessToken: 'synthetic-parcels-token-expired', tokenType: 'Bearer', expiresIn: 60,
    obtainedAt: Date.now() - 120_000, tokenEndpoint: TOKEN_URL,
  }));
  let account: ConnectionAccount = {
    id: ACCOUNT_ID, workspaceId: 'T_P', ownerKind: 'team', createdByMembershipId: 'm', providerId: ACCOUNT_ID, label: 'Parcels',
    lifecycle: 'ready', secretRefId: 'secret_parcels', revision: 3,
    policy: {
      kind: 'api', allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
      allowedMethods: ['GET'], authMode: 'oauth', oauthProvider: 'custom', oauthGrant: 'client_credentials',
      oauthServer: { tokenEndpoint: TOKEN_URL }, oauthScopes: [], oauthAttemptId: ATTEMPT,
    },
    createdAt: 1, updatedAt: 1,
  } as ConnectionAccount;
  let mints = 0;
  const token = customSignInToken({
    header: 'Authorization', prefix: 'Bearer ', settings, account: async () => account,
    fetchFn: (input, init) => globalThis.fetch(input, init),
  });
  await withStubbedNetwork(async ({ url, authorization }) => {
    if (url === TOKEN_URL) {
      mints += 1;
      await new Promise((done) => setTimeout(done, 20));
      return Response.json({ access_token: `synthetic-parcels-token-minted-${mints}`, token_type: 'Bearer', expires_in: 3_600 });
    }
    return Response.json({ authorization });
  }, async (sent) => {
    const fetch = (await createConnectionScopedFetch([connector(token)], { cloudflare: true, timeoutMs: 5_000 }))!;
    const answers = await Promise.all([1, 2, 3].map(() => fetch(`https://${HOST}/v1/me`)));
    assert.equal(mints, 1, 'one renewal for three concurrent requests');
    assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200]);
    assert.ok(sent.filter(({ url }) => url !== TOKEN_URL).every(({ authorization }) => authorization === 'Bearer synthetic-parcels-token-minted-1'));
    // An edit rotates the attempt: the stored token is from another attempt now, and the account is pending.
    account = { ...account, lifecycle: 'pending', revision: 4, policy: { ...account.policy, oauthAttemptId: '5e0a4b3c-1d6f-4a9b-8c8e-3f4a5b6c7d8e' } as ConnectionAccount['policy'] };
    const before = sent.length;
    await assert.rejects(fetch(`https://${HOST}/v1/me`),
      (error) => error instanceof CustomApiTokenError && error.failure === 'not_usable', 'the token\'s own error, whole');
    assert.equal(sent.length, before, 'nothing was sent, and no token was minted');
  });
  settings.close();
});

// Defect caught (U8-2 review 1): a token request's error reached connection_request rebuilt without its failure, and
// the tool threw instead of telling the Agent why nothing was sent.
test('a token the service won\'t give tells the Agent why, and nothing is sent', async () => {
  const refused: ConnectorToken = {
    header: 'Authorization', prefix: 'Bearer ', sent: [],
    async current() {
      throw new CustomApiTokenError('client_rejected', { host: 'auth.parcels-id.example.net', status: 401, error: 'invalid_client' });
    },
  };
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    const output = await requestTool(refused)({ url: `https://${HOST}/v1/me` });
    assert.equal(output.ok, false, JSON.stringify(output));
    assert.equal(output.reason, 'token_unavailable');
    assert.match(output.message, /^Nothing was sent: Chickpea couldn't get a token for Parcels\. The service refused Parcels's OAuth app\./);
    assert.deepEqual(sent, []);
  });
});

// Defect caught (U8-3): for a person's sign-in with no usable token, as after a demotion took the account away, the
// runtime told the Agent to have the person re-enter the app's client ID and secret.
test('a person\'s sign-in with no usable token asks for a sign-in again, not the app', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const signIn = customSignInToken({
    header: 'Authorization', prefix: 'Bearer ', settings, account: async () => undefined, signsIn: true,
  });
  const app = customSignInToken({ header: 'Authorization', prefix: 'Bearer ', settings, account: async () => undefined });
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    const output = await requestTool(signIn)({ url: `https://${HOST}/v1/me` });
    assert.equal(output.reason, 'token_unavailable');
    assert.equal(output.message, 'Nothing was sent: Chickpea couldn\'t get a token for Parcels. Parcels has no sign-in Chickpea can use right now. Send the person a link to sign in again: reconnect_service, or request_setup in Slack.');
    const machine = await requestTool(app)({ url: `https://${HOST}/v1/me` });
    assert.match(machine.message as string, /has no OAuth app Chickpea can use right now\. Send the person a link to enter the app's client ID and secret again/);
    assert.deepEqual(sent, []);
  });
  settings.close();
});
