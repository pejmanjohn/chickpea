import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { AuthDeniedError } from '../src/auth/service.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import * as credentials from '../src/config/engine-credential.ts';
import { workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { testAdminAuthority } from './helpers/admin-auth.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { withEnv } from './helpers/env.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const path = 'http://localhost/admin/api/me/engine-connections/claude';
const prefix = ['sk', 'ant', 'oat01', ''].join('-');
const marker = 'obviously_fabricated_'.repeat(2);
const token = prefix + marker;
const connect = { token, expectedVersion: null };
const absent = { state: 'disconnected', version: null };

async function fixture(t: TestContext) {
  const ring = useDeploymentKeyring(t);
  const file = process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH! + '.sqlite';
  const db = openStateDb(file);
  t.after(() => db.close());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'test' });
  const { identity, settings } = localGatewayAppStores(stores);
  const owner = (await createSlackOwner(identity)).membership;
  const member = stores.identity.provisionSlackMember({ slackTeamId: 'T12345678', slackUserId: 'U22222222' }).resolution.membership;
  const control = stores.identity.ensureSlackCredentialControl({ currentKeyId: ring.currentKeyId });
  const principal = ({ id, userId, organizationId, role }: typeof owner): AuthPrincipal => ({
    membershipId: id, userId, organizationId, role, authenticatorKind: 'better_auth',
    credentialId: 'session', machine: false, correlationId: 'request',
  });
  const actor = principal(member);
  const authority = testAdminAuthority('fixture', undefined, identity, actor);
  const app = createAdminRoutes({
    settings, identity: authority.identity, authService: { async authenticateRequest() {
      if (!actor.credentialId) throw new AuthDeniedError();
      return actor;
    } },
  });
  const logs: string[] = [];
  for (const name of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    t.mock.method(console, name, (...args: unknown[]) => logs.push(inspect(args)));
  }
  const request = async (method: string, status: number, body?: unknown,
    headers: Record<string, string> = {}, env: Record<string, unknown> = {}, query = '') => {
    const response = await withEnv({ SLACK_STATE_DB_PATH: file }, () => app.request(path + query, {
      method, headers: { origin: 'http://localhost', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }, env));
    const text = await response.text();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    for (const output of [text, ...logs]) assert.ok(!output.includes(marker));
    if (status !== 200) assert.match(text, /^\{"error":"[a-z_]+"\}$/);
    if (method === 'HEAD') { assert.equal(text, ''); return; }
    return JSON.parse(text);
  };
  const row = () => stores.settings.getEncryptedCredentialRevision('engine_subscription.claude-code.' + member.id);
  return { actor, owner: principal(owner), stores, request, row, ring, control, logs, authority };
}

test('own status is metadata only, even in logs and when another member connects', async t => {
  const { request, row, actor, owner, ring, control, logs, stores } = await fixture(t);
  assert.deepEqual(await request('GET', 200), absent);
  const saved = await request('POST', 200, connect);
  const stored = row()!;
  assert.deepEqual(saved, {
    state: 'connected', version: stored.contextId, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
  });
  assert.deepEqual(await request('GET', 200), saved);
  const member = { ...actor };
  Object.assign(actor, owner);
  assert.deepEqual(await request('GET', 200), absent);
  const second = await request('POST', 200, { ...connect, token: token + 'second' });
  assert.notEqual(second.version, saved.version);
  Object.assign(actor, member);
  assert.deepEqual(await request('GET', 200), saved);
  const { openEngineCredentialForOutboundOnly: open } = await import('../src/config/engine-credential-outbound.ts');
  const bearer = await open(ring, {
    installationId: control.deploymentId, membershipId: member.membershipId, engine: 'claude-code',
  }, stored);
  assert.ok(bearer.revealPlaintextForAuthorizationHeader() === token);
  assert.ok(!logs.join('').includes(stored.envelope.ciphertext));
  const deploymentId = 'deployment_' + 'z'.repeat(32);
  stores.settings.setSetting('slack.gateway.deploymentIdentity.v1', JSON.stringify({ version: 1, deploymentId }));
  await request('POST', 200, { token, expectedVersion: saved.version });
  const scope = { installationId: deploymentId, membershipId: actor.membershipId, engine: 'claude-code' } as const;
  assert.ok((await open(ring, scope, row()!)).revealPlaintextForAuthorizationHeader() === token);
  await assert.rejects(open(ring, { ...scope, installationId: control.deploymentId }, row()!));
});

test('one connect wins, replacement and reconnect fence stale writes and deletes without vendor access', async t => {
  const { request, row, stores, actor, ring } = await fixture(t);
  const first = await request('POST', 200, connect);
  const run = (input: credentials.EngineConnectionRequest) =>
    credentials.engineConnection(stores.config.db, stores, {}, input);
  const pending = run({ kind: 'prepare', actor, expectedVersion: first.version });
  assert.ok('prepared' in pending);
  const sealed = await credentials.sealEngineCredential(ring, {
    installationId: pending.prepared.installationId, membershipId: actor.membershipId, engine: 'claude-code',
  }, token);
  const stale = () => run({ kind: 'save', actor, expectedVersion: first.version, prepared: pending.prepared, sealed });
  await request('POST', 409, connect);
  const revision = row()!.revision;
  const edit = { token: token + 'edit', expectedVersion: first.version };
  const second = await request('POST', 200, edit);
  assert.notEqual(first.version, second.version);
  assert.notEqual(revision, row()!.revision);
  await request('DELETE', 409, { expectedVersion: first.version });
  await request('POST', 409, edit);
  await withEnv({ CHICKPEA_CREDENTIAL_KEYRING_PATH: '/dev/null/unavailable' }, async () => {
    assert.deepEqual(await request('DELETE', 200, { expectedVersion: second.version }), absent);
  });
  assert.ok(!row());
  await request('POST', 409, { token, expectedVersion: second.version });
  const third = await request('POST', 200, connect);
  assert.notEqual(second.version, third.version);
  assert.deepEqual(stale(), { error: 'conflict' });
  await request('DELETE', 409, { expectedVersion: second.version });
  await request('POST', 409, { token, expectedVersion: second.version });
  assert.deepEqual(await request('GET', 200), third);
});

test('only a known active human session on standalone can read or mutate', async t => {
  const { request, actor, stores } = await fixture(t);
  const human = { ...actor };
  for (const [method, body] of [['GET', undefined], ['POST', connect], ['DELETE', { expectedVersion: 'old' }]] as const) {
    await request(method, 404, body, {}, { CHICKPEA_TENANCY: 'installation' });
    for (const change of [
      { machine: true }, { authenticatorKind: 'personal_token' }, { authenticatorKind: 'unknown' },
      { machine: undefined }, { membershipId: '' }, { membershipId: 'unknown' }, { userId: 'wrong' }, { organizationId: 'wrong' },
    ]) {
      Object.assign(actor, human, change);
      await request(method, 403, body);
    }
    Object.assign(actor, human, { credentialId: '' });
    await request(method, 401, body);
    Object.assign(actor, human);
    await request(method, 403, body, { authorization: 'Bearer fabricated' });
  }
  stores.identity.setMembershipAccessOverlay({ ...actor, accessStatus: 'suspended' });
  await request('GET', 403);
  await request('POST', 403, connect);
});

test('rejects extra fields, identity overrides, malformed or oversized JSON and unsafe token syntax before sealing', async t => {
  const { request, row } = await fixture(t);
  await request('GET', 400, undefined, {}, {}, '?membershipId=other');
  await request('PUT', 405, connect);
  for (const method of ['POST', 'DELETE']) {
    const body = method === 'POST' ? connect : { expectedVersion: 'old' };
    await request(method, 403, body, { origin: 'https://elsewhere.invalid' });
    await request(method, 403, body, { 'sec-fetch-site': 'cross-site' });
    await request(method, 415, body, { 'content-type': 'text/plain' });
    await request(method, 413, ' '.repeat(8193), { 'content-length': '1' });
    for (const bad of [null, [], '{', {}, { ...body, membershipId: 'other' }, { ...body, extra: true },
      { ...body, constructor: 'other' }, { ...body, ['__proto__']: 'other' },
      { ...body, expectedVersion: 42 }, { ...body, expectedVersion: '' }]) await request(method, 400, bad);
  }
  for (const bad of [
    '', 'password', 'export TEST=' + token, prefix + 'cpe-' + marker, prefix + 'placeholder' + marker,
    ['sk', 'ant', 'api03', marker].join('-'), token + ' ', token + '\r\n', prefix + 'x'.repeat(31), token.padEnd(4097, 'x'),
  ]) await request('POST', 400, { token: bad, expectedVersion: null });
  await request('DELETE', 400, connect);
  assert.ok(!row());
  await request('POST', 200, { token: token.padEnd(4096, 'x'), expectedVersion: null });
});

test('state receives only ciphertext, checks the live member after sealing and refuses an old receiver', async t => {
  const { request, row, stores, actor, owner, ring } = await fixture(t);
  const calls: string[] = [];
  await withCloudflareUserAgent(async () => {
    const env = {
      CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
      [workerCredentialKeySlot(ring.currentKeyId)]: ring.keys[ring.currentKeyId],
      TAG_STATE: { getByName: () => ({ async engineConnection(input: credentials.EngineConnectionRequest) {
        calls.push(JSON.stringify(input));
        if (input.kind === 'save') stores.identity.updateMembershipAuthority({
          membershipId: actor.membershipId, actorMembershipId: owner.membershipId, status: 'removed',
          correlationId: 'test', authenticationSurface: 'better_auth', reasonCode: 'removed',
        });
        return { ok: true, value: credentials.engineConnection(stores.config.db, stores, {}, input) };
      } }) },
    };
    await request('POST', 403, connect, {}, env);
    assert.equal(calls.length, 2);
    assert.ok(!calls.join('').includes(marker));
    assert.ok(!row());
    await request('GET', 503, undefined, {}, { TAG_STATE: { getByName: () => ({}) } });
  });
});

test('HEAD shares status and the recovery-only response hides the resource', async t => {
  const { request, authority } = await fixture(t);
  await request('HEAD', 200);
  Object.assign((await authority.identity.getAuthControl())!, { healthGate: 'recovery_only' });
  assert.deepEqual(await request('GET', 404), { error: 'not_found' });
});

test('the handler and state independently refuse hosted sessions', async t => {
  const { stores, actor } = await fixture(t);
  const env = { CHICKPEA_TENANCY: 'installation' };
  const { claudeConnection } = await import('../src/admin/engine-connection.ts');
  const { Hono } = await import('hono');
  const app = new Hono();
  app.get('/', c => claudeConnection(c, actor));
  // Query validation runs after the handler gate and before the independent state gate.
  assert.equal((await app.request('/?probe=1')).status, 400);
  assert.equal((await app.request('/?probe=1', {}, env)).status, 403);
  assert.deepEqual(credentials.engineConnection(stores.config.db, stores, env, { kind: 'status', actor }), { error: 'forbidden' });
});

test('prepared installation and revision must match even at the current generation, and a save changes both versions', async t => {
  const { stores, actor, request, row, ring } = await fixture(t);
  const { version: expectedVersion } = await request('POST', 200, connect);
  const run = (input: credentials.EngineConnectionRequest) => credentials.engineConnection(stores.config.db, stores, {}, input);
  const pending = run({ kind: 'prepare', actor, expectedVersion });
  assert.ok('prepared' in pending);
  const { prepared } = pending;
  const sealed = await credentials.sealEngineCredential(ring, {
    installationId: prepared.installationId, membershipId: actor.membershipId, engine: 'claude-code',
  }, marker);
  const save = { kind: 'save' as const, actor, expectedVersion, prepared, sealed };
  for (const stale of [{ installationId: 'other' }, { expectedRevision: crypto.randomUUID() }]) {
    assert.ok('error' in run({ ...save, prepared: { ...prepared, ...stale } }));
  }
  for (const reuse of [{ contextId: expectedVersion }, { revision: row()!.revision }]) {
    assert.ok('error' in run({ ...save, sealed: { ...sealed, ...reuse } }));
  }
  assert.ok('status' in run(save));
});

test('an unbound Worker rejects a late member seal and honors its own selector regardless of name', async t => {
  const { stores, actor, ring } = await fixture(t);
  const { generateCredentialKeyring } = await import('../src/slack/credential-keyring.ts');
  const dedicated = generateCredentialKeyring('engine_fixture');
  const current = { CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId };
  const request = { actor, expectedVersion: null };
  const pending = credentials.engineConnection(stores.config.db, stores, current, { kind: 'prepare', ...request });
  assert.ok('prepared' in pending);
  const scope = { installationId: pending.prepared.installationId, membershipId: actor.membershipId, engine: 'claude-code' as const };
  const sealed = await credentials.sealEngineCredential(dedicated, scope, marker);
  const save = { kind: 'save' as const, ...request, prepared: pending.prepared, sealed };
  assert.deepEqual(credentials.engineConnection(stores.config.db, stores, current, save), { error: 'conflict' });
  const own = { CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: dedicated.currentKeyId };
  assert.ok('status' in credentials.engineConnection(stores.config.db, stores, own, save));
});

test('intake seals with the dedicated slot from the request environment', async t => {
  const { request, row, stores, ring } = await fixture(t);
  const { generateCredentialKeyring } = await import('../src/slack/credential-keyring.ts');
  const dedicated = generateCredentialKeyring('engine_fixture');
  await withCloudflareUserAgent(async () => {
    const env = {
      CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
      [workerCredentialKeySlot(ring.currentKeyId)]: ring.keys[ring.currentKeyId],
      CHICKPEA_ENGINE_MEMBER_KEY_ID: dedicated.currentKeyId,
      [workerCredentialKeySlot(dedicated.currentKeyId)]: dedicated.keys[dedicated.currentKeyId],
      TAG_STATE: { getByName: () => ({ async engineConnection(input: credentials.EngineConnectionRequest) {
        return { ok: true, value: credentials.engineConnection(stores.config.db, stores, env, input) };
      } }) },
    };
    await request('POST', 200, connect, {}, env);
    assert.ok(row()?.envelope.keyId === dedicated.currentKeyId);
  });
});
