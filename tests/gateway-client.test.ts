import { gatewayStores } from './helpers/gateway-stores.ts';
import type { RefreshGatewayClaimSetupInput } from '../src/config/store.ts';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import {
  type SettingsStore,
  type SettingsPatch,
} from '../src/config/settings-store.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { SLACK_SETTING_KEYS } from '../src/slack/credentials.ts';
import {
  GATEWAY_BINDING_SETTING,
  GATEWAY_CLAIM_SETTING,
  GATEWAY_SESSION_SETTING,
  GatewayDeploymentClient,
  gatewayHttpFailure,
} from '../src/slack/gateway/client.ts';
import {
  GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
  verifyGatewayRequestSignature,
} from '../src/slack/gateway/identity.ts';
import {
  CHICKPEA_GATEWAY_PROTOCOL_VERSION,
  GATEWAY_DURABLE_ADMISSION_CAPABILITY,
  canonicalGatewayPayload,
  parseGatewayFrameText,
  type GatewayClientFrame,
  type GatewayInteractionReceipt,
  type GatewayPublicKey,
} from '../src/slack/gateway/protocol.ts';
import { gatewayReconnectAt, gatewaySessionHealthy } from '../src/slack/gateway/session.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import type { ProductTelemetryEventInput } from '../src/telemetry/events.ts';
import {
  carriedGatewayIdentity,
  IDENTITY_VERIFICATION_TTL_MS,
  resetIdentityVerificationsForTests,
  resolveSlackInstallationExecutionContext,
  seedGatewayIdentity,
  SlackInstallationUnavailableError,
  verifySlackInstallationTurnAccess,
} from '../src/slack/installation-execution.ts';
import {
  createGatewaySlackWebClient,
  setAgentSessionStatus,
} from '../src/slack/gateway/web-client.ts';
import {
  DEFAULT_CHICKPEA_GATEWAY_URL,
  resolveChickpeaGatewayUrl,
} from '../src/slack/gateway/runtime.ts';

const NOW = Date.UTC(2026, 7, 20, 12);

test('setup resumes the same pending claim and accepts a binding after its local deadline', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  let clock = NOW;
  let pending = true;
  const client = new GatewayDeploymentClient({
    settings, config, keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test', now: () => clock,
    fetch: async (url, init) => {
      if (String(url).endsWith('/v1/claims/claim_test') && pending) {
        return json({ protocolVersion: 1, claimId: 'claim_test', state: 'pending', expiresAt: NOW + 300_000 });
      }
      return gateway.fetch(url, init);
    },
  });
  try {
    const first = await client.beginClaim();
    const raw = await settings.getSetting(GATEWAY_CLAIM_SETTING);
    assert.deepEqual(await client.beginClaim(), first);
    assert.equal(gateway.requests.filter(({ path }) => path === '/v1/claims').length, 1);
    assert.equal(await settings.getSetting(GATEWAY_CLAIM_SETTING), raw);
    pending = false;
    clock += 300_001;
    assert.equal((await client.refreshClaim()).state, 'bound');
    assert.equal((await config.getWorkspaceInstallation('TGATEWAY'))?.health, 'healthy');
  } finally { settings.close(); config.close(); }
});

async function recoveryFixture() {
  const stores = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    ...stores, keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: gateway.fetch, now: () => NOW,
  });
  const setup = await stores.identity.reserveSlackSetupTransaction({
    locatorHash: 'b'.repeat(64), issuedAt: NOW, expiresAt: NOW + 600_000,
    destination: '/admin/onboarding', canonicalAdminOrigin: 'https://self-hosted.example',
  });
  await client.beginClaim(undefined, { setupId: setup.id, setupRevision: setup.revision });
  const raw = (await stores.settings.getSetting(GATEWAY_CLAIM_SETTING))!;
  return { ...stores, gateway, client, setup, raw };
}

test('unknown claim status preserves the original claim and never creates another', async () => {
  const f = await recoveryFixture();
  try {
    for (const projection of [() => { throw new Error('network unavailable'); }, () => ({}),
      (value: Record<string, unknown>) => ({ ...value, claimId: 'wrong' })]) {
      f.gateway.claimProjection = projection;
      assert.equal((await f.client.refreshClaim()).state, 'unknown');
      await assert.rejects(f.client.beginClaim(), /gateway_claim_unknown/);
      assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    }
    assert.equal(f.gateway.requests.filter(({ path }) => path === '/v1/claims').length, 1);
  } finally { f.settings.close(); }
});

for (const state of ['expired', 'cancelled'] as const) {
  test(`remote ${state} clears only its claim; the next explicit Add creates anew`, async () => {
    const f = await recoveryFixture();
    try {
      f.gateway.claimProjection = ({ binding, ...value }) => ({ ...value, state });
      assert.equal((await f.client.refreshClaim()).state, state);
      assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), undefined);
      await assert.rejects(f.client.beginClaim(undefined, undefined, { resumeOnly: true }), /gateway_claim_retry/);
      assert.equal(f.gateway.requests.filter(({ path }) => path === '/v1/claims').length, 1);
      await f.client.beginClaim();
      assert.equal(f.gateway.requests.filter(({ path }) => path === '/v1/claims').length, 2);
    } finally { f.settings.close(); }
  });
}

for (const state of ['bound', 'expired', 'cancelled'] as const) {
  test(`a late ${state} response cannot alter a newer claim or any installation state`, async () => {
    const f = await recoveryFixture();
    const newer = JSON.stringify({ ...JSON.parse(f.raw), claimId: 'new_claim', authorizationUrl: 'https://gateway.chickpea.test/install/new_claim' });
    try {
      f.gateway.claimProjection = async (value) => {
        await f.settings.setSetting(GATEWAY_CLAIM_SETTING, newer);
        const { binding, ...status } = value;
        return { ...status, state, ...(state === 'bound' ? { binding } : {}) };
      };
      assert.equal((await f.client.refreshClaim()).state, 'unknown');
      assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), newer);
      assert.equal(await f.settings.getSetting(GATEWAY_BINDING_SETTING), undefined);
      assert.deepEqual(await f.config.listWorkspaceInstallations(), []);
      assert.equal((await f.identity.getSlackSetupTransaction(f.setup.id))?.state, 'awaiting_app_creation');
    } finally { f.settings.close(); }
  });
}

test('binding failure rolls back Owner setup, workspace changes and claim deletion together', async (t) => {
  const f = await recoveryFixture();
  const run = f.db.run.bind(f.db);
  t.mock.method(f.db, 'run', (sql: string, ...args: (string | number | null)[]) => {
    if (/UPDATE config_workspace_installations/.test(sql)) throw new Error('simulated workspace write failure');
    return run(sql, ...args);
  });
  try {
    await assert.rejects(f.client.refreshClaim(), /simulated workspace write failure/);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    assert.equal(await f.settings.getSetting(GATEWAY_BINDING_SETTING), undefined);
    assert.deepEqual(await f.config.listWorkspaceInstallations(), []);
    assert.equal((await f.identity.getSlackSetupTransaction(f.setup.id))?.state, 'awaiting_app_creation');
  } finally { f.settings.close(); }
});

test('binding rejects a stale setup revision without partial state', async () => {
  const f = await recoveryFixture();
  try {
    await f.identity.beginSlackAppCreation({ setupId: f.setup.id, expectedRevision: f.setup.revision, manifestFingerprint: 'f'.repeat(64) });
    await assert.rejects(f.client.refreshClaim(), /changed|transition|concurrent/i);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    assert.deepEqual(await f.config.listWorkspaceInstallations(), []);
    assert.equal(await f.settings.getSetting(GATEWAY_BINDING_SETTING), undefined);
  } finally { f.settings.close(); }
});

test('protected resume preserves a bound claim after a rejected own-app detour', async () => {
  const f = await recoveryFixture();
  try {
    const pending = await f.identity.beginSlackAppCreation({ setupId: f.setup.id,
      expectedRevision: f.setup.revision, manifestFingerprint: 'f'.repeat(64) });
    const current = await f.identity.failSlackAppCreation({ setupId: f.setup.id,
      expectedRevision: pending.revision, state: 'awaiting_app_creation', errorCode: 'invalid_auth' });
    await assert.rejects(f.client.refreshClaim(), /changed|transition|concurrent/i);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    await f.client.resumeClaimSetup({ setupId: current.id, setupRevision: current.revision });
    const resumed = JSON.parse((await f.settings.getSetting(GATEWAY_CLAIM_SETTING))!);
    assert.deepEqual(resumed, { ...JSON.parse(f.raw), setupRevision: current.revision });
    assert.equal((await f.client.refreshClaim()).state, 'bound');
    assert.equal((await f.identity.getSlackSetupTransaction(f.setup.id))?.state, 'bot_installed');
    assert.equal(f.gateway.requests.filter(({ path }) => path === '/v1/claims').length, 1);
  } finally { f.settings.close(); }
});

test('claim authority refresh refuses a changed claim, old setup, advanced stage or expired link', async () => {
  const f = await recoveryFixture();
  try {
    const input = { expectedClaim: f.raw, setupId: f.setup.id, setupRevision: f.setup.revision, now: NOW };
    for (const invalid of [
      { ...input, expectedClaim: JSON.stringify({ ...JSON.parse(f.raw), claimId: 'older_claim' }) },
      { ...input, setupRevision: f.setup.revision - 1 },
      { ...input, setupId: 'different_setup' },
      { ...input, now: f.setup.expiresAt },
    ]) assert.equal(await f.config.refreshGatewayClaimSetup(invalid), false);
    await f.settings.setSetting(GATEWAY_BINDING_SETTING, '{}');
    assert.equal(await f.config.refreshGatewayClaimSetup(input), false);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    await f.settings.deleteSetting(GATEWAY_BINDING_SETTING);
    const ahead = JSON.stringify({ ...JSON.parse(f.raw), setupRevision: f.setup.revision + 1 });
    await f.settings.setSetting(GATEWAY_CLAIM_SETTING, ahead);
    assert.equal(await f.config.refreshGatewayClaimSetup({ ...input, expectedClaim: ahead }), false);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), ahead);
    await f.settings.setSetting(GATEWAY_CLAIM_SETTING, f.raw);
    const advanced = await f.identity.beginSlackAppCreation({ setupId: f.setup.id,
      expectedRevision: f.setup.revision, manifestFingerprint: 'f'.repeat(64) });
    assert.equal(await f.config.refreshGatewayClaimSetup({ ...input, setupRevision: advanced.revision }), false);
    assert.equal(await f.settings.getSetting(GATEWAY_CLAIM_SETTING), f.raw);
    assert.deepEqual(await f.config.listWorkspaceInstallations(), []);
  } finally { f.settings.close(); }
});

test('concurrent protected resumes recognize the same renewed setup claim', async (t) => {
  const f = await recoveryFixture();
  try {
    const current = await f.identity.reserveSlackSetupTransaction({
      locatorHash: 'c'.repeat(64), issuedAt: NOW, expiresAt: NOW + 600_000,
      destination: '/admin/onboarding', canonicalAdminOrigin: 'https://self-hosted.example',
    });
    const refresh = f.config.refreshGatewayClaimSetup.bind(f.config);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.mock.method(f.config, 'refreshGatewayClaimSetup', async (input: RefreshGatewayClaimSetupInput) => {
      if (++calls === 2) release();
      await gate;
      return refresh(input);
    });
    const setup = { setupId: current.id, setupRevision: current.revision };
    await Promise.all([f.client.resumeClaimSetup(setup), f.client.resumeClaimSetup(setup)]);
    assert.equal(calls, 2);
    assert.deepEqual(JSON.parse((await f.settings.getSetting(GATEWAY_CLAIM_SETTING))!),
      { ...JSON.parse(f.raw), setupRevision: current.revision });
    assert.equal(f.gateway.requests.filter(({ path }) => path === '/v1/claims').length, 1);
  } finally { f.settings.close(); }
});

test('concurrent Add requests return only the winning retained claim', async () => {
  const stores = gatewayStores(() => NOW);
  const keyring = generateCredentialKeyring('key_gateway');
  let creates = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetcher: typeof fetch = async (url) => {
    if (String(url).endsWith('/v1/claims')) {
      const id = `claim_${++creates}`;
      if (creates === 2) release();
      await gate;
      return json({ protocolVersion: 1, claimId: id, authorizationUrl: `https://gateway.chickpea.test/install/${id}`, expiresAt: NOW + 600_000 });
    }
    return json({ protocolVersion: 1, claimId: new URL(String(url)).pathname.split('/').at(-1), state: 'pending', expiresAt: NOW + 600_000 });
  };
  const makeClient = () => new GatewayDeploymentClient({ ...stores, keyring, gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: fetcher, now: () => NOW });
  try {
    const results = await Promise.all([makeClient().beginClaim(), makeClient().beginClaim()]);
    const retained = JSON.parse((await stores.settings.getSetting(GATEWAY_CLAIM_SETTING))!);
    assert.equal(creates, 2);
    assert.equal(results[0].claimId, retained.claimId);
    assert.equal(results[1].authorizationUrl, retained.authorizationUrl);
  } finally { stores.settings.close(); }
});

test('claim write contention preserves the explicit reconnect intent', async (t) => {
  const f = await recoveryFixture();
  try {
    await f.client.refreshClaim();
    const apply = f.settings.applySettingsPatch.bind(f.settings);
    let contended = false;
    t.mock.method(f.settings, 'applySettingsPatch', async (patch: SettingsPatch) => {
      if (!contended && patch.set?.some(({ key }) => key === GATEWAY_CLAIM_SETTING)) {
        contended = true;
        return false;
      }
      return apply(patch);
    });
    await f.client.beginClaim(undefined, undefined, { reconnect: true });
    const creates = f.gateway.requests.filter(({ path }) => path === '/v1/claims');
    assert.equal(creates.length, 3);
    assert.equal(creates[1]!.body.reconnectBindingId, 'binding_test');
    assert.equal(creates[2]!.body.reconnectBindingId, 'binding_test');
    assert.ok(await f.settings.getSetting(GATEWAY_CLAIM_SETTING));
  } finally { f.settings.close(); }
});

test('gateway uploads reject oversized encoded requests before sending any file bytes', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings, config, keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: gateway.fetch, now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const before = gateway.requests.length;
    await assert.rejects(client.call('files.uploadV2', {
      channel_id: 'CTEST', thread_ts: '1.0', filename: 'large.bin',
      file: new Uint8Array(800 * 1024),
    }), (error: unknown) => error instanceof SlackTransportError &&
      error.code === 'gateway_request_too_large' && !error.retryable && error.effectOutcome === 'failed');
    assert.equal(gateway.requests.length, before);
    await client.call('files.uploadV2', {
      channel_id: 'CTEST', thread_ts: '1.0', filename: 'small.bin',
      file: new Uint8Array(700 * 1024),
    });
    assert.equal(gateway.requests.length, before + 1);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway operations refuse a web conversation id before signing or sending', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings, config, keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: gateway.fetch, now: () => NOW,
  });
  const webId = 'Dweb_abcdefghijkl2345';
  const refused = (code: string) => (error: unknown) => error instanceof SlackTransportError &&
    error.code === code && !error.retryable && error.effectOutcome === 'failed';
  class Tagged {
    readonly origin = webId;
    toJSON() { return 'tagged'; }
  }
  const buffered = new Readable({ objectMode: true, read() {} });
  buffered.push(webId);
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const before = gateway.requests.length;
    await assert.rejects(client.call('chat.postMessage', { channel: webId, text: 'hi' }), refused('channel_not_found'));
    await assert.rejects(
      createGatewaySlackWebClient(client).conversations.replies({ channel: webId, ts: '1.0' }),
      refused('channel_not_found'),
    );
    for (const metadata of [
      { event_type: 'reply', event_payload: { toJSON: () => ({ origin: webId }) } },
      { event_type: 'reply', event_payload: new Tagged() },
      { event_type: 'reply', event_payload: { buffered } },
    ]) {
      await assert.rejects(
        client.call('chat.postMessage', { channel: 'C_SUPPORT', text: 'hi', metadata }),
        refused('web_conversation_reference'),
      );
    }
    await assert.rejects(client.call('chat.update', {
      channel: 'C_SUPPORT', ts: '1.0',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `from <${webId}>` } }],
    }), refused('web_conversation_reference'));
    await assert.rejects(client.readAttachment(webId, 4_096), refused('web_conversation_reference'));
    assert.equal(gateway.requests.length, before);

    const input = { channel: 'C_SUPPORT', text: 'hi', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'D0123ABCDEF' } }] };
    await client.call('chat.postMessage', input);
    assert.deepEqual(gateway.operations.at(-1), { operation: 'chat.postMessage', input });
  } finally {
    settings.close();
    config.close();
  }
});

test('a delayed create cannot replace an installation that bound while it was in flight', async () => {
  const stores = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const keyring = generateCredentialKeyring('key_gateway');
  let creates = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/v1/claims') && ++creates === 2) {
      await gate;
      return json({ protocolVersion: 1, claimId: 'claim_late', authorizationUrl: 'https://gateway.chickpea.test/install/claim_late', expiresAt: NOW + 600_000 });
    }
    return gateway.fetch(url, init);
  };
  const makeClient = () => new GatewayDeploymentClient({ ...stores, keyring, gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: fetcher, now: () => NOW });
  const clients = [makeClient(), makeClient()];
  try {
    const attempts = clients.map((client) => client.beginClaim());
    const winner = await Promise.race(attempts.map((attempt, index) => attempt.then(() => index)));
    assert.equal((await clients[winner]!.refreshClaim()).state, 'bound');
    release();
    await assert.rejects(attempts[1 - winner]!, /gateway_already_connected/);
    assert.equal(await stores.settings.getSetting(GATEWAY_CLAIM_SETTING), undefined);
    assert.equal((await stores.config.getWorkspaceInstallation('TGATEWAY'))?.gatewayBindingId, 'binding_test');
  } finally { release(); stores.settings.close(); }
});

test('gateway client survives async resolver and Promise assimilation without a Slack call', async () => {
  const calls: string[] = [];
  const client = createGatewaySlackWebClient({
    workspaceId: 'TTEST',
    call: async (operation) => { calls.push(operation); return {}; },
  });
  assert.equal(await Promise.resolve(client), client);
  assert.equal(await (async () => client)(), client);
  assert.deepEqual(calls, []);
  await client.assistant.threads.setStatus({ channel_id: 'DTEST', thread_ts: '1.0', status: '' });
  assert.deepEqual(calls, ['assistant.threads.setStatus']);
  assert.throws(() => (client as unknown as Record<string, unknown>).notAllowed, /unavailable/);
});

test('gateway installation authority authenticates the exact binding and rejects stale or expanded responses', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings, config, keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test', fetch: gateway.fetch, now: () => NOW,
  });
  try {
    await assert.rejects(client.installationAuthority(), /gateway_not_connected/);
    await client.beginClaim();
    await client.refreshClaim();
    const authority = await client.installationAuthority();
    assert.equal(authority.binding.workspaceId, 'TGATEWAY');
    assert.deepEqual(authority.grantedScopes, ['chat:write']);
    const request = gateway.requests.at(-1)!.body;
    assert.equal(request.kind, 'installation.status');
    assert.equal(await verifyGatewayRequestSignature({
      publicKey: gateway.publicKey!,
      request: request as Parameters<typeof verifyGatewayRequestSignature>[0]['request'],
    }), true);
    for (const mutate of [
      (value: Record<string, unknown>) => ({ ...value, requestId: 'other' }),
      (value: Record<string, unknown>) => ({ ...value, observedAt: NOW - 60_001 }),
      (value: Record<string, unknown>) => ({ ...value, observedAt: NOW + 60_001 }),
      (value: Record<string, unknown>) => ({ ...value, botToken: 'must-not-escape' }),
      (value: Record<string, unknown>) => ({ ...value, grantedScopes: ['bad scope'] }),
      ...['workspaceId', 'appId', 'botUserId', 'bindingId', 'deploymentId', 'installedAt'].map((field) =>
        (value: Record<string, unknown>) => ({ ...value, binding: { ...(value.binding as object), [field]: 'other' } })),
    ]) {
      gateway.statusProjection = mutate;
      await assert.rejects(client.installationAuthority(), /authority mismatch/);
    }
    gateway.statusProjection = (value) => ({ ...value, health: 'revoked' });
    assert.equal((await client.installationAuthority()).health, 'revoked');
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway signing payloads use locale-independent code-unit key order', () => {
  assert.equal(
    canonicalGatewayPayload({ a: 1, _: 2, A: 3, nested: { z: 1, Z: 2 } }),
    '{"A":3,"_":2,"a":1,"nested":{"Z":2,"z":1}}',
  );
});

test('fresh deployments default to the live shared gateway origin', () => {
  const prior = process.env.CHICKPEA_GATEWAY_URL;
  delete process.env.CHICKPEA_GATEWAY_URL;
  try {
    assert.equal(
      resolveChickpeaGatewayUrl(),
      `${DEFAULT_CHICKPEA_GATEWAY_URL}/`,
    );
    assert.equal(
      DEFAULT_CHICKPEA_GATEWAY_URL,
      'https://chickpea-slack-gateway.pejmanjohn.workers.dev',
    );
    assert.throws(
      () => resolveChickpeaGatewayUrl({
        CHICKPEA_GATEWAY_URL: 'https://gateway.example/tenant',
      } as never),
      /HTTPS origin/,
    );
  } finally {
    if (prior === undefined) delete process.env.CHICKPEA_GATEWAY_URL;
    else process.env.CHICKPEA_GATEWAY_URL = prior;
  }
});

test('gateway deployment identity retries after a transient settings failure', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  let failIdentityRead = true;
  const flakySettings = new Proxy(settings, {
    get(target, property) {
      if (property === 'getSetting') {
        return async (key: string) => {
          if (failIdentityRead && key === GATEWAY_DEPLOYMENT_IDENTITY_SETTING) {
            failIdentityRead = false;
            throw new Error('settings temporarily unavailable');
          }
          return target.getSetting(key);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new GatewayDeploymentClient({
    settings: flakySettings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await assert.rejects(client.beginClaim(), /temporarily unavailable/);
    const claim = await client.beginClaim();
    assert.equal(claim.claimId, 'claim_test');
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway reconnect replaces only an unreadable deployment identity', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const first = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await first.beginClaim();
    const original = JSON.parse(
      (await settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING))!,
    ) as { deploymentId: string };
    await config.ensureWorkspaceInstallation({
      workspaceId: 'TGATEWAY',
      transportMode: 'gateway',
      gatewayBindingId: 'binding_recovery',
    });
    await settings.applySettingsPatch({
      set: [
        { key: GATEWAY_SESSION_SETTING, value: '{"health":"offline"}' },
      ],
    });

    const replacement = new GatewayDeploymentClient({
      settings,
      config,
      keyring: generateCredentialKeyring('key_gateway'),
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: gateway.fetch,
      now: () => NOW,
    });
    const claim = await replacement.beginClaim(undefined, undefined, { reconnect: true });
    const recovered = JSON.parse(
      (await settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING))!,
    ) as { deploymentId: string };

    assert.equal(claim.claimId, 'claim_test');
    assert.notEqual(recovered.deploymentId, original.deploymentId);
    assert.equal(gateway.requests.at(-1)?.body.reconnectBindingId, 'binding_recovery');
    assert.equal(await settings.getSetting(GATEWAY_BINDING_SETTING), undefined);
    assert.equal(await settings.getSetting(GATEWAY_SESSION_SETTING), undefined);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway reconnect retains a concurrently replaced deployment identity', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const firstKeyring = generateCredentialKeyring('key_gateway');
  const replacementKeyring = generateCredentialKeyring('key_gateway');
  const first = new GatewayDeploymentClient({
    settings,
    config,
    keyring: firstKeyring,
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await first.beginClaim();
    const { settings: replacementSettings, config: replacementConfig } = gatewayStores(() => NOW);
    const replacementClient = new GatewayDeploymentClient({
      settings: replacementSettings,
      config: replacementConfig,
      keyring: replacementKeyring,
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: gateway.fetch,
      now: () => NOW,
    });
    await replacementClient.beginClaim();
    const winningIdentity = (await replacementSettings.getSetting(
      GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
    ))!;
    replacementSettings.close();
    replacementConfig.close();

    let raced = false;
    const racingSettings = new Proxy(settings, {
      get(target, property) {
        if (property === 'applySettingsPatch') {
          return async (patch: Parameters<SettingsStore['applySettingsPatch']>[0]) => {
            if (!raced && patch.expected?.key === GATEWAY_DEPLOYMENT_IDENTITY_SETTING) {
              raced = true;
              await target.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, winningIdentity);
            }
            return target.applySettingsPatch(patch);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const client = new GatewayDeploymentClient({
      settings: racingSettings,
      config,
      keyring: replacementKeyring,
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: gateway.fetch,
      now: () => NOW,
    });

    const claim = await client.beginClaim(undefined, undefined, { reconnect: true });
    assert.equal(claim.claimId, 'claim_test');
    assert.equal(
      await settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING),
      winningIdentity,
    );
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway identity recovery bounds repeated compare-and-set contention', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const first = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await first.beginClaim();
    let contentions = 0;
    const contendedSettings = new Proxy(settings, {
      get(target, property) {
        if (property === 'applySettingsPatch') {
          return async (patch: Parameters<SettingsStore['applySettingsPatch']>[0]) => {
            if (patch.expected?.key === GATEWAY_DEPLOYMENT_IDENTITY_SETTING) {
              contentions += 1;
              return false;
            }
            return target.applySettingsPatch(patch);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const replacement = new GatewayDeploymentClient({
      settings: contendedSettings,
      config,
      keyring: generateCredentialKeyring('key_gateway'),
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: gateway.fetch,
      now: () => NOW,
    });

    await assert.rejects(
      replacement.beginClaim(undefined, undefined, { reconnect: true }),
      (error: unknown) => error instanceof SlackTransportError &&
        error.operation === 'gateway.claim' &&
        error.code === 'gateway_identity_contended' &&
        error.retryable,
    );
    assert.equal(contentions, 3);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway client preserves the Cloudflare global fetch receiver', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const originalFetch = globalThis.fetch;
  let receiverWasGlobal = false;
  globalThis.fetch = function (this: unknown, _input: string | URL | Request) {
    receiverWasGlobal = this === globalThis;
    return Promise.resolve(new Response(JSON.stringify({
      protocolVersion: 1,
      claimId: 'claim_receiver',
      expiresAt: NOW + 60_000,
      authorizationUrl: 'https://gateway.chickpea.test/install/claim_receiver',
    }), { status: 201, headers: { 'content-type': 'application/json' } }));
  } as typeof fetch;
  try {
    const client = new GatewayDeploymentClient({
      settings,
      config,
      keyring: generateCredentialKeyring('key_gateway'),
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      now: () => NOW,
    });
    await client.beginClaim();
    assert.equal(receiverWasGlobal, true);
  } finally {
    globalThis.fetch = originalFetch;
    settings.close();
    config.close();
  }
});

test('gateway client uses Cloudflare-safe manual redirects and rejects them', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  let observedRedirect: RequestRedirect | undefined;
  const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    observedRedirect = init?.redirect;
    return new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.example/collect' },
    });
  };
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch,
    now: () => NOW,
  });
  try {
    await assert.rejects(
      client.beginClaim(),
      (error: unknown) => error instanceof SlackTransportError
        && error.code === 'gateway_redirect_rejected',
    );
    assert.equal(observedRedirect, 'manual');
  } finally {
    settings.close();
    config.close();
  }
});

test('shared-app claim binds one workspace without storing Slack credentials', async () => {
  const { settings, config, identity } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const productEvents: ProductTelemetryEventInput[] = [];
  const client = new GatewayDeploymentClient({
    settings,
    config,
    identity,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
    productTelemetry: { capture: (event) => productEvents.push(event) },
  });
  try {
    const setup = await identity.reserveSlackSetupTransaction({
      locatorHash: 'a'.repeat(64),
      issuedAt: NOW,
      expiresAt: NOW + 7 * 24 * 60 * 60_000,
      destination: '/admin/onboarding',
      canonicalAdminOrigin: 'https://self-hosted.example',
    });
    const claim = await client.beginClaim(
      'https://self-hosted.example/admin/settings/slack',
      { setupId: setup.id, setupRevision: setup.revision },
    );
    assert.equal(claim.authorizationUrl, 'https://gateway.chickpea.test/install/claim_test');
    assert.equal(
      await settings.getSetting(SLACK_SETTING_KEYS.publicUrl),
      'https://self-hosted.example',
    );
    assert.equal(gateway.requests[0]?.path, '/v1/claims');
    assert.equal(gateway.requests[0]?.body.kind, 'claim.create');
    assert.equal(await verifyGatewayRequestSignature({
      publicKey: gateway.publicKey!,
      request: gateway.requests[0]!.body as never,
    }), true);

    const status = await client.refreshClaim();
    assert.equal(status.state, 'bound');
    assert.equal(client.workspaceId, 'TGATEWAY');
    assert.equal(await settings.getSetting(GATEWAY_BINDING_SETTING) !== undefined, true);
    const installation = await config.getWorkspaceInstallation('TGATEWAY');
    assert.equal(installation?.transportMode, 'gateway');
    assert.equal(installation?.gatewayBindingId, 'binding_test');
    assert.equal(installation?.botUserId, 'UBOT');
    assert.equal(installation?.teamId, 'TGATEWAY');
    assert.equal(installation?.health, 'healthy');
    const installedSetup = await identity.getSlackSetupTransaction(setup.id);
    assert.equal(installedSetup?.state, 'bot_installed');
    assert.equal(installedSetup?.installerSlackUserId, 'UINSTALLER');

    assert.deepEqual(productEvents, [{
      event: 'workspace_connected',
      workspaceId: 'TGATEWAY',
      transportMode: 'gateway',
    }]);

    const storedIdentity = await settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING);
    assert.ok(storedIdentity);
    assert.doesNotMatch(storedIdentity, /"d"\s*:/);
    assert.doesNotMatch(storedIdentity, /xox[baprs]-/i);
  } finally {
    settings.close();
    config.close();
    identity.close();
  }
});

test('a gateway reconnect cannot silently rebind a deployment to another workspace', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await config.ensureWorkspaceInstallation({
      workspaceId: 'T_ALREADY_BOUND',
      transportMode: 'gateway',
    });
    await client.beginClaim();
    await assert.rejects(
      client.refreshClaim(),
      /already connected to Slack workspace T_ALREADY_BOUND/,
    );
    assert.equal(await config.getWorkspaceInstallation('TGATEWAY'), undefined);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway transport failures preserve the exact Slack operation for ambiguity handling', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const keyring = generateCredentialKeyring('key_gateway');
  try {
    const connected = new GatewayDeploymentClient({
      settings,
      config,
      keyring,
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: gateway.fetch,
      now: () => NOW,
    });
    await connected.beginClaim();
    await connected.refreshClaim();
    const disconnected = new GatewayDeploymentClient({
      settings,
      config,
      keyring,
      gatewayBaseUrl: 'https://gateway.chickpea.test',
      fetch: async () => { throw new Error('network reset'); },
      now: () => NOW,
    });
    await assert.rejects(
      disconnected.call('usergroups.create', {
        name: 'Support', handle: 'support', description: 'Support Agent',
      }),
      (error: unknown) => error instanceof SlackTransportError &&
        error.operation === 'usergroups.create' && error.retryable === true,
    );
    assert.deepEqual(warnings.mock.calls.at(-1)?.arguments, [
      '[chickpea] shared Slack gateway request failed before response:',
      { operation: 'usergroups.create', kind: 'Error' },
    ]);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway client marks an explicit operation rejection as a confirmed failed effect', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/operations') {
        return json({ error: 'operation_field_not_allowed' }, 403);
      }
      return gateway.fetch(input, init);
    },
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    await assert.rejects(
      client.call('chat.startStream', { channel: 'C_SUPPORT', chunks: [] }),
      (error: unknown) => error instanceof SlackTransportError &&
        error.code === 'operation_field_not_allowed' &&
        error.effectOutcome === 'failed',
    );
  } finally {
    settings.close();
    config.close();
  }
});

test('a gateway per-binding rate limit surfaces as a named, retryable, confirmed-failed outcome', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  let requests = 0;
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/operations') {
        requests += 1;
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        // Exact body the shared gateway returns from consumeRateLimit.
        return json({
          protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
          requestId: request.requestId,
          ok: false,
          error: { code: 'gateway_rate_limited', retryable: true },
        }, 429);
      }
      return gateway.fetch(input, init);
    },
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    await assert.rejects(
      client.call('users.info', { user: 'U_ALICE' }),
      (error: unknown) => error instanceof SlackTransportError &&
        error.operation === 'users.info' &&
        error.code === 'gateway_rate_limited' &&
        error.retryable === true &&
        error.effectOutcome === 'failed',
    );
    assert.equal(requests, 1);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway HTTP failures keep string codes, name a bare 429 and honor Retry-After', () => {
  const headers = (value?: string) => new Headers(value ? { 'retry-after': value } : {});
  const named = gatewayHttpFailure('auth.test', { status: 403, headers: headers() }, 'binding_revoked');
  assert.equal(named.code, 'binding_revoked');
  assert.equal(named.retryable, false);
  assert.equal(named.effectOutcome, 'failed');
  const bare = gatewayHttpFailure('auth.test', { status: 429, headers: headers('7') }, undefined);
  assert.equal(bare.code, 'gateway_rate_limited');
  assert.equal(bare.retryable, true);
  assert.equal(bare.retryAfterMs, 7_000);
  const upstream = gatewayHttpFailure('auth.test', { status: 503, headers: headers() }, { code: 42 });
  assert.equal(upstream.code, 'gateway_rejected');
  assert.equal(upstream.retryable, true);
  assert.equal(upstream.effectOutcome, 'unknown');
});

test('gateway attachment read signs the exact binary contract and returns only validated metadata and bytes', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const bytes = new TextEncoder().encode('one page');
  let attachmentRequest: Record<string, unknown> | undefined;
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/attachments/read') {
        attachmentRequest = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(bytes, {
          headers: {
            'content-type': 'text/plain',
            'x-chickpea-complete': 'true',
            'x-chickpea-content-length': String(bytes.byteLength),
            'x-chickpea-file-id': 'F_TEXT',
            'x-chickpea-filename': Buffer.from('notes.txt').toString('base64url'),
            'x-chickpea-protocol-version': String(CHICKPEA_GATEWAY_PROTOCOL_VERSION),
            'x-chickpea-representation': 'text_original',
            'x-chickpea-request-id': String(attachmentRequest.requestId),
          },
        });
      }
      return gateway.fetch(input, init);
    },
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();

    const result = await client.readAttachment('F_TEXT', 4_096);

    assert.deepEqual(result, {
      fileId: 'F_TEXT',
      filename: 'notes.txt',
      representation: 'text_original',
      contentType: 'text/plain',
      bytes,
    });
    assert.equal(attachmentRequest?.kind, 'slack.attachment.read');
    assert.equal(attachmentRequest?.bindingId, 'binding_test');
    assert.equal(attachmentRequest?.workspaceId, 'TGATEWAY');
    assert.equal(attachmentRequest?.fileId, 'F_TEXT');
    assert.equal(attachmentRequest?.maxBytes, 4_096);
    assert.ok(await verifyGatewayRequestSignature({
      publicKey: gateway.publicKey!,
      request: attachmentRequest as never,
    }));
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway attachment read preserves bounded conversion and reconnect error envelopes', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const errors = [
    { code: 'conversion_pending', retryable: true, status: 409 },
    { code: 'binding_reconnect_required', retryable: false, status: 403 },
  ];
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/attachments/read') {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const failure = errors.shift()!;
        return json({
          protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
          requestId: request.requestId,
          ok: false,
          error: { code: failure.code, retryable: failure.retryable },
        }, failure.status);
      }
      return gateway.fetch(input, init);
    },
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    await assert.rejects(
      client.readAttachment('F_CONVERTING', 4_096),
      (error: unknown) => error instanceof SlackTransportError &&
        error.code === 'conversion_pending' && error.retryable,
    );
    await assert.rejects(
      client.readAttachment('F_RECONNECT', 4_096),
      (error: unknown) => error instanceof SlackTransportError &&
        error.code === 'binding_reconnect_required' && !error.retryable,
    );
  } finally {
    settings.close();
    config.close();
  }
});

test('an older gateway route-level 404 reports missing attachment support', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({ settings, config,
    keyring: generateCredentialKeyring('key_gateway'), gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => new URL(input instanceof Request ? input.url : input.toString()).pathname.endsWith('/attachments/read')
      ? json({ error: 'not_found' }, 404) : gateway.fetch(input, init), now: () => NOW,
  });
  try {
    await client.beginClaim(); await client.refreshClaim();
    await assert.rejects(client.readAttachment('F_TEXT', 4096),
      (error: unknown) => error instanceof SlackTransportError && error.code === 'gateway_attachment_unsupported');
  } finally { settings.close(); config.close(); }
});

/** A bound client whose attachment route answers `respond`, recording each signed request. */
async function attachmentClient(respond: (request: Record<string, unknown>) => Response) {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const requests: Array<Record<string, unknown>> = [];
  const client = new GatewayDeploymentClient({
    settings, config, keyring: generateCredentialKeyring('key_gateway'), gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      if (!new URL(input instanceof Request ? input.url : input.toString()).pathname.endsWith('/attachments/read')) {
        return gateway.fetch(input, init);
      }
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(request);
      return respond(request);
    },
    now: () => NOW,
  });
  await client.beginClaim();
  await client.refreshClaim();
  return { client, gateway, requests, close() { settings.close(); config.close(); } };
}

function zipRead(request: Record<string, unknown>, contentType = 'application/zip'): Response {
  const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
  return new Response(bytes, {
    headers: {
      'content-type': contentType,
      'x-chickpea-complete': 'true',
      'x-chickpea-content-length': String(bytes.byteLength),
      'x-chickpea-file-id': String(request.fileId),
      'x-chickpea-filename': Buffer.from('skills.zip').toString('base64url'),
      'x-chickpea-protocol-version': String(CHICKPEA_GATEWAY_PROTOCOL_VERSION),
      'x-chickpea-representation': 'zip_original',
      'x-chickpea-request-id': String(request.requestId),
    },
  });
}

test('a skill read signs accept and takes zip_original only when it asked for one', async () => {
  let contentType = 'application/zip';
  const { client, gateway, requests, close } = await attachmentClient((request) => zipRead(request, contentType));
  try {
    const read = await client.readAttachment('F_ZIP', 4_096, undefined, ['text_original', 'zip_original']);
    assert.deepEqual([read.representation, read.contentType, read.filename], ['zip_original', 'application/zip', 'skills.zip']);
    assert.deepEqual(requests[0]?.accept, ['text_original', 'zip_original']);
    assert.ok(await verifyGatewayRequestSignature({ publicKey: gateway.publicKey!, request: requests[0] as never }),
      'accept is part of the signed request');
    assert.ok(await verifyGatewayRequestSignature({ publicKey: gateway.publicKey!, request: { ...requests[0], accept: ['zip_original'] } as never }) === false,
      'a changed accept breaks the signature');

    // An analysis or image read sends no accept, so a faulty gateway cannot hand it a zip.
    await assert.rejects(client.readAttachment('F_ZIP', 4_096),
      (error: unknown) => error instanceof SlackTransportError && error.code === 'invalid_attachment_representation');
    assert.equal('accept' in requests[1]!, false);

    contentType = 'application/octet-stream';
    await assert.rejects(client.readAttachment('F_ZIP', 4_096, undefined, ['zip_original']),
      (error: unknown) => error instanceof SlackTransportError && error.code === 'invalid_attachment_content_type');
  } finally {
    close();
  }
});

test('a gateway older than accept refuses the field, and Core reports missing attachment support', async () => {
  // The old gateway's exact answer: it rejects the unknown field before reading the request ID.
  const { client, close } = await attachmentClient(() => json({
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    requestId: 'unknown',
    ok: false,
    error: { code: 'attachment_field_not_allowed', retryable: false },
  }, 403));
  try {
    await assert.rejects(client.readAttachment('F_ZIP', 4_096, undefined, ['text_original', 'zip_original']),
      (error: unknown) => error instanceof SlackTransportError && error.code === 'gateway_attachment_unsupported');
    await assert.rejects(client.readAttachment('F_TEXT', 4_096),
      (error: unknown) => error instanceof SlackTransportError && error.code === 'attachment_request_mismatch',
      'a read that sent no accept keeps treating a foreign request ID as a mismatch');
  } finally {
    close();
  }
});

test('gateway attachment headers and per-file ceiling accept exact values and reject one over', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  let attachmentFetches = 0;
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/attachments/read') {
        attachmentFetches += 1;
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const filename = attachmentFetches === 1 ? 'x'.repeat(256) : 'x'.repeat(257);
        return new Response(Uint8Array.of(0x61), {
          headers: {
            'content-length': '1',
            'content-type': 'text/plain',
            'x-chickpea-complete': 'true',
            'x-chickpea-content-length': '1',
            'x-chickpea-file-id': String(request.fileId),
            'x-chickpea-filename': Buffer.from(filename).toString('base64url'),
            'x-chickpea-protocol-version': String(CHICKPEA_GATEWAY_PROTOCOL_VERSION),
            'x-chickpea-representation': 'text_original',
            'x-chickpea-request-id': String(request.requestId),
          },
        });
      }
      return gateway.fetch(input, init);
    },
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const exact = await client.readAttachment('F_EXACT', 8 * 1_024 * 1_024);
    assert.equal(exact.filename.length, 256);
    assert.equal(attachmentFetches, 1);

    await assert.rejects(
      client.readAttachment('F_OVER', 8 * 1_024 * 1_024 + 1),
      (error: unknown) => error instanceof SlackTransportError &&
        error.code === 'invalid_max_bytes',
    );
    assert.equal(attachmentFetches, 1);

    await assert.rejects(
      client.readAttachment('F_FILENAME', 1),
      (error: unknown) => error instanceof SlackTransportError &&
        error.code === 'invalid_attachment_filename',
    );
    assert.equal(attachmentFetches, 2);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway transport maps only allowlisted tenant-bound Slack operations', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const transport = createGatewaySlackTransport(client);
    assert.deepEqual(await transport.lookupMember('U_MEMBER'), {
      id: 'U_MEMBER', teamId: 'TGATEWAY', name: 'ada', handle: 'ada', displayName: 'Ada',
      realName: 'Ada Lovelace', email: 'ada@example.test',
      avatarUrl: 'https://avatars.slack-edge.com/ada.png',
      deleted: false, bot: false, appUser: false, restricted: false,
      ultraRestricted: false, stranger: false,
    });
    assert.deepEqual(await transport.listChannels(), {
      channels: [{
        id: 'C_SUPPORT', name: 'support', private: false, member: true, archived: false,
      }],
      truncated: false,
    });
    const group = await transport.createUserGroup({
      name: 'Support', handle: 'support', description: 'Support Agent',
    });
    assert.equal(group.handle, 'support');
    const posted = await transport.postMessage({
      channelId: 'C_SUPPORT', threadTs: '1.1', text: 'Done',
      persona: { name: 'Support', avatarUrl: 'https://cdn.example.test/avatar.png' },
    });
    assert.deepEqual(posted, { channelId: 'C_SUPPORT', ts: '2.2' });
    assert.deepEqual(gateway.operations.map((entry) => entry.operation), [
      'users.info', 'conversations.list', 'usergroups.create', 'chat.postMessage',
    ]);
    assert.ok(gateway.requests.slice(2).every((entry) =>
      entry.body.workspaceId === 'TGATEWAY' && entry.body.bindingId === 'binding_test'
    ));
    assert.ok(await Promise.all(gateway.requests.slice(2).map((entry) =>
      verifyGatewayRequestSignature({ publicKey: gateway.publicKey!, request: entry.body as never })
    )).then((values) => values.every(Boolean)));
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway client publishes an immutable Agent avatar without exposing Slack credentials', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const url = await client.publishAvatar({
      workspaceId: 'TGATEWAY', agentId: 'agent_support', revision: 2,
      contentType: 'image/png', bytes,
    });
    assert.equal(url, 'https://cdn.chickpea.test/avatars/binding_test/agent_support/rev_2.png');
    const request = gateway.requests.find(({ path }) => path === '/v1/avatars');
    assert.ok(request);
    assert.equal(request.body.kind, 'avatar.publish');
    assert.equal(request.body.bindingId, 'binding_test');
    assert.equal(request.body.workspaceId, 'TGATEWAY');
    assert.equal(request.body.agentId, 'agent_support');
    assert.equal(request.body.revision, 'rev_2');
    assert.equal(request.body.contentType, 'image/png');
    assert.equal(request.body.data, 'iVBORw0KGgoB');
    assert.equal(await verifyGatewayRequestSignature({
      publicKey: gateway.publicKey!, request: request.body as never,
    }), true);
    assert.doesNotMatch(JSON.stringify(request.body), /xox[baprs]-/i);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway client requests a fixed generated avatar without sending SVG', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const url = await client.generateAvatar({
      workspaceId: 'TGATEWAY', agentId: 'agent_support', revision: 1,
      seed: 'support-seed',
    });
    assert.equal(url, 'https://cdn.chickpea.test/avatars/binding_test/agent_support/rev_1.png');
    const request = gateway.requests.find(({ path }) => path === '/v1/avatars');
    assert.ok(request);
    assert.equal(request.body.kind, 'avatar.generate');
    assert.equal(request.body.seed, 'support-seed');
    assert.equal(Object.hasOwn(request.body, 'data'), false);
    assert.equal(await verifyGatewayRequestSignature({
      publicKey: gateway.publicKey!, request: request.body as never,
    }), true);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway execution uses the shared app without resolving or storing a bot token', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const fake = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: fake.fetch,
    now: () => NOW,
  });
  resetIdentityVerificationsForTests();
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const execution = await resolveSlackInstallationExecutionContext(
      'TGATEWAY',
      undefined,
      { config, settings, gatewayClient: client },
    );
    assert.equal(execution.transportMode, 'gateway');
    assert.equal(execution.botToken, undefined);
    assert.equal(execution.workspaceId, 'TGATEWAY');
    await verifySlackInstallationTurnAccess(execution, {
      workspaceId: 'TGATEWAY', channelId: 'C_SUPPORT', eventId: 'Ev_access',
      text: 'hello', userId: 'U_MEMBER',
      messageTs: '1.2', threadTs: '1.2', source: 'app_mention', contextMode: 'thread',
    });
    const facade = createGatewaySlackWebClient(client);
    assert.throws(() => (facade as unknown as Record<string, unknown>).admin, /unavailable/);
    assert.deepEqual(fake.operations.map(({ operation }) => operation), [
      'auth.test', 'conversations.info',
    ]);
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway execution verifies an unchanged binding identity once per window, never caching a failure', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const fake = new FakeGateway();
  let rateLimitAuthTests = 1;
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/v1/workspaces/TGATEWAY/operations' && rateLimitAuthTests > 0) {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (request.operation === 'auth.test') {
          rateLimitAuthTests -= 1;
          return new Response(JSON.stringify({
            protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
            requestId: request.requestId,
            ok: false,
            error: { code: 'gateway_rate_limited', retryable: true },
          }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '9' } });
        }
      }
      return fake.fetch(input, init);
    },
    now: () => NOW,
  });
  resetIdentityVerificationsForTests();
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const resolve = () => resolveSlackInstallationExecutionContext(
      'TGATEWAY', undefined, { config, settings, gatewayClient: client },
    );
    await assert.rejects(resolve(), (error: unknown) =>
      error instanceof SlackInstallationUnavailableError &&
      error.reasonCode === 'gateway_rate_limited' && error.retryable && error.retryAfterMs === 9_000);
    // The failure was not cached: the next resolution verifies again, and
    // later resolutions (other turns, runner alarms) reuse that verification.
    const [first, second] = await Promise.all([resolve(), resolve()]);
    const third = await resolve();
    for (const execution of [first, second, third]) assert.equal(execution.transportMode, 'gateway');
    assert.deepEqual(fake.operations.map(({ operation }) => operation), ['auth.test']);
  } finally {
    resetIdentityVerificationsForTests();
    settings.close();
    config.close();
  }
});

// Defects caught: a carried verification that a runner ignores (it asks
// Slack again before its first status), one reused for another binding or
// past its expiry, one that outlives the window it was verified in, and a
// mismatched answer handed on as if it were verified.
test('a gateway verification carried from another isolate stands in for auth.test until it expires there, for its own binding only', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const fake = new FakeGateway();
  let authAnswer: Record<string, unknown> | undefined;
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const request = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.pathname === '/v1/workspaces/TGATEWAY/operations' && request.operation === 'auth.test' && authAnswer) {
        fake.operations.push({ operation: 'auth.test', input: {} });
        return json({
          protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION, requestId: request.requestId, ok: true, result: authAnswer,
        });
      }
      return fake.fetch(input, init);
    },
    now: () => NOW,
  });
  const authTests = () => fake.operations.filter(({ operation }) => operation === 'auth.test').length;
  const resolve = () => resolveSlackInstallationExecutionContext(
    'TGATEWAY', undefined, { config, settings, gatewayClient: client },
  );
  resetIdentityVerificationsForTests();
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const installation = await config.getWorkspaceInstallation('TGATEWAY');
    assert.equal(carriedGatewayIdentity(installation), undefined, 'nothing verified yet, nothing to carry');
    await resolve();
    assert.equal(authTests(), 1);
    const carried = carriedGatewayIdentity(installation);
    assert.ok(carried);
    assert.deepEqual({ ...carried, expiresAt: 0 },
      { workspaceId: 'TGATEWAY', bindingId: 'binding_test', botUserId: 'UBOT', expiresAt: 0 },
      'only the ids cross: no token, no credential');
    assert.ok(carried.expiresAt > Date.now() && carried.expiresAt <= Date.now() + IDENTITY_VERIFICATION_TTL_MS);

    // A fresh isolate (a new thread runner) handed it asks Slack nothing.
    resetIdentityVerificationsForTests();
    seedGatewayIdentity(JSON.parse(JSON.stringify(carried)));
    assert.equal((await resolve()).botUserId, 'UBOT');
    assert.equal(authTests(), 1, 'the carried verification stands in for auth.test');

    // A hand-off without one verifies as before.
    resetIdentityVerificationsForTests();
    seedGatewayIdentity(undefined);
    seedGatewayIdentity({ workspaceId: 'TGATEWAY', bindingId: 'binding_test' });
    await resolve();
    assert.equal(authTests(), 2, 'nothing carried, or nothing well formed: the runner asks Slack itself');

    // Another binding's verification, or an expired one, is not this one's.
    resetIdentityVerificationsForTests();
    seedGatewayIdentity({ ...carried, bindingId: 'binding_previous' });
    seedGatewayIdentity({ ...carried, expiresAt: Date.now() - 1 });
    await resolve();
    assert.equal(authTests(), 3);

    // It lasts no longer than one window from now, and never shortens a fresher one.
    resetIdentityVerificationsForTests();
    seedGatewayIdentity({ ...carried, expiresAt: Date.now() + 10 * IDENTITY_VERIFICATION_TTL_MS });
    assert.ok(carriedGatewayIdentity(installation)!.expiresAt <= Date.now() + IDENTITY_VERIFICATION_TTL_MS);
    const kept = carriedGatewayIdentity(installation)!.expiresAt;
    seedGatewayIdentity({ ...carried, expiresAt: Date.now() + 1_000 });
    assert.equal(carriedGatewayIdentity(installation)!.expiresAt, kept);

    // An answer that does not match the installation fails the turn here and is never handed on.
    resetIdentityVerificationsForTests();
    authAnswer = { ok: true, team_id: 'TGATEWAY', user_id: 'U_SOMEONE_ELSE', app_id: 'AGATEWAY' };
    await assert.rejects(resolve(), (error: unknown) =>
      error instanceof SlackInstallationUnavailableError && error.reasonCode === 'gateway_binding_mismatch');
    assert.equal(carriedGatewayIdentity(installation), undefined);
  } finally {
    resetIdentityVerificationsForTests();
    settings.close();
    config.close();
  }
});

test('Agent Session status uses one apiCall bridge for direct and gateway clients', async () => {
  const input = {
    channel_id: 'C_SUPPORT',
    thread_ts: '1787774942.263000',
    status: 'processing' as const,
    title: 'Investigate the alert',
    initiator_user_id: 'U_MEMBER',
    username: 'Support Agent',
    icon_url: 'https://cdn.chickpea.test/support.png',
    icon_emoji: ':seedling:',
  };
  const directCalls: Array<{
    operation: string;
    input: Record<string, unknown> | undefined;
  }> = [];
  const direct = {
    apiCall: async (operation: string, operationInput?: Record<string, unknown>) => {
      directCalls.push({ operation, input: operationInput });
      return { ok: true };
    },
  };
  await setAgentSessionStatus(direct, input);
  assert.deepEqual(directCalls, [{ operation: 'agents.sessions.setStatus', input }]);

  const gatewayCalls: Array<{
    operation: string;
    input: Record<string, unknown>;
  }> = [];
  const facade = createGatewaySlackWebClient({
    workspaceId: 'TGATEWAY',
    call: async (operation, operationInput) => {
      gatewayCalls.push({ operation, input: operationInput });
      return {};
    },
  });
  await setAgentSessionStatus(facade, input);
  await facade.assistant.threads.setStatus({
    channel_id: 'C_SUPPORT',
    thread_ts: '1787774942.263000',
    status: 'is working on the alert',
    username: 'Support Agent',
    icon_url: 'https://cdn.chickpea.test/support.png',
  });
  assert.deepEqual(gatewayCalls, [
    { operation: 'agents.sessions.setStatus', input },
    {
      operation: 'assistant.threads.setStatus',
      input: {
        channel_id: 'C_SUPPORT',
        thread_ts: '1787774942.263000',
        status: 'is working on the alert',
        username: 'Support Agent',
        icon_url: 'https://cdn.chickpea.test/support.png',
      },
    },
  ]);
  await assert.rejects(
    facade.apiCall('agents.sessions.rename', { channel_id: 'C_SUPPORT', title: 'Nope' }),
    /unavailable/,
  );
});

test('shared-app Slack OIDC returns a bounded identity proof without exposing provider tokens', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const authorization = await client.beginOidc({
      clientId: '123.456',
      redirectUri: 'https://self-hosted.example/auth/slack/oidc/callback',
      state: 'state_test',
      nonce: 'nonce_test',
      teamId: 'TGATEWAY',
    });
    assert.equal(authorization.authorizationUrl,
      'https://slack.com/openid/connect/authorize?attempt=oidc_test');
    const proof = await client.exchangeOidc({
      attemptId: 'attempt_test',
      code: 'one_time_code',
      nonce: 'nonce_test',
      expectedTeamId: 'TGATEWAY',
      expectedSlackUserId: 'UINSTALLER',
    });
    assert.deepEqual(proof, {
      slackTeamId: 'TGATEWAY', slackUserId: 'UINSTALLER',
      displayName: 'Installer', contactEmail: 'installer@example.test',
    });
    const oidcRequests = gateway.requests.filter(({ path }) => path.startsWith('/v1/oidc/'));
    assert.deepEqual(oidcRequests.map(({ path }) => path), [
      '/v1/oidc/authorize', '/v1/oidc/exchange',
    ]);
    assert.notEqual(oidcRequests[0]?.body.nonce, oidcRequests[1]?.body.nonce);
    assert.equal(oidcRequests[0]?.body.oidcNonce, 'nonce_test');
    assert.equal(oidcRequests[1]?.body.oidcNonce, 'nonce_test');
    assert.ok(await Promise.all(oidcRequests.map(({ body }) =>
      verifyGatewayRequestSignature({ publicKey: gateway.publicKey!, request: body as never })
    )).then((values) => values.every(Boolean)));
    assert.doesNotMatch(JSON.stringify(proof), /access_token|id_token|xox/i);
  } finally {
    settings.close();
    config.close();
  }
});

test('logical sessions authenticate before delivery, ack once, and fence tenant coordinates', async () => {
  const { settings, config } = gatewayStores(() => NOW);
  const gateway = new FakeGateway();
  const client = new GatewayDeploymentClient({
    settings,
    config,
    keyring: generateCredentialKeyring('key_gateway'),
    gatewayBaseUrl: 'https://gateway.chickpea.test',
    fetch: gateway.fetch,
    now: () => NOW,
  });
  const sent: GatewayClientFrame[] = [];
  const deliveries: string[] = [];
  let answerAtReceipt: GatewayInteractionReceipt | undefined;
  try {
    await client.beginClaim();
    await client.refreshClaim();
    const session = await client.createSession(
      (frame) => sent.push(frame),
      async (delivery) => {
        if (answerAtReceipt) return answerAtReceipt;
        deliveries.push(delivery.deliveryId);
        if (delivery.deliveryId === 'delivery_failure') throw new Error('store unavailable');
        return deliveries.length === 1 ? 'accepted' : 'duplicate';
      },
      undefined,
      [GATEWAY_DURABLE_ADMISSION_CAPABILITY],
    );
    await session.hello();
    assert.equal(sent[0]?.kind, 'session.hello');
    assert.deepEqual(
      sent[0]?.kind === 'session.hello' ? sent[0].capabilities : undefined,
      [GATEWAY_DURABLE_ADMISSION_CAPABILITY],
    );
    await session.handle(JSON.stringify({
      protocolVersion: 1,
      kind: 'session.ready',
      bindingId: 'binding_test',
      workspaceId: 'TGATEWAY',
      sessionId: 'session_test',
      heartbeatIntervalMs: 30_000,
      rotateAt: NOW + 15 * 60_000,
    }));
    assert.equal(gatewaySessionHealthy(session.state(), NOW + 1_000), true);
    const delivery = {
      protocolVersion: 1,
      kind: 'event.deliver',
      deliveryId: 'delivery_test',
      bindingId: 'binding_test',
      workspaceId: 'TGATEWAY',
      envelope: {
        workspaceId: 'TGATEWAY', eventId: 'Ev_test', eventTime: NOW,
        event: { type: 'app_mention', channel: 'C_SUPPORT', user: 'U_MEMBER', ts: '1.1', text: '<@UBOT> hello' },
      },
    };
    await session.handle(JSON.stringify(delivery));
    await session.handle(JSON.stringify({ ...delivery, deliveryId: 'delivery_retry' }));
    await session.handle(JSON.stringify({
      protocolVersion: 1,
      kind: 'interaction.agent_selected',
      deliveryId: 'delivery_selection',
      bindingId: 'binding_test',
      workspaceId: 'TGATEWAY',
      userId: 'U_MEMBER',
      agentId: 'agent_default',
    }));
    await session.handle(JSON.stringify({
      protocolVersion: 1,
      kind: 'interaction.channel_agent_add',
      deliveryId: 'delivery_setup',
      bindingId: 'binding_test',
      workspaceId: 'TGATEWAY',
      userId: 'U_MEMBER',
      channelId: 'C_PRIVATE',
      setupId: '019f12cc-87e1-7000-8123-123456789abc',
      agentId: null,
    }));
    assert.deepEqual(deliveries, [
      'delivery_test', 'delivery_retry', 'delivery_selection', 'delivery_setup',
    ]);
    assert.deepEqual(sent.slice(-4).map((frame) =>
      frame.kind === 'event.ack' ? frame.outcome : undefined
    ), ['accepted', 'duplicate', 'duplicate', 'duplicate']);
    // A modal submission answered at receipt: its ack carries Slack's response.
    const responseAction = { response_action: 'errors', errors: { field: 'Enter a number.' } };
    answerAtReceipt = { outcome: 'accepted', interaction: { responseAction } };
    await session.handle(JSON.stringify({
      protocolVersion: 1, kind: 'interaction.view_submission', deliveryId: 'delivery_view',
      bindingId: 'binding_test', workspaceId: 'TGATEWAY', userId: 'U_MEMBER', viewId: 'V1',
      callbackId: 'chickpea.ui.v1.form', privateMetadata: 'a'.repeat(32), state: {}, triggerId: null,
    }));
    assert.deepEqual(sent.at(-1), {
      protocolVersion: 1, kind: 'event.ack', deliveryId: 'delivery_view', outcome: 'accepted',
      interaction: { responseAction },
    });
    answerAtReceipt = undefined;
    await session.handle(JSON.stringify({ ...delivery, deliveryId: 'delivery_failure' }));
    const failureAck = sent.at(-1);
    assert.equal(failureAck?.kind, 'event.ack');
    assert.equal(failureAck?.kind === 'event.ack' ? failureAck.outcome : undefined, 'rejected');

    await assert.rejects(
      session.handle(JSON.stringify({
        ...delivery,
        deliveryId: 'delivery_wrong_tenant',
        workspaceId: 'T_OTHER',
        envelope: { ...delivery.envelope, workspaceId: 'T_OTHER' },
      })),
      /workspace mismatch/i,
    );
    const failed = session.close('network', () => 0);
    assert.equal(failed.health, 'disconnected');
    assert.equal(failed.retryAt, gatewayReconnectAt(1, NOW, () => 0));
  } finally {
    settings.close();
    config.close();
  }
});

test('gateway setup frames require every bounded coordinate and preserve a null choice', () => {
  const frame = {
    protocolVersion: 1,
    kind: 'interaction.channel_agent_add',
    deliveryId: 'setup_delivery',
    bindingId: 'binding_test',
    workspaceId: 'TGATEWAY',
    userId: 'U_MEMBER',
    channelId: 'C_PRIVATE',
    setupId: '019f12cc-87e1-7000-8123-123456789abc',
    agentId: null,
  };
  assert.deepEqual(parseGatewayFrameText(JSON.stringify(frame)), frame);
  const selected = parseGatewayFrameText(JSON.stringify({ ...frame, agentId: 'agent_support' }));
  assert.equal(selected.kind, 'interaction.channel_agent_add');
  if (selected.kind !== 'interaction.channel_agent_add') assert.fail('expected setup delivery');
  assert.equal(selected.agentId, 'agent_support');
  for (const malformed of [
    { ...frame, channelId: undefined },
    { ...frame, setupId: 'contains whitespace' },
    { ...frame, agentId: 42 },
  ]) {
    assert.throws(() => parseGatewayFrameText(JSON.stringify(malformed)));
  }
});

class FakeGateway {
  readonly requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  readonly operations: Array<{ operation: string; input: Record<string, unknown> }> = [];
  publicKey: GatewayPublicKey | undefined;
  deploymentId = '';
  statusProjection = (value: Record<string, unknown>): Record<string, unknown> => value;
  claimProjection: (value: Record<string, unknown>) => unknown | Promise<unknown> = (value) => value;

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    this.requests.push({ path: url.pathname, body });
    if (url.pathname === '/v1/claims') {
      this.publicKey = body.publicKey as GatewayPublicKey;
      this.deploymentId = String(body.deploymentId);
      return json({
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        claimId: 'claim_test',
        authorizationUrl: 'https://gateway.chickpea.test/install/claim_test',
        expiresAt: NOW + 300_000,
      });
    }
    if (url.pathname === '/v1/claims/claim_test') {
      return json(await this.claimProjection({
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        claimId: 'claim_test', state: 'bound', expiresAt: NOW + 300_000,
        binding: {
          bindingId: 'binding_test', deploymentId: this.deploymentId,
          workspaceId: 'TGATEWAY', appId: 'AGATEWAY', clientId: '123.456',
          botUserId: 'UBOT', installerSlackUserId: 'UINSTALLER',
          sessionUrl: 'wss://gateway.chickpea.test/v1/sessions/binding_test',
          installedAt: NOW,
        },
      }));
    }
    if (url.pathname === '/v1/installations/status') {
      return json(this.statusProjection({
        protocolVersion: 1, kind: 'installation.status', requestId: body.requestId,
        binding: {
          bindingId: 'binding_test', deploymentId: this.deploymentId,
          workspaceId: 'TGATEWAY', appId: 'AGATEWAY', botUserId: 'UBOT', installedAt: NOW,
        },
        grantedScopes: ['chat:write'], grantedUserScopes: ['usergroups:write'],
        health: 'healthy', observedAt: NOW,
      }));
    }
    if (url.pathname === '/v1/workspaces/TGATEWAY/operations') {
      const operation = String(body.operation);
      const operationInput = body.input as Record<string, unknown>;
      this.operations.push({ operation, input: operationInput });
      return json({
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        requestId: body.requestId,
        ok: true,
        result: operationResult(operation, operationInput),
      });
    }
    if (url.pathname === '/v1/avatars') {
      const extension = 'png';
      return json({
        url: `https://cdn.chickpea.test/avatars/${body.bindingId}/${body.agentId}/${body.revision}.${extension}`,
      }, 201);
    }
    if (url.pathname === '/v1/oidc/authorize') {
      return json({
        authorizationUrl: 'https://slack.com/openid/connect/authorize?attempt=oidc_test',
        expiresAt: NOW + 300_000,
      });
    }
    if (url.pathname === '/v1/oidc/exchange') {
      return json({
        slackTeamId: 'TGATEWAY', slackUserId: 'UINSTALLER',
        displayName: 'Installer', contactEmail: 'installer@example.test',
      });
    }
    return json({ error: 'not_found' }, 404);
  };
}

function operationResult(operation: string, input: Record<string, unknown>): Record<string, unknown> {
  if (operation === 'users.info') {
    return {
      ok: true,
      user: {
        id: input.user, team_id: 'TGATEWAY', name: 'ada', profile: {
          display_name: 'Ada', real_name: 'Ada Lovelace', email: 'ada@example.test',
          image_192: 'https://avatars.slack-edge.com/ada.png',
        },
      },
    };
  }
  if (operation === 'usergroups.create') {
    return {
      ok: true,
      usergroup: {
        id: 'S_SUPPORT', name: input.name, handle: input.handle,
        description: input.description, is_disabled: false, date_update: 42,
      },
    };
  }
  if (operation === 'chat.postMessage') {
    return { ok: true, channel: input.channel, ts: '2.2' };
  }
  if (operation === 'auth.test') {
    return { ok: true, team_id: 'TGATEWAY', user_id: 'UBOT', app_id: 'AGATEWAY' };
  }
  if (operation === 'conversations.info') {
    return {
      ok: true,
      channel: {
        id: input.channel,
        context_team_id: 'TGATEWAY',
        name: 'support',
        is_member: true,
        is_private: false,
      },
    };
  }
  if (operation === 'conversations.list') {
    return {
      ok: true,
      channels: [{
        id: 'C_SUPPORT', name: 'support', is_member: true,
        is_private: false, is_archived: false,
      }],
      response_metadata: { next_cursor: '' },
    };
  }
  return { ok: true };
}


function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('a thumbnail is a signed, opt-in attachment representation only', async () => {
  const { client, gateway, requests, close } = await attachmentClient(request => new Response('GIF89a', {
    headers: {
      'content-type': 'image/gif', 'x-chickpea-complete': 'true', 'x-chickpea-content-length': '6',
      'x-chickpea-file-id': String(request.fileId), 'x-chickpea-filename': Buffer.from('slide.png').toString('base64url'),
      'x-chickpea-protocol-version': String(CHICKPEA_GATEWAY_PROTOCOL_VERSION),
      'x-chickpea-representation': 'image_thumbnail', 'x-chickpea-request-id': String(request.requestId),
    },
  }));
  try {
    const read = await client.readAttachment('F_SLIDE', 6, undefined, ['image_thumbnail']);
    assert.equal(read.representation, 'image_thumbnail');
    assert.deepEqual(requests[0]?.accept, ['image_thumbnail']);
    assert.ok(await verifyGatewayRequestSignature({ publicKey: gateway.publicKey!, request: requests[0] as never }));
    await assert.rejects(client.readAttachment('F_SLIDE', 6),
      (e: unknown) => e instanceof SlackTransportError && e.code === 'invalid_attachment_representation');
    await assert.rejects(client.readAttachment('F_SLIDE', 5, undefined, ['image_thumbnail']),
      (e: unknown) => e instanceof SlackTransportError && e.code === 'attachment_byte_limit_exceeded');
  } finally {
    close();
  }
});
