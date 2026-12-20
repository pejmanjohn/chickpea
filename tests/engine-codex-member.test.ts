import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { bindTurnPayerEnv, codexAvailable } from '../src/config/agent-funding-read.ts';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { authorizeEgress } from '../src/sandbox/native/engine-grant.ts';
import { codexOperatorMode } from './fixtures/engine-binding.ts';
import { authorizeEngineSource, rejectEngineCredential } from '../src/config/engine-source.ts';
import { codexConnection, digest } from '../src/config/codex-connection.ts';
import { CODEX_STATE_PREFIX, codexKeys } from '../src/config/engine-credential-keys.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { joinThinkingBudget, splitThinkingBudget } from '../src/sandbox/native/engine-link-budget.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { rejectionId } from '../src/sandbox/native/engine-rejection.ts';
import type { EngineLinkCall, EngineMember } from '../src/sandbox/native/engine-contract.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { base, binding, defaultBody, endpoint, headers } from './fixtures/codex/request.ts';
import { companion, memberMode, pair } from './fixtures/codex/member.ts';
import { fixture } from './helpers/engine-occurrence.ts';

const command = { ...startCommand, turn: { ...startCommand.turn, reads: binding.tools } };
const codex = { ...turn, engine: 'codex' as const, apiModel: binding.model };
type Pair = Awaited<ReturnType<typeof pair>>;
async function runtime(t: TestContext, source?: Pair) {
  const p = source ?? await pair(turn.ownerMembershipId);
  const { member, refresh, accessToken, accountId } = p;
  const r = setup(t);
  const ref = { ...codex, ownerMembershipId: member.scope.membershipId };
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model, fundingId: ref.ownerMembershipId };
  const seen = { operator: 0, opens: 0, sends: [] as string[], valid: true, status: 200, limit: false, atOpen: () => {} };
  const logs: string[] = [];
  for (const method of ['warn', 'error', 'info', 'log'] as const) t.mock.method(console, method, (...args: unknown[]) => logs.push(JSON.stringify(args)));
  const send = engineOutbound({ now: Date.now, async fetch(input, init) {
    const request = new Request(input, init);
    seen.sends.push(request.method);
    seen.valid &&= request.headers.get('authorization') === 'Bearer ' + accessToken &&
      request.headers.get('chatgpt-account-id') === accountId && r.storage.synced &&
      (request.method === 'GET' || !!r.grant()?.spent);
    if (seen.status !== 200) return Response.json({ error: { type: seen.limit ? 'usage_limit_reached' : 'unknown', message: accessToken } }, { status: seen.status });
    if (request.method === 'GET') return Response.json({ models: [{ slug: binding.model }] });
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'resp', status: 'completed',
      usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 15 } } }) + '\n\n');
  } });
  const transport = { engineEgress: r.egress };
  const env = {
    ENGINE: { idFromString: String, get: () => transport },
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(r.deps.until),
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: companion.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID,
    get CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE() {
      seen.opens++;
      const grant = r.grant();
      seen.valid &&= r.storage.synced && !!(grant?.spent || grant?.modelsRead);
      seen.atOpen();
      return companion.CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE;
    },
  };
  async function request(list = false, signal = new AbortController().signal) {
    const placeholder = r.container.launches.at(-1)!.placeholder;
    const model = r.grant()?.turn.apiModel ?? binding.model;
    const body = JSON.parse(JSON.stringify(defaultBody).replaceAll(binding.model, model));
    const response = await send(new Request(list ? base + 'codex/models?client_version=0.179.0' : endpoint, {
      ...(!list ? { method: 'POST', body: JSON.stringify(body) } : {}), signal,
      headers: { ...headers, authorization: 'Bearer ' + placeholder },
    }), env, { containerId: 'a'.repeat(64), engine: 'codex' });
    logs.push(await response.text());
    return response.status;
  }
  const claim = (m = member, next = job, replaces?: string) => ({ op: 'claim' as const, deploymentId: m.scope.installationId,
    turn: ref, member: m, request: { job: next, command }, ...(replaces ? { replaces } : {}) });
  const permit = (seq: number, m = member, next = job) => r.link({ op: 'exchange', deploymentId: m.scope.installationId,
    member: { ...m, expectedRevision: member.revision }, request: { job: next, command: { kind: 'permit', seq } } });
  async function launch(m = member, next = job, replaces?: string) {
    const result = await r.link(claim(m, next, replaces));
    assert.ok(result.ok && result.member === true && !result.codexOperator, 'Codex member claim');
    const activated = await permit(1, m, next);
    assert.ok(activated.ok && activated.member === true && !activated.codexOperator, 'Codex member permit');
  }
  t.after(() => {
    const output = JSON.stringify([logs, r.container.calls, r.container.inputs, r.container.launches]);
    for (const marker of [accessToken, accountId, member.contextId, member.revision, member.envelope.ciphertext, refresh.ciphertext]) {
      assert.ok(!output.includes(marker), 'secret in CLI, response or log');
    }
    assert.ok(!JSON.stringify([r.storage.value]).includes(refresh.ciphertext));
    assert.equal(seen.operator, 0);
    assert.ok(seen.valid);
  });
  return { ...r, env, transport, member, seen, request, claim, permit, launch, ref, job };
}

test('Codex uses one synced member spend each for reply, tool and replacement summary', async t => {
  const r = await runtime(t);
  await r.launch();
  assert.equal(await r.request(), 200);
  assert.equal(await r.request(), 520);
  await r.progress(r.job, { kind: 'result', seq: 2, output: 'ok' });
  assert.ok((await r.permit(3)).ok);
  assert.equal(await r.request(), 200);
  await r.progress(r.job, { kind: 'stop' });
  await r.progress(r.job, { kind: 'erase' });
  const summary = { ...r.job, submissionId: crypto.randomUUID() };
  await r.launch(r.member, summary, r.job.submissionId);
  assert.equal(await r.request(), 200);
  assert.equal(r.grant()?.spent, 3);
  assert.equal(r.seen.opens, 3);
  assert.deepEqual(r.seen.sends, ['POST', 'POST', 'POST']);
  await r.progress(summary, { kind: 'stop' });
  assert.ok(!JSON.stringify(r.storage.value).includes(r.member.envelope.ciphertext));
});

for (const status of [200, 401, 403, 429]) test('Codex reserves one list under open credit without model usage, status ' + status, async t => {
  const r = await runtime(t);
  await r.launch();
  r.seen.status = status;
  const check = await r.egress({ op: 'check', placeholder: r.grant()!.placeholder, acceptsCodexMember: true });
  assert.ok(check.allow && check.requiresMember && !check.member);
  assert.deepEqual((await Promise.all([r.request(true), r.request(true)])).sort(), [status, 404].sort());
  assert.equal(r.grant()?.spent, 0);
  assert.ok(!r.grant()?.report);
  assert.equal(await r.request(true), 404);
  if (status !== 200) {
    assert.equal(r.grant()?.listRejected, status === 401 ? rejectionId(r.member) : undefined);
    assert.deepEqual(r.seen.sends, ['GET']);
    assert.equal(r.seen.opens, 1);
    return;
  }
  assert.equal(await r.request(), status);
  if (status === 200) {
    await r.progress(r.job, { kind: 'result', seq: 2, output: 'ok' });
    assert.ok((await r.permit(3)).ok);
    assert.equal(await r.request(true), 404);
  }
  assert.deepEqual(r.seen.sends, ['GET', 'POST']);
  assert.equal(r.seen.opens, 2);
});

test('list after spend stays local even after eviction', async t => {
  const r = await runtime(t);
  await r.launch();
  assert.equal(await r.request(), 200);
  assert.equal(await r.request(true), 404);
  r.restart();
  assert.equal(await r.request(true), 404);
  assert.equal(r.seen.opens, 1);
});

for (const reason of ['installation', 'owner', 'tampered', 'ring', 'mixed', 'permit', 'token', 'abort', 'account', 'unsafe', 'mirror', 'hosted']) {
  test('Codex sends nothing on ' + reason, async t => {
    const r = await runtime(t, await pair(turn.ownerMembershipId, {
      ...(reason === 'account' ? { tokenAccount: 'other' } : {}),
      ...(reason === 'unsafe' ? { token: 'fabricated invalid' } : {}),
    }));
    const m = structuredClone(r.member);
    if (reason === 'owner') m.scope.membershipId = 'other';
    if (reason === 'installation') m.scope.installationId = 'other';
    if (reason === 'tampered') m.envelope.ciphertext = (m.envelope.ciphertext[0] === 'A' ? 'B' : 'A') + m.envelope.ciphertext.slice(1);
    if (reason === 'mirror') m.expiresAt++;
    if (reason === 'owner') {
      assert.ok(!(await r.link(r.claim(m))).ok);
      await r.launch();
      const host = engineHost(undefined, 'one');
      assert.ok(host.authorizeSource!(r.member) && !host.authorizeSource!(m));
      return;
    }
    await r.launch(m);
    if (reason === 'ring') Reflect.deleteProperty(r.env, 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE');
    if (reason === 'mixed') Object.defineProperty(r.env, 'NATIVE_ENGINE_CODEX_AUTH', { get() { r.seen.operator++; throw new Error(); } });
    if (reason === 'permit') r.clock.now += 15_000;
    if (reason === 'hosted') r.env.CHICKPEA_TENANCY = 'installation';
    const controller = new AbortController();
    if (reason === 'abort') r.seen.atOpen = () => controller.abort();
    if (reason === 'token') r.seen.atOpen = () => { t.mock.method(Date, 'now', () => m.expiresAt); };
    assert.equal(await r.request(false, controller.signal), 520);
    assert.equal(r.seen.sends.length, 0);
    assert.equal(r.grant()?.spent, ['permit', 'hosted'].includes(reason) ? 0 : 1);
    if (reason === 'token') assert.equal(r.grant()?.report?.refusal?.kind, 'rejected');
  });
}

async function state(t: TestContext) {
  const f = await fixture(t, true, 'codex');
  const { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: _, ...standalone } = f.env;
  const env = { ...standalone, ...memberMode };
  t.after(bindTurnPayerEnv(() => env));
  const p = await pair(f.payer);
  p.save(f.stores);
  const check = (subject: typeof f.slack | typeof f.subject = f.slack) => authorizeEngineSource(f.stores, env, subject);
  const reject = (m: EngineMember) => rejectEngineCredential(f.stores, env, f.payer, rejectionId(m));
  const funding = () => f.stores.config.turnFunding(f.agent.id).kind;
  const actor = { ...f.stores.identity.getMembership(f.payer)!, membershipId: f.payer };
  return { ...f, env, p, check, reject, funding, actor };
}

test('independent Slack and scheduled turns pin the paying creator and reject stale revisions and reconnects', async t => {
  const f = await state(t);
  assert.equal(f.funding(), 'engine');
  const a = engineHost(undefined, 'a');
  const b = engineHost(undefined, 'b');
  const one = f.check(), two = f.check(f.subject);
  assert.ok(typeof one === 'object' && typeof two === 'object');
  assert.deepEqual(one.member.envelope, f.p.member.envelope);
  assert.ok(!JSON.stringify([one, two]).includes(f.p.refresh.ciphertext));
  assert.ok(a.authorizeSource!(one.member) && b.authorizeSource!(two.member));
  assert.notEqual(f.check({ ...f.slack, actorMembershipId: 'other' }), 'allowed');
  assert.equal(typeof f.check({ ...f.slack, actorMembershipId: 'other' }), 'string');
  const updated = await pair(f.payer, { generation: f.p.member.contextId });
  updated.save(f.stores);
  assert.ok(!f.reject(one.member));
  assert.ok(!f.reject({ ...updated.member, contextId: crypto.randomUUID() }));
  const next = await pair(f.payer, { accountId: 'other_account' });
  next.save(f.stores);
  assert.ok(!f.reject(updated.member));
  const decision = f.check();
  assert.ok(typeof decision === 'object' && !a.authorizeSource!(decision.member) && !b.authorizeSource!(decision.member));
  assert.ok(f.reject(next.member));
  assert.equal(f.funding(), 'unavailable');
  updated.save(f.stores);
  assert.equal(f.funding(), 'engine');
});

for (const reason of ['partial', 'keys', 'revision', 'generation', 'control', 'selector', 'pending']) {
  test('funding and live authority refuse ' + reason, async t => {
    const f = await state(t);
    assert.equal(f.funding(), 'engine');
    const [access, refresh] = codexKeys(f.payer);
    if (reason === 'selector') f.env.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_other';
    else if (reason === 'partial') f.db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key = ?', refresh);
    else if (reason === 'pending') {
      f.db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key IN (?, ?)', access, refresh);
      f.stores.settings.setSetting(CODEX_STATE_PREFIX + f.payer, JSON.stringify({ version: 1, pending: {
        attempt: crypto.randomUUID(), deadline: Date.now() + 1000, baseG: null, interval: 1, nextPollAt: Date.now(),
      } }));
    } else if (reason === 'control') f.stores.settings.setSetting(CODEX_STATE_PREFIX + f.payer, '{}');
    else {
      const column = reason === 'keys' ? 'key_id' : reason === 'revision' ? 'revision' : 'context_id';
      f.db.run('UPDATE app_encrypted_credential_revisions SET ' + column + ' = ? WHERE credential_key = ?', crypto.randomUUID(), refresh);
    }
    assert.equal(f.funding(), 'unavailable');
    assert.equal(typeof f.check(), 'string');
  });
}

for (const phase of ['boot', 'tool']) for (const reason of ['disconnect', 'removal', 'expiry', 'replace']) {
  test(reason + ' during ' + phase + ' cuts off the next permit', async t => {
    const f = await state(t);
    const r = await runtime(t, f.p);
    const decision = f.check();
    assert.ok(typeof decision === 'object');
    const host = engineHost(undefined, 'job');
    assert.ok(host.authorizeSource!(decision.member));
    if (phase === 'boot') assert.ok((await r.link(r.claim())).ok);
    else {
      await r.launch();
      assert.equal(await r.request(), 200);
      await r.progress(r.job, { kind: 'result', seq: 2, output: 'ok' });
    }
    if (reason === 'expiry') t.mock.method(Date, 'now', () => f.p.member.expiresAt);
    if (reason === 'replace') (await pair(f.payer, { accountId: 'different' })).save(f.stores);
    if (reason === 'disconnect') codexConnection(f.db, f.stores, f.env, { kind: 'disconnect', actor: f.actor,
      expectedVersion: digest(f.p.member.contextId, null) });
    if (reason === 'removal') f.stores.identity.updateMembershipAuthority({ membershipId: f.payer, correlationId: 'fixture',
      reasonCode: 'departure', status: 'suspended', authenticationSurface: 'slack_event' });
    for (const next of [f.check(), f.check(f.subject)]) {
      if (reason === 'replace') assert.ok(typeof next === 'object' && !host.authorizeSource!(next.member));
      else assert.ok(typeof next === 'string' && next !== 'allowed');
    }
    assert.notEqual(await r.request(), 200);
    assert.equal(r.seen.sends.length, phase === 'boot' ? 0 : 1);
  });
}

async function sessionFor(t: TestContext, f: Awaited<ReturnType<typeof state>>) {
  const r = await runtime(t, f.p);
  const decision = f.check();
  assert.ok(typeof decision === 'object');
  let deletes = 0;
  const link = connectEngine({ ...f.env, ENGINE: { idFromName: String, get: () => ({
    async codexMemberReady() { return true; },
    engineLink: (call: EngineLinkCall, budget?: number, sealed?: EngineMember, deploymentId?: string) =>
      r.link(joinThinkingBudget(call, budget, sealed, deploymentId)),
  }) }, TAG_STATE: { getByName: () => ({ async engineRejected(owner: string, id: string) {
    if (rejectEngineCredential(f.stores, f.env, owner, id)) deletes++;
    return { ok: true };
  } }) } }, engineSandboxId(r.ref.turnJobId));
  const host = engineHost(undefined, r.ref.turnJobId, { sandbox: link });
  assert.ok(host.authorizeSource!(decision.member));
  const session = host.open(r.ref, r.job.expiresAt);
  await session.exchange({ job: session.job, command });
  await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
  return { ...r, async finish() {
    await session.exchange({ job: session.job, command: { kind: 'stop' } });
    await host.release();
    return deletes;
  } };
}

for (const list of [true, false]) for (const status of [401, 403, 429]) test(
  (list ? 'list' : 'model') + ' receipt deletes only the matching pair and pending attempt on 401, status ' + status, async t => {
  const f = await state(t);
  const r = await sessionFor(t, f);
  const pending = codexConnection(f.db, f.stores, f.env, { kind: 'start', actor: f.actor, expectedVersion: digest(r.member.contextId, null) });
  assert.ok('reservation' in pending);
  const published = codexConnection(f.db, f.stores, f.env, { kind: 'publish', actor: f.actor, reservation: pending.reservation,
    revision: crypto.randomUUID(), envelope: r.member.envelope, interval: 1 });
  assert.ok('waiting' in published);
  r.seen.status = status;
  r.seen.limit = status === 429;
  assert.equal(await r.request(list), status);
  if (list) {
    assert.equal(await r.request(true), 404);
    assert.equal(r.grant()?.spent, 0);
    assert.ok(!r.grant()?.report);
  }
  const deletes = await r.finish();
  assert.deepEqual(r.seen.sends, [list ? 'GET' : 'POST']);
  assert.equal(deletes, status === 401 ? 1 : 0);
  for (const key of codexKeys(f.payer)) assert.equal(!!f.stores.settings.getEncryptedCredentialRevision(key), status !== 401);
  assert.equal(!!f.stores.settings.getSetting(CODEX_STATE_PREFIX + f.payer), status !== 401);
  assert.equal(f.funding(), status === 401 ? 'unavailable' : 'engine');
  if (status === 401) {
    const { engineRunPlanOptions, EngineReplyRefused } = await import('../src/agents/engine-route.ts');
    const { agentFailureTextIn } = await import('../src/slack/web-client-presenter.ts');
    const options = (actor: string) => engineRunPlanOptions(f.env, f.agent.id, f.stores.config.turnFunding(f.agent.id), actor);
    assert.throws(() => options(f.payer), e => e instanceof EngineReplyRefused && e.reason !== 'not_owner');
    assert.throws(() => options('teammate'), e => e instanceof EngineReplyRefused && e.reason === 'not_owner');
    assert.equal(agentFailureTextIn('C123'), 'I reached the Slack thread, but the agent run failed before completion. I did not expose internal error details in Slack.');
    assert.equal(typeof f.check(), 'string');
    assert.equal(r.seen.sends.length, 1);
  }
});

test('both hops require a separate member, a strict projection and a positive reply', async t => {
  const r = await runtime(t);
  const claim = r.claim();
  let calls = 0;
  for (const ready of [undefined, false, true]) for (const ack of [false, true]) {
    const before = calls;
    const env = { ...memberMode, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: r.ref.agentId, engine: 'codex', ownerMembershipId: r.ref.ownerMembershipId }]),
      ENGINE: { idFromName: String, get: () => ({
        ...(ready !== undefined ? { async codexMemberReady() { return ready; } } : {}),
        async engineLink(projected: EngineLinkCall, budget?: number, m?: EngineMember, id?: string) {
          calls++;
          assert.ok('requiresMember' in projected && !('member' in projected) && !('requiresCodexOperator' in projected));
          assert.throws(() => joinThinkingBudget(projected, budget));
          const joined = joinThinkingBudget(projected, budget, m, id);
          const relay = splitThinkingBudget(joined);
          assert.throws(() => joinThinkingBudget(relay.call, relay.maxThinkingTokens));
          assert.deepEqual(joinThinkingBudget(relay.call, relay.maxThinkingTokens, relay.member, relay.deploymentId), claim);
          return { ok: true, ...(ack ? { member: true } : {}) };
        },
      }) } };
    const result = await connectEngine(env, engineSandboxId(turn.turnJobId)).engineLink(claim);
    assert.equal(calls - before, ready ? 1 : 0);
    assert.equal(result.ok, !!ready && ack);
  }
});

test('a scheduled occurrence and a Slack request spend independently on the same pair', async t => {
  const f = await state(t);
  const { executionReply, lookupOccurrenceExecution } = await import('../src/routines/engine-execution.ts');
  const execution = await lookupOccurrenceExecution({
    async routinesExecute(input: Parameters<typeof executionReply>[1]) { return { ok: true, value: executionReply(f.stores.routines, input) }; },
    async engineAuthority() { return { ok: true, value: { kind: 'occurrence', v: 1, decision: f.check(f.subject) } }; },
  } as never, f.subject.instanceId, f.subject.submissionId, true);
  assert.ok(execution);
  assert.ok(!JSON.stringify(execution.envelope).includes(f.p.member.envelope.ciphertext));
  const a = await runtime(t, f.p);
  const b = await runtime(t, f.p);
  const host = occurrenceHost(undefined, { ...execution.target, expiresAt: b.job.expiresAt }, { sandbox: { engineLink: b.link } });
  const session = host.open();
  for (const step of [command, { kind: 'permit' as const, seq: 1 }]) {
    const decision = await execution.check();
    assert.ok(typeof decision === 'object' && decision.kind === 'member' && host.authorizeSource(decision.member));
    await session.exchange({ job: session.job, command: step });
  }
  const slack = f.check();
  assert.ok(typeof slack === 'object' && 'expiresAt' in slack.member);
  await a.launch(slack.member);
  assert.deepEqual(await Promise.all([a.request(), b.request()]), [200, 200]);
  assert.deepEqual([a.grant()?.spent, b.grant()?.spent], [1, 1]);
  await session.exchange({ job: session.job, command: { kind: 'stop' } });
  await host.release();
});

for (const change of ['revision', 'reconnect', 'concurrent', 'limit']) test('list 401 across ' + change, async t => {
  const f = await state(t);
  const a = await sessionFor(t, f);
  const b = await sessionFor(t, f);
  a.seen.status = b.seen.status = 401;
  a.seen.limit = b.seen.limit = change === 'limit';
  assert.deepEqual(await Promise.all([a.request(true), b.request(true)]), [401, 401]);
  assert.equal(a.grant()?.listRejected, change === 'limit' ? undefined : rejectionId(a.member));
  if (change === 'revision') (await pair(f.payer, { generation: f.p.member.contextId })).save(f.stores);
  if (change === 'reconnect') (await pair(f.payer, { accountId: 'other' })).save(f.stores);
  const [x, y] = await Promise.all([a.finish(), b.finish()]);
  assert.equal(x + y, change === 'concurrent' ? 1 : 0);
  assert.equal(f.funding(), change === 'concurrent' ? 'unavailable' : 'engine');
  assert.deepEqual([...a.seen.sends, ...b.seen.sends], ['GET', 'GET']);
});

test('a scheduled permit refuses expired access but leaves the pair for a future start', async t => {
  const f = await state(t);
  assert.equal(typeof f.check(f.subject), 'object');
  t.mock.method(Date, 'now', () => f.p.member.expiresAt);
  assert.equal(typeof f.check(f.subject), 'string');
  assert.ok(f.stores.settings.getSetting(CODEX_STATE_PREFIX + f.payer));
  assert.equal(f.funding(), 'engine');
});

test('a run-now requester must still be the payer at the occurrence gate', async t => {
  const f = await state(t);
  assert.equal(typeof f.check(f.subject), 'object');
  f.db.run('UPDATE routine_runs SET engine_run_json = ? WHERE id = ?',
    JSON.stringify({ ...f.state(), requesterMembershipId: 'other' }), f.subject.occurrenceId);
  assert.equal(typeof f.check(f.subject), 'string');
});

test('the list rejection is valid for the live epoch, permit and exact reserved access seal only', async t => {
  const r = await runtime(t);
  await r.launch();
  const grant = r.grant()!;
  const base = { placeholder: grant.placeholder, deploymentId: grant.deploymentId!, seq: 1, acceptsCodexMember: true as const };
  assert.ok(!(await r.egress({ op: 'models', placeholder: grant.placeholder, deploymentId: base.deploymentId, seq: 1 })).allow);
  for (const patch of [{ seq: 3 }, { deploymentId: 'other' }, { acceptsCodexOperator: true as const }]) {
    assert.ok(!(await r.egress({ op: 'models', ...base, ...patch })).allow);
  }
  const read = await r.egress({ op: 'models', ...base });
  assert.ok(read.allow && read.listEpoch && read.member);
  const { listSeal } = await import('../src/sandbox/native/engine-rejection.ts');
  const call = { op: 'listRejected' as const, ...base, epoch: read.listEpoch, seal: listSeal(read.member) };
  for (const patch of [{ epoch: crypto.randomUUID() }, { seq: 2 }, { placeholder: grant.placeholder + 'x' },
    { seal: listSeal({ ...read.member, envelope: { ...read.member.envelope, ciphertext: 'changed' } }) }]) {
    assert.ok(!(await r.egress({ ...call, ...patch })).allow);
    assert.ok(!r.grant()?.listRejected);
  }
  assert.ok((await r.egress(call)).allow);
  assert.ok(!(await r.egress(call)).allow);
  assert.ok(!r.grant()?.member && !r.grant()?.report);
  assert.equal(await r.request(), 520);
  assert.deepEqual(r.seen.sends, []);
});

test('a list reservation that loses its permit during sync never reaches the opener', async t => {
  const r = await runtime(t);
  await r.launch();
  const sync = r.storage.sync.bind(r.storage);
  r.storage.sync = async () => {
    await sync();
    if (r.grant()?.modelsRead) r.grant()!.closedSeq = 1;
  };
  assert.equal(await r.request(true), 404);
  assert.equal(r.seen.opens, 0);
  assert.equal(r.grant()?.spent, 0);
});

test('a replay cannot cross arrangements, change generation or advance the permit clock', async t => {
  const r = await runtime(t);
  await r.launch();
  assert.ok(!(await r.link({ op: 'exchange', request: { job: r.job, command: { kind: 'permit', seq: 1 } } })).ok);
  assert.ok(!(await r.permit(1, { ...r.member, contextId: crypto.randomUUID() })).ok);
  assert.ok((await r.permit(1, { ...r.member, authorizedAt: r.member.authorizedAt + 100 })).ok);
  assert.equal(r.grant()?.member?.authorizedAt, r.member.authorizedAt);
  assert.throws(() => joinThinkingBudget(Object.assign(r.claim(), { requiresCodexOperator: true })));
});

test('operator list refusal has no member receipt or key read', async t => {
  const r = setup(t);
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  assert.ok((await r.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  let reads = 0, sends = 0, opens = 0;
  const env = new Proxy({
    ENGINE: { idFromString: String, get: () => ({ engineEgress: r.egress }) },
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(r.deps.until),
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
    get NATIVE_ENGINE_CODEX_AUTH() {
      reads++;
      return JSON.stringify({ accessToken: 'fabricated', accountId: 'operator' });
    },
  }, { get(target, key, receiver) {
    if (String(key).startsWith('CHICKPEA_CREDENTIAL_KEY_')) opens++;
    return Reflect.get(target, key, receiver);
  } });
  const send = engineOutbound({ now: Date.now, async fetch() { sends++; return new Response(null, { status: 401 }); } });
  const read = () => send(new Request(base + 'codex/models?client_version=0.179.0', {
    headers: { ...headers, authorization: 'Bearer ' + r.grant()!.placeholder },
  }), env, { engine: 'codex', containerId: 'a'.repeat(64) });
  assert.equal((await read()).status, 401);
  assert.equal((await read()).status, 404);
  assert.deepEqual([sends, reads, opens], [1, 1, 0]);
  assert.equal(r.grant()?.spent, 0);
  assert.ok(!r.grant()?.listRejected && !r.grant()?.report);
});

for (const list of [true, false]) test('credit that ages out during storage sync never opens, list = ' + list, async t => {
  const r = await runtime(t);
  await r.launch();
  const sync = r.storage.sync.bind(r.storage);
  let delayed = false;
  r.storage.sync = async () => {
    await sync();
    if (!delayed) {
      delayed = true;
      t.mock.method(Date, 'now', () => r.member.authorizedAt + 15_000);
    }
  };
  assert.notEqual(await r.request(list), 200);
  assert.equal(r.grant()?.spent, list ? 0 : 1);
  assert.equal(r.seen.opens, 0);
  assert.deepEqual(r.seen.sends, []);
});

test('eviction cannot turn a reserved catalog into another upstream read', async t => {
  const r = await runtime(t);
  await r.launch();
  assert.equal(await r.request(true), 200);
  r.restart();
  assert.equal(await r.request(true), 404);
  assert.equal(await r.request(), 520);
  assert.deepEqual(r.seen.sends, ['GET']);
});

for (const change of ['seq', 'reservation', 'current'] as const) test('a list 401 cannot outlive its ' + change, async t => {
  const r = await runtime(t);
  await r.launch();
  const grant = r.grant()!;
  const base = { placeholder: grant.placeholder, deploymentId: grant.deploymentId!, seq: 1, acceptsCodexMember: true as const };
  const read = await r.egress({ op: 'models', ...base });
  assert.ok(read.allow && read.listEpoch && read.member);
  const { listSeal } = await import('../src/sandbox/native/engine-rejection.ts');
  const live = r.grant()!;
  if (change === 'seq') live.permittedSeq++;
  if (change === 'reservation') {
    assert.ok(live.modelsRead && live.modelsRead !== true);
    live.modelsRead.seal = 'f'.repeat(64);
  }
  if (change === 'current') live.member!.envelope.ciphertext = 'a'.repeat(128);
  const result = await r.egress({ op: 'listRejected', ...base, epoch: read.listEpoch, seal: listSeal(read.member) });
  assert.ok(!result.allow && !r.grant()?.listRejected);
});

test('a list with expired access stays local even within a fresh permit', async t => {
  const r = await runtime(t, await pair(turn.ownerMembershipId, { expiresAt: Date.now() + 8000 }));
  await r.launch();
  r.clock.now = r.member.expiresAt;
  assert.equal(await r.request(true), 404);
  assert.equal(r.seen.opens, 0);
  assert.deepEqual(r.seen.sends, []);
});

test('an open delayed beyond the credit window cannot fetch', async t => {
  const r = await runtime(t);
  await r.launch();
  r.seen.atOpen = () => { t.mock.method(Date, 'now', () => r.member.authorizedAt + 15_000); };
  assert.equal(await r.request(), 520);
  assert.equal(r.grant()?.spent, 1);
  assert.equal(r.seen.opens, 1);
  assert.deepEqual(r.seen.sends, []);
});

test('a usage limit on a model 401 keeps the connection', async t => {
  const f = await state(t);
  const r = await sessionFor(t, f);
  r.seen.status = 401;
  r.seen.limit = true;
  assert.equal(await r.request(), 401);
  assert.equal(await r.finish(), 0);
  assert.equal(f.funding(), 'engine');
});

for (const change of ['dropped', 'replaced']) test('a seal ' + change + ' during spend sync cannot leave the object', async t => {
  const r = await runtime(t);
  await r.launch();
  const replacement = await pair(r.ref.ownerMembershipId);
  const sync = r.storage.sync.bind(r.storage);
  r.storage.sync = async () => {
    await sync();
    const grant = r.grant()!;
    if (grant.spent !== 1 || !grant.member) return;
    if (change === 'dropped') {
      grant.listRejected = rejectionId(grant.member);
      delete grant.member;
    } else {
      grant.member.envelope = replacement.member.envelope;
    }
  };
  let returned: boolean | undefined;
  r.transport.engineEgress = async call => {
    const result = await r.egress(call);
    if (call.op === 'spend') returned = result.allow;
    return result;
  };
  const status = await r.request();
  assert.equal(r.grant()?.spent, 1);
  assert.equal(returned, false);
  assert.deepEqual([status, r.seen.opens, r.seen.sends], [520, 0, []]);
});

for (const field of ['owner', 'deployment', 'sequence']) test('a spend reply cannot change the checked ' + field, async t => {
  const r = await runtime(t);
  await r.launch();
  r.transport.engineEgress = async call => {
    const result = await r.egress(call);
    if (call.op === 'spend' && result.allow && result.member) {
      // Leave the outer reply coordinates intact. Only the nested seal or sequence disagrees.
      if (field === 'owner') result.member.scope.membershipId = 'other';
      if (field === 'deployment') result.member.scope.installationId = 'other';
      if (field === 'sequence') result.seq++;
    }
    return result;
  };
  assert.equal(await r.request(), 520);
  assert.equal(r.grant()?.spent, 1);
  assert.equal(r.seen.opens, 0);
  assert.deepEqual(r.seen.sends, []);
});

test('a list reservation closes at exactly fifteen seconds on the object clock', async t => {
  const r = await runtime(t);
  await r.launch();
  const { member, placeholder, deploymentId, permittedSeq } = r.grant()!;
  r.clock.now = member!.authorizedAt + 15_000;
  const result = await r.egress({ op: 'models', placeholder, deploymentId: deploymentId!, seq: permittedSeq, acceptsCodexMember: true });
  assert.ok(!result.allow);
  assert.equal(r.grant()?.modelsRead, undefined);
});

test('a scoped deployment cannot fund Codex even with a matching member selector and pair', async t => {
  const f = await state(t);
  const env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, f.p.member.scope);
  assert.equal(codexAvailable(f.db, f.payer, f.env), true);
  assert.equal(codexAvailable(f.db, f.payer, env), false);
});

test('authority refuses a funded installation plan before consulting standalone Codex bindings', async t => {
  const f = await state(t);
  const env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, f.p.member.scope);
  const view = f.stores.turnJobs.runnerView(f.slack.turnJobId);
  view.job!.runtimePlan!.installation = { version: 1, installationId: f.p.member.scope.installationId };
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const funding = f.stores.config.turnFunding(f.agent.id);
  assert.equal(funding.kind, 'engine');
  const read = t.mock.method(f.stores.config, 'turnFunding', () => funding);
  let selectors = 0;
  const scoped = new Proxy(env, { get(target, name, receiver) {
    if (name === 'CHICKPEA_ENGINE_MEMBER_KEY_ID') selectors++;
    return Reflect.get(target, name, receiver);
  } });
  assert.equal(checkEngineAuthority(f.stores, f.slack, scoped, () => true), 'route_changed');
  assert.equal(read.mock.callCount(), 1);
  assert.equal(selectors, 0);
});

test('an injected installation grant cannot authorize Codex egress', async t => {
  const r = await runtime(t);
  await r.launch();
  const grant = r.grant()!;
  const call = { op: 'check' as const, placeholder: grant.placeholder, acceptsCodexMember: true as const };
  assert.ok(authorizeEgress(grant, call).allow);
  const installationId = r.member.scope.installationId;
  assert.ok(!authorizeEgress({ ...grant, installationId }, { ...call, installationId }).allow);
});

test('main refuses a different envelope key before asking the companion to admit it', async t => {
  const r = await runtime(t);
  const peer = { async codexMemberReady() { return true; }, async engineLink() { return { ok: true, member: true }; } };
  const ready = t.mock.method(peer, 'codexMemberReady');
  const hop = t.mock.method(peer, 'engineLink');
  const link = connectEngine({ ...memberMode, ENGINE: { idFromName: String, get: () => peer },
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: r.ref.agentId, engine: 'codex', ownerMembershipId: r.ref.ownerMembershipId }]),
  }, engineSandboxId(turn.turnJobId));
  const wrong = structuredClone(r.member);
  wrong.envelope.keyId = 'engine_other';
  assert.ok(!(await link.engineLink(r.claim(wrong))).ok);
  assert.equal(ready.mock.callCount(), 0);
  assert.equal(hop.mock.callCount(), 0);
  assert.ok((await link.engineLink(r.claim())).ok);
});

test('main ignores a list refusal returned by an operator companion', async t => {
  const r = await runtime(t);
  const rejected = t.mock.fn(async () => ({ ok: true }));
  const link = connectEngine({ ...codexOperatorMode, TAG_STATE: { getByName: () => ({ engineRejected: rejected }) },
    ENGINE: { idFromName: String, get: () => ({
      async engineLink() { return { ok: true, codexOperator: true, listRejected: rejectionId(r.member) }; },
    }) },
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: r.ref.agentId, engine: 'codex', ownerMembershipId: r.ref.ownerMembershipId }]),
  }, engineSandboxId(turn.turnJobId));
  const { member: _, ...claim } = r.claim();
  const result = await link.engineLink(claim);
  assert.ok(result.ok && result.listRejected);
  assert.equal(rejected.mock.callCount(), 0);
});

for (const list of [false, true]) test('a valid checksum cannot hide a sealed expiry mismatch at ' + (list ? 'list' : 'spend'), async t => {
  const f = await state(t);
  const status = () => {
    const result = codexConnection(f.db, f.stores, f.env, { kind: 'status', actor: f.actor });
    assert.ok('status' in result);
    return result.status.state;
  };
  const { contextId: generation, revision, envelope } = f.p.member;
  const expiresAt = f.p.member.expiresAt + 60_000;
  const accessProof = digest(expiresAt, envelope.nonce, envelope.ciphertext);
  f.stores.settings.setSetting(CODEX_STATE_PREFIX + f.payer,
    JSON.stringify({ version: 1, active: { generation, revision, expiresAt, accessProof } }));
  assert.deepEqual([status(), f.funding()], ['connected', 'engine']);
  const r = await sessionFor(t, f);
  assert.equal(await r.request(list), 520);
  assert.deepEqual([r.grant()?.spent, r.seen.opens, r.seen.sends], [list ? 0 : 1, 1, []]);
  assert.equal(await r.finish(), 1);
  for (const key of codexKeys(f.payer)) assert.ok(!f.stores.settings.getEncryptedCredentialRevision(key));
  assert.deepEqual([status(), f.funding()], ['disconnected', 'unavailable']);
  assert.equal(f.check(), 'agent_changed');
  assert.deepEqual(r.seen.sends, []);
});

test('a model rejection settles started usage after the same launch lost its seal to a list refusal', async t => {
  const f = await state(t);
  const r = await sessionFor(t, f);
  const { placeholder, deploymentId, permittedSeq: seq } = r.grant()!;
  const credit = { placeholder, deploymentId: deploymentId!, seq, acceptsCodexMember: true as const };
  const read = await r.egress({ op: 'models', ...credit });
  assert.ok(read.allow && read.member && read.listEpoch);
  const spend = await r.egress({ op: 'spend', ...credit, acceptsMember: true, model: r.ref.apiModel });
  assert.ok(spend.allow && spend.member);
  const { listSeal } = await import('../src/sandbox/native/engine-rejection.ts');
  assert.ok((await r.egress({ op: 'listRejected', ...credit, epoch: read.listEpoch, seal: listSeal(read.member) })).allow);
  assert.ok(!r.grant()?.member && f.reject(read.member));
  assert.equal(f.funding(), 'unavailable');
  const reject = (id: string) => r.egress({ op: 'report', placeholder, deploymentId: deploymentId!, report: {
    state: 'unknown', seq, responseId: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    refusal: { v: 1, kind: 'rejected', id },
  } });
  assert.ok(!(await reject(rejectionId({ ...spend.member, revision: crypto.randomUUID() }))).allow);
  assert.equal(r.grant()?.report?.state, 'started');
  const id = rejectionId(spend.member);
  assert.ok((await reject(id)).allow);
  assert.equal(r.grant()?.report?.state, 'unknown');
  assert.deepEqual(r.grant()?.report?.refusal, { v: 1, kind: 'rejected', id });
  assert.ok(!(await reject(id)).allow);
  assert.equal(await r.finish(), 0);
});

test('fresh authority after another turn rotates keeps the running Codex claim on its original access', async t => {
  const f = await state(t);
  const r = await runtime(t, f.p);
  const host = engineHost(undefined, r.ref.turnJobId, { sandbox: { engineLink: r.link } });
  assert.ok(host.authorizeSource!(f.p.member));
  const session = host.open(r.ref, r.job.expiresAt);
  await session.exchange({ job: session.job, command });
  const fresh = await pair(f.payer, { generation: f.p.member.contextId, expiresAt: Date.now() + 172_800_000 });
  fresh.save(f.stores);
  const gate = f.check();
  assert.ok(typeof gate === 'object' && host.authorizeSource!(gate.member));
  await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
  assert.equal(r.grant()!.member!.revision, f.p.member.revision);
  assert.equal(r.grant()!.member!.authorizedAt, gate.member.authorizedAt);
  assert.equal(await r.request(), 200);
  await session.exchange({ job: session.job, command: { kind: 'stop' } });
  await host.release();
});

test('a newer permit before claim acknowledgement replaces the old start value', async t => {
  const f = await state(t);
  const fresh = await pair(f.payer, { generation: f.p.member.contextId, expiresAt: Date.now() + 172_800_000 });
  const r = await runtime(t, fresh);
  const host = engineHost(undefined, r.ref.turnJobId, { sandbox: { engineLink: r.link } });
  const session = host.open(r.ref, r.job.expiresAt);
  assert.ok(host.authorizeSource!(f.p.member));
  fresh.save(f.stores);
  const permit = f.check();
  assert.ok(typeof permit === 'object' && host.authorizeSource!(permit.member));
  await session.exchange({ job: session.job, command });
  assert.equal(r.grant()?.member?.revision, fresh.member.revision);
  await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
  assert.equal(await r.request(), 200);
  assert.ok(r.seen.valid);
  await session.exchange({ job: session.job, command: { kind: 'stop' } });
  await host.release();
});
