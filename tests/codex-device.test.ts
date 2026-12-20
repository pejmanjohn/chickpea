import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { AuthDeniedError, AuthUnavailableError } from '../src/auth/service.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import type { CodexRequest } from '../src/config/codex-connection.ts';
import { bindTurnPayerEnv, decodeFunding } from '../src/config/agent-funding-read.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { rewrapInstallationCredentials } from '../src/config/hosted-credential-operations.ts';
import { generateCredentialKeyring, workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../src/slack/secret-envelope.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { objectHostFunctions } from '../src/state/object-host.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { QA_TARGETS } from '../src/config/qa-targets.ts';
import { testAdminAuthority } from './helpers/admin-auth.ts';
import { reachable, workerEntries } from './helpers/import-graph.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const path = 'http://localhost/admin/api/me/engine-connections/chatgpt';
const issuer = 'https://auth.openai.com';
const client = 'app_EMoamEEZ73f0CkXaXp7hrann';
const namespace = 'https://api.openai.com/auth';
const account = 'fabricated_account';
const device = { device_auth_id: 'fabricated_device', user_code: 'DISPLAY-ONLY', interval: '2' };
const approved = { authorization_code: 'fabricated_auth', code_verifier: 'fabricated_verifier', code_challenge: 'fabricated_challenge' };
const payload = (claims: object) => 'fabricated.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.unsigned';
const claims = (id: string | null = account) => ({ [namespace]: { chatgpt_account_id: id } });
const access = (id?: string | null) => payload({ ...claims(id), exp: Math.floor(Date.now() / 1000) + 3600 });
const tokens = () => ({ access_token: access(), id_token: payload(claims()), refresh_token: 'fabricated_refresh', expires_in: 600 });
const empty = { state: 'disconnected', version: null, pending: false };
const start = { action: 'start', expectedVersion: null };
type Attempt = { attempt: string; version: string };
const poll = ({ attempt, version }: Attempt) => ({ action: 'poll', attempt, expectedVersion: version });
const cancel = (a: Attempt) => ({ ...poll(a), action: 'cancel' });
const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const hosted = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'install_fixture' });

async function fixture(t: TestContext, defaultGate = false) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const storage = new FakeObjectStorage();
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'test' });
  const { identity, settings } = localGatewayAppStores(stores);
  const owner = (await createSlackOwner(identity)).membership;
  const member = stores.identity.provisionSlackMember({ slackTeamId: 'T12345678', slackUserId: 'U22222222' }).resolution.membership;
  const principal = ({ id, userId, organizationId, role }: typeof member): AuthPrincipal => ({
    membershipId: id, userId, organizationId, role, authenticatorKind: 'better_auth',
    credentialId: 'private-session', machine: false, correlationId: 'request',
  });
  const actor = principal(member);
  const authority = testAdminAuthority('fixture', undefined, identity, actor);
  const ring = generateCredentialKeyring('ordinary');
  const slot = generateCredentialKeyring('engine_fixture');
  const { deploymentId } = stores.identity.ensureSlackCredentialControl({ currentKeyId: ring.currentKeyId });
  const calls: Request[] = [];
  const rpc: string[] = [];
  const logs: string[] = [];
  for (const name of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    t.mock.method(console, name, (...args: unknown[]) => logs.push(inspect(args)));
  }
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  const advance = (ms = 2000) => { now += ms; };
  const env: Record<string, unknown> = {
    CHICKPEA_ENV_TARGET: QA_TARGETS[0],
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
    [workerCredentialKeySlot(ring.currentKeyId)]: ring.keys[ring.currentKeyId],
    CHICKPEA_ENGINE_MEMBER_KEY_ID: slot.currentKeyId,
    [workerCredentialKeySlot(slot.currentKeyId)]: slot.keys[slot.currentKeyId],
    TAG_STATE: { getByName: () => ({ async codexConnection(input: CodexRequest) {
      const { codexConnection } = await import('../src/config/codex-connection.ts');
      let result;
      try {
        result = { ok: true, value: codexConnection(db, stores, env, input) };
      } catch {
        result = { ok: false, error: { code: 'internal', message: 'state failure' } };
      }
      rpc.push(JSON.stringify([input, result]));
      return result;
    } }) },
  };
  const fake = {
    ready: true,
    async code(): Promise<Response> { return Response.json(device); },
    async poll(): Promise<Response> { return Response.json(approved); },
    async exchange(): Promise<Response> { return Response.json(tokens()); },
  };
  const app = createAdminRoutes({
    settings, identity: authority.identity, authService: { async authenticateRequest() {
      if (!actor.credentialId) throw new AuthDeniedError();
      if (actor.credentialId === 'outage') throw new AuthUnavailableError();
      return { ...actor };
    } },
    codexDevice: {
      ...(!defaultGate && { ready: () => fake.ready }),
      async fetch(input, init) {
        const req = new Request(input, init);
        calls.push(req);
        if (req.url.endsWith('/usercode')) return fake.code();
        return req.url.endsWith('/oauth/token') ? fake.exchange() : fake.poll();
      },
    },
  });
  const stateKey = 'engine_subscription_state.codex.' + member.id;
  const raw = () => stores.settings.getSetting(stateKey);
  const control = () => JSON.parse(raw()!);
  const key = (appId: string) => 'engine_subscription.' + appId + '.' + member.id;
  const row = (appId = 'codex') => stores.settings.getEncryptedCredentialRevision(key(appId));
  const open = (appId: string) => {
    const stored = row(appId)!;
    return decryptSlackSecretEnvelope(slot, {
      purpose: 'engine_subscription', deploymentId: stored.contextId, identityClass: 'workspace_installation',
      identityId: deploymentId, appId, teamId: member.id, revision: stored.revision,
    }, stored.envelope);
  };
  const request = async (method: string, status: number, body?: unknown, headers: Record<string, string> = {},
    override: Record<string, unknown> = {}, query = '') => {
    const response = await app.request(path + query, {
      method, headers: { origin: 'http://localhost', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }, { ...env, ...override });
    const text = await response.text();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(text, /fabricated|private-session/);
    if (!(status === 202 && (body as typeof start)?.action === 'start')) assert.ok(!text.includes(device.user_code));
    if (method === 'HEAD') { assert.equal(text, ''); return; }
    if (status >= 400) assert.match(text, /^\{"error":"[a-z_]+"\}$/);
    return JSON.parse(text);
  };
  t.after(() => {
    for (const output of [...logs, ...rpc, raw() ?? '']) assert.doesNotMatch(output, /fabricated|DISPLAY-ONLY|private-session/);
  });
  t.after(() => storage.database.close());
  const begin = async (expectedVersion: string | null = null) => request('POST', 202, { ...start, expectedVersion });
  const finish = async (a: Attempt, status = 200) => { advance(); return request('POST', status, poll(a)); };
  const membership = (status: 'removed' | 'active' | 'suspended') => stores.identity.updateMembershipAuthority({
    membershipId: member.id, correlationId: 'test', reasonCode: 'departure',
    ...(status === 'suspended' ? { status, authenticationSurface: 'slack_event' } as const :
      { actorMembershipId: owner.id, status, authenticationSurface: 'better_auth' } as const),
  });
  return { request, begin, finish, actor, owner: principal(owner), authority, stores, env, fake, calls, advance, control,
    raw, row, key, stateKey, open, deploymentId, db, storage, slot, ring, membership, settings, identity, rpc };
}

test('status, start, poll, cancel and disconnect require the member’s own active browser session', async t => {
  const { request, actor, authority, stores, calls } = await fixture(t);
  const human = { ...actor };
  const a = { attempt: crypto.randomUUID(), version: 'a'.repeat(64) };
  for (const [method, body] of [['GET'], ['HEAD'], ['POST', start], ['POST', poll(a)], ['POST', cancel(a)],
    ['DELETE', { expectedVersion: a.version }]] as const) {
    await request(method, 404, body, {}, hosted);
    await request(method, 403, body, { authorization: '' });
    await request(method, 400, body, {}, {}, '?member=other');
    for (const change of [{ machine: true }, { machine: undefined }, { authenticatorKind: 'personal_token' },
      { membershipId: 'unknown' }, { userId: 'other' }, { organizationId: 'other' }]) {
      Object.assign(actor, human, change);
      await request(method, 403, body);
    }
    Object.assign(actor, human, { credentialId: '' });
    await request(method, 401, body);
    Object.assign(actor, human, { credentialId: 'outage' });
    await request(method, 503, body);
    Object.assign(actor, human);
    if (!body) continue;
    await request(method, 403, body, { origin: 'https://elsewhere.invalid' });
    await request(method, 403, body, { 'sec-fetch-site': 'cross-site' });
    await request(method, 415, body, { 'content-type': 'text/plain' });
    await request(method, 413, ' '.repeat(8193), { 'content-length': '1' });
    for (const bad of ['{', null, [], {}, { ...body, membershipId: 'other' }, { ...body, token: 'fabricated' },
      { ...body, ['__proto__']: true }, { ...body, constructor: 1 }, { ...body, expectedVersion: 42 }]) {
      await request(method, 400, bad);
    }
  }
  for (const bad of [{ ...start, action: 'paste' }, { ...start, attempt: a.attempt }, { ...poll(a), attempt: '' },
    { ...cancel(a), expectedVersion: null }, { ...start, expectedVersion: '' }]) await request('POST', 400, bad);
  await request('DELETE', 400, { expectedVersion: null });
  await request('PUT', 405, start);
  stores.identity.setMembershipAccessOverlay({ ...actor, accessStatus: 'suspended' });
  await request('GET', 403);
  await request('POST', 403, start);
  Object.assign((await authority.identity.getAuthControl())!, { healthGate: 'recovery_only' });
  assert.deepEqual(await request('GET', 404), { error: 'not_found' });
  assert.equal(calls.length, 0);
});

test('handler and state independently forbid hosted, and an old receiver fails closed', async t => {
  const { db, stores, actor, request } = await fixture(t);
  await request('GET', 503, undefined, {}, { TAG_STATE: { getByName: () => ({}) } });
  const { Hono } = await import('hono');
  const { chatgptConnection } = await import('../src/admin/chatgpt-connection.ts');
  const app = new Hono();
  app.get('/', c => chatgptConnection(c, actor));
  assert.equal((await app.request('/?x=1', {}, hosted)).status, 403);
  const { codexConnection } = await import('../src/config/codex-connection.ts');
  assert.deepEqual(codexConnection(db, stores, hosted, { kind: 'status', actor }), { error: 'forbidden' });
});

test('the production default refuses both device operations even with a member selector', async t => {
  const { request, calls } = await fixture(t, true);
  assert.deepEqual(await request('GET', 200), empty);
  await request('HEAD', 200);
  for (const body of [start, poll({ attempt: crypto.randomUUID(), version: 'a'.repeat(64) })]) {
    assert.deepEqual(await request('POST', 503, body), { error: 'unavailable' });
  }
  assert.equal(calls.length, 0);
});

test('wire requests are pinned, pending is sealed, only start reveals the code and the pair shares G and R', async t => {
  const { begin, request, finish, calls, open, row, control, actor, slot, raw, advance } = await fixture(t);
  const a = await begin();
  const now = Date.now();
  assert.deepEqual(a, { ...empty, pending: true, version: digest(null, a.attempt), attempt: a.attempt,
    verificationUri: issuer + '/codex/device', userCode: device.user_code, intervalMs: 2000, nextPollAt: now + 2000, expiresAt: now + 900000 });
  const pending = row('codex-pending')!;
  assert.equal(pending.contextId, a.attempt);
  assert.notEqual(pending.revision, a.attempt);
  assert.equal(pending.envelope.keyId, slot.currentKeyId);
  const fields = await open('codex-pending');
  assert.match(fields.sessionDigest!, /^[a-f0-9]{64}$/);
  assert.deepEqual(fields, { deviceAuthId: device.device_auth_id, userCode: device.user_code, sessionDigest: fields.sessionDigest,
    baseG: 'absent', deadline: String(a.expiresAt), interval: '2000' });
  assert.deepEqual(control(), { version: 1, pending: { attempt: a.attempt, baseG: null, deadline: a.expiresAt,
    interval: 2000, nextPollAt: a.nextPollAt } });
  const waiting = { ...empty, version: a.version, pending: true };
  assert.deepEqual(await request('GET', 200), waiting);
  assert.deepEqual(await request('POST', 202, poll(a)), { ...waiting, nextPollAt: a.nextPollAt, expiresAt: a.expiresAt });
  assert.equal(calls.length, 1);
  const connected = await finish(a);
  const accessRow = row()!;
  const refresh = row('codex-refresh')!;
  const { contextId, revision, createdAt, updatedAt } = accessRow;
  assert.notEqual(contextId, revision);
  assert.equal(refresh.contextId, contextId);
  assert.equal(refresh.revision, revision);
  assert.notEqual(refresh.envelope.nonce, accessRow.envelope.nonce);
  assert.equal(refresh.envelope.keyId, slot.currentKeyId);
  assert.equal(accessRow.envelope.keyId, slot.currentKeyId);
  const expiresAt = Date.now() + 600000;
  assert.deepEqual(control(), { version: 1, active: { generation: contextId, revision, expiresAt, accessProof: digest(expiresAt, accessRow.envelope.nonce, accessRow.envelope.ciphertext) } });
  assert.deepEqual(await open('codex'), { accessToken: access(), accountId: account, expiresAt: String(expiresAt) });
  assert.deepEqual(await open('codex-refresh'), { refreshToken: tokens().refresh_token, accountId: account, expiresAt: String(expiresAt) });
  assert.deepEqual(connected, { state: 'connected', version: digest(contextId, null), pending: false, createdAt, updatedAt });
  assert.deepEqual(await request('GET', 200), connected);
  assert.ok(!row('codex-pending'));
  assert.deepEqual(calls.map(r => [r.method, r.url, r.redirect]), [
    '/api/accounts/deviceauth/usercode', '/api/accounts/deviceauth/token', '/oauth/token',
  ].map(url => ['POST', issuer + url, 'manual']));
  assert.deepEqual(await calls[0]!.json(), { client_id: client });
  assert.deepEqual(await calls[1]!.json(), { device_auth_id: device.device_auth_id, user_code: device.user_code });
  assert.equal(calls[2]!.headers.get('content-type')?.split(';')[0], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await calls[2]!.text())), { grant_type: 'authorization_code',
    client_id: client, code: approved.authorization_code, code_verifier: approved.code_verifier, redirect_uri: issuer + '/deviceauth/callback' });
  assert.ok(!raw()!.includes(actor.credentialId!));
  advance();
  const b = await begin(connected.version);
  assert.equal((await open('codex-pending')).baseG, contextId);
  assert.equal(b.state, 'connected');
  const newer = await finish(b);
  assert.equal(newer.createdAt, createdAt);
  assert.ok(newer.updatedAt > updatedAt);
  assert.notEqual(row()?.revision, revision);
  assert.notEqual(row()?.contextId, contextId);
  await request('DELETE', 409, { expectedVersion: connected.version });
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: newer.version }), empty);
});

test('one start reserves the slot before I/O, another session cannot drive it, a newer start supersedes it', async t => {
  const { request, fake, begin, calls, actor, owner, advance } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.code = async () => { entered.resolve(); await release.promise; return Response.json(device); };
  const first = begin();
  await Promise.race([entered.promise, first]);
  await request('POST', 409, start);
  release.resolve();
  const a = await first;
  assert.equal(calls.length, 1);
  const original = { ...actor };
  actor.credentialId = 'different';
  await request('POST', 403, poll(a));
  await request('POST', 403, cancel(a));
  Object.assign(actor, owner);
  assert.deepEqual(await request('GET', 200), empty);
  await request('POST', 409, poll(a));
  await request('POST', 409, cancel(a));
  await request('DELETE', 409, { expectedVersion: a.version });
  await request('POST', 409, { ...start, expectedVersion: a.version });
  Object.assign(actor, original);
  advance();
  const b = await begin(a.version);
  assert.notEqual(a.attempt, b.attempt);
  await request('POST', 409, poll(a));
  await request('POST', 409, { ...cancel(b), attempt: a.attempt });
  assert.deepEqual(await request('POST', 200, cancel(b)), empty);
});

test('twenty starts with the latest version send one code request until the first poll is due', async t => {
  const { begin, request, calls, advance, fake } = await fixture(t);
  const a = await begin();
  for (let i = 1; i < 20; i++) {
    await request('POST', 409, { ...start, expectedVersion: a.version });
  }
  assert.equal(calls.length, 1);
  advance(a.intervalMs - 1);
  await request('POST', 409, { ...start, expectedVersion: a.version });
  assert.equal(calls.length, 1);
  advance(1);
  fake.poll = async () => new Response(null, { status: 403 });
  await request('POST', 202, poll(a));
  assert.notEqual((await begin(a.version)).attempt, a.attempt);
});

test('only one due poll wins and 403 and 404 wait the interval from receipt', async t => {
  const { begin, advance, request, fake, calls } = await fixture(t);
  const a = await begin();
  for (const status of [403, 404]) {
    advance();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fake.poll = async () => { entered.resolve(); await release.promise; return new Response('fabricated', { status }); };
    const n = calls.length;
    const winner = request('POST', 202, poll(a));
    await Promise.race([entered.promise, winner]);
    await request('POST', 202, poll(a));
    advance(3000);
    await request('POST', 202, poll(a));
    release.resolve();
    const waiting = await winner;
    assert.deepEqual(waiting, { ...empty, pending: true, version: a.version, nextPollAt: Date.now() + 2000, expiresAt: a.expiresAt });
    advance(1999);
    await request('POST', 202, poll(a));
    assert.equal(calls.length, n + 1);
  }
});

for (const change of ['cancel', 'supersede', 'disconnect', 'remove', 'overlay', 'unbound', 'session seal', 'base generation']) {
  test('a late exchange cannot win after ' + change, async t => {
    const { request, begin, finish, fake, membership, row, actor, env, stores, db, key, control, stateKey } = await fixture(t);
    const prior = await finish(await begin());
    const generation = row()!.contextId;
    const a = await begin(prior.version);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fake.exchange = async () => { entered.resolve(); await release.promise; return Response.json(tokens()); };
    const pending = finish(a, ['remove', 'overlay'].includes(change) ? 403 : 409);
    await Promise.race([entered.promise, pending]);
    if (change === 'cancel') await request('POST', 200, cancel(a));
    if (change === 'supersede') await begin(a.version);
    if (change === 'disconnect') await request('DELETE', 200, { expectedVersion: a.version });
    if (change === 'remove') membership('removed');
    if (change === 'overlay') stores.identity.setMembershipAccessOverlay({ ...actor, accessStatus: 'suspended' });
    if (change === 'unbound') delete env.CHICKPEA_ENGINE_MEMBER_KEY_ID;
    if (change === 'session seal') db.run("UPDATE app_encrypted_credential_revisions SET ciphertext = 'changed' WHERE credential_key = ?", key('codex-pending'));
    if (change === 'base generation') {
      const state = control();
      state.pending.baseG = null;
      stores.settings.setSetting(stateKey, JSON.stringify(state));
    }
    release.resolve();
    await pending;
    assert.equal(row()?.contextId, ['remove', 'disconnect'].includes(change) ? undefined : generation);
    if (change === 'supersede') assert.notEqual(control().pending.attempt, a.attempt);
  });
}

test('cancel during poll prevents the exchange itself', async t => {
  const { request, begin, finish, calls, fake } = await fixture(t);
  const a = await begin();
  fake.poll = async () => { await request('POST', 200, cancel(a)); return Response.json(approved); };
  await finish(a, 409);
  assert.equal(calls.length, 2);
});

test('expiry prunes pending on access, with 410 for a matching attempt only', async t => {
  const { request, begin, advance, calls, row } = await fixture(t);
  const a = await begin();
  advance(900000);
  assert.deepEqual(await request('POST', 410, poll(a)), { error: 'authorization_expired' });
  assert.ok(!row('codex-pending'));
  await request('POST', 409, poll(a));
  await begin();
  advance(900000);
  assert.deepEqual(await request('GET', 200), empty);
  assert.ok(!row('codex-pending'));
  assert.equal(calls.length, 2);
});

test('the selector is required on QA, unbinding and closing admission still allow local cleanup', async t => {
  const { request, begin, finish, fake, env, slot, calls } = await fixture(t);
  const connected = await finish(await begin());
  const a = await begin(connected.version);
  delete env.CHICKPEA_ENGINE_MEMBER_KEY_ID;
  await request('POST', 503, poll(a));
  await request('POST', 503, { ...start, expectedVersion: a.version });
  fake.ready = false;
  await request('POST', 200, cancel(a));
  delete env[workerCredentialKeySlot(slot.currentKeyId)];
  const status = await request('GET', 200);
  assert.ok(status.version);
  delete env.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID;
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }), empty);
  assert.equal(calls.length, 4);
});

test('the code endpoint accepts the alias and chooses five seconds for zero or omitted interval', async t => {
  const { begin, request, fake } = await fixture(t);
  for (const interval of [undefined, '0']) {
    fake.code = async () => Response.json({ device_auth_id: device.device_auth_id, usercode: device.user_code, interval });
    const a = await begin();
    assert.equal(a.intervalMs, 5000);
    await request('POST', 200, cancel(a));
  }
});

test('device intervals above sixty seconds fail without storing an attempt', async t => {
  const { request, begin, fake, row, raw } = await fixture(t);
  for (const interval of ['100000', '61']) {
    fake.code = async () => Response.json({ ...device, interval });
    assert.deepEqual(await request('POST', 502, start), { error: 'authorization_failed' });
    assert.ok(!row('codex-pending') && !raw());
  }
  fake.code = async () => Response.json({ ...device, interval: '60' });
  assert.equal((await begin()).nextPollAt, Date.now() + 60000);
});

test('device disabled is terminal, transient and truncated responses and over-limit JSON disclose nothing', async t => {
  const { request, fake, calls } = await fixture(t);
  fake.code = async () => new Response('fabricated', { status: 404 });
  assert.deepEqual(await request('POST', 502, start), { error: 'authorization_failed' });
  fake.code = async () => new Response('fabricated', { status: 503 });
  assert.deepEqual(await request('POST', 503, start), { error: 'unavailable' });
  fake.code = async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('fabricated')); } }));
  await request('POST', 503, start);
  fake.code = async () => Response.json({ ...device, padding: 'x'.repeat(65536) });
  await request('POST', 502, start);
  fake.code = async () => Response.json({ ...device, interval: '-1' });
  await request('POST', 502, start);
  assert.deepEqual(await request('GET', 200), empty);
  assert.equal(calls.length, 5);
});

test('a stalled body is aborted at the deadline and a late success cannot publish', async t => {
  const { request, fake, calls, advance } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let stream!: ReadableStreamDefaultController;
  fake.code = async () => new Response(new ReadableStream({ start(controller) { stream = controller; entered.resolve(); } }));
  const slow = request('POST', 503, start);
  await Promise.race([entered.promise, slow]);
  advance(10000);
  t.mock.timers.tick(10000);
  await slow;
  assert.equal(calls[0]!.signal.aborted, true);
  if (stream.desiredSize !== null) {
    stream.enqueue(new TextEncoder().encode(JSON.stringify(device)));
    stream.close();
  }
  assert.deepEqual(await request('GET', 200), empty);
});

for (const stage of ['code', 'poll', 'exchange'] as const) {
  test('never follow redirects at ' + stage, async t => {
    const { request, begin, finish, fake, calls } = await fixture(t);
    fake[stage] = async () => Response.redirect('https://elsewhere.invalid/');
    const a = stage === 'code' ? undefined : await begin();
    if (a) await finish(a, 502);
    else await request('POST', 502, start);
    assert.equal(calls.length, ['code', 'poll', 'exchange'].indexOf(stage) + 1);
    // A terminal answer at any stage leaves nothing pending.
    assert.deepEqual(await request('GET', 200), empty);
  });
}

for (const failure of [429, 503, 408, 'slow', 'cut off', 'network']) {
  test('the same attempt can finish after a transient poll failure: ' + failure, async t => {
    const { begin, finish, request, calls, advance, fake } = await fixture(t);
    const a = await begin();
    fake.poll = async () => {
      if (typeof failure === 'number') return new Response(null, { status: failure });
      if (failure === 'network') throw new Error('fabricated');
      if (failure === 'cut off') return new Response(new ReadableStream({
        start(controller) { controller.error(new Error('fabricated')); },
      }));
      advance(10000);
      return Response.json(approved);
    };
    assert.deepEqual(await finish(a, 202), { ...empty, version: a.version, pending: true,
      nextPollAt: Date.now() + a.intervalMs, expiresAt: a.expiresAt });
    await request('POST', 202, poll(a));
    assert.equal(calls.length, 2);
    fake.poll = async () => Response.json(approved);
    assert.equal((await finish(a)).state, 'connected');
    assert.equal(calls.length, 4);
  });
}

test('an unavailable exchange consumes the attempt without retry', async t => {
  const { begin, finish, request, calls, fake } = await fixture(t);
  fake.exchange = async () => new Response(null, { status: 503 });
  const a = await begin();
  await finish(a, 503);
  assert.deepEqual(await request('GET', 200), empty);
  await finish(a, 409);
  assert.equal(calls.length, 3);
});

test('lost exchange needs a fresh code, including while the exchange is outstanding', async t => {
  const { begin, finish, request, advance, fake, calls } = await fixture(t);
  const a = await begin();
  fake.exchange = async () => {
    advance(3000);
    await request('POST', 202, poll(a));
    throw new Error('fabricated');
  };
  await finish(a, 503);
  await finish(a, 409);
  assert.equal(calls.length, 3);
  assert.deepEqual(await request('GET', 200), empty);
});

test('no malformed exchange can replace an active pair', async t => {
  const { begin, finish, request, fake, row } = await fixture(t);
  const connected = await finish(await begin());
  const original = row()!;
  for (const change of [
    { id_token: payload(claims('other')) }, { id_token: payload({ email: account }) },
    { access_token: access(null) }, { id_token: undefined }, { refresh_token: undefined }, { refresh_token: '' },
    { access_token: payload(claims()) }, { access_token: payload({ ...claims(), exp: '123' }) },
    { access_token: payload({ ...claims(), exp: String(Math.floor(Date.now() / 1000) + 600) }) },
    { access_token: payload({ ...claims(), exp: 1 }) }, { token_type: 'Basic' },
    { access_token: access().padEnd(8195, 'x') }, { refresh_token: 'x'.repeat(16385) },
    { id_token: payload(claims('x'.repeat(129))), access_token: access('x'.repeat(129)) },
    { id_token: payload(claims('synthetic-account')), access_token: access('synthetic-account') },
  ]) {
    fake.exchange = async () => Response.json({ ...tokens(), ...change });
    assert.deepEqual(await finish(await begin(connected.version), 502), { error: 'authorization_failed' });
    assert.deepEqual(row(), original);
    assert.deepEqual(await request('GET', 200), connected);
  }
});

test('a failed second write rolls back the first, including replacement', async t => {
  const { begin, finish, db, row, request } = await fixture(t);
  for (const version of [null, 'replacement']) {
    const current = version ? await finish(await begin()) : empty;
    const before = [row(), row('codex-refresh')];
    const a = await begin(current.version);
    db.exec("CREATE TRIGGER fail_refresh BEFORE INSERT ON app_encrypted_credential_revisions WHEN NEW.credential_key GLOB 'engine_subscription.codex-refresh.*' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    await finish(a, 503);
    db.exec('DROP TRIGGER fail_refresh');
    assert.deepEqual([row(), row('codex-refresh')], before);
    assert.equal(row('codex-pending'), undefined);
    assert.deepEqual(await request('GET', 200), current);
  }
});

test('a pair sealed under different keys does not read as connected', async t => {
  const { request, begin, finish, row, open, ring, deploymentId, actor, stores } = await fixture(t);
  const connected = await finish(await begin());
  const refresh = row('codex-refresh')!;
  const envelope = await encryptSlackSecretEnvelope(ring, {
    purpose: 'engine_subscription', deploymentId: refresh.contextId, identityClass: 'workspace_installation',
    identityId: deploymentId, appId: 'codex-refresh', teamId: actor.membershipId, revision: refresh.revision,
  }, await open('codex-refresh'));
  assert.ok(stores.settings.replaceEncryptedCredentialRevision({ ...refresh, expectedRevision: refresh.revision, envelope }));
  const status = await request('GET', 200);
  assert.equal(status.state, 'disconnected');
  assert.notEqual(status.version, connected.version);
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }), empty);
});

test('damaged rows remain deletable by an opaque comparison without a keyring', async t => {
  const { begin, finish, db, row, key, request, raw, stateKey, stores } = await fixture(t);
  for (const damage of ['partial', 'revision', 'context_id', 'key_id', 'ciphertext', 'control']) {
    const connected = await finish(await begin());
    if (damage === 'partial') db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key = ?', key('codex-refresh'));
    else if (damage === 'control') stores.settings.setSetting(stateKey, '{');
    else db.run("UPDATE app_encrypted_credential_revisions SET " + damage + " = '' WHERE credential_key = ?", key('codex'));
    const status = await request('GET', 200);
    assert.equal(status.state, 'disconnected');
    assert.match(status.version, /^[a-f0-9]{64}$/);
    assert.notEqual(status.version, connected.version);
    await request('DELETE', 409, { expectedVersion: connected.version });
    assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }, {}, { CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: undefined }), empty);
    assert.ok(!row() && !row('codex-refresh') && !raw());
  }
});

test('old-generation revision changes do not defeat replacement, but version comparisons fence stale edits', async t => {
  const { begin, finish, fake, control, db, stores, stateKey, key, row } = await fixture(t);
  const first = await finish(await begin());
  const a = await begin(first.version);
  fake.exchange = async () => {
    const state = control();
    const revision = crypto.randomUUID();
    state.active.revision = revision;
    for (const family of ['codex', 'codex-refresh']) {
      db.run('UPDATE app_encrypted_credential_revisions SET revision = ? WHERE credential_key = ?', revision, key(family));
    }
    stores.settings.setSetting(stateKey, JSON.stringify(state));
    return Response.json(tokens());
  };
  await finish(a);
  assert.notEqual(row()?.contextId, a.attempt);
});

function fundingReader(t: TestContext, db: DoSqlStateDb, actor: AuthPrincipal) {
  t.after(bindTurnPayerEnv(() => ({
    CHICKPEA_ENV_TARGET: QA_TARGETS[0], CHICKPEA_ENV_CLAIM_NONCE: 'fixture', CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
  })));
  const incarnation = 'agent_' + 'a'.repeat(32);
  return () => decodeFunding(db, { agent_id: 'test', agent_kind: 'user', revision: 1, agent_revision: 1,
    credential_incarnation: incarnation, funding_incarnation: incarnation, creator_membership_id: actor.membershipId,
    owner_membership_id: actor.membershipId, engine_id: 'codex', model_pin: 'openai/gpt-6.1-terra', created_at: 1, updated_at: 1 }, '').kind;
}

test('operator funding is unavailable for real pending, complete and partial rows', async t => {
  const { begin, finish, actor, db, key, request, stores, stateKey } = await fixture(t);
  const read = fundingReader(t, db, actor);
  assert.equal(read(), 'engine');
  stores.settings.setSetting(stateKey, '{}');
  assert.equal(read(), 'unavailable', 'control alone reserves the owner while a device code is being requested');
  stores.settings.deleteSetting(stateKey);
  const a = await begin();
  assert.equal(read(), 'unavailable');
  await finish(a);
  assert.equal(read(), 'unavailable');
  db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key = ?', key('codex'));
  assert.equal(read(), 'unavailable');
  await request('DELETE', 200, { expectedVersion: (await request('GET', 200)).version });
  assert.equal(read(), 'engine');
});

for (const departure of ['removed', 'suspended', 'older build'] as const) {
  test('membership transaction clears the pair, pending and control on ' + departure, async t => {
    const { db, actor, membership, row, raw, key, stateKey, stores } = await fixture(t);
    const keys = ['codex', 'codex-refresh', 'codex-pending'];
    for (const family of keys) db.run("INSERT INTO app_encrypted_credential_revisions VALUES (?, '', '', 0, '', '', '', '', 0, 0)", key(family));
    stores.settings.setSetting(stateKey, '{}');
    if (departure === 'older build') {
      db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", actor.membershipId);
      membership('active');
    } else {
      db.exec("CREATE TRIGGER fail_control BEFORE DELETE ON app_settings BEGIN SELECT RAISE(ABORT, 'blocked'); END");
      assert.throws(() => membership(departure), /blocked/);
      assert.ok(keys.every(k => row(k)));
      db.exec('DROP TRIGGER fail_control');
      membership(departure);
    }
    assert.ok(!raw() && keys.every(k => !row(k)));
  });
}

test('both exports exclude the control namespace and all three seals, rotation retains their census', async t => {
  const { storage, stores, begin, finish, row, stateKey, slot, ring, settings, identity } = await fixture(t);
  await begin((await finish(await begin())).version);
  const rows = [row()!, row('codex-refresh')!, row('codex-pending')!];
  const result = await rewrapInstallationCredentials(hosted, { settings, identity, expectedCurrentKeyId: ring.currentKeyId,
    keyring: { ...ring, keys: { ...ring.keys, ...slot.keys } } });
  assert.equal(result.done, false);
  assert.deepEqual(result.census.encryptedSettings.engine_subscription, { [slot.currentKeyId]: 3 });
  assert.deepEqual([row(), row('codex-refresh'), row('codex-pending')], rows);
  stores.settings.setSetting('engine_subscription_state.other', 'private-control');
  const host = objectHostFunctions({ env: hosted, storage });
  for (const mode of ['portable', 'full'] as const) {
    let cursor: string | null = null;
    let lines = '';
    do {
      const page = await host.chickpeaHostExportPage({ installationId: 'install_fixture', mode, cursor, maxBytes: 4096 });
      lines += page.lines;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(lines.length);
    for (const value of [stateKey, 'private-control', ...rows.flatMap(r => [r.key, r.envelope.ciphertext])]) assert.ok(!lines.includes(value));
  }
});

test('the device handler and protocol are reachable only on demand', () => {
  const startup = reachable(workerEntries(), false);
  const all = reachable(workerEntries(), true);
  for (const file of ['src/admin/chatgpt-connection.ts', 'src/config/codex-protocol.ts', 'src/config/codex-connection.ts', 'src/config/codex-renewal.ts']) {
    assert.ok(all.has(file));
    assert.ok(!startup.has(file));
  }
});

test('the funding inventory covers every credential written during connect and replacement', async t => {
  const { begin, finish, actor, db, key, stores, stateKey } = await fixture(t);
  const a = await begin();
  await begin((await finish(a)).version);
  const entries = stores.settings.listEncryptedCredentialRevisions('engine_subscription.');
  const { codexKeys } = await import('../src/config/engine-credential-keys.ts');
  assert.deepEqual(entries.map(row => row.key).sort(), [...codexKeys(actor.membershipId)].sort());
  assert.deepEqual(entries.map(row => row.key).sort(), ['codex', 'codex-refresh', 'codex-pending'].map(key).sort());
  assert.equal(db.all('SELECT * FROM app_encrypted_credential_revisions').length, entries.length);
  stores.settings.deleteSetting(stateKey);
  const read = fundingReader(t, db, actor);
  for (const row of entries) {
    db.run('DELETE FROM app_encrypted_credential_revisions');
    assert.equal(read(), 'engine');
    stores.settings.replaceEncryptedCredentialRevision({ ...row, expectedRevision: null });
    assert.equal(read(), 'unavailable');
  }
});

test('a failed control write rolls back both seals, including an ignored SQLite write', async t => {
  const { db, row, begin, finish, request, stateKey } = await fixture(t);
  const a = await begin();
  db.exec(`CREATE TRIGGER ignore_active BEFORE UPDATE ON app_settings
    WHEN NEW.key = '${stateKey}' AND instr(NEW.value, '"active"') > 0 BEGIN SELECT RAISE(IGNORE); END`);
  await finish(a, 503);
  assert.ok(!row() && !row('codex-refresh') && !row('codex-pending'));
  assert.deepEqual(await request('GET', 200), empty);
});

test('a changed active selector gives a disconnected status with a local recovery version', async t => {
  const { begin, finish, env, request } = await fixture(t);
  const connected = await finish(await begin());
  env.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_other';
  const status = await request('GET', 200);
  assert.equal(status.state, 'disconnected');
  assert.ok(status.version);
  assert.notEqual(status.version, connected.version);
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }), empty);
});

test('a status projection cannot forward extra RPC fields to the browser', async t => {
  const { request } = await fixture(t);
  const env = { TAG_STATE: { getByName: () => ({ async codexConnection() {
    return { ok: true, value: { status: { ...empty, ...tokens(), ...device } } };
  } }) } };
  assert.deepEqual(await request('GET', 200, undefined, {}, env), empty);
});

test('a superseded code response cannot publish over the winning reservation', async t => {
  const { request, begin, fake, row, advance } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.code = async () => { entered.resolve(); await release.promise; return Response.json(device); };
  const late = request('POST', 409, start);
  await Promise.race([entered.promise, late]);
  const current = await request('GET', 200);
  fake.code = async () => Response.json(device);
  await request('POST', 409, { ...start, expectedVersion: current.version });
  advance(5000);
  const winner = await begin(current.version);
  release.resolve();
  await late;
  assert.equal(row('codex-pending')?.contextId, winner.attempt);
});

test('a valid-looking changed pending seal is rejected after the session has been checked', async t => {
  const { begin, finish, fake, db, key, row } = await fixture(t);
  const a = await begin();
  fake.exchange = async () => {
    db.run('UPDATE app_encrypted_credential_revisions SET nonce = ? WHERE credential_key = ?',
      'changed'.padEnd(16, 'x'), key('codex-pending'));
    return Response.json(tokens());
  };
  await finish(a, 409);
  assert.ok(!row());
});

test('a missing pending row after publication can only be recovered with a local delete', async t => {
  const { request, begin, db, key } = await fixture(t);
  const a = await begin();
  db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key = ?', key('codex-pending'));
  const status = await request('GET', 200);
  assert.equal(status.pending, false);
  assert.notEqual(status.version, a.version);
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }), empty);
});

test('expired exchange results are refused and pruned on receipt', async t => {
  const { begin, request, fake, advance, row } = await fixture(t);
  const a = await begin();
  advance(899999);
  fake.exchange = async () => { advance(1); return Response.json(tokens()); };
  assert.deepEqual(await request('POST', 410, poll(a)), { error: 'authorization_expired' });
  assert.ok(!row() && !row('codex-pending'));
});

test('ambiguous aliases and non-string vendor fields do not become a pending attempt', async t => {
  const { request, fake } = await fixture(t);
  for (const change of [{ usercode: 'other' }, { user_code: '' }, { device_auth_id: 4 }, { interval: 3 }]) {
    fake.code = async () => Response.json({ ...device, ...change });
    await request('POST', 502, start);
    assert.deepEqual(await request('GET', 200), empty);
  }
});

test('a missing key fails before reservation and a missing member selector fails independently in state', async t => {
  const { request, env, slot, calls, actor, db, stores } = await fixture(t);
  delete env[workerCredentialKeySlot(slot.currentKeyId)];
  await request('POST', 503, start);
  delete env.CHICKPEA_ENGINE_MEMBER_KEY_ID;
  const { codexConnection } = await import('../src/config/codex-connection.ts');
  assert.deepEqual(codexConnection(db, stores, env, { actor, kind: 'start', expectedVersion: null }), { error: 'unavailable' });
  assert.deepEqual(await request('GET', 200), empty);
  assert.equal(calls.length, 0);
});

test('a selector change during the code request releases only that reservation', async t => {
  const { request, fake, env } = await fixture(t);
  fake.code = async () => {
    env.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_replacement';
    return Response.json(device);
  };
  await request('POST', 409, start);
  assert.deepEqual(await request('GET', 200), empty);
});

test('the issuer lifetime can shorten but never extend access expiry', async t => {
  const { begin, finish, control, fake } = await fixture(t);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  fake.exchange = async () => Response.json({ ...tokens(), expires_in: 7200 });
  const first = await finish(await begin());
  assert.equal(control().active.expiresAt, (exp + 2) * 1000);
  fake.exchange = async () => Response.json({ ...tokens(), expires_in: undefined });
  await finish(await begin(first.version));
  assert.equal(control().active.expiresAt, (exp + 4) * 1000);
});

test('a stale installation cannot publish an exchange and a new deployment cannot open the pending row', async t => {
  const { begin, finish, stores, row, fake, request } = await fixture(t);
  const a = await begin();
  fake.exchange = async () => {
    const deploymentId = 'deployment_' + 'b'.repeat(32);
    stores.settings.setSetting('slack.gateway.deploymentIdentity.v1', JSON.stringify({ version: 1, deploymentId }));
    return Response.json(tokens());
  };
  await finish(a, 409);
  assert.ok(!row());
  await request('POST', 503, cancel(a));
  await request('DELETE', 200, { expectedVersion: a.version });
});

test('two outstanding starts at the same instant cannot publish each other’s device reply', async t => {
  const { request, begin, fake, row } = await fixture(t);
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();
  fake.code = async () => { firstEntered.resolve(); await firstRelease.promise; return Response.json(device); };
  const first = request('POST', 409, start);
  await Promise.race([firstEntered.promise, first]);
  const current = await request('GET', 200);
  fake.code = async () => { secondEntered.resolve(); await secondRelease.promise; return Response.json(device); };
  await request('DELETE', 200, { expectedVersion: current.version });
  const second = begin();
  await Promise.race([secondEntered.promise, second]);
  firstRelease.resolve();
  await first;
  assert.ok(!row('codex-pending'));
  secondRelease.resolve();
  assert.equal((await second).attempt, row('codex-pending')!.contextId);
});

for (const field of ['deadline', 'interval', 'baseG']) {
  test('a plain record differing from the sealed ' + field + ' cannot send a poll', async t => {
    const { request, begin, finish, control, stores, stateKey, db, key, calls } = await fixture(t);
    const a = await begin((await finish(await begin())).version);
    const state = control();
    if (field === 'baseG') {
      // Keep the plain record internally consistent so only the seal reveals the mismatch.
      delete state.active;
      state.pending.baseG = null;
      db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key IN (?, ?)', key('codex'), key('codex-refresh'));
    } else {
      state.pending[field] += field === 'deadline' ? 3600000 : 1000;
    }
    stores.settings.setSetting(stateKey, JSON.stringify(state));
    const { version, pending } = await request('GET', 200);
    assert.equal(pending, true);
    const before = calls.length;
    await finish({ attempt: a.attempt, version }, 503);
    assert.equal(calls.length, before);
  });
}

test('mismatched base generation is damaged even before a poll opens the sealed session', async t => {
  const { request, begin, finish, control, stores, stateKey } = await fixture(t);
  const a = await begin((await finish(await begin())).version);
  const state = control();
  state.pending.baseG = null;
  stores.settings.setSetting(stateKey, JSON.stringify(state));
  const status = await request('GET', 200);
  assert.equal(status.state, 'disconnected');
  assert.notEqual(status.version, a.version);
  assert.deepEqual(await request('DELETE', 200, { expectedVersion: status.version }), empty);
});

test('losing the selector after approval prevents even the first exchange request', async t => {
  const { begin, finish, env, calls, fake } = await fixture(t);
  fake.poll = async () => { delete env.CHICKPEA_ENGINE_MEMBER_KEY_ID; return Response.json(approved); };
  await finish(await begin(), 409);
  assert.equal(calls.length, 2);
});

test('a delayed poll response cannot reopen an attempt already exchanging', async t => {
  const { begin, advance, actor, stores, db, env, control } = await fixture(t);
  const { codexConnection } = await import('../src/config/codex-connection.ts');
  const a = await begin();
  const run = (input: CodexRequest) => codexConnection(db, stores, env, input);
  const inspected = run({ actor, kind: 'inspect', attempt: a.attempt, expectedVersion: a.version });
  assert.ok('checked' in inspected);
  const { checked } = inspected;
  advance();
  const first = run({ actor, kind: 'poll', checked });
  assert.ok('proceed' in first);
  const oldTime = control().pending.nextPollAt;
  advance(10000);
  const second = run({ actor, kind: 'poll', checked });
  assert.ok('proceed' in second);
  assert.deepEqual(run({ actor, kind: 'exchange', checked, nextPollAt: control().pending.nextPollAt }), { exchange: true });
  for (const kind of ['wait', 'exchange'] as const) {
    assert.deepEqual(run({ actor, kind, checked, nextPollAt: oldTime }), { error: 'conflict' });
  }
  advance(30000);
  assert.ok('waiting' in run({ actor, kind: 'poll', checked }));
});

test('production start and poll require current standalone member capability and a loadable selector', async t => {
  const { env, request, actor, advance, calls, begin } = await fixture(t, true);
  const routes = JSON.stringify([{ engine: 'codex', ownerMembershipId: actor.membershipId, agentId: 'reader' }]);
  let ready: unknown = true;
  Object.assign(env, { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: routes,
    ENGINE: { idFromName: String, get: () => ({ async codexMemberReady() { return ready; } }) } });
  for (const bad of [{ CHICKPEA_ENGINE_MEMBER_KEY_ID: undefined }, { CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: undefined },
    { CHICKPEA_NATIVE_ENGINES: '[]' }, { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on' },
    { CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on' }, { ENGINE: { idFromName: String, get: () => ({}) } }]) {
    await request('POST', 503, start, {}, bad);
  }
  ready = 'true';
  await request('POST', 503, start);
  assert.equal(calls.length, 0);
  ready = true;
  const attempt = await begin();
  advance();
  ready = false;
  await request('POST', 503, poll(attempt));
  assert.equal(calls.length, 1);
  ready = true;
  await request('POST', 200, poll(attempt));
  assert.equal(calls.length, 3);
});

test('expired access stays connected on status for renewal at the next start', async t => {
  const f = await fixture(t);
  const prior = await f.finish(await f.begin());
  f.advance(600_000);
  assert.deepEqual(await f.request('GET', 200), prior);
  assert.ok(f.row() && f.row('codex-refresh') && f.raw());
  await f.begin(prior.version);
});

test('extending the plain mirror cannot extend status beyond the sealed lifetime', async t => {
  const f = await fixture(t);
  await f.finish(await f.begin());
  const state = f.control();
  state.active.expiresAt += 60_000;
  f.stores.settings.setSetting(f.stateKey, JSON.stringify(state));
  f.advance(600_000);
  assert.equal((await f.request('GET', 200)).state, 'disconnected');
});
