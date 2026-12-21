import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enroll } from './fixtures/engine-binding.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';

test('an ordinary run still finishes with NULL engine state and enrollment leaves its creator schedule active', async t => {
  const { db, add, manual, routines, config } = await scheduleKit();
  t.after(() => db.close());
  const routine = await add();
  const { id: occurrenceId } = await manual();
  await routines.startAdmissionAttempt({ occurrenceId, owner: 'test', invokeStartedAt: START, leaseUntil: START + 1 });
  assert.equal(await routines.beginOccurrence({ occurrenceId, flueRunId: 'ordinary', startedAt: START }), 'started');
  assert.equal((await routines.transitionRun({ occurrenceId, from: ['running'], to: 'succeeded', at: START + 1 })).status, 'succeeded');
  const { AGENT } = await import('./helpers/agent-recipe-setup.ts');
  await enroll(config, AGENT);
  assert.equal((await routines.getRoutine(routine.id))?.state, 'active');
  assert.equal((await manual()).id, occurrenceId);
  assert.equal(db.get('SELECT engine_run_json FROM routine_runs')!.engine_run_json, null);
});
