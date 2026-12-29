import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { sha256HexNode } from '../src/security/digest.ts';
import { publishWholeTurn } from '../src/slack/whole-turn-admission.ts';
import { admitted } from './helpers/whole-turn-admission.ts';

type Lease = Parameters<typeof publishWholeTurn>[2];

async function ready(t: TestContext, change: Record<string, unknown> = {}, approvedOutput?: string) {
  const f = await admitted(t);
  const { work } = f.stores;
  const answer = await f.execute();
  const { runId } = work.getRunExecution(f.executionId)!;
  const fencingToken = f.target.fence;
  const now = f.flags.now;
  const text = approvedOutput ?? answer.text;
  work.settleRunExecution({
    executionId: f.executionId, fencingToken, finishedAt: now, modelInvocationStatus: 'settled', outcome: 'succeeded',
  });
  const renderedPayload = JSON.stringify({
    method: 'slack_chat_post_message',
    payload: {
      channel: f.job.turn.channelId, thread_ts: f.job.turn.threadTs, text,
      mrkdwn: false, unfurl_links: false, unfurl_media: false, parse: 'none', ...change,
    },
  });
  work.recordRunResponse({
    runId, fencingToken, executionId: f.executionId, recordedAt: now, sensitivity: 'private',
    approvedOutput: text, renderedPayload,
  });
  // Disable further launches. The publisher gets a different, one-attempt permit.
  f.flags.grant = false;
  const permit = {
    target: f.target, route: f.grant.route, receiptId: 'receipt', deliveryFence: fencingToken,
    renderDigest: sha256HexNode(renderedPayload), expiresAt: now + 60_000,
  };
  const lease: Lease = {
    runId, executionId: f.executionId, leaseOwner: 'pilot_owner', fencingToken,
    permit: async () => permit, checkpoint: f.saved,
  };
  const sent: Array<{ attemptId: string; body: string }> = [];
  const send = async (attemptId: string, body: string) => { sent.push({ attemptId, body }); };
  const publish = (withLease = lease, sink = send) =>
    publishWholeTurn(f.stores, f.env, withLease, f.target, sink, () => f.flags.now);
  return { ...f, work, runId, lease, permit, now, renderedPayload, sent, publish };
}

test('one release per fence, then a fresh delivery owner can retry a confirmed failure without a prompt', async t => {
  const f = await ready(t);
  const { work, runId, lease, now } = f;
  assert.deepEqual((await Promise.all([f.publish(), f.publish()])).sort(), [false, true]);
  assert.equal(f.sent.length, 1);
  const first = f.sent[0]!;
  assert.equal(first.body, f.renderedPayload);
  assert.equal(work.getRun(runId)?.deliveryStatus, 'pending');
  assert.equal(await f.publish(), false);
  const { fencingToken } = lease;
  work.finalizeRunDelivery({ runId, fencingToken, attemptId: first.attemptId, finalizedAt: now, outcome: 'failed' });
  assert.equal(await f.publish(), false);
  work.releaseRunLease({
    runId, ownerId: lease.leaseOwner, fencingToken, outcome: 'requeue', releasedAt: now, reasonCode: 'post_failed',
  });
  const claim = work.claimNextInteractiveRun({
    ownerId: 'new_owner', authorityEpoch: 1, claimedAt: ++f.flags.now, leaseDurationMs: 120_000,
  });
  assert(claim && claim.phase === 'delivery' && claim.fencingToken > fencingToken);
  const next = { ...lease, leaseOwner: claim.leaseOwner, fencingToken: claim.fencingToken };
  assert.equal(await f.publish(), false);
  assert.equal(await f.publish(next), false);
  f.permit.deliveryFence = claim.fencingToken;
  assert.equal(await f.publish({ ...next, leaseOwner: lease.leaseOwner }), false);
  assert(await f.publish(next));
  const second = f.sent[1]!;
  assert.equal(f.sent.length, 2);
  assert.notEqual(first.attemptId, second.attemptId);
  assert.equal(first.body, second.body);
  const done = work.finalizeRunDelivery({
    runId, fencingToken: claim.fencingToken, attemptId: second.attemptId, finalizedAt: f.flags.now,
    outcome: 'delivered', deliveryRef: 'fixture_receipt',
  });
  assert.equal(done.terminalDisposition, 'succeeded');
  assert.equal(await f.publish(next), false);
  assert.equal(f.flags.starts, 1);
  assert.equal(f.flags.observations, 1);
});

test('an uncertain post stays pending until reconciled and an unknown receipt bars retry', async t => {
  const f = await ready(t);
  await assert.rejects(f.publish(f.lease, async () => { throw new Error('lost acknowledgement'); }), /lost acknowledgement/);
  const pending = f.work.getRun(f.runId)!;
  assert.equal(pending.deliveryStatus, 'pending');
  assert.equal(await f.publish(), false);
  const done = f.work.finalizeRunDelivery({
    runId: f.runId, fencingToken: pending.fencingToken, attemptId: pending.deliveryAttemptId!,
    finalizedAt: f.now, outcome: 'unknown',
  });
  assert.equal(done.status, 'recovery_required');
  assert.equal(await f.publish(), false);
  assert.deepEqual(f.sent, []);
});

test('a current host permit still requires the actual receipt, protected render, audience and profile', async t => {
  const f = await ready(t);
  const bad = [
    { receiptId: 'other' }, { renderDigest: 'other' }, { expiresAt: f.now },
    { target: { ...f.target, digest: 'other' } }, { route: { ...f.permit.route, profileGeneration: 'reconnected' } },
  ];
  for (const patch of bad) {
    assert.equal(await f.publish({ ...f.lease, permit: async () => ({ ...f.permit, ...patch }) }), false);
  }
  assert.equal(await f.publish({ ...f.lease, permit: async () => undefined }), false);
  assert.equal(await f.publish({ ...f.lease, checkpoint: () => undefined }), false);
  assert.equal(await f.publish({ ...f.lease, checkpoint: () => ({ version: 2 }) }), false);
  assert.equal(await f.publish({ ...f.lease, checkpoint: () => { throw new Error('private data'); } }), false);
  assert.equal(f.work.getRun(f.runId)?.deliveryStatus, 'not_ready');
  assert.deepEqual(f.sent, []);
  assert(await f.publish());
});

test('an approved digest cannot redirect a reply or add effects or change the terminal answer', async t => {
  for (const change of [{ channel: 'DOTHER' }, { thread_ts: 'foreign' }, { text: 'other' }, { blocks: [] }, { unfurl_links: true }]) {
    const f = await ready(t, change);
    assert.equal(await f.publish(), false);
    assert.equal(f.work.getRun(f.runId)?.deliveryStatus, 'not_ready');
    assert.deepEqual(f.sent, []);
  }
  const f = await ready(t, {}, 'different approved answer');
  assert.equal(await f.publish(), false);
  assert.deepEqual(f.sent, []);
});

for (const fault of ['stop', 'suspend', 'stall', 'transfer', 'lease expiry']) {
  test('the final transaction refuses a change during permit lookup: ' + fault, async t => {
    const f = await ready(t);
    f.permit.expiresAt += 180_000;
    if (fault === 'lease expiry') f.flags.now += 120_000;
    f.lease.permit = async () => {
      if (fault === 'stop') await f.host.revoke(f.target);
      if (fault === 'suspend') f.suspend();
      if (fault === 'stall') f.flags.now += 30_000;
      if (fault === 'transfer') assert(f.stores.turnJobs.assignRunner(f.job.id));
      return f.permit;
    };
    assert.equal(await f.publish(), false);
    assert.equal(f.work.getRun(f.runId)?.deliveryStatus, 'not_ready');
    assert.deepEqual(f.sent, []);
  });
}

test('revocation after a confirmed failure suppresses even an approved retry on a new lease', async t => {
  const f = await ready(t);
  assert(await f.publish());
  const { runId, work, now, lease } = f;
  work.finalizeRunDelivery({
    runId, fencingToken: lease.fencingToken, attemptId: f.sent[0]!.attemptId, finalizedAt: now, outcome: 'failed',
  });
  work.releaseRunLease({
    runId, ownerId: lease.leaseOwner, fencingToken: lease.fencingToken, outcome: 'requeue',
    releasedAt: now, reasonCode: 'post_failed',
  });
  const claim = work.claimNextInteractiveRun({
    ownerId: 'replacement', authorityEpoch: 1, claimedAt: ++f.flags.now, leaseDurationMs: 120_000,
  });
  assert(claim && claim.phase === 'delivery');
  f.permit.deliveryFence = claim.fencingToken;
  f.suspend();
  assert.equal(await f.publish({ ...lease, leaseOwner: claim.leaseOwner, fencingToken: claim.fencingToken }), false);
  assert.equal(f.sent.length, 1);
  assert.equal(work.getRun(runId)?.deliveryStatus, 'failed');
  assert.equal(f.flags.starts, 1);
});
