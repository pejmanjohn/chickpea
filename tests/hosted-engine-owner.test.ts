import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { compileRuntimePlanV2, implicitPlanForLegacyReader } from '../src/agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../src/agents/turn-input.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineAuthorityRequest } from '../src/config/engine-authority.ts';
import { authorizeEngineSource, rejectEngineCredential, requestEngineRenewal } from '../src/config/engine-source.ts';
import { verifySource } from '../src/config/engine-transport-keys.ts';
import { configurePlatformFunding, resetPlatformFundingForTests, type PlatformFundingPort } from '../src/config/platform-funding.ts';
import { installationOwnershipOf } from '../src/config/installation-scope.ts';
import { routeAssignment } from '../src/config/model-routing.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { hostedClaude, transportEnv } from './fixtures/hosted-claude.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { attestConnectionAction, workspaceConnection } from '../src/config/workspace-connection.ts';
import { checkWindow, type OutboundEnv } from '../src/sandbox/native/engine-policy.ts';
import { turnStopThreadKey } from '../src/slack/turn-jobs.ts';
import { linkedRunner } from './fixtures/hosted-engine-run.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { releaseStoredAdmission } from '../src/slack/engine-admission.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { readWorkspaceConnection } from '../src/config/workspace-connection-record.ts';
import { DatabaseSync } from 'node:sqlite';
import { normalizeContext } from '@earendil-works/pi-ai';
import { installationModelAccessGrant, createInstallationModelAccessResolver } from '../src/config/installation-model-access.ts';
import { configureModelAccessResolver, createModelAccessInterceptor } from '../src/config/model-access.ts';
import { runFeeInterceptor } from '../src/config/run-fee-interceptor.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { answers, callsTools, scriptedProvider } from './helpers/scripted-provider.ts';
import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment,
  resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';

const model = 'anthropic/claude-sonnet-4-6';
function ports(t: TestContext) {
  const state = { now: 0, enrolled: true, customer: true, enrollment: 0, funding: 0 };
  const clock = { now: () => state.now };
  resetInstallationAdmissionForTests(clock);
  resetPlatformFundingForTests(clock);
  configureInstallationAdmission(async () => 'admitted');
  configureWorkspaceSubscriptionEnrollment(async (_, provider) => {
    state.enrollment++;
    return provider === 'anthropic' && state.enrolled;
  });
  configurePlatformFunding({ funding: async () => {
    state.funding++;
    return state.customer ? 'customer' : 'platform';
  } } as unknown as PlatformFundingPort);
  t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
  return state;
}

async function staged(t: TestContext, installationId = 'fixture_a', linked = true) {
  const job = turnJob('same_job');
  const { turn, assignment } = job;
  const { stores, env, binding } = await hostedClaude(t, { ...transportEnv(installationId), ENGINE: unusedEngineBinding }, turn.workspaceId);
  const { config, turnJobs, identity } = stores;
  const owner = identity.resolveSlackIdentity(turn.workspaceId, 'U12345678')!;
  turn.userId = linked ? owner.user.slackUserId! : 'U87654321';
  if (linked) turn.actorMembershipId = owner.membership.id;
  config.createAgent({ id: assignment.agentId, name: 'Reader', instructions: 'Read.', enabled: true,
    creatorMembershipId: owner.membership.id, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  const agent = config.getAgent(assignment.agentId);
  const route = { ...frozenSubscription(turn.workspaceId, 'claude-code'), connection: binding,
    ...(agent.credentialIncarnation ? { incarnation: agent.credentialIncarnation } : {}) };
  Object.assign(assignment, { model, agent, modelRoute: route });
  const plan = compileRuntimePlanV2({ turn, assignment, installation: installationOwnershipOf(env)!,
    instructions: agent.instructions, memoryEpoch: 1, ...engineRuntimeModel({ engine: 'claude-code' }, model) });
  turnJobs.enqueue(job);
  assert.ok(turnJobs.assignRunner(job.id));
  turnJobs.confirmRunner(job.id);
  const { instanceId } = turnJobs.freezeRuntimePlan(job.id, plan);
  turnJobs.prepareFlueDispatch(job.id, turn.text, { generation: job.id, executor: 'runner',
    runnerKey: turnJobs.runnerThreadKey(job.id, slackAgentThreadKey)! });
  const submissionId = await slackTurnSubmissionId(instanceId, job.id);
  const request = { ...engineAuthorityRequest({ turnJobId: job.id, instanceId, submissionId }, plan, turn.actorMembershipId),
    kind: 'slack_turn' as const, hosted: { v: 1 as const, phase: 'permit' as const, harnessRevision: plan.harnessRevision } };
  const issue = () => authorizeEngineSource(stores, env, request, true);
  const permit = async () => {
    const result = await issue();
    assert.ok(typeof result === 'object' && result.kind === 'workspace' && verifySource(env, result.source));
    return result.source;
  };
  const denied = async () => {
    const result = await issue();
    assert.ok(typeof result === 'string' && result !== 'allowed');
  };
  return { env, plan, stores, request, job, issue, permit, denied, db: config.db };
}

test('owner admits only exact scoped Slack authority, even without a receipt or a linked member', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  const a = await staged(t);
  const b = await staged(t, 'fixture_b', false);
  for (const [here, there] of [[a, b], [b, a]] as const) {
    const { env, stores, request } = here;
    const source = await here.permit();
    assert.equal(verifySource(there.env, source), false);
    assert.equal(typeof await authorizeEngineSource(stores, env, request, false), 'string');
    assert.equal(typeof await authorizeEngineSource(stores, there.env, request, true), 'string');
    for (const wrong of [there.request, { submissionId: 'foreign' }, { instanceId: there.request.instanceId },
      { kind: 'occurrence' }, { early: {} }, { hosted: undefined }, { hosted: { ...request.hosted, v: 2 } },
      { hosted: { ...request.hosted, harnessRevision: 'different' } }]) {
      assert.equal(typeof await authorizeEngineSource(stores, env, { ...request, ...wrong } as typeof request, true), 'string');
    }
    await here.permit();
  }
  assert.deepEqual([state.enrollment, state.funding], [2, 2]);
}));

for (const condition of ['enrolled', 'customer'] as const) {
  test(condition + ' lost at read start denies at 30 seconds without another warm host call', t => withCloudflareUserAgent(async () => {
    const state = ports(t);
    const f = await staged(t);
    const start = Date.now();
    t.mock.method(Date, 'now', () => start + state.now);
    await f.permit();
    state[condition] = false;
    state.now = 29_999;
    const last = await f.permit();
    assert.deepEqual([state.enrollment, state.funding], [1, 1]);
    state.now++;
    await f.denied();
    const window = () => checkWindow({ CHICKPEA_ENGINE_UNTIL: String(start + 60_000) } as OutboundEnv,
      new AbortController().signal, last);
    state.now = 44_998;
    window();
    state.now++;
    assert.throws(window, /Grant ended/);
  }));
}

for (const loss of ['member', 'agent', 'selection', 'key', 'disconnect', 'organization', 'Stop', 'recovery'] as const) {
  test('loss of ' + loss + ' denies the next permit without waiting for cache expiry', t => withCloudflareUserAgent(async () => {
    const state = ports(t);
    const { permit, denied, db, request, stores, job, env, plan } = await staged(t);
    const start = Date.now();
    t.mock.method(Date, 'now', () => start + state.now);
    const last = await permit();
    switch (loss) {
      case 'member': db.run("UPDATE identity_memberships SET status = 'removed'"); break;
      case 'agent': db.run("UPDATE config_agents SET credential_incarnation = ? WHERE id = ?", 'agent_' + '0'.repeat(32), request.agentId); break;
      case 'selection': db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key = 'provider.anthropic.connection'", crypto.randomUUID()); break;
      case 'key':
      case 'disconnect': {
        const member = stores.identity.getMembership(request.actorMembershipId!)!;
        const actor = { membershipId: member.id, userId: member.userId, organizationId: member.organizationId,
          session: '0'.repeat(64), installationId: plan.installation!.installationId };
        const result = await workspaceConnection({ db, env, identity: stores.identity, settings: stores.settings },
          attestConnectionAction(env, { actor, vendor: 'anthropic', expectedRevision: last.selectionRevision,
            ...(loss === 'key' ? { kind: 'select', method: 'api_key' } : { kind: 'disconnect' }) }));
        assert.ok('status' in result);
        break;
      }
      case 'organization': db.run("UPDATE installation_binding SET organization_id = 'different'"); break;
      case 'Stop': {
        stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(job.turn, job.assignment), source: 'typed',
          stopperUserId: job.turn.userId, cutoffTs: '1800000000.000002' });
        assert.equal(stores.turnJobs.runnerView(job.id).job?.stop?.role, 'stopped');
        break;
      }
      case 'recovery': db.run("UPDATE turn_jobs SET status = 'recovery_required'"); break;
    }
    await denied();
    assert.equal(state.now, 0);
    state.now = 15_000;
    assert.throws(() => checkWindow({ CHICKPEA_ENGINE_UNTIL: String(start + 60_000) } as OutboundEnv,
      new AbortController().signal, last), /Grant ended/);
    if (loss === 'key' || loss === 'disconnect') {
      const before = [state.enrollment, state.funding];
      state.now = 30_000;
      await denied();
      assert.deepEqual([state.enrollment, state.funding], before);
    }
  }));
}

test('hosted assignment cannot yet reach end to end execution through the default resolver', t => withCloudflareUserAgent(async () => {
  ports(t);
  const { env, stores, job } = await staged(t);
  const result = await routeAssignment(job.assignment, localGatewayAppStores(stores).config, env);
  assert.equal(result.modelUnavailable, true);
}));

for (const boundary of ['decrypt', 'encrypt'] as const) {
  for (const lost of ['enrolled', 'customer', 'member'] as const) {
    test('authority rechecks ' + lost + ' after ' + boundary, t => withCloudflareUserAgent(async () => {
      const state = ports(t);
      const f = await staged(t);
      const subtle = crypto.subtle;
      const original = subtle[boundary].bind(subtle);
      let calls = 0;
      // Do not capture crypto parameters in a mock call log.
      const wrapped = async (...args: Parameters<typeof original>) => {
        const result = await Reflect.apply(original, subtle, args);
        if (lost === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
        else { state[lost] = false; state.now += 30_000; }
        calls++;
        return result;
      };
      Object.defineProperty(subtle, boundary, { configurable: true, value: wrapped });
      try { await f.denied(); } finally { Reflect.deleteProperty(subtle, boundary); }
      assert.equal(calls, 1);
    }));
  }
}

test('an expired positive decision is refreshed after reseal, and checks never issue', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  const f = await staged(t);
  const check = await authorizeEngineSource(f.stores, f.env, { ...f.request,
    hosted: { ...f.request.hosted, phase: 'check' } }, true);
  assert.ok(typeof check === 'object' && check.kind === 'checked' && !('source' in check));
  const original = crypto.subtle.encrypt.bind(crypto.subtle);
  Object.defineProperty(crypto.subtle, 'encrypt', { configurable: true, value: async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    state.now += 30_000;
    return result;
  } });
  try { await f.permit(); } finally { Reflect.deleteProperty(crypto.subtle, 'encrypt'); }
  assert.deepEqual([state.enrollment, state.funding], [2, 2]);
}));

test('only a person on the stored Slack surface can authorize, independent of input kind', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const view = f.stores.turnJobs.runnerView(f.job.id);
  const job = view.job!;
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const original = job.turn;
  for (const patch of [{ source: 'reaction_added' }, { uiResponse: {} }, { managementApprovalProposalId: 'fixture' },
    { frontDesk: { via: 'click' } }]) {
    job.turn = { ...original, ...patch } as typeof original;
    await f.permit();
  }
  const { mintWebConversationId } = await import('../src/slack/web-conversation-id.ts');
  for (const patch of [{ agentAsk: {} }, { setupWake: {} }, { eventId: 'oauthresume:fixture' }, { userId: 'other' },
    { frontDesk: { via: 'handoff' } }, { channelId: mintWebConversationId() }]) {
    job.turn = { ...original, ...patch } as typeof original;
    await f.denied();
  }
  job.turn = original;
  job.runtimePlan!.conversation.surface = 'test';
  await f.denied();
}));

test('a failed, foreign or changed assignment cannot underwrite a matching plan', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const view = f.stores.turnJobs.runnerView(f.job.id);
  const assignment = view.job!.assignment;
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  for (const change of [{ modelUnavailable: true }, { model: 'anthropic/other' }, { modelCredential: {} },
    { workspaceId: 'foreign' }, { agent: { ...assignment.agent, id: 'foreign' } }]) {
    view.job!.assignment = { ...assignment, ...change } as typeof assignment;
    await f.denied();
  }
}));

test('a Slack sender absent from the plan cannot bypass an existing removed membership', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t, 'fixture_a', false);
  await f.permit();
  const view = f.stores.turnJobs.runnerView(f.job.id);
  view.job!.turn.userId = 'U12345678';
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  f.db.run("UPDATE identity_memberships SET status = 'removed'");
  await f.denied();
}));

test('caller installation hints never determine the source or the sealing ring', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  Object.assign(f.request, { installationId: 'fixture_b', deploymentId: 'fixture_b' });
  const source = await f.permit();
  assert.ok(source.installationId === 'fixture_a' && !verifySource(transportEnv('fixture_b'), source));
}));

test('legacy compatibility cannot rewrite a hosted native plan', t => withCloudflareUserAgent(async () => {
  ports(t);
  const { plan, env } = await staged(t);
  const before = JSON.stringify(plan);
  assert.ok(await implicitPlanForLegacyReader(plan, env) === undefined);
  assert.ok(JSON.stringify(plan) === before);
}));

test('the owner refuses if funding disappears inside the last synchronous check', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const original = f.stores.turnJobs.runnerView.bind(f.stores.turnJobs);
  let count = 0;
  t.mock.method(f.stores.turnJobs, 'runnerView', (id: string) => {
    if (++count === 3) configurePlatformFunding(undefined);
    return original(id);
  });
  await f.denied();
  assert.equal(count, 3);
}));

test('the exact staged Agent pays for two scoped model steps with one launch and no warm host calls', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  let funding = 0;
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => { funding++; return 'customer'; },
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  const f = await staged(t);
  const runner = linkedRunner(t, f);
  assert.equal(await runner.run(), 'Order 43: shipped');
  assert.deepEqual(runner.phases, ['check', 'check', 'permit', 'permit', 'check', 'check', 'permit', 'check', 'check']);
  assert.deepEqual(runner.commands, ['claim', 'permit', 'result', 'permit', 'erase']);
  assert.deepEqual(runner.sends, [true, true]);
  assert.deepEqual(runner.records, ['customer', 'customer']);
  assert.deepEqual([state.enrollment, funding, runner.seats.rows], [1, 1, 0]);
  assert.equal((await runner.spend()).status, 520);
}));

function linkedPorts(t: TestContext) {
  const state = ports(t);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => {
    state.funding++;
    return state.customer ? 'customer' : 'platform';
  }, admit: async () => assert.fail(), charge: async () => assert.fail() });
  return state;
}

test('only an exact first job can stop a dispatched turn after eviction and revocation', t => withCloudflareUserAgent(async () => {
  const state = linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const link = r.links.engineLink.bind(r.links);
  let first = '', stopped = '';
  r.links.engineLink = async (call, max) => {
    if (call.op === 'claim') first = JSON.stringify(call.request.job);
    if (call.op === 'release' && call.stop) stopped = JSON.stringify(call.first);
    return link(call, max);
  };
  const answer = await r.run(async () => {
    const jobs = f.stores.turnJobs;
    jobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment), source: 'typed',
      stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
    state.enrolled = false;
    state.now = 30_000;
    r.wake();
    await releaseStoredAdmission(r.env, jobs, f.job.id, true);
    assert.equal((await r.spend()).status, 520);
  });
  assert.ok(first && first === stopped);
  assert.notEqual(answer, 'Order 43: shipped');
  assert.deepEqual(r.sends, [true]);
}));

for (const loss of ['customer', 'enrolled', 'member', 'disconnect', 'Stop'] as const) {
  test('a live turn ends before spending again after loss of ' + loss, t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const f = await staged(t);
    const r = linkedRunner(t, f);
    const result = await r.run(async () => {
      if (loss === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
      else if (loss === 'disconnect') f.db.run("DELETE FROM app_settings WHERE key = 'provider.anthropic.connection'");
      else if (loss === 'Stop') f.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment),
        source: 'typed', stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
      else { state[loss] = false; state.now = 30_000; }
    });
    assert.ok(result === 'error' || result === 'aborted');
    assert.deepEqual(r.sends, [true]);
    assert.equal(r.seats.rows, 0);
  }));
}

test('hosted provider rejection cannot retire, refresh or rewrite the selected pair', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const store = { db: f.db, env: f.env, identity: f.stores.identity, settings: f.stores.settings };
  const before = readWorkspaceConnection(store, 'anthropic');
  const { bindingDigest } = await f.permit();
  assert.equal(await rejectEngineCredential(f.stores, f.env, 'claude-code', bindingDigest), false);
  assert.equal(requestEngineRenewal(f.stores, f.env, bindingDigest, { waitUntil: () => assert.fail() }), false);
  assert.ok(JSON.stringify(before) === JSON.stringify(readWorkspaceConnection(store, 'anthropic')));
  await f.permit();
}));

test('a hung owner cannot hold Agent authorization beyond 15 seconds', async t => {
  const { boundedOwnerWait } = await import('../src/agents/hosted-attempt.ts');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const gate = Promise.withResolvers<void>();
  const attempt = boundedOwnerWait(() => gate.promise);
  t.mock.timers.tick(15_000);
  await assert.rejects(attempt, /Slack turn access ended/);
  gate.resolve();
});

for (const attack of ['owner', 'source', 'replayed permit', 'stale', 'legacy', 'revision', 'installation', 'digest', 'ambiguous'] as const) {
  test('a crossed or ambiguous ' + attack + ' never authorizes another request', t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const a = await staged(t), b = await staged(t, 'fixture_b');
    for (const [f, other] of [[a, b], [b, a]] as const) {
      const r = linkedRunner(t, f);
      const original = r.rpc.engineAuthority.bind(r.rpc);
      let previous = '';
      let saved: Awaited<ReturnType<typeof f.permit>> | undefined;
      r.rpc.engineAuthority = async (request, scoped) => {
        const reply = await original(attack === 'owner' ? other.request : request, scoped);
        if (!reply.ok || typeof reply.value === 'string' || reply.value.kind !== 'hosted') return reply;
        const result = reply.value;
        if (attack === 'legacy') return { ok: true, value: result.decision };
        if (attack === 'stale' && previous) result.nonce = previous;
        previous = result.nonce;
        if (attack === 'replayed permit' && typeof result.decision === 'object' && result.decision.kind === 'workspace') {
          result.decision.source = saved ??= result.decision.source;
        }
        if (attack === 'source' && typeof result.decision === 'object' && result.decision.kind === 'workspace') {
          result.decision.source = await other.permit();
        }
        return reply;
      };
      const send = r.links.engineLink.bind(r.links);
      r.links.engineLink = async (call, max) => {
        const reply = await send(call, max);
        if (reply.ok && call.op === 'claim') {
          if (attack === 'revision') reply.sourceRevision = crypto.randomUUID();
          if (attack === 'installation') reply.installationId = other.plan.installation!.installationId;
          if (attack === 'digest') reply.bindingDigest = '0'.repeat(64);
          if (attack === 'ambiguous') throw new Error('disconnected');
        }
        return reply;
      };
      const result = await r.run().catch(() => 'refused');
      assert.notEqual(result, 'Order 43: shipped');
      assert.equal(r.sends.length, 0);
      assert.ok(r.commands.filter(c => c === 'claim').length <= 1);
    }
  }));
}

test('even in a live turn the caller cannot replace the launch, present a bare link or reuse a permit', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const send = r.links.engineLink.bind(r.links);
  let attempts = 0;
  r.links.engineLink = async (call, max) => {
    if (call.op === 'claim') {
      attempts++;
      const bare = connectEngine(r.env, engineSandboxId(f.job.id, f.plan.installation!.installationId));
      assert.equal((await bare.engineLink(call)).ok, false);
      const { currentHostedAttempt } = await import('../src/config/model-access.ts');
      assert.ok(currentHostedAttempt());
      assert.throws(() => currentHostedAttempt()!.takeSource());
      assert.throws(() => engineHost(r.env, f.job.id).open(call.turn));
    }
    return send(call, max);
  };
  assert.equal(await r.run(), 'Order 43: shipped');
  assert.equal(attempts, 1);
}));

test('the ledger behind the funding port has identical fee rows and no model debit on either installation', t =>
  withCloudflareUserAgent(async () => {
    const state = ports(t);
    const ledger = new DatabaseSync(':memory:');
    t.after(() => ledger.close());
    ledger.exec('CREATE TABLE fees (installation, run, tier, agent, UNIQUE(installation,run,tier))');
    const post = ledger.prepare('INSERT OR IGNORE INTO fees VALUES (?, ?, ?, ?)');
    configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(),
      async charge() { post.run('unexpected', 'unexpected', 'model', 'unexpected'); },
      async postFee(row) {
        return post.run(row.installationId, row.runId, row.tier, row.agentId).changes ? { kind: 'posted' } : { kind: 'duplicate' };
      },
    });
    const a = await staged(t), b = await staged(t, 'fixture_b');
    const member = b.stores.identity.getMembership(b.request.actorMembershipId!)!;
    const store = { db: b.db, env: b.env, identity: b.stores.identity, settings: b.stores.settings };
    const result = await workspaceConnection(store, attestConnectionAction(b.env, { kind: 'select', vendor: 'anthropic',
      method: 'api_key', expectedRevision: b.plan.modelRoute!.connection!.selectionRevision, actor: {
        session: '0'.repeat(64), userId: member.userId, membershipId: member.id, organizationId: member.organizationId,
        installationId: 'fixture_b',
      } }));
    assert.ok('status' in result && result.status.method === 'api_key');
    const runner = linkedRunner(t, a);
    assert.equal(await runner.run(), 'Order 43: shipped');
    const before = state.enrollment;
    const { config, settings } = localGatewayAppStores(b.stores);
    const { modelRoute: previous, ...assignment } = b.job.assignment;
    const { modelRoute } = await routeAssignment(assignment, config, b.env);
    assert.equal(modelRoute?.payer, 'workspace-key');
    const runId = b.request.submissionId;
    const grant = await installationModelAccessGrant('anthropic', b.env, runId, settings, modelRoute);
    assert.ok(grant?.fundingSource === 'customer' && modelRoute);
    configureModelAccessResolver(createInstallationModelAccessResolver({ settings: () => settings }));
    const modelAccess = createModelAccessInterceptor({ lookup: async () => ({ grant, modelRoute, runId,
      env: b.env, agentId: assignment.agentId, runKind: 'interactive' }), installationGrants: async () => assert.fail() });
    const context = { agentName: 'chickpea-slack-v2', instanceId: b.request.instanceId, submissionId: runId };
    const { model: keyModel, sent } = scriptedProvider([callsTools('read_slack_channel'), answers], { providerId: 'anthropic' });
    await modelAccess({ type: 'agent', operationKind: 'prompt', operationId: 'reply' }, context, async () => {
      const ask = () => registeredPiProvider('anthropic')!.streamSimple({ ...keyModel, id: model.split('/')[1]! },
        normalizeContext({ messages: [{ role: 'user', content: 'Order?', timestamp: 1 }] }), {}).result();
      assert.equal((await ask()).stopReason, 'toolUse');
      await runFeeInterceptor({ type: 'tool', toolName: 'read_slack_channel' } as never, context, async () => {});
      assert.equal((await ask()).stopReason, 'stop');
    });
    assert.equal(sent.length, 2);
    assert.equal(state.enrollment, before);
    assert.deepEqual(ledger.prepare('SELECT * FROM fees ORDER BY installation, tier').all().map(r => ({ ...r })),
      [a, b].flatMap(f => ['chat', 'task'].map(tier => ({ installation: f.plan.installation!.installationId,
        run: f.request.submissionId, tier, agent: f.plan.agentId }))));
  }));
