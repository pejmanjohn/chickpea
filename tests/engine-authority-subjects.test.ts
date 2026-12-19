import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';

for (const [change, decision] of [
  ['membership', 'member_inactive'], ['overlay', 'member_inactive'], ['binding', 'member_inactive'],
  ['memory', 'memory_changed'], ['agent', 'agent_changed'], ['funding', 'agent_changed'], ['MCP', 'connection_changed'],
] as const) {
  test('Slack and occurrence authority both observe a changed ' + change, async t => {
    const { stores, slack, subject, db, env, payer, account, agent } = await fixture(t);
    const check = (expected: string) => {
      for (const request of [slack, { ...slack, kind: 'slack_turn' as const }, subject]) {
        assert.equal(checkEngineAuthority(stores, request, env), expected);
      }
    };
    check('allowed');
    switch (change) {
      case 'membership': db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
      case 'overlay': stores.identity.setMembershipAccessOverlay({
        membershipId: payer, organizationId: stores.identity.getOrganization()!.id, accessStatus: 'suspended',
      }); break;
      case 'binding': t.mock.method(stores.identity, 'resolveSlackIdentity', () => undefined); break;
      case 'memory': stores.memory.putAgentMemory({ agentId: agent.id, expectedRevision: 0, body: 'New' }, 'system'); break;
      case 'agent': stores.config.updateAgent(agent.id, { instructions: 'Edited' }, agent.revision, 'system'); break;
      case 'funding': stores.config.suspendAgentFunding(agent.id, 'other_editor'); break;
      case 'MCP': stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system'); break;
    }
    check(decision);
  });
}

test('only the winning attempt and persisted submission have authority until first settlement', async t => {
  const { db, stores, env, subject, slack, attach, settle, control } = await fixture(t, false);
  const check = () => checkEngineAuthority(stores, subject, env);
  assert.equal(check(), 'turn_ended');
  attach();
  assert.equal(check(), 'allowed');
  for (const wrong of [{ attemptId: 'other' }, { instanceId: 'other' }, { submissionId: 'other' },
    { occurrenceId: 'other' }, { early: {} }, { v: 2 }]) {
    assert.notEqual(checkEngineAuthority(stores, { ...subject, ...wrong } as typeof subject, env), 'allowed');
  }
  assert.notEqual(checkEngineAuthority(stores, { ...slack, kind: 'unknown' } as never, env), 'allowed');
  assert.notEqual(checkEngineAuthority(stores, subject, { ...env, CHICKPEA_NATIVE_ENGINES: '[]' }), 'allowed');
  const receipt = (id: string) => db.run(
    "UPDATE routine_run_admissions SET flue_agent_receipt_json = json_set(flue_agent_receipt_json, '$.submissionId', ?)", id);
  receipt('other');
  assert.equal(check(), 'turn_ended');
  receipt(subject.submissionId);
  assert.equal(check(), 'allowed');
  assert.equal(settle().status, 'running');
  assert.equal(check(), 'turn_ended');
  assert.equal(checkEngineAuthority(stores, slack, env), 'allowed');
  control('pause');
  assert.equal(stores.routines.claimDelivery({
    occurrenceId: subject.occurrenceId, at: START, leaseUntil: START + 10,
  }), 'superseded');
});

test('only an exact versioned execution reply permits an occurrence authority call, never a Slack allow', async t => {
  const { subject, stores, env } = await fixture(t);
  const { lookupOccurrenceExecution, executionReply } = await import('../src/routines/engine-execution.ts');
  const { instanceId, submissionId } = subject;
  let calls = 0;
  let reply: unknown;
  let decision: unknown = 'allowed';
  const stub = {
    async routinesExecute(request: RoutineRpcRequest) {
      assert.deepEqual(request, { kind: 'engine_execution', v: 1, instanceId, submissionId });
      return { ok: true, value: reply };
    },
    async engineAuthority(request: typeof subject) {
      calls++;
      assert.deepEqual(request, subject);
      return { ok: true, value: decision };
    },
  } as unknown as TagStateRpc;
  const lookup = () => lookupOccurrenceExecution(stub, instanceId, submissionId);
  assert.equal(await lookupOccurrenceExecution({} as TagStateRpc, instanceId, submissionId), undefined);
  const answer = executionReply(stores.routines, { kind: 'engine_execution', v: 1, instanceId, submissionId });
  for (reply of [undefined, {}, { kind: 'agent_dispatch', envelope: {} }, { ...answer, v: 2 }, { ...answer, execution: null }]) {
    assert.equal(await lookup(), undefined);
  }
  assert.equal(calls, 0);
  reply = answer;
  const execution = await lookup();
  assert.ok(execution);
  for (decision of ['allowed', undefined, {}, { kind: 'occurrence', v: 2, decision: 'allowed' }]) {
    assert.equal(await execution.check(), 'turn_ended');
  }
  decision = { kind: 'occurrence', v: 1, decision: checkEngineAuthority(stores, subject, env) };
  assert.equal(await execution.check(), 'allowed');
  assert.equal(calls, 5);
});

test('winning prepare owns one private job through reattachment and bounds it by the occurrence deadline', async t => {
  const { state, marker, prepare, stores, subject } = await fixture(t);
  const first = state();
  assert.match(first.firstJobId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first, { ...marker, firstJobId: first.firstJobId });
  assert.equal(prepare(), 'started');
  assert.deepEqual(state(), first);
  assert.doesNotMatch(JSON.stringify(stores.routines.listRuns()), /engine_run_json|firstJobId|requesterMembershipId/);
  assert.equal(stores.routines.findRunningAgentDispatch(subject.instanceId), undefined);
  const { executionReply } = await import('../src/routines/engine-execution.ts');
  const { execution } = executionReply(stores.routines, { kind: 'engine_execution', v: 1,
    instanceId: subject.instanceId, submissionId: subject.submissionId });
  assert.equal(execution?.expiresAt, START + 60_000);
  assert.equal(execution?.firstJobId, first.firstJobId);
});

test('the same payer edits bridge the frozen revision for Slack and occurrence authority only with matching receipts', async t => {
  const { agent, stores, subject, env, payer, slack } = await fixture(t);
  const { executionReply, lookupOccurrenceExecution } = await import('../src/routines/engine-execution.ts');
  const { instanceId, submissionId } = subject;
  const execution = await lookupOccurrenceExecution({
    async routinesExecute(input: RoutineRpcRequest) {
      assert.ok(input.kind === 'engine_execution');
      return { ok: true, value: executionReply(stores.routines, input) };
    },
    async engineAuthority(input: typeof subject) {
      return { ok: true, value: { kind: 'occurrence', v: 1, decision: checkEngineAuthority(stores, input, env) } };
    },
  } as unknown as TagStateRpc, instanceId, submissionId);
  assert.ok(execution);
  const editor = { kind: 'creator' as const, membershipId: payer };
  const first = stores.config.updateAgent(agent.id, { instructions: 'First' }, agent.revision, editor);
  const second = stores.config.updateAgent(agent.id, { instructions: 'Second' }, first.revision, editor);
  const receipt = (expectedRevision: number, actorMembershipId = payer) => ({
    actorMembershipId, status: 'completed',
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: agent.id, expectedRevision }],
    result: { outcomes: [{ itemId: 'edit', disposition: 'applied',
      changed: [{ kind: 'agent', id: agent.id, revision: expectedRevision + 1 }] }] },
  });
  const records = new Map([
    ['first', receipt(agent.revision)], ['second', receipt(first.revision)], ['foreign', receipt(agent.revision, 'other')],
  ]);
  t.mock.method(stores.management, 'getRequest', (id: string) => records.get(id));
  const check = async (expected: string, editOperationIds?: string[]) => {
    assert.equal(checkEngineAuthority(stores, editOperationIds ? { ...slack, editOperationIds } : slack, env), expected);
    assert.equal(await execution.check(undefined, editOperationIds), expected);
  };
  await check('agent_changed');
  await check('agent_changed', ['foreign', 'second']);
  await check('agent_changed', ['second', 'first']);
  await check('allowed', ['first', 'second']);
  await check('agent_changed');
  stores.config.updateAgent(agent.id, { instructions: 'Separate edit' }, second.revision, editor);
  await check('agent_changed', ['first', 'second']);
});
