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
