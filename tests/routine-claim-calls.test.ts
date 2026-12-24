import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoutineAdmissionController } from '../src/routines/admission.ts';
import { RoutineScheduler } from '../src/routines/scheduler.ts';
import { RoutineStoreLogic } from '../src/routines/store.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { SqlParam } from '../src/state/state-db.ts';
import {
  apply, channelRoutine, createAgent, disposition, grant, mcp, MEMBER_SLACK_USER, slackFacts, withFixture,
} from './helpers/management-authority-fixture.ts';
import { counted } from './helpers/counted.ts';

test('an idle heartbeat reads the due page and occupancy without writing to the queue', async t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const calls: string[] = [];
  const sql: string[] = [];
  const logic = new RoutineStoreLogic(counted(db, sql, 'db'));
  const routines = counted(promisify(logic, { close() {} }), calls, 'routines');
  sql.length = 0;
  await routines.claimDueSchedules({ now: Date.now(), owner: 'timer', limit: 25 });
  assert.deepEqual(sql, ['db.transaction', 'db.all', 'db.get']);
  calls.length = 0;
  const admissions = new RoutineAdmissionController(routines, { async execute() { return assert.fail(); } });
  await new RoutineScheduler(routines, admissions).heartbeat(Date.now(), 'timer');
  assert.deepEqual(calls, [
    'routines.cleanupRetention', 'routines.settleExpiredRuns', 'routines.claimDueSchedules', 'routines.listRuns',
  ]);
});

test('a due schedule reaches admission through the original heartbeat calls', () =>
  withFixture('ordinary-claim', async f => {
    const agent = await createAgent(f, f.member, 'agent_orders');
    const channel = 'C_ORDERS';
    await grant(f, agent.id, channel);
    const saved = await apply(f, mcp(f.member), 'save', [channelRoutine(f, agent.id, channel)]);
    assert.equal(disposition(saved), 'applied');
    const [routine] = await f.routines.listRoutines();
    const calls: string[] = [];
    const routines = counted(f.routines, calls, 'routines');
    const admissions = new RoutineAdmissionController(routines, {
      async execute() {
        calls.push('execute');
        return 'completed';
      },
    });
    await new RoutineScheduler(routines, admissions).heartbeat(routine!.nextRunAt!, 'timer');
    assert.deepEqual(calls, [
      'routines.cleanupRetention', 'routines.settleExpiredRuns', 'routines.claimDueSchedules',
      'routines.listRuns', 'routines.listAdmissions', 'routines.startAdmissionAttempt',
      'routines.getRun', 'execute', 'routines.listAdmissions',
    ]);
  }, { slackFacts: slackFacts({ C_ORDERS: { name: 'orders', private: false, member: true, archived: false } },
    { [MEMBER_SLACK_USER]: ['C_ORDERS'] }) }));

for (const marker of ['{"v":1,"agentId":"agent_orders"}', '{}', '{', 'null']) {
  test('a queued obsolete marker is cancelled before dispatch without a queue-wide write: ' + marker, async t => {
    const { scheduleKit } = await import('./helpers/funded-schedule.ts');
    const f = await scheduleKit();
    t.after(() => f.db.close());
    await f.add();
    const old = await f.manual();
    f.db.run('UPDATE routine_runs SET engine_run_json = ? WHERE id = ?', marker, old.id);
    const run = f.db.run.bind(f.db);
    const writes: string[] = [];
    t.mock.method(f.db, 'run', (sql: string, ...params: SqlParam[]) => {
      writes.push(sql);
      if (/UPDATE routine_runs SET status = 'cancelled'/.test(sql) && !params.includes(old.id)) return { changes: 0 };
      return run(sql, ...params);
    });
    const dispatched: string[] = [];
    const admissions = new RoutineAdmissionController(f.routines, {
      async execute(candidate) {
        dispatched.push(candidate.id);
        return 'completed';
      },
    });
    const warnings = t.mock.method(console, 'warn', () => {});
    const now = old.queuedAt + 1;
    await f.routines.claimDueSchedules({ now, owner: 'timer', limit: 25 });
    assert.deepEqual(warnings.mock.calls.map(({ arguments: [line] }) => [line.event, line.cause]), [['run.failed', 'cancelled']]);
    await admissions.process(now, 'timer');
    assert.deepEqual(dispatched, []);
    assert.deepEqual(await f.routines.listAdmissions(old.id), []);
    const current = await f.routines.getRun(old.id);
    assert.equal(current?.status, 'cancelled');
    assert.equal(current.finishedAt, now);
    assert.equal(current.publicError, null);
    assert.equal(writes.length, 1);
  });
}
