import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cron } from 'croner';

import type { PlatformEnv } from '../src/config/state-backend.ts';
import { WorkspaceManagementService } from '../src/management/service.ts';
import { invokeSlackScheduleAction } from '../src/management/slack-schedule-actions.ts';
import { resolveSlackManagementActor, scheduleToolOperation } from '../src/management/slack-tools.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { enroll } from './fixtures/engine-binding.ts';
import { clearFunding } from './helpers/funded-schedule.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

test('a Slack save after repeated funding changes only projects the near five-minute slots', async t => {
  const storage = new FakeObjectStorage();
  t.after(() => storage.database.close());
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'test' });
  const { config, identity, management, routines } = localGatewayAppStores(stores);
  const workspaceId = 'T_QUEUE';
  const channelId = 'C_QUEUE';
  const agentId = 'agent_queue';
  const owner = await createSlackOwner(identity, { teamId: workspaceId });
  const creatorMembershipId = owner.membership.id;
  await config.createAgent({
    id: agentId, name: 'Queue', instructions: 'Watch the queue.', enabled: true,
    creatorMembershipId, editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.putAgentChannelGrant({
    agentId, workspaceId, channelId, status: 'active', createdByMembershipId: creatorMembershipId,
  }, undefined, 'system');
  const now = () => Date.UTC(2026, 7, 21, 12, 1);
  const service = new WorkspaceManagementService({ identity, config, management, routines, routineSchedulingAvailable: true, now });
  const save = async (turnJobId: string) => {
    const signal = {
      agentId, workspaceId, channelId, turnJobId, conversationKind: 'channel' as const,
      eventId: 'Ev_' + turnJobId, slackUserId: owner.user.slackUserId,
      threadTs: '1800000000.000100', messageTs: '1800000000.000100',
      requesterTimezone: 'UTC', requesterText: 'Send a queue update every five minutes.',
    };
    return invokeSlackScheduleAction({
      signal, context: await resolveSlackManagementActor(signal, identity),
      operation: scheduleToolOperation(signal, {
        action: 'create', name: 'Queue update', taskText: 'Post the queue length.', requiredConnectionAccountIds: [],
        scheduleKind: 'cron', cronExpression: '0-59/5 * * * *',
      }),
      dependencies: { management, routines, service, now },
    });
  };

  for (let i = 0; i < 60; i++) {
    await enroll(config, agentId);
    await clearFunding(config, agentId);
  }
  await enroll(config, agentId);
  assert.equal((await save('first')).outcome, 'failed');
  assert.deepEqual(await routines.listRoutines(), []);
  await clearFunding(config, agentId);
  assert.ok((await config.getAgent(agentId)).revision > 120);

  const statements = t.mock.method(storage.sql, 'exec');
  const nextRun = Cron.prototype.nextRun;
  let slots = 0;
  t.mock.method(Cron.prototype, 'nextRun', function (this: Cron, after: Date) {
    if (++slots > 1_000) throw new Error('Unexpected full-year projection');
    return nextRun.call(this, after);
  });
  const result = await save('second');
  assert.ok(slots <= 1_000, `visited ${slots} slots`);
  assert.ok(statements.mock.callCount() < 200, `executed ${statements.mock.callCount()} SQL statements`);
  assert.equal(result.outcome, 'applied');
  const saved = await routines.getRoutine(result.routineId);
  assert.equal(saved?.nextRunAt, Date.UTC(2026, 7, 21, 12, 5));
  assert.equal(saved?.projectedDailyStarts, 288);
  assert.equal(saved?.reservationWindows.length, 577);
  assert.equal((await config.getAgentScheduleReference(result.routineId))?.agentId, agentId);
});
