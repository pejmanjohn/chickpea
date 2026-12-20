import { clearFunding, scheduleKit } from './helpers/funded-schedule.ts';
import { AGENT, CREATOR, recipeAgent } from './helpers/agent-recipe-setup.ts';
import { reassignDirectRoutineAgent } from '../src/routines/agent-authority.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openStateDb } from '../src/state/node-state-db.ts';
import { hashRoutineValue, routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { normalizeRoutineSchedule } from '../src/routines/schedule.ts';
import { RoutineService } from '../src/routines/service.ts';
import { agentRoutineDeletion, RoutineStoreLogic, SqliteRoutineStore } from '../src/routines/store.ts';
import { enroll } from './fixtures/engine-binding.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import {
  RoutineStateError,
  type CancelRoutineConfirmationInput,
  type PutRoutineConfirmationInput,
  type RoutineConfirmationDraft,
  type RoutineDefinition,
  type RoutineDefinitionContent,
  type SaveRoutineInput,
} from '../src/routines/types.ts';

const CREATED_AT = Date.UTC(2026, 6, 27, 12);
const NEXT_RUN = CREATED_AT + 60 * 60 * 1_000;

function definition(overrides: Partial<RoutineDefinitionContent> = {}): RoutineDefinitionContent {
  return {
    name: 'Daily project steward',
    description: 'Summarize the project and follow up on approved actions.',
    taskText: 'Review the current project status and perform the requested channel-authorized actions.',
    triggerKind: 'schedule',
    scheduleInput: 'Every day at 9am',
    scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
    timezone: 'America/Los_Angeles',
    outputPolicy: 'post',
    authorityMode: 'live_channel_v1',
    ...overrides,
  };
}

function createDraft(
  routineId = 'routine_test',
  overrides: Partial<Extract<RoutineConfirmationDraft, { action: 'create' }>> = {},
): Extract<RoutineConfirmationDraft, { action: 'create' }> {
  return {
    action: 'create',
    routineId,
    definition: definition(),
    nextRunAt: NEXT_RUN,
    projectedDailyStarts: 1,
    reservations: [{ windowStart: NEXT_RUN, count: 1 }],
    ...overrides,
  };
}

async function confirmDraft(
  store: SqliteRoutineStore,
  draft: RoutineConfirmationDraft,
  suffix: string,
): Promise<RoutineDefinition> {
  const token = `token-${suffix}`;
  const tokenHash = hashRoutineValue(token);
  const previewHash = hashRoutineValue(JSON.stringify(draft));
  await store.putConfirmation({
    confirmationId: `rconfirm_${suffix}`,
    tokenHash,
    actorId: 'U_MEMBER',
    actorClass: 'member',
    workspaceId: 'T_TEST',
    channelId: 'C_TEST',
    draft,
    previewHash,
  });
  return store.confirm({
    tokenHash,
    actorId: 'U_MEMBER',
    workspaceId: 'T_TEST',
    channelId: 'C_TEST',
    previewHash,
    idempotencyKey: `routine:confirm:${suffix}`,
  }, 'system');
}

test('routine schema is additive and portable across the target-neutral StateDb contract', () => {
  const sqlite = openStateDb(':memory:');
  sqlite.exec('CREATE TABLE existing_fixture (id TEXT PRIMARY KEY)');
  sqlite.run('INSERT INTO existing_fixture (id) VALUES (?)', 'preserved');
  const portable = {
    run: (sql: string, ...params: Array<string | number | null>) => sqlite.run(sql, ...params),
    get: (sql: string, ...params: Array<string | number | null>) => sqlite.get(sql, ...params),
    all: (sql: string, ...params: Array<string | number | null>) => sqlite.all(sql, ...params),
    exec: (sql: string) => {
      if (/^\s*PRAGMA\b/i.test(sql)) throw new Error('Cloudflare StateDb has no PRAGMA contract');
      sqlite.exec(sql);
    },
    transaction: <T>(fn: () => T) => sqlite.transaction(fn),
  };

  assert.doesNotThrow(() => new RoutineStoreLogic(portable, () => CREATED_AT));
  assert.equal(sqlite.get('SELECT id FROM existing_fixture')?.id, 'preserved');
  assert.ok(
    sqlite.all('PRAGMA table_info(routines)').some((column) => column.name === 'work_id'),
  );
  assert.ok(
    sqlite.all('PRAGMA table_info(routines)').some((column) => column.name === 'binding_id'),
  );
  assert.ok(
    sqlite.all('PRAGMA table_info(routine_runs)')
      .some((column) => column.name === 'canonical_run_id'),
  );
  assert.ok(
    sqlite.all('PRAGMA table_info(routines)')
      .some((column) => column.name === 'destination_kind'),
  );
  assert.ok(sqlite.get(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'routine_pending_authority'",
  ));
  assert.ok(sqlite.get(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'routine_recovery_deliveries'",
  ));
  assert.ok(sqlite.get(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'routine_schedule_actions'",
  ));
  sqlite.close();
});

test('revisions an older build wrote read back with no save surface, beside new saves that record theirs', () => {
  const sqlite = openStateDb(':memory:');
  sqlite.exec(
    `CREATE TABLE routine_revisions (
      routine_id TEXT NOT NULL, version INTEGER NOT NULL, definition_json TEXT,
      definition_hash TEXT NOT NULL, actor_id TEXT, actor_class TEXT NOT NULL,
      confirmation_id TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (routine_id, version)
    )`,
  );
  sqlite.run(
    `INSERT INTO routine_revisions (
      routine_id, version, definition_json, definition_hash, actor_id, actor_class, confirmation_id, created_at
    ) VALUES (?, 1, ?, ?, 'U_MEMBER', 'operator', NULL, ?)`,
    'routine_older',
    JSON.stringify(definition()),
    'b'.repeat(64),
    CREATED_AT,
  );
  const store = new RoutineStoreLogic(sqlite, () => CREATED_AT);
  const [older] = store.listRevisions('routine_older');
  assert.equal(older?.actorId, 'U_MEMBER');
  assert.equal(older?.saveSurface, undefined);
  assert.ok(!('saveSurface' in older!));

  for (const [routineId, saveSurface] of [['routine_slack', 'slack'], ['routine_mcp', 'mcp'], ['routine_admin', 'admin']] as const) {
    store.save({
      actorId: 'U_MEMBER', actorClass: 'operator', workspaceId: 'T_TEST', channelId: 'C_TEST',
      draft: createDraft(routineId), saveSurface, idempotencyKey: `save:${routineId}`,
    }, 'system');
    assert.equal(store.listRevisions(routineId)[0]?.saveSurface, saveSurface);
  }
  store.save({
    actorId: 'U_MEMBER', actorClass: 'operator', workspaceId: 'T_TEST', channelId: 'C_TEST',
    draft: createDraft('routine_unrecorded'), idempotencyKey: 'save:routine_unrecorded',
  }, 'system');
  assert.equal(store.listRevisions('routine_unrecorded')[0]?.saveSurface, undefined, 'a save that names no surface records none');
  assert.throws(() => store.save({
    actorId: 'U_MEMBER', actorClass: 'operator', workspaceId: 'T_TEST', channelId: 'C_TEST',
    draft: createDraft('routine_unknown'), saveSurface: 'email' as never, idempotencyKey: 'save:routine_unknown',
  }, 'system'), /surface is invalid/);
  const slack = store.getRoutine('routine_slack')!;
  store.control({
    routineId: slack.id, expectedVersion: slack.version, action: 'pause', actorId: 'U_MEMBER', actorClass: 'operator',
    idempotencyKey: 'control:routine_slack:pause',
  }, 'system');
  assert.deepEqual(store.listRevisions('routine_slack').map(({ saveSurface }) => saveSurface), ['slack', undefined],
    'a control is not a save and records no surface');
  sqlite.close();
});

test('intermediate legacy schedule actions upgrade without replaying stale receipts', () => {
  const sqlite = openStateDb(':memory:');
  sqlite.exec(
    `CREATE TABLE routine_schedule_actions (
      action_id TEXT PRIMARY KEY,
      action_digest TEXT NOT NULL,
      request_operation_id TEXT NOT NULL DEFAULT 'management_legacy_schedule_action',
      workspace_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      actor_membership_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      conversation_kind TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL,
      message_ts TEXT NOT NULL,
      status TEXT NOT NULL,
      lease_owner TEXT,
      lease_until INTEGER,
      attempts INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      result_json TEXT,
      pending_receipt_queued_at INTEGER,
      terminal_receipt_queued_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  );
  const insertLegacyAction = (input: {
    actionId: string;
    status: 'pending' | 'applied';
    result: string | null;
  }) => sqlite.run(
    `INSERT INTO routine_schedule_actions (
      action_id, action_digest, workspace_id, actor_user_id, actor_membership_id,
      agent_id, conversation_kind, channel_id, thread_ts, message_ts, status,
      lease_owner, lease_until, attempts, next_attempt_at, result_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, ?)`,
    input.actionId,
    'a'.repeat(64),
    'T_TEST',
    'U_MEMBER',
    'membership_owner',
    'agent_sprout',
    'channel',
    'C_TEST',
    '1787853827.722389',
    '1787853830.000100',
    input.status,
    CREATED_AT,
    input.result,
    CREATED_AT,
    CREATED_AT,
  );
  insertLegacyAction({
    actionId: 'rsaction_legacy_terminal',
    status: 'applied',
    result: JSON.stringify({
      outcome: 'applied', effect: 'saved', routineId: 'routine_legacy_terminal', routineVersion: 1,
    }),
  });
  insertLegacyAction({
    actionId: 'rsaction_legacy_pending',
    status: 'pending',
    result: null,
  });

  const store = new RoutineStoreLogic(sqlite, () => CREATED_AT);
  const terminal = store.getScheduleAction('rsaction_legacy_terminal');
  const pending = store.getScheduleAction('rsaction_legacy_pending');
  assert.equal(terminal?.requestOperationId, 'management_rsaction_legacy_terminal');
  assert.equal(terminal?.pendingReceiptQueuedAt, CREATED_AT);
  assert.equal(terminal?.terminalReceiptQueuedAt, CREATED_AT);
  assert.equal(pending?.requestOperationId, 'management_rsaction_legacy_pending');
  assert.equal(pending?.pendingReceiptQueuedAt, CREATED_AT);
  assert.equal(pending?.terminalReceiptQueuedAt, null);
  assert.deepEqual(store.listScheduleActionsNeedingReceipts(10), []);
  const recovered = store.claimScheduleAction({
    actionId: 'rsaction_legacy_pending',
    owner: 'alarm',
    at: CREATED_AT + 1,
    leaseUntil: CREATED_AT + 1_001,
  });
  assert.equal(recovered.outcome, 'claimed');
  if (recovered.outcome === 'claimed') {
    assert.equal(recovered.action.requestOperationId, 'management_rsaction_legacy_pending');
  }
  sqlite.close();
});

test('schedule action admission replays one content-bounded record and rejects conflicting reuse', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  const input = {
    actionId: 'rsaction_replay',
    actionDigest: 'a'.repeat(64),
    requestOperationId: 'management_schedule_replay',
    workspaceId: 'T_TEST',
    actorUserId: 'U_MEMBER',
    actorMembershipId: 'membership_owner',
    agentId: 'agent_sprout',
    conversationKind: 'im' as const,
    channelId: 'D_MEMBER',
    threadTs: '1787853827.722389',
    messageTs: '1787853830.000100',
    at: CREATED_AT,
  };
  try {
    const first = await store.reserveScheduleAction(input);
    const replay = await store.reserveScheduleAction(input);
    assert.deepEqual(replay, first);
    assert.equal(first.status, 'pending');
    assert.equal(first.attempts, 0);
    assert.equal(first.result, null);
    assert.equal(first.pendingReceiptQueuedAt, null);
    assert.equal(first.terminalReceiptQueuedAt, null);
    assert.doesNotMatch(JSON.stringify(first), /check my email|secret task/i);

    await assert.rejects(
      () => store.reserveScheduleAction({ ...input, actionDigest: 'b'.repeat(64) }),
      (error: unknown) => error instanceof RoutineStateError &&
        error.code === 'routine_schedule_action_conflict',
    );
  } finally {
    store.close();
  }
});

test('schedule action leases recover and terminal results replay without conflicting settlement', async () => {
  let clock = CREATED_AT;
  const store = new SqliteRoutineStore(':memory:', () => clock);
  const input = {
    actionId: 'rsaction_terminal',
    actionDigest: 'c'.repeat(64),
    requestOperationId: 'management_schedule_terminal',
    workspaceId: 'T_TEST',
    actorUserId: 'U_MEMBER',
    actorMembershipId: 'membership_owner',
    agentId: 'agent_sprout',
    conversationKind: 'im' as const,
    channelId: 'D_MEMBER',
    threadTs: '1787853827.722389',
    messageTs: '1787853830.000100',
    at: clock,
  };
  try {
    await store.reserveScheduleAction(input);
    const first = await store.claimScheduleAction({
      actionId: input.actionId,
      owner: 'foreground',
      at: clock,
      leaseUntil: clock + 1_000,
    });
    assert.equal(first.outcome, 'claimed');
    assert.equal(first.action.attempts, 1);

    const blocked = await store.claimScheduleAction({
      actionId: input.actionId,
      owner: 'alarm',
      at: clock + 500,
      leaseUntil: clock + 1_500,
    });
    assert.equal(blocked.outcome, 'pending');
    assert.equal(await store.nextScheduleActionDueAt(), CREATED_AT + 1_000);

    assert.deepEqual(
      (await store.listScheduleActionsNeedingReceipts(10)).map(({ actionId }) => actionId),
      [input.actionId],
    );
    const pendingReceipt = await store.markScheduleActionReceiptQueued({
      actionId: input.actionId,
      phase: 'pending',
      at: clock + 501,
    });
    assert.equal(pendingReceipt.pendingReceiptQueuedAt, clock + 501);

    clock += 1_001;
    const recovered = await store.claimScheduleAction({
      actionId: input.actionId,
      owner: 'alarm',
      at: clock,
      leaseUntil: clock + 1_000,
    });
    assert.equal(recovered.outcome, 'claimed');
    assert.equal(recovered.action.attempts, 2);

    const appliedResult = {
      outcome: 'applied' as const,
      effect: 'saved' as const,
      routineId: 'routine_saved',
      routineVersion: 1,
    };
    const applied = await store.settleScheduleAction({
      actionId: input.actionId,
      owner: 'alarm',
      expectedAttempt: 2,
      result: appliedResult,
      at: clock + 1,
    });
    assert.equal(applied.status, 'applied');
    assert.deepEqual(applied.result, appliedResult);
    assert.deepEqual(
      (await store.listScheduleActionsNeedingReceipts(10)).map(({ actionId }) => actionId),
      [input.actionId],
    );
    const terminalReceipt = await store.markScheduleActionReceiptQueued({
      actionId: input.actionId,
      phase: 'terminal',
      at: clock + 2,
    });
    assert.equal(terminalReceipt.terminalReceiptQueuedAt, clock + 2);
    assert.deepEqual(await store.listScheduleActionsNeedingReceipts(10), []);

    const terminal = await store.claimScheduleAction({
      actionId: input.actionId,
      owner: 'replay',
      at: clock + 2,
      leaseUntil: clock + 1_002,
    });
    assert.equal(terminal.outcome, 'terminal');
    assert.deepEqual(terminal.action, terminalReceipt);

    await assert.rejects(
      () => store.settleScheduleAction({
        actionId: input.actionId,
        owner: 'alarm',
        expectedAttempt: 2,
        result: { outcome: 'failed', code: 'schedule_invalid' },
        at: clock + 3,
      }),
      (error: unknown) => error instanceof RoutineStateError &&
        error.code === 'routine_schedule_action_conflict',
    );

    clock = terminalReceipt.updatedAt + ROUTINE_LIMITS.scheduleActionRetentionMs + 1;
    assert.equal((await store.cleanupRetention()).scheduleActionsDeleted, 1);
    assert.equal(await store.getScheduleAction(input.actionId), undefined);
  } finally {
    store.close();
  }
});

for (const editor of ['system', { kind: 'creator', membershipId: 'membership_owner' },
  { kind: 'member', membershipId: 'membership_other' }] as const) {
test('direct routines require the exact Agent reference and respect the editor on commit ' +
  (typeof editor === 'string' ? editor : editor.kind), async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-routine-direct-activation-'));
  const path = join(dir, 'state.db');
  let clock = CREATED_AT;
  const store = new SqliteRoutineStore(path, () => clock);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_MEMBER',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_owner',
  };
  try {
    await config.createAgent({
      id: 'agent_direct_owner',
      name: 'Direct owner',
      instructions: 'Own private scheduled work.',
      enabled: true,
      creatorMembershipId: 'membership_owner',
      editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const pending = await store.save({
      actorId: 'U_MEMBER',
      actorClass: 'member',
      workspaceId: 'T_TEST',
      channelId: destination.conversationId,
      destination,
      draft: createDraft('routine_direct_pending', {
        definition: definition({ authorityMode: 'live_direct_member_v1' }),
      }),
      idempotencyKey: 'routine:direct:pending',
      sourceVisibility: 'private',
    }, 'system');

    assert.equal(pending.state, 'pending_authority');
    assert.equal(pending.nextRunAt, null);
    assert.deepEqual(pending.reservationWindows, []);
    assert.deepEqual(pending.destination, destination);
    assert.deepEqual(await store.claimDueSchedules({
      now: NEXT_RUN,
      owner: 'heartbeat',
      limit: 25,
    }), { runs: [], scannedCount: 0, deferredCount: 0 });
    await assert.rejects(
      () => store.createOccurrence({
        runId: 'rrun_direct_pending',
        idempotencyKey: 'routine:direct:pending:run-now',
        routineId: pending.id,
        routineVersion: pending.version,
        scheduledFor: CREATED_AT,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: CREATED_AT,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      }),
      (error: unknown) => (
        error instanceof RoutineStateError && error.code === 'routine_state_ineligible'
      ),
    );
    await assert.rejects(
      () => store.control({
        routineId: pending.id,
        expectedVersion: pending.version,
        action: 'resume',
        actorId: 'U_MEMBER',
        actorClass: 'member',
        idempotencyKey: 'routine:direct:pending:resume',
      }, 'system'),
      (error: unknown) => (
        error instanceof RoutineStateError && error.code === 'routine_transition_invalid'
      ),
    );

    const digest = routineDestinationBindingDigest(
      pending.id,
      pending.workspaceId,
      destination,
    );
    await assert.rejects(
      () => store.activateDirectRoutine({
        routineId: pending.id,
        expectedVersion: pending.version,
        expectedReferenceRevision: 1,
        destinationBindingDigest: digest,
      }, 'system'),
      (error: unknown) => (
        error instanceof RoutineStateError && error.code === 'routine_authority_binding_invalid'
      ),
    );
    assert.equal((await store.getRoutine(pending.id))?.state, 'pending_authority');

    const reference = await config.putAgentScheduleReference({
      scheduleId: pending.id,
      agentId: 'agent_direct_owner',
      workspaceId: pending.workspaceId,
      channelId: destination.conversationId,
      destinationKind: 'direct_thread',
      destinationBindingDigest: digest,
      createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_direct_owner',
      requiredConnectionAccountIds: [],
      state: 'active',
    }, undefined, 'system');
    assert.equal(reference.destinationKind, 'direct_thread');
    assert.equal(reference.destinationBindingDigest, digest);
    const owner = 'agent_direct_owner';
    const verify = async () => assert.equal((await config.getAgentFunding(owner)).kind, 'engine');
    await enroll(config, owner);
    await assert.rejects(store.activateDirectRoutine({
      routineId: pending.id, expectedVersion: pending.version, expectedReferenceRevision: reference.revision,
      destinationBindingDigest: digest,
    }, editor), /not available/);
    assert.equal((await config.getAgentFunding(owner)).kind, 'engine');
    await clearFunding(config, owner);
    const active = await store.activateDirectRoutine({
      routineId: pending.id,
      expectedVersion: pending.version,
      expectedReferenceRevision: reference.revision,
      destinationBindingDigest: digest,
    }, editor);

    assert.equal(active.state, 'active');
    assert.equal(active.nextRunAt, NEXT_RUN);
    assert.deepEqual(active.reservationWindows, [{ windowStart: NEXT_RUN, count: 1 }]);
    assert.deepEqual(
      await store.activateDirectRoutine({
        routineId: pending.id,
        expectedVersion: pending.version,
        expectedReferenceRevision: reference.revision,
        destinationBindingDigest: digest,
      }, 'system'),
      active,
    );

    const actor = { actorId: 'U_MEMBER', actorClass: 'member' as const, workspaceId: 'T_TEST', channelId: 'C_TEST' };
    await clearFunding(config, owner);
    const draft = createDraft('routine_edit_funding');
    await config.putAgentScheduleReference({
      scheduleId: draft.routineId, agentId: owner, workspaceId: actor.workspaceId, channelId: actor.channelId,
      createdByMembershipId: destination.ownerMembershipId, runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_edit_funding', requiredConnectionAccountIds: [], state: 'active',
    }, 0, 'system');
    await enroll(config, owner);
    const save = () => store.save({ ...actor, draft, idempotencyKey: 'routine:funding:save' }, editor);
    await assert.rejects(save(), /not available/);
    assert.equal((await config.getAgentFunding(owner)).kind, 'engine');
    await clearFunding(config, owner);
    const saved = await save();
    await enroll(config, owner);
    const funded = (await store.getRoutine(saved.id))!;
    assert.equal(funded.state, 'active');
    const disabled = await store.control({
      ...actor, routineId: saved.id, expectedVersion: funded.version, action: 'disable', idempotencyKey: 'routine:funding:disable',
    }, editor);
    await verify();
    const deletion = { action: 'delete' as const, routineId: saved.id, expectedVersion: disabled.version };
    const tokenHash = hashRoutineValue('delete-funding');
    const previewHash = hashRoutineValue(JSON.stringify(deletion));
    await store.putConfirmation({ ...actor, confirmationId: 'rconfirm_funding', tokenHash, previewHash, draft: deletion });
    await enroll(config, owner);
    await store.confirm({ ...actor, tokenHash, previewHash, idempotencyKey: 'routine:funding:confirm' }, editor);
    await verify();

    await clearFunding(config, owner);
    const oncePending = await store.save({
      actorId: 'U_MEMBER',
      actorClass: 'member',
      workspaceId: 'T_TEST',
      channelId: destination.conversationId,
      destination,
      draft: createDraft('routine_direct_once', {
        definition: definition({
          triggerKind: 'once',
          scheduleInput: 'In one hour',
          scheduleJson: JSON.stringify({ version: 1, kind: 'once', at: NEXT_RUN }),
          authorityMode: 'live_direct_member_v1',
        }),
        projectedDailyStarts: 0,
      }),
      idempotencyKey: 'routine:direct:once',
      sourceVisibility: 'private',
    }, 'system');
    const onceDigest = routineDestinationBindingDigest(
      oncePending.id,
      oncePending.workspaceId,
      destination,
    );
    const onceReference = await config.putAgentScheduleReference({
      scheduleId: oncePending.id,
      agentId: 'agent_direct_owner',
      workspaceId: oncePending.workspaceId,
      channelId: destination.conversationId,
      destinationKind: 'direct_thread',
      destinationBindingDigest: onceDigest,
      createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_direct_once',
      requiredConnectionAccountIds: [],
      state: 'active',
    }, undefined, 'system');
    const once = await store.activateDirectRoutine({
      routineId: oncePending.id,
      expectedVersion: oncePending.version,
      expectedReferenceRevision: onceReference.revision,
      destinationBindingDigest: onceDigest,
    }, 'system');
    const run = await store.createOccurrence({
      runId: 'rrun_direct_once',
      idempotencyKey: 'routine:direct:once:slot',
      routineId: once.id,
      routineVersion: once.version,
      scheduledFor: NEXT_RUN,
      triggerSource: 'once',
      queuedAt: CREATED_AT,
      deadlineAt: NEXT_RUN + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: run.id,
      owner: 'heartbeat',
      leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 1,
    });
    await store.beginOccurrence({
      occurrenceId: run.id,
      flueRunId: 'run_direct_once',
      startedAt: CREATED_AT + 2,
    });
    const failed = await store.transitionRun({
      occurrenceId: run.id,
      from: ['running'],
      to: 'failed',
      at: CREATED_AT + 3,
      failureClass: 'direct_thread_unavailable',
      publicError: 'The private thread is unavailable.',
    });

    assert.equal((await store.getRoutine(once.id))?.state, 'paused');
    assert.equal((await store.getRoutine(once.id))?.pausedReason, 'direct_thread_unavailable');
    const recovery = await store.getRecoveryDelivery(run.id);
    assert.deepEqual(recovery, {
      occurrenceId: run.id,
      claimedAt: null,
      status: 'pending',
      messageTs: null,
      failureClass: 'direct_thread_unavailable',
      updatedAt: CREATED_AT + 3,
    });
    assert.deepEqual(await store.transitionRun({
      occurrenceId: run.id,
      from: ['running'],
      to: 'failed',
      at: CREATED_AT + 3,
      failureClass: 'direct_thread_unavailable',
      publicError: 'The private thread is unavailable.',
    }), failed);
    await assert.rejects(
      store.recordRecoveryDelivery({
        occurrenceId: run.id,
        outcome: 'unknown',
        at: CREATED_AT + 4,
      }),
      /not claimed/,
    );
    assert.equal(await store.claimRecoveryDelivery({
      occurrenceId: run.id,
      at: CREATED_AT + 4,
    }), 'claimed');
    assert.equal(await store.claimRecoveryDelivery({
      occurrenceId: run.id,
      at: CREATED_AT + 4,
    }), 'superseded');
    const accepted = await store.recordRecoveryDelivery({
      occurrenceId: run.id,
      outcome: 'accepted',
      at: CREATED_AT + 5,
      messageTs: '1787853828.000100',
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.messageTs, '1787853828.000100');
    assert.deepEqual(await store.recordRecoveryDelivery({
      occurrenceId: run.id,
      outcome: 'accepted',
      at: CREATED_AT + 5,
      messageTs: '1787853828.000100',
    }), accepted);

    const resumed = await store.control({
      ...actor, routineId: active.id, action: 'resume', expectedVersion: (await store.getRoutine(active.id))!.version,
      idempotencyKey: 'routine:direct:resume',
    }, editor);
    const noticeRun = await store.createOccurrence({
      runId: 'rrun_direct_failure_notice',
      idempotencyKey: 'routine:direct:failure-notice:slot',
      routineId: active.id,
      routineVersion: resumed.version,
      scheduledFor: NEXT_RUN,
      triggerSource: 'schedule',
      queuedAt: CREATED_AT,
      deadlineAt: NEXT_RUN + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: noticeRun.id,
      owner: 'heartbeat',
      leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 6,
    });
    await store.beginOccurrence({
      occurrenceId: noticeRun.id,
      flueRunId: 'run_direct_failure_notice',
      startedAt: CREATED_AT + 7,
    });
    await store.transitionRun({
      occurrenceId: noticeRun.id,
      from: ['running'],
      to: 'failed',
      at: CREATED_AT + 8,
      failureClass: 'internal_error',
      publicError: 'The run stopped safely.',
    });
    assert.equal((await store.getRoutine(active.id))?.state, 'active');
    assert.equal(await store.claimDelivery({
      occurrenceId: noticeRun.id,
      at: CREATED_AT + 9,
      leaseUntil: CREATED_AT + 9 + ROUTINE_LIMITS.deliveryLeaseMs,
    }), 'claimed');
    await store.recordDelivery({
      occurrenceId: noticeRun.id,
      outcome: 'failed',
      failureClass: 'direct_thread_unavailable',
      at: CREATED_AT + 10,
    });
    assert.equal((await store.getRoutine(active.id))?.state, 'paused');
    assert.equal((await store.getRoutine(active.id))?.pausedReason, 'direct_thread_unavailable');
    assert.equal((await store.getRecoveryDelivery(noticeRun.id))?.status, 'pending');
    const deferred = await store.deferRecoveryDelivery({
      occurrenceId: noticeRun.id,
      at: CREATED_AT + 11,
    });
    assert.equal(deferred.updatedAt, CREATED_AT + 11);
    assert.equal(await store.claimRecoveryDelivery({
      occurrenceId: noticeRun.id,
      at: CREATED_AT + 12,
    }), 'claimed');
    clock = CREATED_AT + 12 + ROUTINE_LIMITS.recoveryDeliveryUnknownAfterMs + 1;
    assert.equal((await store.cleanupRetention()).recoveryNoticesReconciled, 1);
    assert.equal((await store.getRecoveryDelivery(noticeRun.id))?.status, 'unknown');
  } finally {
    store.close();
    config.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

}

test('a direct binding mismatch stays inert and cannot fall back to Channel authority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-routine-direct-mismatch-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => CREATED_AT);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_MEMBER',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_owner',
  };
  try {
    await config.createAgent({
      id: 'agent_direct_owner', name: 'Direct owner', instructions: 'Own private work.',
      enabled: true, creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const pending = await store.save({
      actorId: 'U_MEMBER', actorClass: 'member', workspaceId: 'T_TEST',
      channelId: destination.conversationId, destination,
      draft: createDraft('routine_direct_mismatch', {
        definition: definition({ authorityMode: 'live_direct_member_v1' }),
      }),
      idempotencyKey: 'routine:direct:mismatch', sourceVisibility: 'private',
    }, 'system');
    const expectedDigest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
    const wrongDigest = hashRoutineValue('different direct destination');
    const reference = await config.putAgentScheduleReference({
      scheduleId: pending.id, agentId: 'agent_direct_owner', workspaceId: pending.workspaceId,
      channelId: destination.conversationId, destinationKind: 'direct_thread',
      destinationBindingDigest: wrongDigest,
      createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_wrong_destination', requiredConnectionAccountIds: [], state: 'active',
    }, undefined, 'system');

    await assert.rejects(
      () => store.activateDirectRoutine({
        routineId: pending.id,
        expectedVersion: pending.version,
        expectedReferenceRevision: reference.revision,
        destinationBindingDigest: expectedDigest,
      }, 'system'),
      (error: unknown) => (
        error instanceof RoutineStateError && error.code === 'routine_authority_binding_invalid'
      ),
    );
    assert.equal((await store.getRoutine(pending.id))?.state, 'pending_authority');
    assert.deepEqual((await store.getRoutine(pending.id))?.reservationWindows, []);
  } finally {
    store.close();
    config.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('direct save is idempotent and keeps deletion behind confirmation', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  const input: SaveRoutineInput = {
    actorId: 'U_MEMBER',
    actorClass: 'member',
    workspaceId: 'T_TEST',
    channelId: 'C_TEST',
    draft: createDraft('routine_direct_save'),
    idempotencyKey: 'routine:save:direct',
  };
  try {
    const routine = await store.save(input, 'system');
    assert.deepEqual(await store.save(input, 'system'), routine);
    assert.equal((await store.listRoutines('T_TEST', 'C_TEST')).length, 1);
    assert.equal((await store.listRevisions(routine.id)).length, 1);
    assert.equal((await store.listAuditEvents({ subjectId: routine.id })).length, 1);

    await assert.rejects(
      () => store.save({
        ...input,
        draft: {
          action: 'delete',
          routineId: routine.id,
          expectedVersion: routine.version,
        } as never,
        idempotencyKey: 'routine:save:forged-delete',
      }, 'system'),
      (error: unknown) => (
        error instanceof RoutineStateError && error.code === 'routine_confirmation_required'
      ),
    );
    assert.equal((await store.getRoutine(routine.id))?.deletedAt, null);
  } finally {
    store.close();
  }
});

test('runtime drain count includes admitting and running routine occurrences only', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft('routine_drain'), 'runtime-drain');
    const run = await store.createOccurrence({
      runId: 'rrun_runtime_drain',
      idempotencyKey: 'routine:runtime-drain',
      routineId: routine.id,
      routineVersion: routine.version,
      scheduledFor: CREATED_AT,
      triggerSource: 'run_now',
      requestedBy: 'U_MEMBER',
      queuedAt: CREATED_AT,
      deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    assert.equal(await store.countAdmittingOrRunningOccurrences(), 0);

    await store.transitionRun({
      occurrenceId: run.id,
      from: ['queued'],
      to: 'admitting',
      at: CREATED_AT + 1,
    });
    assert.equal(await store.countAdmittingOrRunningOccurrences(), 1);
  } finally {
    store.close();
  }
});

test('confirmation atomically creates a versioned routine and body-free scheduled-work audit', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const draft = createDraft();
    const routine = await confirmDraft(store, draft, 'create');
    const replay = await store.confirm({
      tokenHash: hashRoutineValue('token-create'),
      actorId: 'U_MEMBER',
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      previewHash: hashRoutineValue(JSON.stringify(draft)),
      idempotencyKey: 'routine:confirm:create',
    }, 'system');

    assert.deepEqual(replay, routine);
    assert.equal(routine.state, 'active');
    assert.deepEqual(routine.destination, { kind: 'channel', channelId: 'C_TEST' });
    assert.equal(routine.version, 1);
    assert.equal(routine.creatorUserId, 'U_MEMBER');
    assert.equal(routine.authorityMode, 'live_channel_v1');
    assert.equal((await store.listRevisions(routine.id)).length, 1);
    const audit = await store.listAuditEvents({ subjectId: routine.id });
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.domain, 'scheduled_work');
    assert.equal(audit[0]?.eventType, 'routine.created');
    assert.doesNotMatch(audit[0]?.metadataJson ?? '', /project steward|channel-authorized/);
  } finally {
    store.close();
  }
});

test('confirmation is actor, scope, preview, expiry, version, and replay bound', async () => {
  let now = CREATED_AT;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    const draft = createDraft();
    const tokenHash = hashRoutineValue('bound-token');
    const previewHash = hashRoutineValue(JSON.stringify(draft));
    // The Durable Object boundary is untyped, so a caller can still send an expiry.
    const confirmation = await store.putConfirmation({
      confirmationId: 'rconfirm_bound', tokenHash, actorId: 'U_MEMBER', actorClass: 'member',
      workspaceId: 'T_TEST', channelId: 'C_TEST', draft, previewHash,
      expiresAt: Number.MAX_SAFE_INTEGER,
    } as PutRoutineConfirmationInput);
    assert.equal(confirmation.expiresAt, CREATED_AT + ROUTINE_LIMITS.confirmationTtlMs);
    for (const patch of [
      { actorId: 'U_OTHER' },
      { channelId: 'C_OTHER' },
      { previewHash: hashRoutineValue('other') },
    ]) {
      await assert.rejects(
        () => store.confirm({
          tokenHash, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
          previewHash, idempotencyKey: `invalid-${Object.keys(patch)[0]}`, ...patch,
        }, 'system'),
        (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_confirmation_invalid',
      );
    }
    now += ROUTINE_LIMITS.confirmationTtlMs + 1;
    await assert.rejects(
      () => store.confirm({
        tokenHash, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
        previewHash, idempotencyKey: 'expired',
      }, 'system'),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_confirmation_expired',
    );
    assert.equal(await store.cancelConfirmation({
      tokenHash, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST', at: CREATED_AT,
    } as CancelRoutineConfirmationInput), false);
  } finally {
    store.close();
  }
});

test('validation rejects control characters, code-point/byte overages, and credential-like content', async () => {
  const cases: Array<{ value: RoutineDefinitionContent; code: string }> = [
    { value: definition({ taskText: 'use xoxb-' + 'a'.repeat(30) }), code: 'routine_credential_rejected' },
    { value: definition({ name: 'x'.repeat(81) }), code: 'routine_content_too_large' },
    { value: definition({ description: 'safe\u0007unsafe' }), code: 'routine_invalid_control_character' },
    { value: definition({ taskText: 'é'.repeat(4_097) }), code: 'routine_content_too_large' },
  ];
  for (const [index, item] of cases.entries()) {
    const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
    try {
      await assert.rejects(
        () => confirmDraft(store, createDraft(`routine_invalid_${index}`, { definition: item.value }), `invalid-${index}`),
        (error: unknown) => error instanceof RoutineStateError && error.code === item.code,
      );
    } finally {
      store.close();
    }
  }
});

test('pause releases reservations and resume reacquires them with optimistic versions', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'controls');
    const paused = await store.control({
      routineId: routine.id, expectedVersion: 1, action: 'pause', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:pause:test',
    }, 'system');
    assert.equal(paused.state, 'paused');
    assert.equal(paused.version, 2);
    const resumed = await store.control({
      routineId: routine.id, expectedVersion: 2, action: 'resume', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:resume:test',
    }, 'system');
    assert.equal(resumed.state, 'active');
    assert.equal(resumed.version, 3);
    assert.deepEqual((await store.listRevisions(routine.id)).map((revision) => revision.version), [1, 2, 3]);
    await assert.rejects(
      () => store.control({
        routineId: routine.id, expectedVersion: 1, action: 'disable', actorId: 'U_MEMBER',
        actorClass: 'member', idempotencyKey: 'routine:disable:stale',
      }, 'system'),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_version_conflict',
    );
  } finally {
    store.close();
  }
});

test('control revisions retain request provenance and deletion scrubs every copied request', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const sourceText = `Every day, ${definition().taskText}`;
    const routine = await store.save({
      actorId: 'U_MEMBER', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST',
      draft: createDraft('routine_control_provenance'),
      provenance: {
        sourceKind: 'slack_request', requestText: sourceText, eventId: 'Ev_control_provenance',
        messageTs: '1785000000.000100', threadTs: '1785000000.000100',
        authoritySource: 'current_request',
      },
      idempotencyKey: 'routine:control-provenance:create',
    }, 'system');
    const paused = await store.control({
      routineId: routine.id, expectedVersion: routine.version, action: 'pause', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:control-provenance:pause',
    }, 'system');
    const resumed = await store.control({
      routineId: routine.id, expectedVersion: paused.version, action: 'resume', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:control-provenance:resume',
    }, 'system');
    const disabled = await store.control({
      routineId: routine.id, expectedVersion: resumed.version, action: 'disable', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:control-provenance:disable',
    }, 'system');
    const revisions = await store.listRevisions(routine.id);
    assert.deepEqual(revisions.map((revision) => revision.provenance?.requestText), [
      sourceText, sourceText, sourceText, sourceText,
    ]);
    assert.deepEqual(
      revisions.map((revision) => revision.provenance?.definitionHash),
      revisions.map((revision) => revision.definitionHash),
    );

    const service = new RoutineService(store, {
      confirmationId: () => 'rconfirm_control_provenance_delete',
      token: () => 'token-control-provenance-delete',
    });
    const confirmation = await service.createConfirmation({
      action: 'delete', routineId: routine.id, expectedVersion: disabled.version,
      actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
    });
    await service.confirm({
      token: confirmation.token, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
      previewHash: confirmation.previewHash, idempotencyKey: 'routine:control-provenance:delete',
    }, 'system');
    assert.deepEqual(
      (await store.listRevisions(routine.id)).map((revision) => revision.provenance?.requestText),
      [null, null, null, null, undefined],
    );
  } finally {
    store.close();
  }
});

test('a confirmation draft cannot overwrite a concurrent routine edit or control transition', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'edit-race-create');
    const editDraft: RoutineConfirmationDraft = {
      action: 'edit',
      routineId: routine.id,
      expectedVersion: routine.version,
      definition: definition({ name: 'Edited project steward' }),
      nextRunAt: NEXT_RUN + 60_000,
      projectedDailyStarts: 1,
      reservations: [{ windowStart: NEXT_RUN + 60_000, count: 1 }],
    };
    const tokenHash = hashRoutineValue('edit-race-token');
    const previewHash = hashRoutineValue(JSON.stringify(editDraft));
    await store.putConfirmation({
      confirmationId: 'rconfirm_edit_race', tokenHash, actorId: 'U_MEMBER', actorClass: 'member',
      workspaceId: 'T_TEST', channelId: 'C_TEST', draft: editDraft, previewHash,
    });
    await store.control({
      routineId: routine.id, expectedVersion: 1, action: 'pause', actorId: 'U_MEMBER',
      actorClass: 'member', idempotencyKey: 'routine:edit-race:pause',
    }, 'system');
    await assert.rejects(
      () => store.confirm({
        tokenHash, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
        previewHash, idempotencyKey: 'routine:edit-race:confirm',
      }, 'system'),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_version_conflict',
    );
    assert.equal((await store.getRoutine(routine.id))?.name, routine.name);
  } finally {
    store.close();
  }
});

test('confirmation cleanup retains artifacts for 24 hours after consumption or expiry', async () => {
  let now = CREATED_AT;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    await confirmDraft(store, createDraft(), 'purge');
    now += 24 * 60 * 60 * 1_000 - 1;
    assert.equal(await store.purgeConfirmations(), 0);
    now += 15 * 60 * 1_000 + 2;
    assert.equal(await store.purgeConfirmations(), 1);
    assert.equal(await store.getConfirmation(hashRoutineValue('token-purge')), undefined);
  } finally {
    store.close();
  }
});

test('schedule capacity and collision reservations fail atomically', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    await confirmDraft(
      store,
      createDraft('routine_capacity_a', {
        projectedDailyStarts: ROUTINE_LIMITS.scheduledStartsPerRoutinePerDay,
        reservations: [{ windowStart: NEXT_RUN, count: ROUTINE_LIMITS.startsPerRollingFifteenMinutes }],
      }),
      'capacity-a',
    );
    await confirmDraft(
      store,
      createDraft('routine_capacity_b', {
        projectedDailyStarts: ROUTINE_LIMITS.scheduledStartsPerDay -
          ROUTINE_LIMITS.scheduledStartsPerRoutinePerDay - 1,
        reservations: [{ windowStart: NEXT_RUN + 15 * 60_000, count: 1 }],
      }),
      'capacity-b',
    );
    await assert.rejects(
      () => confirmDraft(
        store,
        createDraft('routine_capacity_c', {
          projectedDailyStarts: 2,
          reservations: [{ windowStart: NEXT_RUN + 30 * 60_000, count: 1 }],
        }),
        'capacity-c',
      ),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_scheduled_capacity',
    );
    await assert.rejects(
      () => confirmDraft(
        store,
        createDraft('routine_capacity_collision', {
          projectedDailyStarts: 1,
          reservations: [{ windowStart: NEXT_RUN, count: 1 }],
        }),
        'capacity-collision',
      ),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_cluster_capacity',
    );
    assert.equal((await store.listRoutines()).length, 2);
  } finally {
    store.close();
  }
});

test('one five-minute routine can coexist with ordinary scheduled work', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    await confirmDraft(
      store,
      createDraft('routine_ordinary', {
        projectedDailyStarts: 30,
        reservations: [{ windowStart: NEXT_RUN, count: 1 }],
      }),
      'ordinary-work',
    );
    const fiveMinute = normalizeRoutineSchedule('*/5 * * * *', 'UTC', CREATED_AT);
    const saved = await confirmDraft(
      store,
      createDraft('routine_five_minute', {
        nextRunAt: fiveMinute.nextRunAt,
        projectedDailyStarts: fiveMinute.projectedDailyStarts,
        reservations: fiveMinute.reservations,
      }),
      'five-minute-work',
    );

    assert.equal(saved.projectedDailyStarts, 288);
    assert.equal((await store.listRoutines()).length, 2);
  } finally {
    store.close();
  }
});

test('cluster reservations enforce every rolling half-open fifteen-minute window', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    await confirmDraft(
      store,
      createDraft('routine_cluster_a', {
        reservations: [{ windowStart: NEXT_RUN, count: ROUTINE_LIMITS.startsPerRollingFifteenMinutes }],
      }),
      'cluster-a',
    );
    await assert.rejects(
      () => confirmDraft(
        store,
        createDraft('routine_cluster_b', {
          reservations: [{ windowStart: NEXT_RUN + 14 * 60_000 + 59_000, count: 1 }],
        }),
        'cluster-b',
      ),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_cluster_capacity',
    );
    await confirmDraft(
      store,
      createDraft('routine_cluster_edge', {
        reservations: [{ windowStart: NEXT_RUN + 15 * 60_000, count: 1 }],
      }),
      'cluster-edge',
    );
  } finally {
    store.close();
  }
});

test('resume reprojects the schedule and reservations from current time', async () => {
  let now = CREATED_AT;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    let routine = await confirmDraft(store, createDraft(), 'resume-projection');
    const originalNextRunAt = routine.nextRunAt;
    routine = await store.control({
      routineId: routine.id,
      expectedVersion: routine.version,
      action: 'pause',
      actorId: 'U_MEMBER',
      actorClass: 'member',
      idempotencyKey: 'routine:pause:resume-projection',
    }, 'system');
    now += 14 * 24 * 60 * 60 * 1_000;
    routine = await store.control({
      routineId: routine.id,
      expectedVersion: routine.version,
      action: 'resume',
      actorId: 'U_MEMBER',
      actorClass: 'member',
      idempotencyKey: 'routine:resume:resume-projection',
    }, 'system');

    assert.equal(routine.state, 'active');
    assert.notEqual(routine.nextRunAt, originalNextRunAt);
    assert.ok(routine.nextRunAt !== null && routine.nextRunAt > now);
    assert.equal(routine.reservationWindows[0]?.windowStart, routine.nextRunAt);
    assert.ok(routine.reservationWindows.every(({ windowStart }) => windowStart > now));
  } finally {
    store.close();
  }
});

test('hourly schedules persist and refresh a compact rolling reservation projection', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const projection = normalizeRoutineSchedule('0 * * * *', 'UTC', CREATED_AT);
    assert.equal(projection.reservations.length, 49);
    let routine = await confirmDraft(
      store,
      createDraft('routine_hourly', {
        definition: definition({
          scheduleInput: projection.schedule.expression,
          scheduleJson: projection.scheduleJson,
          timezone: 'UTC',
        }),
        nextRunAt: projection.nextRunAt,
        projectedDailyStarts: projection.projectedDailyStarts,
        reservations: projection.reservations,
      }),
      'hourly-projection',
    );
    assert.equal(routine.reservationWindows.length, projection.reservations.length);
    assert.deepEqual(routine.reservationWindows.at(-1), projection.reservations.at(-1));
    assert.ok(JSON.stringify(routine.reservationWindows).length < 5_000);

    const claims = await store.claimDueSchedules({
      now: projection.nextRunAt,
      owner: 'heartbeat-compact-projection',
      limit: 1,
    });
    assert.equal(claims.runs.length, 1);
    routine = (await store.getRoutine(routine.id))!;
    assert.equal(routine.reservationWindows.length, 49);
    assert.equal(routine.reservationWindows[0]?.windowStart, routine.nextRunAt);
    assert.ok(routine.reservationWindows.every(({ windowStart }) => windowStart > projection.nextRunAt));
  } finally {
    store.close();
  }
});

test('run-now and deployment concurrency ceilings are enforced transactionally', async () => {
  let now = CREATED_AT;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    const routine = await confirmDraft(store, createDraft(), 'run-now-limit');
    let lastRun;
    for (let index = 0; index < 10; index += 1) {
      const queuedAt = now + index * 60 * 60 * 1_000;
      lastRun = await store.createOccurrence({
        runId: `rrun_run_now_${index}`,
        idempotencyKey: `routine:run-now:${index}`,
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: queuedAt,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt,
        deadlineAt: queuedAt + 15 * 60 * 1_000,
      });
      await store.transitionRun({
        occurrenceId: lastRun.id,
        from: ['queued'],
        to: 'cancelled',
        at: queuedAt + 1,
      });
    }
    const replay = await store.createOccurrence({
        runId: lastRun!.id,
        idempotencyKey: lastRun!.idempotencyKey,
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: lastRun!.scheduledFor,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: lastRun!.queuedAt,
        deadlineAt: lastRun!.deadlineAt,
      });
    assert.equal(replay.id, lastRun!.id);
    assert.equal(replay.status, 'cancelled');
    await assert.rejects(
      () => store.createOccurrence({
        runId: 'rrun_run_now_rejected',
        idempotencyKey: 'routine:run-now:rejected',
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: now + 10 * 60 * 60 * 1_000,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: now + 10 * 60 * 60 * 1_000,
        deadlineAt: now + 10 * 60 * 60 * 1_000 + 15 * 60 * 1_000,
      }),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_run_now_limit',
    );

    now += 24 * 60 * 60 * 1_000 + 12;
    assert.equal(
      (await store.createOccurrence({
        runId: 'rrun_run_now_after_window',
        idempotencyKey: 'routine:run-now:after-window',
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: now,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: now,
        deadlineAt: now + 15 * 60 * 1_000,
      })).status,
      'queued',
    );
  } finally {
    store.close();
  }
});

test('the total rolling-day start ceiling protects reserved scheduled capacity', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'total-start-limit');
    for (let index = 0; index < ROUTINE_LIMITS.totalStartsRollingDay; index += 1) {
      const queuedAt = CREATED_AT + Math.floor(index / ROUTINE_LIMITS.startsPerRollingFifteenMinutes) *
        15 * 60 * 1_000 + (index % ROUTINE_LIMITS.startsPerRollingFifteenMinutes);
      const run = await store.createOccurrence({
        runId: `rrun_total_${index}`,
        idempotencyKey: `routine:total:${index}`,
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: queuedAt,
        triggerSource: 'schedule',
        queuedAt,
        deadlineAt: queuedAt + 15 * 60 * 1_000,
      });
      await store.transitionRun({
        occurrenceId: run.id,
        from: ['queued'],
        to: 'cancelled',
        at: queuedAt + 1,
      });
    }
    await assert.rejects(
      () => store.createOccurrence({
        runId: 'rrun_total_rejected',
        idempotencyKey: 'routine:total:rejected',
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: CREATED_AT + Math.floor(ROUTINE_LIMITS.totalStartsRollingDay / ROUTINE_LIMITS.startsPerRollingFifteenMinutes) * 15 * 60 * 1_000 + (ROUTINE_LIMITS.totalStartsRollingDay % ROUTINE_LIMITS.startsPerRollingFifteenMinutes),
        triggerSource: 'schedule',
        queuedAt: CREATED_AT + Math.floor(ROUTINE_LIMITS.totalStartsRollingDay / ROUTINE_LIMITS.startsPerRollingFifteenMinutes) * 15 * 60 * 1_000 + (ROUTINE_LIMITS.totalStartsRollingDay % ROUTINE_LIMITS.startsPerRollingFifteenMinutes),
        deadlineAt: CREATED_AT + Math.floor(ROUTINE_LIMITS.totalStartsRollingDay / ROUTINE_LIMITS.startsPerRollingFifteenMinutes) * 15 * 60 * 1_000 + (ROUTINE_LIMITS.totalStartsRollingDay % ROUTINE_LIMITS.startsPerRollingFifteenMinutes) + 15 * 60 * 1_000,
      }),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_total_start_limit',
    );
  } finally {
    store.close();
  }
});

test('actual occurrence starts enforce the rolling cluster ceiling after preview reservations', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'actual-cluster-limit');
    for (let index = 0; index < ROUTINE_LIMITS.startsPerRollingFifteenMinutes; index += 1) {
      const run = await store.createOccurrence({
        runId: `rrun_actual_cluster_${index}`,
        idempotencyKey: `routine:actual-cluster:${index}`,
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: CREATED_AT + index,
        triggerSource: 'schedule',
        queuedAt: CREATED_AT,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      });
      await store.transitionRun({
        occurrenceId: run.id,
        from: ['queued'],
        to: 'cancelled',
        at: CREATED_AT + 1,
      });
    }
    await assert.rejects(
      () => store.createOccurrence({
        runId: 'rrun_actual_cluster_rejected',
        idempotencyKey: 'routine:actual-cluster:rejected',
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: CREATED_AT + ROUTINE_LIMITS.startsPerRollingFifteenMinutes,
        triggerSource: 'schedule',
        queuedAt: CREATED_AT,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      }),
      (error: unknown) =>
        error instanceof RoutineStateError && error.code === 'routine_cluster_capacity',
    );
  } finally {
    store.close();
  }
});

test('deployment active-run ceiling rejects a fifth distinct routine', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routines: RoutineDefinition[] = [];
    for (let index = 0; index < 5; index += 1) {
      routines.push(await confirmDraft(
        store,
        createDraft(`routine_concurrent_${index}`, {
          nextRunAt: NEXT_RUN + index * 15 * 60 * 1_000,
          reservations: [{ windowStart: NEXT_RUN + index * 15 * 60 * 1_000, count: 1 }],
        }),
        `concurrent-${index}`,
      ));
    }
    for (let index = 0; index < 4; index += 1) {
      await store.createOccurrence({
        runId: `rrun_concurrent_${index}`,
        idempotencyKey: `routine:concurrent:${index}`,
        routineId: routines[index]!.id,
        routineVersion: routines[index]!.version,
        scheduledFor: CREATED_AT,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: CREATED_AT,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      });
    }
    await assert.rejects(
      () => store.createOccurrence({
        runId: 'rrun_concurrent_rejected',
        idempotencyKey: 'routine:concurrent:rejected',
        routineId: routines[4]!.id,
        routineVersion: routines[4]!.version,
        scheduledFor: CREATED_AT,
        triggerSource: 'run_now',
        requestedBy: 'U_MEMBER',
        queuedAt: CREATED_AT,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      }),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_concurrent_capacity',
    );
  } finally {
    store.close();
  }
});

test('occurrence uniqueness, admission attempts, and atomic legacy begin prevent duplicate work', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'occurrence');
    const input = {
      runId: 'rrun_one', idempotencyKey: 'slot-one', routineId: routine.id,
      routineVersion: 1, scheduledFor: NEXT_RUN, triggerSource: 'schedule' as const,
      queuedAt: CREATED_AT, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    };
    const run = await store.createOccurrence(input);
    assert.equal(run.usageProvenance, 'legacy_routine');
    assert.deepEqual(await store.createOccurrence(input), run);
    await assert.rejects(
      () => store.createOccurrence({ ...input, runId: 'rrun_duplicate', idempotencyKey: 'slot-duplicate' }),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_run_conflict',
    );
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat-one', leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 1,
    });
    await store.recordAdmissionReceipt(run.id, attempt.attempt, 'run_flue_primary', CREATED_AT + 2);
    assert.equal(
      await store.beginOccurrence({
        occurrenceId: run.id, flueRunId: 'run_flue_primary', startedAt: CREATED_AT + 3,
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: 'agent_default',
        model: 'openai/gpt-5.4', providerAuthRoute: 'openai_subscription',
        traceId: 'run_flue_primary',
      }),
      'started',
    );
    assert.equal(
      await store.beginOccurrence({ occurrenceId: run.id, flueRunId: 'run_flue_duplicate', startedAt: CREATED_AT + 4 }),
      'superseded',
    );
    assert.equal((await store.getRun(run.id))?.flueRunId, 'run_flue_primary');
    assert.equal((await store.getRun(run.id))?.resolvedAccessHash, 'a'.repeat(64));
    assert.equal((await store.getRun(run.id))?.resolvedAgentId, 'agent_default');
    assert.equal((await store.getRun(run.id))?.providerAuthRoute, 'openai_subscription');
    const startedAudit = (await store.listAuditEvents({ eventType: 'routine.occurrence_started' }))[0];
    assert.deepEqual(JSON.parse(startedAudit!.metadataJson), {
      routineId: routine.id,
      status: 'running',
      triggerSource: 'schedule',
      providerAuthRoute: 'openai_subscription',
    });
    assert.deepEqual((await store.listAdmissions(run.id)).map((item) => item.status), ['attached', 'superseded']);
    assert.equal(await store.claimDelivery({
      occurrenceId: run.id, at: CREATED_AT + 4, leaseUntil: CREATED_AT + 60_004,
    }), 'claimed');
    assert.equal(await store.claimDelivery({
      occurrenceId: run.id, at: CREATED_AT + 4, leaseUntil: CREATED_AT + 60_004,
    }), 'superseded');
    await store.recordDelivery({
      occurrenceId: run.id, outcome: 'delivered', at: CREATED_AT + 4,
      channelId: 'C_TEST', messageTs: '1785000000.000100', changeKeyHash: 'b'.repeat(64),
    });
    await store.transitionRun({
      occurrenceId: run.id, from: ['running'], to: 'succeeded', at: CREATED_AT + 5,
      model: 'anthropic/claude-sonnet-4-6', inputTokens: 10, outputTokens: 20,
      cacheReadTokens: 2, cacheWriteTokens: 1, costEstimate: 0.003,
      costUnit: 'model_registry_unit', toolCallCount: 2,
      usageLedgerOperationId: run.id, usageProvenance: 'usage_ledger',
      usageCompleteness: 'complete',
      changeKeyHash: 'b'.repeat(64), suppressedAsNoOp: false,
    });
    const completed = await store.getRun(run.id);
    assert.equal(completed?.inputTokens, 10);
    assert.equal(completed?.toolCallCount, 2);
    assert.equal(completed?.usageLedgerOperationId, run.id);
    assert.equal(completed?.usageProvenance, 'usage_ledger');
    assert.equal(completed?.usageCompleteness, 'complete');
    assert.equal(completed?.changeKeyHash, 'b'.repeat(64));
    assert.equal(completed?.deliveryStatus, 'delivered');
    assert.equal((await store.getRoutine(routine.id))?.lastChangeKeyHash, 'b'.repeat(64));
  } finally {
    store.close();
  }
});

test('a result Chickpea refused to send records a definite result_invalid delivery failure', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft('routine_result_refused'), 'result-refused');
    const run = await store.createOccurrence({
      runId: 'rrun_result_refused', idempotencyKey: 'result-refused', routineId: routine.id,
      routineVersion: routine.version, scheduledFor: NEXT_RUN, triggerSource: 'run_now', requestedBy: 'U_MEMBER',
      queuedAt: CREATED_AT, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000, invokeStartedAt: CREATED_AT + 1,
    });
    await store.beginOccurrence({ occurrenceId: run.id, flueRunId: 'run_result_refused', startedAt: CREATED_AT + 2 });
    await store.claimDelivery({ occurrenceId: run.id, at: CREATED_AT + 3, leaseUntil: CREATED_AT + 60_003 });
    await assert.rejects(
      () => store.recordDelivery({ occurrenceId: run.id, outcome: 'unknown', failureClass: 'result_invalid', at: CREATED_AT + 4 }),
      (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_delivery_invalid',
    );
    const recorded = await store.recordDelivery({
      occurrenceId: run.id, outcome: 'failed', failureClass: 'result_invalid', at: CREATED_AT + 4,
    });
    assert.equal(recorded.deliveryStatus, 'failed');
    assert.equal(recorded.failureClass, 'result_invalid');
  } finally {
    store.close();
  }
});

test('attributable failures auto-pause at three, an uncertain external write pauses at once, and an unconfirmed post alone never pauses', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    let routine = await confirmDraft(store, createDraft(), 'failures');
    for (let index = 0; index < 3; index += 1) {
      const run = await store.createOccurrence({
        runId: `rrun_failure_${index}`, idempotencyKey: `failure-${index}`,
        routineId: routine.id, routineVersion: routine.version, scheduledFor: NEXT_RUN + index,
        triggerSource: 'run_now', requestedBy: 'U_MEMBER', queuedAt: CREATED_AT + index * 10,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      });
      await store.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000,
        invokeStartedAt: CREATED_AT + index * 10 + 1,
      });
      await store.beginOccurrence({
        occurrenceId: run.id, flueRunId: `run_failure_${index}`, startedAt: CREATED_AT + index * 10 + 2,
      });
      await store.transitionRun({
        occurrenceId: run.id, from: ['running'], to: 'failed', at: CREATED_AT + index * 10 + 3,
        failureClass: 'tool_failed', publicError: 'The scheduled action failed safely.',
      });
      const notice = await store.getRecoveryDelivery(run.id);
      if (index < 2) assert.equal(notice, undefined);
      else {
        assert.equal(notice?.failureClass, 'consecutive_failures');
        assert.equal(notice?.status, 'pending');
      }
      routine = (await store.getRoutine(routine.id))!;
    }
    assert.equal(routine.consecutiveFailures, 3);
    assert.equal(routine.state, 'paused');

    const unknownRoutine = await confirmDraft(
      store,
      createDraft('routine_channel_unknown_notice'),
      'channel-unknown-notice',
    );
    const unknownRun = await store.createOccurrence({
      runId: 'rrun_channel_unknown_notice', idempotencyKey: 'channel-unknown-notice',
      routineId: unknownRoutine.id, routineVersion: unknownRoutine.version,
      scheduledFor: NEXT_RUN + 10, triggerSource: 'run_now', requestedBy: 'U_MEMBER',
      queuedAt: CREATED_AT + 40, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: unknownRun.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 41,
    });
    await store.beginOccurrence({
      occurrenceId: unknownRun.id, flueRunId: 'run_channel_unknown_notice',
      startedAt: CREATED_AT + 42,
    });
    // Its post went out and its outcome is unknown, but it wrote nothing else: the next run is safe.
    await store.claimDelivery({ occurrenceId: unknownRun.id, at: CREATED_AT + 42, leaseUntil: CREATED_AT + 60_000 });
    await store.recordDelivery({ occurrenceId: unknownRun.id, outcome: 'unknown', at: CREATED_AT + 43 });
    await store.transitionRun({
      occurrenceId: unknownRun.id, from: ['running'], to: 'failed', at: CREATED_AT + 43,
      failureClass: 'delivery_unknown',
      publicError: 'The Slack delivery outcome could not be confirmed.',
    });
    assert.equal((await store.getRoutine(unknownRoutine.id))?.state, 'active');
    assert.equal(await store.getRecoveryDelivery(unknownRun.id), undefined);

    const writeRun = await store.createOccurrence({
      runId: 'rrun_channel_uncertain_write', idempotencyKey: 'channel-uncertain-write',
      routineId: unknownRoutine.id, routineVersion: unknownRoutine.version,
      scheduledFor: NEXT_RUN + 11, triggerSource: 'run_now', requestedBy: 'U_MEMBER',
      queuedAt: CREATED_AT + 50, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: writeRun.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000, invokeStartedAt: CREATED_AT + 51,
    });
    await store.beginOccurrence({ occurrenceId: writeRun.id, flueRunId: 'run_channel_uncertain_write', startedAt: CREATED_AT + 52 });
    await store.transitionRun({
      occurrenceId: writeRun.id, from: ['running'], to: 'failed', at: CREATED_AT + 53,
      failureClass: 'unknown_external_outcome',
      publicError: 'The routine stopped after an external change Chickpea could not confirm.',
    });
    assert.equal((await store.getRoutine(unknownRoutine.id))?.state, 'paused');
    assert.equal((await store.getRecoveryDelivery(writeRun.id))?.failureClass, 'unknown_external_outcome');
  } finally {
    store.close();
  }
});

test('a recurring private routine reserves one content-free root notice when failures pause it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-routine-private-pause-notice-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => CREATED_AT);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_PRIVATE_NOTICE',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_private_notice',
  };
  try {
    await config.createAgent({
      id: 'agent_private_notice', name: 'Private notice', instructions: 'Run private work.',
      enabled: true, creatorMembershipId: destination.ownerMembershipId,
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    const pending = await store.save({
      actorId: 'U_PRIVATE', actorClass: 'member', workspaceId: 'T_TEST',
      channelId: destination.conversationId, destination,
      draft: createDraft('routine_private_pause_notice', {
        definition: definition({ authorityMode: 'live_direct_member_v1' }),
      }),
      idempotencyKey: 'routine:private:pause-notice', sourceVisibility: 'private',
    }, 'system');
    const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
    const reference = await config.putAgentScheduleReference({
      scheduleId: pending.id, agentId: 'agent_private_notice', workspaceId: pending.workspaceId,
      channelId: destination.conversationId, destinationKind: 'direct_thread',
      destinationBindingDigest: digest, createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_private_notice', requiredConnectionAccountIds: [], state: 'active',
    }, undefined, 'system');
    const routine = await store.activateDirectRoutine({
      routineId: pending.id, expectedVersion: pending.version,
      expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
    }, 'system');

    for (let index = 0; index < 3; index += 1) {
      const run = await store.createOccurrence({
        runId: `rrun_private_notice_${index}`,
        idempotencyKey: `private-notice-${index}`,
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: NEXT_RUN + index,
        triggerSource: 'run_now',
        requestedBy: 'U_PRIVATE',
        queuedAt: CREATED_AT + index * 10,
        deadlineAt: CREATED_AT + 15 * 60 * 1_000,
      });
      await store.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000,
        invokeStartedAt: CREATED_AT + index * 10 + 1,
      });
      await store.beginOccurrence({
        occurrenceId: run.id, flueRunId: `run_private_notice_${index}`,
        startedAt: CREATED_AT + index * 10 + 2,
      });
      await store.transitionRun({
        occurrenceId: run.id, from: ['running'], to: 'failed',
        at: CREATED_AT + index * 10 + 3,
        failureClass: 'tool_failed', publicError: 'The scheduled action failed safely.',
      });
      const notice = await store.getRecoveryDelivery(run.id);
      if (index < 2) assert.equal(notice, undefined);
      else assert.deepEqual(notice, {
        occurrenceId: run.id,
        claimedAt: null,
        status: 'pending',
        messageTs: null,
        failureClass: 'consecutive_failures',
        updatedAt: CREATED_AT + index * 10 + 3,
      });
    }

    const unknownPending = await store.save({
      actorId: 'U_PRIVATE', actorClass: 'member', workspaceId: 'T_TEST',
      channelId: destination.conversationId, destination,
      draft: createDraft('routine_private_unknown_notice', {
        definition: definition({ authorityMode: 'live_direct_member_v1' }),
      }),
      idempotencyKey: 'routine:private:unknown-notice', sourceVisibility: 'private',
    }, 'system');
    const unknownDigest = routineDestinationBindingDigest(
      unknownPending.id,
      unknownPending.workspaceId,
      destination,
    );
    const unknownReference = await config.putAgentScheduleReference({
      scheduleId: unknownPending.id, agentId: 'agent_private_notice',
      workspaceId: unknownPending.workspaceId, channelId: destination.conversationId,
      destinationKind: 'direct_thread', destinationBindingDigest: unknownDigest,
      createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_private_unknown', requiredConnectionAccountIds: [],
      state: 'active',
    }, undefined, 'system');
    const unknownRoutine = await store.activateDirectRoutine({
      routineId: unknownPending.id, expectedVersion: unknownPending.version,
      expectedReferenceRevision: unknownReference.revision,
      destinationBindingDigest: unknownDigest,
    }, 'system');
    const unknownRun = await store.createOccurrence({
      runId: 'rrun_private_unknown_notice', idempotencyKey: 'private-unknown-notice',
      routineId: unknownRoutine.id, routineVersion: unknownRoutine.version,
      scheduledFor: NEXT_RUN + 10, triggerSource: 'run_now', requestedBy: 'U_PRIVATE',
      queuedAt: CREATED_AT + 40, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: unknownRun.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 41,
    });
    await store.beginOccurrence({
      occurrenceId: unknownRun.id, flueRunId: 'run_private_unknown_notice',
      startedAt: CREATED_AT + 42,
    });
    // An external write that may have happened pauses at once, with one content-free root notice.
    await store.transitionRun({
      occurrenceId: unknownRun.id, from: ['running'], to: 'failed', at: CREATED_AT + 43,
      failureClass: 'unknown_external_outcome',
      publicError: 'The routine stopped after an external change Chickpea could not confirm.',
    });
    assert.equal((await store.getRoutine(unknownRoutine.id))?.state, 'paused');
    assert.equal(
      (await store.getRecoveryDelivery(unknownRun.id))?.failureClass,
      'unknown_external_outcome',
    );
  } finally {
    config.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown external outcome pauses immediately without inventing a retry', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft(), 'unknown-outcome');
    const run = await store.createOccurrence({
      runId: 'rrun_unknown', idempotencyKey: 'unknown-run', routineId: routine.id,
      routineVersion: routine.version, scheduledFor: NEXT_RUN, triggerSource: 'run_now',
      requestedBy: 'U_MEMBER', queuedAt: CREATED_AT,
      deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'manual', leaseUntil: CREATED_AT + 120_000,
      invokeStartedAt: CREATED_AT + 1,
    });
    await store.beginOccurrence({
      occurrenceId: run.id, flueRunId: 'run_unknown', startedAt: CREATED_AT + 2,
    });
    await store.transitionRun({
      occurrenceId: run.id, from: ['running'], to: 'failed', at: CREATED_AT + 3,
      failureClass: 'unknown_external_outcome',
      publicError: 'The external result is unknown and needs inspection.',
    });

    const updated = (await store.getRoutine(routine.id))!;
    assert.equal(updated.state, 'paused');
    assert.equal(updated.pausedReason, 'unknown_external_outcome');
    assert.equal(updated.consecutiveFailures, 0);
    assert.equal((await store.listRuns({ routineId: routine.id })).length, 1);
  } finally {
    store.close();
  }
});

test('confirmed deletion scrubs product-owned bodies but retains hashes, runs, and audit metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-routine-delete-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => CREATED_AT);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  try {
    const routine = await confirmDraft(store, createDraft(), 'delete-create');
    const agent = await config.createAgent({
      id: 'agent_delete_reference',
      name: 'Delete reference Agent',
      instructions: 'Own the deletion test routine.',
      enabled: true,
      creatorMembershipId: 'membership_delete',
      editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await config.putAgentScheduleReference({
      scheduleId: routine.id,
      agentId: agent.id,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      createdByMembershipId: 'membership_delete',
      runsAsMembershipId: 'membership_delete',
      authorityReceiptId: 'receipt_delete_reference',
      requiredConnectionAccountIds: [],
      state: 'active',
    }, undefined, 'system');
    await store.createOccurrence({
      runId: 'rrun_delete', idempotencyKey: 'delete-run', routineId: routine.id,
      routineVersion: routine.version, scheduledFor: NEXT_RUN, triggerSource: 'schedule',
      queuedAt: CREATED_AT, deadlineAt: CREATED_AT + 15 * 60 * 1_000,
    });
    await confirmDraft(
      store,
      { action: 'delete', routineId: routine.id, expectedVersion: routine.version },
      'delete-confirm',
    );
    assert.equal((await config.getAgentScheduleReference(routine.id))?.state, 'archived');
  } finally {
    store.close();
    config.close();
  }

  const db = openStateDb(path);
  try {
    const serialized = JSON.stringify({
      routines: db.all('SELECT * FROM routines'),
      revisions: db.all('SELECT * FROM routine_revisions'),
      confirmations: db.all('SELECT * FROM routine_confirmations'),
      runs: db.all('SELECT * FROM routine_runs'),
      audit: db.all("SELECT * FROM audit_events WHERE domain = 'scheduled_work'"),
      scheduleReferences: db.all('SELECT * FROM config_agent_schedule_references'),
    });
    assert.doesNotMatch(serialized, /Daily project steward|channel-authorized|Every day at 9am/);
    assert.equal(db.get('SELECT deleted_at FROM routines WHERE id = ?', 'routine_test')?.deleted_at, CREATED_AT);
    assert.equal(db.get('SELECT COUNT(*) AS count FROM routine_runs')?.count, 1);
    assert.ok(Number(db.get('SELECT COUNT(*) AS count FROM audit_events')?.count) >= 3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit failure rolls back confirmation consumption, routine, revision, and reservation writes', async () => {
  const db = openStateDb(':memory:');
  const logic = new RoutineStoreLogic(db, () => CREATED_AT);
  const draft = createDraft();
  const tokenHash = hashRoutineValue('audit-failure');
  const previewHash = hashRoutineValue(JSON.stringify(draft));
  logic.putConfirmation({
    confirmationId: 'rconfirm_audit_failure', tokenHash, actorId: 'U_MEMBER', actorClass: 'member',
    workspaceId: 'T_TEST', channelId: 'C_TEST', draft, previewHash,
  });
  db.exec(
    `CREATE TRIGGER reject_routine_audit BEFORE INSERT ON audit_events
     WHEN NEW.domain = 'scheduled_work'
     BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
  );

  assert.throws(
    () => logic.confirm({
      tokenHash, actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
      previewHash, idempotencyKey: 'routine:audit-failure',
    }, 'system'),
    /audit unavailable/,
  );
  assert.equal(db.get('SELECT COUNT(*) AS count FROM routines')?.count, 0);
  assert.equal(db.get('SELECT COUNT(*) AS count FROM routine_revisions')?.count, 0);
  assert.equal(db.get('SELECT COUNT(*) AS count FROM routine_schedule_reservations')?.count, 0);
  assert.equal(logic.getConfirmation(tokenHash)?.consumedAt, null);
  db.close();
});

test('a running occurrence\'s persisted dispatch is found by its agent instance, and only while it runs', async () => {
  const store = new SqliteRoutineStore(':memory:', () => CREATED_AT);
  try {
    const routine = await confirmDraft(store, createDraft('routine_dispatch_lookup'), 'dispatch-lookup');
    const run = await store.createOccurrence({
      runId: 'rrun_dispatch_lookup',
      idempotencyKey: 'routine:dispatch-lookup:slot',
      routineId: routine.id,
      routineVersion: routine.version,
      scheduledFor: NEXT_RUN,
      triggerSource: 'run_now',
      requestedBy: 'U_MEMBER',
      queuedAt: CREATED_AT,
      deadlineAt: NEXT_RUN + 15 * 60 * 1_000,
    });
    const admission = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', leaseUntil: CREATED_AT + 120_000, invokeStartedAt: CREATED_AT + 1,
    });
    const envelope = {
      schemaVersion: 1 as const, attemptId: admission.attemptId, instanceId: 'routineagent_lookup',
      idempotencyKey: admission.attemptId, message: 'Run the saved task.', initialData: { runtimePlan: 'frozen' },
    };
    assert.equal(await store.findRunningAgentDispatch(envelope.instanceId), undefined, 'not before dispatch');
    assert.equal(await store.prepareAgentDispatch({
      occurrenceId: run.id, attempt: admission.attempt, startedAt: CREATED_AT + 2, envelope,
      resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: 'agent_lookup',
      resolvedAuthorityReceiptId: 'receipt_lookup', resolvedRunsAsMembershipId: 'membership_owner',
      model: 'anthropic/claude-haiku-4-5', traceId: 'trace_lookup',
    }), 'started');
    assert.deepEqual(await store.findRunningAgentDispatch(envelope.instanceId), envelope);
    assert.equal(await store.findRunningAgentDispatch('routineagent_other'), undefined);
    await store.transitionRun({
      occurrenceId: run.id, from: ['running'], to: 'failed', at: CREATED_AT + 3,
      failureClass: 'deadline_exceeded', publicError: 'The routine occurrence expired.',
    });
    assert.equal(await store.findRunningAgentDispatch(envelope.instanceId), undefined, 'not once it settled');
  } finally {
    store.close();
  }
});

test('a legacy active schedule cannot insert a manual occurrence on engine or unavailable funding', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  await f.legacyActive();
  await f.config.updateAgent(AGENT, {}, undefined, { kind: 'member', membershipId: 'other_member' });
  assert.equal((await f.config.getAgentFunding(AGENT)).kind, 'engine');
  for (const invalid of [false, true]) {
    if (invalid) f.db.run("UPDATE config_agent_funding SET owner_membership_id = 'other_member'");
    await assert.rejects(f.manual(), /not available/);
    assert.deepEqual(await f.routines.listRuns(), []);
  }
});

test('a stored hold falls outside the released authority and due predicates', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.add('routine_hold', 'other');
  await enroll(f.config, AGENT);
  const row = f.db.get('SELECT state, paused_reason FROM routines WHERE id = ?', routine.id)!;
  // 803d7fb1 reads paused_reason as nullable text. Only this set resumes on reassignment.
  const repairs = new Set(['schedule_authority_missing', 'assignment_missing', 'creator_ineligible', 'credential_unavailable']);
  assert.equal(row.state, 'paused');
  assert.equal(row.paused_reason, 'schedule_unavailable');
  assert.equal(repairs.has(String(row.paused_reason)), false);
  assert.deepEqual(f.db.all(`SELECT * FROM routines WHERE state = 'active' AND deleted_at IS NULL
    AND next_run_at <= ? ORDER BY next_run_at, id LIMIT 25`, routine.nextRunAt!), []);
});

test('a legacy Channel save followed by a refused bind leaves no live work, even without compensation', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  await enroll(f.config, AGENT);
  const draft = createDraft('routine_old_writer');
  const saved = f.routineLogic.execute({ kind: 'save', input: {
    ...f.actor, draft, idempotencyKey: 'routine:old:save',
  } });
  assert.equal(saved.kind, 'routine');
  const bind = () => f.config.putAgentScheduleReference({
    scheduleId: draft.routineId, agentId: AGENT, workspaceId: f.actor.workspaceId, channelId: f.actor.channelId,
    createdByMembershipId: 'other', runsAsMembershipId: 'other', authorityReceiptId: 'receipt_old',
    requiredConnectionAccountIds: [], state: 'active',
  }, 0, 'unverified');
  for (let retry = 0; retry < 2; retry++) await assert.rejects(bind, /not available/);
  assert.equal((await f.config.getAgentFunding(AGENT)).kind, 'engine');
  assert.equal(await f.config.getAgentScheduleReference(draft.routineId), undefined);
  const held = (await f.routines.getRoutine(draft.routineId))!;
  assert.equal(held.state, 'paused');
  assert.equal(held.version, 2);
  assert.equal((await f.routines.listAuditEvents({ eventType: 'routine.auto_paused' })).length, 1);
  await assert.rejects(f.routines.control({
    ...f.actor, routineId: draft.routineId, action: 'resume', expectedVersion: held.version, idempotencyKey: 'legacy:resume',
  }, 'unverified'), /not available/);
  assert.deepEqual((await f.routines.claimDueSchedules({ now: NEXT_RUN, owner: 'test', limit: 1 })).runs, []);
});

test('an old editor cannot change a held task or suspend the payer before the bind', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.add();
  await enroll(f.config, AGENT);
  const before = (await f.routines.getRoutine(routine.id))!;
  await assert.rejects(f.routines.save({
    ...f.actor, draft: { ...createDraft(routine.id), action: 'edit', expectedVersion: before.version },
    idempotencyKey: 'routine:old:edit',
  }, 'unverified'), /not available/);
  assert.deepEqual(await f.routines.getRoutine(routine.id), before);
  assert.equal((await f.config.getAgentFunding(AGENT)).kind, 'engine');
});

test('moving a running DM schedule cannot release the Agent it was dispatched on', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const { slackPresence: _, ...other } = recipeAgent({ id: 'agent_other', name: 'Other' });
  await f.config.createAgent(other);
  const destination = {
    kind: 'direct_thread' as const, conversationId: 'D_MEMBER', threadTs: '1787853827.722389', ownerMembershipId: CREATOR,
  };
  const pending = await f.routines.save({
    ...f.actor, channelId: destination.conversationId, destination, sourceVisibility: 'private',
    draft: createDraft('routine_dm_move', { definition: definition({ authorityMode: 'live_direct_member_v1' }) }),
    idempotencyKey: 'create:dm-move',
  }, 'system');
  const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
  const reference = await f.config.putAgentScheduleReference({
    scheduleId: pending.id, agentId: AGENT, workspaceId: pending.workspaceId, channelId: destination.conversationId,
    destinationKind: 'direct_thread', destinationBindingDigest: digest, createdByMembershipId: CREATOR,
    runsAsMembershipId: CREATOR, authorityReceiptId: 'receipt_dm_move', requiredConnectionAccountIds: [], state: 'active',
  }, 0, 'system');
  const active = await f.routines.activateDirectRoutine({
    routineId: pending.id, expectedVersion: pending.version, expectedReferenceRevision: reference.revision,
    destinationBindingDigest: digest,
  }, 'system');
  const run = await f.manual(active.id);
  await f.routines.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'test', invokeStartedAt: run.queuedAt, leaseUntil: run.queuedAt + 5000,
  });
  assert.equal(await f.routines.beginOccurrence({
    occurrenceId: run.id, flueRunId: 'flue_moved', startedAt: run.queuedAt + 1, resolvedAgentId: AGENT,
  }), 'started');
  await reassignDirectRoutineAgent({
    scheduleId: active.id, agentId: other.id, ownerMembershipId: CREATOR, config: f.config, identity: f.dependencies.identity,
  });
  assert.equal((await f.config.getAgentScheduleReference(active.id))?.agentId, other.id);
  await assert.rejects(enroll(f.config, AGENT), /conflict/);
  assert.equal((await f.config.getAgentFunding(AGENT)).kind, 'ordinary');
  assert.equal((await f.routines.getRun(run.id))?.status, 'running');
  await f.routines.transitionRun({ occurrenceId: run.id, from: ['running'], to: 'succeeded', at: run.queuedAt + 2 });
  await enroll(f.config, AGENT);
  assert.equal((await f.routines.getRoutine(active.id))?.state, 'active');
});
