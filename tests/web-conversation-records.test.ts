import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileRuntimePlanV2, parseRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { ManagementStoreLogic, SqliteManagementStore } from '../src/management/store.ts';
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
    for (const turn of notDm) assert.throws(() => jobs.enqueue(job(turn)), /web conversation turn is not a DM/);
    assert.deepEqual(jobs.listPending(), []);

    const turn = dm({ channelId: WEB_CHANNEL });
    const { id } = job(turn);
    jobs.enqueue(job(turn));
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
    assert.deepEqual(claimed.map(({ outboxId, status }) => [outboxId, status]), [['receipt_web_1', 'delivering']]);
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
