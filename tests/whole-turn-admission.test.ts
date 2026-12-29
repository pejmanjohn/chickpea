import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wholeTurnOwner } from '../src/slack/whole-turn-admission.ts';
import { transportEnv } from './fixtures/hosted-claude.ts';
import { admitted, setup } from './helpers/whole-turn-admission.ts';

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

test('the pilot refuses standalone, mismatched or missing hosted bindings', async t => {
  const { stores, env, job } = await setup(t);
  assert(wholeTurnOwner(stores, env, job));
  assert.equal(wholeTurnOwner(stores, {}, job), undefined);
  assert.equal(wholeTurnOwner(stores, transportEnv('fixture_b'), job), undefined);
  stores.config.db.run('DELETE FROM installation_binding');
  assert.equal(wholeTurnOwner(stores, env, job), undefined);
});

test('a grant lookup spanning the admission window cannot observe or claim a reserved launch', async t => {
  const f = await admitted(t);
  await f.host.claim(f.target, async () => {});
  f.grant.expiresAt += 120_000;
  f.flags.grantDelay = 30_000;
  assert.equal(await f.current(f.target), undefined);
  assert.equal(await f.claimLaunch(f.target, f.input.message), false);
  assert.equal(f.stores.work.getRunExecution(f.executionId)?.modelInvocationStatus, 'ready');
});
