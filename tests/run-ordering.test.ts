import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openStateDb } from '../src/state/node-state-db.ts';
import { opaqueId } from '../src/work/admission.ts';
import { prepareSubmitRun, submitRun, type SubmitRunInput } from '../src/work/submit-run.ts';
import { SqliteWorkStore, WorkStoreLogic } from '../src/work/store.ts';

const NOW = 1_940_000_000_000;

test('same ordering key claims in admission order while unrelated bindings remain claimable', async (t) => {
  const store = new SqliteWorkStore(':memory:', { now: () => NOW });
  t.after(() => store.close());
  const first = await submitRun(store, submission('first', 'shared', NOW));
  const second = await submitRun(store, submission('second', 'shared', NOW + 1));
  const unrelated = await submitRun(store, submission('unrelated', 'other', NOW + 2));

  const claimA = await store.claimNextInteractiveRun({
    ownerId: 'driver_a', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 3,
  });
  const claimB = await store.claimNextInteractiveRun({
    ownerId: 'driver_b', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 3,
  });
  const blocked = await store.claimNextInteractiveRun({
    ownerId: 'driver_c', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 3,
  });

  assert.equal(claimA?.run.id, first.run.id);
  assert.equal(claimB?.run.id, unrelated.run.id);
  assert.equal(blocked, undefined);
  await store.releaseRunLease({
    runId: first.run.id, ownerId: 'driver_a', fencingToken: claimA!.fencingToken,
    outcome: 'settled', terminalDisposition: 'skipped', reasonCode: 'ordering_fixture_done',
    releasedAt: NOW + 4,
  });
  const claimSecond = await store.claimNextInteractiveRun({
    ownerId: 'driver_c', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 5,
  });
  assert.equal(claimSecond?.run.id, second.run.id);
});

test('two Bindings on one Work block only when their ordering keys match', async (t) => {
  const store = new SqliteWorkStore(':memory:', { now: () => NOW });
  t.after(() => store.close());
  const workId = opaqueId('work', 'shared-work');
  const first = await submitRun(store, submission('binding-a', 'ordering-a', NOW, workId));
  const second = await submitRun(store, submission('binding-b', 'ordering-b', NOW + 1, workId));
  const claimA = await store.claimNextInteractiveRun({
    ownerId: 'driver_a', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 2,
  });
  const claimB = await store.claimNextInteractiveRun({
    ownerId: 'driver_b', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 2,
  });
  assert.deepEqual(new Set([claimA?.run.id, claimB?.run.id]), new Set([first.run.id, second.run.id]));
});

test('an unfinished legacy Run cannot block a later ledger Run on the same ordering key', async (t) => {
  const store = new SqliteWorkStore(':memory:', { now: () => NOW });
  t.after(() => store.close());
  const legacyInput = submission('legacy', 'promoted-channel', NOW);
  legacyInput.execution.authority = 'legacy';
  const legacy = await submitRun(store, legacyInput);
  const ledger = await submitRun(store, submission('ledger', 'promoted-channel', NOW + 1));

  const claim = await store.claimNextInteractiveRun({
    ownerId: 'driver_promoted', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW + 2,
  });

  assert.equal((await store.getRun(legacy.run.id))?.status, 'admitted');
  assert.equal(claim?.run.id, ledger.run.id);
});

for (const sameBinding of [true, false]) {
  const scope = sameBinding ? 'one binding' : 'two bindings';
  for (const skew of [0, -1]) {
    test(`admission order survives reversed IDs and a ${skew} ms clock change across ${scope}`, async t => {
      const store = new SqliteWorkStore(':memory:', { now: () => NOW });
      t.after(() => store.close());
      const first = submission('one', 'shared', NOW);
      const later = submission('two', 'shared', NOW + skew);
      first.trigger.runId = 'run_zzz_first';
      later.trigger.runId = 'run_aaa_second';
      if (sameBinding) {
        later.work = first.work;
        later.binding = first.binding;
      }
      await submitRun(store, first);
      await submitRun(store, later);
      const claim = (ownerId: string, claimedAt: number) =>
        store.claimNextInteractiveRun({ ownerId, authorityEpoch: 1, leaseDurationMs: 100, claimedAt });
      assert.equal((await claim('driver_a', NOW))?.run.id, first.trigger.runId);
      assert.equal(await claim('driver_b', NOW + 1), undefined);
      const retry = await claim('driver_b', NOW + 101);
      assert.equal(retry?.run.id, first.trigger.runId);
      assert.equal(retry?.fencingToken, 2);
      assert.equal(await claim('driver_c', NOW + 102), undefined);
      await store.releaseRunLease({
        runId: retry!.run.id, ownerId: 'driver_b', fencingToken: retry!.fencingToken,
        outcome: 'settled', terminalDisposition: 'skipped', reasonCode: 'ordering_fixture_done',
        releasedAt: NOW + 103,
      });
      assert.equal((await claim('driver_c', NOW + 104))?.run.id, later.trigger.runId);
    });
  }
}

test('a new arrival with an earlier clock cannot pass a lease, retry or recovery hold', async t => {
  const store = new SqliteWorkStore(':memory:', { now: () => NOW });
  t.after(() => store.close());
  const first = await submitRun(store, submission('head', 'shared', NOW));
  const claim = (ownerId: string) =>
    store.claimNextInteractiveRun({ ownerId, authorityEpoch: 1, leaseDurationMs: 100, claimedAt: NOW });
  const original = await claim('driver_a');
  assert.equal(original?.run.id, first.run.id);
  await submitRun(store, submission('later', 'shared', NOW - 10));
  assert.equal(await claim('driver_b'), undefined);
  await store.releaseRunLease({
    runId: first.run.id, ownerId: 'driver_a', fencingToken: original!.fencingToken,
    outcome: 'requeue', reasonCode: 'ordering_fixture_retry', releasedAt: NOW,
  });
  const retry = await claim('driver_b');
  assert.equal(retry?.run.id, first.run.id);
  await store.releaseRunLease({
    runId: first.run.id, ownerId: 'driver_b', fencingToken: retry!.fencingToken,
    outcome: 'recovery_required', reasonCode: 'ordering_fixture_hold', releasedAt: NOW,
  });
  const other = await submitRun(store, submission('free', 'other', NOW + 1));
  assert.equal((await claim('driver_c'))?.run.id, other.run.id);
  assert.equal(await claim('driver_d'), undefined);
});

test('keep a lease and retry that an earlier coordinator granted out of insertion order', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new WorkStoreLogic(db, { now: () => NOW });
  const earlier = store.admitShadowRun(prepareSubmitRun(submission('first', 'shared', NOW)));
  const leased = store.admitShadowRun(prepareSubmitRun(submission('second', 'shared', NOW - 1)));
  // The previous claim query picked the second arrival on its earlier timestamp.
  db.run(
    `UPDATE runs SET status = 'preparing_input', lease_owner = 'driver_old',
       lease_until = ?, fencing_token = 1 WHERE id = ?`,
    NOW + 100, leased.run.id,
  );
  const claim = (claimedAt: number) =>
    store.claimNextInteractiveRun({ ownerId: 'driver_new', authorityEpoch: 1, leaseDurationMs: 100, claimedAt });
  assert.equal(claim(NOW + 1), undefined);
  const retry = claim(NOW + 101);
  assert.equal(retry?.run.id, leased.run.id);
  assert.equal(retry?.fencingToken, 2);
  store.releaseRunLease({
    runId: leased.run.id, ownerId: 'driver_new', fencingToken: 2, outcome: 'settled',
    terminalDisposition: 'skipped', reasonCode: 'ordering_fixture_done', releasedAt: NOW + 102,
  });
  assert.equal(claim(NOW + 103)?.run.id, earlier.run.id);
});

function submission(
  suffix: string,
  ordering: string,
  createdAt: number,
  workId = opaqueId('work', `ordering:${suffix}`),
): SubmitRunInput {
  return {
    work: { id: workId, kind: 'conversation', createdAt: NOW },
    binding: {
      id: opaqueId('binding', `ordering:${suffix}`), adapterKind: 'conformance',
      externalAccountId: opaqueId('account', 'ordering'),
      externalConversationId: opaqueId('conversation', `ordering:${suffix}`), generation: 1,
      sourceVisibility: 'public', configMode: 'resolve_each_run',
      orderingKey: opaqueId('ordering', ordering), createdAt: NOW,
    },
    trigger: {
      runId: opaqueId('run', `ordering:${suffix}`), runKind: 'interactive',
      kind: 'ordering_fixture', ref: opaqueId('trigger', `ordering:${suffix}`),
      dedupeKey: opaqueId('dedupe', `ordering:${suffix}`), body: suffix, createdAt,
    },
    actor: { ref: opaqueId('actor', 'ordering'), trustTier: 'system' },
    safeConfig: {
      schemaVersion: 1, profileId: 'agent_ordering',
      configuredModel: 'anthropic/claude-sonnet-4-6',
      snapshotDigest: '1'.repeat(64), capabilityDigest: '2'.repeat(64),
      skillNames: [], connectionIds: [], repositoryIds: [], memoryMode: 'public',
      ceilings: { maxModelAttempts: 20, maxToolCalls: 1_000, maxActionAttempts: 0, timeoutMs: 900_000 },
    },
    execution: { authority: 'ledger', coordinatorKind: 'interactive', authorityEpoch: 1 },
    audit: {
      eventId: opaqueId('audit', `ordering:${suffix}`),
      idempotencyKey: opaqueId('auditkey', `ordering:${suffix}`),
    },
  };
}
