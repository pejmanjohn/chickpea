import assert from 'node:assert/strict';
import { test } from 'node:test';

import { boardTasksEnabled, boardTasksMount } from '../src/agents/board-tool-mount.ts';
import { createSlackBoardTask, listSlackBoardTasks, type SlackBoardToolDeps } from '../src/agents/board-tools.ts';
import { SLACK_RUN_FAMILIES, slackRunAdmits, slackRunToolNames } from '../src/agents/slack-run-capabilities.ts';
import { lazyBoardStore } from '../src/board/lazy.ts';
import { BOARD_BLOCK_ID_PREFIX, isBoardPost } from '../src/board/slack-marker.ts';
import { BoardStoreLogic } from '../src/board/store.ts';
import type { BoardActor, BoardTaskId } from '../src/board/types.ts';
import {
  BOARD_OUTBOX_MAX_ATTEMPTS,
  boardCardMessage,
  boardCompletionMessage,
  drainBoardOutbox,
  type BoardProjectionDeps,
} from '../src/slack/board-projection.ts';
import type { SlackInstallationExecutionContext, SlackRunSpeaker } from '../src/slack/installation-execution.ts';
import { recordSlackThreadEventMessage } from '../src/slack/public-context.ts';
import type { SlackMessagePrincipal, SlackRunPrincipal } from '../src/slack/run-principal.ts';
import type { SlackSpeaker } from '../src/slack/speaker.ts';
import { toContextMessage, type SlackContextSelf } from '../src/slack/thread-context.ts';
import { checkSlackBlocks } from '../src/slack/ui/block-kit-limits.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const T0 = 1_800_000_000_000;
const ORG = 'org_board';
const WORKSPACE = 'T_BOARD';
const CHANNEL = { kind: 'channel', workspaceId: WORKSPACE, channelId: 'C_ENG' } as const;
const THREAD = { workspaceId: WORKSPACE, channelId: 'C_ENG', threadTs: '1800000000.000100' };
const ONCALL: BoardActor = { kind: 'agent', agentId: 'agent_oncall', label: 'oncall' };
const ALICE: BoardActor = { kind: 'external_client', membershipId: 'mem_alice', holderLabel: 'Claude Code', clientId: 'client_cc', name: 'Alice' };
const SELF: SlackContextSelf = { botUserId: 'U_BOT', siblingBotUserIds: ['U_APPBOT'], siblingAppIds: ['A_APP'] };
const FAKE_KEY = ['sk', 'proj', 'A'.repeat(40)].join('-');

const BOARD_TASK = 'bt_00000000-0000-4000-8000-000000000001';
const boardBlocks = (kind = 'card') => [{ type: 'section', block_id: `${BOARD_BLOCK_ID_PREFIX}${kind}.${BOARD_TASK}`, text: { type: 'mrkdwn', text: '*Fix it*' } }];

// The attribution guard: one rule, read by every path that turns Slack rows into context.

test('a Work Board post by this installation\'s own bots reads as the Work board\'s app text, never an Agent\'s or a person\'s', () => {
  for (const author of [{ user: 'U_BOT' }, { user: 'U_APPBOT' }, { bot_id: 'B_APP', app_id: 'A_APP' }]) {
    const row = toContextMessage({ ...author, ts: '1800000000.000200', text: 'Work board task: Fix it (open)', blocks: boardBlocks() }, SELF);
    assert.deepEqual({ role: row?.role, authorName: row?.authorName }, { role: 'app', authorName: 'Work board' }, JSON.stringify(author));
  }
  const reply = toContextMessage({ user: 'U_BOT', ts: '1800000000.000300', text: 'On it.', blocks: [{ type: 'markdown', text: 'On it.' }] }, SELF);
  assert.equal(reply?.role, 'agent', 'an ordinary reply stays the Agent\'s');
  const stranger = toContextMessage({ bot_id: 'B_OTHER', username: 'Spoofer', ts: '1800000000.000400', text: 'x', blocks: boardBlocks() }, SELF);
  assert.deepEqual({ role: stranger?.role, authorName: stranger?.authorName }, { role: 'app', authorName: 'Spoofer' },
    'another app\'s block id is just its own');
  const person = toContextMessage({ user: 'U_PERSON', ts: '1800000000.000500', text: 'x', blocks: boardBlocks() }, SELF);
  assert.equal(person?.role, 'human', 'a person\'s message is never host text');
  assert.equal(isBoardPost([{ block_id: 'chickpea.ui.v1.x' }]), false);
  assert.equal(isBoardPost(undefined), false);
});

test('the thread record keeps a Work Board post as app text and still skips the Agent\'s own replies, with no extra lookups', async () => {
  const written: Array<{ role: string; text: string }> = [];
  const store = { putSlackPublicContext: async (input: { role: string; text: string }) => { written.push(input); } };
  let lookups = 0;
  const threadHasAgent = async () => { lookups += 1; return true; };
  const event = (extra: Record<string, unknown>) => ({
    type: 'message', channel: 'C_ENG', thread_ts: THREAD.threadTs, user: 'U_BOT', ...extra,
  }) as unknown as Parameters<typeof recordSlackThreadEventMessage>[2];
  assert.equal(await recordSlackThreadEventMessage(store as never, WORKSPACE, event({ ts: '1800000000.000200', text: 'Done: Fix it', blocks: boardBlocks('complete') }), SELF, threadHasAgent), true);
  assert.equal(await recordSlackThreadEventMessage(store as never, WORKSPACE, event({ ts: '1800000000.000300', text: 'On it.' }), SELF, threadHasAgent), false);
  assert.deepEqual(written.map(({ role }) => role), ['app']);
  assert.match(written[0]!.text, /^Done: Fix it/);
  assert.equal(lookups, 1, 'only the kept row asks whether an Agent is in the thread');
});

// The card and the completion.

function store() {
  return new BoardStoreLogic(openStateDb(':memory:'));
}

let keys = 0;
const key = () => `key_${++keys}`;

function createBound(logic: BoardStoreLogic, overrides: Record<string, unknown> = {}) {
  return logic.createTask({
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public',
    title: 'Fix the flaky deploy check', body: 'One run in five fails.', labels: { area: 'ci' }, slackBinding: THREAD, ...overrides,
  }).task;
}

type Call = { bot: string; method: 'postMessage' | 'update'; args: Record<string, unknown> };

/** Slack with two bots: Chickpea's and one Agent app's. `fail` answers the next call with an error. */
function slack() {
  const calls: Call[] = [];
  let ts = 0;
  const failures: unknown[] = [];
  const bot = (name: string) => ({
    chat: {
      async postMessage(args: Record<string, unknown>) {
        calls.push({ bot: name, method: 'postMessage', args });
        if (failures.length) throw failures.shift();
        ts += 1;
        return { ok: true, ts: `1800000001.${String(ts).padStart(6, '0')}` };
      },
      async update(args: Record<string, unknown>) {
        calls.push({ bot: name, method: 'update', args });
        if (failures.length) throw failures.shift();
        return { ok: true, ts: args.ts };
      },
    },
  });
  const installation = bot('installation');
  const app = bot('app');
  const runs: Array<SlackRunSpeaker | undefined> = [];
  const conversations: Array<string | null> = [];
  return {
    conversations,
    calls,
    runs,
    fail: (code: string, extra: Record<string, unknown> = {}) => failures.push(Object.assign(new Error(code), { data: { error: code } }, extra)),
    resolveInstallation: async (workspaceId: string, run: SlackRunSpeaker | undefined, channelId: string | null) => {
      runs.push(run);
      conversations.push(channelId);
      return { workspaceId, client: run?.speaker?.kind === 'own_bot' ? app : installation } as unknown as SlackInstallationExecutionContext;
    },
  };
}

function deps(logic: BoardStoreLogic, fake: ReturnType<typeof slack>, overrides: Partial<BoardProjectionDeps> & { at?: () => number } = {}): BoardProjectionDeps {
  return {
    store: logic,
    resolveInstallation: fake.resolveInstallation,
    threadAgent: async () => undefined,
    postSpeaker: async (): Promise<SlackSpeaker> => ({ kind: 'chickpea_as_agent' }),
    agentAppBot: async () => undefined,
    now: overrides.at ?? (() => T0 + 1_000),
    ...overrides,
  };
}

const blockIds = (call: Call) => (call.args.blocks as Array<{ block_id: string }>).map(({ block_id }) => block_id);

test('a card posts once with client_msg_id, then every claim and completion redraws that same message; the completion posts once in the thread', async () => {
  const logic = store();
  const fake = slack();
  const task = createBound(logic);
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 1, retried: 0, failed: 0 });
  const [post] = fake.calls;
  const cardRow = logic.listDueOutbox(T0 + 10_000);
  assert.deepEqual(cardRow, [], 'settled');
  assert.equal(post!.method, 'postMessage');
  assert.equal(post!.args.channel, 'C_ENG');
  assert.deepEqual(fake.conversations, ['C_ENG'], 'the installation bot is resolved for the conversation it posts in');
  assert.equal(post!.args.thread_ts, THREAD.threadTs);
  assert.match(String(post!.args.client_msg_id), /^bo_/, 'the outbox row\'s id, so a crash never posts twice');
  assert.ok(blockIds(post!).every((id) => id.startsWith(`${BOARD_BLOCK_ID_PREFIX}card.${task.id}`)));
  assert.match(JSON.stringify(post!.args.blocks), /Anyone here can claim it/);
  const cardTs = logic.getTask(ORG, task.id, T0)!.slackBinding!.cardMessageTs!;
  assert.deepEqual(logic.getTask(ORG, task.id, T0)!.slackBinding!.speaker, { kind: 'installation' });

  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_000 });
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_001, action: 'progress', text: 'Found the race', percent: 40 });
  await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 3_000 }));
  const claimed = fake.calls[1]!;
  assert.equal(claimed.method, 'update', 'a claim edits the card and notifies nobody');
  assert.equal(claimed.args.ts, cardTs);
  assert.equal(claimed.args.client_msg_id, undefined);
  assert.match(JSON.stringify(claimed.args.blocks), /In progress.*Claimed by Alice \(Claude Code\)/);
  assert.match(JSON.stringify(claimed.args.blocks), /Progress \(40%\): Found the race/);

  logic.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 4_000, outcome: 'Fixed in PR 42.' });
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 5_000 })), { delivered: 2, retried: 0, failed: 0 });
  const [redraw, done] = fake.calls.slice(2);
  assert.equal(redraw!.method, 'update', 'the card redraws to Done first');
  assert.match(JSON.stringify(redraw!.args.blocks), /Done.*Completed by Alice/);
  assert.equal(done!.method, 'postMessage');
  assert.equal(done!.args.thread_ts, THREAD.threadTs);
  assert.ok(blockIds(done!).every((id) => id.startsWith(`${BOARD_BLOCK_ID_PREFIX}complete.${task.id}`)));
  assert.match(JSON.stringify(done!.args.blocks), /Fixed in PR 42\./);
  assert.deepEqual(fake.calls.map(({ bot }) => bot), ['installation', 'installation', 'installation', 'installation']);
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 6_000 })), { delivered: 0, retried: 0, failed: 0 });
});

test('a write that lands while the card posts keeps the card\'s message, so the next drain edits it instead of posting again', async () => {
  const logic = store();
  const fake = slack();
  const task = createBound(logic);
  const racing: BoardProjectionDeps['store'] = {
    listDueOutbox: (...args) => logic.listDueOutbox(...args),
    recordOutboxRetry: (input) => logic.recordOutboxRetry(input),
    failAskPost: (input) => logic.failAskPost(input),
    recordOutboxDelivery: (input) => {
      // A claim commits between Slack's answer and the settle.
      logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: 'racing-claim', at: T0 + 500 });
      return logic.recordOutboxDelivery(input);
    },
  };
  await drainBoardOutbox(deps(logic, fake, { store: racing }));
  const [due] = logic.listDueOutbox(T0 + 10_000);
  assert.equal(due?.row.kind, 'card', 'the claim\'s arming is still pending');
  assert.equal(due!.row.revision, 2);
  await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 2_000 }));
  assert.deepEqual(fake.calls.map(({ method }) => method), ['postMessage', 'update']);
  assert.match(JSON.stringify(fake.calls[1]!.args.blocks), /Claimed by Alice/);
  assert.deepEqual(logic.listDueOutbox(T0 + 10_000), []);
});

test('an Agent app\'s own bot posts the card in its thread, and the binding keeps it for every later edit', async () => {
  const logic = store();
  const fake = slack();
  const task = createBound(logic);
  const asked: string[] = [];
  const app = {
    threadAgent: async (workspaceId: string, channelId: string, threadTs: string) => {
      asked.push(`${workspaceId}/${channelId}/${threadTs}`);
      return 'agent_oncall';
    },
    postSpeaker: async (agentId: string, channelId: string): Promise<SlackSpeaker> => {
      asked.push(`speaker:${agentId}:${channelId}`);
      return { kind: 'own_bot', botUserId: 'U_APPBOT' };
    },
    agentAppBot: async (agentId: string) => (agentId === 'agent_oncall' ? 'U_APPBOT' : undefined),
  };
  await drainBoardOutbox(deps(logic, fake, app));
  assert.deepEqual(asked, [`${WORKSPACE}/C_ENG/${THREAD.threadTs}`, 'speaker:agent_oncall:C_ENG']);
  assert.deepEqual(logic.getTask(ORG, task.id, T0)!.slackBinding!.speaker, { kind: 'agent_app', agentId: 'agent_oncall' });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_000 });
  await drainBoardOutbox(deps(logic, fake, { ...app, postSpeaker: async () => assert.fail('the kept bot is not asked again'), at: () => T0 + 3_000 }));
  assert.deepEqual(fake.calls.map(({ bot, method }) => `${bot}:${method}`), ['app:postMessage', 'app:update']);
  assert.deepEqual(fake.conversations, ['C_ENG', 'C_ENG'], 'each post resolves its client for the conversation it posts in');
  assert.deepEqual(fake.runs.at(-1), { agentId: 'agent_oncall', speaker: { kind: 'own_bot', botUserId: 'U_APPBOT' } });

  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 4_000, action: 'release' });
  await drainBoardOutbox(deps(logic, fake, { ...app, agentAppBot: async () => undefined, at: () => T0 + 5_000 }));
  assert.equal(fake.calls.length, 2, 'an app no longer live edits nothing, and Chickpea\'s bot never edits its card');
  assert.equal(logic.listDueOutbox(T0 + 10 ** 9).length, 0, 'settled failed: no other bot can edit it');
});

test('Slack\'s temporary refusals back off and retry; a lasting one or the last attempt settles failed', async () => {
  const logic = store();
  const fake = slack();
  createBound(logic);
  fake.fail('ratelimited');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 0, retried: 1, failed: 0 });
  const next = logic.nextOutboxDueAt()!;
  assert.equal(next, T0 + 1_000 + 30_000, 'the first retry waits 30 s');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => next - 1 })), { delivered: 0, retried: 0, failed: 0 }, 'not due yet');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => next })), { delivered: 1, retried: 0, failed: 0 });

  const lasting = createBound(logic, { title: 'Lasting' });
  fake.fail('channel_not_found');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 10 ** 6 })), { delivered: 0, retried: 0, failed: 1 });
  assert.equal(logic.getTask(ORG, lasting.id, T0)!.slackBinding!.cardMessageTs, undefined);

  createBound(logic, { title: 'Flaky' });
  let at = T0 + 2 * 10 ** 6;
  for (let attempt = 1; attempt <= BOARD_OUTBOX_MAX_ATTEMPTS; attempt += 1) {
    fake.fail('internal_error');
    const result = await drainBoardOutbox(deps(logic, fake, { at: () => at }));
    assert.deepEqual(result, attempt < BOARD_OUTBOX_MAX_ATTEMPTS ? { delivered: 0, retried: 1, failed: 0 } : { delivered: 0, retried: 0, failed: 1 });
    at = logic.nextOutboxDueAt() ?? at;
  }
  assert.equal(logic.nextOutboxDueAt(), undefined);
});

test('a card Slack refuses because Chickpea\'s bot left the Channel settles failed at once, never retrying', async () => {
  const logic = store();
  const fake = slack();
  const task = createBound(logic);
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 1, retried: 0, failed: 0 });
  // Removed from the Channel after the card posted: the next edit is refused.
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_000 });
  fake.fail('not_in_channel');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 3_000 })), { delivered: 0, retried: 0, failed: 1 });
  assert.equal(logic.nextOutboxDueAt(), undefined, 'nothing waits to try again');
});

test('a Retry-After that is not whole milliseconds still schedules the retry', async () => {
  const logic = store();
  const fake = slack();
  createBound(logic);
  fake.fail('ratelimited', { retryAfterMs: 45_000.4 });
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 0, retried: 1, failed: 0 });
  assert.equal(logic.nextOutboxDueAt(), T0 + 1_000 + 45_001);
});

test('a completion whose card never posted its thread settles failed on its first pass, not after every retry', async () => {
  const logic = store();
  const fake = slack();
  const postToSlack = (title: string) => {
    const task = logic.createTask({
      organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title, postToSlack: true,
    }).task;
    logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
    logic.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, outcome: 'Juniper' });
    return task;
  };
  // In one drain: the card gives up first, so the reply behind it does too.
  postToSlack('Pick the release name');
  fake.fail('not_in_channel');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 0, retried: 0, failed: 2 });
  assert.equal(fake.calls.length, 1, 'only the card asked Slack');
  assert.equal(logic.nextOutboxDueAt(), undefined);

  // Across drains: the reply was waiting when its card settled failed.
  const later = postToSlack('Pick the codename');
  fake.fail('ratelimited');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 10 ** 6 })), { delivered: 0, retried: 2, failed: 0 });
  const db = (logic as unknown as { db: { run(sql: string, ...args: unknown[]): unknown } }).db;
  // As recordOutboxRetry leaves a card's last attempt.
  db.run(`UPDATE board_outbox SET status = 'failed' WHERE task_id = ? AND kind = 'card'`, later.id);
  const [waiting] = logic.listDueOutbox(T0 + 2 * 10 ** 6);
  assert.deepEqual([waiting?.row.kind, waiting?.cardClosed], ['complete_post', true]);
  const calls = fake.calls.length;
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 2 * 10 ** 6 })), { delivered: 0, retried: 0, failed: 1 });
  assert.equal(fake.calls.length, calls, 'no Slack call');
  assert.equal(logic.nextOutboxDueAt(), undefined);
});

test('a completion whose outcome retention purged settles failed without posting; a card renders from the task alone', async () => {
  const logic = store();
  const fake = slack();
  const task = createBound(logic);
  await drainBoardOutbox(deps(logic, fake));
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_000 });
  logic.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2_000, outcome: 'Shipped' });
  // As purgeExpiredBodies leaves it.
  const db = (logic as unknown as { db: { run(sql: string): unknown } }).db;
  db.run('UPDATE board_outbox SET payload_json = NULL');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => T0 + 3_000 })), { delivered: 1, retried: 0, failed: 1 });
  assert.deepEqual(fake.calls.map(({ method }) => method), ['postMessage', 'update'], 'the card redraws; no empty completion posts');
});

test('postToSlack: the card opens a top-level thread, and the completion waits for it, then replies inside it', async () => {
  const logic = store();
  const fake = slack();
  const task = logic.createTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Pick the release name', postToSlack: true,
  }).task;
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  logic.completeTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0, outcome: 'Juniper' });
  fake.fail('ratelimited');
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake)), { delivered: 0, retried: 2, failed: 0 }, 'the reply waits on the card');
  assert.equal(fake.calls.length, 1, 'only the card asked Slack');
  const at = T0 + 10 ** 6;
  assert.deepEqual(await drainBoardOutbox(deps(logic, fake, { at: () => at })), { delivered: 2, retried: 0, failed: 0 });
  const [, card, reply] = fake.calls;
  assert.equal(card!.args.thread_ts, undefined, 'the card is the thread\'s root');
  const cardTs = logic.getTask(ORG, task.id, at)!.slackBinding!;
  assert.equal(cardTs.threadTs, cardTs.cardMessageTs);
  assert.equal(reply!.args.thread_ts, cardTs.threadTs);
  assert.match(JSON.stringify(reply!.args.blocks), /Juniper/);
});

test('cards and completions keep credentials, markup and pings out, and fit Block Kit at their longest', () => {
  const logic = store();
  const task = createBound(logic, {
    title: `<!channel> deploy ${FAKE_KEY}`.padEnd(200, 'x'),
    labels: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`.padEnd(64, 'k'), '&<>'.repeat(85)])),
  });
  logic.claimTask({ organizationId: ORG, taskId: task.id, actor: { ...ALICE, holderLabel: '@here'.padEnd(200, '!') }, idempotencyKey: key(), at: T0 });
  logic.updateTask({ organizationId: ORG, taskId: task.id, actor: { ...ALICE, holderLabel: '@here'.padEnd(200, '!') }, idempotencyKey: key(), at: T0, action: 'progress', text: '&'.repeat(4_000) });
  const card = boardCardMessage(logic.getTask(ORG, task.id, T0)!);
  assert.deepEqual(checkSlackBlocks(card.blocks, { text: card.text }), { ok: true, issues: [] });
  const labels = card.blocks.find(({ block_id }) => String(block_id).endsWith('.labels')) as { elements: Array<{ text: string }> };
  assert.doesNotMatch(labels.elements[0]!.text, /&(?!amp;|lt;|gt;)/, 'the cut never splits an escape');
  assert.match(labels.elements[0]!.text, /…$/, 'the labels line was cut');
  const serialized = JSON.stringify(card);
  assert.doesNotMatch(serialized, new RegExp(FAKE_KEY));
  assert.doesNotMatch(serialized, /<!channel>/);
  const outcome = `${'&<>'.repeat(5_000)} ${FAKE_KEY}`;
  const done = boardCompletionMessage(logic.getTask(ORG, task.id, T0)!, { outcome });
  assert.deepEqual(checkSlackBlocks(done.blocks, { text: done.text }), { ok: true, issues: [] });
  assert.doesNotMatch(JSON.stringify(done), new RegExp(FAKE_KEY));
  for (const block of done.blocks) assert.ok(String((block.text as { text: string }).text).length <= 3_000);
});

test('the Node board port wakes the relay after each write that went through, never after a read or a refusal', async () => {
  const logic = store();
  let wakes = 0;
  const port = lazyBoardStore(async () => logic, () => { wakes += 1; });
  const { task } = await port.createTask({
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: CHANNEL, sourceVisibility: 'public', title: 'Wake', slackBinding: THREAD,
  });
  assert.equal(wakes, 1);
  await port.listDueOutbox(T0);
  await port.getTask(ORG, task.id, T0);
  assert.equal(wakes, 1, 'reads wake nothing');
  await port.claimTask({ organizationId: ORG, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 });
  assert.equal(wakes, 2);
  await assert.rejects(port.claimTask({ organizationId: ORG, taskId: task.id, actor: ONCALL, idempotencyKey: key(), at: T0 }));
  assert.equal(wakes, 2, 'a refused write wakes nothing');
});

// The Slack Agent tools.

const principal = (overrides: Partial<SlackMessagePrincipal> = {}): SlackRunPrincipal => ({
  origin: 'message',
  signal: {} as SlackMessagePrincipal['signal'],
  agentId: 'agent_oncall',
  workspaceId: WORKSPACE,
  channelId: 'C_ENG',
  conversationKind: 'channel',
  slackUserId: 'U_PERSON',
  runKey: 'turn_1',
  thread: THREAD.threadTs,
  watermark: '1800000000.000200',
  ...overrides,
});

test('the boardTasks family mounts only on a live Channel thread while CHICKPEA_BOARD_ENABLED=1', () => {
  const plan = { actorMembershipId: 'mem_person' };
  assert.equal(boardTasksMount(plan, principal(), true), true);
  assert.equal(boardTasksMount(plan, principal(), false), false, 'off by default');
  assert.equal(boardTasksMount(plan, principal({ conversationKind: 'im', channelId: 'D_PERSON' }), true), false);
  assert.equal(boardTasksMount(plan, principal({ conversationKind: 'mpim', channelId: 'C_GROUP' }), true), false);
  assert.equal(boardTasksMount(plan, principal({ channelId: 'G_OLDPRIVATE' }), true), false);
  assert.equal(boardTasksMount({}, principal(), true), false, 'no member of record');
  assert.equal(boardTasksMount(plan, { ...principal(), origin: 'schedule' } as unknown as SlackRunPrincipal, true), false);
  assert.equal(boardTasksMount(plan, undefined, true), false);
  assert.equal(boardTasksEnabled({ CHICKPEA_BOARD_ENABLED: '1' }), true);
  assert.equal(boardTasksEnabled({ CHICKPEA_BOARD_ENABLED: 'true' }), false);
  assert.ok(!slackRunAdmits('boardTasks', 'schedule'));
  assert.ok(!slackRunAdmits('boardTasks', 'practice'));
  assert.ok(SLACK_RUN_FAMILIES.boardTasks.notScheduled);
  assert.ok(!slackRunToolNames('schedule').includes('create_board_task'));
});

function toolDeps(logic: BoardStoreLogic, overrides: Partial<SlackBoardToolDeps> = {}): SlackBoardToolDeps & { checks: number } {
  const deps = {
    checks: 0,
    board: {
      createTask: async (input: Parameters<BoardStoreLogic['createTask']>[0]) => logic.createTask(input),
      listTasks: async (input: Parameters<BoardStoreLogic['listTasks']>[0]) => logic.listTasks(input),
    } as unknown as SlackBoardToolDeps['board'],
    enabled: true,
    organizationId: async () => ORG,
    agentName: async () => 'oncall',
    channelIsPublic: async () => { deps.checks += 1; return true as boolean | undefined; },
    now: () => T0,
    ...overrides,
  };
  return deps;
}

test('an Agent\'s create_board_task binds its own Channel and thread, redacts credentials, and arms the card', async () => {
  const logic = store();
  const deps = toolDeps(logic);
  const made = await createSlackBoardTask(deps, principal(), {
    title: `Rotate ${FAKE_KEY}`, body: `The old key ${FAKE_KEY} leaked.`, labels: { area: `ci ${FAKE_KEY}` },
  }, 'call_1');
  assert.equal(made.ok, true);
  const task = logic.getTask(ORG, made.taskId as BoardTaskId, T0)!;
  assert.deepEqual(task.scope, CHANNEL);
  assert.equal(task.sourceVisibility, 'public');
  assert.deepEqual(task.slackBinding, THREAD, 'the host\'s thread, never one the model named');
  assert.deepEqual(task.createdBy, { kind: 'agent', agentId: 'agent_oncall', label: 'oncall' });
  assert.doesNotMatch(JSON.stringify(task), new RegExp(FAKE_KEY));
  assert.deepEqual(logic.listDueOutbox(T0).map(({ row }) => row.kind), ['card']);
  assert.equal(deps.checks, 1, 'Slack is asked once per call');
  const again = await createSlackBoardTask(deps, principal(), { title: 'Something else' }, 'call_1');
  assert.deepEqual([again.taskId, again.replayed], [made.taskId, true], 'a resumed call names the same task');
});

test('an Agent\'s board tools refuse while the flag is off, outside a public Channel, or when Slack cannot say, and write nothing', async () => {
  const logic = store();
  for (const [overrides, error] of [
    [{ enabled: false }, 'not_available'],
    [{ channelIsPublic: async () => false }, 'not_allowed'],
    [{ channelIsPublic: async () => undefined }, 'slack_unavailable'],
    [{ organizationId: async () => undefined }, 'not_allowed'],
  ] as const) {
    const deps = toolDeps(logic, overrides as Partial<SlackBoardToolDeps>);
    assert.equal((await createSlackBoardTask(deps, principal(), { title: 'Nope' }, key())).error, error);
    assert.equal((await listSlackBoardTasks(deps, principal(), {})).error, error);
  }
  assert.equal(logic.nextOutboxDueAt(), undefined);
});

test('an Agent\'s list_board_tasks reads only its own Channel\'s tasks', async () => {
  const logic = store();
  createBound(logic, { title: 'Ours' });
  logic.createTask({
    organizationId: ORG, actor: ONCALL, idempotencyKey: key(), at: T0, scope: { kind: 'channel', workspaceId: WORKSPACE, channelId: 'C_OPS' },
    sourceVisibility: 'public', title: 'Theirs',
  });
  logic.createTask({
    organizationId: ORG, actor: ALICE, idempotencyKey: key(), at: T0, scope: { kind: 'personal', organizationId: ORG, ownerMembershipId: 'mem_alice' },
    sourceVisibility: 'private', title: 'Mine',
  });
  const listed = await listSlackBoardTasks(toolDeps(logic), principal(), {});
  assert.deepEqual((listed.tasks as Array<{ title: string }>).map(({ title }) => title), ['Ours']);
});
