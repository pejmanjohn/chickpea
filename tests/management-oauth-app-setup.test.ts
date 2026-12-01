import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  AGENT_ID,
  CHICKPEA_ORIGIN,
  createDoorFixture,
  signInWithOAuthApp,
  TARGET_HOST,
  TARGET_ORIGIN,
  withTargetNetwork,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { readRegisteredMcpOAuthClient } from '../src/config/mcp-oauth.ts';
import { FROZEN_MCP_SURFACE, NEXT_ONLY_NAMES } from '../src/management/mcp-v5/surface.ts';
import { FIVE_ZERO_TOOLS, servedTool } from '../src/management/mcp-v5/tools.ts';

/**
 * A custom MCP server whose service registers no client itself, signed in
 * with an OAuth app the person registered there: the setup page takes the
 * app, the sign-in uses it, and its secret goes nowhere else. Against the
 * gauntlet target in process, through Core's own doors.
 */

const SERVER_URL = `${TARGET_ORIGIN}/mcp/oauth-preregistered`;
const ISSUER = `${TARGET_ORIGIN}/oauth/preregistered`;
const REDIRECT_URI = `${CHICKPEA_ORIGIN}/oauth/callback`;
/** The issuer as the page names it: host and path, which picks the tenant on a shared host. */
const SIGNS_IN_AT = `${TARGET_HOST}/oauth/preregistered`;

async function world(t: TestContext, suffix: string) {
  const target = createGauntletTarget();
  t.after(() => target.closeStreams());
  const f = await createDoorFixture(`oauth-app-${suffix}`);
  t.after(() => f.close());
  return { f, run: <T>(work: () => Promise<T>) => withTargetNetwork(target, work) };
}

async function connect(f: DoorFixture, custom: Record<string, unknown>) {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const result = await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: agent.version, idempotencyKey: `connect-${JSON.stringify(custom).length}`,
    custom: { kind: 'mcp', name: 'Gauntlet', url: SERVER_URL, auth: 'sign_in', ...custom },
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent as { status: string; summary: string; setup: { url: string; setupToken: string } };
}

/** The person's browser on one setup link: one claimed session for every visit. */
async function open(f: DoorFixture, link: string) {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const setup = (await f.management.getSetup(setupId))!;
  const app = f.setupPage(setup.createdAt);
  const claimed = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability: url.hash.slice('#setup='.length) }),
  });
  assert.equal(claimed.status, 200);
  const cookie = claimed.headers.get('set-cookie') ?? '';
  return {
    setupId,
    page: async (query = '') => (await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}${query}`, { headers: { cookie } })).text(),
    post: (form: Record<string, string>) => app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/authorize`, {
      method: 'POST',
      headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    }),
    /** The provider signs the person in and sends them back; `iss` replaces what the callback carries. */
    signIn: async (departure: string, iss?: string) => {
      const authorization = /href="(https:[^"]+)"/.exec(departure.replaceAll('&amp;', '&'))?.[1];
      assert.ok(authorization, departure);
      const redirected = await globalThis.fetch(authorization, { redirect: 'manual' });
      assert.equal(redirected.status, 302, await redirected.clone().text());
      const callback = new URL(redirected.headers.get('location')!);
      if (iss !== undefined) callback.searchParams.set('iss', iss);
      const returned = await app.request(callback.href, { headers: { cookie } });
      assert.equal(returned.status, 303);
      return { authorizationUrl: new URL(authorization), landing: new URL(returned.headers.get('location')!, CHICKPEA_ORIGIN) };
    },
    status: async () => f.management.getSetup(setupId),
  };
}

function field(html: string, name: string): string | undefined {
  const match = new RegExp(`name="${name}"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="${name}"`).exec(html);
  return (match?.[1] ?? match?.[2])?.replaceAll('&amp;', '&');
}

async function account(f: DoorFixture) {
  const [found] = (await f.config.listConnectionAccounts(f.workspaceId)).filter(({ label }) => label === 'Gauntlet');
  assert.ok(found, 'the connection was added');
  return found;
}

test('with the app\'s client ID, the page shows it, where it signs in and the redirect URI to register, and signs in with the app', async (t) => {
  const { f, run } = await world(t, 'prefilled');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    assert.equal(added.status, 'needs_setup');
    assert.match(added.summary, /OAuth app: the page takes the app's client secret/);
    const browser = await open(f, added.setup.url);
    const html = await browser.page();
    assert.equal(field(html, 'clientId'), GAUNTLET.clientId);
    assert.equal(field(html, 'issuer'), ISSUER, 'the secret goes only to the server the page shows');
    assert.match(html, new RegExp(`<dt>Signs in at</dt><dd>${SIGNS_IN_AT}</dd>`));
    assert.doesNotMatch(html, /Client secret goes to/, 'the token endpoint is on the issuer\'s host');
    assert.match(html, new RegExp(`<dt>MCP server</dt><dd>${SERVER_URL}</dd>`));
    assert.equal(field(html, 'oauth-redirect-uri') ?? /id="oauth-redirect-uri" type="text" value="([^"]+)"/.exec(html)?.[1], REDIRECT_URI);
    assert.match(html, /<input type="password" name="clientSecret"/);
    assert.match(html, /<script nonce="setup">/, 'the copy button runs under the page\'s CSP');
    assert.doesNotMatch(html, /oauth_client|requires|oauthClientId/, 'no internal names on the page');

    const departure = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, issuer: ISSUER });
    assert.equal(departure.status, 200);
    const { authorizationUrl, landing } = await browser.signIn(await departure.text());
    assert.equal(authorizationUrl.searchParams.get('client_id'), GAUNTLET.clientId);
    assert.equal(landing.searchParams.get('status'), null, landing.href);
    assert.equal((await browser.status())?.status, 'completed');
    const ready = await account(f);
    assert.equal(ready.lifecycle, 'ready');
    assert.ok(ready.policy.kind === 'mcp' && ready.policy.discoveredTools.length > 0, 'its tools are listed');
  });
});

test('a server that registers no client, added without a client ID, opens at the app\'s fields', async (t) => {
  const { f, run } = await world(t, 'blank');
  await run(async () => {
    const added = await connect(f, {});
    assert.match(added.summary, /the page takes the app's client ID, and its client secret if it has one/);
    const html = await (await open(f, added.setup.url)).page();
    assert.equal(field(html, 'clientId'), '');
    assert.equal(field(html, 'issuer'), ISSUER);
  });
});

test('Continue on a server that registers no client asks for the app on the same page, and fails nothing', async (t) => {
  const { f, run } = await world(t, 'continue');
  await run(async () => {
    // As Slack and the frozen surface add it: no inspection, so no app recorded before the page.
    const agent = await f.config.getAgent(AGENT_ID);
    const applied = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'add', operations: [{
        itemId: 'add', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
        patch: { mcpServers: [{ id: 'gauntlet', displayName: 'Gauntlet', url: SERVER_URL, transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true, allowedTools: [] }] },
      }],
    } as never, `connect our Gauntlet MCP server at ${SERVER_URL}`);
    const held = (applied as { result: { outcomes: Array<{ proposalId?: string }> } }).result.outcomes[0]?.proposalId;
    if (held) await f.slackApprove(held);
    const setup = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'setup', operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: 'gauntlet' } }],
    } as never, 'set it up');
    const link = (setup as { result: { outcomes: Array<{ setupUrl: string }> } }).result.outcomes[0]!.setupUrl;
    const browser = await open(f, link);
    assert.doesNotMatch(await browser.page(), /name="clientId"/, 'a sign-in Chickpea may register itself for shows no app fields');
    const asked = await browser.post({});
    assert.equal(asked.status, 200);
    const html = await asked.text();
    assert.match(html, new RegExp(`${SIGNS_IN_AT} doesn&#39;t let Chickpea register itself`));
    assert.equal(field(html, 'issuer'), ISSUER);
    assert.equal((await browser.status())?.failureCode ?? undefined, undefined, 'the setup did not fail');
    const departure = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, issuer: ISSUER });
    const { landing } = await browser.signIn(await departure.text());
    assert.equal(landing.searchParams.get('status'), null);
    assert.equal((await account(f)).lifecycle, 'ready');
  });
});

test('a rejected secret says the service rejected the app, and the same link asks only for the app again', async (t) => {
  const { f, run } = await world(t, 'rejected');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const browser = await open(f, added.setup.url);
    const wrong = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: 'not-the-secret', issuer: ISSUER });
    const { landing } = await browser.signIn(await wrong.text());
    assert.equal(landing.searchParams.get('status'), 'failed');
    assert.equal((await browser.status())?.failureCode, 'oauth_client_rejected');
    const again = await browser.page();
    assert.match(again, /<p class="error">The service rejected the OAuth app&#39;s client ID or secret\./);
    assert.equal(field(again, 'clientId'), GAUNTLET.clientId, 'the client ID stays');
    assert.match(again, /Leave this blank if the app has no secret\./, 'the rejected secret is not kept');
    const status = (await f.mcpTool('get_setup_status', { setupToken: added.setup.setupToken })).structuredContent as
      { reason?: { code?: string; nextStep?: string } };
    assert.equal(status.reason?.code, 'oauth_client_rejected');
    assert.match(status.reason?.nextStep ?? '', /asks only for the app's client ID and secret/);
    // A new client or secret is no new destination: the link that failed still finishes the setup.
    const right = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, issuer: ISSUER });
    const retried = await browser.signIn(await right.text());
    assert.equal(retried.landing.searchParams.get('status'), null, retried.landing.href);
    assert.equal((await account(f)).lifecycle, 'ready');
  });
});

test('a sign-in answer naming another issuer is not used, and the page never repeats it', async (t) => {
  const { f, run } = await world(t, 'iss');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const browser = await open(f, added.setup.url);
    const departure = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, issuer: ISSUER });
    const { landing } = await browser.signIn(await departure.text(), 'https://attacker.example');
    assert.equal(landing.searchParams.get('status'), 'failed');
    assert.equal((await browser.status())?.failureCode, 'oauth_issuer_mismatch');
    const html = await browser.page();
    assert.match(html, /didn&#39;t come from the service the sign-in started at/);
    assert.doesNotMatch(html, /attacker/);
    assert.notEqual((await account(f)).lifecycle, 'ready');
  });
});

test('a page that showed another server sends no secret: it asks again for the server the sign-in found', async (t) => {
  const { f, run } = await world(t, 'moved');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const browser = await open(f, added.setup.url);
    const response = await browser.post({ clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, issuer: 'https://old-login.example' });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`Gauntlet now signs in at ${SIGNS_IN_AT}\\.`));
    assert.equal(field(html, 'issuer'), ISSUER);
    assert.doesNotMatch(html, /href="https:/, 'no sign-in started');
  });
});

test('what the page can\'t send is refused on the page, before anything is saved or started', async (t) => {
  const { f, run } = await world(t, 'invalid');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const browser = await open(f, added.setup.url);
    const response = await browser.post({ clientId: 'two\nlines', clientSecret: GAUNTLET.clientSecret, issuer: ISSUER });
    assert.equal(response.status, 422);
    const refused = await response.text();
    assert.match(refused, /Enter the app&#39;s client ID exactly as the service shows it/);
    assert.equal(field(refused, 'issuer'), ISSUER, 'the page still shows where it signs in');
    assert.equal((await account(f)).lifecycle, 'pending');
  });
});

test('the app\'s secret reaches no policy, tool result, export or log', async (t) => {
  const { f, run } = await world(t, 'secret');
  const logged: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[method];
    console[method] = (...args: unknown[]) => {
      logged.push(args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' '));
    };
    t.after(() => { console[method] = original; });
  }
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const page = await signInWithOAuthApp(f, added.setup.url, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret });
    assert.equal(page.kind, 'connected', page.sentence);
    const ready = await account(f);
    assert.ok(!JSON.stringify(ready).includes(GAUNTLET.clientSecret), 'not in the account or its policy');
    assert.ok(!JSON.stringify(await f.config.getAgent(AGENT_ID)).includes(GAUNTLET.clientSecret), 'not on the Agent');
    const results = [
      await f.mcpTool('get_agent', { agentId: AGENT_ID }),
      await f.mcpTool('get_setup_status', { setupToken: added.setup.setupToken }),
      await f.mcpTool('check_agent', { agentId: AGENT_ID }),
      await f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId: 'gauntlet' }),
      await f.mcpTool('export_agents', { agentIds: [AGENT_ID] }),
      await f.slackTool('inspect_workspace', {} as never, 'what does the Agent have?'),
    ];
    for (const result of results) assert.ok(!JSON.stringify(result).includes(GAUNTLET.clientSecret), JSON.stringify(result).slice(0, 200));
    // The page shows that a secret is saved, never the secret.
    const view = await readRegisteredMcpOAuthClient(connectionAccountOAuthRef(ready.id), f.settings);
    assert.deepEqual(view, { clientId: GAUNTLET.clientId, issuer: ISSUER, secretSaved: true });
  });
  assert.ok(logged.length > 0, 'the flow logged');
  assert.ok(!logged.some((line) => line.includes(GAUNTLET.clientSecret)), 'not in a log line');
});

test('a new server URL is a new destination: the app goes with the sign-in, and the page asks for it again', async (t) => {
  const { f, run } = await world(t, 'fence');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const page = await signInWithOAuthApp(f, added.setup.url, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret });
    assert.equal(page.kind, 'connected');
    const ready = await account(f);
    const ref = connectionAccountOAuthRef(ready.id);
    assert.ok(await readRegisteredMcpOAuthClient(ref, f.settings));
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const updated = await f.mcpTool('update_connection', {
      agentId: AGENT_ID, connectionId: 'gauntlet', version: agent.version, idempotencyKey: 'move',
      changes: { url: `${TARGET_ORIGIN}/mcp/oauth-dcr` },
    });
    assert.equal(updated.isError, undefined, JSON.stringify(updated));
    assert.equal(await readRegisteredMcpOAuthClient(ref, f.settings), undefined, 'the app and its secret are gone');
    assert.equal((await account(f)).lifecycle, 'pending');
  });
});

test('connect_service takes oauthClientId on next only, and only with a sign-in', () => {
  const call = (custom: Record<string, unknown>) => ({
    agentId: 'agent_support', version: '0123456789abcdef', idempotencyKey: 'k',
    custom: { kind: 'mcp', name: 'Docs', url: 'https://mcp.example.com/mcp', auth: 'sign_in', ...custom },
  });
  const frozen = servedTool(FIVE_ZERO_TOOLS.connect_service, FROZEN_MCP_SURFACE)!;
  const next = servedTool(FIVE_ZERO_TOOLS.connect_service, 'next')!;
  assert.equal(next.input.safeParse(call({ oauthClientId: GAUNTLET.clientId })).success, true);
  assert.equal(frozen.input.safeParse(call({ oauthClientId: GAUNTLET.clientId })).success, false);
  assert.equal(frozen.input.safeParse(call({})).success, true, 'a 1.0.0 call still works');
  assert.equal(next.input.safeParse(call({ auth: 'key', oauthClientId: GAUNTLET.clientId })).success, false);
  assert.equal(next.input.safeParse(call({ oauthClientId: 'two\nlines' })).success, false);
  assert.equal(next.input.safeParse({ ...call({}), custom: { kind: 'api', name: 'A', hosts: ['api.example.com'], oauthClientId: 'x' } }).success, false);
  for (const name of ['oauthClientId', 'oauth_client', 'oauthApp']) assert.ok(NEXT_ONLY_NAMES.includes(name), name);
  assert.ok(!frozen.description.includes('oauthClientId'));
  assert.ok(!JSON.stringify(frozen.input.toJSONSchema?.() ?? {}).includes('oauthClientId'));
});

test('a server that takes no public client asks for the secret, with the client ID kept', async (t) => {
  const { f, run } = await world(t, 'secret-required');
  await run(async () => {
    const added = await connect(f, { oauthClientId: GAUNTLET.clientId });
    const browser = await open(f, added.setup.url);
    const response = await browser.post({ clientId: GAUNTLET.clientId, issuer: ISSUER });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`${SIGNS_IN_AT} needs the app&#39;s client secret\\.`));
    assert.equal(field(html, 'clientId'), GAUNTLET.clientId);
    assert.doesNotMatch(html, /href="https:/, 'no sign-in started');
    assert.equal((await browser.status())?.failureCode ?? undefined, undefined);
  });
});
