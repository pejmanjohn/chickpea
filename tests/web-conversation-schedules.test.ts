import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { invokeSlackScheduleAction } from '../src/management/slack-schedule-actions.ts';
import {
  resolveSlackManagementActor, scheduleToolOperation, type SlackManagementSignal,
} from '../src/management/slack-tools.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { WorkspaceManagementService } from '../src/management/service.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const NOW = Date.UTC(2026, 7, 27, 18);
const TEAM = 'T_WEB_SCHEDULE';
const WEB = 'Dweb_abcdefghijklmnop';
const DM = 'D_REAL_DM';

test('a web turn creates, lists, edits, pauses, resumes, runs and disables the person\'s DM schedule; their Slack DM does the same', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-schedule-'));
  const statePath = join(directory, 'state.db');
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const owner = await createSlackOwner(identity, { now: NOW, teamId: TEAM, suffix: 'web-schedule' });
  const config = new SqliteConfigStore(statePath, agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(statePath);
  const routines = new SqliteRoutineStore(statePath, () => NOW);
  try {
    const agent = await config.createAgent({
      id: 'agent_web_schedule', name: 'Sprout', instructions: 'Check connected inboxes.', enabled: true,
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins', lifecycle: 'active',
      configurationGeneration: 1, model: 'local-stub/schedules',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: TEAM, transportMode: 'direct', defaultAgentId: agent.id,
    });
    await config.updateWorkspaceInstallation(TEAM, { runtimeContract: 'chickpea-v1' }, installation.revision);
    const service = new WorkspaceManagementService({
      identity, config, management, routines,
      routineSchedulingAvailable: true,
      directScheduleThreads: { open: async () => DM, start: async () => '1787874270.000100', withdraw: async () => {} },
      now: () => NOW,
      randomId: () => 'unused_random_operation',
    });
    const dependencies = { management, routines, service, now: () => NOW };
    let sequence = 0;
    const turn = (channelId: string, requesterText: string): SlackManagementSignal => {
      sequence += 1;
      const messageTs = `1787874272.000${100 + sequence}`;
      return {
        agentId: agent.id, workspaceId: TEAM, channelId, conversationKind: 'im', threadTs: '1787874271.095969',
        // A web turn's event is its send's claim, which names the conversation.
        slackUserId: owner.binding.slackUserId, eventId: channelId === WEB ? `web:${WEB}:message.${sequence}` : `Ev_${sequence}`, messageTs,
        turnJobId: `msg:${channelId}:${messageTs}`, requesterText,
      };
    };
    const act = async (channelId: string, requesterText: string, data: Parameters<typeof scheduleToolOperation>[1]) => {
      const signal = turn(channelId, requesterText);
      return invokeSlackScheduleAction({
        signal,
        context: await resolveSlackManagementActor(signal, identity),
        operation: scheduleToolOperation(signal, data),
        dependencies,
      });
    };
    const listed = async (channelId: string, named?: string) => {
      const signal = turn(channelId, 'What is scheduled?');
      return (await service.inspectRoutines(
        await resolveSlackManagementActor(signal, identity),
        { workspaceId: TEAM, ...(named ? { channelId: named } : {}) },
      )).routines;
    };

    const digest = {
      action: 'create' as const, description: '', taskText: 'Send me the digest.',
      scheduleKind: 'cron' as const, cronExpression: '0 9 * * *', timezone: 'America/Los_Angeles',
      outputPolicy: 'post' as const, requiredConnectionAccountIds: [],
    };
    assert.equal((await act(WEB, 'Send me the digest every morning.', { ...digest, name: 'Made in web chat' })).outcome, 'applied');
    assert.equal((await act(DM, 'Send me the digest every morning.', { ...digest, name: 'Made in Slack' })).outcome, 'applied');
    const saved = await routines.listRoutines(TEAM, DM);
    const fromWeb = saved.find(({ name }) => name === 'Made in web chat')!;
    const fromSlack = saved.find(({ name }) => name === 'Made in Slack')!;
    assert.deepEqual(
      saved.map(({ destination }) => destination.kind === 'direct_thread' && destination.conversationId), [DM, DM],
      'both live in the person\'s real DM',
    );
    const ids = saved.map(({ id }) => id).sort();
    for (const [place, named] of [[WEB, undefined], [WEB, WEB], [DM, undefined]] as const) {
      assert.deepEqual((await listed(place, named)).map(({ id }) => id).sort(), ids, `${place} naming ${named}`);
    }

    const current = async (id: string) => (await routines.getRoutine(id))!;
    for (const [place, ran] of [[WEB, fromSlack], [DM, fromWeb]] as const) {
      for (const { id } of saved) {
        const edited = await act(place, 'Rename it.', {
          action: 'edit', routineId: id, expectedVersion: (await current(id)).version, name: `Renamed ${place === WEB ? 'in web chat' : 'in Slack'}`,
        });
        assert.equal(edited.outcome, 'applied', place);
        assert.equal((await current(id)).name, `Renamed ${place === WEB ? 'in web chat' : 'in Slack'}`);
        for (const [action, state] of [['pause', 'paused'], ['resume', 'active']] as const) {
          const control = await act(place, `${action} the digest.`, {
            action, routineId: id, expectedVersion: (await current(id)).version,
          });
          assert.equal(control.outcome, 'applied', `${action} from ${place}`);
          assert.equal((await current(id)).state, state);
        }
      }
      const run = await act(place, 'Run the digest now.', { action: 'run', routineId: ran.id });
      assert.equal(run.outcome === 'applied' ? run.effect : undefined, 'run_queued', place);
      assert.equal((await routines.listRuns({ routineId: ran.id })).length, 1);
    }
    const disabled = await act(WEB, 'Disable the digest.', {
      action: 'disable', routineId: fromWeb.id, expectedVersion: (await current(fromWeb.id)).version,
    });
    assert.equal(disabled.outcome, 'applied');
    assert.equal((await current(fromWeb.id)).state, 'disabled');

    const db = openStateDb(statePath);
    try {
      assert.equal(db.all('SELECT * FROM routine_request_provenance WHERE routine_id = ?', fromWeb.id).length > 0, true,
        'the request a web turn made is kept with its schedule');
      for (const table of ['routines', 'routine_revisions', 'routine_request_provenance', 'routine_runs', 'config_agent_schedule_references']) {
        assert.doesNotMatch(JSON.stringify(db.all(`SELECT * FROM ${table}`)), /Dweb_/, table);
      }

      db.run('UPDATE routines SET direct_owner_membership_id = ? WHERE id = ?', 'mem_someone_else', fromSlack.id);
      const requests = () => db.all('SELECT * FROM management_requests').length;
      const before = requests();
      const theirs = await current(fromSlack.id);
      for (const data of [
        { action: 'pause' as const, routineId: theirs.id, expectedVersion: theirs.version },
        { action: 'run' as const, routineId: theirs.id },
        { action: 'edit' as const, routineId: theirs.id, expectedVersion: theirs.version, taskText: 'Send it to me instead.' },
        { action: 'edit' as const, routineId: theirs.id, expectedVersion: theirs.version - 1, name: 'Mine now' },
      ]) {
        await assert.rejects(act(WEB, 'Change that schedule.', data), /The scheduled work was not found\./, data.action);
      }
      assert.equal(requests(), before, 'nothing of another person\'s schedule is recorded');
      assert.deepEqual(await current(fromSlack.id), theirs);
    } finally {
      db.close();
    }
  } finally {
    identity.close();
    config.close();
    management.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
