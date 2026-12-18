import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup, turn, jobFor, startCommand } from './fixtures/engine-container.ts';

test('an unknown durable record cannot turn into a fresh reservation', async t => {
  const { storage, link, container } = setup(t);
  storage.value = { version: 2 };
  assert.equal((await link({ op: 'start', turn, request: { job: jobFor(), command: startCommand } })).ok, false);
  assert.deepEqual(storage.value, { version: 2 });
  assert.equal(container.calls.started.length, 0);
});

test('permit delivery observes a synced record and competing spends cannot both win', async t => {
  const { storage, started, progress, egress, container, grant } = setup(t);
  const { job, placeholder } = await started();
  const spend = () => egress({ op: 'spend', placeholder, model: turn.apiModel });
  container.state.beforeFetch = async () => {
    assert.ok(storage.synced);
    assert.equal(grant()?.permittedSeq, 1);
    assert.equal((await Promise.all([spend(), spend()])).filter(result => result.allow).length, 1);
  };
  await progress(job, { kind: 'permit', seq: 1 });
  assert.equal(grant()?.spent, 1);
  assert.ok(storage.synced);
});

test('checks use plain reads and a refused spend or repeated usage report never writes or syncs', async t => {
  const { storage, started, progress, egress } = setup(t);
  const { job, placeholder } = await started();
  const counts = () => [storage.writes, storage.syncs];
  const before = counts();
  const transactions = storage.transactions;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 0 });
  assert.equal(storage.transactions, transactions);
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
  assert.deepEqual(counts(), before);
  await progress(job, { kind: 'permit', seq: 1 });
  assert.ok((await egress({ op: 'spend', placeholder, model: turn.apiModel })).allow);
  const report = { seq: 1, responseId: 'msg', state: 'final' as const, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
  assert.ok((await egress({ op: 'report', placeholder, report })).allow);
  const after = counts();
  assert.ok((await egress({ op: 'report', placeholder, report })).allow);
  assert.deepEqual(counts(), after);
});
