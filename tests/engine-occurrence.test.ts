import { scopedCall } from './fixtures/engine-container.ts';
import { claudeSource, codexSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { engineSandboxId, engineOwnerId, occurrenceId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import { placeholder as freshPlaceholder } from '../src/sandbox/native/engine-grant.ts';
import * as hosts from '../src/sandbox/native/engine-host.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';

function fixture(t: TestContext, engine: 'claude-code' | 'codex' = 'claude-code') {
  const runtime = setup(t);
  const { clock, link } = runtime;
  const calls: EngineLinkCall[] = [];
  const sandbox = { async engineLink(call: EngineLinkCall) { calls.push(call); return link(call); } };
  const target = { occurrenceId: occurrenceId(turn.turnJobId), instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
    agentId: turn.agentId, runsAsMembershipId: 'member_owner', engine,
    model: engine === 'codex' ? 'openai/gpt-5.5' : 'anthropic/claude-sonnet-4-6',
    firstJobId: randomUUID(), expiresAt: clock.now + 900_000 };
  const host = hosts.occurrenceHost(undefined, target, { sandbox });
  host.authorizeSource(engine === 'codex' ? codexSource : claudeSource);
  const timing = new hosts.MainTiming();
  const start = async () => {
    host.authorizeSource({ ...(engine === 'codex' ? codexSource : claudeSource), authorizedAt: clock.now });
    const session = host.open(timing);
    assert.notEqual(timing.launchRef, target.firstJobId);
    await session.exchange({ job: session.job, command: startCommand });
    await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
    return session;
  };
  return { ...runtime, target, calls, host, sandbox, start };
}

test('Slack cannot address a scheduled engine, including with the encoded reference', () => {
  assert.throws(() => hosts.engineHost(undefined, 'occurrence/v1/' + turn.turnJobId));
});

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' cold occurrence keeps one owner seat, first job, expiry and budget through replacements', async t => {
    const { container, deps, clock, target, calls, egress, start, grant, sandbox } = fixture(t, engine);
    container.state.holdTools = true;
    const owner = t.mock.method(deps, 'owner');
    let session = await start();
    const first = session.job;
    assert.equal(first.submissionId, target.firstJobId);
    assert.equal(first.expiresAt, target.expiresAt);
    assert.match(first.hostId, /^turn\/v2\/[0-9a-f]{64}$/);
    assert.notEqual(first.hostId, engineSandboxId(target.occurrenceId));
    const claim = calls[0]!;
    assert.ok(claim.op === 'claim' && !claim.attachBy);
    assert.equal(claim.turn.turnJobId, 'occurrence/v1/' + target.occurrenceId);
    assert.equal(engineSandboxId(claim.turn.turnJobId), first.hostId);
    assert.notEqual(engineSandboxId(claim.turn.turnJobId, 'other'), first.hostId);
    assert.equal(owner.mock.calls[0]!.arguments[0], engineOwnerId('synthetic_installation'));
    const retry = hosts.occurrenceHost(undefined, target, { sandbox });
    retry.authorizeSource(engine === 'codex' ? codexSource : claudeSource);
    const observer = retry.open();
    assert.deepEqual(observer.job, first);
    await observer.exchange({ job: observer.job, command: startCommand });
    assert.equal(container.launches.length, 1);
    const model = claim.turn.apiModel;
    for (const count of [16, 16, 1, 0]) {
      const placeholder = container.launches.at(-1)!.placeholder;
      for (let i = 0; i < count; i++) {
        const seq = 2 * i + 1;
        if (i) await session.exchange({ job: session.job, command: { kind: 'permit', seq } });
        const spend = () => egress({ op: 'spend', placeholder, model, seq });
        assert.equal((await spend()).allow, true);
        assert.equal((await spend()).allow, false);
      }
      if (!count) break;
      for (const kind of ['stop', 'erase'] as const) await session.exchange({ job: session.job, command: { kind } });
      clock.now += 210_000;
      session = await start();
      assert.equal(session.job.expiresAt, first.expiresAt);
      assert.equal(session.job.hostId, first.hostId);
    }
    const placeholder = container.launches.at(-1)!.placeholder;
    assert.equal(grant()?.spent, 33);
    assert.equal((await egress({ op: 'spend', placeholder, model })).allow, true);
    assert.equal(grant()?.launches, 4);
    grant()!.spent = 65_536;
    await session.exchange({ job: session.job, command: { kind: 'permit', seq: 3 } });
    assert.equal((await egress({ op: 'spend', placeholder, model })).allow, false);
    assert.ok(!calls.some(call => call.op === 'prepare'));
    clock.now = first.expiresAt;
    assert.equal((await egress({ op: 'check', placeholder })).allow, false);
  });
}

test('a scheduled claim cannot prepare, attach early or exceed a full owner pool', async t => {
  const { host, deps, link, clock, container, target } = fixture(t);
  const logs = t.mock.method(console, 'info', () => {});
  const turn = host.turn;
  assert.equal((await link({ op: 'prepare', turn, engine: 'claude-code', readyBy: clock.now + 1000 })).ok, false);
  const request = { job: host.open().job, command: startCommand };
  assert.equal((await link({ op: 'claim', turn, occurrenceReport: 1, request, attachBy: clock.now + 1000 })).ok, false);
  deps.owner = () => ({
    async claim(_ref, _expires, cap) { assert.equal(cap, 4); return { ok: false, reason: 'capacity' }; },
    async release() {},
  });
  assert.deepEqual(await link({ op: 'claim', turn, occurrenceReport: 1, request }), { ok: false, reason: 'capacity' });
  assert.equal(container.calls.started.length, 0);
  assert.ok(logs.mock.callCount() > 0);
  assert.ok(!JSON.stringify(logs.mock.calls.map(call => call.arguments)).includes(target.firstJobId));
});

test('Stop by first job revokes a replacement while its tool is pending, even after a host restart', async t => {
  const { start, egress, target, sandbox, container, link, host } = fixture(t);
  const first = await start();
  for (const kind of ['stop', 'erase'] as const) await first.exchange({ job: first.job, command: { kind } });
  const next = await start();
  const placeholder = container.launches.at(-1)!.placeholder;
  const release = { op: 'release' as const, turn: host.turn, first: first.job, opened: [first.job.submissionId] };
  assert.equal((await link(release)).ok, false);
  assert.equal((await egress({ op: 'check', placeholder })).allow, true);
  assert.equal(await hosts.occurrenceHost(undefined, target, { sandbox }).stop(), true);
  assert.equal((await egress({ op: 'check', placeholder })).allow, false);
  await assert.rejects(next.exchange({ job: next.job, command: { kind: 'result', seq: 2, output: 'late' } }));
});

test('a scheduled Stop before cold claim fences the delayed first job', async t => {
  const { start, target, sandbox, container } = fixture(t);
  assert.equal(await hosts.occurrenceHost(undefined, target, { sandbox }).stop(), true);
  await assert.rejects(start);
  assert.equal(container.calls.started.length, 0);
});

test('eviction between cold claim and permit loses the projection and leaves nothing spendable', async t => {
  const { host, container, restart, egress } = fixture(t);
  const session = host.open();
  assert.equal((await egress({ op: 'spend', placeholder: freshPlaceholder(host.turn), model: turn.apiModel })).allow, false);
  await session.exchange({ job: session.job, command: startCommand });
  const placeholder = container.launches[0]!.placeholder;
  const spend = () => egress({ op: 'spend', model: turn.apiModel, placeholder });
  assert.equal((await spend()).allow, false);
  restart();
  await assert.rejects(session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } }));
  assert.equal((await spend()).allow, false);
  assert.deepEqual(container.inputs, []);
});

test('a misdirected occurrence prepare cannot pop a spare', async t => {
  const { SpareRouter } = await import('../src/sandbox/native/engine-spare.ts');
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const { storage, deps, clock } = setup(t);
  const router = new SpareRouter({
    storage, here: () => true, configured: () => true, eligible: () => true,
    owner: () => assert.fail('tried to pop'), engine: () => assert.fail('tried to forward'),
  }, deps, new EngineState(deps));
  assert.equal((await router.link(scopedCall({ op: 'prepare', engine: 'claude-code', readyBy: clock.now + 1000,
    turn: { ...turn, turnJobId: 'occurrence/v1/' + turn.turnJobId } }))).ok, false);
  assert.equal(storage.route, undefined);
});

test('the same transcript accepted by Slack cannot seed a schedule', async t => {
  const { host, link } = fixture(t);
  const command = { ...startCommand, turn: { ...startCommand.turn, history: { omitted: 1, items: [] } } };
  assert.deepEqual(await link({ op: 'claim', turn: host.turn, occurrenceReport: 1, request: {
    job: host.open().job, command,
  } }), { ok: false, reason: 'no_grant' });
  const slack = setup(t);
  const job = jobFor(slack.clock.now + 15_000);
  assert.ok((await slack.link({ op: 'claim', turn, request: { job, command } })).ok);
});
