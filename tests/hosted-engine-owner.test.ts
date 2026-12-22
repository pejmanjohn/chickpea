import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { compileRuntimePlanV2, implicitPlanForLegacyReader } from '../src/agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../src/agents/turn-input.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineAuthorityRequest } from '../src/config/engine-authority.ts';
import { authorizeEngineSource } from '../src/config/engine-source.ts';
import { verifySource } from '../src/config/engine-transport-keys.ts';
import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment,
  resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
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
