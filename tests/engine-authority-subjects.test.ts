import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import { enroll } from './fixtures/engine-binding.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';

for (const [change, decision] of [
  ['membership', 'member_inactive'], ['overlay', 'member_inactive'], ['binding', 'member_inactive'],
  ['memory', 'allowed'], ['agent', 'allowed'], ['MCP', 'allowed'],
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

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' recreating the same Agent id with the same payer and pin cannot authorize the deleted Agent’s job', async t => {
    const { stores, slack, env, agent, account, payer, db, plan, config, subject } = await fixture(t, true, engine);
    assert.equal(checkEngineAuthority(stores, slack, env), 'allowed');
    // End the occurrence so the replacement can enroll while the Slack job is still staged.
    db.run("UPDATE routine_runs SET status = 'failed', finished_at = started_at WHERE id = ?", subject.occurrenceId);
    stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system');
    assert.ok(stores.config.deleteAgent(agent.id));
    stores.config.createAgent({ id: agent.id, name: 'Replacement', instructions: 'Read.', enabled: true,
      creatorMembershipId: payer, lifecycle: 'active', model: plan.model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
    await enroll(config, agent.id, plan.model, engine);
    const funding = stores.config.turnFunding(agent.id);
    assert.ok(funding.kind === 'engine');
    assert.equal(funding.agentRevision, plan.configurationRevision?.agent);
    assert.notEqual(stores.config.getAgent(agent.id).credentialIncarnation, agent.credentialIncarnation);
    assert.equal(checkEngineAuthority(stores, slack, env), 'agent_changed');
  });

  test(engine + ' the staged turn, plan and payer each reject substitution of another active requester', async t => {
    const { stores, env, slack, payer } = await fixture(t, true, engine);
    const { resolution } = stores.identity.provisionSlackMember({ slackTeamId: slack.workspaceId, slackUserId: 'U23456789' });
    const other = resolution.membership.id;
    assert.equal(resolution.membership.status, 'active');
    assert.notEqual(other, payer);
    const request = { ...slack, actorMembershipId: other };
    const view = stores.turnJobs.runnerView(slack.turnJobId);
    const job = view.job!;
    t.mock.method(stores.turnJobs, 'runnerView', () => view);
    const check = () => checkEngineAuthority(stores, request, env);
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = other;
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = payer;
    job.runtimePlan!.actorMembershipId = other;
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = other;
    assert.equal(check(), 'agent_changed');
  });

  for (const change of ['clear', 'repin', 'owner', 'incarnation', 'route', 'inactive', 'delete'] as const) {
    test(engine + ' — a teammate edit preserves both frozen plans until the payer changes — ' + change, async t => {
      const { agent, db, stores, subject, env, slack, payer, account } = await fixture(t, true, engine);
      stores.config.updateAgent(agent.id, {}, agent.revision, { kind: 'member', membershipId: 'other' });
      const decide = () => [slack, subject].map(input => checkEngineAuthority(stores, input, env));
      assert.deepEqual(decide(), ['allowed', 'allowed']);
      for (const wrong of [{ workspaceId: 'other' }, { agentId: 'other' }]) {
        assert.notEqual(checkEngineAuthority(stores, { ...slack, ...wrong }, env), 'allowed');
      }
      switch (change) {
        case 'clear': db.run('DELETE FROM config_agent_funding WHERE agent_id = ?', agent.id); break;
        case 'repin':
          db.run("UPDATE config_agent_funding SET model_pin = ? WHERE agent_id = ?",
            engine === 'codex' ? 'openai/gpt-6.1-sol' : 'anthropic/claude-opus-4-6', agent.id);
          break;
        case 'owner': db.run("UPDATE config_agent_funding SET owner_membership_id = 'other'"); break;
        case 'incarnation': db.run("UPDATE config_agents SET credential_incarnation = ? WHERE id = ?",
          'agent_' + '0'.repeat(32), agent.id); break;
        case 'route': env.CHICKPEA_NATIVE_ENGINES = '[]'; break;
        case 'inactive': db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
        case 'delete':
          stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system');
          assert.ok(stores.config.deleteAgent(agent.id));
          break;
      }
      for (const result of decide()) assert.notEqual(result, 'allowed');
    });
  }
}
