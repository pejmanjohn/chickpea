import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileRuntimePlanV2, parseRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { drainManagementReceiptOutbox, failAgentWelcomeDelivery, type AgentWelcomeWorkPort } from '../src/management/receipts.ts';
import { ManagementStoreLogic, SqliteManagementStore, type ManagementStore } from '../src/management/store.ts';
import type { ManagementReceiptOutboxRecord, ManagementSetupWake } from '../src/management/types.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';

function dm(patch: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId: 'D1', eventId: 'Ev1', text: 'What changed this week?',
    userId: 'U1', messageTs: '1793440000.000100', threadTs: '1793440000.000100',
    source: 'dm_message', channelType: 'im', contextMode: 'thread', ...patch,
  };
}

function assignment(channelId: string): ResolvedAssignment {
  return {
    workspaceId: 'T1', channelId, agentId: CHICKPEA_AGENT_ID, model: 'local-stub/chickpea',
    runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
    agent: {
      id: CHICKPEA_AGENT_ID, kind: 'system', revision: 1, name: 'Chickpea', instructions: 'Help.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}

function job(turn: NormalizedSlackTurn) {
  const id = `msg:${turn.channelId}:${turn.messageTs}`;
  return { id, evtKey: `evt:${turn.eventId}`, msgKey: id, turn, assignment: assignment(turn.channelId) };
}

function plan(turn: NormalizedSlackTurn) {
  return compileRuntimePlanV2({ turn, assignment: assignment(turn.channelId), instructions: 'Help.', memoryEpoch: 1 });
}

const jsonCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test('a stored turn that puts a web id under another Slack kind is not enqueued, decoded or dispatched', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const { channelType: _kind, ...kindless } = dm({ channelId: WEB_CHANNEL, source: 'agent_mention' });
    const notDm: NormalizedSlackTurn[] = [
      dm({ channelId: WEB_CHANNEL, channelType: 'mpim' }),
      dm({ channelId: WEB_CHANNEL, channelType: 'channel', source: 'app_mention' }),
      kindless,
    ];
    for (const turn of notDm) assert.throws(() => jobs.enqueueInTransaction(job(turn)), /web conversation turn is not a DM/);
    assert.deepEqual(jobs.listPending(), []);

    const turn = dm({ channelId: WEB_CHANNEL });
    const { id } = job(turn);
    jobs.enqueueInTransaction(job(turn));
    jobs.freezeRuntimePlan(id, plan(turn));
    assert.deepEqual(jobs.listPending().map((pending) => pending.turn.channelId), [WEB_CHANNEL]);
    for (const stored of notDm) {
      db.run('UPDATE turn_jobs SET turn_json = ? WHERE id = ?', JSON.stringify({ ...stored, messageTs: turn.messageTs }), id);
      assert.throws(() => jobs.prepareFlueDispatch(id, turn.text, { generation: id }), /web conversation turn is not a DM/);
      assert.throws(() => jobs.resumeAfterOAuth(id, 'continuation_1'), /web conversation turn is not a DM/);
    }

    const slack = dm({ channelType: 'mpim' });
    jobs.enqueue(job({ ...slack, messageTs: '1793440000.000200' }));
    assert.equal(jobs.listPending().some((pending) => pending.turn.channelId === 'D1'), true, 'a Slack group DM reads as before');
  } finally {
    db.close();
  }
});

test('a stored turn this release cannot read holds no runner against another thread\'s turn', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const ready = job(dm());
    const unreadable = job(dm({ channelId: 'D2', eventId: 'Ev2', messageTs: '1793440000.000300', threadTs: '1793440000.000300' }));
    jobs.enqueue(ready);
    jobs.enqueue(unreadable);
    const stored = [
      JSON.stringify(dm({ channelId: WEB_CHANNEL, channelType: 'channel', source: 'app_mention' })),
      '{"workspaceId":"T1"',
    ];
    for (const turnJson of stored) {
      db.run('UPDATE turn_jobs SET turn_json = ?, thread_key = NULL WHERE id = ?', turnJson, unreadable.id);
      assert.equal(jobs.dispatchableNow(ready.id)?.id, ready.id, turnJson);
      db.run("UPDATE turn_jobs SET executor = 'alarm' WHERE id = ?", ready.id);
    }
  } finally {
    db.close();
  }
});

test('a plan in a web conversation must use the direct-message surface', () => {
  const web = jsonCopy(plan(dm({ channelId: WEB_CHANNEL })));
  assert.equal(parseRuntimePlanV2(web).conversation.surface, 'direct_message');
  assert.equal(parseRuntimePlanV2(web).conversation.channelId, WEB_CHANNEL);

  const thread = jsonCopy(web);
  thread.conversation.surface = 'channel_thread';
  assert.throws(() => parseRuntimePlanV2(thread), /surface must be direct_message in a web conversation/);

  const slackThread = jsonCopy(plan(dm({ channelId: 'C1', channelType: 'channel', source: 'app_mention' })));
  assert.equal(parseRuntimePlanV2(slackThread).conversation.surface, 'channel_thread', 'a Slack Channel plan reads as before');
});

const WAKE: ManagementSetupWake = { agentId: 'agent_support', slackUserId: 'U1', note: 'The key is saved.' };
const WEB_THREAD = { kind: 'thread' as const, workspaceId: 'T1', channelId: WEB_CHANNEL, threadTs: '1793440000.000100' };
const RECEIPT: ManagementReceiptOutboxRecord = {
  outboxId: 'receipt_web_1',
  operationId: 'operation_web_1',
  destination: { ...WEB_THREAD, wake: { ...WAKE, conversationKind: 'im' } },
  receipt: { kind: 'routine_saved_reaction', emojiName: 'white_check_mark' },
  status: 'pending',
  attempts: 0,
  nextAttemptAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

test('a delayed receipt whose wake puts a web id under another Slack kind is refused before it is stored', async () => {
  const management = new SqliteManagementStore(':memory:');
  try {
    await management.putOutbox(RECEIPT);
    assert.deepEqual((await management.getOutboxForOperation('operation_web_1'))?.destination, RECEIPT.destination);
    await management.putOutbox({ ...RECEIPT, outboxId: 'receipt_plain', operationId: 'operation_plain', destination: WEB_THREAD });
    assert.deepEqual((await management.getOutboxForOperation('operation_plain'))?.destination, WEB_THREAD);

    const notDm: ManagementSetupWake[] = [WAKE, { ...WAKE, conversationKind: 'mpim' }, { ...WAKE, conversationKind: 'channel' }];
    for (const wake of notDm) {
      const destination = { ...WEB_THREAD, wake };
      await assert.rejects(
        management.putOutbox({ ...RECEIPT, outboxId: 'receipt_bad', operationId: 'operation_bad', destination }),
        /web conversation wake is not a DM/,
      );
      assert.equal(await management.getOutboxForOperation('operation_bad'), undefined, 'nothing is stored');
      const slack = { ...destination, channelId: 'C1' };
      const outboxId = `receipt_slack_${wake.conversationKind ?? 'none'}`;
      await management.putOutbox({ ...RECEIPT, outboxId, operationId: outboxId, destination: slack });
      assert.deepEqual((await management.getOutboxForOperation(outboxId))?.destination, slack, 'a Slack wake is stored as before');
    }
  } finally {
    management.close();
  }
});

test('a stored receipt this release cannot read fails alone, and the receipts due with it are claimed', () => {
  const db = openStateDb(':memory:');
  try {
    const management = new ManagementStoreLogic(db);
    management.putOutbox({ ...RECEIPT, nextAttemptAt: 2 });
    const stored = (outboxId: string, destinationJson: string) => db.run(
      `INSERT INTO management_receipt_outbox (
        outbox_id, operation_id, destination_json, receipt_json, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, 1, 1, 1)`,
      outboxId, outboxId, destinationJson, JSON.stringify(RECEIPT.receipt),
    );
    stored('receipt_bad_1', JSON.stringify({ ...WEB_THREAD, wake: { ...WAKE, conversationKind: 'mpim' } }));
    stored('receipt_bad_2', '{"kind":"thread"');

    const claimed = management.claimDueOutbox(10, 25, 60_000);
    assert.deepEqual(claimed.map(({ outboxId, status, failureCode }) => [outboxId, status, failureCode]), [
      ['receipt_bad_1', 'failed', 'unreadable_record'],
      ['receipt_web_1', 'delivering', undefined],
    ], 'a failed row whose JSON still parses is handed back, for the drain to give up on');
    assert.deepEqual(
      db.all('SELECT outbox_id, status, failure_code, attempts FROM management_receipt_outbox ORDER BY outbox_id')
        .map((row) => [row.outbox_id, row.status, row.failure_code, row.attempts]),
      [
        ['receipt_bad_1', 'failed', 'unreadable_record', 0],
        ['receipt_bad_2', 'failed', 'unreadable_record', 0],
        ['receipt_web_1', 'delivering', null, 1],
      ],
    );
    assert.deepEqual(management.claimDueOutbox(120_000, 25, 180_000).map(({ outboxId }) => outboxId), ['receipt_web_1']);
  } finally {
    db.close();
  }
});

test('a stored Agent welcome this release cannot read is given up on by the drain, which settles its Run', async (context) => {
  const warn = context.mock.method(console, 'warn', () => undefined);
  const info = context.mock.method(console, 'info', () => undefined);
  const db = openStateDb(':memory:');
  try {
    const management = new ManagementStoreLogic(db);
    const welcome = {
      kind: 'agent_created_welcome', creationOperationId: 'operation_welcome', turnJobId: 'turn_welcome',
      presentationRunId: 'run_welcome', agentId: 'agent_support', agentName: 'support',
      requesterMembershipId: 'member_1', surface: 'direct', persona: { name: 'support' },
    };
    const stored = (outboxId: string, destinationJson: string) => db.run(
      `INSERT INTO management_receipt_outbox (
        outbox_id, operation_id, destination_json, receipt_json, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, 1, 1, 1)`,
      outboxId, outboxId, destinationJson, JSON.stringify(welcome),
    );
    stored('welcome_bad', JSON.stringify({ ...WEB_THREAD, wake: { ...WAKE, conversationKind: 'mpim' } }));
    stored('welcome_torn', '{"kind":"thread"');

    const run = { status: 'response_ready', fencingToken: 7 };
    const settled: unknown[] = [];
    const work = {
      getRun: async () => run,
      settleRunWithoutDelivery: async (input: { runId: string; terminalDisposition: string }) => {
        settled.push([input.runId, input.terminalDisposition]);
        run.status = 'settled';
      },
    } as unknown as AgentWelcomeWorkPort;
    let delivered = 0;
    const result = await drainManagementReceiptOutbox({
      management: {
        claimDueOutbox: async (...claim: Parameters<ManagementStoreLogic['claimDueOutbox']>) => management.claimDueOutbox(...claim),
      } as unknown as ManagementStore,
      now: () => 10,
      deliver: async () => { delivered += 1; return { deliveryRef: 'slack:D1:1.000001' }; },
      onTerminalFailure: (record) => failAgentWelcomeDelivery(record, undefined, work),
    });

    assert.deepEqual(result, { delivered: 0, retried: 0, failed: 1 });
    assert.equal(delivered, 0, 'nothing is sent for a receipt that cannot be read');
    assert.deepEqual(settled, [['run_welcome', 'failed']], 'no Run is left waiting on the welcome');
    const lines = warn.mock.calls.map(({ arguments: [line, detail] }) => `${String(line)} ${String(detail)}`);
    for (const outboxId of ['welcome_bad', 'welcome_torn']) {
      assert.equal(lines.filter((line) => line.includes(outboxId) && line.includes('unreadable_record')).length, 1, outboxId);
    }
    const metrics = info.mock.calls.flatMap(({ arguments: [payload] }) =>
      (payload as { event?: string }).event === 'receipt.delivery' ? [(payload as { outcome?: string }).outcome] : []);
    assert.deepEqual(metrics, ['failed', 'failed'], 'each is counted once');
  } finally {
    db.close();
  }
});

// Defect caught: a web thread's receipt whose wake was not queued being posted to Slack with the web id as its channel.
test('a web conversation receipt with no queued wake fails for good and is never handed to Slack', async (context) => {
  context.mock.method(console, 'warn', () => undefined);
  context.mock.method(console, 'info', () => undefined);
  const management = new SqliteManagementStore(':memory:');
  try {
    const pending = { ...RECEIPT, receipt: { kind: 'schedule_action' as const, transition: 'pending' as const } };
    const put = (outboxId: string, destination: ManagementReceiptOutboxRecord['destination']) =>
      management.putOutbox({ ...pending, outboxId, operationId: outboxId, destination });
    await put('web_refused', RECEIPT.destination);
    await put('web_plain', WEB_THREAD);
    await put('web_reaction', { kind: 'reaction', workspaceId: 'T1', channelId: WEB_CHANNEL, messageTs: '1793440000.000100' });
    await put('web_throws', RECEIPT.destination);
    await put('web_queued', RECEIPT.destination);
    await put('slack_refused', { ...WEB_THREAD, channelId: 'D1', wake: { ...WAKE, conversationKind: 'im' } });

    const delivered: string[] = [];
    const gaveUp: string[][] = [];
    const result = await drainManagementReceiptOutbox({
      management,
      now: () => 10,
      wake: async ({ setupOperationId }) => {
        if (setupOperationId === 'web_throws') throw new Error('the state store did not answer');
        return setupOperationId === 'web_queued' ? 'queued' : 'refused';
      },
      deliver: async ({ outboxId }) => { delivered.push(outboxId); return { deliveryRef: 'slack:D1:1.000001' }; },
      onTerminalFailure: async ({ outboxId }, failureCode) => { gaveUp.push([outboxId, failureCode]); },
    });

    assert.deepEqual(delivered, ['slack_refused'], 'only the Slack thread falls back to a post');
    assert.deepEqual(result, { delivered: 2, retried: 1, failed: 3 });
    assert.deepEqual(gaveUp.sort(), [
      ['web_plain', 'web_conversation'], ['web_reaction', 'web_conversation'], ['web_refused', 'web_conversation'],
    ], 'each goes through the terminal handling once');
    const settled = async (outboxId: string) => {
      const row = await management.getOutboxForOperation(outboxId);
      return [row?.status, row?.failureCode, row?.deliveryRef];
    };
    for (const outboxId of ['web_refused', 'web_plain', 'web_reaction']) {
      assert.deepEqual(await settled(outboxId), ['failed', 'web_conversation', undefined], outboxId);
    }
    assert.deepEqual(await settled('web_throws'), ['pending', 'slack_delivery_failed', undefined], 'a wake that failed is tried again');
    assert.deepEqual(await settled('web_queued'), ['delivered', undefined, 'wake:web_queued'], 'a queued wake is the receipt, as before');
  } finally {
    management.close();
  }
});
