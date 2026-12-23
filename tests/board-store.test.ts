import { missingMethodError } from './helpers/mixed-build.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BOARD_ASK_TTL_MS, BOARD_LEASE_DEFAULT_SECONDS } from '../src/board/lifecycle.ts';
import { BOARD_SCHEMA } from '../src/board/schema.ts';
import { BoardError, BoardStoreUpdatingError, type BoardErrorCode } from '../src/board/errors.ts';
import { BOARD_LIMITS, BoardStoreLogic, SqliteBoardStore } from '../src/board/store.ts';
import type { BoardActor, BoardExecuteRequest, BoardTaskId, BoardTaskView, CreateBoardTaskInput } from '../src/board/types.ts';
import {
  CfBoardStore,
  FreshTagStateStubs,
  replaySafeStateRpc,
  StateStoreDisconnectedError,
} from '../src/config/cf-state-proxies.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { cancelStatePendingWork } from '../src/state/pending-work.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { inspectStateDbIntegrity, type StateDb } from '../src/state/state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { recordingDb } from './fixtures/state-db/maintenance.ts';

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ORG = 'org_board';
const ALICE: BoardActor = { kind: 'member', membershipId: 'mem_alice', label: 'Alice' };
const ALICE_CODE: BoardActor = { kind: 'external_client', membershipId: 'mem_alice', holderLabel: 'Claude Code', clientId: 'client_cc' };
const BOB: BoardActor = { kind: 'external_client', membershipId: 'mem_bob', holderLabel: 'laptop', clientId: 'client_cc' };
const ONCALL: BoardActor = { kind: 'agent', agentId: 'agent_oncall', label: 'oncall' };
const CHANNEL = { kind: 'channel', workspaceId: 'T_BOARD', channelId: 'C_ENG' } as const;
const THREAD = { workspaceId: 'T_BOARD', channelId: 'C_ENG', threadTs: '1800000000.000100' };

function board(): { logic: BoardStoreLogic; db: StateDb & { close(): void } } {
  const db = openStateDb(':memory:');
  return { logic: new BoardStoreLogic(db), db };
}

let keys = 0;
function key(): string {
  keys += 1;
  return `key_${keys}`;
}

function create(logic: BoardStoreLogic, overrides: Partial<CreateBoardTaskInput> = {}) {
  return logic.createTask({
    organizationId: ORG,
    actor: ONCALL,
    idempotencyKey: key(),
    at: T0,
    scope: CHANNEL,
    sourceVisibility: 'public',
    title: 'Fix the flaky deploy check',
    body: 'The deploy check fails one run in five.',
    ...overrides,
  }).task;
}

function rejectsWith(code: BoardErrorCode, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof BoardError && error.code === code, code);
}

function rows(db: StateDb, sql: string, ...params: (string | number)[]) {
  return db.all(sql, ...params).map((row) => ({ ...row }));
}

test('board DDL is additive only and installs twice without change', () => {
  for (const statement of BOARD_SCHEMA) {
    assert.match(statement.trim(), /^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /, statement.slice(0, 60));
    assert.ok(!statement.includes(';'), 'one statement per exec');
  }
  const { db } = board();
  const before = rows(db, `SELECT name, sql FROM sqlite_master WHERE name LIKE '%board%' ORDER BY name`);
  new BoardStoreLogic(db);
  assert.deepEqual(rows(db, `SELECT name, sql FROM sqlite_master WHERE name LIKE '%board%' ORDER BY name`), before);
  assert.equal(before.filter(({ name }) => String(name).startsWith('board_')).length, 4, 'four tables');
});

test('a warm attach runs no statement, and the store keeps foreign keys with no violations', async () => {
  const { logic, db } = board();
  const parent = create(logic, { slackBinding: THREAD });
  const child = create(logic, { dependsOn: [parent.id] });
  logic.claimTask({ organizationId: ORG, taskId: parent.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  logic.updateTask({ organizationId: ORG, taskId: parent.id, actor: ALICE, idempotencyKey: key(), at: T0, action: 'note', text: 'Looking' });
  assert.deepEqual(inspectStateDbIntegrity(db), { foreignKeysEnabled: true, foreignKeyViolationCount: 0 });

  const attached = recordingDb(attachStateDb(db));
  const warm = new BoardStoreLogic(attached.db);
  assert.deepEqual(attached.statements, [], 'construction on an installed schema issues nothing');
  assert.equal(warm.getTask(ORG, child.id, T0)?.title, child.title);
});

test('a claim is a compare-and-set: a second claimer on another connection loses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-claim-'));
  const first = openStateDb(join(dir, 'state.db'));
  const second = openStateDb(join(dir, 'state.db'));
  try {
    const a = new BoardStoreLogic(first);
    const b = new BoardStoreLogic(second);
    const task = create(a);
    const won = a.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
    assert.equal(won.task.effectiveState, 'claimed');
    rejectsWith('board_task_held', () => b.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0 + 1 }));
    const view = b.getTask(ORG, task.id, T0 + 1)!;
    assert.deepEqual(view.lifecycle.state === 'claimed' && view.lifecycle.claimedBy, ALICE);
    assert.equal(rows(second, `SELECT * FROM board_events WHERE type = 'task.claimed'`).length, 1);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lapsed lease reads as open without a write, and the next claim supersedes it atomically', () => {
  const { logic, db } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, leaseSeconds: 60 });
  const stored = rows(db, 'SELECT * FROM board_tasks');
  const events = rows(db, 'SELECT * FROM board_events');

  const trace = recordingDb(db);
  const reader = new BoardStoreLogic(attachStateDb(trace.db));
  const later = T0 + 61_000;
  const view = reader.getTask(ORG, task.id, later)!;
  assert.equal(view.effectiveState, 'open');
  assert.equal(view.ready, true);
  assert.equal(view.lifecycle.state, 'claimed', 'the stored lifecycle is reported as it is');
  assert.deepEqual(reader.listTasks({ organizationId: ORG, scopes: [CHANNEL], states: ['open'], at: later }).tasks.map(({ id }) => id), [task.id]);
  assert.deepEqual(reader.listTasks({ organizationId: ORG, scopes: [CHANNEL], states: ['claimed'], at: later }).tasks, []);
  assert.ok(trace.statements.every(({ sql }) => /^\s*SELECT/i.test(sql)), 'reads only select');
  assert.deepEqual(rows(db, 'SELECT * FROM board_tasks'), stored, 'the row is unchanged');
  assert.deepEqual(rows(db, 'SELECT * FROM board_events'), events);

  const claimed = logic.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: later }).task;
  assert.deepEqual(claimed.lifecycle.state === 'claimed' && claimed.lifecycle.claimedBy, BOB);
  const after = logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: task.id, afterSeq: Number(events.at(-1)!.seq) });
  assert.deepEqual(after.map(({ type, detail }) => [type, detail?.reason]), [
    ['task.released', 'lease_expired'],
    ['task.claimed', undefined],
  ]);
  rejectsWith('board_task_not_held', () => logic.updateTask({
    organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: later, action: 'progress', text: 'still on it',
  }));
});

test('an unanswered ask lapses after seven days on read only, and a claim then supersedes it', () => {
  const { logic, db } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  const asked = logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + MINUTE, question: 'Which region?' }).task;
  assert.equal(asked.effectiveState, 'needs_input');
  assert.ok(asked.lifecycle.state === 'needs_input');
  assert.equal(asked.lifecycle.expiresAt, T0 + MINUTE + BOARD_ASK_TTL_MS);
  assert.equal(logic.getTask(ORG, task.id, T0 + 2 * DAY)!.effectiveState, 'needs_input', 'the lease is paused while it waits');

  const stored = rows(db, 'SELECT * FROM board_tasks');
  const expired = T0 + MINUTE + BOARD_ASK_TTL_MS;
  assert.equal(logic.getTask(ORG, task.id, expired)!.effectiveState, 'open');
  assert.deepEqual(rows(db, 'SELECT * FROM board_tasks'), stored);
  rejectsWith('board_question_mismatch', () => logic.answerTask({
    organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: expired,
    questionId: asked.lifecycle.state === 'needs_input' ? asked.lifecycle.question.id : '', answer: 'eu-west',
  }));

  const claimed = logic.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: expired }).task;
  assert.equal(claimed.lifecycle.state, 'claimed');
  assert.ok(!('question' in claimed.lifecycle));
  const types = logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: task.id }).map(({ type, detail }) => `${type}${detail?.reason ? `:${detail.reason}` : ''}`);
  assert.deepEqual(types.slice(-2), ['task.released:input_expired', 'task.claimed']);
});

test('an answer resumes the holder with a fresh lease', () => {
  const { logic } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 });
  const asked = logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0, question: 'Which region?' }).task;
  assert.ok(asked.lifecycle.state === 'needs_input');
  const at = T0 + DAY;
  const answered = logic.answerTask({
    organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at, questionId: asked.lifecycle.question.id, answer: 'eu-west',
  }).task;
  assert.ok(answered.lifecycle.state === 'claimed');
  assert.deepEqual(answered.lifecycle.claimedBy, ALICE_CODE, 'the task goes back to its holder, not the answerer');
  assert.equal(answered.lifecycle.leaseExpiresAt, at + BOARD_LEASE_DEFAULT_SECONDS * 1_000);
  assert.deepEqual(logic.listMessages(ORG, task.id).map(({ kind, text }) => [kind, text]), [
    ['claim', undefined], ['question', 'Which region?'], ['answer', 'eu-west'],
  ]);
});

test('holders act on their own claim; a member is one holder across clients', () => {
  const { logic } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0, leaseSeconds: 4 * 60 * 60 });
  rejectsWith('board_task_not_held', () => logic.updateTask({
    organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0, action: 'release',
  }));
  const progressed = logic.updateTask({
    organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + MINUTE, action: 'progress', text: 'Bisecting', percent: 40,
  }).task;
  assert.ok(progressed.lifecycle.state === 'claimed');
  assert.equal(progressed.lifecycle.leaseExpiresAt, T0 + 4 * 60 * MINUTE, 'a holder write never shortens the lease');
  assert.deepEqual(progressed.lifecycle.progress, { text: 'Bisecting', percent: 40, at: T0 + MINUTE });
  const released = logic.updateTask({
    organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 + 2 * MINUTE, action: 'release',
  }).task;
  assert.equal(released.effectiveState, 'open');
  rejectsWith('board_invalid_input', () => logic.claimTask({
    organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0, leaseSeconds: 4 * 60 * 60 + 1,
  }));
});

test('dependencies block a claim until each is done; cancelled or failed ones keep blocking', () => {
  const { logic } = board();
  const build = create(logic, { title: 'Build' });
  const ship = create(logic, { title: 'Ship', dependsOn: [build.id] });
  assert.deepEqual([ship.ready, ship.blockedBy], [false, [build.id]]);
  rejectsWith('board_task_blocked', () => logic.claimTask({ organizationId: ORG, taskId: ship.id, actor: ALICE, idempotencyKey: key(), at: T0 }));

  logic.claimTask({ organizationId: ORG, taskId: build.id, actor: BOB, idempotencyKey: key(), at: T0 });
  logic.completeTask({ organizationId: ORG, taskId: build.id, actor: BOB, idempotencyKey: key(), at: T0 + MINUTE, outcome: 'Built' });
  const unblocked = logic.getTask(ORG, ship.id, T0 + MINUTE)!;
  assert.deepEqual([unblocked.ready, unblocked.blockedBy], [true, []]);
  assert.equal(logic.claimTask({ organizationId: ORG, taskId: ship.id, actor: ALICE, idempotencyKey: key(), at: T0 + MINUTE }).task.effectiveState, 'claimed');

  for (const action of ['cancel', 'fail'] as const) {
    const dependency = create(logic, { title: `To ${action}` });
    const dependant = create(logic, { title: `After ${action}`, dependsOn: [dependency.id] });
    rejectsWith('board_task_not_held', () => logic.updateTask({
      organizationId: ORG, taskId: dependency.id, actor: ALICE, idempotencyKey: key(), at: T0, action,
    }));
    logic.updateTask({ organizationId: ORG, taskId: dependency.id, actor: ALICE, idempotencyKey: key(), at: T0, action, text: 'Not needed', override: true });
    const view = logic.getTask(ORG, dependant.id, T0)!;
    assert.deepEqual([view.ready, view.blockedBy], [false, [dependency.id]], action);
    rejectsWith('board_task_closed', () => logic.claimTask({ organizationId: ORG, taskId: dependency.id, actor: ALICE, idempotencyKey: key(), at: T0 }));
  }

  rejectsWith('board_dependency_invalid', () => create(logic, { dependsOn: ['bt_missing' as BoardTaskId] }));
  const elsewhere = create(logic, { organizationId: 'org_other' });
  rejectsWith('board_dependency_invalid', () => create(logic, { dependsOn: [elsewhere.id] }));
  assert.equal(logic.getTask(ORG, elsewhere.id, T0), undefined, 'another organization\'s task is not found');
});

test('every mutation replays by its idempotency key without writing again', () => {
  const { logic, db } = board();
  const counts = () => ({
    tasks: rows(db, 'SELECT id FROM board_tasks').length,
    messages: rows(db, 'SELECT id FROM board_messages').length,
    events: rows(db, 'SELECT seq FROM board_events').length,
    outbox: rows(db, 'SELECT id, status, revision FROM board_outbox ORDER BY id'),
  });
  const createInput: CreateBoardTaskInput = {
    organizationId: ORG, actor: ONCALL, idempotencyKey: 'create-1', at: T0, scope: CHANNEL,
    sourceVisibility: 'public', title: 'Triage', slackBinding: THREAD,
  };
  const created = logic.createTask(createInput);
  let before = counts();
  const createdAgain = logic.createTask({ ...createInput, at: T0 + 5 });
  assert.equal(createdAgain.replayed, true);
  assert.deepEqual(createdAgain.task, created.task);
  assert.deepEqual(counts(), before);

  const taskId = created.task.id;
  const steps: Array<[string, () => { replayed: boolean }]> = [
    ['claim', () => logic.claimTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'claim-1', at: T0 })],
    ['update', () => logic.updateTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'progress-1', at: T0, action: 'progress', text: 'Half way' })],
    ['ask', () => logic.askTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'ask-1', at: T0, question: 'Which region?' })],
  ];
  for (const [name, run] of steps) {
    const first = run();
    assert.equal(first.replayed, false, name);
    before = counts();
    const again = run();
    assert.equal(again.replayed, true, name);
    assert.deepEqual(again, { ...first, replayed: true }, name);
    assert.deepEqual(counts(), before, `${name} wrote nothing on replay`);
  }
  const waiting = logic.getTask(ORG, taskId, T0)!;
  assert.ok(waiting.lifecycle.state === 'needs_input');
  logic.answerTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: 'answer-1', at: T0, questionId: waiting.lifecycle.question.id, answer: 'eu-west' });
  const completed = logic.completeTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'complete-1', at: T0 + 1, outcome: 'Fixed' });
  before = counts();
  const completedAgain = logic.completeTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'complete-1', at: T0 + 2, outcome: 'Fixed' });
  assert.deepEqual(completedAgain, { ...completed, replayed: true });
  assert.deepEqual(counts(), before);

  rejectsWith('board_idempotency_conflict', () => logic.updateTask({
    organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'claim-1', at: T0, action: 'note', text: 'reused key',
  }));
  rejectsWith('board_task_closed', () => logic.claimTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: 'claim-1', at: T0 }));
  assert.deepEqual(
    rows(db, 'SELECT kind, idempotency_key FROM board_outbox ORDER BY created_at, rowid').map(({ kind, idempotency_key }) => [kind, String(idempotency_key).replace(/^ask:bq_.*/, 'ask:<question>')]),
    [['card', 'card'], ['ask_post', 'ask:<question>'], ['complete_post', 'complete']],
    'one row per host-derived key',
  );
});

test('a bound task has one card row that every visible change re-arms; an unbound task has none', () => {
  const { logic, db } = board();
  const unbound = create(logic);
  logic.claimTask({ organizationId: ORG, taskId: unbound.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  assert.deepEqual(rows(db, 'SELECT * FROM board_outbox'), []);
  assert.equal(logic.nextOutboxDueAt(), undefined);

  const task = create(logic, { slackBinding: THREAD });
  const card = () => rows(db, `SELECT status, revision, next_attempt_at, thread_ts FROM board_outbox WHERE task_id = ? AND idempotency_key = 'card'`, task.id);
  assert.deepEqual(card(), [{ status: 'pending', revision: 1, next_attempt_at: T0, thread_ts: THREAD.threadTs }]);
  assert.equal(logic.nextOutboxDueAt(), T0);
  db.run(`UPDATE board_outbox SET status = 'delivered', settled_at = ? WHERE task_id = ?`, T0, task.id);
  assert.equal(logic.nextOutboxDueAt(), undefined);

  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 10 });
  assert.deepEqual(card(), [{ status: 'pending', revision: 2, next_attempt_at: T0 + 10, thread_ts: THREAD.threadTs }]);
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 20, action: 'note', text: 'quiet' });
  assert.equal(card()[0]!.revision, 2, 'a note is silent');
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 30, action: 'release' });
  assert.equal(card()[0]!.revision, 3);
  assert.equal(rows(db, 'SELECT id FROM board_outbox WHERE task_id = ?', task.id).length, 1);

  rejectsWith('board_invalid_input', () => create(logic, { scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, slackBinding: THREAD }));
  rejectsWith('board_invalid_input', () => create(logic, { slackBinding: { ...THREAD, channelId: 'C_OTHER' } }));
});

test('an ask that Slack never posts returns the task to its holder with a fresh lease, once', () => {
  const { logic, db } = board();
  const task = create(logic, { slackBinding: THREAD });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 });
  logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0, question: 'Which region?' });
  const ask = rows(db, `SELECT id FROM board_outbox WHERE kind = 'ask_post'`)[0]!;
  const at = T0 + 30 * MINUTE;

  const failed = logic.failAskPost({ outboxId: String(ask.id) as never, at, failureCode: 'channel_not_found' });
  assert.equal(failed.replayed, false);
  assert.ok(failed.task.lifecycle.state === 'claimed');
  assert.deepEqual(failed.task.lifecycle.claimedBy, ALICE_CODE);
  assert.equal(failed.task.lifecycle.leaseExpiresAt, at + BOARD_LEASE_DEFAULT_SECONDS * 1_000);
  assert.deepEqual(rows(db, `SELECT status, settled_at FROM board_outbox WHERE id = ?`, String(ask.id)), [{ status: 'failed', settled_at: at }]);
  const last = logic.listMessages(ORG, task.id).at(-1)!;
  assert.deepEqual([last.kind, last.author.kind, last.data?.failureCode], ['system', 'system', 'channel_not_found']);
  assert.equal(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: task.id }).at(-1)!.type, 'task.ask_failed');

  const messages = rows(db, 'SELECT id FROM board_messages').length;
  const again = logic.failAskPost({ outboxId: String(ask.id) as never, at: at + 1, failureCode: 'channel_not_found' });
  assert.equal(again.replayed, true);
  assert.equal(rows(db, 'SELECT id FROM board_messages').length, messages);
  rejectsWith('board_outbox_not_found', () => logic.failAskPost({ outboxId: 'bo_missing' as never, at, failureCode: 'channel_not_found' }));
});

test('retention purges bodies after 30 idle days, prunes old events, and purges again after new activity', () => {
  const { logic, db } = board();
  const old = create(logic, { slackBinding: THREAD, body: 'old body' });
  logic.claimTask({ organizationId: ORG, taskId: old.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  logic.completeTask({ organizationId: ORG, taskId: old.id, actor: ALICE, idempotencyKey: key(), at: T0, outcome: 'Done, see PR' });
  const abandoned = create(logic, { title: 'Abandoned ask' });
  logic.claimTask({ organizationId: ORG, taskId: abandoned.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  logic.askTask({ organizationId: ORG, taskId: abandoned.id, actor: ALICE, idempotencyKey: key(), at: T0, question: 'Is the customer on the EU plan?' });
  const recent = create(logic, { body: 'recent body', at: T0 + 20 * DAY });

  const at = T0 + 31 * DAY;
  assert.deepEqual(logic.purgeExpiredBodies(at), { tasksPurged: 2, eventsPruned: 6 });
  const asked = logic.getTask(ORG, abandoned.id, at)!;
  assert.ok(asked.lifecycle.state === 'needs_input');
  assert.equal(asked.lifecycle.question.text, '', 'the question text goes with the rest');
  assert.ok(!rows(db, 'SELECT question_json FROM board_tasks').some(({ question_json }) => String(question_json).includes('EU plan')));
  const purged = logic.getTask(ORG, old.id, at)!;
  assert.equal(purged.title, old.title, 'the title stays');
  assert.equal(purged.body, undefined);
  assert.ok(purged.lifecycle.state === 'done' && purged.lifecycle.outcome === undefined);
  assert.equal(purged.bodyPurgedAt, at);
  assert.ok(logic.listMessages(ORG, old.id).every((message) => message.text === undefined && message.data === undefined));
  assert.ok(rows(db, 'SELECT payload_json FROM board_outbox WHERE task_id = ?', old.id).every(({ payload_json }) => payload_json === null));
  assert.equal(logic.getTask(ORG, recent.id, at)!.body, 'recent body');
  assert.deepEqual(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL] }).map(({ taskId }) => taskId), [recent.id]);
  assert.deepEqual(logic.purgeExpiredBodies(at), { tasksPurged: 0, eventsPruned: 0 }, 'safe to repeat');

  // Back in use later: its new content is purged after its own idle window.
  const reopened = create(logic, { title: 'Follow-up', at: at + DAY, dependsOn: [old.id] });
  logic.claimTask({ organizationId: ORG, taskId: reopened.id, actor: ALICE, idempotencyKey: key(), at: at + DAY });
  logic.updateTask({ organizationId: ORG, taskId: reopened.id, actor: ALICE, idempotencyKey: key(), at: at + DAY, action: 'note', text: 'new note' });
  assert.deepEqual(logic.purgeExpiredBodies(at + 32 * DAY, 30).tasksPurged, 2, 'the reopened task and the recent one');
  assert.equal(logic.listMessages(ORG, reopened.id).at(-1)!.text, undefined);
});

test('a restore cancels pending board posts through the state store, idempotently', async () => {
  const db = openStateDb(':memory:');
  try {
    const stores = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'board-test' });
    const board = await stores.board();
    assert.equal(await stores.board(), board, 'one store per state store');
    const task = board.createTask({
      organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL,
      sourceVisibility: 'public', title: 'Bound', slackBinding: THREAD,
    }).task;
    board.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
    board.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, outcome: 'Done' });

    const cancelled = await cancelStatePendingWork(stores, T0 + 1);
    assert.equal(cancelled.boardPosts, 2, 'the card and the completion post');
    assert.deepEqual(rows(db, 'SELECT DISTINCT status FROM board_outbox'), [{ status: 'cancelled' }]);
    assert.equal(board.nextOutboxDueAt(), undefined);
    assert.equal((await cancelStatePendingWork(stores, T0 + 2)).boardPosts, 0);
  } finally {
    db.close();
  }
});

test('a restore whose board fails to load cancels nothing else', async () => {
  const touched: string[] = [];
  const stores = {
    board: () => Promise.reject(new Error('board module failed to load')),
    turnJobs: { cancelPendingWork: () => { touched.push('turns'); return { turns: 0, dispatched: [], unreadable: 0 }; } },
    routines: { cancelPendingWork: () => { touched.push('routines'); return { runs: 0, notices: 0, dispatched: [], occurrences: [] }; } },
    management: { cancelPendingReceipts: () => { touched.push('management'); return 0; } },
  } as unknown as Parameters<typeof cancelStatePendingWork>[0];
  await assert.rejects(cancelStatePendingWork(stores, T0), /board module failed to load/);
  assert.deepEqual(touched, []);
});

test('the state store\'s own app stores carry a working board port', async () => {
  const db = openStateDb(':memory:');
  try {
    const app = localGatewayAppStores(buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'board-test' }));
    assert.ok(app.board, 'the cast to AppStores does not hide a missing board');
    const created = app.board.createTask({
      organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0,
      scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private', title: 'Mine',
    });
    assert.ok(created instanceof Promise, 'Promise-shaped, as every public port');
    const { task } = await created;
    assert.equal((await app.board.getTask(ORG, task.id, T0))?.title, 'Mine');
    const page = await app.board.listTasks({ organizationId: ORG, scopes: [{ kind: 'personal', ownerMembershipId: 'mem_alice' }], at: T0 });
    assert.deepEqual(page.tasks.map(({ id }) => id), [task.id]);
    assert.deepEqual((await app.board.listTasks({ organizationId: ORG, scopes: [{ kind: 'personal', ownerMembershipId: 'mem_bob' }], at: T0 })).tasks, []);
  } finally {
    db.close();
  }
});

test('lists page by cursor in update order and require named scopes', () => {
  const { logic } = board();
  const ids = [0, 1, 2].map((offset) => create(logic, { at: T0 + offset }).id);
  const first = logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], limit: 2, at: T0 });
  assert.deepEqual(first.tasks.map(({ id }) => id), [ids[2], ids[1]]);
  assert.ok(first.nextCursor);
  const second = logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], limit: 2, cursor: first.nextCursor, at: T0 });
  assert.deepEqual(second.tasks.map(({ id }) => id), [ids[0]]);
  assert.equal(second.nextCursor, undefined);
  rejectsWith('board_invalid_input', () => logic.listTasks({ organizationId: ORG, scopes: [], at: T0 }));
  rejectsWith('board_invalid_input', () => logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], cursor: 'nope', at: T0 }));
});

test('the Node store answers through its async facade', async () => {
  const store = new SqliteBoardStore(':memory:');
  try {
    const { task } = await store.createTask({
      organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Async',
    });
    assert.equal((await store.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 })).task.effectiveState, 'claimed');
    await assert.rejects(store.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0 }), BoardError);
  } finally {
    store.close();
  }
});

test('idempotency keys belong to their caller: the same key from two principals never collides', () => {
  const { logic, db } = board();
  const shared = 'k';
  const alices = logic.createTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: shared, at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Alice\'s',
  });
  const bobs = logic.createTask({
    organizationId: ORG, actor: BOB, idempotencyKey: shared, at: T0,
    scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_bob' }, sourceVisibility: 'private', title: 'Bob\'s',
  });
  assert.deepEqual([alices.replayed, bobs.replayed], [false, false]);
  assert.notEqual(alices.task.id, bobs.task.id);
  const again = logic.createTask({
    organizationId: ORG, actor: ALICE_CODE, idempotencyKey: shared, at: T0 + 1, scope: CHANNEL, sourceVisibility: 'public', title: 'Alice\'s',
  });
  assert.deepEqual([again.replayed, again.task.id], [true, alices.task.id], 'one member across clients');

  const taskId = alices.task.id;
  logic.claimTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: shared, at: T0 });
  rejectsWith('board_idempotency_conflict', () => logic.updateTask({
    organizationId: ORG, taskId, actor: ALICE, idempotencyKey: shared, at: T0, action: 'release',
  }));
  logic.updateTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: 'release', at: T0, action: 'release' });
  const bobClaim = logic.claimTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: shared, at: T0 + 1 });
  assert.equal(bobClaim.replayed, false);
  assert.deepEqual(bobClaim.task.lifecycle.state === 'claimed' && bobClaim.task.lifecycle.claimedBy, BOB);
  const stored = rows(db, 'SELECT idempotency_key FROM board_messages WHERE task_id = ? AND kind = ?', taskId, 'claim').map(({ idempotency_key }) => idempotency_key);
  assert.equal(new Set(stored).size, 2);
  assert.ok(stored.every((value) => String(value).endsWith(':k') && String(value) !== 'k'));
});

test('a replayed claim refuses once the caller no longer holds the task', () => {
  const { logic } = board();
  const task = create(logic);
  const claim = { organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: 'claim-k', at: T0, leaseSeconds: 60 };
  logic.claimTask(claim);
  assert.equal(logic.claimTask({ ...claim, at: T0 + 1 }).replayed, true, 'still held: a plain replay');
  rejectsWith('board_task_not_held', () => logic.claimTask({ ...claim, at: T0 + 61_000 }));

  logic.claimTask({ ...claim, idempotencyKey: 'claim-k2', at: T0 + 61_000 });
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 62_000, action: 'release' });
  rejectsWith('board_task_not_held', () => logic.claimTask({ ...claim, idempotencyKey: 'claim-k2', at: T0 + 62_000 }));
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0 + 63_000 });
  rejectsWith('board_task_not_held', () => logic.claimTask({ ...claim, idempotencyKey: 'claim-k2', at: T0 + 64_000 }));
  assert.equal(logic.getTask(ORG, task.id, T0 + 64_000)!.effectiveState, 'claimed');
});

test('every way out of needs_input cancels the pending ask post in the same write', () => {
  const exits: Array<[string, (logic: BoardStoreLogic, taskId: BoardTaskId, questionId: string, at: number) => unknown]> = [
    ['release', (logic, taskId, _, at) => logic.updateTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: key(), at, action: 'release' })],
    ['complete', (logic, taskId, _, at) => logic.completeTask({ organizationId: ORG, taskId, actor: ALICE, idempotencyKey: key(), at, outcome: 'Resolved it myself' })],
    ['cancel', (logic, taskId, _, at) => logic.updateTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: key(), at, action: 'cancel', override: true })],
    ['fail', (logic, taskId, _, at) => logic.updateTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: key(), at, action: 'fail', override: true })],
    ['answer', (logic, taskId, questionId, at) => logic.answerTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: key(), at, questionId, answer: 'eu-west' })],
    ['superseding claim', (logic, taskId, _, at) => logic.claimTask({ organizationId: ORG, taskId, actor: BOB, idempotencyKey: key(), at: at + BOARD_ASK_TTL_MS })],
  ];
  for (const [name, exit] of exits) {
    const { logic, db } = board();
    const task = create(logic, { slackBinding: THREAD });
    logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
    const asked: BoardTaskView = logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, question: 'Which region?' }).task;
    assert.ok(asked.lifecycle.state === 'needs_input');
    exit(logic, task.id, asked.lifecycle.question.id, T0 + MINUTE);
    assert.deepEqual(rows(db, `SELECT status FROM board_outbox WHERE kind = 'ask_post'`), [{ status: 'cancelled' }], name);
    assert.notEqual(logic.getTask(ORG, task.id, T0 + MINUTE + BOARD_ASK_TTL_MS)!.lifecycle.state, 'needs_input', name);
  }
});

test('override cancel and fail say so in their event; a holder\'s own do not', () => {
  const { logic } = board();
  for (const action of ['cancel', 'fail'] as const) {
    const overridden = create(logic);
    logic.updateTask({ organizationId: ORG, taskId: overridden.id, actor: ALICE, idempotencyKey: key(), at: T0, action, override: true });
    assert.deepEqual(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: overridden.id }).at(-1)!.detail, { override: true }, action);
    const held = create(logic);
    logic.claimTask({ organizationId: ORG, taskId: held.id, actor: ALICE, idempotencyKey: key(), at: T0 });
    logic.updateTask({ organizationId: ORG, taskId: held.id, actor: ALICE, idempotencyKey: key(), at: T0, action });
    assert.equal(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: held.id }).at(-1)!.detail, undefined, action);
  }
});

test('a restore returns a task whose question never reached Slack to its holder, and a late failure is a no-op', () => {
  const { logic, db } = board();
  const task = create(logic, { slackBinding: THREAD });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 });
  logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0, question: 'Which region?' });
  const ask = rows(db, `SELECT id FROM board_outbox WHERE kind = 'ask_post'`)[0]!;
  const at = T0 + DAY;

  assert.equal(logic.cancelPendingOutbox(at), 2, 'the card and the ask');
  const back = logic.getTask(ORG, task.id, at)!;
  assert.ok(back.lifecycle.state === 'claimed');
  assert.deepEqual(back.lifecycle.claimedBy, ALICE_CODE);
  assert.equal(back.lifecycle.leaseExpiresAt, at + BOARD_LEASE_DEFAULT_SECONDS * 1_000);
  const last = logic.listMessages(ORG, task.id).at(-1)!;
  assert.deepEqual([last.kind, last.data?.failureCode], ['system', 'restore_cancelled']);
  assert.equal(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: task.id }).at(-1)!.type, 'task.ask_failed');
  assert.equal(logic.nextOutboxDueAt(), undefined, 'nothing re-armed after the restore');

  const before = rows(db, 'SELECT * FROM board_tasks');
  assert.equal(logic.failAskPost({ outboxId: String(ask.id) as never, at: at + 1, failureCode: 'channel_not_found' }).replayed, true);
  assert.deepEqual(rows(db, 'SELECT * FROM board_tasks'), before);
  assert.equal(logic.cancelPendingOutbox(at + 2), 0);
});

test('retention clears labels and idempotency keys, and purges content written in the purge\'s own millisecond', () => {
  const { logic, db } = board();
  const task = create(logic, { labels: { customer: 'Acme' }, slackBinding: THREAD });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, leaseSeconds: 60 });
  const at = T0 + 31 * DAY;
  assert.equal(logic.purgeExpiredBodies(at).tasksPurged, 1);
  assert.deepEqual(rows(db, 'SELECT labels_json, idempotency_key FROM board_tasks'), [{ labels_json: '{}', idempotency_key: null }]);
  assert.deepEqual(rows(db, 'SELECT DISTINCT idempotency_key FROM board_messages'), [{ idempotency_key: null }]);
  assert.deepEqual(logic.getTask(ORG, task.id, at)!.labels, {});

  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at });
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at, action: 'note', text: 'Written in the purge millisecond' });
  assert.equal(logic.getTask(ORG, task.id, at)!.bodyPurgedAt, null, 'a write clears the mark');
  assert.equal(logic.purgeExpiredBodies(at + 30 * DAY).tasksPurged, 1);
  assert.equal(logic.listMessages(ORG, task.id).at(-1)!.text, undefined);
});

test('the retention sweep reads by index, with no full scan or sort', () => {
  const { logic, db } = board();
  create(logic);
  const trace = recordingDb(db);
  new BoardStoreLogic(attachStateDb(trace.db)).purgeExpiredBodies(T0 + 31 * DAY);
  const sweeps = trace.statements.filter(({ sql }) => /FROM board_tasks\s+WHERE body_purged_at|DELETE FROM board_events/.test(sql));
  assert.equal(sweeps.length, 2);
  for (const { sql, params } of sweeps) {
    const plan = db.all(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => String(row.detail));
    assert.ok(plan.length > 0);
    for (const step of plan) {
      assert.doesNotMatch(step, /^SCAN board_|TEMP B-TREE/, `${step} in ${sql}`);
    }
  }
});

test('lists bind a few parameters at the 40-scope limit and never show another member\'s personal events', () => {
  const { logic } = board();
  const mine = create(logic, { actor: ALICE, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private' });
  const theirs = create(logic, { actor: BOB, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_bob' }, sourceVisibility: 'private' });
  const shared = create(logic, { at: T0 + 1 });
  const alice = [{ kind: 'personal', ownerMembershipId: 'mem_alice' }, CHANNEL] as const;
  assert.deepEqual(new Set(logic.listEvents({ organizationId: ORG, scopes: alice }).map(({ taskId }) => taskId)), new Set([mine.id, shared.id]));
  assert.deepEqual(logic.listEvents({ organizationId: ORG, scopes: [{ kind: 'personal', ownerMembershipId: 'mem_bob' }] }).map(({ taskId }) => taskId), [theirs.id]);
  assert.deepEqual(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: theirs.id }), []);
  rejectsWith('board_invalid_input', () => logic.listEvents({ organizationId: ORG, scopes: [] }));

  const decoys = Array.from({ length: 38 }, (_, index) => ({ kind: 'channel', workspaceId: 'T_BOARD', channelId: `C_${index}` }) as const);
  const scopes = [...decoys, ...alice];
  assert.equal(scopes.length, 40);
  rejectsWith('board_invalid_input', () => logic.listTasks({ organizationId: ORG, scopes: [...scopes, CHANNEL], at: T0 }));
  const trace = recordingDb(logicDb(logic));
  const reader = new BoardStoreLogic(attachStateDb(trace.db));
  const first = reader.listTasks({ organizationId: ORG, scopes, states: ['open', 'claimed', 'needs_input', 'done', 'cancelled', 'failed'], limit: 1, at: T0 + 1 });
  assert.deepEqual(first.tasks.map(({ id }) => id), [shared.id]);
  const second = reader.listTasks({ organizationId: ORG, scopes, states: ['open', 'claimed', 'needs_input', 'done', 'cancelled', 'failed'], limit: 5, cursor: first.nextCursor!, at: T0 + 1 });
  assert.deepEqual(new Set(second.tasks.map(({ id }) => id)), new Set([mine.id]));
  assert.equal(reader.listEvents({ organizationId: ORG, scopes, taskId: shared.id, afterSeq: 0, limit: 10 }).length, 1);
  const lists = trace.statements.filter(({ sql }) => /FROM board_(tasks|events) WHERE organization_id/.test(sql));
  assert.equal(lists.length, 3);
  for (const { params } of lists) assert.ok(params.length <= 10, `${params.length} parameters`);
});

// ── Claim the next task (PR 2) ─────────────────────────────────────────────

function count(db: StateDb, table: string): number {
  return Number(db.get(`SELECT COUNT(*) AS count FROM ${table}`)!.count);
}

test('claim_next_task claims the oldest ready task in its scopes that matches, and writes nothing when none does', () => {
  const { logic, db } = board();
  const ci = create(logic, { labels: { area: 'ci' }, at: T0 });
  const blocked = create(logic, { labels: { area: 'ci' }, dependsOn: [ci.id], at: T0 + 1 });
  const web = create(logic, { labels: { area: 'web' }, assignee: { kind: 'agent', agentId: 'agent_oncall' }, at: T0 + 2 });
  create(logic, { actor: BOB, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_bob' }, sourceVisibility: 'private', at: T0 - 1 });
  const next = (actor: BoardActor, at: number, filter: { labels?: Record<string, string>; assignee?: { kind: 'agent'; agentId: string } } = {}) =>
    logic.claimNextTask({ organizationId: ORG, actor, idempotencyKey: key(), at, scopes: [CHANNEL], leaseSeconds: 60, ...filter });

  assert.equal(next(ALICE, T0 + 10, { labels: { area: 'ci' } })!.task.id, ci.id, 'oldest first; another member\'s personal task is outside the scopes');
  const before = [count(db, 'board_messages'), count(db, 'board_events'), count(db, 'board_outbox')];
  assert.equal(next(ALICE, T0 + 20, { labels: { area: 'ci' } }), undefined, 'the dependant waits');
  assert.deepEqual([count(db, 'board_messages'), count(db, 'board_events'), count(db, 'board_outbox')], before);
  assert.equal(next(BOB, T0 + 30, { assignee: { kind: 'agent', agentId: 'agent_oncall' } })!.task.id, web.id);

  const lapsed = next(BOB, T0 + 10 + 61 * 1_000, { labels: { area: 'ci' } })!;
  assert.equal(lapsed.task.id, ci.id, 'a lapsed hold is free again');
  assert.deepEqual(logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: ci.id }).map(({ type }) => type),
    ['task.created', 'task.claimed', 'task.released', 'task.claimed']);
  logic.completeTask({ organizationId: ORG, actor: BOB, idempotencyKey: key(), at: T0 + 100_000, taskId: ci.id });
  assert.equal(next(ALICE, T0 + 100_001)!.task.id, blocked.id);
  rejectsWith('board_invalid_input', () => logic.claimNextTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes: [] }));
});

test('a claim_next_task retry returns its task while the caller holds it, and refuses once it does not', () => {
  const { logic } = board();
  const task = create(logic);
  const again = create(logic, { at: T0 + 1 });
  const claim = { organizationId: ORG, actor: ALICE, idempotencyKey: 'next-1', at: T0 + 5, scopes: [CHANNEL] };
  assert.equal(logic.claimNextTask(claim)!.replayed, false);
  const replay = logic.claimNextTask({ ...claim, at: T0 + 6 })!;
  assert.deepEqual([replay.task.id, replay.replayed], [task.id, true]);
  assert.equal(logic.claimNextTask({ ...claim, actor: ALICE_CODE, at: T0 + 7 })!.task.id, task.id, 'the same member from another client');
  assert.equal(logic.claimNextTask({ ...claim, actor: BOB, at: T0 + 8 })!.task.id, again.id, 'a key is its caller\'s own');
  logic.updateTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 9, taskId: task.id, action: 'release' });
  rejectsWith('board_task_not_held', () => logic.claimNextTask({ ...claim, at: T0 + 10 }));
  logic.claimTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 11, taskId: task.id });
  logic.updateTask({ organizationId: ORG, actor: ALICE, idempotencyKey: 'note-1', at: T0 + 12, taskId: task.id, action: 'note', text: 'n' });
  rejectsWith('board_idempotency_conflict', () => logic.claimNextTask({ ...claim, idempotencyKey: 'note-1', at: T0 + 13 }));
});

test('replaying a claim on a task closed since says it is closed', () => {
  const { logic } = board();
  const task = create(logic);
  const claim = { organizationId: ORG, actor: ALICE, idempotencyKey: 'claim-1', at: T0, taskId: task.id };
  logic.claimTask(claim);
  logic.completeTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 1, taskId: task.id });
  rejectsWith('board_task_closed', () => logic.claimTask({ ...claim, at: T0 + 2 }));
  rejectsWith('board_task_closed', () => logic.claimNextTask({ ...claim, scopes: [CHANNEL], at: T0 + 2 }));
});

test('claim_next_task binds a few parameters at the 40-scope limit with every filter', () => {
  const { logic } = board();
  const task = create(logic, { labels: { area: 'ci', team: 'infra' }, assignee: { kind: 'member', membershipId: 'mem_alice' } });
  const decoys = Array.from({ length: 39 }, (_, index) => ({ kind: 'channel', workspaceId: 'T_BOARD', channelId: `C_${index}` }) as const);
  const trace = recordingDb(logicDb(logic));
  const claimer = new BoardStoreLogic(attachStateDb(trace.db));
  const claimed = claimer.claimNextTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes: [...decoys, CHANNEL], leaseSeconds: 600,
    assignee: { kind: 'member', membershipId: 'mem_alice' }, labels: { area: 'ci', team: 'infra' },
  });
  assert.equal(claimed!.task.id, task.id);
  const selects = trace.statements.filter(({ sql }) => /^SELECT (m\.task_id AS )?id FROM board_(tasks|messages)/.test(sql.trim()));
  assert.equal(selects.length, 2, 'the key\'s earlier claim, then the next ready task');
  for (const { params } of selects) assert.ok(params.length <= 15, `${params.length} parameters`);
  for (const { params } of trace.statements) assert.ok(params.length < 100);
  rejectsWith('board_invalid_input', () => logic.claimNextTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes: [...decoys, CHANNEL, CHANNEL],
  }));
});

test('an override release frees someone else\'s live hold and says so; with no hold there is nothing to release', () => {
  const { logic } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, actor: BOB, idempotencyKey: key(), at: T0, taskId: task.id });
  const release = { organizationId: ORG, actor: ALICE, at: T0 + 1, taskId: task.id, action: 'release' } as const;
  rejectsWith('board_task_not_held', () => logic.updateTask({ ...release, idempotencyKey: key() }));
  assert.equal(logic.updateTask({ ...release, idempotencyKey: key(), override: true }).task.effectiveState, 'open');
  const released = logic.listEvents({ organizationId: ORG, scopes: [CHANNEL], taskId: task.id }).at(-1)!;
  assert.deepEqual([released.type, released.detail], ['task.released', { override: true }]);
  rejectsWith('board_task_not_held', () => logic.updateTask({ ...release, idempotencyKey: key(), override: true, at: T0 + 2 }));
});

test('messages carry their place in the timeline; afterSeq reads what follows, and a write keeps the caller\'s data', () => {
  const { logic } = board();
  const task = create(logic);
  logic.claimTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, taskId: task.id });
  // Written later but stamped earlier: write order, not the clock, places it.
  logic.updateTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 - 5, taskId: task.id, action: 'progress', text: 'Half', percent: 50,
    data: { branch: 'fix/ci', percent: 1 },
  });
  logic.completeTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 1, taskId: task.id, outcome: 'Done', data: { pr: 7 } });
  const all = logic.listMessages(ORG, task.id);
  assert.deepEqual(all.map(({ seq, kind }) => [seq, kind]), [[1, 'claim'], [2, 'progress'], [3, 'outcome']]);
  assert.deepEqual(all[1]!.data, { branch: 'fix/ci', percent: 50 }, 'the store\'s own fields win');
  assert.deepEqual(all[2]!.data, { pr: 7 });
  assert.deepEqual(logic.listMessages(ORG, task.id, 1).map(({ seq }) => seq), [3], 'the newest, without afterSeq');
  assert.deepEqual(logic.listMessages(ORG, task.id, 1, 1).map(({ seq }) => seq), [2]);
  assert.deepEqual(logic.listMessages(ORG, task.id, undefined, 3), []);
  rejectsWith('board_invalid_input', () => logic.listMessages(ORG, task.id, undefined, -1));
  rejectsWith('board_invalid_input', () => logic.updateTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, taskId: task.id, action: 'note', text: 'x', data: { big: 'x'.repeat(9_000) },
  }));
});

test('lists filter by assignee and by every label named', () => {
  const { logic } = board();
  const mine = create(logic, { assignee: { kind: 'member', membershipId: 'mem_alice' }, labels: { area: 'ci', team: 'infra' } });
  const agents = create(logic, { assignee: { kind: 'agent', agentId: 'agent_oncall' }, labels: { area: 'ci' }, at: T0 + 1 });
  const nobody = create(logic, { at: T0 + 2 });
  const ids = (filter: Parameters<BoardStoreLogic['listTasks']>[0] extends infer I ? Partial<I> : never) =>
    logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], at: T0 + 3, ...filter }).tasks.map(({ id }) => id);
  assert.deepEqual(ids({ assignee: { kind: 'member', membershipId: 'mem_alice' } }), [mine.id]);
  assert.deepEqual(ids({ assignee: { kind: 'unassigned' } }), [nobody.id]);
  assert.deepEqual(ids({ labels: { area: 'ci' } }), [agents.id, mine.id]);
  assert.deepEqual(ids({ labels: { area: 'ci', team: 'infra' } }), [mine.id]);
  assert.deepEqual(ids({ labels: { area: 'web' } }), []);
});

// ── The Cloudflare proxy ──────────────────────────────────────────────────

/** A stub whose `boardExecute` answers as TagStateStore.call does, over a real store. */
function envelopeStub(logic: BoardStoreLogic, before?: (request: BoardExecuteRequest) => void): TagStateRpc {
  return {
    async boardExecute(request: BoardExecuteRequest) {
      before?.(request);
      try {
        return { ok: true, value: logic.execute(structuredClone(request)) };
      } catch (error) {
        if (!(error instanceof BoardError)) throw error;
        return { ok: false, error: { code: 'board', message: error.message, details: { ...error.details, boardCode: error.code } } };
      }
    },
  } as unknown as TagStateRpc;
}

test('read kinds replay after a disconnect and mutation kinds never do', () => {
  for (const kind of ['get_task', 'list_tasks', 'list_messages', 'list_events', 'get_next_outbox_due_at', 'list_due_outbox']) {
    assert.equal(replaySafeStateRpc('boardExecute', kind), true, kind);
  }
  for (const kind of ['create_task', 'claim_task', 'claim_next_task', 'update_task', 'ask_task', 'answer_task', 'complete_task', 'fail_ask_post', 'cancel_pending_outbox', 'purge_expired_bodies', 'record_outbox_delivery', 'record_outbox_retry']) {
    assert.equal(replaySafeStateRpc('boardExecute', kind), false, kind);
  }
});

test('the proxy carries board errors across the envelope as the same typed error', async () => {
  const { logic } = board();
  const store = new CfBoardStore(envelopeStub(logic));
  const { task } = await store.createTask({
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Proxied',
  });
  await store.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  const error = await store.claimTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof BoardError);
  assert.equal(error.code, 'board_task_held');
  assert.equal(await store.getTask(ORG, 'bt_missing' as BoardTaskId, T0), undefined);
  assert.equal(await store.nextOutboxDueAt(), undefined);

  // A cap's kind crosses the envelope too, so the MCP refusal can say which cap it hit.
  const capped = new CfBoardStore(envelopeStub(new BoardStoreLogic(openStateDb(':memory:'), { limits: { messagesPerTask: 1 } })));
  const full = (await capped.createTask({
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Full',
  })).task;
  await capped.claimTask({ organizationId: ORG, taskId: full.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  const atCap = await capped.updateTask({ organizationId: ORG, taskId: full.id, actor: ALICE, idempotencyKey: key(), at: T0, action: 'note', text: 'n' })
    .catch((caught: unknown) => caught);
  assert.ok(atCap instanceof BoardError);
  assert.equal(atCap.code, 'board_limit_exceeded');
  assert.equal(atCap.details.limit, 'messages');
});

test('a store on older code refuses as updating; a dropped or rejected call fails as disconnected', async () => {
  const { logic } = board();
  const input = {
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Fallback',
  } as const;
  const failing = (error: Error): TagStateRpc => ({ boardExecute: () => Promise.reject(error) }) as unknown as TagStateRpc;

  const missing = new CfBoardStore(failing(missingMethodError('boardExecute')));
  await assert.rejects(missing.createTask(input), BoardStoreUpdatingError);
  await assert.rejects(missing.getTask(ORG, 'bt_x' as BoardTaskId, T0), BoardStoreUpdatingError);
  await assert.rejects(new CfBoardStore(failing(new Error('Durable Object reset because its code was updated.'))).createTask(input), StateStoreDisconnectedError);
  await assert.rejects(new CfBoardStore(failing(new Error('Internal error in RPC'))).createTask(input), StateStoreDisconnectedError);

  // Over fresh stubs a dropped read is sent again; a dropped write is not.
  let drops = 1;
  const sent: string[] = [];
  const flaky = new FreshTagStateStubs(() => envelopeStub(logic, (request) => {
    sent.push(request.kind);
    if (drops > 0) {
      drops -= 1;
      throw new Error('Durable Object reset because its code was updated.');
    }
  }));
  const store = new CfBoardStore(flaky);
  assert.equal(await store.getTask(ORG, 'bt_x' as BoardTaskId, T0), undefined);
  assert.deepEqual(sent, ['get_task', 'get_task']);
  drops = 1;
  await assert.rejects(store.createTask(input), StateStoreDisconnectedError);
  assert.deepEqual(sent.slice(2), ['create_task']);
  assert.equal(rows(logicDb(logic), 'SELECT id FROM board_tasks').length, 0);
});

test('a kind the store does not know refuses as updating through the proxy, having run nothing', async () => {
  const { logic, db } = board();
  rejectsWith('board_unknown_operation', () => logic.execute({ kind: 'reopen_task' } as unknown as BoardExecuteRequest));
  const store = new CfBoardStore(envelopeStub(logic));
  const execute = (store as unknown as { execute(request: unknown): Promise<unknown> }).execute.bind(store);
  await assert.rejects(execute({ kind: 'reopen_task', organizationId: ORG }), BoardStoreUpdatingError);
  assert.deepEqual(rows(db, 'SELECT id FROM board_tasks'), []);
});

function logicDb(logic: BoardStoreLogic): StateDb {
  return (logic as unknown as { db: StateDb }).db;
}

test('the proxy claims the next task, and answers undefined when none is ready', async () => {
  const { logic } = board();
  const store = new CfBoardStore(envelopeStub(logic));
  const claim = { organizationId: ORG, actor: ALICE, at: T0, scopes: [CHANNEL] };
  assert.equal(await store.claimNextTask({ ...claim, idempotencyKey: key() }), undefined);
  const task = create(logic);
  assert.equal((await store.claimNextTask({ ...claim, idempotencyKey: key() }))!.task.id, task.id);
  assert.deepEqual((await store.listMessages(ORG, task.id, 5, 0)).map(({ seq }) => seq), [1]);
});

test('claim_next_task takes only a personal task or one created public, and never writes to one it skips (M1)', () => {
  const { logic, db } = board();
  for (const sourceVisibility of ['unknown', 'private'] as const) create(logic, { sourceVisibility, at: T0 - 10 });
  const before = [count(db, 'board_messages'), count(db, 'board_events')];
  assert.equal(logic.claimNextTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes: [CHANNEL] }), undefined);
  assert.deepEqual([count(db, 'board_messages'), count(db, 'board_events')], before, 'nothing written');
  const shown = create(logic, { at: T0 - 5 });
  const personal = create(logic, {
    scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private', at: T0 - 1,
  });
  const scopes = [CHANNEL, { kind: 'personal', ownerMembershipId: 'mem_alice' } as const];
  assert.equal(logic.claimNextTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes })!.task.id, shown.id);
  assert.equal(logic.claimNextTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scopes })!.task.id, personal.id,
    'a personal task is private by nature, and its owner claims it');
});

test('claim_next_task without an assignee takes an unassigned task or the actor\'s own, never someone else\'s (S4)', () => {
  const { logic } = board();
  const bobs = create(logic, { assignee: { kind: 'member', membershipId: 'mem_bob' }, at: T0 - 3 });
  create(logic, { assignee: { kind: 'agent', agentId: 'agent_oncall' }, at: T0 - 2 });
  const alices = create(logic, { assignee: { kind: 'member', membershipId: 'mem_alice' }, at: T0 - 1 });
  const free = create(logic, { at: T0 });
  const next = (actor: BoardActor) => logic.claimNextTask({ organizationId: ORG, actor, idempotencyKey: key(), at: T0 + 1, scopes: [CHANNEL] })?.task.id;
  assert.equal(next(ALICE_CODE), alices.id, 'her own, from any client, before the newer unassigned one');
  assert.equal(next(ALICE), free.id);
  assert.equal(next(ALICE), undefined, 'Bob\'s and the Agent\'s wait for them');
  assert.equal(next(BOB), bobs.id);
  assert.equal(logic.claimNextTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 1, scopes: [CHANNEL], assignee: { kind: 'agent', agentId: 'agent_oncall' },
  })!.task.assignee.kind, 'agent', 'an explicit assignee filter still names anyone');
});

test('lists read ready tasks and only public sources in SQL, so a page is never empty ahead of them (S2)', () => {
  const { logic } = board();
  const blocker = create(logic, { at: T0 });
  const ready = create(logic, { at: T0 + 1 });
  for (let at = T0 + 2; at < T0 + 6; at += 1) create(logic, { dependsOn: [blocker.id], at });
  create(logic, { sourceVisibility: 'unknown', at: T0 + 10 });
  logic.claimTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 11, taskId: blocker.id });
  const page = logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], ready: true, publicChannelOnly: true, limit: 2, at: T0 + 20 });
  assert.deepEqual(page.tasks.map(({ id }) => id), [ready.id]);
  assert.equal(page.nextCursor, undefined);
  const lapsed = logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], ready: true, publicChannelOnly: true, at: T0 + 11 + DAY });
  assert.deepEqual(lapsed.tasks.map(({ id }) => id).sort(), [blocker.id, ready.id].sort(), 'a lapsed hold reads ready, as the view says');
  assert.equal(logic.listTasks({ organizationId: ORG, scopes: [CHANNEL], at: T0 + 20 }).tasks.length, 7, 'without the flags, every task');
});

test('a claim_next_task retry finds its key\'s claim by the messages\' idempotency index (S6)', () => {
  const { logic } = board();
  for (let at = T0; at < T0 + 5; at += 1) create(logic, { at });
  const trace = recordingDb(logicDb(logic));
  const claimer = new BoardStoreLogic(attachStateDb(trace.db));
  claimer.claimNextTask({ organizationId: ORG, actor: ALICE, idempotencyKey: 'replay-plan', at: T0 + 10, scopes: [CHANNEL] });
  const replay = trace.statements.find(({ sql }) => sql.trim().startsWith('SELECT m.task_id AS id FROM board_messages'))!;
  const plan = logicDb(logic).all(`EXPLAIN QUERY PLAN ${replay.sql}`, ...replay.params).map(({ detail }) => String(detail));
  assert.ok(plan.some((detail) => /SEARCH m USING INDEX idx_board_messages_idempotency/.test(detail)), plan.join(' | '));
  assert.ok(!plan.some((detail) => /^SCAN/.test(detail)), plan.join(' | '));
});

test('the store caps open tasks per organization and per scope, and messages per task (S8)', () => {
  assert.deepEqual(BOARD_LIMITS, { openTasksPerOrganization: 2_000, openTasksPerScope: 500, messagesPerTask: 1_000 });
  const logic = new BoardStoreLogic(openStateDb(':memory:'), { limits: { openTasksPerOrganization: 4, openTasksPerScope: 2, messagesPerTask: 3 } });
  const first = create(logic);
  create(logic);
  rejectsWith('board_limit_exceeded', () => create(logic));
  const ops = { kind: 'channel', workspaceId: 'T_BOARD', channelId: 'C_OPS' } as const;
  create(logic, { scope: ops });
  logic.claimTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, taskId: first.id });
  logic.completeTask({ organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0 + 1, taskId: first.id });
  create(logic, { at: T0 + 2 });
  create(logic, { scope: ops, at: T0 + 3 });
  rejectsWith('board_limit_exceeded', () => create(logic, { scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private' }));
  assert.equal(create(logic, { organizationId: 'org_other' }).organizationId, 'org_other', 'each organization counts its own');

  const task = create(logic, { organizationId: 'org_notes' });
  const note = (idempotencyKey: string) => logic.updateTask({ organizationId: 'org_notes', actor: ALICE, idempotencyKey, at: T0 + 5, taskId: task.id, action: 'note', text: 'n' });
  logic.claimTask({ organizationId: 'org_notes', actor: ALICE, idempotencyKey: key(), at: T0 + 4, taskId: task.id });
  note('note-a');
  note('note-b');
  rejectsWith('board_limit_exceeded', () => note('note-c'));
  assert.equal(note('note-b').replayed, true, 'a retry of a write already made still answers');
});

test('a task at its message cap refuses more work but still closes, hands back, and takes its answer (S8)', () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'), { limits: { openTasksPerOrganization: 10, openTasksPerScope: 2, messagesPerTask: 3 } });
  const OWNER: BoardActor = { kind: 'member', membershipId: 'mem_owner', label: 'Owner' };
  const base = (taskId: BoardTaskId, actor: BoardActor = ALICE) => ({ organizationId: ORG, taskId, actor, idempotencyKey: key(), at: T0 });
  const note = (taskId: BoardTaskId) => logic.updateTask({ ...base(taskId), action: 'note', text: 'n' });
  const fill = (taskId: BoardTaskId) => {
    logic.claimTask(base(taskId));
    note(taskId);
    note(taskId);
  };
  const refusedAtCap = (fn: () => unknown) => assert.throws(fn, (error: unknown) =>
    error instanceof BoardError && error.code === 'board_limit_exceeded' && error.details.limit === 'messages');

  const done = create(logic);
  const handedBack = create(logic);
  rejectsWith('board_limit_exceeded', () => create(logic));
  fill(done.id);
  refusedAtCap(() => note(done.id));
  refusedAtCap(() => logic.updateTask({ ...base(done.id), action: 'progress', text: 'p' }));
  refusedAtCap(() => logic.askTask({ ...base(done.id), question: 'Which region?' }));
  assert.equal(logic.completeTask(base(done.id)).task.lifecycle.state, 'done', 'the holder completes it');
  const failed = create(logic);

  logic.claimTask(base(handedBack.id));
  note(handedBack.id);
  const asked = logic.askTask({ ...base(handedBack.id), question: 'Which region?' }).task;
  assert.ok(asked.lifecycle.state === 'needs_input');
  const answered = logic.answerTask({ ...base(handedBack.id, BOB), questionId: asked.lifecycle.question.id, answer: 'eu-west' }).task;
  assert.equal(answered.lifecycle.state, 'claimed', 'an answer to its last ask still lands');
  refusedAtCap(() => note(handedBack.id));
  assert.equal(logic.updateTask({ ...base(handedBack.id), action: 'release' }).task.lifecycle.state, 'open');
  refusedAtCap(() => logic.claimTask(base(handedBack.id, BOB)));
  assert.equal(logic.updateTask({ ...base(handedBack.id, OWNER), action: 'cancel', override: true }).task.lifecycle.state, 'cancelled');

  fill(failed.id);
  assert.equal(logic.updateTask({ ...base(failed.id, OWNER), action: 'fail', text: 'Too long', override: true }).task.lifecycle.state, 'failed');
  create(logic);
  create(logic);
});

test('claim_next_task passes over a released task at its message cap to a younger ready one', () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'), { limits: { messagesPerTask: 3 } });
  const older = create(logic, { at: T0 });
  const younger = create(logic, { at: T0 + 1 });
  const base = (actor: BoardActor) => ({ organizationId: ORG, actor, idempotencyKey: key(), at: T0 + 10 });
  logic.claimTask({ ...base(ALICE), taskId: older.id });
  logic.updateTask({ ...base(ALICE), taskId: older.id, action: 'note', text: 'n' });
  logic.updateTask({ ...base(ALICE), taskId: older.id, action: 'release' });
  assert.equal(logic.getTask(ORG, older.id, T0 + 20)!.messageCount, 3, 'the older task is at its cap and open again');
  const claimed = logic.claimNextTask({ ...base(BOB), scopes: [CHANNEL] });
  assert.equal(claimed?.task.id, younger.id, 'the at-cap task never blocks the queue');
  assert.equal(logic.claimNextTask({ ...base(BOB), scopes: [CHANNEL] }), undefined, 'and is never claimed itself');
});

test('a task waits only on tasks in its own scope, whichever caller creates it', () => {
  const { logic } = board();
  const eng = create(logic);
  const ops = create(logic, { scope: { kind: 'channel', workspaceId: 'T_BOARD', channelId: 'C_OPS' } });
  const mine = create(logic, { actor: ALICE, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private' });
  assert.deepEqual(create(logic, { dependsOn: [eng.id] }).dependsOn, [eng.id]);
  rejectsWith('board_dependency_invalid', () => create(logic, { dependsOn: [ops.id] }));
  rejectsWith('board_dependency_invalid', () => create(logic, { dependsOn: [mine.id] }));
  rejectsWith('board_dependency_invalid', () => create(logic, {
    actor: BOB, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_bob' }, sourceVisibility: 'private', dependsOn: [mine.id],
  }));
});

test('the drain lists due cards, then asks and completions, and a delivery settles only its own arming', () => {
  const { logic, db } = board();
  const task = create(logic, { slackBinding: THREAD });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 + 1 });
  logic.askTask({ organizationId: ORG, taskId: task.id, actor: ALICE_CODE, idempotencyKey: key(), at: T0 + 2, question: 'Which region?' });
  assert.equal(rows(db, `SELECT kind FROM board_outbox WHERE kind = 'ask_post' AND status = 'pending'`).length, 1);
  const due = logic.listDueOutbox(T0 + 10);
  assert.deepEqual(due.map(({ row }) => row.kind), ['card', 'ask_post'], 'the card before the question in its thread');
  assert.equal(due[0]!.task.effectiveState, 'needs_input', 'the card draws the task as it is now');
  assert.equal(logic.nextOutboxDueAt(), T0 + 2);

  const card = due[0]!.row;
  logic.answerTask({ organizationId: ORG, taskId: task.id, actor: BOB, idempotencyKey: key(), at: T0 + 3, questionId: (due[0]!.task.lifecycle as { question: { id: string } }).question.id, answer: 'eu' });
  assert.equal(logic.recordOutboxDelivery({ outboxId: card.id, revision: card.revision, at: T0 + 4, postedMessageTs: '1800000000.000200', speaker: { kind: 'installation' } }), 0,
    'a re-armed card stays pending');
  assert.deepEqual(logic.getTask(ORG, task.id, T0 + 4)!.slackBinding, { ...THREAD, cardMessageTs: '1800000000.000200', speaker: { kind: 'installation' } },
    'but keeps the message it posted, so the next delivery edits it');
  const again = logic.listDueOutbox(T0 + 10)[0]!.row;
  assert.equal(again.revision, card.revision + 1);
  assert.equal(logic.recordOutboxDelivery({ outboxId: again.id, revision: again.revision, at: T0 + 5, postedMessageTs: '1800000000.000200' }), 1);
  assert.deepEqual(logic.listDueOutbox(T0 + 10), [], 'the answer withdrew the question nobody saw');
  assert.equal(logic.nextOutboxDueAt(), undefined);
  rejectsWith('board_invalid_input', () => logic.recordOutboxDelivery({ outboxId: again.id, revision: again.revision, at: T0, postedMessageTs: 'not-a-ts' }));
  rejectsWith('board_outbox_not_found', () => logic.recordOutboxDelivery({ outboxId: 'bo_missing' as typeof again.id, revision: 1, at: T0, postedMessageTs: '1800000000.000300' }));
});

test('a retry backs off, a terminal one settles failed, and neither touches a later arming', () => {
  const { logic, db } = board();
  const task = create(logic, { slackBinding: THREAD });
  const row = logic.listDueOutbox(T0)[0]!.row;
  assert.equal(logic.recordOutboxRetry({ outboxId: row.id, revision: row.revision, at: T0 + 1, nextAttemptAt: T0 + 30_000, terminal: false }), 1);
  assert.deepEqual(logic.listDueOutbox(T0 + 29_999), []);
  assert.equal(logic.nextOutboxDueAt(), T0 + 30_000);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2 });
  assert.equal(logic.recordOutboxRetry({ outboxId: row.id, revision: row.revision, at: T0 + 3, nextAttemptAt: T0 + 90_000, terminal: true }), 0,
    'the claim re-armed it');
  const card = () => rows(db, 'SELECT status, attempts, next_attempt_at FROM board_outbox WHERE id = ?', row.id)[0];
  assert.deepEqual(card(), { status: 'pending', attempts: 0, next_attempt_at: T0 + 2 });
  assert.equal(logic.recordOutboxRetry({ outboxId: row.id, revision: row.revision + 1, at: T0 + 4, nextAttemptAt: T0 + 5, terminal: true }), 1);
  assert.deepEqual(card(), { status: 'failed', attempts: 1, next_attempt_at: T0 + 5 });
  assert.equal(logic.nextOutboxDueAt(), undefined);
});

test('postToSlack opens the Channel thread with the card: the task shows no thread until Slack posts it', () => {
  const { logic, db } = board();
  const task = create(logic, { postToSlack: true });
  assert.equal(task.slackBinding, undefined);
  const card = logic.listDueOutbox(T0)[0]!.row;
  assert.deepEqual([card.kind, card.channelId, card.threadTs], ['card', 'C_ENG', '']);
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 1 });
  logic.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 1, outcome: 'Shipped' });
  assert.deepEqual(logic.listDueOutbox(T0 + 1).map(({ row }) => [row.kind, row.threadTs]), [['card', ''], ['complete_post', '']],
    'the card first, then the reply that needs its thread');
  const armed = logic.listDueOutbox(T0 + 1)[0]!.row;
  assert.equal(logic.recordOutboxDelivery({ outboxId: armed.id, revision: armed.revision, at: T0 + 2, postedMessageTs: '1800000000.000900', speaker: { kind: 'installation' } }), 1);
  assert.deepEqual(logic.getTask(ORG, task.id, T0 + 2)!.slackBinding, {
    workspaceId: 'T_BOARD', channelId: 'C_ENG', threadTs: '1800000000.000900', cardMessageTs: '1800000000.000900', speaker: { kind: 'installation' },
  });
  assert.deepEqual(rows(db, `SELECT kind, thread_ts FROM board_outbox WHERE status = 'pending'`), [{ kind: 'complete_post', thread_ts: '1800000000.000900' }]);
  rejectsWith('board_invalid_input', () => create(logic, { postToSlack: true, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' }, sourceVisibility: 'private' }));
  rejectsWith('board_invalid_input', () => create(logic, { postToSlack: true, slackBinding: THREAD }));
});
