import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { workspaceConnection, type ConnectionRequest } from '../src/config/workspace-connection.ts';
import {
  connectionOutcome, readWorkspaceConnection, workspaceSealContext, workspaceRing, type Vendor,
} from '../src/config/workspace-connection-record.ts';
import { renewWorkspaceSubscription } from '../src/config/workspace-renewal.ts';
import { generateCredentialKeyring, workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptModelProviderKeyEnvelope } from '../src/slack/secret-envelope.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { testAdminAuthority } from './helpers/admin-auth.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const token = ['sk', 'ant', 'oat01', 'synthetic_'.repeat(5)].join('-');
const accountId = 'fabricated_account';
const jwt = (account = accountId) => 'fabricated.' + Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: account }, exp: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url') + '.unsigned';
const tokens = () => ({ access_token: jwt(), id_token: jwt(), refresh_token: 'fabricated_refresh', expires_in: 600 });
const hosted = (installationId: string) => scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });

async function fixture(t: TestContext, tenancy = false) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  const storage = new FakeObjectStorage();
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const ring = generateCredentialKeyring('fixture');
  const env: Record<string, unknown> = {
    ...(tenancy && hosted('synthetic_installation')),
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
    [workerCredentialKeySlot(ring.currentKeyId)]: ring.keys[ring.currentKeyId],
  };
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'test' });
  const { identity, settings } = localGatewayAppStores(stores);
  const organizationId = tenancy ? 'synthetic_org' : 'org_oss';
  if (tenancy) stores.installationBinding.bind({ organizationId, installationId: 'synthetic_installation' });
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
    async exchange() { return Response.json(tokens()); },
    async poll() { return Response.json({ authorization_code: 'fabricated_code', code_verifier: 'fabricated_verifier',
      code_challenge: 'fabricated_challenge' }); },
  };
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.redirect, 'manual');
    assert.equal(new URL(request.url).origin, 'https://auth.openai.com');
    calls.push(request.url);
    if (request.url.endsWith('/usercode')) return Response.json({
      device_auth_id: 'fabricated_device', user_code: 'DISPLAY-ONLY', interval: '2',
    });
    return request.url.endsWith('/oauth/token') ? issuer.exchange() : issuer.poll();
  };
  const requests: ConnectionRequest[] = [];
  env.TAG_STATE = { getByName: () => ({ async workspaceConnection(req: ConnectionRequest) {
    requests.push(req);
    return { ok: true, value: await workspaceConnection(state, req, send) };
  } }) };
  const app = createAdminRoutes({ settings, identity: authority.identity, authService: {
    async authenticateRequest() { return { ...actor }; },
  } });
  const request = async (vendor: Vendor, method: string, suffix = '', body?: object, status = 200) => {
    const response = await app.request('http://localhost/admin/api/providers/' + vendor + '/connection' + suffix, {
      method, headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    }, env);
    const text = await response.text();
    assert.equal(response.status, status, method + suffix + ' ' + text);
    assert.doesNotMatch(text, /fabricated|private-session|ciphertext|accessToken|refreshToken|synthetic_/);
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
  return { state, request, claude, start, device, connect, actor, admin, member: principal(member), change,
    read, advance, row, saveKey, calls, issuer, requests, ring, send };
}

test('absent record permits only key-compatible legacy state, never a legacy subscription or unknown method', async t => {
  const f = await fixture(t);
  assert.equal(f.read().usable, false);
  for (const selector of [undefined, 'api_key', 'subscription', 'invalid']) {
    if (selector) f.state.settings.setSetting('provider.openai.authMethod', selector);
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

test('Claude connects and replaces by revision, switches explicitly and disconnect fences all stored keys', async t => {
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
  const ring = workspaceRing(f.ring, 'access');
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
  assert.equal(f.read('anthropic').method, 'api_key');
  assert.equal(f.read('anthropic').usable, true);
  const again = await f.request('anthropic', 'PUT', '', { method: 'subscription', expectedRevision: selected.revision });
  assert.equal(f.read('anthropic').method, 'subscription');
  await f.request('anthropic', 'DELETE', '', { expectedRevision: again.revision });
  assert.equal(f.read('anthropic').usable, false);
  assert.equal(f.read('anthropic').method, null);
  assert.equal(f.row('access', 'anthropic'), undefined);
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
  await f.device('cancel', a, 403);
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

test('a hosted state owner refuses another installation even with the same directory and key slots', async t => {
  const f = await fixture(t, true);
  await f.claude();
  const current = f.read('anthropic');
  assert.equal(current.usable, true);
  const foreign = { ...f.state, env: { ...f.state.env, ...hosted('other_installation') } };
  assert.equal(readWorkspaceConnection(foreign, 'anthropic', current).usable, false);
  assert.deepEqual(await workspaceConnection(foreign, f.requests[0]!), { error: 'forbidden' });
  assert.equal(f.read('anthropic').usable, true);
});

test('plan limit uses verified vendor time only and exact rejection cannot retire a reconnect', async t => {
  const f = await fixture(t);
  await f.claude();
  const old = f.read('anthropic');
  const limit = (headers: HeadersInit) => connectionOutcome(f.state, old, {
    kind: 'plan_limit', response: new Response(null, { status: 429, headers }),
  });
  assert.equal(limit({}), false);
  assert.equal(limit({ 'retry-after': 'bogus' }), false);
  assert.deepEqual(f.read('anthropic'), old);
  assert.equal(limit({ 'retry-after': '10' }), true);
  assert.equal(f.read('anthropic').usable, false);
  assert.equal(f.read('anthropic').limitedUntil, Date.now() + 10_000);
  f.advance(10_000);
  assert.equal(f.read('anthropic').usable, true);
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
  f.state.env.OPENAI_BASE_URL = 'https://synthetic.invalid';
  assert.equal(f.read().usable, false);
  delete f.state.env.OPENAI_BASE_URL;
  f.state.env.OPENAI_API_KEY = 'fabricated_other';
  assert.equal(f.read().usable, false);
  const next = await f.request('openai', 'PUT', '', { expectedRevision: key.revision, method: 'api_key' });
  assert.notEqual(next.revision, key.revision);
  assert.equal(f.read().usable, true);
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
  await assert.rejects(decryptSlackSecretEnvelope(workspaceRing(f.ring, 'access'), context, next.envelope));
  const fields = await decryptSlackSecretEnvelope(workspaceRing(f.ring, 'refresh'), context, next.envelope);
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
  f.state.settings.setSetting('provider.openai.credentialActive', 'false');
  assert.equal(f.read().usable, false);
});

test('plan metadata defers the exhausted window through renewal, without affecting the other provider', async t => {
  const f = await fixture(t);
  await f.connect();
  await f.claude();
  const current = f.read();
  const until = Math.ceil(Date.now() / 1000) + 30;
  const limit = (percent: string) => connectionOutcome(f.state, current, {
    kind: 'plan_limit', response: new Response(null, { status: 429,
      headers: { 'x-codex-primary-reset-at': String(until), 'x-codex-primary-used-percent': percent } }),
  });
  assert.equal(limit('invalid'), false);
  assert.equal(limit('55'), false);
  assert.equal(limit('100'), true);
  assert.equal(await renewWorkspaceSubscription(f.state, current, f.send), 'renewed');
  assert.equal(f.read().limitedUntil, until * 1000);
  assert.equal(f.read().usable, false);
  assert.equal(f.read('anthropic').usable, true);
  f.advance(until * 1000 - Date.now());
  assert.equal(f.read().usable, true);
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
