import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineStepRefusal, liveEngineAuthority } from '../src/agents/engine-turn.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { seedSubscription, syntheticAccess } from './fixtures/workspace-subscription.ts';
import { authorizeEngineSource } from '../src/config/engine-source.ts';
import { setting } from '../src/config/workspace-connection-record.ts';
import { engineAuthorityRequest, checkEngineAuthority, type EngineAuthorityRequest } from '../src/config/engine-authority.ts';
import { resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { turnStopThreadKey } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { workspaceEnv, unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

async function fixture(t: TestContext, early = false, engine: 'codex' | 'claude-code' = 'claude-code', lifetime?: number) {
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
  const model = engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-4-6';
  let agent = config.createAgent({
    id: agentId, name: 'Sprout', instructions: 'Private instructions', enabled: true,
    creatorMembershipId: actorMembershipId, lifecycle: 'active', model,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  if (lifetime !== undefined) await seedSubscription(db, 'openai', lifetime);
  await (await import('./fixtures/engine-binding.ts')).enroll(ports.config, agentId, model, engine);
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
  const route = { agentId, ownerMembershipId: actorMembershipId, engine };
  const env = { ...workspaceEnv, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), ENGINE: unusedEngineBinding };
  useOfflineEngineLaneForTests(env);
  t.after(() => { t.mock.restoreAll(); useOfflineEngineLaneForTests(undefined); });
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
  ['remove owner', 'member_inactive'], ['edit agent', undefined], ['revoke connection', undefined],
  ['suspend access', 'member_inactive'], ['remove Slack binding', 'member_inactive'],
  ['stop', 'turn_ended'], ['deliver', 'turn_ended'], ['replace memory', undefined],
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
    if (!expected) assert.deepEqual(Object.keys(requests[2]!).sort(),
      ['actorMembershipId', 'agentId', 'instanceId', 'submissionId', 'turnJobId', 'workspaceId']);
  });
}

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
      case 'edit':
      case 'api':
        if (change === 'edit') config.updateAgent(agent.id, { instructions: 'Edited' }, agent.revision, 'system');
        else config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system');
        assert.equal(attach(), 'allowed');
        assert.deepEqual(start(), early);
        return;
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

for (const renewal of ['same', 'changed', 'missing', 'codex', 'due', 'crossing']) test('early claim receives the sealed connection outside the stored dispatch: ' + renewal, async t => {
  const engine = renewal === 'codex' || renewal === 'due' || renewal === 'crossing' ? 'codex' : 'claude-code';
  const { env, runtimePlan, context, stores, queued } = await fixture(t, true, engine);
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  const { turnJobs } = stores;
  const { authorizeEngineStart } = await import('../src/config/engine-authority.ts');
  const { slackTurnSubmissionId } = await import('../src/agents/turn-input.ts');
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const now = turnJobs.runnerView(queued.id).job!.dispatchStartedAt!;
  const early = {
    executionId: crypto.randomUUID(), lastInputAt: now, attachBy: now + 10000, expiresAt: now + 9_600_000,
    permit: 1 as const, digests: submissionDigests({ instructions: 'test', user: 'hi', tools: [],
      signals: { harness: engine, model: runtimePlan.model, effort: null } }),
  };
  const { instanceId, turnJobId } = context;
  const input = { instanceId, turnJobId, submissionId: await slackTurnSubmissionId(instanceId, turnJobId), early };
  const start = () => authorizeEngineStart(stores, env, input);
  assert.equal(start(), null);
  assert.ok(turnJobs.assignRunner(turnJobId));
  turnJobs.confirmRunner(turnJobId);
  turnJobs.recordAttempt(turnJobId, 1);
  const { credential } = await import('../src/config/workspace-connection-record.ts');
  const vendor = engine === 'codex' ? 'openai' : 'anthropic';
  const sealed = stores.settings.getEncryptedCredentialRevision(credential(vendor, 'access'))!;
  const p = vendor === 'openai' && JSON.parse(stores.settings.getSetting('provider.openai.connection')!).subscription;
  if (renewal === 'due' || renewal === 'crossing') {
    // The fixture issues two-day access. Move the binding, not the dispatch clock.
    const { removePart, setting } = await import('../src/config/workspace-connection-record.ts');
    const { seedSubscription } = await import('./fixtures/workspace-subscription.ts');
    const store = { ...stores, db: stores.config.db, env };
    store.db.transaction(() => {
      removePart(store, vendor, 'access');
      removePart(store, vendor, 'refresh');
      stores.settings.deleteSetting(setting(vendor));
    });
    await seedSubscription(store.db, vendor, renewal === 'due' ? 86_400_000 : 86_401_000);
    Object.assign(p, JSON.parse(stores.settings.getSetting(setting(vendor))!).subscription);
    Object.assign(sealed, stores.settings.getEncryptedCredentialRevision(credential(vendor, 'access')));
  }
  const { stageAndStart } = await import('../src/slack/early-engine.ts');
  const { authorizeEarlySource } = await import('../src/config/engine-source.ts');
  const body = { instructions: 'test', user: 'hi', tools: [],
    signals: { harness: engine, model: runtimePlan.model, effort: null } };
  const claims: unknown[] = [];
  let reads = 0;
  let checks = 0;
  const launch = {
    env: {
      ...env, CF_VERSION_METADATA: { id: 'build' },
      get NATIVE_ENGINE_CLAUDE_TOKEN() { reads++; throw new Error(); },
      ENGINE: { idFromName: String, get: () => ({
        async engineLink(call: import('../src/sandbox/native/engine-contract.ts').EngineLinkCall) {
          if (call.op === 'claim') {
            claims.push(call.source);
            assert.ok(!JSON.stringify(call).includes(sealed.envelope.ciphertext));
          }
          return { ok: true, found: 'parked', sourceVersion: 1, bindingDigest: 'source' in call && call.source?.bindingDigest };
        },
      }) },
      TAG_STATE: { getByName: () => ({
        async engineScope() {
          const { engineScope } = await import('../src/config/engine-source.ts');
          return { ok: true, value: engineScope(stores, env, runtimePlan.runtimeModelRoute!.source === 'native_engine'
            ? runtimePlan.runtimeModelRoute!.engine : 'claude-code') };
        },
        async engineStart(request: typeof input) {
          checks++;
          const value = await authorizeEarlySource(stores, env, request);
          if (checks === 2 && value && 'source' in value && value.source) {
            if (renewal === 'missing') return { ok: true, value: value.early };
            if (renewal === 'changed') value.source.generation = crypto.randomUUID();
          }
          return { ok: true, value };
        },
      }) },
    },
    state: {}, firstStart: { runner: true, creator: true, person: true, attempt: 1, stopped: () => false },
  } as unknown as Parameters<typeof stageAndStart>[0];
  const staged = { turnJobId, instanceId, submissionId: input.submissionId, runtimePlan,
    shadow: { reason: 'static_if_same_build', lastInputAt: now, renderMs: 1, digests: early.digests },
  } as Parameters<typeof stageAndStart>[1];
  const stages: boolean[] = [];
  const dispatch = stageAndStart(launch, staged, runtimePlan, body, true, async build => {
    stages.push(!!staged.early);
    if (renewal === 'crossing') t.mock.method(Date, 'now', () => p.expiresAt - 86_400_000);
    return build;
  }, early);
  try {
    if (!p && renewal !== 'same') {
      await assert.rejects(dispatch, /Early engine authority unavailable/);
      assert.equal(checks, 2);
      assert.equal(claims.length, 0);
      return;
    }
    await dispatch;
    if (renewal === 'due') {
      assert.deepEqual(stages, [false]);
      assert.equal(checks, 1);
      assert.deepEqual(claims, []);
      assert.equal(turnJobs.runnerView(turnJobId).job?.earlyEngine, undefined);
      assert.equal(launch.pendingStart, undefined);
      return;
    }
  } finally { launch.pendingStart?.finish(); }
  assert.equal(checks, 2);
  if (p) await new Promise(resolve => setImmediate(resolve));
  assert.equal(claims.length, 1);
  assert.ok(!JSON.stringify(claims).includes(sealed.envelope.ciphertext));
  assert.equal((claims[0] as { revision: string }).revision, sealed.revision);
  assert.equal(reads, 0);
  const stored = JSON.stringify([staged, turnJobs.runnerView(turnJobId)]);
  for (const value of [sealed.contextId, sealed.revision, sealed.envelope.ciphertext]) assert.ok(!stored.includes(value));
  if (p) {
    t.mock.method(Date, 'now', () => p.expiresAt);
    assert.equal(await authorizeEarlySource(stores, env, input), null);
    assert.ok(stores.settings.getSetting('provider.openai.connection'));
  }
});

test('standalone early dispatch uses the stored installation', async t => {
  const { env, runtimePlan, context, stores, envelope } = await fixture(t, true);
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  const { turnJobs } = stores;
  const { stageAndStart } = await import('../src/slack/early-engine.ts');
  const { authorizeEarlySource } = await import('../src/config/engine-source.ts');
  const { slackTurnSubmissionId } = await import('../src/agents/turn-input.ts');
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const { instanceId, turnJobId } = context;
  const submissionId = await slackTurnSubmissionId(instanceId, turnJobId);
  assert.ok(turnJobs.assignRunner(turnJobId));
  turnJobs.confirmRunner(turnJobId);
  turnJobs.recordAttempt(turnJobId, 1);
  const installationId = 'deployment_' + 'x'.repeat(32);
  const body = { instructions: 'test', user: 'hi', tools: [],
    signals: { harness: 'claude-code', model: runtimePlan.model, effort: null } };
  const claims: unknown[] = [];
  const launch = {
    env: {
      ...env, CF_VERSION_METADATA: { id: 'build' },
      ENGINE: { idFromName: String, get: () => ({
        async engineLink(call: { op: string; deploymentId?: string }) {
          if (call.op === 'claim') claims.push(call.deploymentId);
          return { ok: true, found: 'parked' };
        },
      }) },
      TAG_STATE: { getByName: () => ({
        async engineScope() {
          const { engineScope } = await import('../src/config/engine-source.ts');
          return { ok: true, value: engineScope(stores, env, runtimePlan.runtimeModelRoute!.source === 'native_engine'
            ? runtimePlan.runtimeModelRoute!.engine : 'claude-code') };
        },
        async engineStart(request: Parameters<typeof authorizeEarlySource>[2]) {
          return { ok: true, value: await authorizeEarlySource(stores, env, request) };
        },
      }) },
    },
    state: {}, firstStart: { runner: true, creator: true, person: true, attempt: 1, stopped: () => false },
  } as unknown as Parameters<typeof stageAndStart>[0];
  const staged = { turnJobId, instanceId, submissionId, runtimePlan,
    shadow: { reason: 'static_if_same_build', lastInputAt: Date.now(), renderMs: 1, digests: submissionDigests(body) },
  } as Parameters<typeof stageAndStart>[1];
  assert.ok(envelope.schemaVersion === 2 && envelope.engineBounds);
  try {
    await stageAndStart(launch, staged, runtimePlan, body, true, async build => build, envelope.engineBounds);
    assert.deepEqual(claims, [installationId]);
  } finally { launch.pendingStart?.finish(); }
});

async function renewalGate(t: TestContext, lifetime: number) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { stores, env, context, runtimePlan, actorMembershipId, queued } = await fixture(t, false, 'codex', lifetime);
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  const log = t.mock.method(console, 'info', () => {});
  const request = engineAuthorityRequest(context, runtimePlan, actorMembershipId);
  const tasks: Promise<void>[] = [];
  const sent = Promise.withResolvers<void>();
  let sends = 0;
  const start = (reply: () => Promise<Response> = async () => new Response(null, { status: 503 }), bound = 15000) =>
    authorizeEngineSource(stores, env, { ...request, claimBy: Date.now() + bound }, true, {
      waitUntil(task) { tasks.push(task); },
      async fetch() { sends++; sent.resolve(); return reply(); },
    });
  const read = () => JSON.parse(stores.settings.getSetting(setting('openai'))!).subscription;
  const settle = () => stores.turnJobs.markError(queued.id);
  const outcomes = () => log.mock.calls.map(c => c.arguments[0]).filter(v => v?.event === 'chickpea.native_engine.renewal')
    .map(v => {
      assert.deepEqual(Object.keys(v).sort(), ['event', 'outcome', 'turnRef']);
      assert.notEqual(v.turnRef, queued.id);
      return v.outcome;
    });
  return { start, tasks, sent: sent.promise, read, settle, outcomes, stores, sends: () => sends };
}

test('claim above a day needs no renewal write, timer or request', async t => {
  const f = await renewalGate(t, 86_400_001);
  const writes = t.mock.method(f.stores.settings, 'setSetting');
  const timers = t.mock.method(globalThis, 'setTimeout');
  const grant = await f.start();
  assert.ok(typeof grant === 'object' && grant.kind === 'workspace');
  assert.deepEqual([writes.mock.callCount(), timers.mock.callCount(), f.tasks.length, f.sends()], [0, 0, 0, 0]);
  assert.deepEqual(f.outcomes(), []);
});

for (const extra of [-1, 0, 1]) test('claim margin after a transient renewal ' + extra, async t => {
  const f = await renewalGate(t, 300000 + extra);
  const before = f.read();
  const grant = await f.start();
  if (extra > 0) assert.ok(typeof grant === 'object' && grant.source.revision === before.revision);
  else assert.equal(grant, 'route_changed');
  assert.equal(f.sends(), 1);
  assert.deepEqual(f.outcomes(), ['transient']);
});

test('claim reserves two seconds while a slow renewal continues', async t => {
  const f = await renewalGate(t, 600000);
  assert.equal(typeof await f.start(undefined, 2000), 'object');
  assert.equal(f.sends(), 0);
  const pending = Promise.withResolvers<Response>();
  let ready = false;
  const claim = f.start(() => pending.promise).then(result => { ready = true; return result; });
  await f.sent;
  t.mock.timers.tick(12999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  t.mock.timers.tick(1);
  assert.equal(typeof await claim, 'object');
  assert.equal(f.tasks.length, 1);
  pending.resolve(new Response(null, { status: 503 }));
  await Promise.all(f.tasks);
  assert.deepEqual(f.outcomes(), ['proceeded_on_current', 'transient']);
});

test('above 165 minutes a concurrent start proceeds immediately', async t => {
  const f = await renewalGate(t, 165 * 60000 + 1);
  const pending = Promise.withResolvers<Response>();
  const first = f.start(() => pending.promise);
  await f.sent;
  assert.equal(typeof await f.start(), 'object');
  assert.equal(f.sends(), 1);
  pending.resolve(new Response(null, { status: 503 }));
  await first;
  assert.deepEqual(f.outcomes(), ['proceeded_on_current', 'transient']);
});

for (const when of ['before', 'during']) test('settlement ' + when + ' refresh fences authority', async t => {
  const f = await renewalGate(t, 600000);
  const revision = f.read().revision;
  const claim = f.start(async () => {
    f.settle();
    return Response.json({ access_token: syntheticAccess(Date.now() + 86400000) });
  });
  if (when === 'before') f.settle();
  assert.equal(await claim, 'turn_ended');
  assert.equal(f.sends(), when === 'before' ? 0 : 1);
  assert.equal(f.read().revision !== revision, when === 'during');
  assert.equal(f.read().lease, undefined);
});
