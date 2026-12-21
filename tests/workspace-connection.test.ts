import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { digest } from '../src/config/codex-record.ts';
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

test('installation tenancy refuses every route before RPC and every owner action before vendor or settings access', async t => {
  const f = await fixture(t, true);
  const attempt = { attemptId: crypto.randomUUID(), revision: null };
  for (const method of ['GET', 'PUT', 'DELETE']) {
    await f.request('openai', method, '', method === 'GET' ? undefined : { expectedRevision: null }, 404);
  }
  await f.claude(null, 404);
  await f.start(null, 404);
  for (const action of ['poll', 'complete', 'cancel']) await f.device(action, attempt, 404);
  assert.equal(f.requests.length, 0);
  const { membershipId, userId, organizationId } = f.actor;
  const actor = { membershipId, userId, organizationId, installationId: 'synthetic_installation', session: digest('session') };
  for (const kind of ['status', 'prepare', 'connect', 'start', 'select', 'disconnect', 'poll', 'cancel', 'complete'] as const) {
    const action = { actor, kind, vendor: 'openai', expectedRevision: null, attemptId: attempt.attemptId,
      method: 'api_key' } as ConnectionRequest['action'];
    assert.deepEqual(await workspaceConnection(f.state, attestConnectionAction(f.state.env, action), f.send), { error: 'forbidden' });
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.settings.getSetting('provider.openai.connection'), undefined);
  const foreign = { ...f.state, env: { ...f.state.env, ...hosted('other_installation') } };
  assert.equal(readWorkspaceConnection(foreign, 'anthropic').state, 'unavailable');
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
  for (const ring of [f.ring, workspaceRing(f.ring, 'access')]) {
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
  assert.equal(repaired.state, 'disconnected');
  assert.equal(f.row('access', 'anthropic'), undefined);
});

test('changed installation scope allows fresh device sign-in or disconnect, without inheriting a saved key', async t => {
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
  assert.equal(result.state, 'disconnected');
  for (const part of ['access', 'refresh', 'pending']) assert.equal(f.row(part), undefined);
});

test('full and portable exports exclude both controls, active seals and staged device credentials', async t => {
  const f = await fixture(t);
  await f.claude();
  await f.connect();
  const a = await f.start(f.read().revision);
  f.advance();
  assert.equal((await f.device('poll', a)).ready, true);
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
  const fields = await decryptSlackSecretEnvelope(workspaceRing(f.ring, 'refresh'),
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
  const { validSource, verifySource, bindingDigest } = await import('../src/sandbox/native/engine-source-contract.ts');
  const f = await fixture(t);
  await f.connect();
  const bound = f.read();
  await assert.rejects(issueSource(f.state, bound));
  const transport = { CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 7).toString('base64url') };
  Object.assign(f.state.env, transport);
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
  for (const key of [f.ring, workspaceRing(f.ring, 'access'), workspaceRing(f.ring, 'refresh'), workspaceRing(f.ring, 'pending')]) {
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

test('the state owner applies only the exact live rejection and renews an expired rejection', async t => {
  const { rejectEngineCredential } = await import('../src/config/engine-source.ts');
  const { issueSource } = await import('../src/config/engine-transport.ts');
  const f = await fixture(t);
  const { env } = f.state;
  env.CHICKPEA_ENGINE_TRANSPORT_KEY = Buffer.alloc(32, 7).toString('base64url');
  const reject = (id: string) => rejectEngineCredential(f.stores, env, 'codex', id);
  await f.connect();
  const old = await issueSource(f.state, f.read());
  await f.connect(old.selectionRevision);
  const replacement = f.read();
  assert.equal(await reject(old.bindingDigest), false);
  const selected = await issueSource(f.state, replacement);
  assert.ok(f.read().usable);
  assert.equal(await renewWorkspaceSubscription(f.state, replacement, f.send), 'renewed');
  assert.equal(await reject(selected.bindingDigest), false);
  const renewed = await issueSource(f.state, f.read());
  assert.equal(renewed.generation, selected.generation);
  assert.notEqual(renewed.revision, selected.revision);
  f.advance(renewed.expiresAt! - Date.now());
  const before = f.calls.length;
  t.mock.method(globalThis, 'fetch', f.send);
  assert.equal(await reject(renewed.bindingDigest), false);
  assert.equal(f.calls.length, before + 1);
  assert.ok(f.read().usable);
  const active = await issueSource(f.state, f.read());
  assert.equal(await reject(active.bindingDigest), true);
  assert.equal(f.read().usable, false);
  assert.equal(f.row('access'), undefined);
  assert.equal(await reject(active.bindingDigest), false);
});
