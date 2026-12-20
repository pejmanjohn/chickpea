import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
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

async function runtime(t: TestContext, status = 200, provisioned = true, summary = false) {
  const logs: string[] = [];
  for (const method of ['warn', 'error', 'info', 'log'] as const) t.mock.method(console, method, (...args: unknown[]) => logs.push(JSON.stringify(args)));
  const r = setup(t, summary ? async () => ({
    async execute(input, permit) {
      assert.equal(input.reads.length, 0);
      await permit();
      assert.equal(await spend(), 200);
      return 'Checkpoint.';
    },
    async stop() { return true; },
    async erase() {},
  }) : undefined);
  const job = jobFor();
  const member = await connection();
  const seen = { operator: 0, opens: 0, sends: 0, correct: true };
  const outbound = engineOutbound({ now: Date.now, async fetch(_url, init) {
    seen.sends++;
    seen.correct &&= new Headers(init?.headers).get('authorization') === 'Bearer ' + marker && r.storage.synced && !!r.grant()?.spent;
    return new Response(status === 200 ? 'data: {"type":"message_start","message":{"id":"msg","usage":{"input_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":2}}\n\n' : status === 401 ? new ReadableStream() : '{}', { status });
  } });
  const spend = async (): Promise<number> => {
    const response = await outbound(new Request('https://api.anthropic.com' + messages.url, {
      method: 'POST', headers: { ...messages.headers, authorization: 'Bearer ' + r.container.launches.at(-1)!.placeholder },
      body: JSON.stringify(messages.body),
    }), {
      ENGINE: { idFromString: String, get: () => ({ engineEgress: r.egress }) },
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
  return { ...r, member, spend, seen, launch, job };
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
  let authorized: string | undefined;
  assert.equal(checkEngineAuthority(f.stores, f.slack, f.env, owner => { authorized = owner; }), 'allowed');
  assert.ok(authorized === f.payer, 'authorized Claude creator reaches the connection reader');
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
