import { RoutineService } from '../../src/routines/service.ts';
import { enroll } from '../fixtures/engine-binding.ts';
import { AGENT, CHANNEL, CREATOR, HOUR, START, WORKSPACE, recipeAgent, recipeKit } from './agent-recipe-setup.ts';

export async function scheduleKit() {
  const kit = recipeKit();
  const { config, routines, db } = kit;
  await config.createAgent(recipeAgent());
  const actor = { actorId: CREATOR, actorClass: 'member' as const, workspaceId: WORKSPACE, channelId: CHANNEL };
  const add = async (id = 'routine_hold', runsAsMembershipId = CREATOR) => {
    const routine = await new RoutineService(routines, { routineId: () => id }).save({
      ...actor, action: 'create', sourceVisibility: 'public',
      definition: {
        name: 'Hourly', description: 'Check every hour.', taskText: 'Report the total.',
        triggerKind: 'schedule', scheduleInput: '0 * * * *',
        scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
      nextRunAt: START + HOUR, projectedDailyStarts: 24, reservations: [{ windowStart: START + HOUR, count: 1 }],
    }, 'save:' + id, 'system');
    await config.putAgentScheduleReference({
      scheduleId: id, agentId: AGENT, workspaceId: WORKSPACE, channelId: CHANNEL,
      createdByMembershipId: CREATOR, runsAsMembershipId, authorityReceiptId: 'receipt_' + id,
      state: 'active', requiredConnectionAccountIds: [], boundRoutineVersion: 1,
    }, 0, 'system');
    return routine;
  };
  return {
    ...kit, add, actor,
    manual: (routineId = 'routine_hold') => routines.createOccurrence({
      routineId, routineVersion: 1, runId: 'run_' + routineId, idempotencyKey: 'manual:' + routineId,
      triggerSource: 'run_now', requestedBy: CREATOR, scheduledFor: START, queuedAt: START, deadlineAt: START + 60_000,
    }),
    resume: (expectedVersion: number) => routines.control({
      ...actor, routineId: 'routine_hold', action: 'resume', expectedVersion, idempotencyKey: 'control:resume',
    }, { kind: 'member', membershipId: CREATOR }),
    clear: () => clearFunding(config, AGENT),
    async legacyActive() {
      const routine = await add();
      await enroll(config, AGENT);
      // A writer predating the hold left a due row alongside the choice.
      db.run("UPDATE routines SET state = 'active', paused_reason = NULL, next_run_at = ? WHERE id = ?", START + HOUR, routine.id);
      return routine;
    },
  };
}

export async function clearFunding(config: import('../../src/config/store.ts').ConfigStore, _agentId: string) {
  const db = (config as unknown as import('../../src/config/store.ts').ConfigStoreLogic).db;
  const { removePart } = await import('../../src/config/workspace-connection-record.ts');
  const { SettingsStoreLogic } = await import('../../src/config/settings-store.ts');
  const store = { db, settings: new SettingsStoreLogic(db) } as import('../../src/config/workspace-connection-record.ts').ConnectionStore;
  for (const vendor of ['openai', 'anthropic'] as const) {
    removePart(store, vendor, 'access');
    removePart(store, vendor, 'refresh');
  }
  db.run("DELETE FROM app_settings WHERE key LIKE 'provider.%.connection'");
}
