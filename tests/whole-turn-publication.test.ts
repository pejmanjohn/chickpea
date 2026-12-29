import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { sha256HexNode } from '../src/security/digest.ts';
import { publishWholeTurn, wholeTurnReply } from '../src/slack/whole-turn-admission.ts';
import { parsePersistedEnvelope } from '../src/slack/web-client-presenter.ts';
import { admitted } from './helpers/whole-turn-admission.ts';

type Lease = Parameters<typeof publishWholeTurn>[2];

async function ready(t: TestContext, change: Record<string, unknown> = {}, approvedOutput?: string, rawAnswer?: string) {
  const f = await admitted(t);
  const { work } = f.stores;
  if (rawAnswer) f.flags.answer = rawAnswer;
  const answer = await f.execute();
  const { runId } = work.getRunExecution(f.executionId)!;
  const fencingToken = f.target.fence;
  const now = f.flags.now;
  const reply = wholeTurnReply(f.job.turn, approvedOutput ?? answer.text);
  work.settleRunExecution({
    executionId: f.executionId, fencingToken, finishedAt: now, modelInvocationStatus: 'settled', outcome: 'succeeded',
  });
  const envelope = JSON.parse(reply.renderedPayload);
  Object.assign(envelope.payload, change);
  const renderedPayload = JSON.stringify(envelope);
  work.recordRunResponse({
    runId, fencingToken, executionId: f.executionId, recordedAt: now, sensitivity: 'private',
    approvedOutput: reply.approvedOutput, renderedPayload,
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
  f.flags.grant = true;
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.equal(f.flags.starts, 1);
  assert.equal(f.flags.observations, 1);
});

test('an uncertain post stays pending until reconciled and an unknown receipt bars retry', async t => {
  const f = await ready(t);
  await assert.rejects(f.publish(f.lease, async () => { throw new Error('private post diagnostics'); }),
    { kind: 'delivery_unknown', message: 'Whole-turn delivery unconfirmed.' });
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

async function deliveryTakeover(t: TestContext) {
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
  return { ...f, next: { ...lease, leaseOwner: claim.leaseOwner, fencingToken: claim.fencingToken } };
}

for (const action of ['membership suspension', 'journal Stop', 'job Stop']) {
  test(action + ' after delivery takeover suppresses a retry with a current permit', async t => {
    const f = await deliveryTakeover(t);
    if (action === 'membership suspension') f.suspend();
    if (action === 'journal Stop') {
      await f.host.revoke({ ...f.target, fence: f.next.fencingToken });
      assert.equal(f.saved(f.target.key).checkpoint.kind, 'stopped');
    }
    if (action === 'job Stop') {
      // The current steering writer serves legacy rows only. Simulate the
      // required ledger owner's durable Stop without a journal tombstone.
      const stop = { schemaVersion: 1, role: 'stopped', source: 'typed', stopperUserId: f.job.turn.userId,
        cutoffTs: '1800000000.000002', stoppedAt: f.flags.now };
      f.stores.config.db.run('UPDATE turn_jobs SET stop_json = ? WHERE id = ?', JSON.stringify(stop), f.job.id);
      assert.equal(f.stores.turnJobs.getPendingByRunId(f.runId)?.stop?.role, 'stopped');
      assert.equal(f.saved(f.target.key).checkpoint.kind, 'settled');
    }
    assert.equal(await f.publish(f.next), false);
    assert.equal(f.sent.length, 1);
    assert.equal(f.work.getRun(f.runId)?.deliveryStatus, 'failed');
  });
}

test('the pilot render is credential-safe and cannot be delivered by the ordinary retry parser', async t => {
  const marker = 'xoxb-' + 'a'.repeat(24);
  const f = await ready(t, {}, undefined, '<@U1234> & <!here> ' + marker);
  assert.throws(() => parsePersistedEnvelope(f.renderedPayload));
  assert(await f.publish());
  const payload = JSON.parse(f.sent[0]!.body).payload;
  assert.equal(payload.text, '&lt;@U1234&gt; &amp; &lt;!here&gt; [credential redacted]');
  assert.equal(payload.channel, f.job.turn.channelId);
  assert.equal(payload.thread_ts, f.job.turn.threadTs);
  assert.throws(() => wholeTurnReply(f.job.turn, '&'.repeat(801)), { kind: 'unsupported' });
});

test('a rejected or noncanonical checkpoint cannot release an otherwise approved render', async t => {
  const f = await ready(t);
  const saved = f.saved(f.target.key);
  const { receipt, answer } = saved.checkpoint;
  for (const checkpoint of [
    { kind: 'rejected', receipt },
    { kind: 'settled', receipt, answer: { ...answer, text: ' ' + answer.text } },
  ]) {
    assert.equal(await f.publish({ ...f.lease, checkpoint: () => ({ ...saved, checkpoint }) }), false);
  }
  assert.equal(f.work.getRun(f.runId)?.deliveryStatus, 'not_ready');
  assert.deepEqual(f.sent, []);
  assert(await f.publish());
});
