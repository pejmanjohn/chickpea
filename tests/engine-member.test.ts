import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { bindTurnPayerEnv } from '../src/slack/turn-payer.ts';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import { engineStepRefusal, openEngineTurn } from '../src/agents/engine-turn.ts';
import { joinThinkingBudget } from '../src/sandbox/native/engine-link-budget.ts';
import type { EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import * as credentials from '../src/config/engine-credential.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../src/slack/gateway/identity.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { executionReply, lookupOccurrenceExecution, type ExecutionLookup } from '../src/routines/engine-execution.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { codexOperatorMode, operatorMode } from './fixtures/engine-binding.ts';
import { fixture } from './helpers/engine-occurrence.ts';
import type { EngineMember } from '../src/sandbox/native/engine-contract.ts';

const marker = 'fabricated_'.repeat(4);
const installationId = 'deployment_' + 'x'.repeat(32);
const messages = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const ring = generateCredentialKeyring('fixture');
async function connection(membershipId = turn.ownerMembershipId, generation?: string): Promise<EngineMember> {
  const scope = { membershipId, installationId, engine: 'claude-code' as const };
  return { scope, ...await credentials.sealEngineCredential(ring, scope, marker, generation), authorizedAt: Date.now() };
}

async function runtime(t: TestContext, status = 200, provisioned = true, summary: boolean | 'delay' | 'tool' = false,
  refusal: BodyInit = JSON.stringify({ error: { type: 'authentication_error' } })) {
  const logs: string[] = [];
  for (const method of ['warn', 'error', 'info', 'log'] as const) t.mock.method(console, method, (...args: unknown[]) => logs.push(JSON.stringify(args)));
  const finish = Promise.withResolvers<void>();
  t.after(() => finish.resolve());
  const r = setup(t, summary ? async () => ({
    async execute(input, permit) {
      if (summary === true) assert.equal(input.reads.length, 0);
      await permit();
      if (summary === 'tool') {
        await input.reads[0]!.call({ order: '43' }, 'toolu_1');
        await permit();
      }
      if (summary !== true) await finish.promise;
      if (summary !== 'tool') assert.equal(await spend(), 200);
      return 'Checkpoint.';
    },
    async stop() { return true; },
    async erase() {},
  }) : undefined);
  const job = jobFor();
  const rpc = { engineEgress: r.egress };
  const member = await connection();
  member.authorizedAt = r.clock.now;
  const seen = { operator: 0, opens: 0, sends: 0, correct: true };
  const outbound = engineOutbound({ now: Date.now, async fetch(_url, init) {
    seen.sends++;
    seen.correct &&= !!new Headers(init?.headers).get('anthropic-beta')?.split(',').includes('oauth-2025-04-20');
    seen.correct &&= new Headers(init?.headers).get('authorization') === 'Bearer ' + marker && r.storage.synced && !!r.grant()?.spent;
    return new Response(status === 200 ? 'data: {"type":"message_start","message":{"id":"msg","usage":{"input_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":2}}\n\n' : refusal, { status });
  } });
  const spend = async (beta: string | null = null): Promise<number> => {
    const headers = new Headers(messages.headers);
    if (beta) headers.set('anthropic-beta', beta);
    else headers.delete('anthropic-beta');
    headers.set('authorization', 'Bearer ' + r.container.launches.at(-1)!.placeholder);
    const response = await outbound(new Request('https://api.anthropic.com' + messages.url, {
      method: 'POST', headers,
      body: JSON.stringify(messages.body),
    }), {
      ENGINE: { idFromString: String, get: () => rpc },
      CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(r.deps.until),
      get NATIVE_ENGINE_CLAUDE_TOKEN() { seen.operator++; return 'fixture'; },
      get CHICKPEA_CREDENTIAL_KEY_CURRENT_ID() { seen.opens++; seen.correct &&= r.storage.synced && !!r.grant()?.spent; return provisioned ? 'fixture' : ''; },
      CHICKPEA_CREDENTIAL_KEY_FIXTURE: ring.keys.fixture,
    }, { containerId: 'a'.repeat(64), engine: 'claude-code' });
    await response.text();
    return response.status;
  };
  async function launch(source = member, next = job, replaces?: string) {
    const claim = await r.link({ op: 'claim', turn, member: source, request: { job: next, command: startCommand }, ...(replaces ? { replaces } : {}) });
    assert.ok(claim.ok && claim.member === true, 'member claim acknowledged');
    return r.link({ op: 'exchange', member: { ...source, expectedRevision: source.revision }, request: { job: next, command: { kind: 'permit', seq: 1 } } });
  }
  t.after(() => {
    const output = JSON.stringify([logs, r.container.calls, r.container.inputs, r.container.launches]);
    for (const value of [marker, member.envelope.ciphertext, member.contextId, member.revision, installationId]) assert.ok(!output.includes(value));
    assert.equal(seen.operator, 0);
    assert.ok(seen.correct);
  });
  return { ...r, member, spend, seen, launch, job, rpc, finish: finish.resolve };
}

test('reply, tool permit and replacement summary spend before opening and erase the envelope', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  assert.ok(!(await r.egress({ op: 'spend', placeholder: r.grant()!.placeholder, model: turn.apiModel })).allow);
  assert.equal(await r.spend(), 200);
  const reads = r.seen.opens;
  assert.equal(await r.spend(), 520);
  assert.equal(r.seen.opens, reads);
  await r.progress(r.job, { kind: 'result', seq: 2, output: 'shipped' });
  const fresh = await connection(turn.ownerMembershipId, r.member.contextId);
  const permit = await r.link({ op: 'exchange', member: { ...fresh, expectedRevision: r.member.revision },
    request: { job: r.job, command: { kind: 'permit', seq: 3 } } });
  assert.ok(permit.ok);
  assert.ok(r.grant()?.member?.revision === fresh.revision);
  assert.equal(await r.spend(), 200);
  await r.progress(r.job, { kind: 'stop' });
  assert.ok(!r.grant()?.member);
  await r.progress(r.job, { kind: 'erase' });
  const summary = jobFor(r.job.expiresAt);
  assert.ok((await r.launch(fresh, summary, r.job.submissionId)).ok);
  assert.equal(await r.spend(), 200);
  await r.progress(summary, { kind: 'stop' });
  assert.ok(!JSON.stringify(r.storage.value).includes(fresh.envelope.ciphertext));
  assert.equal(r.seen.sends, 3);
});

for (const problem of ['installation', 'member', 'tampered', 'missing ring', 'expired'] as const) {
  test('no operator fallback on ' + problem, async t => {
    const r = await runtime(t, 200, problem !== 'missing ring');
    const source = structuredClone(r.member);
    if (problem === 'member') source.scope.membershipId = 'other';
    if (problem === 'installation') source.scope.installationId = 'other';
    if (problem === 'tampered') source.envelope.ciphertext = 'invalid';
    if (problem === 'member') {
      const result = await r.link({ op: 'claim', member: source, turn, request: { job: r.job, command: startCommand } });
      assert.ok(!result.ok && !r.storage.value);
      const host = engineHost(undefined, turn.turnJobId);
      assert.ok(host.authorizeSource?.(r.member) && !host.authorizeSource(source), 'a different owner cannot renew the pin');
      return;
    }
    assert.ok((await r.launch(source)).ok);
    if (problem === 'expired') r.clock.now += 16_000;
    assert.equal(await r.spend(), 520);
    assert.equal(r.seen.sends, 0);
    assert.equal(r.grant()?.spent, problem === 'expired' ? 0 : 1);
  });
}

for (const status of [401, 403, 429]) test('only a member 401 records rejection, vendor ' + status, async t => {
  const r = await runtime(t, status);
  assert.ok((await r.launch()).ok);
  assert.equal(await r.spend(), status);
  assert.equal(r.grant()?.report?.refusal?.kind, status === 401 ? 'rejected' : undefined);
  if (status === 401) assert.ok(!r.grant()?.member);
  assert.equal(await r.spend(), 520);
  assert.equal(r.seen.sends, 1);
});

test('legacy strict peer cannot spend and a missing member acknowledgement fails closed', async () => {
  const member = await connection();
  let legacySpend = 0;
  const env = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'claude-code' }]),
    ENGINE: { idFromName: String, get: () => ({ async engineLink(call: object) {
      if (Object.keys(call).every(field => ['op', 'turn', 'request'].includes(field))) legacySpend++;
      assert.ok(!JSON.stringify(call).includes(member.envelope.ciphertext));
      return { ok: true };
    } }) } };
  const link = connectEngine(env, engineSandboxId(turn.turnJobId));
  const result = await link.engineLink({ op: 'claim', member, turn, request: { job: jobFor(), command: startCommand } });
  assert.ok(!result.ok);
  assert.equal(legacySpend, 0);
});

async function state(t: TestContext) {
  const f = await fixture(t);
  bindTurnPayerEnv(() => f.env);
  const source = await import('../src/config/engine-source.ts');
  const { rejectionId } = await import('../src/sandbox/native/engine-rejection.ts');
  const { stores, env, payer } = f;
  stores.settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({ version: 1, deploymentId: installationId }));
  const key = credentials.CLAUDE_CREDENTIAL_PREFIX + payer;
  const save = async (previous?: EngineMember, rewrap = false) => {
    const member = await connection(payer, rewrap ? previous?.contextId : undefined);
    assert.ok(stores.settings.replaceEncryptedCredentialRevision({ key, ...member, expectedRevision: previous?.revision ?? null }));
    return member;
  };
  const member = await save();
  let authorized: string | undefined;
  assert.equal(checkEngineAuthority(f.stores, f.slack, f.env, owner => { authorized = owner; }), 'allowed');
  assert.ok(authorized === f.payer, 'authorized Claude creator reaches the connection reader');
  const check = (subject: typeof f.subject | typeof f.slack = f.slack) => source.authorizeEngineSource(stores, env, subject);
  const reject = (m: EngineMember) => source.rejectEngineCredential(stores, env, payer, rejectionId(m));
  return { ...f, member, check, reject, save, key, source };
}

test('the Slack summary harness authorizes the member and spends the sealed grant', async t => {
  const f = await state(t);
  const r = await runtime(t, 200, true, true);
  r.container.state.history = true;
  const { instanceId, turnJobId, submissionId } = f.slack;
  const host = engineHost(undefined, turnJobId, { sandbox: { engineLink: r.link } });
  const session = openEngineTurn({
    env: f.env, plan: f.plan, turnJobId, instanceId, submissionId, host, shadow: { reason: 'thread_history' },
    authority: {
      staged: () => ({ instanceId, turnJobId, submissionId, runtimePlan: f.plan }),
      route: () => ({ agentId: f.agent.id, ownerMembershipId: f.payer, engine: 'claude-code' }),
      check: async request => f.check(request),
    },
  });
  try {
    const result = await session.harness.step([], new AbortController().signal, undefined,
      { instructions: 'Summarize.', message: 'Earlier work.', reads: [], exactReadHistory: true });
    assert.deepEqual(result, { kind: 'answer', text: 'Checkpoint.' });
    assert.equal(r.seen.sends, 1);
  } finally { await session.close(); }
  const output = JSON.stringify([r.container.calls, r.container.launches, r.storage.value]);
  for (const value of [f.member.envelope.ciphertext, f.member.revision, f.member.contextId]) assert.ok(!output.includes(value));
});

for (const status of [403, 429]) test('a scheduled member request keeps the connection on ' + status, async t => {
  const f = await state(t);
  const r = await runtime(t, status);
  const stub = {
    async routinesExecute(input: ExecutionLookup) { return { ok: true, value: executionReply(f.stores.routines, input) }; },
    async engineAuthority(request: typeof f.subject) {
      return { ok: true, value: { kind: 'occurrence', v: 1, decision: f.check(request) } };
    },
  } as unknown as TagStateRpc;
  const execution = await lookupOccurrenceExecution(stub, f.subject.instanceId, f.subject.submissionId, true);
  assert.ok(execution);
  assert.ok(!JSON.stringify(execution.envelope).includes(f.member.envelope.ciphertext));
  const host = occurrenceHost(undefined, { ...execution.target, expiresAt: r.job.expiresAt }, { sandbox: { engineLink: r.link } });
  const session = host.open();
  for (const command of [startCommand, { kind: 'permit' as const, seq: 1 }]) {
    const decision = await execution.check();
    assert.ok(typeof decision === 'object' && host.authorizeSource(decision.member));
    await session.exchange({ job: session.job, command });
  }
  assert.equal(await r.spend(), status);
  assert.equal(r.seen.sends, 1);
  assert.ok(!r.grant()?.report?.refusal);
  await session.exchange({ job: session.job, command: { kind: 'stop' } });
  await host.release();
  assert.ok(f.stores.settings.getEncryptedCredentialRevision(f.key)?.revision === f.member.revision);
});

test('Slack and occurrence pins are independent, reject teammates and fence replacements and stale 401s', async t => {
  const f = await state(t);
  const a = engineHost(undefined, 'turn_a');
  const b = engineHost(undefined, 'turn_b');
  const first = f.check();
  const second = f.check(f.subject);
  assert.ok(typeof first === 'object' && typeof second === 'object');
  assert.ok(a.authorizeSource!(first.member) && b.authorizeSource!(second.member));
  assert.equal(typeof f.check({ ...f.slack, actorMembershipId: 'other' }), 'string');
  const rewrapped = await f.save(f.member, true);
  assert.ok(!f.reject(f.member));
  assert.ok(!f.reject({ ...rewrapped, contextId: crypto.randomUUID() }));
  const renewed = f.check();
  assert.ok(typeof renewed === 'object' && a.authorizeSource!(renewed.member));
  const replaced = await f.save(rewrapped);
  assert.ok(!f.reject(rewrapped));
  const latest = f.check(f.subject);
  assert.ok(typeof latest === 'object' && !a.authorizeSource!(latest.member) && !b.authorizeSource!(latest.member));
  assert.ok(f.reject(replaced));
  assert.equal(f.stores.config.turnFunding(f.agent.id).kind, 'unavailable');
  assert.equal(typeof f.check(), 'string');
  assert.ok(!a.authorizeSource!(undefined));
});

for (const action of ['disconnect', 'departure']) test(action + ' cuts off Slack and scheduled permits', async t => {
  const f = await state(t);
  assert.ok(typeof f.check() === 'object');
  const actor = f.stores.identity.getMembership(f.payer)!;
  if (action === 'disconnect') credentials.engineConnection(f.db, f.stores, f.env, {
    kind: 'disconnect', actor: { ...actor, membershipId: actor.id }, expectedVersion: f.member.contextId,
  });
  else f.stores.identity.updateMembershipAuthority({ membershipId: actor.id, correlationId: 'fixture', reasonCode: 'departure',
    status: 'suspended', authenticationSurface: 'slack_event' });
  assert.ok(!f.stores.settings.getEncryptedCredentialRevision(f.key));
  assert.equal(f.stores.config.turnFunding(f.agent.id).kind, 'unavailable');
  for (const value of [f.check(), f.check(f.subject)]) assert.ok(typeof value === 'string' && value !== 'allowed');
});

test('main consumes the real rejection receipt and deletes the matching seal only', async t => {
  const f = await state(t);
  const r = await runtime(t, 401);
  const owner = { ...turn, ownerMembershipId: f.payer };
  const job = { ...r.job, fundingId: f.payer };
  const member = f.member;
  let deletes = 0;
  const link = connectEngine({ ...f.env,
    ENGINE: { idFromName: String, get: () => ({ engineLink: (call: EngineLinkCall, budget?: number, sealed?: EngineMember) =>
      r.link(joinThinkingBudget(call, budget, sealed)) }) },
    TAG_STATE: { getByName: () => ({ async engineRejected(id: string, digest: string) {
      const value = f.source.rejectEngineCredential(f.stores, f.env, id, digest);
      if (value) deletes++;
      return { ok: true, value };
    } }) },
  }, engineSandboxId(turn.turnJobId));
  const host = engineHost(undefined, turn.turnJobId, { sandbox: link });
  assert.ok(host.authorizeSource!(member));
  const session = host.open(owner, job.expiresAt);
  await session.exchange({ job: session.job, command: startCommand });
  await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
  assert.equal(await r.spend(), 401);
  await session.exchange({ job: session.job, command: { kind: 'stop' } });
  assert.equal(deletes, 1);
  assert.ok(!f.stores.settings.getEncryptedCredentialRevision(f.key));
  assert.equal(f.stores.config.turnFunding(f.agent.id).kind, 'unavailable');
  await host.release();
  assert.equal(deletes, 1);
  // Funding edits are locked while the fixture's parallel occurrence runs.
  f.db.run("UPDATE routine_runs SET status = 'failed' WHERE id = ?", f.subject.occurrenceId);
  const config = f.stores.config;
  const choice = await config.changeAgentFunding({ agentId: f.agent.id, actorMembershipId: f.payer,
    expectedComparison: (await config.getAgentFunding(f.agent.id, f.payer)).comparison,
    expectedRevision: config.getAgent(f.agent.id).revision,
    choice: { kind: 'engine', engine: 'claude-code', modelPin: f.plan.model },
  });
  assert.ok(choice.outcome === 'written' && choice.funding.kind === 'unavailable', 'editing funding cannot reconnect');
  assert.ok(!JSON.stringify(r.storage.value).includes(member.envelope.ciphertext));
});

for (const mismatch of ['generation', 'previous revision', 'absent'] as const) {
  test('a permit cannot change or strip the member source by ' + mismatch, async t => {
    const r = await runtime(t);
    assert.ok((await r.launch()).ok);
    assert.equal(await r.spend(), 200);
    await r.progress(r.job, { kind: 'result', seq: 2, output: 'shipped' });
    const next = await connection(turn.ownerMembershipId, mismatch === 'generation' ? undefined : r.member.contextId);
    const expectedRevision = mismatch === 'previous revision' ? crypto.randomUUID() : r.member.revision;
    const result = await r.link({ op: 'exchange', ...(mismatch === 'absent' ? {} : { member: { ...next, expectedRevision } }),
      request: { job: r.job, command: { kind: 'permit', seq: 3 } } });
    assert.ok(!result.ok);
    assert.equal(await r.spend(), 520);
    assert.equal(r.seen.sends, 1);
  });
}

test('a grant check exposes only the spend requirement and a missing envelope fails closed', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  const grant = r.grant()!;
  const check = { op: 'check' as const, placeholder: grant.placeholder };
  const response = await r.egress(check);
  assert.ok(response.allow && response.requiresMember && !('member' in response));
  delete grant.member;
  assert.ok(!(await r.egress(check)).allow);
});

test('outbound refuses a spend reply stripped of the member', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  r.rpc.engineEgress = async call => {
    const result = await r.egress(call);
    if (call.op === 'spend' && result.allow) delete result.member;
    return result;
  };
  assert.equal(await r.spend(), 520);
  assert.equal(r.seen.sends, 0);
});

test('a caller cannot forge the vendor rejection receipt', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  const placeholder = r.grant()!.placeholder;
  assert.ok((await r.egress({ op: 'spend', placeholder, model: turn.apiModel, acceptsMember: true })).allow);
  assert.ok(!(await r.egress({ op: 'report', placeholder, report: {
    state: 'unknown', responseId: '', seq: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    refusal: { v: 1, kind: 'rejected', id: '0'.repeat(64) },
  } })).allow);
  assert.ok(r.grant()?.member);
});

for (const reason of ['plan', 'other', 'malformed', 'oversize', 'timeout']) {
  test('a 401 without a confirmed credential rejection keeps the member connection: ' + reason, async t => {
    let cancelled = false;
    const body = reason === 'timeout' ? new ReadableStream({ cancel() { cancelled = true; } }) :
      reason === 'malformed' ? '{' : JSON.stringify({ error: {
        type: reason === 'other' ? 'permission_error' : 'authentication_error',
        message: reason === 'plan' ? 'only authorized for use with Claude Code' : 'x'.repeat(18_000 * Number(reason === 'oversize')),
      } });
    const r = await runtime(t, 401, true, false, body);
    assert.ok((await r.launch()).ok);
    assert.equal(await r.spend('claude-code-20250219'), 401);
    assert.equal(r.seen.sends, 1);
    assert.ok(r.grant()?.member && !r.grant()?.report?.refusal);
    if (reason === 'timeout') assert.ok(cancelled);
  });
}

for (const source of ['different', 'missing']) test('a replacement cannot use a ' + source + ' payment source', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  await r.progress(r.job, { kind: 'stop' });
  await r.progress(r.job, { kind: 'erase' });
  const result = await r.link({ op: 'claim', turn, replaces: r.job.submissionId,
    ...(source === 'different' ? { member: await connection() } : {}),
    request: { job: jobFor(r.job.expiresAt), command: startCommand } });
  assert.ok(!result.ok);
});

test('cold proof after 30 seconds grants a fresh permit one and uses its new revision', async t => {
  const r = await runtime(t, 200, true, 'delay');
  const request = { job: r.job, command: startCommand };
  r.container.state.beforeFetch = async () => {
    r.clock.now += 15_000;
    r.container.state.beforeFetch = undefined;
  };
  r.container.state.verify = async () => { r.clock.now += 15_000; };
  assert.ok((await r.link({ op: 'claim', turn, member: r.member, request })).ok);
  assert.ok(r.clock.now - r.member.authorizedAt >= 30_000);
  const fresh = await connection(turn.ownerMembershipId, r.member.contextId);
  const member = { ...fresh, authorizedAt: r.clock.now, expectedRevision: r.member.revision };
  assert.ok((await r.link({ op: 'exchange', member, request: { job: r.job, command: { kind: 'permit', seq: 1 } } })).ok);
  assert.ok(r.grant()?.member?.revision === member.revision);
  r.finish();
  assert.equal((await r.progress(r.job, { kind: 'poll' })).kind, 'answer');
  assert.equal(r.seen.sends, 1);
  assert.ok(!r.grant()?.member);
});

test('a delayed first consumer can renew a parked unspent claim once at attach', async t => {
  const r = await runtime(t, 200, true, 'delay');
  Object.assign(r.deps, { fullSeat: () => true });
  assert.ok((await r.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: r.clock.now + 15_000 })).ok);
  const claim = { op: 'claim' as const, turn, member: { ...r.member, authorizedAt: r.clock.now - 12_000 }, attachBy: r.clock.now + 10_000,
    request: { job: r.job, command: startCommand } };
  assert.ok((await r.link(claim)).ok);
  r.clock.now += 8_000;
  const consumer = crypto.randomUUID();
  const attach = () => r.link({ ...claim, consumer, member: { ...r.member, authorizedAt: r.clock.now } });
  assert.ok((await attach()).ok);
  const stamp = r.grant()!.member!.authorizedAt;
  r.clock.now++;
  assert.ok((await attach()).ok);
  assert.equal(r.grant()!.member!.authorizedAt, stamp);
  r.finish();
  const result = await r.link({ op: 'exchange', consumer, request: { job: r.job, command: { kind: 'poll' } } });
  assert.ok(result.ok && (result.reply as { progress: { kind: string } }).progress.kind === 'answer');
  assert.equal(r.seen.sends, 1);
});

test('a replayed tool permit succeeds without moving the spend deadline or minting credit', async t => {
  const r = await runtime(t, 200, true, 'tool');
  assert.ok((await r.launch()).ok);
  assert.equal(await r.spend(), 200);
  await r.progress(r.job, { kind: 'result', seq: 2, output: 'shipped' });
  const at = r.member.authorizedAt;
  const first = await r.link({ op: 'exchange',
    member: { ...r.member, expectedRevision: r.member.revision },
    request: { job: r.job, command: { kind: 'permit', seq: 3 } } });
  assert.ok(first.ok);
  r.clock.now = at + 14_000;
  const rewrapped = await connection(turn.ownerMembershipId, r.member.contextId);
  const replay = await r.link({ op: 'exchange',
    member: { ...rewrapped, expectedRevision: r.member.revision, authorizedAt: r.clock.now },
    request: { job: r.job, command: { kind: 'permit', seq: 3 } } });
  assert.ok(replay.ok && replay.memberRevision === r.member.revision);
  assert.equal(r.grant()!.member!.authorizedAt, at);
  r.clock.now = at + 16_000;
  assert.equal(await r.spend(), 520);
  assert.equal(r.grant()!.spent, 1);
});

for (const mode of ['future claim', 'future permit', 'older permit', 'backwards clock']) {
  test('no early or stale member authority on ' + mode, async t => {
    const r = await runtime(t);
    const member = { ...r.member, authorizedAt: r.clock.now };
    const result = await r.link({ op: 'claim', turn, member: mode === 'future claim' ?
      { ...member, authorizedAt: r.clock.now + 1_001 } : member, request: { job: r.job, command: startCommand } });
    if (mode === 'future claim') return assert.ok(!result.ok);
    assert.ok(result.ok);
    const authorizedAt = r.clock.now + (mode === 'future permit' ? 1_001 : mode === 'older permit' ? -1 : 0);
    const permit = await r.link({ op: 'exchange', member: { ...member, authorizedAt, expectedRevision: member.revision },
      request: { job: r.job, command: { kind: 'permit', seq: 1 } } });
    if (mode !== 'backwards clock') return assert.ok(!permit.ok);
    assert.ok(permit.ok);
    r.clock.now = authorizedAt - 1_001;
    assert.equal(await r.spend(), 520);
    assert.equal(r.grant()!.spent, 0);
  });
}

for (const source of ['changed', 'missing']) test('Slack refuses a ' + source + ' member decision mid-turn', async t => {
  const f = await state(t);
  const host = engineHost(undefined, f.slack.turnJobId);
  const step = () => engineStepRefusal({
    ...f.slack, authorizeSource: host.authorizeSource, authority: {
      staged: () => ({ ...f.slack, runtimePlan: f.plan }),
      route: () => ({ agentId: f.agent.id, ownerMembershipId: f.payer, engine: 'claude-code' }),
      check: async request => f.check(request),
    },
  });
  assert.equal(await step(), undefined);
  if (source === 'changed') await f.save(f.member);
  else {
    Object.assign(f.env, operatorMode);
    assert.ok(f.reject(f.member));
    assert.equal(f.check(), 'allowed');
  }
  assert.equal(await step(), 'route_changed');
});

test('host requires a known claim revision before permit and a member acknowledgement on claim', async () => {
  let calls = 0;
  const host = engineHost(undefined, turn.turnJobId, { sandbox: { async engineLink() {
    calls++;
    return { ok: true, spent: 0, reply: {} };
  } } });
  assert.ok(host.authorizeSource!(await connection()));
  const session = host.open(turn, jobFor().expiresAt);
  await assert.rejects(session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } }));
  assert.equal(calls, 0);
  await assert.rejects(session.exchange({ job: session.job, command: startCommand }));
  assert.equal(calls, 1);
});

test('the source reader independently rejects a hosted scope and a misplaced row', async t => {
  const f = await state(t);
  const { scopeInstallationEnv } = await import('../src/config/installation-scope.ts');
  const hosted = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, { installationId });
  assert.throws(() => f.source.rejectEngineCredential(f.stores, hosted, f.payer, ''), /invalid_engine_credential/);
  const row = f.stores.settings.getEncryptedCredentialRevision(f.key)!;
  t.mock.method(f.stores.settings, 'getEncryptedCredentialRevision', () => ({ ...row, key: 'wrong' }));
  assert.throws(() => f.check(), /invalid_engine_credential/);
});

test('operator payment requires explicit standalone QA consent and never overrides a stored member', async t => {
  const f = await state(t);
  Object.assign(f.env, operatorMode);
  const decision = f.check();
  assert.ok(typeof decision === 'object' && decision.member.contextId === f.member.contextId);
  const r = await runtime(t, 200, false);
  const claim = { ...turn, ownerMembershipId: f.payer };
  const job = { ...r.job, fundingId: f.payer };
  const { member } = decision;
  assert.ok((await r.link({ op: 'claim', turn: claim, member, request: { job, command: startCommand } })).ok);
  assert.ok((await r.link({ op: 'exchange', member: { ...member, expectedRevision: member.revision },
    request: { job, command: { kind: 'permit', seq: 1 } } })).ok);
  assert.equal(await r.spend(), 520);
  assert.equal(r.seen.sends, 0);
  assert.ok(f.reject(member));
  assert.equal(f.check(), 'allowed');
  for (const override of [{ CHICKPEA_ENV_TARGET: 'production' }, { CHICKPEA_ENV_CLAIM_NONCE: '' },
    { CHICKPEA_TENANCY: 'installation' }, { CHICKPEA_ENGINE_MEMBER_KEY_ID: 'engine_fixture' },
    { CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: undefined }]) {
    bindTurnPayerEnv(() => ({ ...f.env, ...override }));
    assert.equal(f.stores.config.turnFunding(f.agent.id).kind, 'unavailable');
  }
});

for (const change of ['ordinary', 'codex', 'generic delete', 'disconnect on Codex']) {
  test('missing member funding stays unavailable until reconnect after ' + change, async t => {
    const f = await state(t);
    const { config, settings, identity } = f.stores;
    // The intermediate Codex choice is available only with independent QA consent.
    if (change === 'codex' || change === 'disconnect on Codex') Object.assign(f.env, codexOperatorMode);
    f.db.run("UPDATE routine_runs SET status = 'failed' WHERE id = ?", f.subject.occurrenceId);
    const select = async (engine: 'ordinary' | 'codex' | 'claude-code') => {
      const result = await config.changeAgentFunding({
        agentId: f.agent.id, actorMembershipId: f.payer, expectedRevision: config.getAgent(f.agent.id).revision,
        expectedComparison: (await config.getAgentFunding(f.agent.id, f.payer)).comparison,
        choice: engine === 'ordinary' ? { kind: 'ordinary' } : { kind: 'engine', engine,
          modelPin: engine === 'codex' ? 'openai/gpt-6.1-terra' : f.plan.model },
      });
      assert.equal(result.outcome, 'written');
      assert.equal(config.turnFunding(f.agent.id).kind, engine === 'codex' ? 'engine' : engine === 'ordinary' ? 'ordinary' : 'unavailable');
    };
    const actor = { ...identity.getMembership(f.payer)!, membershipId: f.payer };
    if (change === 'disconnect on Codex') await select('codex');
    if (change === 'generic delete') assert.ok(settings.deleteEncryptedCredentialRevision(f.key, f.member.revision));
    else {
      assert.ok('status' in credentials.engineConnection(f.db, f.stores, f.env,
        { kind: 'disconnect', actor, expectedVersion: f.member.contextId }));
      if (change === 'ordinary' || change === 'codex') await select(change);
      await select('claude-code');
    }
    assert.equal(config.turnFunding(f.agent.id).kind, 'unavailable');
    const prepared = credentials.engineConnection(f.db, f.stores, f.env, { kind: 'prepare', actor, expectedVersion: null });
    assert.ok('prepared' in prepared);
    const connected = credentials.engineConnection(f.db, f.stores, f.env, { kind: 'save', actor, expectedVersion: null,
      prepared: prepared.prepared, sealed: await connection(f.payer) });
    assert.ok('status' in connected && connected.status.state === 'connected');
    assert.equal(config.turnFunding(f.agent.id).kind, 'engine');
  });
}

test('Stop drops the envelope before dispatch to the daemon', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  let fenced = false;
  r.container.state.beforeFetch = async () => { fenced = !r.grant()?.member; };
  await r.progress(r.job, { kind: 'stop' });
  assert.ok(fenced);
});

test('erase removes any remaining envelope even after an interrupted stop', async t => {
  const r = await runtime(t);
  assert.ok((await r.launch()).ok);
  await r.progress(r.job, { kind: 'stop' });
  r.grant()!.member = r.member;
  await r.progress(r.job, { kind: 'erase' });
  assert.ok(!r.grant()?.member);
});

const codexSwitch = 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED';

for (const [reason, override] of Object.entries({
  absent: { [codexSwitch]: undefined }, invalid: { [codexSwitch]: 'yes' },
  'Claude only': { ...operatorMode, [codexSwitch]: undefined }, production: { CHICKPEA_ENV_TARGET: 'production' },
  unclaimed: { CHICKPEA_ENV_CLAIM_NONCE: '' }, hosted: { CHICKPEA_TENANCY: 'installation' },
  selector: { CHICKPEA_ENGINE_MEMBER_KEY_ID: 'engine_fixture' },
})) test('Codex funding is unavailable for ' + reason, async t => {
  const f = await fixture(t, true, 'codex');
  const env = { ...f.env, ...codexOperatorMode };
  const { config } = f.stores;
  bindTurnPayerEnv(() => env);
  const initial = await config.getAgentFunding(f.agent.id, f.payer);
  assert.equal(initial.kind, 'engine');
  Object.assign(env, override);
  assert.deepEqual(await config.getAgentFunding(f.agent.id, f.payer), { kind: 'unavailable', comparison: initial.comparison });
  assert.equal(config.scheduleRoute(f.agent.id, f.payer), 'unavailable');
  const reply = config.turnFunding(f.agent.id);
  assert.ok(reply.kind === 'unavailable' && reply.creator === f.payer);
  const check = () => checkEngineAuthority(f.stores, f.slack, env);
  if (reason === 'hosted') assert.throws(check, { code: 'installation_context_missing' });
  else assert.notEqual(check(), 'allowed');
});

test('Codex authority rechecks the actual invocation even with a funded store read', async t => {
  const f = await fixture(t, true, 'codex');
  const { authorizeEngineSource } = await import('../src/config/engine-source.ts');
  const env = { ...f.env, ...codexOperatorMode };
  bindTurnPayerEnv(() => env);
  for (const request of [f.subject, f.slack]) {
    assert.equal(authorizeEngineSource(f.stores, env, request), 'allowed');
    assert.notEqual(authorizeEngineSource(f.stores, { ...env, [codexSwitch]: undefined }, request), 'allowed');
  }
});

for (const keys of [['codex'], ['codex-refresh'], ['codex-pending'], ['codex', 'codex-refresh']]) {
  test('opaque Codex keys block only their owner: ' + keys.join(' and '), async t => {
    const f = await fixture(t, true, 'codex');
    const env = { ...f.env, ...codexOperatorMode };
    bindTurnPayerEnv(() => env);
    const { config, settings } = f.stores;
    const { authorizeEngineSource } = await import('../src/config/engine-source.ts');
    const put = (owner: string) => {
      for (const key of keys) f.db.run(`INSERT INTO app_encrypted_credential_revisions
        VALUES (?, '', '', 0, '', '', '', '', 0, 0)`, 'engine_subscription.' + key + '.' + owner);
    };
    t.mock.method(settings, 'getEncryptedCredentialRevision', () => assert.fail('decoded a Codex credential'));
    put(f.payer + '_other');
    assert.equal(config.turnFunding(f.agent.id).kind, 'engine');
    assert.equal(authorizeEngineSource(f.stores, env, f.slack), 'allowed');
    put(f.payer);
    assert.equal(config.turnFunding(f.agent.id).kind, 'unavailable');
    assert.equal((await config.getAgentFunding(f.agent.id, f.payer)).kind, 'unavailable');
    assert.notEqual(authorizeEngineSource(f.stores, env, f.subject), 'allowed');
    assert.notEqual(authorizeEngineSource(f.stores, env, f.slack), 'allowed');
  });
}

test('single-engine operator fixtures grant only the selected switch', () => {
  assert.ok(!Object.hasOwn(operatorMode, 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED'));
  assert.ok(!Object.hasOwn(codexOperatorMode, 'CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED'));
});
