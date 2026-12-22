import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { renderSlackAuthorizationHandoffPage } from '../src/admin/page.ts';
import { SlackAdmissionService } from '../src/auth/slack-admission.ts';
import { AuthRateLimiter } from '../src/auth/rate-limit.ts';
import { SlackOidcError } from '../src/auth/slack-oidc.ts';
import { mintSetupCapability } from '../src/auth/setup-capability.mjs';
import { slackAuthorizationHandoffScript } from '../src/auth/setup-handoff.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { closeNodeStateStores } from '../src/config/state-backend.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { recordPendingSlackChallenge } from '../src/slack/installation-handshake.ts';
import { buildSlackAppManifest } from '../src/slack/app-manifest.ts';
import { SLACK_SETUP_TTL_MS } from '../src/slack/app-creation.ts';
import { SLACK_INSTALL_PROCESSING_LEASE_MS } from '../src/slack/install-oauth.ts';
import { REQUIRED_SLACK_BOT_SCOPES } from '../src/slack/scopes.ts';

const NOW = 1_786_000_000_000;
const ORIGIN = 'https://chickpea.example';
const CONFIG_TOKEN = 'xoxe.xoxp-route-configuration-token';

test('Add to Slack completes its same-origin POST before navigating to the gateway', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const directory = mkdtempSync(path.join(tmpdir(), 'chickpea-gateway-handoff-'));
  const priorDbPath = process.env.TAG_DB_PATH;
  const priorStatePath = process.env.SLACK_STATE_DB_PATH;
  const priorKeyringPath = process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
  process.env.TAG_DB_PATH = path.join(directory, 'state.sqlite');
  process.env.SLACK_STATE_DB_PATH = path.join(directory, 'state.sqlite');
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = path.join(directory, 'keyring.json');
  const identity = new SqliteIdentityStore(process.env.TAG_DB_PATH, { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  const gatewayOrigin = 'https://gateway.chickpea.test';
  const authorizationUrl = `${gatewayOrigin}/install/claim_test`;
  let claims = 0;
  let checks = 0;
  let status: 'pending' | 'unknown' = 'pending';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `${gatewayOrigin}/v1/claims/claim_test`) {
      checks += 1;
      return status === 'unknown' ? Response.json({ error: 'rate_limited' }, { status: 429 })
        : Response.json({ protocolVersion: 1, claimId: 'claim_test', state: 'pending', expiresAt: NOW + 60_000 });
    }
    assert.equal(String(input), `${gatewayOrigin}/v1/claims`);
    assert.equal(init?.method, 'POST');
    claims += 1;
    return Response.json({ protocolVersion: 1, claimId: 'claim_test', authorizationUrl, expiresAt: NOW + 60_000 });
  });
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
      slackAppCreationFetch: (async () => Response.json({ ok: false, error: 'invalid_auth' })) as typeof fetch,
    });
    const env = { ...setupEnv(authority), CHICKPEA_GATEWAY_URL: gatewayOrigin };
    const denied = await postSetup(app, env, { action: 'gateway_begin', capability: 'invalid' });
    assert.equal(denied.status, 400);
    assert.equal(claims, 0, 'a missing setup capability must not contact the gateway');
    const response = await postSetup(app, env, { action: 'gateway_begin', capability: authority.capability });
    assert.equal(claims, 1);
    assert.equal(response.status, 200, 'a cross-origin 303 is blocked by Chrome form-action CSP');
    assert.equal(response.headers.get('location'), null);
    assert.match(response.headers.get('content-security-policy') ?? '', /form-action 'self'/);
    const html = await response.text();
    assert.equal(slackAuthorizationUrlFromHandoff(html).href, authorizationUrl);
    assert.match(html, /src="\/admin\/setup\/gateway-continue\.js"/);
    assert.doesNotMatch(html, new RegExp(authority.capability));
    const script = await (await app.request(`${ORIGIN}/admin/setup/gateway-continue.js`, {}, env)).text();
    let navigated = '';
    vm.runInNewContext(script, {
      URL,
      document: { querySelector: () => ({ getAttribute: () => authorizationUrl }) },
      location: { origin: ORIGIN, replace: (url: string) => { navigated = url; } },
    });
    assert.equal(navigated, authorizationUrl);
    const pending = await (await app.request(`${ORIGIN}/admin/setup`, {}, env)).text();
    assert.match(pending, /Open Slack authorization again/);
    assert.doesNotMatch(pending, /https:\/\/gateway\.chickpea\.test\/install|claim_test/);
    assert.equal(checks, 0, 'ordinary GET must not query or create a claim');
    for (const action of ['gateway_resume', 'gateway_begin']) {
      const reopened = await postSetup(app, env, { action, capability: authority.capability });
      assert.equal(reopened.status, 200);
      assert.equal(slackAuthorizationUrlFromHandoff(await reopened.text()).href, authorizationUrl);
    }
    assert.equal(checks, 2);
    assert.equal(claims, 1);
    const invalidResume = await postSetup(app, env, { action: 'gateway_resume', capability: 'invalid' });
    assert.equal(invalidResume.status, 400);
    const crossOrigin = await app.request(`${ORIGIN}/admin/setup`, {
      method: 'POST', headers: { origin: 'https://attacker.test', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'gateway_resume', capability: authority.capability }),
    }, env);
    assert.equal(crossOrigin.status, 400);
    assert.equal(checks, 2, 'unauthorized recovery must not contact the gateway');
    status = 'unknown';
    const unknown = await postSetup(app, env, { action: 'gateway_refresh', capability: authority.capability });
    assert.equal(unknown.status, 303);
    const retry = await (await app.request(`${ORIGIN}${unknown.headers.get('location')}`, {}, env)).text();
    assert.match(retry, /Your authorization is saved/);
    assert.match(retry, /Open Slack authorization again/);
    assert.equal(claims, 1);
    status = 'pending';
    const failedDetour = await postSetup(app, env, {
      action: 'create', capability: authority.capability, configurationToken: CONFIG_TOKEN,
    });
    assert.equal(failedDetour.status, 400);
    const resumedAfterDetour = await postSetup(app, env, { action: 'gateway_resume', capability: authority.capability });
    assert.equal(resumedAfterDetour.status, 200);
    assert.equal(slackAuthorizationUrlFromHandoff(await resumedAfterDetour.text()).href, authorizationUrl);
    assert.equal(claims, 1, 'a rejected own-app detour must preserve the shared-app claim');
  } finally {
    identity.close();
    closeNodeStateStores();
    if (priorDbPath === undefined) delete process.env.TAG_DB_PATH;
    else process.env.TAG_DB_PATH = priorDbPath;
    if (priorStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = priorStatePath;
    if (priorKeyringPath === undefined) delete process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
    else process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = priorKeyringPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('gateway handoff renderer and browser script reject destinations outside the configured install path', () => {
  const gatewayOrigin = 'https://gateway.chickpea.test';
  const valid = `${gatewayOrigin}/install/claim_test`;
  const runScript = (destination: string, configuredOrigin?: string) => {
    let navigated = '';
    vm.runInNewContext(slackAuthorizationHandoffScript(configuredOrigin), {
      URL,
      document: { querySelector: () => ({ getAttribute: () => destination }) },
      location: { origin: ORIGIN, replace: (url: string) => { navigated = url; } },
    });
    return navigated;
  };
  assert.throws(() => renderSlackAuthorizationHandoffPage(valid), /invalid/i);
  assert.equal(runScript(valid), '', 'direct Slack OAuth must not opt into gateway navigation');
  assert.equal(runScript(valid, gatewayOrigin), valid);
  assert.match(renderSlackAuthorizationHandoffPage(valid, gatewayOrigin), /Continue to Slack/);
  for (const destination of [
    'https://attacker.example/install/claim_test',
    'https://gateway.chickpea.test.attacker.example/install/claim_test',
    'http://gateway.chickpea.test/install/claim_test',
    'https://user:password@gateway.chickpea.test/install/claim_test',
    `${gatewayOrigin}/install/claim_test#fragment`,
    `${gatewayOrigin}/install/claim_test?next=https://attacker.example`,
    `${gatewayOrigin}/install/claim_test/extra`,
    `${gatewayOrigin}/install/../redirect`,
    `${gatewayOrigin}/install/%2Fredirect`,
    `${gatewayOrigin}/other/claim_test`,
    `${gatewayOrigin}/install/`,
    'javascript:alert(1)',
  ]) {
    assert.throws(() => renderSlackAuthorizationHandoffPage(destination, gatewayOrigin), /invalid/i);
    assert.equal(runScript(destination, gatewayOrigin), '', destination);
  }
});

test('capability-gated Admin setup creates an app without reflecting or retaining submitted secrets', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  const methods: string[] = [];
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
      slackAppCreationFetch: (async (input, init) => {
        methods.push(String(input).split('/').at(-1)!);
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${CONFIG_TOKEN}`);
        assert.doesNotMatch(String(init?.body), /route-configuration-token/);
        return new Response(JSON.stringify({
          ok: true,
          app_id: 'A12345678',
          credentials: {
            client_id: '123.456',
            client_secret: 'route-client-secret',
            signing_secret: 'route-signing-secret',
          },
        }), { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    const env = setupEnv(authority);
    const page = await app.request(`${ORIGIN}/admin/setup?destination=/admin/channels`, {}, env);
    assert.equal(page.status, 200);
    const pageHtml = await page.text();
    assert.doesNotMatch(pageHtml, new RegExp(authority.capability));
    assert.match(pageHtml, /Add Chickpea to Slack/);
    assert.doesNotMatch(pageHtml, /Resume private setup/);
    const client = await app.request(`${ORIGIN}/admin/setup/client.js`, {}, env);
    assert.equal(client.headers.get('content-type'), 'application/javascript; charset=UTF-8');

    const opened = await postSetup(app, env, {
      action: 'open', capability: authority.capability, destination: '/admin/channels',
    });
    assert.equal(opened.status, 200);
    const openedHtml = await opened.text();
    assert.match(openedHtml, /Add Chickpea to Slack/);
    assert.match(openedHtml, /data-primary-action="gateway-install"/);
    assert.match(openedHtml, /Use your own Slack app instead/);

    const created = await postSetup(app, env, {
      action: 'create', capability: authority.capability,
      destination: '/admin/channels', configurationToken: CONFIG_TOKEN,
    });
    assert.equal(created.status, 200);
    const html = await created.text();
    assert.match(html, /Continue to Slack/);
    assert.doesNotMatch(html, /Continue to Admin/);
    assert.doesNotMatch(html, /route-configuration-token|route-client-secret|route-signing-secret/);
    // Creation, then the best-effort logo, both with the submitted token.
    assert.deepEqual(methods, ['apps.manifest.create', 'apps.icon.set']);
    const exported = await identity.exportSummary();
    assert.equal('locatorHash' in exported.slackSetupTransactions[0]!, false);
    assert.doesNotMatch(JSON.stringify(exported), /route-client-secret|route-signing-secret/);
  } finally {
    identity.close();
  }
});

test('manual setup adopts the multiline manifest supplied by its own form', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
    });
    const env = setupEnv(authority);
    const page = await app.request(`${ORIGIN}/admin/setup/manual`, {}, env);
    assert.equal(page.status, 200);
    const initialHtml = await page.text();
    assert.match(initialHtml, /data-slack-manual-setup-state="awaiting_app_creation"/);
    assert.match(initialHtml, /Create Chickpea/);
    assert.doesNotMatch(initialHtml, /Resume manual setup/);
    assert.doesNotMatch(initialHtml, new RegExp(authority.capability));

    const client = await app.request(`${ORIGIN}/admin/setup/manual/client.js`, {}, env);
    assert.equal(client.status, 200);
    assert.equal(client.headers.get('content-type'), 'application/javascript; charset=UTF-8');

    const opened = await postManualSetup(app, env, {
      action: 'open', capability: authority.capability,
    });
    assert.equal(opened.status, 200);
    const openedHtml = await opened.text();
    assert.match(openedHtml, /Create Chickpea/);
    assert.match(openedHtml, /src="\/onboarding\/create-workspace\.webp"/);
    assert.doesNotMatch(openedHtml, /\/admin\/assets\/onboarding\//);

    const expectedManifest = buildExpectedManifest();
    const invalid = await postManualSetup(app, env, {
      action: 'adopt', capability: authority.capability,
      appId: 'A12345678', clientId: '123.456',
      clientSecret: 'route-client-secret-value', signingSecret: 'route-signing-secret-value',
      observedManifest: JSON.stringify({ ...expectedManifest, display_information: { name: 'Wrong' } }),
    });
    assert.equal(invalid.status, 400);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /Add app credentials/);
    assert.match(invalidHtml, /role="alert"/);
    assert.doesNotMatch(invalidHtml, /route-client-secret-value|route-signing-secret-value/);

    const adopted = await postManualSetup(app, env, {
      action: 'adopt', capability: authority.capability,
      appId: 'A12345678', clientId: '123.456',
      clientSecret: 'route-client-secret-value', signingSecret: 'route-signing-secret-value',
      observedManifest: JSON.stringify(expectedManifest, null, 2),
    });
    assert.equal(adopted.status, 303);
    assert.equal(adopted.headers.get('location'), '/admin/setup');
    const setup = await identity.getSlackSetupTransaction('setup_default');
    assert.equal(setup?.state, 'app_created');
    assert.equal(setup?.destination, '/admin/onboarding');
    assert.doesNotMatch(JSON.stringify(await identity.exportSummary()), /route-client-secret-value|route-signing-secret-value/);
  } finally {
    identity.close();
  }
});

test('manual setup is absent without this deployment capability authority', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  try {
    const app = createAdminRoutes({ identity });
    assert.equal((await app.request(`${ORIGIN}/admin/setup/manual`)).status, 404);
    assert.equal((await app.request(`${ORIGIN}/admin/setup/manual`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        action: 'open', capability: 'not-a-real-capability',
      }),
    })).status, 404);
  } finally {
    identity.close();
  }
});

for (const endpoint of ['setup', 'setup/manual']) {
  test(`${endpoint} manifest adoption preserves JSON and credential validation boundaries`, async () => {
    const manifest = buildExpectedManifest();
    const cases = [
      { label: 'JSON whitespace', manifest: JSON.stringify(manifest, null, '\t').replaceAll('\n', '\r\n'), valid: true },
      { label: 'malformed JSON', manifest: '{', valid: false },
      { label: 'non-object JSON', manifest: 'null', valid: false },
      { label: 'raw control character', manifest: JSON.stringify(manifest).replace('Chickpea', 'Chick\u0000pea'), valid: false },
      { label: 'oversized manifest', manifest: JSON.stringify({ ...manifest, padding: 'x'.repeat(7_500) }), valid: false },
      { label: 'multiline credential', manifest: JSON.stringify(manifest), clientSecret: 'route-client\nsecret', valid: false },
    ];
    for (const entry of cases) {
      const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
      const authority = await mintSetupCapability({ now: () => NOW });
      try {
        const app = createAdminRoutes({
          identity,
          slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
          slackAppCreationNow: () => NOW,
        });
        const response = await app.request(`${ORIGIN}/admin/${endpoint}`, {
          method: 'POST', headers: formHeaders(), body: new URLSearchParams({
            action: 'adopt', capability: authority.capability,
            appId: 'A12345678', clientId: '123.456',
            clientSecret: entry.clientSecret ?? 'route-client-secret-value',
            signingSecret: 'route-signing-secret-value', observedManifest: entry.manifest,
          }),
        }, setupEnv(authority));
        if (entry.valid) {
          assert.equal(response.status, endpoint === 'setup/manual' ? 303 : 200, entry.label);
          assert.equal((await identity.getSlackSetupTransaction('setup_default'))?.state, 'app_created');
        } else {
          assert.ok([400, 413].includes(response.status), `${entry.label}: ${response.status}`);
          assert.notEqual((await identity.getSlackSetupTransaction('setup_default'))?.state, 'app_created');
        }
        assert.doesNotMatch(await response.text(), /route-client-secret-value|route-signing-secret-value/);
        assert.doesNotMatch(JSON.stringify(await identity.exportSummary()), /route-client-secret-value|route-signing-secret-value/);
      } finally {
        identity.close();
      }
    }
  });
}

test('manual setup screenshots are public before the first Owner exists', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  try {
    const app = createAdminRoutes({ identity });
    const response = await app.request(`${ORIGIN}/admin/assets/onboarding/create-workspace.webp`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RIFF');
    assert.ok(bytes.byteLength > 10_000);
    assert.equal((await app.request(`${ORIGIN}/admin/assets/onboarding/not-real.webp`)).status, 404);
  } finally {
    identity.close();
  }
});

test('ambiguous Admin setup never retries Slack until an explicit restart', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  let calls = 0;
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
      slackAppCreationFetch: (async () => {
        calls += 1;
        throw new Error(`synthetic network failure ${CONFIG_TOKEN}`);
      }) as typeof fetch,
    });
    const env = setupEnv(authority);
    await postSetup(app, env, { action: 'open', capability: authority.capability });
    const ambiguous = await postSetup(app, env, {
      action: 'create', capability: authority.capability, configurationToken: CONFIG_TOKEN,
    });
    assert.equal(ambiguous.status, 409);
    const firstHtml = await ambiguous.text();
    assert.match(firstHtml, /Inspect Slack/);
    assert.doesNotMatch(firstHtml, /route-configuration-token/);

    const noRetry = await postSetup(app, env, {
      action: 'create', capability: authority.capability, configurationToken: CONFIG_TOKEN,
    });
    assert.equal(noRetry.status, 409);
    assert.equal(calls, 1);

    const restarted = await postSetup(app, env, {
      action: 'restart', capability: authority.capability,
    });
    assert.equal(restarted.status, 200);
    assert.equal((await identity.getSlackSetupTransaction('setup_default'))?.state, 'awaiting_app_creation');
  } finally {
    identity.close();
  }
});

test('Admin setup rejects a chunk-sized oversized form before parsing or calling Slack', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  let calls = 0;
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
      slackAppCreationFetch: (async () => { calls += 1; return new Response('{}'); }) as typeof fetch,
    });
    const response = await app.request(`${ORIGIN}/admin/setup`, {
      method: 'POST',
      headers: formHeaders(),
      body: new URLSearchParams({
        action: 'create', capability: authority.capability,
        configurationToken: `${CONFIG_TOKEN}${'x'.repeat(9_000)}`,
      }),
    }, setupEnv(authority));
    assert.equal(response.status, 413);

    const falseLength = await app.request(`${ORIGIN}/admin/setup`, {
      method: 'POST',
      headers: { ...formHeaders(), 'content-length': '1' },
      body: new URLSearchParams({
        action: 'create', capability: authority.capability,
        configurationToken: `${CONFIG_TOKEN}${'x'.repeat(9_000)}`,
      }),
    }, setupEnv(authority));
    assert.equal(falseLength.status, 413);
    assert.equal(calls, 0);
  } finally {
    identity.close();
  }
});

test('public bot-install routes use an independent narrow browser cookie and never require it to be the setup capability', async () => {
  let routeNow = NOW;
  const identity = new SqliteIdentityStore(':memory:', { now: () => routeNow });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion);
  const settings = new SqliteSettingsStore(':memory:');
  const authority = await mintSetupCapability({ now: () => NOW });
  const slackCredentials = { state: identity, keyring: generateCredentialKeyring('key_v1') };
  let exchangeCalls = 0;
  let exchangeMode: 'transport' | 'approval' | 'success' = 'transport';
  let oauthRandom = 0;
  try {
    const app = createAdminRoutes({
      identity, store: config, settings, slackCredentials,
      slackAppCreationNow: () => NOW,
      slackAppCreationFetch: (async () => new Response(JSON.stringify({
        ok: true,
        app_id: 'A12345678',
        credentials: {
          client_id: '123.456',
          client_secret: 'route-client-secret',
          signing_secret: 'route-signing-secret',
        },
      }), { headers: { 'content-type': 'application/json' } })) as typeof fetch,
      slackInstallNow: () => routeNow,
      slackInstallRandomBytes: (length) => new Uint8Array(length).fill(++oauthRandom),
      slackInstallFetch: (async (_input, init) => {
        exchangeCalls += 1;
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get('client_secret'), 'route-client-secret');
        assert.equal(form.has('code_verifier'), false);
        assert.equal(new Headers(init?.headers).has('authorization'), false);
        if (exchangeMode === 'transport') throw new Error('synthetic ambiguous transport');
        return new Response(JSON.stringify(exchangeMode === 'approval' ? {
          ok: false,
          error: 'app_approval_required',
        } : {
          ok: true,
          access_token: 'xoxb-route-bot-token',
          token_type: 'bot',
          scope: REQUIRED_SLACK_BOT_SCOPES.join(','),
          bot_user_id: 'UBOT',
          app_id: 'A12345678',
          team: { id: 'TACME', name: 'Acme' },
          authed_user: { id: 'UINSTALLER' },
        }), { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
      slackInstallationVerification: {
        now: () => routeNow,
        authTest: async () => ({
          ok: true, error: undefined, appId: 'A12345678', teamId: 'TACME',
          teamName: 'Acme', botName: 'Chickpea', botUserId: 'UBOT', botId: 'BBOT',
          grantedScopes: [...REQUIRED_SLACK_BOT_SCOPES],
        }),
        botIdentityInfo: async () => ({
          ok: true, error: undefined, displayName: 'Chickpea', avatarUrl: undefined,
          appId: 'A12345678',
        }),
        usersList: async () => ({
          ok: true, error: undefined, users: [], nextCursor: undefined, retryAfterMs: undefined,
        }),
        conversationsList: async () => ({
          ok: true, error: undefined, channels: [], nextCursor: undefined,
        }),
      },
    });
    const env = setupEnv(authority);
    assert.equal(await settings.getSetting('slack.publicUrl'), undefined);
    await postSetup(app, env, {
      action: 'open', capability: authority.capability, destination: '/admin/channels',
    });
    // The origin setup pins is the Slack public URL; nothing later must read it from identity.
    assert.equal(await settings.getSetting('slack.publicUrl'), ORIGIN);
    await postSetup(app, env, {
      action: 'create', capability: authority.capability, destination: '/admin/channels',
      configurationToken: CONFIG_TOKEN,
    });

    await settings.deleteSetting('slack.publicUrl');
    const start = await app.request(`${ORIGIN}/auth/slack/install/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        capability: authority.capability, destination: '/admin/channels',
      }),
    }, env);
    assert.equal(start.status, 200, await start.clone().text());
    assert.equal(await settings.getSetting('slack.publicUrl'), ORIGIN);
    assert.equal(start.headers.get('location'), null);
    const handoffHtml = await start.clone().text();
    assert.match(handoffHtml, /Opening Slack/);
    assert.match(handoffHtml, /data-slack-authorization-link/);
    assert.match(handoffHtml, /https:\/\/slack\.com\/oauth\/v2\/authorize\?/);
    assert.match(handoffHtml, /src="\/auth\/slack\/continue\.js"/);
    const cookie = start.headers.get('set-cookie')!;
    assert.match(cookie, /__Secure-chickpea_slack_install=/);
    assert.match(cookie, /Path=\/auth\/slack\/install/i);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, new RegExp(authority.capability));

    assert.match(cookie, /Max-Age=900/i);
    const firstCookie = cookie.split(';', 1)[0]!;
    const authorizationState = slackAuthorizationUrlFromHandoff(handoffHtml).searchParams.get('state');
    assert.ok(authorizationState);
    const approvalUrl = new URL(`${ORIGIN}/auth/slack/install/callback`);
    approvalUrl.searchParams.set('state', authorizationState);
    approvalUrl.searchParams.set('code', 'transport-ambiguous-code');
    const transport = await app.request(approvalUrl, { headers: { cookie: firstCookie } }, env);
    assert.equal(transport.status, 503);
    assert.equal(transport.headers.get('set-cookie'), null);
    assert.equal(exchangeCalls, 1);
    const processing = await app.request(approvalUrl, { headers: { cookie: firstCookie } }, env);
    assert.equal(processing.status, 409);
    assert.equal(processing.headers.get('set-cookie'), null);
    assert.equal(exchangeCalls, 1);

    routeNow += SLACK_INSTALL_PROCESSING_LEASE_MS + 1;
    exchangeMode = 'approval';
    approvalUrl.searchParams.set('code', 'approval-required-code');
    const approval = await app.request(approvalUrl, { headers: { cookie: firstCookie } }, env);
    assert.equal(approval.status, 303, await approval.clone().text());
    assert.equal(
      approval.headers.get('location'),
      '/admin/setup?slack_install=approval_pending&destination=%2Fadmin%2Fchannels',
    );
    assert.match(approval.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal(exchangeCalls, 2);

    const setupAfterApproval = await identity.getSlackSetupTransaction('setup_default');
    assert.equal(setupAfterApproval?.state, 'approval_pending');
    assert.equal(setupAfterApproval?.expiresAt, NOW + SLACK_SETUP_TTL_MS);
    exchangeMode = 'success';
    const resume = await app.request(`${ORIGIN}/auth/slack/install/resume`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        capability: authority.capability, destination: '/admin/channels',
      }),
    }, env);
    assert.equal(resume.status, 200, await resume.clone().text());
    const resumedHandoffHtml = await resume.clone().text();
    const resumedAuthorizationState = slackAuthorizationUrlFromHandoff(resumedHandoffHtml)
      .searchParams.get('state');
    assert.ok(resumedAuthorizationState);
    assert.notEqual(resumedAuthorizationState, authorizationState);
    const resumedCookieHeader = resume.headers.get('set-cookie')!;
    assert.notEqual(resumedCookieHeader.split(';', 1)[0], firstCookie);
    assert.match(resumedCookieHeader, /Max-Age=900/i);

    const resumedCookie = resumedCookieHeader.split(';', 1)[0]!;
    const callbackUrl = new URL(`${ORIGIN}/auth/slack/install/callback`);
    callbackUrl.searchParams.set('state', resumedAuthorizationState);
    callbackUrl.searchParams.set('code', 'route-code-secret');
    const callback = await app.request(callbackUrl, { headers: { cookie: resumedCookie } }, env);
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      '/admin/setup?slack_install=waiting_events&destination=%2Fadmin%2Fchannels',
    );
    assert.match(callback.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal(exchangeCalls, 3);

    const eventBody = JSON.stringify({
      type: 'url_verification', challenge: 'route-events-proof',
      api_app_id: 'A12345678', team_id: 'TACME',
    });
    const timestamp = String(Math.floor(routeNow / 1_000));
    const signature = `v0=${createHmac('sha256', 'route-signing-secret')
      .update(`v0:${timestamp}:${eventBody}`).digest('hex')}`;
    assert.equal((await recordPendingSlackChallenge(settings, {
      rawBody: eventBody, signature, timestamp,
    }, { now: routeNow })).accepted, true);
    await settings.deleteSetting('slack.publicUrl');
    const finalized = await app.request(`${ORIGIN}/auth/slack/install/finalize`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        capability: authority.capability, destination: '/admin/channels',
      }),
    }, env);
    assert.equal(finalized.status, 303, await finalized.clone().text());
    assert.equal(
      finalized.headers.get('location'),
      '/admin/setup?slack_install=bot_installed&destination=%2Fadmin%2Fchannels',
    );
    assert.equal((await identity.getSlackSetupTransaction('setup_default'))?.state, 'bot_installed');
    assert.equal(await settings.getSetting('slack.publicUrl'), ORIGIN);

    const replay = await app.request(callbackUrl, { headers: { cookie: resumedCookie } }, env);
    assert.equal(replay.status, 400);
    assert.match(replay.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal(exchangeCalls, 3);
    const noCookie = await app.request(callbackUrl, {}, env);
    assert.equal(noCookie.status, 400);
    assert.match(noCookie.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal((await app.request(`${ORIGIN}/auth/slack/oidc/callback`, {}, env)).status, 404);

    const oversized = await app.request(`${ORIGIN}/auth/slack/install/resume`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        capability: authority.capability, padding: 'x'.repeat(9_000),
      }),
    }, env);
    assert.equal(oversized.status, 413);
  } finally {
    identity.close();
    config.close();
    settings.close();
  }
});

test('public Slack callback is rate limited without exchanging an unrecognized state', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion);
  const settings = new SqliteSettingsStore(':memory:');
  const authority = await mintSetupCapability({ now: () => NOW });
  let exchangeCalls = 0;
  try {
    const app = createAdminRoutes({
      identity,
      store: config,
      settings,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      authRateLimiter: new AuthRateLimiter(identity, {
        pepper: authority.digest,
        now: () => NOW,
        perKeyLimit: 1,
        globalLimit: 10,
      }),
      slackInstallFetch: (async () => {
        exchangeCalls += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    const env = setupEnv(authority);
    const url = `${ORIGIN}/auth/slack/install/callback?state=${'s'.repeat(32)}&code=unused`;
    const headers = { cookie: `__Secure-chickpea_slack_install=${'b'.repeat(32)}` };
    const first = await app.request(url, { headers }, env);
    assert.equal(first.status, 400);
    assert.match(first.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    const limited = await app.request(url, { headers }, env);
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get('retry-after') ?? '', /^\d+$/);
    assert.equal(exchangeCalls, 0);
  } finally {
    identity.close();
    config.close();
    settings.close();
  }
});

test('Slack authorization handoff script only navigates to exact Slack OAuth endpoints', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  try {
    const app = createAdminRoutes({ identity });
    const response = await app.request(`${ORIGIN}/auth/slack/continue.js`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/javascript; charset=UTF-8');
    const script = await response.text();
    assert.match(script, /https:\/\/slack\.com/);
    assert.match(script, /\/oauth\/v2\/authorize/);
    assert.match(script, /\/openid\/connect\/authorize/);
    assert.match(script, /location\.replace/);
    assert.doesNotMatch(script, /innerHTML|eval\(/);
  } finally {
    identity.close();
  }
});

test('Slack authorization handoff renderer rejects non-Slack and non-OAuth destinations', () => {
  assert.throws(
    () => renderSlackAuthorizationHandoffPage('https://attacker.example/oauth/v2/authorize'),
    /invalid/i,
  );
  assert.throws(
    () => renderSlackAuthorizationHandoffPage('https://slack.com/api/oauth.v2.access'),
    /invalid/i,
  );
  assert.doesNotThrow(() => renderSlackAuthorizationHandoffPage(
    'https://slack.com/openid/connect/authorize?state=safe-state',
  ));
});

test('first-Owner Slack sign-in stores the origin it pins as the Slack public URL', async () => {
  // This step opens its setup on the real clock.
  const identity = new SqliteIdentityStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const authority = await mintSetupCapability();
  const state = 'state-0123456789abcdefghijklmnopqrstuvwxyz';
  const service = {
    async startFirstOwner() {
      return {
        attemptId: 'slackoidc_owner', state, nonce: 'nonce-0123456789abcdefghijklmnopqrstuvwxyz',
        expiresAt: Date.now() + 900_000,
        authorizationUrl: `https://slack.com/openid/connect/authorize?state=${state}`,
      };
    },
  } as unknown as SlackAdmissionService;
  try {
    const app = createAdminRoutes({
      identity, settings, slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 5).toString('base64url'),
    });
    const start = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'first_owner', capability: authority.capability, destination: '/admin/channels',
      }),
    }, setupEnv(authority));
    assert.equal(start.status, 200, await start.clone().text());
    assert.equal((await identity.getAuthControl())?.canonicalAdminOrigin, ORIGIN);
    assert.equal(await settings.getSetting('slack.publicUrl'), ORIGIN);
  } finally {
    identity.close();
    settings.close();
  }
});

test('Slack-only sign-in uses a narrow nonce cookie and restores the safe Admin destination', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  let startInput: Record<string, unknown> | undefined;
  let callbackInput: Record<string, unknown> | undefined;
  const state = 'state-0123456789abcdefghijklmnopqrstuvwxyz';
  const nonce = 'nonce-0123456789abcdefghijklmnopqrstuvwxyz';
  const service = {
    async startLogin(input: Record<string, unknown>) {
      startInput = input;
      return {
        attemptId: 'slackoidc_route', state, nonce, expiresAt: Date.now() + 900_000,
        authorizationUrl: `https://slack.com/openid/connect/authorize?state=${state}`,
      };
    },
    async callback(input: Record<string, unknown>) {
      callbackInput = input;
      return {
        destination: '/admin/channels',
        sessionResponse: new Response('{}', {
          headers: { 'set-cookie': 'better-auth.session_token=session-secret; Path=/; HttpOnly; Secure' },
        }),
      };
    },
  } as unknown as SlackAdmissionService;
  try {
    const app = createAdminRoutes({
      identity,
      slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 5).toString('base64url'),
    });
    const page = await app.request(`${ORIGIN}/auth/slack/sign-in?destination=/admin/channels`);
    assert.equal(page.status, 401);
    const html = await page.text();
    assert.match(html, /Continue with Slack/);
    assert.doesNotMatch(html, /password|email/i);

    const start = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'login', destination: '/admin/channels',
      }),
    });
    assert.equal(start.status, 200);
    assert.equal(start.headers.get('location'), null);
    const handoffHtml = await start.clone().text();
    assert.match(handoffHtml, /Opening Slack/);
    assert.match(handoffHtml, new RegExp(`https://slack\\.com/openid/connect/authorize\\?state=${state}`));
    assert.match(handoffHtml, /src="\/auth\/slack\/continue\.js"/);
    assert.equal('userId' in (startInput ?? {}), false, 'normal login cannot select a Slack subject');
    const cookie = start.headers.get('set-cookie')!;
    assert.match(cookie, /__Secure-chickpea_slack_oidc=login\./);
    assert.match(cookie, /Path=\/auth\/slack\/oidc/i);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, new RegExp(state));
    const callback = await app.request(
      `${ORIGIN}/auth/slack/oidc/callback?state=${state}&code=oidc-code`,
      { headers: { cookie: cookie.split(';', 1)[0]! } },
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(callback.headers.get('location'), '/admin/channels');
    assert.match(callback.headers.get('set-cookie') ?? '', /better-auth\.session_token=session-secret/);
    assert.equal(callbackInput?.nonce, nonce);
    assert.equal(callbackInput?.purpose, 'login');
  } finally {
    identity.close();
  }
});

test('Slack sign-in identifies the installed workspace even if the URL names another', async (t) => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { identity.close(); settings.close(); });
  await identity.ensureOrganization({ displayName: 'Chickpea', slackTeamId: 'TACME' });
  await settings.setSetting('slack.teamName', 'Acme <West>');
  const app = createAdminRoutes({
    identity, settings, slackAdmissionService: {} as SlackAdmissionService,
    slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
    authSecret: Buffer.alloc(32, 5).toString('base64url'),
  });
  const response = await app.request(`${ORIGIN}/auth/slack/sign-in?team=other`);
  assert.equal(response.status, 401);
  const html = await response.text();
  assert.match(html, /Sign in with your Slack account for Acme &lt;West&gt;/);
  assert.doesNotMatch(html, /TACME|<West>|for other/);
});

test('Slack sign-in refreshes a stale name through the installed gateway', async (t) => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const settings = new SqliteSettingsStore(':memory:');
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion);
  t.after(() => { identity.close(); settings.close(); store.close(); });
  await identity.ensureOrganization({ displayName: 'Chickpea', slackTeamId: 'TACME' });
  await settings.setSetting('slack.teamName', 'Old name');
  let calls = 0;
  const app = createAdminRoutes({
    identity, settings, store, slackAdmissionService: {} as SlackAdmissionService,
    slackTransport: createGatewaySlackTransport({
      workspaceId: 'TACME',
      async call(operation) {
        assert.equal(operation, 'auth.test');
        calls++;
        return { team_id: 'TACME', team: 'Acme & Company' };
      },
    }),
    authSecret: Buffer.alloc(32, 5).toString('base64url'),
  });
  for (let i = 0; i < 2; i++) {
    const response = await app.request(`${ORIGIN}/auth/slack/sign-in`);
    assert.equal(response.status, 401);
    assert.match(await response.text(), /Slack account for Acme &amp; Company/);
  }
  assert.equal(calls, 1);
});

test('wrong-account login clears callback authority and returns a non-disclosing Slack retry page', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  await identity.ensureOrganization({ displayName: 'Acme', slackTeamId: 'TACME' });
  const state = 'wrong-account-state-0123456789abcdefghijklmnop';
  const nonce = 'wrong-account-nonce-0123456789abcdefghijklmnop';
  let startInput: Record<string, unknown> | undefined;
  const service = {
    async startLogin(input: Record<string, unknown>) {
      startInput = input;
      return {
        attemptId: 'slackoidc_wrong_account', state, nonce, expiresAt: Date.now() + 900_000,
        authorizationUrl: `https://slack.com/openid/connect/authorize?state=${state}`,
      };
    },
    async callback() { throw new SlackOidcError('user_mismatch'); },
  } as unknown as SlackAdmissionService;
  try {
    const app = createAdminRoutes({
      identity, slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 9).toString('base64url'),
    });
    const signIn = await app.request(
      `${ORIGIN}/auth/slack/sign-in?destination=https%3A%2F%2Fattacker.example%2Fadmin`,
    );
    assert.equal(signIn.status, 401);
    assert.equal(signIn.headers.get('cache-control'), 'no-store');
    assert.equal(signIn.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(signIn.headers.get('x-frame-options'), 'DENY');
    const policy = signIn.headers.get('content-security-policy') ?? '';
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /style-src 'unsafe-inline'; font-src 'self';/, 'the sign-in page\'s fonts come only from Chickpea');
    assert.doesNotMatch(policy, /fonts\.googleapis|fonts\.gstatic/);
    assert.doesNotMatch(await signIn.text(), /fonts\.googleapis|fonts\.gstatic|password|sign up/i);

    const start = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'login', destination: 'https://attacker.example/admin',
      }),
    });
    assert.equal(start.status, 200);
    assert.equal(startInput?.destination, '/admin');
    const cookie = start.headers.get('set-cookie')!;
    assert.doesNotMatch(cookie, /attacker/i);
    const callback = await app.request(
      `${ORIGIN}/auth/slack/oidc/callback?state=${state}&code=wrong-account-code`,
      { headers: { cookie: cookie.split(';', 1)[0]! } },
    );
    assert.equal(callback.status, 403, await callback.clone().text());
    assert.match(callback.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    const html = await callback.text();
    assert.match(html, /Try another Slack account/);
    assert.match(html, /connected Slack workspace \(TACME\)/);
    assert.match(html, /name="destination" value="\/admin"/);
    assert.match(html, /First interact with a Chickpea Agent/);
    assert.match(html, /ask an Owner to restore it/);
    assert.doesNotMatch(html, /expected user|invited user|email|password|attacker/i);
  } finally {
    identity.close();
  }
});

test('Slack invitation handoff keeps the locator in the fragment/session tab and binds OIDC to invitation purpose', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const organization = await identity.ensureOrganization({ displayName: 'Chickpea', slackTeamId: 'TACME' });
  let startInput: Record<string, unknown> | undefined;
  let callbackInput: Record<string, unknown> | undefined;
  const state = 'invite-state-0123456789abcdefghijklmnopqrstuvwxyz';
  const nonce = 'invite-nonce-0123456789abcdefghijklmnopqrstuvwxyz';
  const locator = 'invite-locator-0123456789abcdefghijklmnopqrstuvwxyz';
  const service = {
    async startInvitation(input: Record<string, unknown>) {
      startInput = input;
      return {
        attemptId: 'slackoidc_invite', state, nonce, expiresAt: Date.now() + 900_000,
        authorizationUrl: `https://slack.com/openid/connect/authorize?state=${state}`,
      };
    },
    async callback(input: Record<string, unknown>) {
      callbackInput = input;
      return {
        destination: '/admin/team',
        sessionResponse: new Response('{}', {
          headers: { 'set-cookie': 'better-auth.session_token=invite-session; Path=/; HttpOnly; Secure' },
        }),
      };
    },
  } as unknown as SlackAdmissionService;
  try {
    assert.equal(organization.slackTeamId, 'TACME');
    const app = createAdminRoutes({
      identity,
      slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 7).toString('base64url'),
    });
    const page = await app.request(`${ORIGIN}/auth/slack/invite`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /connected Slack workspace \(TACME\)/);
    assert.match(html, /name="invitation"/);
    assert.doesNotMatch(html, new RegExp(locator));
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    const client = await app.request(`${ORIGIN}/auth/slack/invite/client.js`);
    const script = await client.text();
    assert.match(script, /sessionStorage\.setItem/);
    assert.match(script, /history\.replaceState/);
    assert.match(script, /sessionStorage\.removeItem/);
    assert.doesNotMatch(script, new RegExp(locator));

    const start = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'invitation', invitation: locator,
      }),
    });
    assert.equal(start.status, 200, await start.clone().text());
    assert.equal(startInput?.locator, locator);
    assert.equal(startInput?.destination, '/admin/team');
    const cookie = start.headers.get('set-cookie')!;
    assert.match(cookie, /__Secure-chickpea_slack_oidc=invitation\./);
    assert.doesNotMatch(cookie, new RegExp(locator));

    const callback = await app.request(
      `${ORIGIN}/auth/slack/oidc/callback?state=${state}&code=invite-code`,
      { headers: { cookie: cookie.split(';', 1)[0]! } },
    );
    assert.equal(callback.status, 200, await callback.clone().text());
    assert.match(await callback.text(), /data-invitation-state="complete"/);
    assert.match(callback.headers.get('set-cookie') ?? '', /better-auth\.session_token=invite-session/);
    assert.equal(callbackInput?.purpose, 'invitation');
    assert.equal(callbackInput?.nonce, nonce);
  } finally {
    identity.close();
  }
});

test('revoked or expired invitation callback is terminal, non-disclosing, and clears browser authority', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  await identity.ensureOrganization({ displayName: 'Chickpea', slackTeamId: 'TACME' });
  const state = 'terminal-state-0123456789abcdefghijklmnopqrstuvwxyz';
  const nonce = 'terminal-nonce-0123456789abcdefghijklmnopqrstuvwxyz';
  const locator = 'terminal-locator-0123456789abcdefghijklmnopqrstuvwxyz';
  const service = {
    async startInvitation() {
      return {
        attemptId: 'slackoidc_terminal', state, nonce, expiresAt: Date.now() + 900_000,
        authorizationUrl: `https://slack.com/openid/connect/authorize?state=${state}`,
      };
    },
    async callback() { throw new SlackOidcError('invitation_unavailable'); },
  } as unknown as SlackAdmissionService;
  try {
    const app = createAdminRoutes({
      identity, slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 8).toString('base64url'),
    });
    const start = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'invitation', invitation: locator,
      }),
    });
    const cookie = start.headers.get('set-cookie')!.split(';', 1)[0]!;
    const callback = await app.request(
      `${ORIGIN}/auth/slack/oidc/callback?state=${state}&code=terminal-code`,
      { headers: { cookie } },
    );
    assert.equal(callback.status, 410);
    assert.match(callback.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    const html = await callback.text();
    assert.match(html, /data-invitation-state="unavailable"/);
    assert.match(html, /use a Chickpea Agent in Slack/i);
    assert.doesNotMatch(html, /create a fresh invitation/i);
    assert.doesNotMatch(html, /terminal-locator|UREVOKED|Invited Admin/i);
    const client = await app.request(`${ORIGIN}/auth/slack/invite/client.js`);
    assert.match(await client.text(), /state === "unavailable"[\s\S]*sessionStorage\.removeItem/);
  } finally {
    identity.close();
  }
});

test('revoked or expired invitation is terminal before Slack OIDC starts', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  await identity.ensureOrganization({ displayName: 'Chickpea', slackTeamId: 'TACME' });
  let callbackCalls = 0;
  const service = {
    async startInvitation() { throw new SlackOidcError('invalid_state'); },
    async callback() { callbackCalls += 1; throw new Error('must not run'); },
  } as unknown as SlackAdmissionService;
  try {
    const app = createAdminRoutes({
      identity, slackAdmissionService: service,
      authSecret: Buffer.alloc(32, 9).toString('base64url'),
    });
    const response = await app.request(`${ORIGIN}/auth/slack/oidc/start`, {
      method: 'POST', headers: formHeaders(), body: new URLSearchParams({
        purpose: 'invitation', invitation: 'expired-locator-0123456789abcdefghijklmnopqrstuvwxyz',
      }),
    });
    assert.equal(response.status, 410);
    assert.match(await response.text(), /data-invitation-state="unavailable"/);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(callbackCalls, 0);
  } finally {
    identity.close();
  }
});

test('setup GET renders the durable stage directly and never writes it', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
    });
    const env = setupEnv(authority);

    const fresh = await app.request(`${ORIGIN}/admin/setup`, {}, env);
    const freshHtml = await fresh.text();
    assert.equal(fresh.status, 200);
    assert.match(freshHtml, /data-slack-setup-state="awaiting_app_creation"/);
    assert.match(freshHtml, /Add Chickpea to Slack/);
    assert.match(freshHtml, /data-primary-action="gateway-install"/);
    assert.doesNotMatch(freshHtml, /Resume private setup|Continue private setup/);
    assert.match(freshHtml, /src="\/admin\/setup\/client\.js"/);
    assert.equal(
      await identity.getSlackSetupTransaction('setup_default'),
      undefined,
      'a GET must never create the durable setup transaction',
    );

    // The first capability-bearing POST still opens the transaction.
    const opened = await postSetup(app, env, {
      action: 'open', capability: authority.capability, destination: '/admin/channels',
    });
    assert.equal(opened.status, 200);
    const created = await identity.getSlackSetupTransaction('setup_default');
    assert.equal(created?.state, 'awaiting_app_creation');

    const returned = await app.request(
      `${ORIGIN}/admin/setup?slack_install=waiting_events`, {}, env,
    );
    const returnedHtml = await returned.text();
    assert.equal(returned.status, 200);
    assert.match(returnedHtml, /data-slack-setup-state="awaiting_app_creation"/);
    assert.match(returnedHtml, /waiting for Slack to deliver its signed Events challenge/);
    assert.doesNotMatch(returnedHtml, /Resume private setup/);

    const manual = await app.request(`${ORIGIN}/admin/setup/manual`, {}, env);
    assert.match(await manual.text(), /data-slack-manual-setup-state="awaiting_app_creation"/);

    const unchanged = await identity.getSlackSetupTransaction('setup_default');
    assert.deepEqual(unchanged, created, 'no GET may advance the durable setup');
  } finally {
    identity.close();
  }
});

test('HTTP setup explains the HTTPS requirement without creating setup state', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  const localOrigin = 'http://localhost:3595';
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
    });
    const env = setupEnv(authority);

    for (const path of ['/admin/setup', '/admin/setup/manual']) {
      const page = await app.request(`${localOrigin}${path}`, {}, env);
      const html = await page.text();
      assert.equal(page.status, 200);
      assert.match(html, /Connect Slack using HTTPS/);
      assert.match(html, /keep running on this computer/);
      assert.match(html, /SLACK_TAG_PUBLIC_URL/);
      assert.match(html, /Generate a private setup link[\s\S]*save[\s\S]*Restart Chickpea/);
      assert.doesNotMatch(html, /Add Chickpea to Slack|Use your own Slack app/);
      assert.doesNotMatch(html, /data-primary-action=/);

      const rejected = await app.request(`${localOrigin}${path}`, {
        method: 'POST',
        headers: {
          origin: localOrigin,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ action: 'open', capability: authority.capability }),
      }, env);
      assert.equal(rejected.status, 400);
      assert.match(await rejected.text(), /Connect Slack using HTTPS/);
      assert.equal(
        await identity.getSlackSetupTransaction('setup_default'),
        undefined,
        'unsupported HTTP setup must not create durable setup state',
      );
    }

    const remoteHttp = await app.request('http://chickpea.example/admin/setup', {}, env);
    assert.equal(remoteHttp.status, 400);
    assert.match(await remoteHttp.text(), /Connect Slack using HTTPS/);
  } finally {
    identity.close();
  }
});

test('setup GET reflects a later durable stage without exposing app identifiers', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  try {
    const app = createAdminRoutes({
      identity,
      slackCredentials: { state: identity, keyring: generateCredentialKeyring('key_v1') },
      slackAppCreationNow: () => NOW,
    });
    const env = setupEnv(authority);
    const adopted = await postManualSetup(app, env, {
      action: 'adopt', capability: authority.capability,
      appId: 'A12345678', clientId: '123.456',
      clientSecret: 'route-client-secret-value', signingSecret: 'route-signing-secret-value',
      observedManifest: JSON.stringify(buildExpectedManifest(), null, 2),
    });
    assert.equal(adopted.status, 303);
    const before = await identity.getSlackSetupTransaction('setup_default');
    assert.equal(before?.state, 'app_created');

    const page = await app.request(`${ORIGIN}/admin/setup`, {}, env);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /data-slack-setup-state="app_created"/);
    assert.match(html, /Install Chickpea in Slack/);
    assert.doesNotMatch(html, /A12345678|route-client-secret-value|route-signing-secret-value/);
    assert.doesNotMatch(html, new RegExp(authority.capability));
    assert.deepEqual(await identity.getSlackSetupTransaction('setup_default'), before);
  } finally {
    identity.close();
  }
});

test('setup GET stays absent without this deployment capability authority', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const authority = await mintSetupCapability({ now: () => NOW });
  try {
    const app = createAdminRoutes({ identity, slackAppCreationNow: () => NOW });
    assert.equal((await app.request(`${ORIGIN}/admin/setup`)).status, 404);
    assert.equal((await app.request(`${ORIGIN}/admin/setup`, {}, {
      CHICKPEA_SETUP_CAPABILITY_DIGEST: authority.digest,
    })).status, 404);
    assert.equal((await app.request(`${ORIGIN}/admin/setup`, {}, {
      CHICKPEA_SETUP_CAPABILITY_ISSUED_AT: String(NOW),
    })).status, 404);
  } finally {
    identity.close();
  }
});

function setupEnv(authority: { digest: string; issuedAt: number }) {
  return {
    CHICKPEA_SETUP_CAPABILITY_DIGEST: authority.digest,
    CHICKPEA_SETUP_CAPABILITY_ISSUED_AT: String(authority.issuedAt),
  };
}

function postSetup(
  app: ReturnType<typeof createAdminRoutes>,
  env: ReturnType<typeof setupEnv>,
  fields: Record<string, string>,
  path = '/admin/setup',
) {
  return app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: formHeaders(), body: new URLSearchParams(fields),
  }, env);
}

function postManualSetup(
  app: ReturnType<typeof createAdminRoutes>,
  env: ReturnType<typeof setupEnv>,
  fields: Record<string, string>,
) {
  return postSetup(app, env, fields, '/admin/setup/manual');
}

function buildExpectedManifest() {
  return buildSlackAppManifest({ kind: 'workspace_app', origin: ORIGIN });
}

function formHeaders(): Record<string, string> {
  return {
    origin: ORIGIN,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/x-www-form-urlencoded',
  };
}

function slackAuthorizationUrlFromHandoff(html: string): URL {
  const encoded = /data-slack-authorization-link href="([^"]+)"/.exec(html)?.[1];
  assert.ok(encoded, 'Slack handoff must expose a fallback authorization link');
  return new URL(encoded.replaceAll('&amp;', '&'));
}
