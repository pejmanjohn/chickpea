import { resolveOpenAiAuthMethod } from '../src/config/openai-auth.ts';
import { resolveRuntimeModel } from '../src/config/runtime-model.ts';
import { refreshCodex } from '../src/config/codex-protocol.ts';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { AuthDeniedError } from '../src/auth/service.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { digest } from '../src/config/codex-record.ts';
import { resolveModelRoute } from '../src/config/model-routing.ts';
import { workspaceKeyEvidence } from '../src/config/model-credential-refs.ts';
import * as record from '../src/config/workspace-connection-record.ts';
import { objectHostFunctions } from '../src/state/object-host.ts';
import { attestConnectionAction, workspaceConnection, type ConnectionRequest } from '../src/config/workspace-connection.ts';
import {
  connectionOutcome, readWorkspaceConnection, workspaceSealContext, workspaceRing, type Vendor,
} from '../src/config/workspace-connection-record.ts';
import { renewWorkspaceSubscription } from '../src/config/workspace-renewal.ts';
import { generateCredentialKeyring, workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptModelProviderKeyEnvelope } from '../src/slack/secret-envelope.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { testAdminAuthority } from './helpers/admin-auth.ts';
import { withEnv } from './helpers/env.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const token = ['sk', 'ant', 'oat01', 'synthetic_'.repeat(5)].join('-');
const accountId = 'fabricated_account';
const jwt = (account = accountId) => 'fabricated.' + Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: account }, exp: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url') + '.unsigned';
const tokens = () => ({ access_token: jwt(), id_token: jwt(), refresh_token: 'fabricated_refresh', expires_in: 600 });
const hosted = (installationId: string) => scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });

async function fixture(t: TestContext, tenancy = false, installationId = 'synthetic_installation',
  ring = generateCredentialKeyring('fixture')) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  const storage = new FakeObjectStorage();
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const env: Record<string, unknown> = {
    ...(tenancy && hosted(installationId)),
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
    [workerCredentialKeySlot(ring.currentKeyId)]: ring.keys[ring.currentKeyId],
  };
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'test' });
  const { identity, settings } = localGatewayAppStores(stores);
  const organizationId = tenancy ? 'synthetic_org' : 'org_oss';
  if (tenancy) stores.installationBinding.bind({ organizationId, installationId });
  const owner = (await createSlackOwner(identity, { organizationId })).membership;
  const member = stores.identity.provisionSlackMember({ slackTeamId: 'T12345678', slackUserId: 'U22222222' }).resolution.membership;
  const change = (update: { role?: 'admin' | 'member'; status?: 'removed' }) => stores.identity.updateMembershipAuthority({
    actorMembershipId: owner.id, membershipId: member.id, correlationId: 'fixture', reasonCode: 'fixture',
    authenticationSurface: 'better_auth', ...update,
  });
  change({ role: 'admin' });
  const principal = ({ id, userId, organizationId, role }: typeof member): AuthPrincipal => ({
    membershipId: id, userId, organizationId, role, authenticatorKind: 'better_auth',
    credentialId: 'private-session', machine: false, correlationId: 'fixture',
  });
  const actor = principal(owner);
  const admin = { ...principal(member), role: 'admin' as const };
  const authority = testAdminAuthority('fixture', undefined, identity, actor);
  stores.identity.ensureSlackCredentialControl({ currentKeyId: ring.currentKeyId });
  const state = { db, env, identity: stores.identity, settings: stores.settings };
  const calls: string[] = [];
  const issuer = {
    async start() { return Response.json({ device_auth_id: 'fabricated_device', user_code: 'DISPLAY-ONLY', interval: '2' }); },
    async exchange() { return Response.json(tokens()); },
    async poll() { return Response.json({ authorization_code: 'fabricated_code', code_verifier: 'fabricated_verifier',
      code_challenge: 'fabricated_challenge' }); },
  };
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.redirect, 'manual');
    assert.equal(new URL(request.url).origin, 'https://auth.openai.com');
    calls.push(request.url);
    if (request.url.endsWith('/usercode')) return issuer.start();
    return request.url.endsWith('/oauth/token') ? issuer.exchange() : issuer.poll();
  };
  const requests: ConnectionRequest[] = [];
  const hooks = { beforeOwner() {}, afterOwner() {} };
  env.TAG_STATE = { getByName: () => ({ async workspaceConnection(req: ConnectionRequest) {
    requests.push(req);
    hooks.beforeOwner();
    const value = await workspaceConnection(state, req, send);
    hooks.afterOwner();
    return { ok: true, value };
  } }) };
  const authenticate = t.mock.fn(async () => ({ ...actor }));
  const app = createAdminRoutes({ settings, identity: authority.identity, authService: { authenticateRequest: authenticate } });
  const request = async (vendor: Vendor, method: string, suffix = '', body?: object | string, status = 200) => {
    const response = await app.request('http://localhost/admin/api/providers/' + vendor + '/connection' + suffix, {
      method, headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }, env);
    const text = await response.text();
    assert.equal(response.status, status, method + suffix + ' ' + text);
    assert.doesNotMatch(text, /accessRevision|fabricated|private-session|ciphertext|accessToken|refreshToken|synthetic_/);
    return JSON.parse(text);
  };
  const claude = (expectedRevision: string | null = null, status = 200) =>
    request('anthropic', 'PUT', '/subscription', { token, expectedRevision }, status);
  const start = (expectedRevision: string | null = null, status = 202) =>
    request('openai', 'POST', '/device/start', { expectedRevision }, status);
  const device = (action: string, attempt: { attemptId: string; revision: string | null }, status = 200) =>
    request('openai', 'POST', '/device/' + action, { attemptId: attempt.attemptId, expectedRevision: attempt.revision }, status);
  const advance = (ms = 2000) => { now += ms; };
  const connect = async (revision: string | null = null) => {
    const attempt = await start(revision);
    advance();
    await device('poll', attempt);
    return device('complete', attempt);
  };
  const read = (vendor: Vendor = 'openai') => readWorkspaceConnection(state, vendor);
  const row = (part: string, vendor: Vendor = 'openai') =>
    state.settings.getEncryptedCredentialRevision('workspace_subscription.' + vendor + '.' + part);
  const saveKey = (vendor: Vendor = 'openai') => state.settings.setSetting('provider.' + vendor + '.apiKey', 'fabricated_key');
  t.after(() => {
    assert.doesNotMatch(JSON.stringify(requests), /fabricated|private-session|synthetic_synthetic/);
    for (const vendor of ['anthropic', 'openai']) assert.doesNotMatch(
      state.settings.getSetting('provider.' + vendor + '.connection') ?? '', /private-session|fabricated|DISPLAY-ONLY/);
  });
  t.after(() => storage.database.close());
  return { stores, state, storage, request, claude, start, device, connect, actor, admin, member: principal(member), change,
    read, advance, row, saveKey, calls, issuer, requests, ring, send, hooks, authenticate };
}

test('absent record permits only key-compatible legacy state, never a legacy subscription or unknown method', async t => {
  const f = await fixture(t);
  assert.equal(f.read().usable, false);
  for (const selector of [undefined, 'api_key', 'subscription', 'invalid']) {
    if (selector) f.state.settings.setSetting('provider.openai.authMethod', selector);
    const { settings } = localGatewayAppStores(f.stores);
    if (selector === 'subscription' || selector === 'invalid') {
      await assert.rejects(resolveRuntimeModel('guard', 'openai/gpt-5.4', {
        settings,
        loadCatalog: async () => assert.fail('no catalog request'),
        requireProviderKey: async () => assert.fail('no key lookup'),
      }), { status: 'provider_setup_required' });
    } else assert.equal(await resolveOpenAiAuthMethod(settings), 'api_key');
    for (const source of ['none', 'saved', 'env']) {
      f.state.settings.deleteSetting('provider.openai.apiKey');
      delete f.state.env.OPENAI_API_KEY;
      if (source === 'env') f.state.env.OPENAI_API_KEY = 'fabricated_env';
      if (source === 'saved') f.saveKey();
      const current = f.read();
      assert.equal(current.usable, source !== 'none' && (!selector || selector === 'api_key'));
      assert.equal(current.revision, null);
      assert.equal(current.envelope, undefined);
    }
  }
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
});

test('Claude connects and replaces by revision, switches explicitly and disconnect restores the saved key', async t => {
  const f = await fixture(t);
  await f.request('anthropic', 'PUT', '/subscription', { token: 'invalid', expectedRevision: null }, 400);
  const first = await f.claude();
  const old = f.read('anthropic');
  assert.equal(old.usable, true);
  assert.equal(old.method, 'subscription');
  assert.equal(old.envelope, undefined);
  const entitled = readWorkspaceConnection(f.state, 'anthropic', old);
  assert.ok(entitled.envelope);
  const context = workspaceSealContext(old, 'access', old.generation!, old.accessRevision!);
  const ring = workspaceRing(f.ring, 'access', f.state.env);
  assert.deepEqual(await decryptSlackSecretEnvelope(ring, context, entitled.envelope), { token });
  await assert.rejects(decryptSlackSecretEnvelope(ring, { ...context, identityId: 'foreign' }, entitled.envelope));
  await f.claude(null, 409);
  await f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision: first.revision }, 409);
  assert.deepEqual(f.read('anthropic'), old);
  const next = await f.claude(first.revision);
  assert.notEqual(old.generation, f.read('anthropic').generation);
  assert.equal(readWorkspaceConnection(f.state, 'anthropic', old).envelope, undefined);
  f.saveKey('anthropic');
  const selected = await f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision: next.revision });
  assert.equal((await f.request('anthropic', 'GET')).subscriptionConnected, true);
  assert.equal(f.read('anthropic').method, 'api_key');
  assert.equal(f.read('anthropic').usable, true);
  const again = await f.request('anthropic', 'PUT', '', { method: 'subscription', expectedRevision: selected.revision });
  assert.equal(f.read('anthropic').method, 'subscription');
  const disconnected = await f.request('anthropic', 'DELETE', '', { expectedRevision: again.revision });
  assert.deepEqual(disconnected, { method: 'api_key', revision: null, state: 'active', subscriptionAvailable: false, subscriptionConnected: false, pending: false });
  assert.equal(f.read('anthropic').revision, null);
  assert.equal(f.read('anthropic').usable, true);
  assert.equal(f.read('anthropic').source, 'stored');
  assert.equal(f.row('access', 'anthropic'), undefined);
});

for (const vendor of ['anthropic', 'openai'] as const) for (const saved of [true, false]) {
  test(vendor + ' disconnect restores every row and read with ' + (saved ? 'a saved key' : 'no key'), async t => {
    const f = await fixture(t);
    if (saved) f.saveKey(vendor);
    // Keep the Admin middleware's per-request authorization history separate
    // so we can compare every table, including all pre-existing audit events.
    const audit = t.mock.method(f.state.identity, 'recordAuthAudit', () => {});
    const { db } = f.state;
    const rows = () => Object.fromEntries(db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map(({ name }) => [name, db.all('SELECT * FROM "' + String(name).replaceAll('"', '""') + '"')]));
    const before = rows();
    const view = f.read(vendor);
    const status = await f.request(vendor, 'GET');
    const choice = await f.stores.config.getModelConnection(vendor);
    const { revision } = vendor === 'openai' ? await f.connect() : await f.claude();
    assert.ok(f.row('access', vendor));
    if (vendor === 'openai') assert.ok(f.row('refresh'));
    const result = await f.request(vendor, 'DELETE', '', { expectedRevision: revision });
    assert.deepEqual(rows(), before);
    assert.deepEqual(result, status);
    assert.deepEqual(await f.request(vendor, 'GET'), status);
    assert.deepEqual(f.read(vendor), view);
    assert.deepEqual(await f.stores.config.getModelConnection(vendor), choice);
    assert.equal(view.method, 'api_key');
    assert.equal(view.revision, null);
    assert.equal(view.usable, saved);
    assert.deepEqual(rows(), before);
    assert.deepEqual(audit.mock.calls.map(call => call.arguments[0]?.event),
      Array(vendor === 'openai' ? 6 : 4).fill('authorization'));
  });
}

for (const signedIn of [true, false]) {
  test('disconnect clears an explicit key choice with sign-in ' + signedIn, async t => {
    const f = await fixture(t);
    f.saveKey();
    const before = f.read();
    const expectedRevision = signedIn ? (await f.connect()).revision : null;
    const selected = await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision });
    assert.ok(selected.revision);
    assert.equal(!!f.row('access'), signedIn);
    await f.request('openai', 'DELETE', '', { expectedRevision: selected.revision });
    assert.deepEqual(f.read(), before);
    assert.equal(f.state.settings.getSetting(record.setting('openai')), undefined);
    for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part), undefined);
  });
}

test('disconnect discards a ready device attempt and its current pair before completion', async t => {
  const f = await fixture(t);
  f.saveKey();
  const before = f.read();
  const { revision } = await f.connect();
  const pending = await f.start(revision);
  f.advance();
  assert.ok((await f.device('poll', pending)).ready);
  assert.ok(f.row('pending'));
  await f.request('openai', 'DELETE', '', { expectedRevision: revision });
  await f.device('complete', { ...pending, revision: null }, 409);
  assert.deepEqual(f.read(), before);
  assert.equal(f.state.settings.getSetting(record.setting('openai')), undefined);
  for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part), undefined);
});

test('a legacy disconnected control reads as implicit without rewriting it', async t => {
  const f = await fixture(t);
  f.saveKey();
  const before = f.read();
  const scope = record.workspaceScope(f.state, 'openai');
  const raw = JSON.stringify({ version: 2, ...scope, revision: crypto.randomUUID(), method: null });
  const name = record.setting('openai');
  f.state.settings.setSetting(name, raw);
  assert.deepEqual(f.read(), before);
  assert.deepEqual(record.modelSelection('openai', raw, undefined), record.modelSelection('openai', undefined, undefined));
  assert.equal(f.state.settings.getSetting(name), raw);
  await f.request('openai', 'DELETE', '', { expectedRevision: null });
  assert.equal(f.state.settings.getSetting(name), undefined);
});

test('an old revision cannot persist a null choice when a device attempt is cancelled', async t => {
  const f = await fixture(t);
  f.saveKey();
  const attempt = await f.start();
  const name = record.setting('openai');
  const pending = JSON.parse(f.state.settings.getSetting(name)!);
  pending.revision = crypto.randomUUID();
  f.state.settings.setSetting(name, JSON.stringify(pending));
  assert.deepEqual(await f.request('openai', 'GET'), {
    method: 'api_key', revision: null, state: 'active', subscriptionAvailable: false, subscriptionConnected: false, pending: true, attemptId: attempt.attemptId,
  });
  await f.device('cancel', attempt);
  assert.equal(f.state.settings.getSetting(name), undefined);
  assert.equal(f.row('pending'), undefined);
});

test('subscription without sign-in is unavailable even when the first saved key or environment key appears', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  f.saveKey();
  assert.deepEqual(f.read(), before);
  assert.equal(f.state.settings.getSetting('provider.openai.authMethod'), undefined);
  f.state.settings.deleteEncryptedCredentialRevision(f.row('access')!.key, before.accessRevision!);
  for (const source of ['stored', 'none', 'env']) {
    if (source === 'none') f.state.settings.deleteSetting('provider.openai.apiKey');
    if (source === 'env') f.state.env.OPENAI_API_KEY = 'fabricated_environment';
    assert.equal(f.read().usable, false);
    assert.equal(f.read().method, 'subscription');
    assert.equal(readWorkspaceConnection(f.state, 'openai', before).envelope, undefined);
  }
  f.state.settings.setSetting('provider.openai.connection', '{}');
  assert.equal(f.read().usable, false);
});

test('members cannot invoke any connection action, including with a stale administrator assertion', async t => {
  const f = await fixture(t);
  const a = await f.start();
  await f.device('poll', a, 202);
  Object.assign(f.actor, f.member);
  const count = f.requests.length;
  for (const method of ['GET', 'PUT', 'DELETE']) {
    await f.request('openai', method, '', method === 'GET' ? undefined : { expectedRevision: null }, 403);
  }
  await f.claude(null, 403);
  await f.start(null, 403);
  for (const action of ['poll', 'complete', 'cancel']) await f.device(action, a, 403);
  assert.equal(f.requests.length, count);
  Object.assign(f.actor, f.admin);
  f.change({ role: 'member' });
  await f.start(null, 403);
  await f.claude(null, 403);
  assert.equal(f.calls.length, 1);
});

test('pending device work is paced and bound to the same session, active role and attempt through completion', async t => {
  const f = await fixture(t);
  Object.assign(f.actor, f.admin);
  f.saveKey();
  const a = await f.start();
  assert.equal(f.read().method, 'api_key');
  await f.device('poll', a, 202);
  assert.equal(f.calls.length, 1);
  f.advance();
  await f.device('poll', a);
  assert.equal(f.read().method, 'api_key');
  assert.equal(f.row('access'), undefined);
  f.actor.credentialId = 'another-session';
  await f.device('complete', a, 403);
  await f.device('poll', a, 403);
  f.actor.credentialId = f.admin.credentialId;
  f.change({ role: 'member' });
  await f.device('complete', a, 403);
  assert.equal(f.read().method, 'api_key');
  f.change({ role: 'admin' });
  await f.device('cancel', a);
  assert.equal(f.row('pending'), undefined);
  await f.device('complete', a, 409);
  assert.equal(f.read().usable, true);
});

test('two administrators racing a replacement and disconnect cannot both win', async t => {
  const f = await fixture(t);
  const { revision } = await f.connect();
  const a = await f.start(revision);
  f.advance();
  f.issuer.exchange = async () => {
    Object.assign(f.actor, f.admin);
    await f.request('openai', 'DELETE', '', { expectedRevision: revision });
    return Response.json(tokens());
  };
  await f.device('poll', a, 409);
  assert.equal(f.read().usable, false);
  assert.equal(f.row('pending'), undefined);
  assert.equal(f.row('refresh'), undefined);
});

test('a failed replacement leaves the shared sign-in available after the connecting administrator departs', async t => {
  const f = await fixture(t);
  Object.assign(f.actor, f.admin);
  const { revision } = await f.connect();
  const before = f.read();
  const a = await f.start(revision);
  f.advance();
  f.issuer.exchange = async () => Response.json({}, { status: 400 });
  await f.device('poll', a, 502);
  f.change({ status: 'removed' });
  assert.deepEqual(f.read(), before);
  assert.equal(f.row('pending'), undefined);
  assert.ok(readWorkspaceConnection(f.state, 'openai', before).envelope);
});

function funding(t: TestContext, source: () => 'platform' | 'customer' = () => 'customer') {
  const read = t.mock.fn(async (_id: string) => source());
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: read,
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  t.after(() => resetPlatformFundingForTests());
  return read;
}

for (const mode of ['absent', 'off', 'throwing', 'other installation', 'other provider', 'enabled']) {
  test('hosted connection routes and signed owner actions with enrollment ' + mode, async t => {
    const f = await fixture(t, true);
    configureWorkspaceSubscriptionEnrollment(mode === 'absent' ? undefined : async (id, vendor) => {
      if (mode === 'throwing') throw new Error('offline');
      return mode === 'enabled' || mode === 'other installation' && id === 'other' ||
        mode === 'other provider' && vendor === 'openai';
    });
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    const { membershipId, userId, organizationId } = f.actor;
    const actor = { membershipId, userId, organizationId, installationId: 'synthetic_installation', session: digest('session') };
    async function checkHidden(vendor: 'anthropic' | 'openai') {
      for (const kind of ['start', 'poll', 'cancel', 'complete']) {
        await f.request(vendor, 'POST', '/device/' + kind, {}, 404);
      }
      if (vendor === 'anthropic' && mode === 'enabled') return;
      for (const method of ['GET', 'PUT', 'DELETE']) {
        await f.request(vendor, method, '', method === 'GET' ? undefined : { expectedRevision: null },
          method === 'GET' && mode === 'throwing' ? 503 : 404);
      }
      await f.request(vendor, 'PUT', '/subscription', { token, expectedRevision: null }, 404);
      for (const kind of ['status', 'prepare', 'connect', 'start', 'select', 'disconnect', 'poll', 'cancel', 'complete'] as const) {
        const action = { actor, kind, vendor, expectedRevision: null, attemptId: crypto.randomUUID(),
          method: 'api_key' } as ConnectionRequest['action'];
        assert.deepEqual(await workspaceConnection(f.state, attestConnectionAction(f.state.env, action), f.send),
          { error: 'forbidden' });
      }
    }
    await checkHidden('anthropic');
    assert.equal(f.authenticate.mock.callCount(), mode === 'enabled' ? 0 : 4);
    // Only the authenticated DELETE reaches the owner to check for a stored control.
    assert.deepEqual(f.requests.map(r => r.action.kind), mode === 'enabled' ? [] : ['disconnect']);
    assert.equal(f.calls.length, 0);
    assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
    const foreign = { ...f.state, env: { ...f.state.env, ...hosted('other_installation') } };
    assert.equal(readWorkspaceConnection(foreign, 'anthropic').state, 'unavailable');
    if (mode !== 'enabled' && mode !== 'other provider') await checkHidden('openai');
  });
}

for (const enabled of [true, false]) {
  test('hosted connection routes hide enrollment without a browser session, enabled=' + enabled, async t => {
    const f = await fixture(t, true);
    const reader = t.mock.fn(async () => enabled);
    configureWorkspaceSubscriptionEnrollment(reader);
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    f.authenticate.mock.mockImplementation(async () => { throw new AuthDeniedError(); });
    for (const method of ['GET', 'PUT', 'DELETE']) {
      assert.deepEqual(await f.request('anthropic', method, '', method === 'GET' ? undefined : { expectedRevision: null }, 404),
        { error: 'not_found' });
    }
    assert.deepEqual(await f.claude(null, 404), { error: 'not_found' });
    f.authenticate.mock.mockImplementation(async () => ({ ...f.actor, machine: true }));
    await f.request('anthropic', 'GET', '', undefined, 404);
    f.authenticate.mock.mockImplementation(async () => ({ ...f.actor, credentialId: '' }));
    await f.request('anthropic', 'GET', '', undefined, 404);
    assert.equal(f.authenticate.mock.callCount(), 6);
    assert.equal(reader.mock.callCount(), 0);
    assert.equal(f.requests.length, 0);
  });
}

async function saveHostedKey(f: Awaited<ReturnType<typeof fixture>>) {
  const credentialRefId = crypto.randomUUID();
  const { installationId } = record.workspaceScope(f.state, 'anthropic');
  const envelope = await encryptModelProviderKeyEnvelope(f.ring, { purpose: 'model_provider_key',
    installationId, providerId: 'anthropic', credentialRefId, credentialVersion: 1 }, 'fabricated_key');
  assert.ok(f.state.settings.publishModelCredential({ providerId: 'anthropic', credentialRefId,
    expectedVersion: 0, version: 1, activeFrom: Date.now(), envelope }));
}

test('disabled hosted exits hide member and invalid DELETE requests without calling the owner', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => false);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  f.change({ role: 'member' });
  f.authenticate.mock.mockImplementationOnce(async () => f.member);
  const valid = { expectedRevision: null };
  for (const body of [valid, JSON.stringify(valid).padEnd(9000), '{', { ...valid, extra: true }]) {
    assert.deepEqual(await f.request('anthropic', 'DELETE', '', body, 404), { error: 'not_found' });
  }
  assert.equal(f.requests.length, 0);
});

for (const mode of ['off', 'unanswered']) for (const exit of ['disconnect', 'api_key']) {
  test('a stored hosted choice permits only ' + exit + ' with enrollment ' + mode, async t => {
    const f = await fixture(t, true);
    configureWorkspaceSubscriptionEnrollment(async () => true);
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    funding(t);
    await saveHostedKey(f);
    const { revision } = await f.claude();
    configureWorkspaceSubscriptionEnrollment(async () => {
      if (mode === 'unanswered') throw new Error('offline');
      return false;
    });
    const leave = (expectedRevision: string | null, status = 200) => exit === 'disconnect'
      ? f.request('anthropic', 'DELETE', '', { expectedRevision }, status)
      : f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision }, status);
    const before = f.requests.length;
    const { actor, vendor } = f.requests.at(-1)!.action;
    const status = attestConnectionAction(f.state.env, { actor, vendor, kind: 'status' });
    assert.deepEqual(await workspaceConnection(f.state, status), { error: 'forbidden' });
    await f.request('anthropic', 'GET', '', undefined, mode === 'unanswered' ? 503 : 404);
    await f.claude(revision, 404);
    await f.request('anthropic', 'PUT', '', { method: 'subscription', expectedRevision: revision }, 404);
    assert.equal(f.requests.length, before);
    // A malformed request tells a disabled installation nothing.
    await f.request('anthropic', exit === 'disconnect' ? 'DELETE' : 'PUT', '?x=1', { expectedRevision: revision }, 404);
    await leave(crypto.randomUUID(), 409);
    const { action } = f.requests.at(-1)!;
    assert.ok(action.kind === 'disconnect' || action.kind === 'select');
    const crossed = attestConnectionAction(f.state.env, { ...action, expectedRevision: revision,
      actor: { ...action.actor, installationId: 'other_installation' } });
    assert.deepEqual(await workspaceConnection(f.state, crossed), { error: 'forbidden' });
    assert.equal(f.read('anthropic').revision, revision);
    if (exit === 'disconnect') {
      // Status is hidden while disabled, so the owner cannot learn the
      // revision. Removal alone may omit it.
      assert.equal((await leave(null)).revision, null);
    } else {
      await leave(null, 409);
      assert.equal((await leave(revision)).method, 'api_key');
    }
    assert.equal(f.read('anthropic').method, 'api_key');
    assert.equal(!!f.row('access', 'anthropic'), exit !== 'disconnect');
  });
}

test('an enrolled hosted Disconnect still needs the stored revision', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  funding(t);
  await saveHostedKey(f);
  const { revision } = await f.claude();
  await f.request('anthropic', 'DELETE', '', { expectedRevision: null }, 409);
  assert.equal(f.read('anthropic').revision, revision);
});

test('an old hosted control with no method cannot become a first key choice while disabled', async t => {
  const f = await fixture(t, true);
  await saveHostedKey(f);
  const name = record.setting('anthropic');
  const old = JSON.stringify({ ...record.workspaceScope(f.state, 'anthropic'), version: 2, revision: crypto.randomUUID(), method: null });
  f.state.settings.setSetting(name, old);
  configureWorkspaceSubscriptionEnrollment(async () => false);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  await f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision: null }, 404);
  assert.equal(f.state.settings.getSetting(name), old);
});

test('a saved key alone cannot create a hosted choice while disabled', async t => {
  const f = await fixture(t, true);
  await saveHostedKey(f);
  configureWorkspaceSubscriptionEnrollment(async () => false);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  await f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision: null }, 404);
  assert.ok(f.requests.length <= 1);
  assert.equal(f.state.settings.getSetting(record.setting('anthropic')), undefined);
});

for (const payer of ['platform', 'customer'] as const) {
  test('hosted disconnect restores the original Anthropic route for ' + payer, async t => {
    const f = await fixture(t, true);
    configureWorkspaceSubscriptionEnrollment(async () => true);
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    let source: 'customer' | 'platform' = payer;
    funding(t, () => source);
    if (payer === 'customer') await saveHostedKey(f);
    const route = () => resolveModelRoute('anthropic/claude-sonnet-4-6', f.stores.config, f.state.env);
    const before = await route();
    assert.equal(before?.payer, payer === 'platform' ? 'platform-credit' : 'workspace-key');
    const disconnect = async (expectedRevision: string | null) => {
      const result = await f.request('anthropic', 'DELETE', '', { expectedRevision });
      assert.equal(result.revision, null);
      assert.equal(f.state.settings.getSetting(record.setting('anthropic')), undefined);
      for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part, 'anthropic'), undefined);
    };
    await disconnect(null);
    assert.deepEqual(await route(), before);
    source = 'customer';
    const { revision } = await f.claude();
    source = payer;
    await f.request('anthropic', 'DELETE', '', { expectedRevision: null }, 409);
    assert.equal(await route(), undefined);
    await disconnect(revision);
    assert.deepEqual(await route(), before);
    f.state.settings.setSetting('provider.anthropic.authMethod', 'subscription');
    await disconnect(null);
    assert.equal(f.read('anthropic').state, 'unavailable');
    assert.equal(await route(), undefined);
  });
}

test('only disconnect can clear a hosted control after its sealing slot retires', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  funding(t);
  const { revision } = await f.claude();
  const access = f.row('access', 'anthropic')!;
  const replacement = generateCredentialKeyring('replacement');
  delete f.state.env[workerCredentialKeySlot(f.ring.currentKeyId)];
  f.state.env.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID = replacement.currentKeyId;
  f.state.env[workerCredentialKeySlot(replacement.currentKeyId)] = replacement.keys[replacement.currentKeyId];
  const key = record.setting('anthropic');
  const raw = f.state.settings.getSetting(key);
  assert.equal(f.read('anthropic').state, 'needs_reconnect');
  await f.request('anthropic', 'GET', '', undefined, 403);
  await f.claude(revision, 403);
  for (const method of ['subscription', 'api_key']) {
    await f.request('anthropic', 'PUT', '', { method, expectedRevision: revision }, 403);
  }
  assert.equal(f.state.settings.getSetting(key), raw);
  assert.deepEqual(f.row('access', 'anthropic'), access);
  f.state.db.transaction(() => {
    record.putPart(f.state, 'openai', 'access', access.contextId, access.revision, access.envelope, null);
  });
  const other = f.row('access');
  await f.request('anthropic', 'DELETE', '', { expectedRevision: null });
  assert.equal(f.state.settings.getSetting(key), undefined);
  for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part, 'anthropic'), undefined);
  assert.deepEqual(f.row('access'), other);
});

test('hosted ChatGPT device sign-in requires OpenAI enrollment and own funding through completion', async t => {
  const f = await fixture(t, true);
  f.state.env.ENGINE = { get() {}, idFromName() {} };
  let enrolled = false;
  funding(t);
  const configure = () => configureWorkspaceSubscriptionEnrollment(async (id, vendor) =>
    id === 'synthetic_installation' && (vendor === 'openai' ? enrolled : !enrolled));
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  configure();
  await f.request('openai', 'GET', '', undefined, 404);
  await f.start(null, 404);
  assert.equal(f.calls.length, 0);
  enrolled = true;
  configure();
  assert.equal((await f.request('openai', 'GET')).subscriptionAvailable, true);
  funding(t, () => 'platform');
  await f.start(null, 409);
  assert.equal(f.calls.length, 0);
  funding(t);
  const attempt = await f.start();
  assert.ok(attempt.verificationUri && attempt.userCode && attempt.attemptId);
  f.advance();
  funding(t, () => 'platform');
  await f.device('poll', attempt, 409);
  funding(t);
  assert.equal((await f.device('poll', attempt)).ready, true);
  funding(t, () => 'platform');
  await f.device('complete', attempt, 409);
  assert.ok(!f.row('access') && !f.row('refresh'));
  funding(t);
  const connected = await f.device('complete', attempt);
  assert.equal(connected.state, 'active');
  assert.equal(connected.subscriptionConnected, true);
  assert.ok(f.read().usable && f.read().expiresAt);
  assert.ok(f.row('refresh') && !f.row('pending'));
  assert.equal(f.calls.length, 3);
  enrolled = false;
  configure();
  await f.request('openai', 'GET', '', undefined, 404);
  await f.request('openai', 'DELETE', '', { expectedRevision: null });
  assert.ok(!f.row('access') && !f.row('refresh'));
});

test('a cold hosted Admin and owner can connect Claude, choose either method and disconnect only with live permission', async t => {
  const f = await fixture(t, true);
  const read = funding(t);
  const reader = t.mock.fn(async (id: string, provider: Vendor) =>
    id === 'synthetic_installation' && provider === 'anthropic');
  configureWorkspaceSubscriptionEnrollment(reader);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  f.hooks.beforeOwner = () => configureWorkspaceSubscriptionEnrollment(reader);
  assert.equal((await f.request('anthropic', 'GET')).revision, null);
  assert.equal(reader.mock.callCount(), 2);
  const connected = await f.claude();
  assert.equal(connected.method, 'subscription');
  assert.equal(connected.state, 'active');
  const current = f.read('anthropic');
  assert.ok(current.usable);
  assert.equal(await renewWorkspaceSubscription(f.state, current, f.send, 'forced'), 'stale');
  await saveHostedKey(f);
  const key = await f.request('anthropic', 'PUT', '', { method: 'api_key', expectedRevision: connected.revision });
  assert.equal(f.read('anthropic').method, 'api_key');
  assert.equal(read.mock.callCount(), 1);
  const again = await f.request('anthropic', 'PUT', '', { method: 'subscription', expectedRevision: key.revision });
  assert.equal(f.read('anthropic').generation, current.generation);
  assert.equal((await f.request('anthropic', 'GET')).method, 'subscription');
  await f.request('anthropic', 'DELETE', '', { expectedRevision: again.revision });
  assert.equal(f.row('access', 'anthropic'), undefined);
  assert.equal(f.read('anthropic').method, 'api_key');
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [[current.installationId], [current.installationId]]);
  assert.deepEqual(f.calls, []);
  // Start with neither a control nor the browser's cached enrollment decision.
  configureWorkspaceSubscriptionEnrollment(reader);
  reader.mock.resetCalls();
  const { actor, vendor } = f.requests.at(-1)!.action;
  const first = await workspaceConnection(f.state, attestConnectionAction(f.state.env,
    { actor, vendor, kind: 'select', method: 'api_key', expectedRevision: null }));
  assert.ok('status' in first && first.status.method === 'api_key' && first.status.revision);
  assert.equal(f.read(vendor).revision, first.status.revision);
  assert.equal(reader.mock.callCount(), 1);
  Object.assign(f.actor, f.admin);
  f.change({ role: 'member' });
  await f.request('anthropic', 'GET', '', undefined, 403);
});

test('a disabled switch hides the routes at 30 seconds and blocks a signed owner action independently', async t => {
  const f = await fixture(t, true);
  let enabled = true;
  resetInstallationAdmissionForTests({ now: () => Date.now() });
  configureWorkspaceSubscriptionEnrollment(async () => enabled);
  t.after(() => resetInstallationAdmissionForTests());
  await f.request('anthropic', 'GET');
  enabled = false;
  f.advance(29_999);
  await f.request('anthropic', 'GET');
  const fresh = f.requests.at(-1)!;
  f.advance(1);
  await f.request('anthropic', 'GET', '', undefined, 404);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(await workspaceConnection(f.state, fresh), { error: 'forbidden' });
});

test('Admin checks enrollment after browser authentication before calling the owner', async t => {
  const f = await fixture(t, true);
  let now = 0;
  resetInstallationAdmissionForTests({ now: () => now });
  configureWorkspaceSubscriptionEnrollment(async () => !now);
  t.after(() => resetInstallationAdmissionForTests());
  f.authenticate.mock.mockImplementation(async () => {
    now = 30_000;
    return { ...f.actor };
  });
  await f.request('anthropic', 'GET', '', undefined, 404);
  assert.equal(f.authenticate.mock.callCount(), 1);
  assert.equal(f.requests.length, 0);
});

for (const step of ['prepare', 'intake seal', 'funding', 'intake open', 'access seal']) {
  test('a switch expiring during ' + step + ' prevents the next hosted step', async t => {
    const f = await fixture(t, true);
    let now = 0;
    const off = () => { now = 30_000; };
    resetInstallationAdmissionForTests({ now: () => now });
    configureWorkspaceSubscriptionEnrollment(async () => !now);
    t.after(() => resetInstallationAdmissionForTests());
    if (step === 'prepare') f.hooks.afterOwner = off;
    funding(t, () => { if (step === 'funding') off(); return 'customer'; });
    const seal = crypto.subtle.encrypt.bind(crypto.subtle);
    const open = crypto.subtle.decrypt.bind(crypto.subtle);
    let seals = 0;
    t.mock.method(crypto.subtle, 'encrypt', async (...args: Parameters<typeof seal>) => {
      const result = await seal(...args);
      seals++;
      if (step === (seals === 1 ? 'intake seal' : 'access seal')) off();
      return result;
    });
    const decrypt = t.mock.method(crypto.subtle, 'decrypt', async (...args: Parameters<typeof open>) => {
      const result = await open(...args);
      if (step === 'intake open') off();
      return result;
    });
    await f.claude(null, 404);
    assert.equal(f.requests.length, step === 'prepare' || step === 'intake seal' ? 1 : 2);
    assert.equal(decrypt.mock.callCount(), step === 'access seal' || step === 'intake open' ? 1 : 0);
    assert.equal(seals, step === 'prepare' ? 0 : step === 'access seal' ? 2 : 1);
    assert.equal(f.row('access', 'anthropic'), undefined);
  });
}

test('platform funding refuses both subscription actions with one read each and no state change', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  let platform = true;
  const read = funding(t, () => platform ? 'platform' : 'customer');
  await f.claude(null, 409);
  assert.equal(f.row('access', 'anthropic'), undefined);
  platform = false;
  const { revision } = await f.claude();
  const current = f.read('anthropic');
  platform = true;
  await f.request('anthropic', 'PUT', '', { expectedRevision: revision, method: 'subscription' }, 409);
  assert.deepEqual(f.read('anthropic'), current);
  assert.equal(read.mock.callCount(), 3);
  configurePlatformFunding(undefined);
  await f.claude(revision, 503);
  funding(t, () => { throw new Error('offline'); });
  await f.request('anthropic', 'PUT', '', { expectedRevision: revision, method: 'subscription' }, 503);
  assert.deepEqual(f.read('anthropic'), current);
  await f.request('anthropic', 'DELETE', '', { expectedRevision: revision });
});

test('hosted subscription funding times out at two seconds and a late answer cannot connect', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<'customer'>();
  const read = funding(t);
  read.mock.mockImplementation(async () => {
    started.resolve();
    return answer.promise;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = f.claude(null, 503);
  await started.promise;
  t.mock.timers.tick(1999);
  assert.equal(await Promise.race([request, new Promise(resolve => setImmediate(() => resolve('waiting')))]), 'waiting');
  t.mock.timers.tick(1);
  assert.deepEqual(await request, { error: 'unavailable' });
  answer.resolve('customer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(read.mock.callCount(), 1);
  assert.equal(f.state.settings.getSetting(record.setting('anthropic')), undefined);
  assert.equal(f.row('access', 'anthropic'), undefined);
});

test('the owner compares the persistent installation binding even when the scoped env and actor agree', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  await f.request('anthropic', 'GET');
  f.state.db.run("UPDATE installation_binding SET installation_id = 'other_installation'");
  assert.deepEqual(await workspaceConnection(f.state, f.requests[0]!), { error: 'forbidden' });
  f.state.db.run("UPDATE installation_binding SET installation_id = ?, organization_id = 'other_org'",
    f.requests[0]!.action.actor.installationId);
  assert.deepEqual(await workspaceConnection(f.state, f.requests[0]!), { error: 'forbidden' });
});

test('same-root installations reject foreign assertions, copied rows and even the original authenticated context', async t => {
  const a = await fixture(t, true);
  const b = await fixture(t, true, 'other_installation', a.ring);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  funding(t);
  const { revision } = await a.claude();
  const current = a.read('anthropic');
  const row = a.row('access', 'anthropic')!;
  await a.request('anthropic', 'GET');
  const assertion = a.requests.at(-1)!;
  const other = await b.claude();
  const change = attestConnectionAction(a.state.env, { ...assertion.action, kind: 'disconnect', expectedRevision: other.revision });
  for (const request of [assertion, change]) {
    assert.deepEqual(await workspaceConnection(b.state, request), { error: 'forbidden' });
  }
  assert.equal(b.read('anthropic').revision, other.revision);
  const key = record.setting('anthropic');
  const raw = a.state.settings.getSetting(key)!;
  b.state.db.transaction(() => {
    b.state.settings.setSetting(key, raw);
    record.putPart(b.state, 'anthropic', 'access', row.contextId, row.revision, row.envelope, b.row('access', 'anthropic')!.revision);
  });
  assert.equal(b.read('anthropic').usable, false);
  await b.request('anthropic', 'GET', '', undefined, 403);
  await b.request('anthropic', 'DELETE', '', { expectedRevision: revision }, 409);
  assert.equal(record.subscriptionPair(b.state, JSON.parse(raw)), undefined);
  assert.equal(b.state.settings.getSetting(key), raw);
  const copied = b.row('access', 'anthropic')!.envelope;
  const context = workspaceSealContext(current, 'access', row.contextId, row.revision);
  assert.deepEqual(await decryptSlackSecretEnvelope(workspaceRing(a.ring, 'access', a.state.env), context, copied), { token });
  for (const env of [b.state.env, {}]) {
    await assert.rejects(decryptSlackSecretEnvelope(workspaceRing(b.ring, 'access', env), context, copied));
  }
  b.state.db.transaction(() => {
    for (const part of ['pending', 'refresh'] as const) {
      record.putPart(b.state, 'anthropic', part, row.contextId, crypto.randomUUID(), row.envelope, null);
    }
  });
  await b.request('anthropic', 'DELETE', '', { expectedRevision: b.read('anthropic').revision });
  for (const part of ['access', 'refresh', 'pending']) assert.equal(b.row(part, 'anthropic'), undefined);
  assert.deepEqual(a.read('anthropic'), current);
});

test('unknown or missing hosted key versions and foreign intake scope refuse before any decrypt', async t => {
  const f = await fixture(t, true);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  funding(t);
  await f.claude();
  const action = f.requests.at(-1)!.action;
  assert.ok(action.kind === 'connect');
  const key = record.setting('anthropic');
  const stored = JSON.parse(f.state.settings.getSetting(key)!);
  const decrypt = t.mock.method(crypto.subtle, 'decrypt');
  const submit = (edit: object) => workspaceConnection(f.state, attestConnectionAction(f.state.env,
    { ...action, expectedRevision: stored.revision, ...edit }));
  assert.equal(stored.subscription.keyVersion, 1);
  for (const edit of [{ version: 99 }, { keyId: 'unknown' }]) {
    assert.deepEqual(await submit({ envelope: { ...action.envelope, ...edit } }), { error: 'conflict' });
  }
  for (const keyVersion of [undefined, 99]) {
    stored.subscription.keyVersion = keyVersion;
    f.state.settings.setSetting(key, JSON.stringify(stored));
    assert.equal(f.read('anthropic').usable, false);
    assert.deepEqual(await submit({}), { error: 'forbidden' });
  }
  assert.deepEqual(await submit({ scope: { ...action.scope, installationId: 'other' } }), { error: 'conflict' });
  assert.equal(decrypt.mock.callCount(), 0);
});

test('plan limits never persist or suppress a request, even with extreme times', async t => {
  const f = await fixture(t);
  await f.claude();
  await f.connect();
  for (const vendor of ['anthropic', 'openai'] as const) {
    const before = f.read(vendor);
    const key = 'provider.' + vendor + '.connection';
    const raw = f.state.settings.getSetting(key);
    for (const time of ['30', '99999999999', String(Date.now()), String(Number.MAX_VALUE)]) {
      const response = new Response(null, { status: 429, headers: {
        'retry-after': time, 'anthropic-ratelimit-unified-reset': time, 'x-codex-primary-reset-at': time,
        'x-codex-primary-used-percent': '100',
      } });
      assert.equal(connectionOutcome(f.state, before, { kind: 'plan_limit', response }), false);
      assert.deepEqual(f.read(vendor), before);
      assert.equal(f.state.settings.getSetting(key), raw);
    }
  }
});

test('only exact rejection retires, never a stale report after reconnect', async t => {
  const f = await fixture(t);
  await f.claude();
  const old = f.read('anthropic');
  await f.claude(old.revision);
  const current = f.read('anthropic');
  assert.equal(connectionOutcome(f.state, old, { kind: 'rejected' }), false);
  for (const invalid of [{ generation: old.generation }, { accessRevision: old.accessRevision }]) {
    assert.equal(connectionOutcome(f.state, { ...current, ...invalid }, { kind: 'rejected' }), false);
  }
  assert.equal(f.read('anthropic').usable, true);
  assert.equal(connectionOutcome(f.state, current, { kind: 'rejected' }), true);
  assert.equal(f.read('anthropic').usable, false);
  assert.equal(f.read('anthropic').state, 'retired');
  assert.equal(f.read('anthropic').revision, current.revision);
});

test('renewal advances only the access revision, paces retries and ignores stale rejection', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  assert.equal(await renewWorkspaceSubscription(f.state, before, f.send), 'renewed');
  const current = f.read();
  assert.equal(current.generation, before.generation);
  assert.equal(current.revision, before.revision);
  assert.notEqual(current.accessRevision, before.accessRevision);
  assert.equal(record.sameConnectionGeneration(current, before), true);
  assert.equal(record.matchesBinding(current, before), false);
  for (const field of ['method', 'generation', 'ref', 'vendor', 'endpointPolicyId', 'installationId', 'workspaceId', 'revision']) {
    assert.equal(record.sameConnectionGeneration(current, { ...before, [field]: 'wrong' }), false, field);
  }
  assert.equal(f.row('refresh')!.revision, current.accessRevision);
  assert.equal(connectionOutcome(f.state, before, { kind: 'rejected' }), false);
  assert.equal(await renewWorkspaceSubscription(f.state, current, f.send), 'paced');
  f.advance(60_000);
  assert.equal(await renewWorkspaceSubscription(f.state, current, async () => new Response(null, { status: 503 })), 'transient');
  assert.equal(f.read().usable, true);
  f.advance(60_000);
  assert.equal(await renewWorkspaceSubscription(f.state, current, async () => Response.json({ error: 'invalid_grant' }, { status: 400 })), 'retired');
  assert.equal(f.read().state, 'retired');
});

test('a late renewal cannot resurrect a disconnected pair', async t => {
  const f = await fixture(t);
  const { revision } = await f.connect();
  const outcome = await renewWorkspaceSubscription(f.state, f.read(), async () => {
    await f.request('openai', 'DELETE', '', { expectedRevision: revision });
    return Response.json(tokens());
  });
  assert.equal(outcome, 'stale');
  assert.equal(f.read().usable, false);
  assert.equal(f.row('access'), undefined);
  assert.equal(f.row('refresh'), undefined);
});

test('key selection pins the exact source and endpoint until another explicit action', async t => {
  const f = await fixture(t);
  f.saveKey();
  const key = await f.request('openai', 'PUT', '', { expectedRevision: null, method: 'api_key' });
  assert.ok(key.revision);
  const before = f.read();
  f.state.settings.setSetting('provider.openai.authMethod', 'subscription');
  assert.deepEqual(f.read(), before);
  assert.equal(await resolveOpenAiAuthMethod(localGatewayAppStores(f.stores).settings), 'api_key');
  f.state.env.OPENAI_BASE_URL = 'https://synthetic.invalid';
  assert.equal(f.read().usable, false);
  delete f.state.env.OPENAI_BASE_URL;
  f.state.env.OPENAI_API_KEY = 'fabricated_other';
  assert.deepEqual(f.read(), before);
  const next = await f.request('openai', 'PUT', '', { expectedRevision: key.revision, method: 'api_key' });
  assert.notEqual(next.revision, key.revision);
  assert.equal(f.read().usable, true);
  const environment = f.read();
  assert.equal(environment.source, 'env');
  f.state.settings.deleteSetting('provider.openai.apiKey');
  f.saveKey();
  assert.deepEqual(f.read(), environment);
  f.state.env.OPENAI_API_KEY = 'fabricated_replacement';
  assert.equal(f.read().usable, true);
  assert.notEqual(f.read().generation, environment.generation);
  delete f.state.env.OPENAI_API_KEY;
  assert.equal(f.read().usable, false);
  assert.equal(f.state.settings.getSetting('provider.openai.authMethod'), 'subscription');
});

test('interrupted control writes roll back both new seals and preserve the prior connection', async t => {
  const f = await fixture(t);
  const current = await f.connect();
  const before = f.read();
  const attempt = await f.start(current.revision);
  f.advance();
  await f.device('poll', attempt);
  const rows = [f.row('access'), f.row('refresh'), f.row('pending')];
  f.state.db.exec(`CREATE TRIGGER ignore_activation BEFORE UPDATE ON app_settings
    WHEN NEW.key = 'provider.openai.connection' BEGIN SELECT RAISE(IGNORE); END`);
  await f.device('complete', attempt, 503);
  assert.deepEqual([f.row('access'), f.row('refresh'), f.row('pending')], rows);
  assert.deepEqual(f.read(), before);
});

test('late device replies and expired attempts cannot activate or replace a successor', async t => {
  const f = await fixture(t);
  const first = await f.start();
  f.advance(900_000);
  await f.device('poll', first, 410);
  const second = await f.start();
  await f.device('cancel', first, 409);
  f.advance();
  f.issuer.poll = async () => {
    await f.device('cancel', second);
    await f.start();
    return Response.json({ authorization_code: 'fabricated_code', code_verifier: 'fabricated_verifier',
      code_challenge: 'fabricated_challenge' });
  };
  await f.device('poll', second, 409);
  assert.equal(f.calls.filter(url => url.endsWith('/oauth/token')).length, 0);
  assert.equal(f.read().usable, false);
});

test('issuer approval after role loss cannot stage or activate credentials', async t => {
  const f = await fixture(t);
  Object.assign(f.actor, f.admin);
  const first = await f.start();
  f.advance();
  f.issuer.exchange = async () => {
    f.change({ role: 'member' });
    return Response.json(tokens());
  };
  await f.device('poll', first, 403);
  await f.device('complete', first, 403);
  assert.equal(f.row('access'), undefined);
  assert.equal(f.read().usable, false);
});

test('refresh-only rotation preserves access and requires the state-only key', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  const access = f.row('access');
  const previous = f.row('refresh');
  assert.equal(await renewWorkspaceSubscription(f.state, before,
    async () => Response.json({ refresh_token: 'fabricated_rotated' })), 'renewed');
  assert.deepEqual(f.read(), before);
  assert.deepEqual(f.row('access'), access);
  const next = f.row('refresh')!;
  assert.notDeepEqual(next.envelope, previous?.envelope);
  const context = workspaceSealContext(before, 'refresh', next.contextId, next.revision);
  await assert.rejects(decryptSlackSecretEnvelope(workspaceRing(f.ring, 'access', f.state.env), context, next.envelope));
  const fields = await decryptSlackSecretEnvelope(workspaceRing(f.ring, 'refresh', f.state.env), context, next.envelope);
  assert.equal(fields.refreshToken, 'fabricated_rotated');
});

test('lease recovery replaces a stalled renewal and rejects the late retirement', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  const result = await renewWorkspaceSubscription(f.state, before, async () => {
    assert.equal(await renewWorkspaceSubscription(f.state, before, f.send), 'busy');
    f.advance(51_000);
    assert.equal(await renewWorkspaceSubscription(f.state, before, f.send), 'paced');
    f.advance(9000);
    assert.equal(await renewWorkspaceSubscription(f.state, before, f.send), 'renewed');
    return new Response(null, { status: 401 });
  });
  assert.equal(result, 'stale');
  assert.equal(f.read().usable, true);
  assert.notEqual(f.read().accessRevision, before.accessRevision);
});

test('account changes retire only the challenged pair and reconnect starts a fresh generation', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  const result = await renewWorkspaceSubscription(f.state, before,
    async () => Response.json({ ...tokens(), access_token: jwt('fabricated_other') }));
  assert.equal(result, 'retired');
  assert.equal(f.read().usable, false);
  await f.connect(before.revision);
  assert.notEqual(f.read().generation, before.generation);
  assert.equal(connectionOutcome(f.state, before, { kind: 'rejected' }), false);
});

test('the state owner refuses changed or expired browser assertions and suspended administrators', async t => {
  const f = await fixture(t);
  await f.request('openai', 'GET');
  const accepted = f.requests[0]!;
  const denied = { error: 'forbidden' };
  assert.deepEqual(await workspaceConnection(f.state, {
    ...accepted, action: { ...accepted.action, kind: 'disconnect', expectedRevision: null },
  }), denied);
  f.advance(30_000);
  assert.deepEqual(await workspaceConnection(f.state, accepted), denied);
  f.state.identity.setMembershipAccessOverlay({ ...f.actor, accessStatus: 'suspended' });
  await f.request('openai', 'GET', '', undefined, 403);
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
});

test('exact authority and expiry fence sealed access independently of the saved key', async t => {
  const f = await fixture(t);
  await f.connect();
  f.saveKey();
  const current = f.read();
  assert.ok(readWorkspaceConnection(f.state, 'openai', current).envelope);
  for (const field of ['method', 'generation', 'accessRevision', 'ref', 'vendor', 'endpointPolicyId',
    'installationId', 'workspaceId', 'revision']) {
    const result = readWorkspaceConnection(f.state, 'openai', { ...current, [field]: 'wrong' });
    assert.equal(result.usable, false, field);
    assert.equal(result.envelope, undefined, field);
  }
  f.advance(600_000);
  assert.equal(f.read().usable, false);
  assert.equal(readWorkspaceConnection(f.state, 'openai', current).envelope, undefined);
  assert.equal(await renewWorkspaceSubscription(f.state, current, f.send), 'renewed');
  assert.equal(f.read().usable, true);
});

test('hosted keys require an active scoped encrypted revision, ignoring environment and plaintext keys', async t => {
  const f = await fixture(t, true);
  f.saveKey();
  f.state.env.OPENAI_API_KEY = 'fabricated_environment';
  assert.equal(f.read().usable, false);
  const credentialRefId = 'fabricated_key_reference';
  const envelope = await encryptModelProviderKeyEnvelope(f.ring, { purpose: 'model_provider_key',
    installationId: 'synthetic_installation', providerId: 'openai', credentialRefId, credentialVersion: 1 }, 'fabricated_key');
  assert.ok(f.state.settings.publishModelCredential({ providerId: 'openai', credentialRefId,
    expectedVersion: 0, version: 1, activeFrom: Date.now(), envelope }));
  assert.equal(f.read().usable, true);
  assert.equal(f.read().ref, credentialRefId);
  assert.equal(workspaceKeyEvidence(f.state.settings, f.state.env, { vendor: 'openai',
    workspaceId: f.read().workspaceId, installationId: 'other_installation' }), undefined);
  for (const field of ['credentialVersion', 'credentialActiveFrom']) {
    const key = 'provider.openai.' + field;
    const original = f.state.settings.getSetting(key)!;
    for (const invalid of ['1e0', '9007199254740992']) {
      f.state.settings.setSetting(key, invalid);
      assert.equal(f.read().usable, false, field);
    }
    f.state.settings.setSetting(key, original);
  }
  const corrupt = (value: string) => f.state.db.run(
    "UPDATE app_encrypted_credential_revisions SET ciphertext = ? WHERE credential_key = 'model_provider.openai'", value);
  corrupt('a'.repeat(32768));
  assert.equal(f.read().usable, true);
  corrupt('a'.repeat(32769));
  assert.equal(f.read().usable, false);
  corrupt(envelope.ciphertext);
  f.state.db.run("UPDATE app_encrypted_credential_revisions SET key_id = 'unknown' WHERE credential_key = 'model_provider.openai'");
  assert.equal(f.read().usable, false);
  f.state.db.run("UPDATE app_encrypted_credential_revisions SET key_id = ? WHERE credential_key = 'model_provider.openai'", envelope.keyId);
  assert.equal(f.read().usable, true);
  f.state.settings.setSetting('provider.openai.credentialActive', 'false');
  assert.equal(f.read().usable, false);
});

test('reconnecting the same saved key creates fresh authority without changing its stored revision', async t => {
  const f = await fixture(t);
  f.saveKey();
  const legacy = f.read();
  const selected = await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: null });
  const first = f.read();
  assert.notEqual(first.generation, legacy.generation);
  const off = await f.request('openai', 'DELETE', '', { expectedRevision: selected.revision });
  await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: off.revision });
  assert.notEqual(f.read().generation, first.generation);
  assert.equal(f.read().accessRevision, first.accessRevision);
  assert.equal(readWorkspaceConnection(f.state, 'openai', first).usable, false);
});

test('pending, cancelled and failed sign-ins never persist a compatibility selection', async t => {
  const f = await fixture(t);
  const raw = () => f.state.settings.getSetting('provider.openai.connection');
  const a = await f.start();
  f.saveKey();
  assert.equal(f.read().usable, true);
  assert.equal(JSON.parse(raw()!).key, undefined);
  assert.equal(JSON.parse(raw()!).method, null);
  await f.device('cancel', a);
  assert.equal(raw(), undefined);
  const b = await f.start();
  assert.equal(JSON.parse(raw()!).key, undefined);
  assert.equal(JSON.parse(raw()!).method, null);
  f.state.settings.setSetting('provider.openai.apiKey', 'fabricated_rotated');
  assert.equal(f.read().usable, true);
  f.advance();
  f.issuer.exchange = async () => Response.json({}, { status: 400 });
  await f.device('poll', b, 502);
  assert.equal(raw(), undefined);
  assert.equal(f.read().usable, true);
});

test('selected saved keys follow ordinary same-reference rotation, never substitute a new source or reference', async t => {
  const f = await fixture(t);
  const save = (version: number, ref = 'synthetic_reference') => {
    const values = { credentialRefId: ref, credentialVersion: String(version), credentialActive: 'true',
      credentialActiveFrom: '0', apiKey: 'fabricated_' + version };
    for (const [suffix, value] of Object.entries(values)) f.state.settings.setSetting('provider.openai.' + suffix, value);
  };
  save(1);
  await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: null });
  const before = f.read();
  assert.deepEqual(Object.keys(JSON.parse(f.state.settings.getSetting('provider.openai.connection')!).key).sort(),
    ['endpointPolicyId', 'ref', 'source']);
  save(2);
  assert.equal(f.read().usable, true);
  assert.equal(f.read().revision, before.revision);
  assert.notEqual(f.read().generation, before.generation);
  assert.equal(readWorkspaceConnection(f.state, 'openai', before).usable, false);
  f.state.env.OPENAI_API_KEY = 'fabricated_env';
  assert.equal(f.read().source, 'stored');
  assert.equal(f.read().usable, true);
  f.state.settings.deleteSetting('provider.openai.apiKey');
  assert.equal(f.read().usable, false);
  save(3, 'different_reference');
  assert.equal(f.read().usable, false);
});

test('key access revision depends on a state secret and never appears in Admin status', async t => {
  const f = await fixture(t);
  f.saveKey();
  const before = f.read();
  assert.ok(before.accessRevision);
  assert.notEqual(before.accessRevision, digest(before.installationId, before.workspaceId, 'openai', before.ref, 'legacy', 'fabricated_key'));
  assert.ok(!JSON.stringify(await f.request('openai', 'GET')).includes(before.accessRevision));
  const other = generateCredentialKeyring('fixture');
  f.state.env[workerCredentialKeySlot(other.currentKeyId)] = other.keys[other.currentKeyId];
  assert.notEqual(f.read().accessRevision, before.accessRevision);
});

test('a raw root or access-only signature cannot attest a browser action', async t => {
  const f = await fixture(t);
  await f.request('openai', 'GET');
  const proof = f.requests[0]!;
  const foreign = attestConnectionAction(f.state.env, { ...proof.action,
    actor: { ...proof.action.actor, installationId: 'other_installation' } });
  assert.deepEqual(await workspaceConnection(f.state, foreign), { error: 'forbidden' });
  for (const ring of [f.ring, workspaceRing(f.ring, 'access', f.state.env)]) {
    const signature = createHmac('sha256', Buffer.from(ring.keys[ring.currentKeyId]!, 'base64url'))
      .update(JSON.stringify(['workspace-connection-request-v1', proof.authenticatedAt, proof.action])).digest('hex');
    assert.deepEqual(await workspaceConnection(f.state, { ...proof, proof: signature }), { error: 'forbidden' });
  }
});

test('corrupt settings and orphaned seals support digest-fenced repair, including stale repair races', async t => {
  const f = await fixture(t);
  await f.claude();
  const old = f.read('anthropic');
  const key = 'provider.anthropic.connection';
  for (const value of ['{', '{}', undefined]) {
    if (value === undefined) f.state.settings.deleteSetting(key);
    else f.state.settings.setSetting(key, value);
    const broken = await f.request('anthropic', 'GET');
    assert.equal(broken.state, 'needs_reconnect');
    assert.match(broken.revision, /^[a-f0-9]{64}$/);
    assert.equal(f.read('anthropic').usable, false);
    assert.equal(connectionOutcome(f.state, old, { kind: 'rejected' }), false);
    f.state.settings.setSetting(key, 'changed');
    await f.claude(broken.revision, 409);
    await f.request('anthropic', 'DELETE', '', { expectedRevision: broken.revision }, 409);
    if (value === undefined) f.state.settings.deleteSetting(key);
    else f.state.settings.setSetting(key, value);
    await f.claude(broken.revision);
    assert.equal(f.read('anthropic').usable, true);
    assert.notEqual(f.read('anthropic').generation, old.generation);
  }
  f.state.settings.deleteSetting(key);
  const orphan = await f.request('anthropic', 'GET');
  f.state.db.run("UPDATE app_encrypted_credential_revisions SET revision = 'broken!' WHERE credential_key = 'workspace_subscription.anthropic.access'");
  await f.request('anthropic', 'DELETE', '', { expectedRevision: orphan.revision }, 409);
  const repaired = await f.request('anthropic', 'DELETE', '', { expectedRevision: f.read('anthropic').revision });
  assert.deepEqual(repaired, { method: 'api_key', revision: null, state: 'unavailable', subscriptionAvailable: false, subscriptionConnected: false, pending: false });
  assert.equal(f.row('access', 'anthropic'), undefined);
});

test('changed installation scope fences a failed repair until explicit disconnect restores the key', async t => {
  const f = await fixture(t);
  await f.connect();
  f.saveKey();
  const changeScope = (letter: string) => f.state.settings.setSetting('slack.gateway.deploymentIdentity.v1',
    JSON.stringify({ version: 1, deploymentId: 'deployment_' + letter.repeat(32) }));
  await f.start(f.read().revision);
  changeScope('a');
  const broken = await f.request('openai', 'GET');
  assert.equal(broken.state, 'needs_reconnect');
  const a = await f.start(broken.revision);
  assert.equal(f.row('access'), undefined);
  assert.equal(f.row('refresh'), undefined);
  await f.device('cancel', a);
  assert.equal(f.read().usable, false);
  changeScope('b');
  await f.connect(f.read().revision);
  assert.equal(f.read().method, 'subscription');
  assert.equal(f.read().usable, true);
  changeScope('c');
  const result = await f.request('openai', 'DELETE', '', { expectedRevision: f.read().revision });
  assert.deepEqual(result, { method: 'api_key', revision: null, state: 'active', subscriptionAvailable: false, subscriptionConnected: false, pending: false });
  for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part), undefined);
});

test('full and portable exports exclude both controls, active seals and staged device credentials', async t => {
  const f = await fixture(t);
  await f.claude();
  await f.connect();
  const a = await f.start(f.read().revision);
  f.advance();
  assert.equal((await f.device('poll', a)).ready, true);
  for (const key of ['chatgpt-plan.registration', 'openai.subscription.tokens']) {
    f.state.settings.setSetting(key, 'retired-plaintext');
  }
  for (const key of ['chatgpt-plan.session', 'chatgpt-plan.candidate']) {
    f.state.db.run(`INSERT INTO app_encrypted_credential_revisions (credential_key, revision, context_id,
      envelope_version, envelope_algorithm, key_id, nonce, ciphertext, created_at, updated_at)
      VALUES (?, 'r', 'ctx', 1, 'A256GCM', 'key', 'nonce', 'retired-ciphertext', 1, 1)`, key);
  }
  const host = objectHostFunctions({ env: hosted('synthetic_installation'), storage: f.storage });
  for (const mode of ['portable', 'full'] as const) {
    let cursor: string | null = null;
    let lines = '';
    do {
      const page = await host.chickpeaHostExportPage({ installationId: 'synthetic_installation', mode, cursor, maxBytes: 4096 });
      lines += page.lines;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(lines.length);
    assert.doesNotMatch(lines, /chatgpt-plan\.|openai\.subscription\.|retired-plaintext|retired-ciphertext/);
    assert.doesNotMatch(lines, /workspace_subscription\.|provider\.(anthropic|openai)\.connection/);
    for (const row of [f.row('access', 'anthropic'), f.row('access'), f.row('refresh'), f.row('pending')]) {
      assert.ok(!lines.includes(row!.envelope.ciphertext));
    }
  }
});

test('switching to a key during refresh preserves rotation and retirement leaves the key selected', async t => {
  const f = await fixture(t);
  await f.connect();
  f.saveKey();
  const old = f.read();
  const switchKey = () => f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: f.read().revision });
  assert.equal(await renewWorkspaceSubscription(f.state, old, async () => {
    await switchKey();
    return Response.json({ ...tokens(), refresh_token: 'fabricated_rotated' });
  }), 'renewed');
  assert.equal(f.read().method, 'api_key');
  const next = f.row('refresh')!;
  const fields = await decryptSlackSecretEnvelope(workspaceRing(f.ring, 'refresh', f.state.env),
    workspaceSealContext(old, 'refresh', next.contextId, next.revision), next.envelope);
  assert.equal(fields.refreshToken, 'fabricated_rotated');
  await f.request('openai', 'PUT', '', { method: 'subscription', expectedRevision: f.read().revision });
  assert.equal(f.read().generation, old.generation);
  assert.equal(f.read().accessRevision, next.revision);
  assert.notEqual(f.read().accessRevision, old.accessRevision);
  f.advance(60_000);
  assert.equal(await renewWorkspaceSubscription(f.state, f.read(), async () => {
    await switchKey();
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }), 'retired');
  assert.equal(f.read().method, 'api_key');
  assert.equal(f.read().usable, true);
  assert.equal(f.row('access'), undefined);
});

test('read, status and late poll each erase expired staged credentials', async t => {
  const f = await fixture(t);
  for (const action of ['read', 'status', 'poll', 'unavailable_selection']) {
    const a = await f.start();
    f.advance();
    assert.equal((await f.device('poll', a)).ready, true);
    assert.ok(f.row('pending'));
    f.advance(900_000);
    if (action === 'read') f.read();
    if (action === 'status') assert.equal((await f.request('openai', 'GET')).pending, false);
    if (action === 'poll') await f.device('poll', a, 410);
    if (action === 'unavailable_selection') {
      await f.request('openai', 'PUT', '', { method: 'subscription', expectedRevision: null }, 409);
    }
    assert.equal(f.row('pending'), undefined);
    assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
  }
});

test('rejection preserves pending replacement and an expired challenge requires renewal', async t => {
  const f = await fixture(t);
  await f.connect();
  const old = f.read();
  const a = await f.start(old.revision);
  const pending = f.row('pending');
  assert.equal(connectionOutcome(f.state, old, { kind: 'rejected' }), true);
  assert.deepEqual(f.row('pending'), pending);
  assert.equal(f.read().state, 'retired');
  f.advance();
  await f.device('poll', a);
  await f.device('complete', a);
  const next = f.read();
  f.advance(600_000);
  assert.equal(connectionOutcome(f.state, next, { kind: 'rejected' }), false);
  assert.equal(await renewWorkspaceSubscription(f.state, next, f.send), 'renewed');
});

test('another administrator can discover and cancel the current attempt but cannot poll or complete it', async t => {
  const f = await fixture(t);
  await f.connect();
  const current = f.read();
  const a = await f.start(current.revision);
  Object.assign(f.actor, f.admin);
  const status = await f.request('openai', 'GET');
  assert.equal(status.attemptId, a.attemptId);
  await f.device('poll', status, 403);
  await f.device('complete', status, 403);
  await f.device('cancel', { ...status, revision: null }, 409);
  await f.device('cancel', { ...status, attemptId: crypto.randomUUID() }, 409);
  await f.device('cancel', status);
  assert.equal(f.row('pending'), undefined);
  assert.deepEqual(f.read(), current);
});

test('unpublished v1 controls require repair and are never rewritten on read', async t => {
  const f = await fixture(t);
  f.saveKey();
  const before = f.read();
  const raw = JSON.stringify({ version: 1, vendor: 'openai', installationId: before.installationId,
    workspaceId: before.workspaceId, revision: crypto.randomUUID(), method: 'api_key',
    key: { source: before.source, ref: before.ref, generation: before.generation,
      revision: before.accessRevision, endpointPolicyId: before.endpointPolicyId } });
  f.state.settings.setSetting('provider.openai.connection', raw);
  f.state.settings.setSetting('provider.openai.apiKey', 'fabricated_replacement');
  assert.equal(f.read().state, 'needs_reconnect');
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), raw);
});

test('a compatible key cannot stand in for a missing subscription on explicit selection', async t => {
  const f = await fixture(t);
  f.saveKey();
  await f.request('openai', 'PUT', '', { method: 'subscription', expectedRevision: null }, 409);
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
  assert.equal(f.read().method, 'api_key');
});

test('a saved-key generation change fences completion without preventing administrator cancellation', async t => {
  const f = await fixture(t);
  f.saveKey();
  const key = await f.request('openai', 'PUT', '', { expectedRevision: null, method: 'api_key' });
  const attempt = await f.start(key.revision);
  f.advance();
  await f.device('poll', attempt);
  f.state.settings.setSetting('provider.openai.apiKey', 'fabricated_change');
  await f.device('complete', attempt, 409);
  assert.equal(f.read().usable, true);
  await f.device('cancel', attempt);
  assert.equal(f.read().method, 'api_key');
});

test('an incomplete control cannot restore compatibility key selection', async t => {
  const f = await fixture(t);
  f.saveKey();
  const scope = record.workspaceScope(f.state, 'openai');
  f.state.settings.setSetting('provider.openai.connection', JSON.stringify({ version: 2, ...scope, method: null, revision: null }));
  assert.equal(f.read().state, 'needs_reconnect');
  assert.equal(f.read().usable, false);
});

test('an administrator can cancel while the starting browser is still waiting for a device code', async t => {
  const f = await fixture(t);
  const start = f.issuer.start;
  f.issuer.start = async () => {
    Object.assign(f.actor, f.admin);
    const status = await f.request('openai', 'GET');
    assert.ok(status.attemptId);
    await f.device('cancel', status);
    return start();
  };
  await f.start(null, 409);
  assert.equal(f.row('pending'), undefined);
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
});

test('transport binds only current workspace access, independently of the storage ring', async t => {
  const { issueSource } = await import('../src/config/engine-transport.ts');
  const { openTransport } = await import('../src/config/engine-transport-outbound.ts');
  const { verifySource, transportRing } = await import('../src/config/engine-transport-keys.ts');
  const { validSource, bindingDigest } = await import('../src/sandbox/native/engine-source-contract.ts');
  const f = await fixture(t);
  await f.connect();
  const bound = f.read();
  await assert.rejects(issueSource(f.state, bound));
  const transport = { CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 7).toString('base64url') };
  Object.assign(f.state.env, transport);
  const ring = transportRing(transport);
  const storage = workspaceRing({ currentKeyId: 'fixture', keys: { fixture: transport.CHICKPEA_ENGINE_TRANSPORT_KEY } }, 'access', {});
  assert.equal(new Set([transport.CHICKPEA_ENGINE_TRANSPORT_KEY, ring.keys.transport_v1,
    ring.proof.toString('base64url'), storage.keys.fixture]).size, 4);
  const source = await issueSource(f.state, bound);
  assert.ok(validSource(source));
  assert.ok(verifySource(transport, source));
  assert.equal(source.bindingDigest, (await issueSource(f.state, bound)).bindingDigest);
  assert.notEqual(source.accessEnvelope.ciphertext, f.row('access')?.envelope.ciphertext);
  assert.deepEqual(await openTransport(transport, source), { accessToken: jwt(), accountId, expiresAt: bound.expiresAt });
  assert.doesNotMatch(JSON.stringify(source), /fabricated|refreshToken|accessToken/);
  for (const invalid of [undefined, {}, { ...source, source: 'member' }, { ...source, source: 'operator' },
    { ...source, version: 0 }, { ...source, extra: true }, { ...source, accessEnvelope: undefined }]) {
    assert.equal(validSource(invalid), false);
  }
  for (const patch of [{ installationId: 'other' }, { workspaceId: 'other' }, { provider: 'anthropic' as const,
    ref: 'workspace_subscription.anthropic.access', expiresAt: null }, { generation: crypto.randomUUID() },
    { revision: crypto.randomUUID() }, { ref: 'other' }, { expiresAt: bound.expiresAt! + 1 }]) {
    const other = { ...source, ...patch };
    other.bindingDigest = bindingDigest(other);
    assert.equal(verifySource(transport, other), false);
    await assert.rejects(openTransport(transport, other));
  }
  for (const key of [f.ring, workspaceRing(f.ring, 'access', f.state.env), workspaceRing(f.ring, 'refresh', f.state.env), workspaceRing(f.ring, 'pending', f.state.env)]) {
    const wrong = { CHICKPEA_ENGINE_TRANSPORT_KEY: key.keys[key.currentKeyId] };
    assert.equal(verifySource(wrong, source), false);
    await assert.rejects(openTransport(wrong, source));
  }
  const rotated = { CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 8).toString('base64url') };
  Object.assign(f.state.env, rotated);
  assert.ok(verifySource(rotated, await issueSource(f.state, bound)));
  await f.connect(bound.revision);
  await assert.rejects(issueSource(f.state, bound));
  const replacement = f.read();
  await f.request('openai', 'DELETE', '', { expectedRevision: replacement.revision });
  await assert.rejects(issueSource(f.state, replacement));
  f.advance(600_000);
  await assert.rejects(openTransport(transport, source));
});


test('only an exact Claude rejection retires a workspace from the container path', async t => {
  const { rejectEngineCredential } = await import('../src/config/engine-source.ts');
  const { issueSource } = await import('../src/config/engine-transport.ts');
  const f = await fixture(t);
  const { env } = f.state;
  env.CHICKPEA_ENGINE_TRANSPORT_KEY = Buffer.alloc(32, 7).toString('base64url');
  await f.claude();
  const old = await issueSource(f.state, f.read('anthropic'));
  await f.claude(old.selectionRevision);
  const current = await issueSource(f.state, f.read('anthropic'));
  const reject = (id: string) => rejectEngineCredential(f.stores, env, 'claude-code', id);
  assert.equal(await reject(old.bindingDigest), false);
  assert.ok(f.read('anthropic').usable);
  assert.equal(await reject(current.bindingDigest), true);
  assert.equal(f.row('access', 'anthropic'), undefined);
  assert.equal(await reject(current.bindingDigest), false);
});

for (const result of ['transient', 'success', 'permanent', 'expired']) {
  test('a ChatGPT challenge requests one paced background renewal — ' + result, async t => {
    const { requestEngineRenewal, rejectEngineCredential } = await import('../src/config/engine-source.ts');
    const { issueSource } = await import('../src/config/engine-transport.ts');
    const f = await fixture(t);
    const { env } = f.state;
    env.CHICKPEA_ENGINE_TRANSPORT_KEY = Buffer.alloc(32, 7).toString('base64url');
    const logs = t.mock.method(console, 'info', () => {});
    const long = () => 'fabricated.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 172800,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url') + '.unsigned';
    f.issuer.exchange = async () => Response.json({ ...tokens(), access_token: long(), expires_in: 172800 });
    await f.connect();
    const old = await issueSource(f.state, f.read());
    await f.connect(old.selectionRevision);
    const source = await issueSource(f.state, f.read());
    const before = [f.row('access'), f.row('refresh')];
    const tasks: Promise<void>[] = [];
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    let posts = 0;
    const challenge = (id: string) => requestEngineRenewal(f.stores, env, id, {
      waitUntil(task) { tasks.push(task); },
      async fetch() { posts++; started.resolve(); return pending.promise; },
    });
    assert.equal(challenge(old.bindingDigest), false);
    assert.equal(await rejectEngineCredential(f.stores, env, 'codex', source.bindingDigest), false);
    assert.equal(tasks.length, 0);
    assert.ok(f.read().usable);
    if (result === 'expired') f.advance(source.expiresAt! - Date.now());
    assert.equal(challenge(source.bindingDigest), true);
    assert.equal(tasks.length, 1);
    await started.promise;
    assert.equal(challenge(source.bindingDigest), true);
    assert.deepEqual([f.row('access'), f.row('refresh')], before);
    pending.resolve(result === 'transient' ? new Response(null, { status: 503 }) : result === 'permanent'
      ? new Response(null, { status: 401 }) : Response.json({ ...tokens(), access_token: long() }));
    await Promise.all(tasks);
    assert.equal(posts, 1);
    if (result === 'permanent') {
      assert.equal(f.read().state, 'retired');
      assert.deepEqual([f.row('access'), f.row('refresh')], [undefined, undefined]);
    } else {
      assert.ok(f.read().usable);
      const current = await issueSource(f.state, f.read());
      assert.equal(current.generation, source.generation);
      if (result === 'transient') assert.deepEqual([f.row('access'), f.row('refresh')], before);
      else {
        assert.notEqual(current.revision, source.revision);
        assert.equal(f.row('refresh')?.revision, current.revision);
        assert.equal(challenge(source.bindingDigest), false);
      }
      f.advance(59_999);
      assert.equal(challenge(current.bindingDigest), true);
      await Promise.all(tasks);
      assert.equal(posts, 1);
      await f.request('openai', 'DELETE', '', { expectedRevision: current.selectionRevision });
      assert.equal(challenge(current.bindingDigest), false);
    }
    const events = logs.mock.calls.map(call => call.arguments[0]).filter(item => item?.event === 'chickpea.native_engine.renewal');
    assert.deepEqual(events.map(e => e.outcome), ['proceeded_on_current', result === 'permanent' ? 'retired' :
      result === 'transient' ? 'transient' : 'renewed', ...(result === 'permanent' ? [] : ['paced'])]);
    for (const event of events) assert.deepEqual(Object.keys(event).sort(), ['event', 'outcome']);
  });
}

const refreshed = (fields = {}) => Response.json({ ...tokens(), ...fields });
const issuerError = (status: number, error: unknown) => Response.json({ error }, { status });
const withExpiry = (exp: unknown) => 'fabricated.' + Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: accountId }, exp,
})).toString('base64url') + '.unsigned';

for (const [name, reply, outcome, reason] of [
  ['network', () => { throw new Error('fabricated'); }, 'transient', 'network'],
  ['307', () => Response.redirect('https://example.invalid', 307), 'transient', 'redirect'],
  ['followed', () => Object.defineProperty(refreshed(), 'redirected', { value: true }), 'transient', 'redirect'],
  ['busy', () => issuerError(429, 'busy'), 'transient', 'client'],
  ['outage', () => issuerError(503, 'refresh_token_reused'), 'transient', 'server'],
  ['unknown', () => issuerError(400, 'unknown'), 'transient', 'client'],
  ['malformed', () => new Response('fabricated'), 'transient', 'invalid'],
  ['oversized', () => refreshed({ padding: ' '.repeat(65536) }), 'transient', 'invalid'],
  ['no account', () => refreshed({ access_token: 'var.e30.sig' }), 'transient', 'invalid'],
  ['unsafe', () => refreshed({ access_token: jwt() + '?' }), 'transient', 'invalid'],
  ['string exp', () => refreshed({ access_token: withExpiry(String(Date.now())) }), 'transient', 'invalid'],
  ['past exp', () => refreshed({ access_token: withExpiry(1) }), 'transient', 'invalid'],
  ['empty refresh', () => refreshed({ refresh_token: '' }), 'transient', 'invalid'],
  ['401', () => new Response('fabricated', { status: 401 }), 'retired', 'unauthorized'],
  ['grant', () => issuerError(400, 'INVALID_GRANT'), 'retired', 'grant'],
  ['expired', () => issuerError(400, { code: 'refresh_token_expired' }), 'retired', 'expired'],
  ['reused', () => Response.json({ code: 'refresh_token_reused' }, { status: 400 }), 'retired', 'reused'],
  ['invalidated', () => issuerError(400, 'refresh_token_invalidated'), 'retired', 'invalidated'],
  ['403', () => issuerError(403, { code: 'refresh_token_reused' }), 'retired', 'reused'],
  ['409', () => Response.json({ code: 'refresh_token_expired' }, { status: 409 }), 'retired', 'expired'],
  ['410', () => issuerError(410, 'refresh_token_invalidated'), 'retired', 'invalidated'],
  ['429', () => issuerError(429, 'invalid_grant'), 'retired', 'grant'],
] as const) test('refresh answer ' + name + ' is ' + outcome, async t => {
  const f = await fixture(t);
  await f.connect();
  const view = f.read(), pair = [f.row('access'), f.row('refresh')];
  const send = async () => reply();
  assert.deepEqual(await refreshCodex(send, Date.now() + 45000, accountId, 'fabricated'), { outcome, class: reason });
  assert.equal(await renewWorkspaceSubscription(f.state, view, send), outcome);
  assert.deepEqual([f.row('access'), f.row('refresh')], outcome === 'retired' ? [undefined, undefined] : pair);
  assert.equal(f.read().usable, outcome === 'transient');
  f.advance(59999);
  assert.equal(await renewWorkspaceSubscription(f.state, view, f.send), outcome === 'retired' ? 'stale' : 'paced');
});

for (const value of [undefined, null]) for (const omitted of ['refresh_token', 'access_token']) {
  test('rotation omits ' + omitted + ' as ' + value, async t => {
    const f = await fixture(t);
    await f.connect();
    const before = f.read(), access = f.row('access');
    const answer = { ...tokens(), refresh_token: 'fabricated_new', [omitted]: value };
    assert.equal(await renewWorkspaceSubscription(f.state, before, async () => Response.json(answer)), 'renewed');
    const row = f.row('refresh')!;
    const fields = await decryptSlackSecretEnvelope(workspaceRing(f.ring, 'refresh', f.state.env),
      workspaceSealContext(before, 'refresh', row.contextId, row.revision), row.envelope);
    assert.equal(fields.refreshToken, omitted === 'refresh_token' ? tokens().refresh_token : 'fabricated_new');
    assert.equal(fields.expiresAt, String(f.read().expiresAt));
    if (omitted === 'access_token') {
      assert.deepEqual(f.row('access'), access);
      assert.equal(f.read().expiresAt, before.expiresAt);
    } else assert.notEqual(f.read().accessRevision, before.accessRevision);
  });
}

for (const phase of ['headers', 'body']) test('refresh deadline bounds ' + phase, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let signal: AbortSignal | undefined;
  const result = refreshCodex(async (_, init) => {
    signal = init!.signal!;
    return phase === 'headers' ? new Promise<Response>(() => {}) : new Response(new ReadableStream());
  }, Date.now() + 45000, accountId, 'fabricated');
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(44999);
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, { outcome: 'transient', class: 'timeout' });
  assert.equal(signal?.aborted, true);
});

test('refresh completed at the deadline commits before abort', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  assert.equal(await renewWorkspaceSubscription(f.state, before, async () => {
    f.advance(45000);
    return refreshed();
  }), 'renewed');
  assert.notEqual(f.read().accessRevision, before.accessRevision);
});

test('twenty paced failures across expiry preserve the pair', async t => {
  const f = await fixture(t);
  await f.connect();
  const view = f.read(), pair = [f.row('access'), f.row('refresh')];
  let sends = 0;
  const send = async () => { sends++; return issuerError(500, 'outage'); };
  for (let i = 0; i < 20; i++) {
    assert.equal(await renewWorkspaceSubscription(f.state, view, send), 'transient');
    f.advance(59999);
    assert.equal(await renewWorkspaceSubscription(f.state, view, send), 'paced');
    assert.deepEqual([f.row('access'), f.row('refresh')], pair);
    f.advance(1);
  }
  assert.equal(sends, 20);
  assert.equal(f.read().usable, false);
});

for (const failures of [1, 2, 3]) test('conditional commit retries identical pair ' + failures, async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read(), pair = [f.row('access'), f.row('refresh')];
  const store = f.state.settings, write = store.replaceEncryptedCredentialRevisionInTransaction.bind(store);
  const attempts: Parameters<typeof write>[0][] = [];
  t.mock.method(store, 'replaceEncryptedCredentialRevisionInTransaction', (input: Parameters<typeof write>[0]) => {
    attempts.push(structuredClone(input));
    if (input.key.endsWith('.refresh') && attempts.length <= 2 * failures) throw new Error('fixture');
    return write(input);
  });
  const sends = f.calls.length;
  assert.equal(await renewWorkspaceSubscription(f.state, before, f.send), failures === 3 ? 'lost' : 'renewed');
  assert.equal(f.calls.length, sends + 1);
  assert.equal(attempts.length, 2 * Math.min(failures + 1, 3));
  for (const [i, input] of attempts.entries()) assert.deepEqual(input, attempts[i % 2]);
  if (failures === 3) assert.deepEqual([f.row('access'), f.row('refresh')], pair);
  else assert.equal(f.read().accessRevision, attempts[0]!.revision);
  assert.equal(await renewWorkspaceSubscription(f.state, f.read(), f.send), 'paced');
});

for (const field of ['generation', 'revision', 'deadline']) test('invalid lease denies election ' + field, async t => {
  const f = await fixture(t);
  await f.connect();
  const view = f.read(), name = record.setting('openai');
  const c = JSON.parse(f.state.settings.getSetting(name)!);
  const lastAttempt = Date.now() - 60001;
  Object.assign(c.subscription, { lastAttempt, lease: { generation: view.generation, revision: view.accessRevision,
    id: crypto.randomUUID(), deadline: lastAttempt + 45000, [field]: field === 'deadline' ? lastAttempt + 45001 : crypto.randomUUID() } });
  f.state.settings.setSetting(name, JSON.stringify(c));
  const sends = f.calls.length;
  assert.equal(await renewWorkspaceSubscription(f.state, view, f.send), 'stale');
  assert.equal(f.calls.length, sends);
});

for (const change of ['reconnect', 'rejection']) test('renewal fenced by ' + change, async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.read();
  let expected;
  assert.equal(await renewWorkspaceSubscription(f.state, before, async () => {
    if (change === 'reconnect') await f.connect(before.revision);
    else connectionOutcome(f.state, before, { kind: 'rejected' });
    expected = f.read();
    return refreshed();
  }), 'stale');
  assert.deepEqual(f.read(), expected);
  assert.equal(f.read().usable, change === 'reconnect');
});

for (const status of [403, 404]) test('device poll waits on ' + status, async t => {
  const f = await fixture(t), a = await f.start();
  f.advance();
  const ready = f.issuer.poll;
  f.issuer.poll = async () => new Response('fabricated', { status });
  const waiting = await f.device('poll', a, 202);
  assert.equal(waiting.serverNow, Date.now());
  assert.equal(waiting.nextPollAt, Date.now() + 2000);
  assert.equal(f.calls.length, 2);
  f.issuer.poll = ready;
  f.advance();
  await f.device('poll', a);
  await f.device('complete', a);
  assert.ok(f.read().usable);
});

for (const interval of [undefined, '0', '60', '61']) test('device usercode interval ' + interval, async t => {
  const f = await fixture(t);
  f.issuer.start = async () => Response.json({ device_auth_id: 'fabricated', usercode: 'DISPLAY', interval });
  if (interval === '61') {
    await f.start(null, 502);
    assert.equal(f.row('pending'), undefined);
    return;
  }
  const a = await f.start();
  assert.equal(a.serverNow, Date.now());
  assert.equal(a.userCode, 'DISPLAY');
  assert.equal(a.nextPollAt, Date.now() + (Number(interval) || 5) * 1000);
});

for (const stage of ['start', 'poll', 'exchange'] as const) {
  for (const [name, reply] of [
    ['redirect', () => Response.redirect('https://example.invalid/fabricated', 307)],
    ['oversized', () => new Response(JSON.stringify({ ...tokens(), padding: ' '.repeat(65536) }))],
    ['truncated', () => new Response('{"private":"fabricated"')],
    ['non-object', () => Response.json(['fabricated'])],
  ] as const) test('device refuses ' + stage + ' ' + name, async t => {
    const f = await fixture(t);
    f.issuer[stage] = async () => reply();
    if (stage === 'start') await f.start(null, 502);
    else {
      const a = await f.start();
      f.advance();
      await f.device('poll', a, 502);
    }
    assert.equal(f.calls.length, stage === 'start' ? 1 : stage === 'poll' ? 2 : 3);
    assert.deepEqual([f.row('access'), f.row('refresh'), f.row('pending')], [undefined, undefined, undefined]);
  });

  test('device stalls at ' + stage + ' and cannot publish late', async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const began = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const success = await f.issuer[stage]();
    f.issuer[stage] = async () => new Response(new ReadableStream({ start: began.resolve }));
    const a = stage === 'start' ? null : await f.start();
    f.advance();
    const result = a ? f.device('poll', a, stage === 'poll' ? 202 : 503) : f.start(null, 503);
    const body = await began.promise;
    f.advance(10000);
    t.mock.timers.tick(10000);
    await result;
    body.enqueue(new Uint8Array(await success.arrayBuffer()));
    body.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.row('access'), undefined);
    assert.equal(f.row('refresh'), undefined);
    if (stage === 'poll') {
      assert.equal(f.calls.length, 2);
      await f.device('complete', a, 409);
    } else assert.equal(f.row('pending'), undefined);
  });
}

for (const [name, overrides] of [
  ['identity', () => ({ id_token: jwt('other') })],
  ['type', () => ({ token_type: 'Other' })],
  ['synthetic', () => ({ access_token: jwt('synthetic-account'), id_token: jwt('synthetic-account') })],
  ['placeholder', () => ({ access_token: 'cpe-codex-' + jwt() })],
] as const) test('device rejects exchange ' + name, async t => {
  const f = await fixture(t);
  const { revision } = await f.connect();
  const before = [f.read(), f.row('access'), f.row('refresh')];
  const a = await f.start(revision);
  f.advance();
  f.issuer.exchange = async () => refreshed(overrides());
  await f.device('poll', a, 502);
  assert.equal(f.row('pending'), undefined);
  assert.deepEqual([f.read(), f.row('access'), f.row('refresh')], before);
});

for (const seconds of [123, 7200]) test('device expiry capped by issuer and token ' + seconds, async t => {
  const f = await fixture(t);
  f.issuer.exchange = async () => refreshed({ expires_in: seconds });
  await f.connect();
  assert.equal(f.read().expiresAt, Math.min(Date.now() + seconds * 1000, (Math.floor(Date.now() / 1000) + 3600) * 1000));
});

for (const change of ['clock', 'expiry mirror', 'disconnect']) test('before refresh send recheck ' + change, async t => {
  const f = await fixture(t);
  await f.connect();
  const key = record.setting('openai');
  const data = () => JSON.parse(f.state.settings.getSetting(key)!);
  if (change === 'expiry mirror') {
    const c = data(), s = c.subscription;
    s.expiresAt--;
    for (const part of ['access', 'refresh'] as const) {
      s[part + 'Proof'] = record.sealProof(c, part, s.generation, s.revision, s.expiresAt, f.row(part)!.envelope);
    }
    f.state.settings.setSetting(key, JSON.stringify(c));
  }
  const initial = f.read();
  assert.ok(initial.usable);
  const sends = f.calls.length;
  const task = renewWorkspaceSubscription(f.state, initial, f.send, 'forced');
  assert.ok(data().subscription.lease);
  if (change === 'clock') f.advance(45000);
  if (change === 'disconnect') {
    const request = attestConnectionAction(f.state.env, { actor: f.requests[0]!.action.actor,
      kind: 'disconnect', vendor: 'openai', expectedRevision: initial.revision });
    assert.ok('status' in await workspaceConnection(f.state, request, f.send));
  }
  assert.equal(await task, change === 'disconnect' ? 'stale' : 'transient');
  assert.equal(f.calls.length, sends);
  if (change === 'disconnect') assert.equal(f.state.settings.getSetting(key), undefined);
  else assert.equal(data().subscription?.lease, undefined);
});

test('device code with an interrupted response stream discloses nothing', async t => {
  const f = await fixture(t);
  f.issuer.start = async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('fabricated')); },
  }));
  await f.start(null, 503);
  assert.equal(f.row('pending'), undefined);
  assert.equal(f.read().usable, false);
});

test('the standalone Claude control and envelope from f84dd12d7 still open unchanged', async t => {
  const { default: { control, envelope } } = await import('./fixtures/standalone-claude.json', { with: { type: 'json' } });
  const { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } = await import('../src/slack/gateway/identity.ts');
  const f = await fixture(t);
  const { settings, db, env } = f.state;
  env.CHICKPEA_CREDENTIAL_KEY_FIXTURE = Buffer.alloc(32, 9).toString('base64url');
  settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({ version: 1, deploymentId: control.installationId }));
  db.run('UPDATE identity_organizations SET slack_team_id = ?', control.workspaceId);
  const raw = JSON.stringify(control);
  const { generation, revision } = control.subscription;
  db.transaction(() => {
    settings.setSetting(record.setting('anthropic'), raw);
    record.putPart(f.state, 'anthropic', 'access', generation, revision,
      envelope as import('../src/slack/secret-envelope.ts').SlackSecretEnvelope, null);
  });
  const current = readWorkspaceConnection(f.state, 'anthropic', f.read('anthropic'));
  assert.ok(current.usable && current.envelope);
  const ring = workspaceRing({ currentKeyId: 'fixture', keys: { fixture: env.CHICKPEA_CREDENTIAL_KEY_FIXTURE as string } }, 'access', env);
  assert.deepEqual(await decryptSlackSecretEnvelope(ring,
    workspaceSealContext(current, 'access', generation, revision), current.envelope),
  { token: 'sk-ant-oat01-' + 'synthetic'.repeat(5) });
  assert.equal(settings.getSetting(record.setting('anthropic')), raw);
  assert.deepEqual(current.envelope, envelope);
});

test('each hosted purpose derives distinct keys from the verified installation and the same root slot', async () => {
  const { workspaceKey } = await import('../src/config/workspace-credential-keys.ts');
  const root = Buffer.alloc(32, 9).toString('base64url');
  const keys = new Set<string>();
  for (const purpose of ['access', 'refresh', 'pending', 'browser-assertion'] as const) {
    for (const env of [hosted('one'), hosted('two'), {}]) keys.add(workspaceKey(root, purpose, env).toString('hex'));
    assert.throws(() => workspaceKey(root, purpose, { CHICKPEA_TENANCY: 'installation' }), /installation/i);
  }
  await withEnv({ CHICKPEA_TENANCY: 'installation' }, () => {
    assert.throws(() => workspaceKey(root, 'access', {}), /invalid_connection_scope/);
  });
  assert.equal(keys.size, 12);
  // Web Crypto HKDF-SHA256 vector for the v1 domain and ["one","access"].
  assert.equal(workspaceKey(root, 'access', hosted('one')).toString('hex'),
    'd290050e1316e6d1ca32ecd3ce238c26bebf03d2d4779eb757142063e0ba34a4');
  assert.deepEqual(workspaceKey(root, 'key-revision', hosted('one')), workspaceKey(root, 'key-revision', {}));
});

test('Admin gives members only the subscription model group and recovery state', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('openai', 'GET')).subscriptionAvailable, false);
  Object.assign(f.state.env, {
    ENGINE: { get() {}, idFromName() {} },
    CHICKPEA_NATIVE_ENGINES: [{ engine: 'codex' }, { engine: 'claude-code' }],
  });
  assert.equal((await f.request('openai', 'GET')).subscriptionAvailable, true);
  await f.connect();
  await f.claude();
  const { subscriptionModels } = await import('../src/config/model-choices.ts');
  for (const id of ['anthropic', 'openai'] as const) {
    const group = () => subscriptionModels(id, f.state.env, async () => f.read(id));
    const current = await group();
    assert.ok(current?.configured);
    assert.ok(current.suggestions.length > 0);
    const config = { getModelConnection: async () => f.read(id) };
    if (id === 'anthropic') {
      for (const model of ['anthropic/claude-haiku-4-5', 'anthropic/claude-fable-5']) {
        assert.ok(await resolveModelRoute(model, config, f.state.env), model);
        assert.ok(current.suggestions.includes(model), model);
      }
    } else assert.equal(await resolveModelRoute('openai/gpt-5.5', config, f.state.env), undefined);
    assert.ok(!current.suggestions.includes('openai/gpt-5.5'));
    assert.deepEqual(Object.keys(current).sort(), ['configured', 'source', 'suggestions']);
    assert.equal(record.connectionOutcome(f.state, f.read(id), { kind: 'rejected' }), true);
    const rejected = await group();
    assert.equal(rejected?.configured, false);
    assert.equal(rejected?.source, current.source);
  }
});

test('hosted availability needs fresh customer funding and enrollment after that read', async t => {
  const f = await fixture(t, true);
  Object.assign(f.state.env, { ENGINE: { get() {}, idFromName() {} } });
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => resetInstallationAdmissionForTests());
  const read = funding(t);
  const status = () => f.request('anthropic', 'GET');
  const { revision } = await f.claude();
  assert.equal((await status()).subscriptionAvailable, true);
  const { subscriptionOffered } = await import('../src/config/model-choices.ts');
  assert.equal(subscriptionOffered('anthropic', { ...f.state.env, ENGINE: undefined }), false);
  read.mock.mockImplementationOnce(async () => 'platform');
  const credit = await status();
  assert.equal(credit.subscriptionAvailable, false);
  assert.equal(credit.subscriptionConnected, true);
  read.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
  const unknown = await status();
  assert.equal(unknown.subscriptionAvailable, null);
  assert.equal(unknown.subscriptionConnected, true);
  assert.equal(unknown.revision, revision);
  read.mock.mockImplementationOnce(async () => { configureWorkspaceSubscriptionEnrollment(async () => false); return 'customer'; });
  await f.request('anthropic', 'GET', '', undefined, 404);
});

test('a blocked legacy selector recovers through the key choice without rewriting the old value', async t => {
  const f = await fixture(t);
  f.state.settings.setSetting('provider.openai.authMethod', 'subscription');
  f.saveKey();
  const blocked = await f.request('openai', 'GET');
  assert.equal(blocked.subscriptionAvailable, false);
  assert.equal(blocked.method, 'subscription');
  assert.equal(blocked.revision, null);
  const { settings } = localGatewayAppStores(f.stores);
  const { codingModelChoiceError } = await import('../src/config/model-choices.ts');
  assert.match(await codingModelChoiceError({ modelId: 'openai/gpt-6-sol', settingsStore: settings,
    runtimeProviders: [] }) ?? '', /Set up openai/);
  const chosen = await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: null });
  assert.equal(chosen.state, 'active');
  assert.equal(await resolveOpenAiAuthMethod(settings), 'api_key');
  assert.equal(f.state.settings.getSetting('provider.openai.authMethod'), 'subscription');
});

test('no model group without a binding, matching route and explicit choice, and no hosted OpenAI read', async t => {
  const f = await fixture(t);
  await f.connect();
  const { subscriptionModels, subscriptionOffered } = await import('../src/config/model-choices.ts');
  const read = t.mock.fn(async () => f.read());
  const routes = { CHICKPEA_NATIVE_ENGINES: [{ engine: 'codex' }] };
  const binding = { ENGINE: { get() {}, idFromName() {} } };
  assert.equal(subscriptionOffered('openai', routes), false);
  assert.equal(await subscriptionModels('openai', routes, read), undefined);
  assert.equal(await subscriptionModels('openai', { ...hosted('fixture'), ...binding }, read), undefined);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(await subscriptionModels('openai', binding, read), undefined);
  const legacy = record.modelSelection('openai', undefined, 'subscription');
  assert.equal(await subscriptionModels('openai', { ...binding, ...routes }, async () => legacy), undefined);
});

test('a stored subscription that expired while on the key is not connected', async t => {
  const f = await fixture(t);
  const { revision } = await f.connect();
  f.saveKey();
  const key = await f.request('openai', 'PUT', '', { expectedRevision: revision, method: 'api_key' });
  assert.equal(key.subscriptionConnected, true);
  f.advance(3600001);
  assert.ok(f.row('access'));
  assert.equal((await f.request('openai', 'GET')).subscriptionConnected, false);
});

test('management distinguishes standalone Claude and ChatGPT subscriptions', async t => {
  const f = await fixture(t);
  await f.claude();
  await f.connect();
  const { createManagementModelSources } = await import('../src/management/model-sources.ts');
  const env = { ...f.state.env, ENGINE: { get() {}, idFromName() {} },
    CHICKPEA_NATIVE_ENGINES: [{ engine: 'claude-code' }, { engine: 'codex' }],
    TAG_STATE: { getByName: () => ({ async configModelConnection(vendor: Vendor) {
      return { ok: true, value: await f.stores.config.getModelConnection(vendor, f.state.env) };
    } }) } };
  const { settings } = localGatewayAppStores(f.stores);
  const list = await createManagementModelSources({ env, settings }).availability();
  assert.ok(list.catalog.chat.some(choice => choice.id === 'anthropic/claude-haiku-4-5'));
  assert.equal(list.providers.find(p => p.id === 'anthropic')?.access, 'claude_subscription');
  assert.equal(list.providers.find(p => p.id === 'openai')?.access, 'chatgpt_plan');
  f.saveKey('anthropic');
  const removed = await createManagementModelSources({
    env: { ...env, CHICKPEA_NATIVE_ENGINES: [{ engine: 'codex' }] }, settings,
  }).availability();
  assert.equal(removed.providers.find(p => p.id === 'anthropic')?.access, undefined);
  assert.equal(removed.catalog.chat.some(choice => choice.id.startsWith('anthropic/')), false);
  assert.equal(removed.providers.find(p => p.id === 'openai')?.access, 'chatgpt_plan');
});

test('retired provider names and the earlier subscription lane refuse before catalog or key access', async t => {
  const f = await fixture(t);
  const { settings } = localGatewayAppStores(f.stores);
  const { freezeRuntimeModelRoute } = await import('../src/config/runtime-model.ts');
  const refusal = { status: 'provider_setup_required', providerId: 'openai' };
  for (const model of ['chatgpt-plan/gpt-5.4', 'openai-subscription/gpt-5.4']) {
    await assert.rejects(resolveRuntimeModel('fixture', model, { settings,
      loadCatalog: async () => assert.fail('catalog'), requireProviderKey: async () => assert.fail('key') }), refusal);
  }
  assert.throws(() => freezeRuntimeModelRoute('openai/gpt-5.4', 'openai_subscription'), refusal);
});

test('Disconnect exposes a blocking selector so the browser can finish the switch to the key', async t => {
  const f = await fixture(t);
  f.saveKey();
  f.state.settings.setSetting('provider.openai.authMethod', 'subscription');
  const { revision } = await f.connect();
  const disconnected = await f.request('openai', 'DELETE', '', { expectedRevision: revision });
  assert.equal(disconnected.method, 'subscription');
  assert.equal(disconnected.revision, null);
  assert.equal(disconnected.pending, false);
  assert.equal(disconnected.subscriptionConnected, false);
  const selected = await f.request('openai', 'PUT', '', { method: 'api_key', expectedRevision: null });
  assert.equal(selected.state, 'active');
  assert.equal(f.read().method, 'api_key');
  assert.equal(f.state.settings.getSetting('provider.openai.authMethod'), 'subscription');
});
