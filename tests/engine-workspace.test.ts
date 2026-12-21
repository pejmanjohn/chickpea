import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as v from 'valibot';
import { engineLinkCall, type EngineGrant } from '../src/sandbox/native/engine-contract.ts';
import { authorizeEgress, launchGrant } from '../src/sandbox/native/engine-grant.ts';
import { jobFor, startCommand, turn } from './fixtures/engine-container.ts';
import { installation, scopeOf, workspaceSource } from './fixtures/workspace-source.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';

test('new claims and permits require a strict workspace source inside the old strict projection', async () => {
  const source = await workspaceSource();
  const job = jobFor();
  const claim = { op: 'claim', turn: { ...turn, installation, connection: sourceGeneration(source) }, request: { job, command: startCommand } };
  const permit = { op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } };
  for (const input of [claim, permit]) {
    const call = { ...input, deploymentId: installation, source, ...(input === permit && { expectedRevision: source.revision }) };
    const old = v.strictObject({ op: v.string(), request: v.unknown(), turn: v.optional(v.unknown()), member: v.optional(v.unknown()),
      installationId: v.optional(v.string()), deploymentId: v.optional(v.string()) });
    assert.ok(v.is(old, input));
    assert.equal(v.is(old, call), false);
    assert.equal(v.is(engineLinkCall, input), false);
    assert.ok(v.is(engineLinkCall, call));
    for (const patch of [{ source: undefined }, { member: {} }, { extra: 1 }, { deploymentId: 'foreign' },
      { source: { ...source, source: 'member' } }, { source: { ...source, source: 'operator' } },
      { source: { ...source, accessEnvelope: undefined } }, { source: { ...source, extra: true } }]) {
      assert.ok(!v.is(engineLinkCall, { ...call, ...patch }));
    }
  }
});

test('legacy grants cannot spend and a workspace permit cannot spend twice', async () => {
  const source = await workspaceSource();
  const job = jobFor();
  const input = v.parse(engineLinkCall, { op: 'claim', deploymentId: installation, source,
    turn: { ...turn, installation, connection: sourceGeneration(source) }, request: { job, command: startCommand } });
  assert.ok(input.op === 'claim');
  const grant = launchGrant(input, 'synthetic', job.expiresAt);
  assert.ok(typeof grant !== 'string');
  grant.permittedSeq = 1;
  const spend = { op: 'spend', seq: 1, placeholder: grant.placeholder, model: turn.apiModel, ...scopeOf(source) } as const;
  assert.ok(!authorizeEgress({ ...grant, version: undefined } as unknown as EngineGrant, spend).allow);
  assert.ok(!authorizeEgress(grant, { ...spend, deploymentId: 'foreign' }).allow);
  assert.ok(authorizeEgress(grant, spend).allow);
  assert.ok(!authorizeEgress(grant, spend).allow);
  assert.equal(grant.spent, 1);
});

for (const cleanup of ['stop', 'erase', 'release', 'relay'] as const) test('a pre-cutover grant accepts only scoped reports and ' + cleanup, async t => {
  const { setup } = await import('./fixtures/engine-container.ts');
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const f = setup(t);
  const { job, placeholder } = await f.started();
  const grant = f.grant()!;
  const legacyTurn = { ...turn, ownerMembershipId: 'former_payer' };
  const first = { ...job, fundingId: legacyTurn.ownerMembershipId };
  for (const key of ['version', 'source', 'generationDigest', 'bindingDigest', 'seal']) Reflect.deleteProperty(grant, key);
  Object.assign(grant, { turn: legacyTurn, first, job: first, spentSeq: 1, spent: 1, permittedSeq: 3 });
  const state = new EngineState(f.deps);
  assert.equal((await state.egress({ op: 'check', placeholder })).allow, false);
  const source = await workspaceSource();
  assert.equal((await state.egress({ op: 'spend', placeholder, seq: 3, model: turn.apiModel, ...scopeOf(source) })).allow, false);
  assert.equal(f.grant()!.spent, 1);
  const report = { seq: 1, state: 'final' as const, responseId: 'fixture', usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } };
  assert.equal((await state.egress({ op: 'report', placeholder, deploymentId: 'other', report })).allow, false);
  assert.equal((await state.egress({ op: 'report', placeholder, deploymentId: installation, report })).allow, true);
  assert.equal((await state.link({ op: 'exchange', request: { job: first, command: { kind: 'poll' } } })).ok, false);
  const release = { op: 'release' as const, deploymentId: installation, turn: legacyTurn, first, opened: [first.submissionId] };
  assert.equal((await state.link({ ...release, deploymentId: 'other' })).ok, false);
  if (cleanup === 'relay') {
    const { SpareRouter } = await import('../src/sandbox/native/engine-spare.ts');
    const readyBy = Date.now() + 1000;
    const binding = { ref: first.hostId, readyBy, expiresAt: first.expiresAt,
      ticket: { owner: 'a'.repeat(64), id: crypto.randomUUID(), engine: 'claude-code' as const } };
    f.storage.route = { kind: 'bound', bound: binding };
    const router = new SpareRouter({ storage: f.storage, here: () => true, eligible: () => false, configured: () => false,
      owner: () => assert.fail('legacy checkout'), engine: () => assert.fail('legacy launch') }, f.deps, state);
    const prepare = { op: 'prepare' as const, engine: 'claude-code' as const, readyBy, turn: legacyTurn };
    const action = { op: 'forward' as const, binding, prepare, call: release };
    assert.equal((await router.spare({ ...action, binding: { ...binding, expiresAt: 1 } })).ok, false);
    assert.equal((await router.spare({ ...action, call: { op: 'exchange', request: { job: first, command: { kind: 'poll' } } } })).ok, false);
    assert.equal((await router.spare(action)).ok, true);
  } else assert.equal((await state.link(cleanup === 'release' ? release : {
    op: 'exchange', deploymentId: installation, request: { job: first, command: { kind: cleanup } },
  })).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.container.api.running, false);
  assert.equal(f.container.calls.killed, 1);
});

for (const scope of ['connection', 'installation']) test('a replaced ' + scope + ' cannot adopt a parked blank or silently launch cold', async t => {
  const { setup, scopedCall } = await import('./fixtures/engine-container.ts');
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const f = setup(t);
  const state = new EngineState(f.deps);
  const prepared = scopedCall({ op: 'prepare', turn, engine: 'claude-code', readyBy: Date.now() + 5000 });
  assert.ok((await state.link(prepared)).ok);
  const replacement = await workspaceSource('anthropic', scope === 'connection' ? installation : 'different_installation');
  const claim = scopedCall({ op: 'claim', turn, request: { job: jobFor(), command: startCommand } }, f.clock.now, replacement);
  assert.equal((await state.link(claim)).ok, false);
  assert.equal(f.grant(), undefined);
  assert.equal(f.container.launches.length, 1);
  assert.deepEqual(f.container.inputs, []);
});
