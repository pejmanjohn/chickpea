import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as next } from 'node:timers/promises';
import { bindTurnPayerEnv } from '../src/config/agent-funding-read.ts';
import { codexConnection, digest } from '../src/config/codex-connection.ts';
import { CODEX_STATE_PREFIX, codexKeys } from '../src/config/engine-credential-keys.ts';
import { openCodexForOutboundOnly } from '../src/config/engine-credential-outbound.ts';
import { authorizeEngineSource, rejectEngineCredential } from '../src/config/engine-source.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { rejectionId } from '../src/sandbox/native/engine-rejection.ts';
import { decryptSlackSecretEnvelope } from '../src/slack/secret-envelope.ts';
import { companion, installationId, memberMode, pair, ring } from './fixtures/codex/member.ts';
import { fixture } from './helpers/engine-occurrence.ts';

const day = 86_400_000;
const margin = 300_000;
const marker = 'fabricated_rotated';
const original = 'fabricated_refresh';
const account = 'fabricated_account';
const expiry = () => Math.floor((Date.now() + 10 * day) / 1000);
function token(id: unknown = account, exp: unknown = expiry()) {
  const payload = { exp, ['https://api.openai.com/auth']: { chatgpt_account_id: id } };
  return 'fabricated.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.unsigned';
}
function good(changes = {}) {
  return Response.json({ access_token: token(), refresh_token: marker, id_token: 'ignored', ...changes });
}
const lost = () => new Response(new ReadableStream({ start(c) { c.error(new Error(marker)); } }));

async function setup(t: TestContext, remaining = day) {
  const f = await fixture(t, true, 'codex');
  const { stores, payer, db } = f;
  const { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: _, ...ordinary } = f.env;
  const env = { ...ordinary, ...memberMode, ...companion };
  t.after(bindTurnPayerEnv(() => env));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const p = await pair(payer, { expiresAt: Date.now() + remaining });
  p.save(stores);
  const key = CODEX_STATE_PREFIX + payer;
  const control = () => JSON.parse(stores.settings.getSetting(key) ?? '{}');
  const actor = { ...stores.identity.getMembership(payer)!, membershipId: payer };
  const status = () => {
    const value = codexConnection(db, stores, env, { kind: 'status', actor });
    assert.ok('status' in value);
    return value.status;
  };
  const [first, second] = codexKeys(payer);
  const row = (refresh = false) => stores.settings.getEncryptedCredentialRevision(refresh ? second : first);
  const calls: Request[] = [];
  const tasks: Promise<void>[] = [];
  const vendor = { reply: async (): Promise<Response> => good() };
  const logs: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => logs.push(args));
  }
  const options = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      calls.push(new Request(input, init));
      return vendor.reply();
    },
    waitUntil(task: Promise<void>) { tasks.push(task); },
  };
  type Subject = typeof f.slack | typeof f.subject;
  async function gate(subject: Subject, claimBy?: number, bindings = env) {
    const value = await authorizeEngineSource(stores, bindings, { ...subject, ...(claimBy && { claimBy }) }, true, options);
    assert.doesNotMatch(JSON.stringify([value, logs, control()]), /fabricated|ignored/);
    assert.ok(!JSON.stringify(value).includes(p.refresh.ciphertext));
    return typeof value === 'object' && value.kind === 'member' && 'expiresAt' in value.member ? value.member : undefined;
  }
  const start = (subject: Subject = f.slack, ms = 15_000) => gate(subject, Date.now() + ms);
  const sent = async (n = 1) => {
    for (let i = 0; i < 1000 && calls.length < n; i++) await next();
    assert.equal(calls.length, n);
  };
  const refresh = async () => {
    const saved = row(true)!;
    return decryptSlackSecretEnvelope(ring, {
      purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId: installationId,
      teamId: payer, deploymentId: saved.contextId, revision: saved.revision, appId: 'codex-refresh',
    }, saved.envelope);
  };
  return { ...f, env, actor, p, row, control, status, vendor, calls, tasks, start, gate, sent, refresh, key };
}

test('one state transaction above a day, no key, write, timer or I/O even on a claim', async t => {
  const f = await setup(t, day + 1);
  const hosted = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, { installationId });
  let keys = 0;
  Object.defineProperty(f.env, 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE', { get() { keys++; return ''; } });
  const writes = t.mock.method(f.db, 'run');
  const transactions = t.mock.method(f.db, 'transaction');
  const timers = t.mock.method(globalThis, 'setTimeout');
  assert.equal((await f.start())?.revision, f.p.member.revision);
  assert.deepEqual([transactions.mock.callCount(), keys, writes.mock.callCount(), timers.mock.callCount(), f.calls.length], [1, 0, 0, 0, 0]);
  t.mock.timers.tick(1);
  assert.equal((await f.gate(f.slack))?.revision, f.p.member.revision);
  assert.equal(await f.start({ ...f.slack, actorMembershipId: 'other' }), undefined);
  assert.equal(await f.start({ ...f.subject, attemptId: 'other' }), undefined);
  assert.equal(await f.gate(f.slack, Date.now() + 15000,
    hosted), undefined);
  assert.equal(keys + f.calls.length + writes.mock.callCount(), 0);
  await f.start();
  assert.equal(keys, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.control().active.operation, undefined);
});

for (const remaining of [day, day - 1, 0, -day]) test('rotate both rows on the starting claim at ' + remaining, async t => {
  const f = await setup(t, remaining);
  const prior = f.status();
  assert.equal(prior.state, 'connected');
  assert.equal(f.stores.config.turnFunding(f.agent.id).kind, 'engine');
  const before = f.row()!;
  const created = [before.createdAt, f.row(true)!.createdAt];
  const current = await f.start(remaining === day ? f.slack : f.subject);
  assert.equal(f.calls.length, 1);
  assert.ok(current);
  assert.equal(current.contextId, f.p.member.contextId);
  assert.notEqual(current.revision, before.revision);
  assert.equal(current.expiresAt, expiry() * 1000);
  for (const saved of [f.row()!, f.row(true)!]) {
    assert.equal(saved.revision, current.revision);
    assert.equal(saved.contextId, current.contextId);
  }
  assert.deepEqual([f.row()!.createdAt, f.row(true)!.createdAt], created);
  assert.deepEqual(current.envelope, f.row()!.envelope);
  assert.notDeepEqual(f.row(true)!.envelope, f.p.refresh);
  assert.deepEqual(await f.refresh(), { refreshToken: marker, accountId: account, expiresAt: String(current.expiresAt) });
  assert.equal((await openCodexForOutboundOnly(ring, current)).accessToken, token());
  assert.equal(f.control().active.accessProof, digest(current.expiresAt, current.envelope.nonce, current.envelope.ciphertext));
  assert.equal(f.control().active.operation, undefined);
  assert.equal(prior.version, f.status().version);
  if (remaining > 0) {
    t.mock.timers.tick(remaining - 1);
    assert.equal((await openCodexForOutboundOnly(ring, f.p.member)).accessToken, f.p.accessToken);
    t.mock.timers.tick(1);
    await assert.rejects(openCodexForOutboundOnly(ring, f.p.member));
    assert.equal(rejectEngineCredential(f.stores, f.env, f.payer, rejectionId(f.p.member)), false);
    assert.equal(f.status().state, 'connected');
  }
});

test('stock proactive JSON grant, omitted refresh retained, ID and TTL ignored', async t => {
  const f = await setup(t);
  f.vendor.reply = async () => good({ refresh_token: undefined, expires_in: 1 });
  const current = await f.start();
  assert.equal(f.calls.length, 1);
  const request = f.calls[0]!;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://auth.openai.com/oauth/token');
  assert.equal(request.redirect, 'manual');
  assert.deepEqual([...request.headers], [['content-type', 'application/json']]);
  assert.deepEqual(await request.json(), { client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', grant_type: 'refresh_token',
    refresh_reason: 'proactive_expiry', refresh_token: original });
  assert.equal(current?.expiresAt, expiry() * 1000);
  assert.equal((await f.refresh()).refreshToken, original);
  f.vendor.reply = async () => good();
  t.mock.timers.tick(9 * day);
  await f.start();
  assert.equal(f.calls.length, 2);
  assert.equal((await f.refresh()).refreshToken, marker);
});

test('32 Slack and schedule starts share one rotation, only the winner opens refresh', async t => {
  const f = await setup(t);
  const pending = Promise.withResolvers<Response>();
  f.vendor.reply = () => pending.promise;
  let keys = 0;
  Object.defineProperty(f.env, 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE', { get() { keys++; return companion.CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE; } });
  const starts = Array.from({ length: 32 }, (_, i) => f.start(i % 2 ? f.slack : f.subject));
  await f.sent();
  assert.equal(f.status().state, 'connected');
  assert.equal((await f.gate(f.slack))?.revision, f.p.member.revision);
  t.mock.timers.tick(500);
  pending.resolve(good());
  const values = await Promise.all(starts);
  assert.equal(keys, 1);
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.row()!.revision, f.p.member.revision);
  for (const value of values) {
    assert.equal(value?.revision, f.row()!.revision);
    assert.equal(value?.authorizedAt, Date.now());
  }
});

for (const extra of [0, 1]) test('waiter reserves two seconds and checks the five minute margin +' + extra, async t => {
  const f = await setup(t, margin + 13_000 + extra);
  const pending = Promise.withResolvers<Response>();
  f.vendor.reply = () => pending.promise;
  const first = f.start(f.subject, 50_000);
  await f.sent();
  let done = false;
  const waiter = f.start().finally(() => { done = true; });
  await next();
  t.mock.timers.tick(12_999);
  await next();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  assert.equal((await waiter)?.revision, extra ? f.p.member.revision : undefined);
  pending.resolve(good());
  assert.equal((await first)?.revision, f.row()!.revision);
  assert.equal(f.calls.length, 1);
});

for (const [name, reply] of Object.entries({
  network: () => { throw new Error(marker); },
  redirect: () => new Response(null, { status: 307, headers: { location: 'https://example.invalid' } }),
  followed: () => Object.defineProperty(good(), 'redirected', { value: true }),
  busy: () => Response.json({ error: 'invalid_grant' }, { status: 429 }),
  outage: () => Response.json({ error: 'refresh_token_reused' }, { status: 503 }),
  unknown: () => Response.json({ error: marker }, { status: 400 }),
  malformed: () => new Response(marker), oversized: () => new Response(' '.repeat(65536) + JSON.stringify({ access_token: token() })),
  missing: () => good({ access_token: undefined }), account: () => good({ access_token: token(null) }),
  unsafe: () => good({ access_token: token() + '?' }),
  string: () => good({ access_token: token(account, String(expiry())) }),
  past: () => good({ access_token: token(account, expiry() - 864000) }),
  empty: () => good({ refresh_token: '' }), null: () => good({ refresh_token: null }),
})) test('transient ' + name + ' preserves both rows and paces starts for a minute', async t => {
  const f = await setup(t);
  f.vendor.reply = async () => reply();
  const before = [f.row(), f.row(true)];
  assert.equal((await f.start())?.revision, f.p.member.revision);
  assert.equal(f.calls.length, 1);
  assert.deepEqual([f.row(), f.row(true)], before);
  assert.equal(f.control().active.operation, undefined);
  assert.equal(f.status().state, 'connected');
  t.mock.timers.tick(59_999);
  await f.start();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1);
  f.vendor.reply = async () => good();
  assert.notEqual((await f.start())?.revision, f.p.member.revision);
  assert.equal(f.calls.length, 2);
});

for (const remaining of [margin, -1]) test('no fallback after transient at ' + remaining, async t => {
  const f = await setup(t, remaining);
  f.vendor.reply = async () => new Response(null, { status: 500 });
  assert.equal(await f.start(), undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(f.status().state, 'connected');
  assert.equal(await f.start(), undefined);
  assert.equal(f.calls.length, 1);
});

for (const [name, response] of Object.entries({
  unauthorized: () => new Response(marker, { status: 401 }),
  grant: () => Response.json({ error: 'INVALID_GRANT' }, { status: 400 }),
  expired: () => Response.json({ error: { code: 'refresh_token_expired' } }, { status: 400 }),
  reused: () => Response.json({ code: 'refresh_token_reused' }, { status: 400 }),
  invalidated: () => Response.json({ error: 'refresh_token_invalidated' }, { status: 400 }),
  mismatch: () => good({ access_token: token('other_account') }),
})) test('terminal ' + name + ' retires the pair and pending attempt', async t => {
  const f = await setup(t);
  f.vendor.reply = async () => response();
  assert.ok('reservation' in codexConnection(f.db, f.stores, f.env, { kind: 'start', actor: f.actor, expectedVersion: f.status().version }));
  assert.equal(await f.start(), undefined);
  assert.equal(f.calls.length, 1);
  assert.deepEqual([f.row(), f.row(true), f.stores.settings.getSetting(f.key)], [undefined, undefined, undefined]);
  assert.equal(f.status().state, 'disconnected');
  assert.equal(await f.start(), undefined);
  assert.equal(f.calls.length, 1);
});

for (const change of ['reconnect', 'disconnect', 'removal', 'rejection', 'settled', 'new revision']) {
  test('during renewal: ' + change + ' fences the result and rechecks the live turn', async t => {
    const f = await setup(t);
    const pending = Promise.withResolvers<Response>();
    f.vendor.reply = () => pending.promise;
    const start = f.start(f.subject);
    await f.sent();
    if (change === 'reconnect' || change === 'new revision') {
      (await pair(f.payer, { expiresAt: Date.now() + day * 2,
        ...(change === 'new revision' && { generation: f.p.member.contextId }) })).save(f.stores);
    } else if (change === 'disconnect') {
      codexConnection(f.db, f.stores, f.env, { kind: 'disconnect', actor: f.actor, expectedVersion: f.status().version! });
    } else if (change === 'removal') {
      f.stores.identity.updateMembershipAuthority({ membershipId: f.payer, correlationId: 'test',
        reasonCode: 'departure', status: 'removed', authenticationSurface: 'slack_event' });
    } else if (change === 'rejection') {
      assert.ok(rejectEngineCredential(f.stores, f.env, f.payer, rejectionId(f.p.member)));
    } else f.settle();
    const before = f.row();
    pending.resolve(change === 'new revision' ? new Response(null, { status: 401 }) : good());
    const result = await start;
    if (change === 'settled') {
      assert.notEqual(f.row()?.revision, f.p.member.revision);
      assert.equal(result, undefined);
    } else {
      assert.deepEqual(f.row(), before);
      assert.equal(result?.revision, before?.revision);
    }
    assert.equal(f.calls.length, 1);
  });
}

for (const slow of ['headers', 'body']) test('hard 45 second ' + slow + ' limit outlives a Slack gate', async t => {
  const f = await setup(t);
  f.vendor.reply = () => slow === 'headers' ? new Promise(() => {}) : Promise.resolve(new Response(new ReadableStream()));
  const start = f.start();
  await f.sent();
  await next();
  t.mock.timers.tick(13_000);
  assert.equal((await start)?.revision, f.p.member.revision);
  assert.equal(f.tasks.length, 1);
  t.mock.timers.tick(31_999);
  assert.equal(f.calls[0]!.signal.aborted, false);
  t.mock.timers.tick(1);
  await Promise.all(f.tasks);
  assert.equal(f.calls[0]!.signal.aborted, true);
  assert.equal(f.status().state, 'connected');
  f.vendor.reply = async () => good();
  await f.start();
  assert.equal(f.calls.length, 1);
});

for (const resend of ['lost', 'reused', 'success', 'busy']) test('lost body permits only one resend: ' + resend, async t => {
  const f = await setup(t);
  f.vendor.reply = async () => lost();
  await f.start();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(44_999);
  await f.start();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1);
  f.vendor.reply = async () => resend === 'busy' ? new Response(null, { status: 429 }) : resend === 'lost' ? lost() : resend === 'reused' ?
    Response.json({ error: 'refresh_token_reused' }, { status: 400 }) : good();
  await f.start();
  assert.equal(f.calls.length, 2);
  for (const req of f.calls) assert.equal((await req.json()).refresh_token, original);
  t.mock.timers.tick(60_000);
  await f.start();
  assert.equal(f.calls.length, 2);
  assert.equal(f.status().state, resend === 'success' || resend === 'busy' ? 'connected' : 'disconnected');
});

test('crash leaves a deadline, one replacement operation, no late write or third send', async t => {
  const f = await setup(t);
  const pending = Promise.withResolvers<Response>();
  f.vendor.reply = () => pending.promise;
  const first = f.start();
  await f.sent();
  const active = f.control().active;
  assert.equal(active.operation.deadline, Date.now() + 45_000);
  // Advance wall time without delivering callbacks, like a suspended state owner.
  t.mock.timers.setTime(Date.now() + 45_000);
  f.vendor.reply = async () => lost();
  await f.start();
  pending.resolve(good());
  await first;
  t.mock.timers.tick(60_000);
  assert.equal(await f.start(), undefined);
  assert.equal(f.status().state, 'disconnected');
  assert.equal(f.calls.length, 2);
});

test('a failed second write rolls back the access row and leaves recovery fenced', async t => {
  const f = await setup(t);
  f.db.exec("CREATE TRIGGER blocked BEFORE UPDATE ON app_encrypted_credential_revisions WHEN NEW.credential_key GLOB '*.codex-refresh.*' BEGIN SELECT RAISE(IGNORE); END");
  await f.start();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.row()!.envelope, f.p.member.envelope);
  assert.equal(f.status().state, 'connected');
  assert.equal(f.control().active.operation.deadline, Date.now() + 45000);
});

test('no time for a refresh at the gate margin, no authority after a stalled gate', async t => {
  const f = await setup(t);
  assert.equal((await f.start(f.slack, 2000))?.revision, f.p.member.revision);
  assert.equal(f.calls.length, 0);
  f.vendor.reply = async () => {
    t.mock.timers.setTime(Date.now() + 15_000);
    return good();
  };
  assert.equal(await f.start(), undefined);
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.row()?.revision, f.p.member.revision);
});

test('the election rechecks a fresh pair installed while loading the renewal module', async t => {
  const f = await setup(t);
  const fresh = await pair(f.payer, { expiresAt: Date.now() + day + 1 });
  const start = f.start();
  fresh.save(f.stores);
  assert.equal((await start)?.revision, fresh.member.revision);
  assert.equal(f.calls.length, 0);
});

for (const bad of ['generation', 'revision', 'deadline', 'second crash']) {
  test('a stranded operation with ' + bad + ' cannot send', async t => {
    const f = await setup(t);
    const record = f.control();
    const active = record.active;
    active.lastAttempt = Date.now() - 45_000;
    active.operation = { id: crypto.randomUUID(), generation: active.generation, revision: active.revision,
      deadline: Date.now(), resend: bad === 'second crash' };
    if (bad === 'deadline') active.operation.deadline--;
    else if (bad !== 'second crash') active.operation[bad] = crypto.randomUUID();
    f.stores.settings.setSetting(f.key, JSON.stringify(record));
    await f.start();
    assert.equal(f.calls.length, 0);
    assert.equal(!!f.row(), bad !== 'second crash');
  });
}

for (const change of ['generation', 'revision', 'operation', 'selector', 'installation']) {
  test('late terminal response must still match ' + change, async t => {
    const f = await setup(t);
    const pending = Promise.withResolvers<Response>();
    f.vendor.reply = () => pending.promise;
    const start = f.start();
    await f.sent();
    const record = f.control();
    if (change === 'selector') f.env.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_other';
    if (change === 'installation') f.stores.settings.setSetting('slack.gateway.deploymentIdentity.v1',
      JSON.stringify({ version: 1, deploymentId: 'deployment_' + 'z'.repeat(32) }));
    if (change === 'operation') record.active.operation.id = crypto.randomUUID();
    if (change === 'generation' || change === 'revision') {
      const column = change === 'generation' ? 'context_id' : 'revision';
      const value = crypto.randomUUID();
      record.active[change] = value;
      f.db.run('UPDATE app_encrypted_credential_revisions SET ' + column + ' = ? WHERE credential_key IN (?, ?)',
        value, ...codexKeys(f.payer).slice(0, 2));
    }
    f.stores.settings.setSetting(f.key, JSON.stringify(record));
    pending.resolve(new Response(null, { status: 401 }));
    await start;
    assert.deepEqual(f.control(), record);
    assert.ok(f.row() && f.row(true));
    assert.equal(f.calls.length, 1);
  });
}

for (const change of ['expiry mirror', 'settlement', 'delay']) {
  test('before fetch recheck ' + change, async t => {
    const f = await setup(t);
    if (change === 'expiry mirror') {
      const record = f.control();
      record.active.expiresAt--;
      const { nonce, ciphertext } = f.p.member.envelope;
      record.active.accessProof = digest(record.active.expiresAt, nonce, ciphertext);
      f.stores.settings.setSetting(f.key, JSON.stringify(record));
    } else {
      Object.defineProperty(f.env, 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE', { get() {
        if (change === 'settlement') f.settle();
        else t.mock.timers.setTime(Date.now() + 45_000);
        return companion.CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE;
      } });
    }
    await f.start(f.subject, 60_000);
    await Promise.all(f.tasks);
    assert.equal(f.calls.length, 0);
    assert.equal(f.control().active.operation, undefined);
  });
}
