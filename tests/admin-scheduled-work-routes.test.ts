import { createHash } from 'node:crypto';
import { scheduleKit } from './helpers/funded-schedule.ts';
import { ADMIN, AGENT, CREATOR, START } from './helpers/agent-recipe-setup.ts';
import { enroll, routeForEnrollment } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { createRoutineAdminApi } from '../src/admin/routines-api.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import { RoutineService } from '../src/routines/service.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../src/routines/schedule-signal.ts';
import type { RoutineDefinitionContent } from '../src/routines/types.ts';
import type { SlackTransport } from '../src/slack/transport/types.ts';
import { promisify } from '../src/state/async-facade.ts';
import { WorkStoreLogic, SqliteWorkStore } from '../src/work/store.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import type { SourceVisibility } from '../src/work/types.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';

const NOW = Date.UTC(2026, 6, 27, 12);
const TOKEN = 'admin-scheduled-work-token';

function definition(): RoutineDefinitionContent {
  return {
    name: 'Approval chaser',
    description: 'Tracks pending approvals.',
    taskText: 'Check pending approvals, update the tracker, and post changes.',
    triggerKind: 'schedule',
    scheduleInput: '0 9 * * 1-5',
    scheduleJson: '{"version":1,"kind":"cron","expression":"0 9 * * 1-5"}',
    timezone: 'America/Los_Angeles',
    outputPolicy: 'post_on_change',
    authorityMode: 'live_channel_v1',
  };
}

async function seededRoutine(
  store: SqliteRoutineStore,
  sourceVisibility: SourceVisibility = 'public',
  threadTs?: string,
) {
  const service = new RoutineService(store, {
    routineId: () => 'routine_admin',
  });
  return service.save({
    action: 'create', actorId: 'U_CREATOR', workspaceId: 'T_TEST', channelId: 'C_TEST',
    ...(threadTs ? { destination: { kind: 'channel' as const, channelId: 'C_TEST', threadTs } } : {}),
    definition: definition(), nextRunAt: NOW + 3_600_000, projectedDailyStarts: 5,
    reservations: [{ windowStart: NOW + 3_600_000, count: 1 }],
    provenance: {
      sourceKind: 'slack_request', requestText: `Every weekday, ${definition().taskText}`,
      eventId: 'channel_0123456789abcdef0123456789abcdef', messageTs: '1785000000.000100', threadTs: '1785000000.000100',
      authoritySource: 'current_request',
    },
    sourceVisibility,
  }, 'seed-routine-admin');
}

async function seedCompletedOneTimeRoutine(store: SqliteRoutineStore, routineId: string) {
  const scheduledFor = NOW - 60 * 60_000;
  await store.save({
    actorId: 'U_CREATOR', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST',
    draft: {
      action: 'create', routineId,
      definition: {
        ...definition(), name: `Completed ${routineId}`, triggerKind: 'once',
        scheduleInput: '2026-07-27T11:00',
        scheduleJson: JSON.stringify({
          version: 1, kind: 'once', localDateTime: '2026-07-27T11:00', at: scheduledFor,
        }),
      },
      nextRunAt: scheduledFor, projectedDailyStarts: 0,
      reservations: [{ windowStart: scheduledFor, count: 1 }],
    },
    idempotencyKey: `seed-completed:${routineId}`,
    sourceVisibility: 'public',
  });
}

async function seedActiveRoutine(store: SqliteRoutineStore, routineId: string, nextRunAt: number) {
  await store.save({
    actorId: 'U_CREATOR', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST',
    draft: {
      action: 'create', routineId,
      definition: { ...definition(), name: routineId },
      nextRunAt, projectedDailyStarts: 5,
      reservations: [{ windowStart: nextRunAt, count: 1 }],
    },
    idempotencyKey: `seed-active:${routineId}`,
    sourceVisibility: 'public',
  });
}

test('Scheduled Work APIs are admin-authenticated, body-safe, filterable, and controllable', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-')), 'state.db');
  const routines = new SqliteRoutineStore(path);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  const work = new SqliteWorkStore(path);
  try {
    const routine = await seededRoutine(routines, 'public', '1785000000.000100');
    await config.createAgent({
      id: 'agent_routine_admin',
      revision: 1,
      name: 'Routine admin profile',
      instructions: 'Handle scheduled work.',
      enabled: true,
      model: 'local-stub/routine-admin',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    await config.putChannel({
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      label: 'routine-admin-lab',
      lifecycle: 'active',
    });
    await config.putAgentChannelGrant({
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      agentId: 'agent_routine_admin',
      status: 'active',
      createdByMembershipId: 'membership_owner',
    });
    await routines.createOccurrence({
      runId: 'rrun_admin', idempotencyKey: 'run-admin', routineId: routine.id,
      routineVersion: routine.version, scheduledFor: NOW, triggerSource: 'run_now',
      requestedBy: 'U_MEMBER', queuedAt: NOW, deadlineAt: NOW + 900_000,
    });
    const app = new Hono();
    app.route('/', createAdminRoutes({
      store: config, settings, routines, work, ...testAdminAuthority(TOKEN),
      knownProviders: new Set(['local-stub']),
    }));

    const unauthorized = await app.request('/admin/api/audit/scheduled_work/routines');
    assert.equal(unauthorized.status, 401);
    const headers = testAdminHeaders(TOKEN, { 'content-type': 'application/json' });
    const list = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&state=active&limit=10',
      { headers },
    );
    assert.equal(list.status, 200);
    const listBody = await list.json() as Record<string, any>;
    assert.equal(listBody.routines.length, 1);
    assert.equal(listBody.routines[0].id, routine.id);
    assert.equal(listBody.routines[0].triggerKind, 'schedule');
    assert.equal(listBody.routines[0].taskText, undefined);
    assert.equal(listBody.capability.reason, 'unsupported_target');
    assert.equal(listBody.limits.concurrentDeploymentRuns, 4);
    assert.equal(listBody.limits.scheduledStartsPerRoutinePerDay, 300);
    assert.equal(listBody.limits.scheduledStartsPerDay, 600);
    assert.equal(listBody.limits.totalStartsRollingDay, 610);
    assert.equal(listBody.limits.retentionDays, 365);
    const currentList = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&state=current&limit=10',
      { headers },
    );
    assert.equal(currentList.status, 200);
    assert.equal(((await currentList.json()) as Record<string, any>).routines[0].state, 'active');
    const allList = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&state=all&limit=10',
      { headers },
    );
    assert.equal(allList.status, 200);
    assert.equal(((await allList.json()) as Record<string, any>).routines.length, 1);
    const completedList = await app.request(
      '/admin/api/audit/scheduled_work/routines?state=completed',
      { headers },
    );
    assert.equal(completedList.status, 200);

    const detail = await app.request(
      `/admin/api/audit/scheduled_work/routines/${routine.id}`,
      { headers },
    );
    assert.equal(detail.status, 200);
    const detailBody = await detail.json() as Record<string, any>;
    assert.equal(detailBody.routine.taskText, definition().taskText);
    assert.deepEqual(detailBody.routine.destination, {
      kind: 'channel', channelId: 'C_TEST', threadTs: '1785000000.000100',
    });
    assert.equal(
      detailBody.revisions[0].provenance.requestText,
      `Every weekday, ${definition().taskText}`,
    );
    assert.equal(detailBody.runs[0].id, 'rrun_admin');
    assert.equal(detailBody.runs[0].canonicalRunId, null);
    assert.equal(Object.hasOwn(detailBody.runs[0], 'sessionDeepLink'), false);
    assert.ok(detailBody.events.some((event: Record<string, unknown>) =>
      event.eventType === 'routine.occurrence_created'));
    const runWire = JSON.stringify(detailBody.runs[0]);
    assert.doesNotMatch(runWire, /taskText|revision|toolOutput|prompt/i);

    const paused = await app.request(
      `/admin/api/audit/scheduled_work/routines/${routine.id}/control`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'pause-one' },
        body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
      },
    );
    assert.equal(paused.status, 200);
    assert.equal(((await paused.json()) as Record<string, any>).routine.state, 'paused');
    const pausedCurrentList = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&state=current&limit=10',
      { headers },
    );
    assert.equal(pausedCurrentList.status, 200);
    assert.equal(((await pausedCurrentList.json()) as Record<string, any>).routines[0].state, 'paused');
    const pausedDetail = await app.request(
      `/admin/api/audit/scheduled_work/routines/${routine.id}`,
      { headers },
    );
    const pausedDetailBody = await pausedDetail.json() as Record<string, any>;
    assert.equal(
      pausedDetailBody.revisions[1].provenance.requestText,
      `Every weekday, ${definition().taskText}`,
    );

    const events = await app.request('/admin/api/audit/scheduled_work/events?channelId=C_TEST', { headers });
    assert.equal(events.status, 200, await events.clone().text());
    assert.ok(((await events.json()) as Record<string, any>).events.length >= 2);

    const deletion = await app.request(
      `/admin/api/audit/scheduled_work/routines/${routine.id}/control`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'delete-one' },
        body: JSON.stringify({ action: 'delete', expectedVersion: 2, acknowledgeIrreversible: true }),
      },
    );
    assert.equal(deletion.status, 200, await deletion.clone().text());
    assert.equal(((await deletion.json()) as Record<string, any>).irreversible, true);
    assert.notEqual((await routines.getRoutine(routine.id))?.deletedAt, null);
    const allAfterDeletion = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&state=all&limit=10',
      { headers },
    );
    assert.equal(((await allAfterDeletion.json()) as Record<string, any>).routines.length, 0);
  } finally {
    routines.close();
    config.close();
    settings.close();
    work.close();
  }
});

test('Scheduled Work list pages completed one-time definitions and filters by retained run status', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-page-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const work = new SqliteWorkStore(path, { now: () => NOW });
  try {
    await Promise.all([
      seedCompletedOneTimeRoutine(routines, 'routine_completed_0'),
      seedCompletedOneTimeRoutine(routines, 'routine_completed_1'),
      seedCompletedOneTimeRoutine(routines, 'routine_completed_2'),
    ]);
    // Missed one-time occurrences are claimed expired and fail at execution.
    const claimed = await routines.claimDueSchedules({ now: NOW, owner: 'admin-pagination', limit: 25 });
    for (const run of claimed.runs) {
      await routines.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'admin-pagination', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
      });
      await routines.transitionRun({
        occurrenceId: run.id, from: ['admitting'], to: 'failed', at: NOW,
        failureClass: 'deadline_exceeded', publicError: 'The routine occurrence expired before execution began.',
      });
    }
    const api = createRoutineAdminApi({ store: () => routines, work: () => work });

    const first = await api.request('/audit/scheduled_work/routines?state=completed&limit=2');
    assert.equal(first.status, 200);
    const firstBody = await first.json() as Record<string, any>;
    assert.equal(firstBody.routines.length, 2);
    assert.equal(firstBody.nextCursor, '2');
    assert.equal(firstBody.routines[0].state, 'completed');
    assert.equal(firstBody.routines[0].triggerKind, 'once');

    const second = await api.request(`/audit/scheduled_work/routines?state=completed&limit=2&cursor=${firstBody.nextCursor}`);
    const secondBody = await second.json() as Record<string, any>;
    assert.equal(secondBody.routines.length, 1);
    assert.equal(secondBody.nextCursor, null);

    const byStatus = await api.request('/audit/scheduled_work/routines?state=completed&status=failed&limit=10');
    const byStatusBody = await byStatus.json() as Record<string, any>;
    assert.equal(byStatusBody.routines.length, 3);
    const detail = await api.request(
      `/audit/scheduled_work/routines/${firstBody.routines[0].id}`,
    );
    const detailBody = await detail.json() as Record<string, any>;
    assert.equal(detailBody.routine.state, 'completed');
    assert.equal(detailBody.routine.taskText, definition().taskText);
  } finally {
    routines.close();
    work.close();
  }
});

test('Scheduled Work Current filter orders active schedules by next run before paused schedules', async () => {
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    await Promise.all([
      seedActiveRoutine(routines, 'routine_active_later', NOW + 2 * 3_600_000),
      seedActiveRoutine(routines, 'routine_paused', NOW + 30 * 60_000),
      seedActiveRoutine(routines, 'routine_active_soon', NOW + 3_600_000),
    ]);
    await routines.control({
      action: 'pause', routineId: 'routine_paused', expectedVersion: 1,
      actorId: 'U_CREATOR', actorClass: 'member', idempotencyKey: 'pause-current-ordering',
    });

    const current = await routines.listAdminRoutinePage({ state: 'current', limit: 10 });
    assert.deepEqual(
      current.routines.map((routine) => routine.id),
      ['routine_active_soon', 'routine_active_later', 'routine_paused'],
    );
  } finally {
    routines.close();
  }
});

test('Scheduled Work structurally redacts private and unlinked definition content before serialization', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-private-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const work = new SqliteWorkStore(path, { now: () => NOW });
  const canary = 'PRIVATE_ROUTINE_CANARY_<script>alert(71)</script>';
  try {
    const service = new RoutineService(routines, {
      routineId: () => 'routine_private_admin',
    });
    const routine = await service.save({
      action: 'create',
      actorId: 'U_PRIVATE',
      workspaceId: 'T_PRIVATE',
      channelId: 'C_PRIVATE',
      definition: {
        ...definition(),
        name: canary,
        description: `description ${canary}`,
        taskText: `task ${canary}`,
      },
      nextRunAt: NOW + 3_600_000,
      projectedDailyStarts: 5,
      reservations: [{ windowStart: NOW + 3_600_000, count: 1 }],
      provenance: {
        sourceKind: 'slack_request',
        requestText: `Please run task ${canary}`,
        eventId: 'Ev_private_seed',
        messageTs: '1785000000.000100',
        threadTs: '1785000000.000100',
        authoritySource: 'current_request',
      },
      sourceVisibility: 'private',
    }, 'seed-private-routine');
    const api = createRoutineAdminApi({ store: () => routines, work: () => work });

    const listText = await (await api.request('/audit/scheduled_work/routines')).text();
    assert.doesNotMatch(listText, /PRIVATE_ROUTINE_CANARY|alert\(71\)/);
    const list = JSON.parse(listText) as Record<string, any>;
    assert.equal(list.routines[0].name, null);
    assert.equal(list.routines[0].description, null);
    assert.equal(list.routines[0].contentAccess, 'authorization_unknown');

    const detailText = await (await api.request(
      `/audit/scheduled_work/routines/${routine.id}`,
    )).text();
    assert.doesNotMatch(detailText, /PRIVATE_ROUTINE_CANARY|alert\(71\)/);
    const detail = JSON.parse(detailText) as Record<string, any>;
    assert.equal(detail.projection, 'redacted');
    assert.equal(detail.routine.taskText, null);
    assert.equal(detail.revisions[0].definition, null);
    assert.equal(detail.revisions[0].provenance, null);

    const unlinked = createRoutineAdminApi({ store: () => routines });
    const unlinkedText = await (await unlinked.request(
      `/audit/scheduled_work/routines/${routine.id}`,
    )).text();
    assert.doesNotMatch(unlinkedText, /PRIVATE_ROUTINE_CANARY|alert\(71\)/);
    const unlinkedDetail = JSON.parse(unlinkedText) as Record<string, any>;
    assert.equal(unlinkedDetail.projection, 'redacted');
    assert.equal(unlinkedDetail.routine.contentAccess, 'authorization_unknown');
  } finally {
    routines.close();
    work.close();
  }
});

test('no schedule route reads, controls or hands over an event trigger by its ID', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-event-trigger-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const work = new SqliteWorkStore(path, { now: () => NOW });
  const usage = new SqliteUsageStore(path, () => NOW);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  try {
    const agent = await config.createAgent({
      id: 'agent_triage', name: 'Triage', instructions: 'Triage.', enabled: true, lifecycle: 'active',
      creatorMembershipId: 'membership_test_owner', editPolicy: 'creator_and_admins', model: 'local-stub/triage',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const app = createAdminRoutes({ store: config, settings, routines, work, usage, ...testAdminAuthority(TOKEN), knownProviders: new Set(['local-stub']) });
    const headers = testAdminHeaders(TOKEN, { 'content-type': 'application/json' });
    const statuses: Record<string, number[]> = {};
    for (const [kind, timing] of Object.entries({
      schedule: { definition: definition(), nextRunAt: NOW + 3_600_000, projectedDailyStarts: 5, reservations: [{ windowStart: NOW + 3_600_000, count: 1 }] },
      event: { definition: { ...definition(), triggerKind: 'event' as const, ...EVENT_TRIGGER_SCHEDULE }, nextRunAt: null, projectedDailyStarts: 0, reservations: [] },
    })) {
      const routine = await routines.save({
        actorId: 'U_OWNER', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TRIAGE', sourceVisibility: 'public',
        draft: { action: 'create', routineId: kind === 'event' ? 'trigger_event' : 'routine_schedule', ...timing }, idempotencyKey: `seed:${kind}`,
      });
      const reference = await config.putAgentScheduleReference({
        boundRoutineVersion: 1, scheduleId: routine.id, agentId: agent.id, workspaceId: 'T_TEST', channelId: 'C_TRIAGE',
        createdByMembershipId: 'membership_someone', runsAsMembershipId: 'membership_someone', authorityReceiptId: `receipt_${kind}`,
        requiredConnectionAccountIds: [], state: 'active',
      }, 0);
      const run = await routines.createOccurrence({
        runId: `rrun_${kind}`, idempotencyKey: `run:${kind}`, routineId: routine.id, routineVersion: 1, scheduledFor: NOW,
        triggerSource: routine.triggerKind, queuedAt: NOW, deadlineAt: NOW + 900_000,
      });
      const post = (url: string, body: object) => app.request(url, { method: 'POST', headers: { ...headers, 'idempotency-key': `${kind}:${url.length}` }, body: JSON.stringify(body) });
      const responses = [
        await app.request(`/admin/api/audit/scheduled_work/routines/${routine.id}`, { headers }),
        await app.request(`/admin/api/audit/scheduled_work/runs/${run.id}`, { headers }),
        await post(`/admin/api/agents/${agent.id}/schedules/${routine.id}/reassign`, { runsAsMembershipId: 'membership_test_owner', expectedAuthorityRevision: reference.revision + 1 }),
        await post(`/admin/api/agents/${agent.id}/schedules/${routine.id}/control`, { action: 'pause', expectedVersion: 1 }),
        await post(`/admin/api/audit/scheduled_work/routines/${routine.id}/control`, { action: 'disable', expectedVersion: 2 }),
      ];
      statuses[kind] = responses.map(({ status }) => status);
      if (kind === 'event') {
        assert.equal((await config.getAgentScheduleReference(routine.id))?.runsAsMembershipId, 'membership_someone', 'who it acts as is unchanged');
        assert.equal((await routines.getRoutineOrTrigger(routine.id))?.state, 'active');
      }
      for (const subject of [routine.id, run.id]) {
        const audit = await app.request(`/admin/api/audit/scheduled_work/events?subjectId=${subject}`, { headers });
        const shown = (await audit.json() as { events: unknown[] }).events.length;
        assert.equal(shown > 0, kind === 'schedule', `${kind} audit of ${subject}`);
      }
    }
    assert.deepEqual(statuses.event, [404, 404, 404, 404, 404]);
    // The control: each route reaches a schedule set up the same way. Only the stale authority revision is refused.
    assert.deepEqual(statuses.schedule, [200, 200, 409, 200, 200]);
  } finally {
    for (const store of [routines, work, usage, config, settings]) store.close();
  }
});

test('direct schedules are absent from shared list, detail, and mutation surfaces', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-direct-private-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const work = new SqliteWorkStore(path, { now: () => NOW });
  const usage = new SqliteUsageStore(path, () => NOW);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_PRIVATE_DESTINATION_CANARY',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_test_owner',
  };
  const privateCanary = 'PRIVATE_DM_SCHEDULE_CANARY';
  try {
    const agent = await config.createAgent({
      id: 'agent_private_dm_health',
      name: 'Private DM Agent',
      instructions: 'Run private scheduled work.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: destination.ownerMembershipId,
      editPolicy: 'creator_and_admins',
      model: 'local-stub/private-dm',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const pending = await routines.save({
      actorId: 'U_PRIVATE',
      actorClass: 'member',
      workspaceId: 'T_TEST',
      channelId: destination.conversationId,
      destination,
      draft: {
        action: 'create',
        routineId: 'routine_private_dm_admin',
        definition: {
          ...definition(),
          name: privateCanary,
          description: `description ${privateCanary}`,
          taskText: `task ${privateCanary}`,
          authorityMode: 'live_direct_member_v1',
        },
        nextRunAt: NOW + 3_600_000,
        projectedDailyStarts: 5,
        reservations: [{ windowStart: NOW + 3_600_000, count: 1 }],
      },
      idempotencyKey: 'seed-direct-private-admin',
      sourceVisibility: 'private',
    });
    const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
    const reference = await config.putAgentScheduleReference({
      boundRoutineVersion: pending.authorityBindingVersion ?? pending.version,
      scheduleId: pending.id,
      agentId: agent.id,
      workspaceId: pending.workspaceId,
      channelId: destination.conversationId,
      destinationKind: 'direct_thread',
      destinationBindingDigest: digest,
      createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_private_dm_admin',
      requiredConnectionAccountIds: [],
      state: 'active',
    });
    const routine = await routines.activateDirectRoutine({
      routineId: pending.id,
      expectedVersion: pending.version,
      expectedReferenceRevision: reference.revision,
      destinationBindingDigest: digest,
    });
    const run = await routines.createOccurrence({
      runId: 'rrun_private_dm_admin',
      idempotencyKey: 'run-private-dm-admin',
      routineId: routine.id,
      routineVersion: routine.version,
      scheduledFor: NOW,
      triggerSource: 'schedule',
      queuedAt: NOW,
      deadlineAt: NOW + 900_000,
    });
    assert.ok(run.canonicalRunId, 'direct schedules should retain canonical Work parity');
    await usage.admitOperation({
      operationId: 'usage_private_dm_admin',
      operationKind: 'routine_run',
      sourceId: 'usage_private_dm_admin',
      runId: run.canonicalRunId,
      startedAt: NOW,
      installationId: 'installation_test',
      workspaceId: routine.workspaceId,
      agentId: agent.id,
      agentLabel: agent.name,
      channelId: destination.conversationId,
      channelLabel: null,
      conversationKind: 'direct_message',
      routineId: routine.id,
      routineLabel: privateCanary,
      routineRunId: run.id,
      requestedProvider: 'local-stub',
      requestedModel: 'private-dm',
      credentialRefId: null,
      credentialVersion: null,
    });
    await usage.recordConnectorUsage({
      attemptId: 'connector_private_dm_admin',
      workspaceId: routine.workspaceId,
      agentId: agent.id,
      connectionAccountId: 'connection_private_dm_admin',
      operationId: 'usage_private_dm_admin',
      runId: run.canonicalRunId,
      runExecutionId: null,
      adapterId: 'composio',
      toolkit: 'gmail',
      capability: 'gmail.profile.read',
      providerTool: 'GMAIL_GET_PROFILE',
      providerVersion: '20260817_00',
      effectClass: 'read',
      outcome: 'success',
      retryClassification: 'none',
      startedAt: NOW,
      finishedAt: NOW + 1,
      latencyMs: 1,
      remoteCallCount: 1,
      providerToolCallCount: 1,
      resultBytes: 64,
      httpStatus: null,
      rateLimitRemaining: null,
      retryAfterMs: null,
      providerLogId: null,
      priceVersionId: null,
      estimatedCostMicros: null,
      estimateCurrency: null,
    });
    const app = createAdminRoutes({
      store: config,
      settings,
      routines,
      work,
      usage,
      ...testAdminAuthority(TOKEN),
      knownProviders: new Set(['local-stub']),
    });
    const headers = testAdminHeaders(TOKEN, { 'content-type': 'application/json' });

    const listResponse = await app.request('/admin/api/audit/scheduled_work/routines', { headers });
    assert.equal(listResponse.status, 200);
    const listText = await listResponse.text();
    assert.doesNotMatch(
      listText,
      /PRIVATE_DM_SCHEDULE_CANARY|D_PRIVATE_DESTINATION_CANARY|1787853827|membership_test_owner|routine_private_dm_admin|rrun_private_dm_admin/,
    );
    const list = JSON.parse(listText) as Record<string, any>;
    assert.deepEqual(list.routines, []);
    assert.equal(list.nextCursor, null);
    assert.equal('privateScheduleHealth' in list, false);

    const channelScoped = await app.request(
      `/admin/api/audit/scheduled_work/routines?channelId=${destination.conversationId}`,
      { headers },
    );
    const channelScopedBody = await channelScoped.json() as Record<string, any>;
    assert.deepEqual(channelScopedBody.routines, []);
    assert.equal('privateScheduleHealth' in channelScopedBody, false);

    await Promise.all([
      seedActiveRoutine(routines, 'routine_channel_visible_0', NOW + 30 * 60_000),
      seedActiveRoutine(routines, 'routine_channel_visible_1', NOW + 60 * 60_000),
    ]);
    const firstPage = await app.request(
      '/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&limit=1',
      { headers },
    );
    const firstPageBody = await firstPage.json() as Record<string, any>;
    assert.equal(firstPageBody.routines.length, 1);
    assert.equal(firstPageBody.nextCursor, '1');
    const secondPage = await app.request(
      `/admin/api/audit/scheduled_work/routines?workspaceId=T_TEST&limit=1&cursor=${firstPageBody.nextCursor}`,
      { headers },
    );
    const secondPageBody = await secondPage.json() as Record<string, any>;
    assert.equal(secondPageBody.routines.length, 1);
    assert.equal(secondPageBody.nextCursor, null);
    assert.deepEqual(
      new Set([
        firstPageBody.routines[0].id,
        secondPageBody.routines[0].id,
      ]),
      new Set(['routine_channel_visible_0', 'routine_channel_visible_1']),
    );

    for (const pathName of [
      `/admin/api/audit/scheduled_work/routines/${routine.id}`,
      `/admin/api/audit/scheduled_work/runs/${run.id}`,
      `/admin/api/sessions/${run.canonicalRunId}`,
      `/admin/api/usage/operations/usage_private_dm_admin`,
    ]) {
      const response = await app.request(pathName, { headers });
      assert.equal(response.status, 404, `${pathName}: ${await response.clone().text()}`);
    }

    // A DM schedule is its person's alone: another Owner's Agent view neither lists nor controls it.
    const otherOwner = createAdminRoutes({
      store: config,
      settings,
      routines,
      work,
      usage,
      ...testAdminAuthority(TOKEN, undefined, undefined, {
        userId: 'user_other_owner', membershipId: 'membership_other_owner', organizationId: 'org_oss', role: 'owner',
        authenticatorKind: 'test_slack_session', credentialId: 'session_other_owner', correlationId: 'request_other_owner', machine: false,
      }),
      knownProviders: new Set(['local-stub']),
    });
    const agentSchedules = await otherOwner.request(`/admin/api/agents/${agent.id}/schedules`, { headers });
    assert.deepEqual((await agentSchedules.json() as Record<string, any>).schedules, []);
    const agentControl = await otherOwner.request(
      `/admin/api/agents/${agent.id}/schedules/${routine.id}/control`,
      {
        method: 'POST', headers: { ...headers, 'idempotency-key': 'private-agent-control' },
        body: JSON.stringify({ action: 'pause', expectedVersion: routine.version }),
      },
    );
    assert.equal(agentControl.status, 404);
    const agentReassign = await app.request(
      `/admin/api/agents/${agent.id}/schedules/${routine.id}/reassign`,
      {
        method: 'POST', headers,
        body: JSON.stringify({
          runsAsMembershipId: destination.ownerMembershipId,
          expectedAuthorityRevision: reference.revision,
        }),
      },
    );
    assert.equal(agentReassign.status, 404);
    const globalControl = await app.request(
      `/admin/api/audit/scheduled_work/routines/${routine.id}/control`,
      {
        method: 'POST', headers: { ...headers, 'idempotency-key': 'private-global-control' },
        body: JSON.stringify({ action: 'pause', expectedVersion: routine.version }),
      },
    );
    assert.equal(globalControl.status, 404);

    const eventResponse = await app.request(
      `/admin/api/audit/scheduled_work/events?subjectId=${routine.id}`,
      { headers },
    );
    assert.deepEqual((await eventResponse.json() as Record<string, any>).events, []);
    const sessions = await app.request('/admin/api/sessions', { headers });
    assert.deepEqual((await sessions.json() as Record<string, any>).items, []);
    const quarantine = await app.request(`/admin/api/sessions/${run.canonicalRunId}/quarantine`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'private-work-quarantine' },
      body: JSON.stringify({
        confirm: true,
        operatorLabel: 'Test operator',
        safeReasonCode: 'accepted_unknown',
      }),
    });
    assert.equal(quarantine.status, 404);
    const retire = await app.request(`/admin/api/sessions/${run.canonicalRunId}/retire-stale`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'private-work-retire' },
      body: JSON.stringify({
        confirm: true,
        operatorLabel: 'Test operator',
        safeReasonCode: 'accepted_unknown',
      }),
    });
    assert.equal(retire.status, 404);
    const usageList = await app.request(
      `/admin/api/usage/operations?from=${NOW - 1}&to=${NOW + 1}&limit=10`,
      { headers },
    );
    assert.deepEqual((await usageList.json() as Record<string, any>).items, []);
    const usageSummary = await app.request(
      `/admin/api/usage/summary?from=${NOW - 1}&to=${NOW + 1}`,
      { headers },
    );
    assert.equal((await usageSummary.json() as Record<string, any>).totals.operationCount, 0);
    const connectorSummary = await app.request(
      `/admin/api/usage/connectors?from=${NOW - 1}&to=${NOW + 2}&workspace=T_TEST`,
      { headers },
    );
    assert.equal((await connectorSummary.json() as Record<string, any>).attemptCount, 0);
    assert.equal((await routines.getRoutine(routine.id))?.state, 'active');
  } finally {
    routines.close();
    work.close();
    usage.close();
    config.close();
    settings.close();
  }
});

// Defect caught (PROMO-11): Admin's Agent schedules hid a DM schedule from the
// person it belongs to, so pausing or deleting it needed the management tools.
test('the person a DM schedule belongs to sees it under the Agent and can pause and delete it', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-direct-owner-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  const owner = 'membership_test_owner';
  const destination = { kind: 'direct_thread' as const, conversationId: 'D_OWNER_DM', threadTs: '1787853827.722390', ownerMembershipId: owner };
  try {
    const agent = await config.createAgent({
      id: 'agent_owner_dm', name: 'Owner DM Agent', instructions: 'Run scheduled work.', enabled: true, lifecycle: 'active',
      creatorMembershipId: owner, editPolicy: 'creator_and_admins', model: 'local-stub/private-dm',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const pending = await routines.save({
      actorId: 'U_OWNER', actorClass: 'member', workspaceId: 'T_TEST', channelId: destination.conversationId, destination,
      draft: {
        action: 'create', routineId: 'routine_owner_dm',
        definition: { ...definition(), name: 'Morning digest', authorityMode: 'live_direct_member_v1' },
        nextRunAt: NOW + 3_600_000, projectedDailyStarts: 5, reservations: [{ windowStart: NOW + 3_600_000, count: 1 }],
      },
      idempotencyKey: 'seed-owner-dm', sourceVisibility: 'private',
    });
    const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
    const reference = await config.putAgentScheduleReference({
      boundRoutineVersion: pending.authorityBindingVersion ?? pending.version, scheduleId: pending.id, agentId: agent.id,
      workspaceId: pending.workspaceId, channelId: destination.conversationId, destinationKind: 'direct_thread',
      destinationBindingDigest: digest, createdByMembershipId: owner, runsAsMembershipId: owner,
      authorityReceiptId: 'receipt_owner_dm', requiredConnectionAccountIds: [], state: 'active',
    });
    const routine = await routines.activateDirectRoutine({
      routineId: pending.id, expectedVersion: pending.version, expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
    });
    const app = createAdminRoutes({
      store: config, settings, routines, ...testAdminAuthority(TOKEN), knownProviders: new Set(['local-stub']),
    });
    const headers = testAdminHeaders(TOKEN, { 'content-type': 'application/json' });
    const list = async () => ((await (await app.request(`/admin/api/agents/${agent.id}/schedules`, { headers })).json()) as Record<string, any>).schedules;
    const control = (action: string, expectedVersion: number) => app.request(`/admin/api/agents/${agent.id}/schedules/${routine.id}/control`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': `owner-dm-${action}` },
      body: JSON.stringify({ action, expectedVersion, ...(action === 'delete' ? { acknowledgeIrreversible: true } : {}) }),
    });

    const [listed] = await list();
    assert.equal(listed.id, routine.id);
    assert.equal(listed.name, 'Morning digest');
    assert.equal(listed.directMessage, true);
    assert.equal(listed.channelId, null, 'the DM itself is never named');
    assert.deepEqual(listed.actions, { pause: true, resume: false, delete: true });

    const paused = await control('pause', routine.version);
    assert.equal(paused.status, 200, await paused.clone().text());
    const pausedBody = await paused.json() as Record<string, any>;
    assert.equal(pausedBody.schedule.status, 'paused');
    assert.equal((await routines.getRoutine(routine.id))?.state, 'paused');

    const deleted = await control('delete', pausedBody.schedule.version);
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal(((await deleted.json()) as Record<string, any>).schedule.status, 'deleted');
    assert.notEqual((await routines.getRoutine(routine.id))?.deletedAt, null);
    assert.deepEqual(await list(), []);
  } finally {
    routines.close();
    config.close();
    settings.close();
  }
});

test('private schedule projections are readable only to proven Channel members across global and Agent APIs', async (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-private-member-')), 'state.db');
  const routines = new SqliteRoutineStore(path);
  const work = new SqliteWorkStore(path);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  const canary = 'PRIVATE_MEMBER_ROUTINE_CANARY';
  const identity = {
    getMembership: async (membershipId: string) => ({
      id: membershipId,
      organizationId: 'org_oss',
      userId: membershipId === 'membership_member' ? 'user_member' : 'user_nonmember',
      role: 'owner',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    }),
    getUser: async (userId: string) => ({
      id: userId,
      slackTeamId: 'T_TEST',
      slackUserId: userId === 'user_member' ? 'U_MEMBER' : 'U_NONMEMBER',
      displayName: userId,
      contactEmail: null,
      createdAt: 1,
      updatedAt: 1,
    }),
    listMemberships: async () => [],
    recordAuthAudit: async () => undefined,
  } as unknown as IdentityStore;
  const principal = (member: boolean): AuthPrincipal => ({
    userId: member ? 'user_member' : 'user_nonmember',
    membershipId: member ? 'membership_member' : 'membership_nonmember',
    organizationId: 'org_oss',
    role: 'owner',
    authenticatorKind: 'test_slack_session',
    credentialId: member ? 'session_member' : 'session_nonmember',
    correlationId: member ? 'request_member' : 'request_nonmember',
    machine: false,
  });
  const transport = (member: boolean) => ({
    mode: 'direct',
    listMemberChannels: async () => new Set(member ? ['C_TEST'] : []),
  }) as unknown as SlackTransport;
  try {
    const nextRunAt = Date.now() + 3_600_000;
    const routine = await new RoutineService(routines, {
      routineId: () => 'routine_private_member',
    }).save({
      action: 'create',
      actorId: 'U_CREATOR',
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      definition: {
        ...definition(),
        name: canary,
        description: `description ${canary}`,
        taskText: `task ${canary}`,
      },
      nextRunAt,
      projectedDailyStarts: 5,
      reservations: [{ windowStart: nextRunAt, count: 1 }],
      sourceVisibility: 'private',
    }, 'seed-private-member-routine');
    const agent = await config.createAgent({
      id: 'agent_private_schedule',
      name: 'Private schedule Agent',
      instructions: 'Run private scheduled work.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: 'membership_member',
      editPolicy: 'all_workspace_members',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    await config.putChannel({
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      label: 'private-schedule-lab',
      lifecycle: 'active',
    });
    await config.putAgentScheduleReference({
      boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
      scheduleId: routine.id,
      agentId: agent.id,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      createdByMembershipId: 'membership_member',
      runsAsMembershipId: 'membership_member',
      authorityReceiptId: 'receipt_private_member',
      requiredConnectionAccountIds: [],
      state: 'active',
    });
    const appFor = (member: boolean, scheduling = true) => createAdminRoutes({
      store: config,
      settings,
      routines,
      work,
      slackTransport: transport(member),
      routineCapability: () => scheduling
        ? { target: 'cloudflare', available: true, enabled: true, reason: 'enabled' }
        : { target: 'node', available: false, enabled: false, reason: 'unsupported_target' },
      ...testAdminAuthority(TOKEN, undefined, identity, principal(member)),
    });
    const requestBoth = async (member: boolean) => {
      const app = appFor(member);
      const headers = testAdminHeaders(TOKEN);
      const [globalResponse, agentResponse] = await Promise.all([
        app.request('http://localhost/admin/api/audit/scheduled_work/routines', { headers }),
        app.request(`http://localhost/admin/api/agents/${agent.id}/schedules`, { headers }),
      ]);
      assert.equal(globalResponse.status, 200, await globalResponse.clone().text());
      assert.equal(agentResponse.status, 200, await agentResponse.clone().text());
      const globalBody = await globalResponse.json() as Record<string, any>;
      const agentBody = await agentResponse.json() as Record<string, any>;
      return {
        global: globalBody.routines.find((entry: Record<string, any>) => entry.id === routine.id),
        agent: agentBody.schedules.find((entry: Record<string, any>) => entry.id === routine.id),
      };
    };

    const memberView = await requestBoth(true);
    assert.equal(memberView.global.name, canary);
    assert.equal(memberView.agent.name, canary);
    assert.equal(memberView.global.contentAccess, 'private_member');
    assert.equal(memberView.agent.contentAccess, 'private_member');
    assert.equal(memberView.agent.channelLabel, 'private-schedule-lab');
    assert.deepEqual(memberView.agent.actions, { pause: true, resume: false, delete: true });

    const nonmemberView = await requestBoth(false);
    assert.equal(nonmemberView.global.name, null);
    assert.equal(nonmemberView.agent.name, null);
    assert.equal(nonmemberView.global.contentAccess, 'private_nonmember');
    assert.equal(nonmemberView.agent.contentAccess, 'private_nonmember');
    assert.equal(nonmemberView.agent.channelLabel, null);
    assert.deepEqual(nonmemberView.agent.actions, { pause: false, resume: false, delete: false });
    assert.doesNotMatch(JSON.stringify(nonmemberView), /PRIVATE_MEMBER_ROUTINE_CANARY/);

    const controlUrl = `http://localhost/admin/api/agents/${agent.id}/schedules/${routine.id}/control`;
    const controlHeaders = (key: string) => testAdminHeaders(TOKEN, {
      'content-type': 'application/json',
      'idempotency-key': key,
    });
    const crossOrigin = await appFor(true).request(controlUrl, {
      method: 'POST',
      headers: {
        ...controlHeaders('cross-origin-pause'),
        origin: 'https://evil.test',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
    });
    assert.equal(crossOrigin.status, 403);
    const missingIdempotency = await appFor(true).request(controlUrl, {
      method: 'POST',
      headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json' }),
      body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
    });
    assert.equal(missingIdempotency.status, 400);
    const deniedPause = await appFor(false).request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('nonmember-pause'),
      body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
    });
    assert.equal(deniedPause.status, 403);
    assert.equal((await routines.getRoutine(routine.id))?.version, 1);

    const memberApp = appFor(true);
    const paused = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('member-pause'),
      body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
    });
    assert.equal(paused.status, 200, await paused.clone().text());
    assert.deepEqual((await paused.json() as Record<string, any>).schedule, {
      id: routine.id,
      status: 'paused',
      version: 2,
    });
    const replayedPause = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('member-pause'),
      body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
    });
    assert.equal(replayedPause.status, 200, await replayedPause.clone().text());
    assert.equal((await replayedPause.json() as Record<string, any>).schedule.version, 2);
    const secondRoutine = await new RoutineService(routines, {
      routineId: () => 'routine_private_member_second',
    }).save({
      action: 'create',
      actorId: 'U_CREATOR',
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      definition: { ...definition(), name: 'Second private member routine' },
      nextRunAt: nextRunAt + 60_000,
      projectedDailyStarts: 5,
      reservations: [{ windowStart: nextRunAt + 60_000, count: 1 }],
      sourceVisibility: 'private',
    }, 'seed-private-member-routine-second');
    await config.putAgentScheduleReference({
      boundRoutineVersion: secondRoutine.authorityBindingVersion ?? secondRoutine.version,
      scheduleId: secondRoutine.id,
      agentId: agent.id,
      workspaceId: secondRoutine.workspaceId,
      channelId: secondRoutine.channelId,
      createdByMembershipId: 'membership_member',
      runsAsMembershipId: 'membership_member',
      authorityReceiptId: 'receipt_private_member_second',
      requiredConnectionAccountIds: [],
      state: 'active',
    });
    const secondPause = await memberApp.request(
      `http://localhost/admin/api/agents/${agent.id}/schedules/${secondRoutine.id}/control`,
      {
        method: 'POST',
        headers: controlHeaders('member-pause'),
        body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
      },
    );
    assert.equal(secondPause.status, 200, await secondPause.clone().text());
    assert.deepEqual((await secondPause.json() as Record<string, any>).schedule, {
      id: secondRoutine.id,
      status: 'paused',
      version: 2,
    });
    const secondDelete = await memberApp.request(
      `http://localhost/admin/api/agents/${agent.id}/schedules/${secondRoutine.id}/control`,
      {
        method: 'POST',
        headers: controlHeaders('cleanup-second-routine'),
        body: JSON.stringify({
          action: 'delete', expectedVersion: 2, acknowledgeIrreversible: true,
        }),
      },
    );
    assert.equal(secondDelete.status, 200, await secondDelete.clone().text());
    assert.equal((await routines.getRoutine(routine.id))?.pausedReason, 'admin_control');
    const pausedView = await requestBoth(true);
    assert.equal(pausedView.global.name, canary);
    assert.equal(pausedView.global.state, 'paused');
    assert.equal(pausedView.agent.name, canary);
    assert.equal(pausedView.agent.status, 'paused');
    assert.deepEqual(pausedView.agent.actions, { pause: false, resume: true, delete: true });

    const activeReference = (await config.getAgentScheduleReference(routine.id))!;
    const attentionReference = await config.putAgentScheduleReference({
      ...activeReference,
      state: 'needs_attention',
    }, activeReference.revision);
    const attentionView = await requestBoth(true);
    assert.equal(attentionView.agent.status, 'needs_attention');
    assert.deepEqual(attentionView.agent.actions, { pause: false, resume: false, delete: true });
    const blockedAttentionResume = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('attention-resume'),
      body: JSON.stringify({ action: 'resume', expectedVersion: 2 }),
    });
    assert.equal(blockedAttentionResume.status, 409);
    assert.equal((await blockedAttentionResume.json() as Record<string, any>).error, 'routine_action_unavailable');
    assert.equal((await routines.getRoutine(routine.id))?.state, 'paused');
    assert.equal((await routines.getRoutine(routine.id))?.version, 2);
    await config.putAgentScheduleReference({
      ...attentionReference,
      state: 'active',
    }, attentionReference.revision);

    const warn = t.mock.method(console, 'warn', () => undefined);
    const unsupportedResume = await appFor(true, false).request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('unsupported-resume'),
      body: JSON.stringify({ action: 'resume', expectedVersion: 2 }),
    });
    assert.equal(unsupportedResume.status, 400);
    assert.deepEqual(await unsupportedResume.json(), { error: 'routines_unavailable_on_target' });
    assert.deepEqual(
      warn.mock.calls
        .map((call) => call.arguments[0])
        .filter((entry) => (entry as Record<string, unknown>)?.event === 'chickpea.admin.schedule_control_rejected'),
      [{
        event: 'chickpea.admin.schedule_control_rejected',
        agentId: agent.id,
        scheduleId: routine.id,
        action: 'resume',
        code: 'routines_unavailable_on_target',
        messageDigest: createHash('sha256').update('Routine scheduling is unavailable on this deployment.').digest('hex').slice(0, 12),
      }],
    );
    assert.equal((await routines.getRoutine(routine.id))?.version, 2);

    const staleResume = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('stale-resume'),
      body: JSON.stringify({ action: 'resume', expectedVersion: 1 }),
    });
    assert.equal(staleResume.status, 409);
    assert.equal((await routines.getRoutine(routine.id))?.version, 2);
    const resumed = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('member-resume'),
      body: JSON.stringify({ action: 'resume', expectedVersion: 2 }),
    });
    assert.equal(resumed.status, 200, await resumed.clone().text());
    assert.equal((await resumed.json() as Record<string, any>).schedule.status, 'active');
    const resumedView = await requestBoth(true);
    assert.equal(resumedView.global.name, canary);
    assert.equal(resumedView.agent.name, canary);
    assert.equal(resumedView.agent.status, 'active');

    const otherAgent = await config.createAgent({
      id: 'agent_other_private_schedule',
      name: 'Other private schedule Agent',
      instructions: 'Own other scheduled work.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: 'membership_member',
      editPolicy: 'all_workspace_members',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const wrongAgent = await memberApp.request(
      `http://localhost/admin/api/agents/${otherAgent.id}/schedules/${routine.id}/control`,
      {
        method: 'POST',
        headers: controlHeaders('wrong-agent-pause'),
        body: JSON.stringify({ action: 'pause', expectedVersion: 3 }),
      },
    );
    assert.equal(wrongAgent.status, 404);

    const deleted = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('member-delete'),
      body: JSON.stringify({
        action: 'delete',
        expectedVersion: 3,
        acknowledgeIrreversible: true,
      }),
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual((await deleted.json() as Record<string, any>).schedule, {
      id: routine.id,
      status: 'deleted',
      version: 4,
    });
    const replayedDelete = await memberApp.request(controlUrl, {
      method: 'POST',
      headers: controlHeaders('member-delete'),
      body: JSON.stringify({
        action: 'delete',
        expectedVersion: 3,
        acknowledgeIrreversible: true,
      }),
    });
    assert.equal(replayedDelete.status, 200, await replayedDelete.clone().text());
    assert.equal((await replayedDelete.json() as Record<string, any>).schedule.version, 4);
    const tombstone = await routines.getRoutine(routine.id);
    assert.ok(tombstone?.deletedAt);
    assert.equal(tombstone?.name, '');
    assert.equal(tombstone?.description, '');
    assert.equal(tombstone?.taskText, '');
    assert.equal((await config.getAgentScheduleReference(routine.id))?.state, 'archived');
    const currentSchedules = await memberApp.request(
      `http://localhost/admin/api/agents/${agent.id}/schedules`,
      { headers: testAdminHeaders(TOKEN) },
    );
    assert.deepEqual((await currentSchedules.json() as Record<string, any>).schedules, []);
    assert.doesNotMatch(
      JSON.stringify(await routines.listAuditEvents({ subjectId: routine.id, limit: 100 })),
      /PRIVATE_MEMBER_ROUTINE_CANARY/,
    );
  } finally {
    routines.close();
    work.close();
    config.close();
    settings.close();
  }
});

test('unknown schedule visibility stays private but remains readable to a proven Channel member', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-unknown-member-')), 'state.db');
  const routines = new SqliteRoutineStore(path);
  const work = new SqliteWorkStore(path);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  const canary = 'UNKNOWN_VISIBILITY_MEMBER_CANARY';
  const identity = {
    getMembership: async () => ({
      id: 'membership_member', organizationId: 'org_oss', userId: 'user_member',
      role: 'owner', status: 'active', createdAt: 1, updatedAt: 1,
    }),
    getUser: async () => ({
      id: 'user_member', slackTeamId: 'T_TEST', slackUserId: 'U_MEMBER',
      displayName: 'Member', contactEmail: null, createdAt: 1, updatedAt: 1,
    }),
    recordAuthAudit: async () => undefined,
  } as unknown as IdentityStore;
  const principal: AuthPrincipal = {
    userId: 'user_member', membershipId: 'membership_member', organizationId: 'org_oss',
    role: 'owner', authenticatorKind: 'test_slack_session', credentialId: 'session_member',
    correlationId: 'request_member', machine: false,
  };
  try {
    const nextRunAt = Date.now() + 3_600_000;
    const routine = await new RoutineService(routines, {
      routineId: () => 'routine_unknown_visibility_member',
    }).save({
      action: 'create', actorId: 'U_CREATOR', workspaceId: 'T_TEST', channelId: 'C_TEST',
      definition: { ...definition(), name: canary },
      nextRunAt, projectedDailyStarts: 5,
      reservations: [{ windowStart: nextRunAt, count: 1 }], sourceVisibility: 'unknown',
    }, 'seed-unknown-visibility-member');
    const agent = await config.createAgent({
      id: 'agent_unknown_visibility', name: 'Unknown visibility Agent',
      instructions: 'Run schedules.', enabled: true, lifecycle: 'active',
      creatorMembershipId: 'membership_member', editPolicy: 'all_workspace_members',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await config.putChannel({
      workspaceId: 'T_TEST', channelId: 'C_TEST', label: 'unknown-visibility-lab', lifecycle: 'active',
    });
    await config.putAgentScheduleReference({
      boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
      scheduleId: routine.id, agentId: agent.id, workspaceId: 'T_TEST', channelId: 'C_TEST',
      createdByMembershipId: 'membership_member', runsAsMembershipId: 'membership_member',
      authorityReceiptId: 'receipt_unknown_visibility', requiredConnectionAccountIds: [], state: 'active',
    });
    const app = createAdminRoutes({
      store: config,
      settings,
      routines,
      work,
      slackTransport: {
        mode: 'direct',
        listMemberChannels: async () => new Set(['C_TEST']),
      } as unknown as SlackTransport,
      ...testAdminAuthority(TOKEN, undefined, identity, principal),
    });
    const response = await app.request(
      `http://localhost/admin/api/agents/${agent.id}/schedules`,
      { headers: testAdminHeaders(TOKEN) },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const schedule = (await response.json() as Record<string, any>).schedules[0];
    assert.equal(schedule.name, canary);
    assert.equal(schedule.contentAccess, 'private_member');
    assert.equal(schedule.channelLabel, 'unknown-visibility-lab');
    assert.equal(schedule.workspaceId, 'T_TEST');
    assert.equal(schedule.channelId, 'C_TEST');
    assert.deepEqual(schedule.actions, { pause: true, resume: false, delete: true });
  } finally {
    routines.close();
    work.close();
    config.close();
    settings.close();
  }
});

test('private schedule authorization fails closed with one Slack membership lookup per request', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-routine-private-failure-')), 'state.db');
  const routines = new SqliteRoutineStore(path, () => NOW);
  const work = new SqliteWorkStore(path, { now: () => NOW });
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  let membershipCalls = 0;
  const sourceIdentity = {
    getMembership: async () => ({
      id: 'membership_member', organizationId: 'org_oss', userId: 'user_member',
      role: 'owner', status: 'active', createdAt: 1, updatedAt: 1,
    }),
    getUser: async () => ({
      id: 'user_member', slackTeamId: 'T_TEST', slackUserId: 'U_MEMBER',
      displayName: 'Member', contactEmail: null, createdAt: 1, updatedAt: 1,
    }),
    recordAuthAudit: async () => undefined,
  } as unknown as IdentityStore;
  const owner: AuthPrincipal = {
    userId: 'user_member', membershipId: 'membership_member', organizationId: 'org_oss',
    role: 'owner', authenticatorKind: 'test_slack_session', credentialId: 'session_member',
    correlationId: 'request_member', machine: false,
  };
  try {
    for (const suffix of ['one', 'two']) {
      await routines.save({
        actorId: 'U_CREATOR', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST',
        draft: {
          action: 'create', routineId: `routine_private_failure_${suffix}`,
          definition: { ...definition(), name: `PRIVATE_FAILURE_${suffix}` },
          nextRunAt: NOW + 3_600_000,
          projectedDailyStarts: 5,
          reservations: [{ windowStart: NOW + 3_600_000, count: 1 }],
        },
        idempotencyKey: `seed-private-failure-${suffix}`,
        sourceVisibility: 'private',
      });
    }
    const transport = {
      mode: 'direct',
      listMemberChannels: async () => {
        membershipCalls += 1;
        throw new Error('rate_limited');
      },
    } as unknown as SlackTransport;
    const app = createAdminRoutes({
      store: config,
      settings,
      routines,
      work,
      slackTransport: transport,
      ...testAdminAuthority(TOKEN, undefined, sourceIdentity, owner),
    });
    const response = await app.request(
      'http://localhost/admin/api/audit/scheduled_work/routines',
      { headers: testAdminHeaders(TOKEN) },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as Record<string, any>;
    assert.equal(body.routines.length, 2);
    assert.equal(membershipCalls, 1);
    assert.deepEqual(
      body.routines.map((routine: Record<string, any>) => [routine.name, routine.contentAccess]),
      [[null, 'authorization_unknown'], [null, 'authorization_unknown']],
    );
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_FAILURE_/);
  } finally {
    routines.close();
    work.close();
    config.close();
    settings.close();
  }
});

test('cookie-style unsafe Scheduled Work controls require same-origin and idempotency', async () => {
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const routine = await seededRoutine(routines);
    const api = createRoutineAdminApi({ store: () => routines });
    const crossOrigin = await api.request(
      `https://chickpea.test/audit/scheduled_work/routines/${routine.id}/control`,
      {
        method: 'POST',
        headers: { cookie: 'flue_admin=session', origin: 'https://evil.test', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
      },
    );
    assert.equal(crossOrigin.status, 403);
    const missingKey = await api.request(
      `https://chickpea.test/audit/scheduled_work/routines/${routine.id}/control`,
      {
        method: 'POST',
        headers: { cookie: 'flue_admin=session', origin: 'https://chickpea.test', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'pause', expectedVersion: 1 }),
      },
    );
    assert.equal(missingKey.status, 400);
  } finally {
    routines.close();
  }
});

test('Agent schedule delete succeeds when the Worker clock reads ahead of the state store clock', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chickpea-admin-schedule-clock-skew-')), 'state.db');
  // The state Durable Object runs on its own clock. The Admin route runs in
  // the Worker, whose Date.now() here reads 1 ms ahead of the store's.
  const routines = new SqliteRoutineStore(path, () => Date.now() - 1);
  const work = new SqliteWorkStore(path);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(path);
  try {
    await seedActiveRoutine(routines, 'routine_clock_skew', Date.now() + 3_600_000);
    const routine = (await routines.getRoutine('routine_clock_skew'))!;
    const agent = await config.createAgent({
      id: 'agent_clock_skew',
      name: 'Clock skew Agent',
      instructions: 'Run scheduled work.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: 'membership_test_owner',
      editPolicy: 'all_workspace_members',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    await config.putAgentScheduleReference({
      boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
      scheduleId: routine.id,
      agentId: agent.id,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      createdByMembershipId: 'membership_test_owner',
      runsAsMembershipId: 'membership_test_owner',
      authorityReceiptId: 'receipt_clock_skew',
      requiredConnectionAccountIds: [],
      state: 'active',
    });
    const app = createAdminRoutes({
      store: config, settings, routines, work, ...testAdminAuthority(TOKEN),
    });
    const deleted = await app.request(
      `http://localhost/admin/api/agents/${agent.id}/schedules/${routine.id}/control`,
      {
        method: 'POST',
        headers: testAdminHeaders(TOKEN, {
          'content-type': 'application/json',
          'idempotency-key': 'clock-skew-delete',
        }),
        body: JSON.stringify({
          action: 'delete', expectedVersion: routine.version, acknowledgeIrreversible: true,
        }),
      },
    );
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal((await deleted.json() as Record<string, any>).schedule.status, 'deleted');
    assert.ok((await routines.getRoutine(routine.id))?.deletedAt);
  } finally {
    routines.close();
    work.close();
    config.close();
    settings.close();
  }
});

test('Agent Admin resumes a schedule with a workspace subscription', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.add();
  const paused = await f.routines.control({ ...f.actor, action: 'pause', routineId: routine.id,
    expectedVersion: 1, idempotencyKey: 'control:pause' }, 'system');
  await enroll(f.config, AGENT);
  const app = createAdminRoutes({
    store: f.config, routines: f.routines, work: promisify(new WorkStoreLogic(f.db), { close() {} }), ...testAdminAuthority(TOKEN),
    routineCapability: () => ({ target: 'node', available: true, enabled: true, reason: 'enabled' }),
  });
  const response = await app.request(`http://localhost/admin/api/agents/${AGENT}/schedules/${routine.id}/control`, {
    method: 'POST', headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json', 'idempotency-key': 'resume-test' }),
    body: JSON.stringify({ action: 'resume', expectedVersion: paused.version }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await f.routines.getRoutine(routine.id))?.state, 'active');
});

test('the audit route resumes a schedule on a workspace subscription once', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.add();
  await enroll(f.config, AGENT);
  const paused = await f.routines.control({ ...f.actor, action: 'pause', routineId: routine.id,
    expectedVersion: routine.version, idempotencyKey: 'control:pause' }, 'system');
  const writes = t.mock.method(f.routines, 'control');
  const app = createAdminRoutes({
    store: f.config, work: promisify(new WorkStoreLogic(f.db), { close() {} }), ...testAdminAuthority(TOKEN),
    routines: f.routines,
    routineCapability: () => ({ target: 'node', available: true, enabled: true, reason: 'enabled' }),
  });
  const response = await app.request(`http://localhost/admin/api/audit/scheduled_work/routines/${routine.id}/control`, {
    method: 'POST', headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json', 'idempotency-key': 'audit-resume' }),
    body: JSON.stringify({ action: 'resume', expectedVersion: paused.version }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(writes.mock.callCount(), 1);
  assert.equal((await f.routines.getRoutine(routine.id))?.state, 'active');
});

for (const engine of ['claude-code', 'codex'] as const) {
  for (const page of ['agent', 'audit']) {
    test(engine + ' Admin ' + page + ' schedule control lets another Admin resume without taking over', async t => {
      t.mock.method(Date, 'now', () => START);
      t.after(routeForEnrollment(AGENT, CREATOR, engine));
      const f = await scheduleKit();
      t.after(() => f.db.close());
      const routine = await f.add();
      await enroll(f.config, AGENT, engine === 'codex' ? 'openai/gpt-6.1-terra' : undefined, engine);
      const path = page === 'agent' ? 'agents/' + AGENT + '/schedules' : 'audit/scheduled_work/routines';
      const control = (membershipId: string, action: 'pause' | 'resume', expectedVersion: number) => {
        const app = createAdminRoutes({
          store: f.config, routines: f.routines, work: promisify(new WorkStoreLogic(f.db), { close() {} }),
          ...testAdminAuthority(TOKEN, undefined, undefined, {
            userId: 'user_' + membershipId, membershipId, organizationId: 'org_oss', role: 'owner',
            authenticatorKind: 'test_slack_session', credentialId: 'session_' + membershipId,
            correlationId: 'request_test', machine: false,
          }),
          routineCapability: () => ({ target: 'node', available: true, enabled: true, reason: 'enabled' }),
        });
        return app.request('http://localhost/admin/api/' + path + '/' + routine.id + '/control', {
          method: 'POST', headers: testAdminHeaders(TOKEN, {
            'content-type': 'application/json', 'idempotency-key': action + membershipId,
          }),
          body: JSON.stringify({ action, expectedVersion }),
        });
      };
      const pause = await control(ADMIN, 'pause', routine.version);
      assert.equal(pause.status, 200, await pause.clone().text());
      const paused = (await f.routines.getRoutine(routine.id))!;
      const writes = t.mock.method(f.routines, 'control');
      const resumed = await control(ADMIN, 'resume', paused.version);
      assert.equal(writes.mock.callCount(), 1);
      assert.equal((await f.config.getAgentScheduleReference(routine.id))?.runsAsMembershipId, CREATOR);
      assert.equal(resumed.status, 200, await resumed.clone().text());
      assert.equal((await f.routines.getRoutine(routine.id))?.state, 'active');
    });
  }
}
