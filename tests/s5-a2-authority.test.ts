import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineStepRefusal, liveEngineAuthority } from '../src/agents/engine-turn.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { checkEngineAuthority, type EngineAuthorityRequest } from '../src/config/engine-authority.ts';
import { resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { turnStopThreadKey } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

async function fixture(t: TestContext, early = false) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const ports = localGatewayAppStores(stores);
  const { turnJobs, config } = stores;
  const queued = turnJob('authority');
  const { turn, assignment } = queued;
  const { workspaceId } = turn;
  const owner = await createSlackOwner(ports.identity, { teamId: workspaceId, userId: turn.userId });
  const actorMembershipId = owner.membership.id;
  turn.actorMembershipId = actorMembershipId;
  const agentId = 'agent_sprout';
  const model = 'anthropic/claude-sonnet-4-6';
  let agent = config.createAgent({
    id: agentId, name: 'Sprout', instructions: 'Private instructions', enabled: true,
    creatorMembershipId: actorMembershipId, lifecycle: 'active', model,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await (await import('./fixtures/engine-binding.ts')).enroll(ports.config, agentId, model);
  agent = config.getAgent(agentId);
  Object.assign(assignment, { agent, agentId, model });
  const account = config.putConnectionAccount({
    id: 'connection_orders', providerId: 'orders-mcp', label: 'Orders', workspaceId,
    ownerKind: 'team', createdByMembershipId: actorMembershipId, secretRefId: 'secret_orders', lifecycle: 'ready',
    policy: early ? {
      kind: 'api', allowedHosts: ['api.example.test'], pathPrefixes: ['/'],
      headerName: 'Authorization', allowedMethods: ['GET'], authMode: 'credential',
    } : {
      kind: 'mcp', url: 'https://203.0.114.10/mcp', transport: 'streamable-http', authMode: 'none',
      headerNames: [], discoveredTools: [{ name: 'lookup' }], allowedTools: ['lookup'],
      toolPolicies: { lookup: { effect: 'read' } },
    },
  }, 0, 'system');
  config.putAgentConnectionBinding({
    agentId, connectionAccountId: account.id, providerId: account.providerId, allowedCapabilities: [], enabled: true,
  }, 'system');
  const route = { agentId, ownerMembershipId: actorMembershipId, engine: 'claude-code' as const };
  const env = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), ENGINE: unusedEngineBinding };
  useOfflineEngineLaneForTests(env);
  t.after(() => useOfflineEngineLaneForTests(undefined));
  const runtimePlan = compileRuntimePlanV2({
    turn, assignment, instructions: agent.instructions, memoryEpoch: 1, ...engineRuntimeModel(route, model),
    effectiveConnections: await resolveEffectiveConnectionAccounts({ config: ports.config, workspaceId, actorMembershipId, agentId }),
  });
  assert.equal(early ? runtimePlan.apiConnections.length : runtimePlan.mcpConnections.length, 1);
  turnJobs.enqueue(queued);
  const { instanceId } = turnJobs.freezeRuntimePlan(queued.id, runtimePlan);
  const envelope = turnJobs.prepareFlueDispatch(queued.id, 'Fixture', { generation: queued.id });
  const ids = { instanceId, submissionId: 'submission', turnJobId: queued.id };
  const requests: EngineAuthorityRequest[] = [];
  const reply = {
    async run(request: EngineAuthorityRequest): Promise<unknown> {
      return { ok: true, value: checkEngineAuthority(stores, request) };
    },
  };
  const authority = liveEngineAuthority({ TAG_STATE: { getByName: () => ({
    engineAuthority(request: EngineAuthorityRequest) {
      requests.push(structuredClone(request));
      return reply.run(request);
    },
  }) } });
  authority.route = () => route;
  authority.staged = () => ({ ...ids, runtimePlan });
  const context = { ...ids, authority };
  return { envelope, env, runtimePlan, ports, context, requests, reply, db, stores, queued, agent, account, actorMembershipId };
}

for (const [change, expected] of [
  ['related edit', 'agent_changed'], ['remove owner', 'member_inactive'], ['edit agent', 'agent_changed'], ['revoke connection', 'connection_changed'],
  ['suspend access', 'member_inactive'], ['remove Slack binding', 'member_inactive'],
  ['stop', 'turn_ended'], ['deliver', 'turn_ended'], ['replace memory', 'memory_changed'],
] as const) {
  test('the next authorization sees a live change after an await — ' + change, async t => {
    const { context, requests, db, stores, queued, agent, account, actorMembershipId } = await fixture(t);
    const { turnJobs, config } = stores;
    assert.equal(await engineStepRefusal(context), undefined, 'unique dispatch before receipt');
    turnJobs.recordFlueReceipt(queued.id, {
      submissionId: context.submissionId, acceptedAt: '2026-09-26T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
    assert.equal(await engineStepRefusal(context), undefined);
    await Promise.resolve();
    switch (change) {
      case 'related edit':
        config.suspendAgentFunding(agent.id, 'other_editor');
        assert.equal(config.getAgent(agent.id).revision, agent.revision);
        break;
      case 'remove owner':
        db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", actorMembershipId);
        break;
      case 'suspend access':
        stores.identity.setMembershipAccessOverlay({
          membershipId: actorMembershipId, organizationId: stores.identity.getOrganization()!.id, accessStatus: 'suspended',
        });
        break;
      case 'remove Slack binding':
        t.mock.method(stores.identity, 'resolveSlackIdentity', () => undefined);
        break;
      case 'edit agent': config.updateAgent(agent.id, { instructions: 'Edited' }, agent.revision, 'system'); break;
      case 'revoke connection': config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system'); break;
      case 'stop':
        assert.equal(turnJobs.steer({
          kind: 'stop', threadKey: turnStopThreadKey(queued.turn, queued.assignment), source: 'typed',
          stopperUserId: queued.turn.userId!, cutoffTs: '1800000000.000002',
        }).outcome, 'stopped');
        break;
      case 'deliver': turnJobs.markDelivered(queued.id); break;
      case 'replace memory': stores.memory.putAgentMemory({ agentId: agent.id, expectedRevision: 0, body: 'New' }, 'system'); break;
    }
    assert.equal(await engineStepRefusal(context), expected);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0], requests[2]);
  });
}

test('only applied receipts from the requester can bridge every revision of the staged Agent', async t => {
  const { context, stores, agent, actorMembershipId, requests } = await fixture(t);
  const editor = { kind: 'creator' as const, membershipId: actorMembershipId };
  const first = stores.config.updateAgent(agent.id, { instructions: 'Edited once' }, agent.revision, editor);
  const second = stores.config.updateAgent(agent.id, { instructions: 'Edited twice' }, first.revision, editor);
  const receipt = (expectedRevision: number) => ({
    actorMembershipId, status: 'completed',
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: agent.id, expectedRevision }],
    result: { outcomes: [{ itemId: 'edit', disposition: 'applied',
      changed: [{ kind: 'agent', id: agent.id, revision: expectedRevision + 1 }] }] },
  });
  const records = new Map([
    ['first', receipt(agent.revision)], ['second', receipt(first.revision)],
    ['foreign', { ...receipt(agent.revision), actorMembershipId: 'other' }],
    ['proposal', { ...receipt(agent.revision), result: { outcomes: [] } }],
  ]);
  t.mock.method(stores.management, 'getRequest', (id: string) => records.get(id));
  const check = (...editOperationIds: string[]) => engineStepRefusal({ ...context, editOperationIds });
  for (const ids of [[], ['first'], ['foreign', 'second'], ['proposal', 'second'], ['second', 'first'], ['first', 'first']]) {
    assert.equal(await check(...ids), 'agent_changed');
  }
  assert.equal(await check('first', 'second'), undefined);
  assert.equal(requests.at(-1)?.agentRevision, agent.revision);
  assert.doesNotMatch(JSON.stringify(requests), /Edited/);
  stores.config.updateAgent(agent.id, { instructions: 'Edited separately' }, second.revision, editor);
  assert.equal(await check('first', 'second'), 'agent_changed');
});

test('only the confirmed memory witness crosses the wire alongside identifiers and connection digests', async t => {
  const { context, requests, stores, agent } = await fixture(t);
  const saved = stores.memory.putAgentMemory({ agentId: agent.id, expectedRevision: 0, body: 'Private memory' }, 'system');
  assert.equal(await engineStepRefusal(context, saved), undefined);
  assert.equal(await engineStepRefusal(context, { ...saved, body: 'Other' }), 'memory_changed');
  assert.doesNotMatch(JSON.stringify(requests), /Private|Other|lookup|https|secret_orders/);
  assert.notEqual(requests[0]!.saved!.nonce, requests[1]!.saved!.nonce);
});

test('missing jobs, failed calls, invalid envelopes, malformed decisions and timeouts fail closed without retry', async t => {
  const { context, requests, reply } = await fixture(t);
  const staged = context.authority.staged(context.turnJobId)!;
  const missing = { turnJobId: 'missing', instanceId: 'missing_instance', submissionId: 'missing_submission' };
  assert.equal(await engineStepRefusal({
    ...missing, authority: { ...context.authority, staged: () => ({ ...staged, ...missing }) },
  }), 'turn_ended');
  for (const value of [null, {}, { ok: false }, { ok: 1, value: 'allowed' }, { ok: true, value: 'allowed', error: {} },
    { ok: true }, { ok: true, value: true }, { ok: true, value: 'unknown' }]) {
    reply.run = async () => value;
    assert.equal(await engineStepRefusal(context), 'turn_ended');
  }
  reply.run = async () => { throw new Error('unavailable'); };
  assert.equal(await engineStepRefusal(context), 'turn_ended');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = Promise.withResolvers<unknown>();
  reply.run = () => late.promise;
  const pending = engineStepRefusal(context);
  t.mock.timers.tick(15_000);
  assert.equal(await pending, 'turn_ended');
  late.resolve({ ok: true, value: 'allowed' });
  assert.equal(requests.length, 11);
});

for (const change of ['before', 'clock', 'payer-version', 'mixed-build', 'stop', 'edit', 'funding', 'api', 'retry', 'arrival', 'correction', 'teammate'] as const) {
  test('early authority binds the exact first dispatch and rechecks ' + change, async t => {
    const { env, runtimePlan, ports, context, stores, queued, agent, account, actorMembershipId } = await fixture(t, true);
    const { turnJobs, config } = stores;
    const { authorizeEngineStart } = await import('../src/config/engine-authority.ts');
    const { engineAuthorityRequest } = await import('../src/config/engine-authority.ts');
    const { slackTurnSubmissionId } = await import('../src/agents/turn-input.ts');
    const { submissionDigests } = await import('../src/agents/submission-digest.ts');
    const now = turnJobs.runnerView(queued.id).job!.dispatchStartedAt!;
    const early = {
      executionId: crypto.randomUUID(), lastInputAt: now, attachBy: now + 10000, expiresAt: now + 9_600_000,
      permit: 1 as const, digests: submissionDigests({ instructions: 'test', user: 'hi', tools: [],
        signals: { harness: 'claude-code', model: runtimePlan.model, effort: null } }),
    };
    const { instanceId, turnJobId } = context;
    const input = { instanceId, turnJobId, submissionId: await slackTurnSubmissionId(instanceId, turnJobId), early };
    const start = () => authorizeEngineStart(stores, env, input);
    assert.equal(start(), null);
    assert.ok(turnJobs.assignRunner(turnJobId));
    turnJobs.confirmRunner(turnJobId);
    turnJobs.recordAttempt(turnJobId, 1);
    assert.equal(authorizeEngineStart(stores, env, { ...input, submissionId: 'other' }), null);
    if (change === 'before') {
      assert.equal(turnJobs.steer({
        kind: 'stop', threadKey: turnStopThreadKey(queued.turn, queued.assignment), source: 'typed',
        stopperUserId: queued.turn.userId!, cutoffTs: '1800000000.000002',
      }).outcome, 'stopped');
      assert.equal(start(), null);
      assert.equal(turnJobs.runnerView(turnJobId).job?.earlyEngine, undefined);
      return;
    }
    assert.deepEqual(start(), early);
    assert.deepEqual(start(), early, 'lost authority response');
    assert.equal(authorizeEngineStart(stores, env, { ...input, early: { ...early, executionId: crypto.randomUUID() } }), null);
    const request = engineAuthorityRequest(input, runtimePlan, actorMembershipId);
    assert.equal(checkEngineAuthority(stores, request, env), 'route_changed', 'ordinary start is fenced');
    const attach = () => checkEngineAuthority(stores, { ...request, early }, env);
    assert.equal(attach(), 'allowed');
    switch (change) {
      case 'stop':
        assert.equal(turnJobs.steer({
          kind: 'stop', threadKey: turnStopThreadKey(queued.turn, queued.assignment), source: 'typed',
          stopperUserId: queued.turn.userId!, cutoffTs: '1800000000.000002',
        }).outcome, 'stopped');
        break;
      case 'edit': {
        const updated = config.updateAgent(agent.id, { instructions: 'Edited' }, agent.revision, 'system');
        assert.equal(checkEngineAuthority(stores, {
          ...request, early, agentRevision: updated.revision, editOperationIds: ['missing'],
        }, env), 'route_changed', 'the caller cannot advance a frozen early plan');
        break;
      }
      case 'api': config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system'); break;
      case 'funding': {
        const old = await ports.config.getAgentFunding(agent.id, actorMembershipId);
        assert.equal((await ports.config.changeAgentFunding({ agentId: agent.id, actorMembershipId,
          expectedRevision: agent.revision, expectedComparison: old.comparison, choice: { kind: 'ordinary' } })).outcome, 'written');
        break;
      }
      case 'clock': {
        for (const skew of [-400, 400]) {
          const shifted = await fixture(t, true);
          const jobs = shifted.stores.turnJobs;
          const stateTime = jobs.runnerView(turnJobId).job!.dispatchStartedAt!;
          jobs.assignRunner(turnJobId);
          jobs.confirmRunner(turnJobId);
          jobs.recordAttempt(turnJobId, 1);
          assert.ok(shifted.envelope.schemaVersion === 2 && shifted.envelope.engineBounds);
          const candidate = { ...early, lastInputAt: stateTime + skew, ...shifted.envelope.engineBounds };
          assert.equal(candidate.expiresAt, stateTime + 9_600_000);
          assert.equal(candidate.attachBy, stateTime + 10_000);
          const instanceId = shifted.context.instanceId;
          assert.deepEqual(authorizeEngineStart(shifted.stores, shifted.env, {
            instanceId, submissionId: await slackTurnSubmissionId(instanceId, turnJobId), turnJobId, early: candidate,
          }), candidate);
        }
        return;
      }
      case 'payer-version':
        stores.config.db.run("UPDATE config_agent_funding SET updated_at = updated_at + 1 WHERE agent_id = ?", agent.id);
        break;
      case 'mixed-build': {
        const retire = () => authorizeEngineStart(stores, env, { ...input, ordinary: true });
        assert.deepEqual(retire(), early);
        assert.deepEqual(retire(), early);
        assert.equal(start(), null, 'a late original call cannot rearm a retired permit');
        assert.equal(attach(), 'route_changed');
        assert.equal(checkEngineAuthority(stores, request, env), 'allowed');
        return;
      }
      case 'retry': turnJobs.recordAttempt(turnJobId, 2); break;
      case 'arrival': case 'correction': case 'teammate': {
        const { editTurnJobId } = await import('../src/slack/edits.ts');
        const { channelId, messageTs } = queued.turn;
        const later = '1800000000.000002';
        const id = change === 'correction' ? editTurnJobId(channelId, messageTs, later) : 'msg:' + channelId + ':' + later;
        turnJobs.enqueue({ ...queued, id, evtKey: 'evt:late', msgKey: id, turn: {
          ...queued.turn, text: 'Additional request', eventId: 'E_LATE',
          ...(change === 'correction' ? { edit: { previousText: queued.turn.text, editedTs: later } } :
            { messageTs: later, source: 'implicit_thread_reply' as const }),
          ...(change === 'teammate' ? { actorMembershipId: 'other', userId: 'U_OTHER' } : {}),
        } });
        const claim = turnJobs.fold({ phase: 'turn', headId: turnJobId, instanceId, received: 0, take: true });
        if (change === 'correction') assert.equal(claim.messages[0]?.edit?.previousText, queued.turn.text);
        assert.deepEqual(claim.messages.map(m => m.turnJobId), change === 'teammate' ? [] : [id]);
        assert.equal(attach(), 'allowed');
        assert.deepEqual(turnJobs.runnerView(turnJobId).job?.earlyEngine?.early, early);
        return;
      }
    }
    if (change !== 'retry') assert.notEqual(attach(), 'allowed');
    assert.equal(start(), null);
  });
}
