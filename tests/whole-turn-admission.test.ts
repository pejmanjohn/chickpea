import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { wholeTurnOwner, wholeTurnAuthority, type WholeTurnGrant } from '../src/slack/whole-turn-admission.ts';
import {
  createWholeTurnDriver, wholeTurnHost, wholeTurnTarget, type WholeTurnInput, type WholeTurnJournal, type WholeTurnRunner,
} from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { slackConversationKey } from '../src/slack/thread-key.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import type { RunExecutionId } from '../src/work/types.ts';
import { hostedOwner, transportEnv } from './fixtures/hosted-claude.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

const model = 'google/gemini-4-neon';

async function setup(t: TestContext) {
  const job = turnJob('turn_owned', 'ledger');
  const { turn, assignment } = job;
  const { stores, env } = await hostedOwner(t, transportEnv('fixture_a'), turn.workspaceId, false);
  const { identity, config } = stores;
  const owner = identity.resolveSlackIdentity(turn.workspaceId, 'U12345678')!;
  const { membership } = owner;
  turn.actorMembershipId = membership.id;
  turn.userId = owner.user.slackUserId;
  turn.channelId = assignment.channelId = 'D12345678';
  turn.channelType = 'im';
  turn.source = 'dm_message';
  turn.contextMode = 'dm_history';
  turn.speaker = { kind: 'chickpea_as_agent' };
  assignment.effort = 'low';
  assignment.model = model;
  assignment.runtimeContract = 'chickpea-v1';
  config.createAgent({
    id: assignment.agentId, name: 'Reader', instructions: 'Read.', enabled: true, lifecycle: 'active',
    creatorMembershipId: membership.id, skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  assignment.agent = config.getAgent(assignment.agentId);
  config.ensureWorkspaceInstallation({
    workspaceId: turn.workspaceId, transportMode: 'gateway', gatewayBindingId: 'synthetic',
    defaultAgentId: assignment.agentId, teamId: turn.workspaceId, appId: 'A12345678', botUserId: 'UBOT',
  });
  config.updateWorkspaceInstallation(turn.workspaceId, { health: 'healthy' });
  assignment.ownerIncarnation = config.putAgentThreadRoute({
    workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs,
    agentId: assignment.agentId, agentGeneration: assignment.agent.configurationGeneration!,
  }).ownerIncarnation;
  const suspend = () => identity.setMembershipAccessOverlay({
    membershipId: membership.id, organizationId: membership.organizationId, accessStatus: 'suspended',
  });
  return { job, stores, env, membership, suspend };
}

async function admitted(t: TestContext, apiRoute = false) {
  const { job, stores, env, suspend } = await setup(t);
  const flags = { installed: true, now: Date.now(), grant: true, starts: 0, observations: 0 };
  resetInstallationAdmissionForTests({ now: () => flags.now });
  configureInstallationAdmission(async () => flags.installed ? 'admitted' : 'refused');
  t.after(() => resetInstallationAdmissionForTests());
  const owner = wholeTurnOwner(stores, env, job);
  assert(owner);
  const { work, turnJobs } = stores;
  const now = flags.now;
  const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: job.turn, assignment: job.assignment, sourceVisibility: 'private', admittedAt: now, executionAuthority: 'ledger',
  }));
  job.runId = run.id;
  assert(turnJobs.enqueue(job));
  const claim = work.claimNextInteractiveRun({
    ownerId: 'pilot_owner', authorityEpoch: 1, claimedAt: now, leaseDurationMs: 120_000,
  });
  assert(claim);
  const message = 'Prepared private question';
  work.prepareRunInput({ runId: run.id, preparedAt: now, body: message, sensitivity: 'private' });
  const executionId = opaqueId('execution', run.id) as RunExecutionId;
  work.createRunExecution({
    id: executionId, runId: run.id, attemptNumber: 1, fencingToken: claim.fencingToken,
    agentName: 'slack-thread', executorKind: 'agent', canonicalModel: model, startedAt: now,
  });
  work.recordRunExecutionRoute({ executionId, recordedAt: now,
    ...(apiRoute ? { providerAuthRoute: 'openai_api_key' as const } : {}),
  });
  const input: WholeTurnInput = {
    turnId: job.id, conversationKey: slackConversationKey(job.turn), message, requestedModel: 'gemini-4-neon',
    route: {
      ...owner, version: 1, executor: 'antigravity-acp', surface: 'direct_message', payer: 'member-subscription',
      profileRef: 'profile', profileGeneration: 'current', runnerId: 'runner', policyRevision: '1', catalogRevision: '1',
      model: 'gemini-4-neon', effort: 'low',
    },
    execution: { runId: run.id, executionId, fence: claim.fencingToken },
  };
  const target = wholeTurnTarget(input);
  const grant: WholeTurnGrant = { route: structuredClone(input.route), admitted: target, expiresAt: now + 60_000 };
  const { db } = stores.config;
  db.exec('CREATE TABLE pilot_reservations (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  function saved(key: string) {
    const row = db.get('SELECT body FROM pilot_reservations WHERE id = ?', key);
    return row && JSON.parse(String(row.body));
  }
  const { current, claim: claimLaunch } = wholeTurnAuthority(stores, env, {
    runId: run.id, executionId, leaseOwner: claim.leaseOwner, grant: async key =>
      flags.grant && key === target.key ? grant : undefined,
    reserved: candidate => {
      assert.deepEqual(candidate, target);
      return saved(candidate.key)?.checkpoint.kind === 'uncertain';
    },
  }, () => flags.now);
  const journal: WholeTurnJournal = {
    async edit(key, apply) {
      return db.transaction(() => {
        assert.deepEqual(key, target);
        assert.equal(work.getRun(run.id)?.fencingToken, key.fence);
        const { result, entry } = apply(saved(key.key));
        if (entry) db.run('INSERT OR REPLACE INTO pilot_reservations VALUES (?, ?)', key.key, JSON.stringify(entry));
        return result;
      });
    },
  };
  const runner: WholeTurnRunner = {
    async start(candidate, message) {
      assert(await claimLaunch(candidate, message));
      const { key, digest, runnerId, profileGeneration } = candidate;
      flags.starts++;
      return { key, digest, runnerId, profileGeneration, receiptId: 'receipt' };
    },
    async observe() {
      flags.observations++;
      return { text: 'Synthetic reply', returnedModel: null, usage: null };
    },
    async lookup() { return undefined; },
    async stop() {},
  };
  const execute = () => createWholeTurnDriver(wholeTurnHost(journal, current), runner).execute(input);
  return { input, execute, flags, current, target, grant, stores, runner, suspend, executionId, job,
    claimLaunch, host: wholeTurnHost(journal, current), env,
  };
}

test('the original member can run one private admitted turn and replay only while still linked', async t => {
  const f = await admitted(t);
  const answer = await f.execute();
  assert.equal(answer.text, 'Synthetic reply');
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'invoked');
  assert.deepEqual(await f.execute(), answer);
  f.suspend();
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 1);
  assert.equal(f.flags.observations, 1);
});

test('an owner or admin who is not the original sender cannot spend the personal grant', async t => {
  const { stores, env, job, suspend } = await setup(t);
  assert(wholeTurnOwner(stores, env, job));
  for (const patch of [
    { speaker: undefined }, { speaker: { kind: 'unavailable' } }, { actorMembershipId: undefined }, { actorMembershipId: 'other' }, { userId: 'UOTHER' },
    { channelType: 'mpim' }, { channelType: 'channel' }, { source: 'app_mention' }, { sharedChannel: true },
    { futureHostFeature: true }, { interactionIntent: {} }, { sessionThreadTs: 'earlier' },
    { channelId: 'Dweb_aaaaaaaaaaaaaaaa' }, { attachments: [{}] }, { setupWake: {} }, { frontDesk: {} },
    { managementApprovalProposalId: 'proposal' }, { uiResponse: {} }, { agentAsk: {} }, { edit: {} },
  ]) {
    const copy = structuredClone(job);
    Object.assign(copy.turn, patch);
    copy.assignment.channelId = copy.turn.channelId;
    assert.equal(wholeTurnOwner(stores, env, copy), undefined);
  }
  const changed = structuredClone(job);
  changed.assignment.agent.creatorMembershipId = 'other';
  changed.assignment.agent.unplacedDmAccess = 'creator_and_admins';
  assert.equal(wholeTurnOwner(stores, env, changed), undefined);
  suspend();
  assert.equal(wholeTurnOwner(stores, env, job), undefined);
});

test('revoked or expired enrollment, changed input or profile, ended job and stale lease refuse before launch', async t => {
  const f = await admitted(t);
  assert(await f.current(f.target));
  f.flags.grant = false;
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.flags.grant = true;
  const generation = f.grant.route.profileGeneration;
  f.grant.route.profileGeneration = 'reconnected';
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.grant.route.profileGeneration = generation;
  f.input.message = 'unadmitted question';
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.input.message = 'Prepared private question';
  f.flags.now += 60_000;
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.grant.expiresAt += 120_000;
  assert(await f.current(f.target));
  f.flags.now += 60_000;
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.flags.now -= 60_000;
  f.stores.turnJobs.markError(f.job.id);
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'ready');
});

test('revoking membership while observing the real pending job withholds the answer', async t => {
  const f = await admitted(t);
  f.runner.observe = async () => {
    f.suspend();
    return { text: 'withheld', returnedModel: null, usage: null };
  };
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 1);
});

test('a suspended installation or a newly shared Agent invalidates a queued private turn', async t => {
  const f = await admitted(t);
  const { config } = f.stores;
  const workspaceId = f.job.turn.workspaceId;
  assert(await f.current(f.target));
  f.flags.installed = false;
  f.flags.now += 35_000;
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
  config.updateWorkspaceInstallation(workspaceId, { health: 'revoked' });
  const env = transportEnv('fixture_a');
  assert.equal(wholeTurnOwner(f.stores, env, f.job), undefined);
  config.updateWorkspaceInstallation(workspaceId, { health: 'healthy' });
  assert(wholeTurnOwner(f.stores, env, f.job));
  config.putAgentChannelGrant({
    workspaceId, agentId: f.job.assignment.agentId, channelId: 'C12345678',
    status: 'active', createdByMembershipId: f.job.turn.actorMembershipId!,
  });
  assert.equal(wholeTurnOwner(f.stores, env, f.job), undefined);
});

test('an expired invoked Work lease goes to recovery and cannot spend a second grant', async t => {
  const f = await admitted(t);
  const { work } = f.stores;
  f.runner.observe = async () => { throw new Error('transport failed'); };
  await assert.rejects(f.execute(), { kind: 'unavailable' });
  f.flags.now += 120_001;
  f.grant.expiresAt += 120_000;
  assert.equal(work.claimNextInteractiveRun({
    ownerId: 'other_coordinator', authorityEpoch: 1, claimedAt: f.flags.now, leaseDurationMs: 120_000,
  }), undefined);
  const execution = work.getRunExecution(f.executionId)!;
  assert.equal(work.getRun(execution.runId)?.status, 'recovery_required');
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 1);
});

test('a second active linked person and an admin with permission to DM cannot borrow the creator’s grant', async t => {
  const { stores, env, job, membership } = await setup(t);
  const { turn, assignment } = job;
  const { resolution: other } = stores.identity.provisionSlackMember({
    slackTeamId: turn.workspaceId, slackUserId: 'U87654321',
  });
  assert.notEqual(other.membership.id, membership.id);
  assert.equal(membership.role, 'owner');
  const otherSender = structuredClone(job);
  otherSender.turn.userId = other.user.slackUserId;
  otherSender.turn.actorMembershipId = other.membership.id;
  assert.equal(wholeTurnOwner(stores, env, otherSender), undefined);

  assignment.agent = stores.config.createAgent({
    id: 'other_agent', name: 'Another Reader', instructions: 'Read.', enabled: true, lifecycle: 'active',
    creatorMembershipId: other.membership.id, skills: [], mcpServers: [], apiConnections: [], repositories: [],
    unplacedDmAccess: 'creator_and_admins',
  });
  assignment.agentId = assignment.agent.id;
  turn.threadTs = turn.messageTs = '1800000000.000002';
  assignment.ownerIncarnation = stores.config.putAgentThreadRoute({
    workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs,
    agentId: assignment.agentId, agentGeneration: assignment.agent.configurationGeneration!,
  }).ownerIncarnation;
  assert.equal(wholeTurnOwner(stores, env, job), undefined);
  turn.userId = other.user.slackUserId;
  turn.actorMembershipId = other.membership.id;
  assert.equal(wholeTurnOwner(stores, env, job), undefined);
});

test('a reserved execution has one launch even when two different runners try to claim it', async t => {
  const f = await admitted(t);
  const { target, claimLaunch, input: { message } } = f;
  assert.equal(await claimLaunch(target, message), false);
  assert.deepEqual(await f.host.claim(target, async () => {}), { kind: 'reserved' });
  assert.equal(await claimLaunch(target, message + ' changed'), false);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'ready');
  const claims = await Promise.all([claimLaunch(target, message), claimLaunch(target, message)]);
  assert.deepEqual(claims.sort(), [false, true]);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'invoked');
  await assert.rejects(f.execute(), { kind: 'unknown' });
  assert.equal(await claimLaunch(target, message), false);
  assert.equal(f.flags.starts, 0);
});

test('Stop after reservation or revoked access during the last grant read prevents invocation', async t => {
  const f = await admitted(t);
  await f.host.claim(f.target, async () => {});
  const pending = f.claimLaunch(f.target, f.input.message);
  await f.host.revoke(f.target);
  assert.equal(await pending, false);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'ready');

  const next = await admitted(t);
  await next.host.claim(next.target, async () => {});
  const pendingGrant = next.claimLaunch(next.target, next.input.message);
  next.suspend();
  assert.equal(await pendingGrant, false);
  assert.equal(next.stores.work.getRunExecution(next.executionId)?.modelInvocationStatus, 'ready');
});

test('an API-funded Work route cannot be repurposed for a subscription turn', async t => {
  const f = await admitted(t, true);
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
});

test('when Work reclaims a pre-launch lease the old execution loses authority', async t => {
  const f = await admitted(t);
  const { work } = f.stores;
  assert(await f.current(f.target));
  f.flags.now += 120_001;
  f.grant.expiresAt += 120_000;
  const claim = work.claimNextInteractiveRun({
    ownerId: 'other_coordinator', authorityEpoch: 1, claimedAt: f.flags.now, leaseDurationMs: 120_000,
  });
  assert(claim);
  assert.equal(claim.run.id, f.input.execution.runId);
  assert(claim.fencingToken > f.target.fence);
  assert.equal(await f.claimLaunch(f.target, f.input.message), false);
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
});

test('a suspended and then reinstated membership cannot resume the previous grant', async t => {
  const f = await admitted(t);
  f.suspend();
  const { membership } = f.stores.identity.resolveSlackIdentity(f.job.turn.workspaceId, f.job.turn.userId)!;
  f.stores.identity.setMembershipAccessOverlay({
    membershipId: membership.id, organizationId: membership.organizationId, accessStatus: 'active',
  });
  const owner = wholeTurnOwner(f.stores, f.env, f.job);
  assert(owner);
  assert.notEqual(owner.agentRevision, f.grant.route.agentRevision);
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
});

test('a failed delivery retries the saved Work response without granting another prompt', async t => {
  const f = await admitted(t);
  const { work } = f.stores;
  const answer = await f.execute();
  const { runId } = work.getRunExecution(f.executionId)!;
  const fence = { runId, fencingToken: f.target.fence };
  const now = f.flags.now;
  work.settleRunExecution({
    executionId: f.executionId, fencingToken: fence.fencingToken, finishedAt: now,
    modelInvocationStatus: 'settled', outcome: 'succeeded',
  });
  const run = work.recordRunResponse({
    ...fence, executionId: f.executionId, recordedAt: now, sensitivity: 'private',
    approvedOutput: answer.text, renderedPayload: answer.text,
  });
  work.startRunDelivery({ ...fence, method: 'fixture', attemptId: 'attempt_1', startedAt: now });
  work.finalizeRunDelivery({ ...fence, attemptId: 'attempt_1', finalizedAt: now, outcome: 'failed' });
  await assert.rejects(f.execute(), { kind: 'authority' });
  const retry = work.startRunDelivery({ ...fence, method: 'fixture', attemptId: 'attempt_2', startedAt: now });
  assert.equal(retry.renderedPayloadRef, run.renderedPayloadRef);
  assert.equal(work.getContent(retry.renderedPayloadRef!, now)?.body, answer.text);
  const done = work.finalizeRunDelivery({
    ...fence, attemptId: 'attempt_2', finalizedAt: now, outcome: 'delivered', deliveryRef: 'fixture_reply',
  });
  assert.equal(done.terminalDisposition, 'succeeded');
  assert.equal(work.getRunExecution(f.executionId)?.flueSubmissionRef, null);
  assert.equal(f.flags.starts, 1);
  assert.equal(f.flags.observations, 1);
});

test('an Owner suspending and reactivating a member invalidates the grant even without an access overlay', async t => {
  const f = await admitted(t);
  const { identity } = f.stores;
  const member = f.job.turn.actorMembershipId!;
  const { resolution: other } = identity.provisionSlackMember({
    slackTeamId: f.job.turn.workspaceId, slackUserId: 'U87654321',
  });
  identity.updateMembershipAuthority({
    membershipId: other.membership.id, role: 'owner', actorMembershipId: member,
    authenticationSurface: 'better_auth', correlationId: 'request_new_owner', reasonCode: 'owner_promoted_member',
  });
  assert(await f.current(f.target));
  const change = (status: 'suspended' | 'active') => identity.updateMembershipAuthority({
    membershipId: member, status, actorMembershipId: other.membership.id,
    authenticationSurface: 'better_auth', correlationId: 'request_' + status, reasonCode: 'owner_updated_member',
  });
  change('suspended');
  assert.equal(await f.current(f.target), undefined);
  change('active');
  assert.equal(identity.getMembershipAccessOverlay(member), undefined);
  const owner = wholeTurnOwner(f.stores, f.env, f.job);
  assert(owner);
  assert.notEqual(owner.agentRevision, f.grant.route.agentRevision);
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 0);
});

test('a pending or completed transfer to the thread runner bars the pilot', async t => {
  const f = await admitted(t);
  assert(await f.current(f.target));
  assert(f.stores.turnJobs.assignRunner(f.job.id));
  assert.equal(await f.current(f.target), undefined);
  f.stores.turnJobs.confirmRunner(f.job.id);
  assert.equal(f.stores.turnJobs.getPendingByRunId(f.stores.work.getRunExecution(f.executionId)!.runId)?.executor, 'runner');
  assert.equal(await f.current(f.target), undefined);
});

test('unreadable local state never leaks through a current check or authorizes launch', async t => {
  const f = await admitted(t);
  await f.host.claim(f.target, async () => {});
  t.mock.method(f.stores.identity, 'getOrganization', () => { throw new Error('private local detail'); });
  await assert.rejects(f.execute(), { kind: 'authority', message: 'Whole-turn authority unavailable.' });
  assert.equal(await f.claimLaunch(f.target, f.input.message), false);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'ready');
});
