import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';

import { BoardStoreUpdatingError } from '../src/board/errors.ts';
import { BOARD_ANSWER_ACTION_ID, BOARD_ANSWER_CALLBACK_ID, BOARD_BLOCK_ID_PREFIX } from '../src/board/slack-marker.ts';
import { BOARD_ASK_TTL_MS } from '../src/board/lifecycle.ts';
import { BoardStoreLogic } from '../src/board/store.ts';
import type { BoardActor, BoardStore, BoardTaskId, BoardTaskView } from '../src/board/types.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { createDemoStarterAgent } from '../src/config/seed.ts';
import { promiseBackedStatePort } from '../src/config/local-state-port.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { IdentityResolution, IdentityStore } from '../src/identity/types.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { resolveAgentRoute } from '../src/slack/agent-routing.ts';
import {
  BOARD_ANSWER_BLOCK_ID,
  boardAnswerReceipt,
  boardAnswerReceiptNow,
  explainBoardAnswerClick,
  saveBoardAnswer,
  type BoardAnswerContext,
} from '../src/slack/board-ask-modal.ts';
import { boardAskMessage, drainBoardOutbox, type BoardProjectionDeps } from '../src/slack/board-projection.ts';
import { GATEWAY_HTTP_SETTING, parseHttpDeliveryState } from '../src/slack/gateway/http-delivery.ts';
import { parseGatewayFrameText, type GatewayUiActionDelivery, type GatewayViewSubmissionDelivery } from '../src/slack/gateway/protocol.ts';
import { gatewayReceiptSurfaceId, gatewayUiReceiptNow, isBoardAnswerDelivery } from '../src/slack/gateway/ui-receipt.ts';
import type { SlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import type { SlackSpeaker } from '../src/slack/speaker.ts';
import { toContextMessage, type SlackContextSelf } from '../src/slack/thread-context.ts';
import type { SlackChannel, SlackMember } from '../src/slack/transport/types.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { checkSlackBlocks } from '../src/slack/ui/block-kit-limits.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores, localGatewayAppStores, type TagStateStores } from '../src/state/tag-state-stores.ts';
import { withDirectSlackInstall } from './helpers/direct-slack-install.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const T0 = Date.now();
const WORKSPACE = 'T1';
const CHANNEL = 'C0ENG';
const THREAD_TS = '1800000000.000100';
const ALICE: BoardActor = { kind: 'external_client', membershipId: 'mem_alice', holderLabel: 'Claude Code', clientId: 'client_cc', name: 'Alice' };
const ONCALL: BoardActor = { kind: 'agent', agentId: 'agent_oncall', label: 'oncall' };
const FAKE_KEY = ['sk', 'proj', 'B'.repeat(40)].join('-');
const SELF: SlackContextSelf = { botUserId: 'UBOT', siblingBotUserIds: [], siblingAppIds: [] };

let keys = 0;
const key = () => `key_${++keys}`;

/** The writes a test asks through: the synchronous logic, or the Node store. */
type Asker = {
  [K in 'createTask' | 'claimTask' | 'askTask']: (...args: Parameters<BoardStore[K]>) => Awaited<ReturnType<BoardStore[K]>> | ReturnType<BoardStore[K]>;
};

/** A Channel task held by Alice's Claude Code, waiting on one question. */
async function askedTask(board: Asker, organizationId: string, overrides: Record<string, unknown> = {}) {
  const { task } = await board.createTask({
    organizationId, actor: ONCALL, idempotencyKey: key(), at: T0,
    scope: { kind: 'channel', workspaceId: WORKSPACE, channelId: CHANNEL }, sourceVisibility: 'public',
    title: 'Pick the rollout region', slackBinding: { workspaceId: WORKSPACE, channelId: CHANNEL, threadTs: THREAD_TS }, ...overrides,
  });
  await board.claimTask({ organizationId, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 1 });
  const asked = await board.askTask({ organizationId, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: T0 + 2, question: 'Which region first: *eu* or <!channel> us?' });
  return asked.task;
}

function questionOf(task: BoardTaskView) {
  assert.equal(task.lifecycle.state, 'needs_input');
  return (task.lifecycle as Extract<BoardTaskView['lifecycle'], { state: 'needs_input' }>).question;
}

type Call = { method: string; args: Record<string, unknown> };

/** Chickpea's bot for the drain: every post and edit it makes. */
function slackBot(fail: string[] = []) {
  const calls: Call[] = [];
  let ts = 0;
  const client = {
    chat: {
      async postMessage(args: Record<string, unknown>) {
        calls.push({ method: 'postMessage', args });
        const code = fail.shift();
        if (code) throw Object.assign(new Error(code), { data: { error: code } });
        ts += 1;
        return { ok: true, ts: `1800000001.${String(ts).padStart(6, '0')}` };
      },
      async update(args: Record<string, unknown>) {
        calls.push({ method: 'update', args });
        return { ok: true, ts: args.ts };
      },
      async postEphemeral(args: Record<string, unknown>) {
        calls.push({ method: 'postEphemeral', args });
        return { ok: true };
      },
    },
  };
  return { calls, client };
}

function drainDeps(store: BoardProjectionDeps['store'], bot: ReturnType<typeof slackBot>, at = T0 + 1_000): BoardProjectionDeps {
  return {
    store,
    resolveInstallation: async (workspaceId) => ({ workspaceId, client: bot.client } as unknown as SlackInstallationExecutionContext),
    threadAgent: async () => undefined,
    postSpeaker: async (): Promise<SlackSpeaker> => ({ kind: 'chickpea_as_agent' }),
    agentAppBot: async () => undefined,
    now: () => at,
  };
}

const blockIds = (call: Call) => (call.args.blocks as Array<{ block_id: string }>).map(({ block_id }) => block_id);

// The question's card.

test('a question posts its own card in the task\'s thread with one Answer button, and the task keeps its message', async () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'));
  const task = await askedTask(logic, 'org_1');
  const bot = slackBot();
  assert.deepEqual(await drainBoardOutbox(drainDeps(logic, bot)), { delivered: 2, retried: 0, failed: 0 });
  assert.deepEqual(bot.calls.map(({ method }) => method), ['postMessage', 'postMessage'], 'the task card, then the question');
  const ask = bot.calls[1]!;
  const row = logic.listDueOutbox(T0 + 1_000);
  assert.deepEqual(row, [], 'nothing waits');
  assert.equal(ask.args.thread_ts, THREAD_TS);
  assert.match(String(ask.args.client_msg_id), /^bo_/, 'a crash between Slack and the settle never posts twice');
  assert.ok(blockIds(ask).every((id) => id.startsWith(`${BOARD_BLOCK_ID_PREFIX}ask.${task.id}`)));
  const blocks = JSON.stringify(ask.args.blocks);
  const question = questionOf(task);
  assert.match(blocks, new RegExp(`"action_id":"${BOARD_ANSWER_ACTION_ID.replaceAll('.', '\\.')}"`));
  assert.match(blocks, new RegExp(`"value":"${task.id}:${question.id}"`));
  assert.match(blocks, /Question from Alice \(Claude Code\)/, 'who asked, by the verified name and the session beside it');
  assert.match(blocks, /or &lt;!channel&gt; us\?/, 'the question pings nobody');
  assert.ok(!blocks.includes('<!channel>'));
  assert.ok(checkSlackBlocks(ask.args.blocks as Array<Record<string, unknown>>, { text: String(ask.args.text) }).ok);
  assert.equal(questionOf(logic.getTask('org_1', task.id, T0 + 1_000)!).askMessageTs, '1800000001.000002',
    'the question keeps the message that asks it');
  assert.equal(logic.nextOutboxDueAt(), undefined);
});

test('a question waits for the card that opens its thread, and one whose card gave up goes back to its holder', async () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'));
  const waiting = await askedTask(logic, 'org_1', { slackBinding: undefined, postToSlack: true });
  const slow = slackBot(['ratelimited']);
  assert.deepEqual(await drainBoardOutbox(drainDeps(logic, slow)), { delivered: 0, retried: 2, failed: 0 },
    'the card waits out a rate limit and the question waits for its thread');
  assert.equal(logic.getTask('org_1', waiting.id, T0 + 1_000)!.lifecycle.state, 'needs_input');

  const gone = await askedTask(logic, 'org_1', { slackBinding: undefined, postToSlack: true, title: 'Another task' });
  const refused = slackBot(['channel_not_found']);
  const at = T0 + 10 * 60_000;
  const result = await drainBoardOutbox(drainDeps(logic, refused, at));
  assert.ok(result.failed >= 2, 'the card fails for good, and its question with it, in one pass');
  const back = logic.getTask('org_1', gone.id, at)!;
  assert.equal(back.lifecycle.state, 'claimed', 'nobody can answer a question Slack never showed');
  assert.ok((back.lifecycle as { leaseExpiresAt: number }).leaseExpiresAt > at, 'with a fresh lease');
  assert.ok(logic.listDueOutbox(at).some(({ row }) => row.kind === 'card' && row.taskId === gone.id), 'and its card redraws');
});

test('a question Slack refuses for good goes back to its holder with a fresh lease, a system message and a re-armed card', async () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'));
  const task = await askedTask(logic, 'org_1');
  const bot = slackBot();
  bot.calls.length = 0;
  const refusing = slackBot([]);
  // The card posts; the question is refused.
  const deps = drainDeps(logic, refusing);
  const original = refusing.client.chat.postMessage;
  let posts = 0;
  refusing.client.chat.postMessage = async (args) => {
    posts += 1;
    if (posts === 2) throw Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } });
    return original(args);
  };
  assert.deepEqual(await drainBoardOutbox(deps), { delivered: 1, retried: 0, failed: 1 });
  const back = logic.getTask('org_1', task.id, T0 + 1_000)!;
  assert.equal(back.lifecycle.state, 'claimed');
  assert.equal((back.lifecycle as { leaseExpiresAt: number }).leaseExpiresAt, T0 + 1_000 + 900_000);
  const messages = logic.listMessages('org_1', task.id);
  assert.deepEqual(messages.at(-1)?.data, { questionId: questionOf(task).id, failureCode: 'not_in_channel' });
  assert.equal(messages.at(-1)?.kind, 'system');
  const [card] = logic.listDueOutbox(T0 + 1_000);
  assert.equal(card?.row.kind, 'card', 'the card redraws as In progress');
  assert.equal(card?.task.effectiveState, 'claimed');
});

test('ask cards, open, answered and closed, read as the Work board\'s app text, never an Agent\'s or a person\'s', () => {
  const task = { id: 'bt_00000000-0000-4000-8000-000000000001' as BoardTaskId, title: 'Pick a region' };
  const question = { id: 'bq_00000000-0000-4000-8000-000000000002', text: 'Which region?', askedBy: ALICE };
  for (const state of [
    { is: 'open' as const },
    { is: 'answered' as const, by: { kind: 'member' as const, membershipId: 'mem_bob', label: 'Bob' }, answer: 'eu' },
    { is: 'closed' as const, why: 'expired' as const },
  ]) {
    const message = boardAskMessage(task, question, state);
    assert.ok(checkSlackBlocks(message.blocks, { text: message.text }).ok, state.is);
    const row = toContextMessage({ user: 'UBOT', ts: '1800000000.000300', text: message.text, blocks: message.blocks }, SELF);
    assert.deepEqual({ role: row?.role, authorName: row?.authorName }, { role: 'app', authorName: 'Work board' }, state.is);
    assert.equal(JSON.stringify(message.blocks).includes(BOARD_ANSWER_ACTION_ID), state.is === 'open', 'only an open question has a button');
  }
});

// The Answer button and its form, end to end on the direct path.

function blockActions(task: BoardTaskView, messageTs: string, userId = 'U1', extra: Record<string, unknown> = {}) {
  return {
    type: 'block_actions', api_app_id: 'A1', trigger_id: 'trigger.1', team: { id: WORKSPACE }, user: { id: userId },
    container: { type: 'message', channel_id: CHANNEL, message_ts: messageTs, is_ephemeral: false },
    channel: { id: CHANNEL }, message: { ts: messageTs, thread_ts: THREAD_TS },
    actions: [{
      action_id: BOARD_ANSWER_ACTION_ID, block_id: `${BOARD_BLOCK_ID_PREFIX}ask.${task.id}.actions`,
      type: 'button', value: `${task.id}:${questionOf(task).id}`, action_ts: '1800000002.000100',
    }],
    state: { values: {} },
    ...extra,
  };
}

function viewSubmission(privateMetadata: string, answer: string, userId = 'U1', viewId = 'V1') {
  return {
    type: 'view_submission', api_app_id: 'A1', team: { id: WORKSPACE }, user: { id: userId },
    view: {
      id: viewId, callback_id: BOARD_ANSWER_CALLBACK_ID, private_metadata: privateMetadata,
      state: { values: { [BOARD_ANSWER_BLOCK_ID]: { answer: { type: 'plain_text_input', value: answer } } } },
    },
  };
}

const slackPerson = (id: string, extra: Record<string, unknown> = {}) => ({
  ok: true, user: { id, team_id: WORKSPACE, name: id.toLowerCase(), profile: { display_name: id }, deleted: false, is_bot: false, ...extra },
});
const publicChannel = { ok: true, channel: { id: CHANNEL, name: 'eng', is_private: false, is_member: true, is_archived: false, is_channel: true } };

async function eventually(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
}

test('direct: Answer opens the form, a blank answer keeps it open, and an answer resumes the task without any Agent turn', async () => {
  await withDirectSlackInstall({
    answer: (method, body) => {
      if (method === 'users.info') return slackPerson(body.get('user') ?? '');
      if (method === 'conversations.info') return publicChannel;
      return undefined;
    },
  }, async (install) => {
    const { stores } = install;
    const organizationId = (await stores.identity.getMembership(install.ownerMembershipId))!.organizationId;
    const asked = await askedTask(stores.board, organizationId);
    await drainBoardOutbox(drainDeps(stores.board, slackBot()));
    const task = (await stores.board.getTask(organizationId, asked.id, Date.now()))!;
    const messageTs = questionOf(task).askMessageTs!;

    const seen: string[] = [];
    const clicked = await install.deliver('interactions', blockActions(task, messageTs));
    assert.equal(clicked.status, 200);
    const opened = install.calls.find(({ method }) => method === 'views.open');
    assert.ok(opened, 'the click opens the form inside Slack\'s trigger window');
    assert.equal(opened.body.get('trigger_id'), 'trigger.1');
    const view = JSON.parse(opened.body.get('view')!) as { callback_id: string; private_metadata: string; blocks: unknown[] };
    assert.equal(view.callback_id, BOARD_ANSWER_CALLBACK_ID);
    assert.deepEqual(JSON.parse(view.private_metadata), {
      taskId: task.id, questionId: questionOf(task).id, workspaceId: WORKSPACE, channelId: CHANNEL, messageTs, threadTs: THREAD_TS,
    }, 'the form names the question\'s thread, where Slack finds its message');
    assert.ok(view.private_metadata.length < 3_000);
    assert.match(JSON.stringify(view.blocks), /Which region first/);

    const blank = await install.deliver('interactions', viewSubmission(view.private_metadata, '   \n'));
    assert.deepEqual(await blank.json(), { response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: 'Type an answer before you send it.' } });

    const sent = await install.deliver('interactions', viewSubmission(view.private_metadata, `eu first; the deploy key is ${FAKE_KEY}`));
    assert.deepEqual([sent.status, await sent.text()], [200, ''], 'a valid answer closes the form');
    await eventually(() => install.calls.some(({ method }) => method === 'chat.update'), 'the question\'s card shows the answer');

    const resumed = (await stores.board.getTask(organizationId, task.id, Date.now()))!;
    assert.equal(resumed.lifecycle.state, 'claimed', 'the answer resumes the task');
    assert.deepEqual((resumed.lifecycle as { claimedBy: BoardActor }).claimedBy, ALICE, 'with its holder');
    const answer = (await stores.board.listMessages(organizationId, task.id)).find(({ kind }) => kind === 'answer')!;
    assert.deepEqual(answer.author, { kind: 'member', membershipId: install.ownerMembershipId, label: 'Owner' });
    assert.ok(!answer.text!.includes(FAKE_KEY), 'credentials never reach the board');
    assert.match(answer.text!, /^eu first; the deploy key is /);
    assert.ok((await stores.board.listDueOutbox(Date.now(), 20)).some(({ row }) => row.kind === 'card'), 'the task card redraws');

    const redraw = install.calls.find(({ method }) => method === 'chat.update')!;
    assert.deepEqual([redraw.body.get('channel'), redraw.body.get('ts')], [CHANNEL, messageTs], 'the same message, edited in place');
    const blocks = redraw.body.get('blocks')!;
    assert.match(blocks, /Answered by Owner/);
    assert.ok(!blocks.includes(FAKE_KEY) && !blocks.includes(BOARD_ANSWER_ACTION_ID), 'no key and no button');
    assert.ok(JSON.parse(blocks).every(({ block_id }: { block_id: string }) => block_id.startsWith(`${BOARD_BLOCK_ID_PREFIX}ask.${task.id}`)));

    const again = await install.deliver('interactions', viewSubmission(view.private_metadata, 'us', 'U1', 'V2'));
    assert.deepEqual(await again.json(), {
      response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: 'This question was already answered or withdrawn.' },
    }, 'a second answer finds the question answered and keeps its form open');
    seen.push(...install.calls.map(({ method }) => method));
    install.calls.length = 0;
    await install.deliver('interactions', blockActions(task, messageTs));
    await eventually(() => install.calls.some(({ method }) => method === 'chat.postEphemeral'), 'the late click is told why');
    assert.equal(install.calls.some(({ method }) => method === 'views.open'), false, 'no form for an answered question');
    assert.match(install.calls.find(({ method }) => method === 'chat.update')?.body.get('blocks') ?? '', /Answered by Owner/,
      'a card whose redraw was missed is redrawn from the timeline');

    const turnTables = (stores.slackState as unknown as { db: { all(sql: string): Array<{ name: string }> } }).db
      .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%turn%'");
    assert.ok(turnTables.some(({ name }) => name === 'turn_jobs'));
    assert.deepEqual([...new Set(seen)].sort(), ['chat.update', 'conversations.info', 'users.info', 'views.open'],
      'the form, Slack\'s word on the person and the Channel, and the redraw: no status, reply or turn');
    for (const { name } of turnTables) {
      const count = (stores.slackState as unknown as { db: { all(sql: string): Array<{ n: number }> } }).db.all(`SELECT COUNT(*) AS n FROM "${name}"`)[0]!.n;
      assert.equal(count, 0, `no Agent turn was admitted (${name})`);
    }
  });
});

// The gateway's receipt, from the state store's own tables, and the save after it.

function gatewayClick(task: BoardTaskView, messageTs: string, userId = 'U1', patch: Partial<GatewayUiActionDelivery> = {}): GatewayUiActionDelivery {
  return {
    protocolVersion: 1, kind: 'interaction.ui_action', deliveryId: 'Dv1', bindingId: 'binding_1', workspaceId: WORKSPACE, userId,
    containerType: 'message', channelId: CHANNEL, messageTs, threadTs: THREAD_TS, isEphemeral: false, viewId: null,
    actionId: BOARD_ANSWER_ACTION_ID, blockId: `${BOARD_BLOCK_ID_PREFIX}ask.${task.id}.actions`, actionType: 'button',
    value: `${task.id}:${questionOf(task).id}`, selected: [], state: {}, actionTs: '1800000002.000100', triggerId: 'trigger.1', ...patch,
  };
}

function gatewaySubmission(privateMetadata: string, answer: string, userId = 'U1', viewId = 'V1'): GatewayViewSubmissionDelivery {
  return {
    protocolVersion: 1, kind: 'interaction.view_submission', deliveryId: `Dv_${viewId}_${userId}`, bindingId: 'binding_1', workspaceId: WORKSPACE,
    userId, viewId, callbackId: BOARD_ANSWER_CALLBACK_ID, privateMetadata,
    state: { [BOARD_ANSWER_BLOCK_ID]: { answer: { type: 'plain_text_input', value: answer } } }, triggerId: null,
  };
}

/** The state store as the Durable Object holds it, with the owner U1 and a second member U2. */
async function gatewayStores() {
  const db = new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage());
  const tag = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'board-ask-test' });
  const owner = await createSlackOwner(promiseBackedStatePort(tag.identity) as unknown as IdentityStore, { teamId: WORKSPACE, userId: 'U1' });
  const board = await tag.board();
  const people = new Map<string, IdentityResolution>([['U1', owner]]);
  const member = (userId: string, name: string): IdentityResolution => ({
    ...owner,
    user: { ...owner.user, id: `user_${userId}`, slackUserId: userId, displayName: name },
    binding: { ...owner.binding, slackUserId: userId },
    membership: { ...owner.membership, id: `mem_${userId}` },
  });
  people.set('U2', member('U2', 'Bea'));
  const identity = {
    resolveSlackIdentity: (teamId: string, userId: string) =>
      teamId === WORKSPACE && userId === 'U1' ? tag.identity.resolveSlackIdentity(teamId, userId) : people.get(userId),
  };
  return { tag, board, identity, organizationId: owner.membership.organizationId, people };
}

/** What the save after the receipt holds: the stores, the bot, and Slack's word on people and the Channel. */
function answerContext(
  stores: { board: BoardStoreLogic; identity: { resolveSlackIdentity(teamId: string, userId: string): IdentityResolution | undefined } },
  slack: { people?: Record<string, Partial<SlackMember>>; channel?: Partial<SlackChannel> | 'unavailable' } = {},
) {
  const bot = slackBot();
  const context: BoardAnswerContext = {
    stores: {
      board: promiseBackedStatePort(stores.board) as unknown as BoardAnswerContext['stores']['board'],
      identity: { resolveSlackIdentity: async (teamId, userId) => stores.identity.resolveSlackIdentity(teamId, userId) },
    },
    client: bot.client as unknown as BoardAnswerContext['client'],
    transport: {
      lookupMember: async (userId) => ({
        id: userId, teamId: WORKSPACE, deleted: false, bot: false, appUser: false, restricted: false, ultraRestricted: false, stranger: false,
        ...slack.people?.[userId],
      }),
      lookupChannel: async (channelId) => {
        if (slack.channel === 'unavailable') throw new Error('ratelimited');
        return { id: channelId, private: false, member: true, archived: false, ...slack.channel };
      },
    },
    botUserId: 'UBOT',
  };
  return { context, calls: bot.calls };
}

async function postedQuestion(board: BoardStoreLogic, organizationId: string, overrides: Record<string, unknown> = {}) {
  const asked = await askedTask(board, organizationId, overrides);
  await drainBoardOutbox(drainDeps(board, slackBot(), T0 + 3));
  const task = board.getTask(organizationId, asked.id, T0 + 3)!;
  return { task, messageTs: questionOf(task).askMessageTs! };
}

const metadataOf = (receipt: ReturnType<typeof boardAnswerReceiptNow>) =>
  String((receipt?.interaction.openView as { private_metadata?: string } | undefined)?.private_metadata);

test('the gateway carries the Answer click and form, and its receipt answers both from the store\'s own tables, as the direct path does', async () => {
  const { tag, board, identity, organizationId } = await gatewayStores();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const click = gatewayClick(task, messageTs);
  assert.deepEqual(parseGatewayFrameText(JSON.stringify(click)), click, 'the gateway protocol accepts the host action');
  assert.equal(isBoardAnswerDelivery(click), true);
  assert.equal(gatewayReceiptSurfaceId(click), undefined, 'no UI surface is read for it');

  const opened = boardAnswerReceiptNow(click, { board, identity }, T0 + 10);
  assert.equal((opened?.interaction.openView as { callback_id?: string }).callback_id, BOARD_ANSWER_CALLBACK_ID);
  const nodeOpened = await boardAnswerReceipt(click, {
    board: promiseBackedStatePort(board) as never,
    identity: { resolveSlackIdentity: async (teamId, userId) => identity.resolveSlackIdentity(teamId, userId) },
  }, T0 + 10);
  assert.deepEqual(nodeOpened, opened, 'the Node gateway answers the same');

  const metadata = metadataOf(opened);
  const blank = gatewaySubmission(metadata, '');
  assert.deepEqual(parseGatewayFrameText(JSON.stringify(blank)), blank, 'the gateway protocol accepts the form');
  assert.equal(gatewayReceiptSurfaceId(blank), undefined);
  assert.deepEqual(boardAnswerReceiptNow(blank, { board, identity }, T0 + 10)?.interaction.responseAction, {
    response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: 'Type an answer before you send it.' },
  });
  const valid = gatewaySubmission(metadata, 'eu');
  assert.equal(boardAnswerReceiptNow(valid, { board, identity }, T0 + 10), undefined, 'a valid answer is admitted and saved from the inbox');
  assert.equal(tag.gatewayInbox.admit(valid), 'accepted');

  const { context, calls } = answerContext({ board, identity });
  await saveBoardAnswer(context, valid);
  assert.equal(board.getTask(organizationId, task.id, Date.now())!.lifecycle.state, 'claimed');
  assert.deepEqual(calls.map(({ method }) => method), ['update']);
  assert.match(JSON.stringify(calls[0]!.args.blocks), /Answered by Owner/);

  await saveBoardAnswer(context, valid);
  assert.deepEqual(calls.map(({ method }) => method), ['update', 'update'], 'a retried delivery of the same form writes nothing more and says nothing');
  assert.equal((await board.listMessages(organizationId, task.id)).filter(({ kind }) => kind === 'answer').length, 1);
});

test('two people answer at once: the first answer stands, and the second hears the question was answered', async () => {
  const { board, identity, organizationId } = await gatewayStores();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const metadata = metadataOf(boardAnswerReceiptNow(gatewayClick(task, messageTs), { board, identity }, T0 + 10));
  const first = gatewaySubmission(metadata, 'eu', 'U1', 'V1');
  const second = gatewaySubmission(metadata, 'us', 'U2', 'V2');
  // Both passed the receipt before either was saved.
  assert.equal(boardAnswerReceiptNow(first, { board, identity }, T0 + 10), undefined);
  assert.equal(boardAnswerReceiptNow(second, { board, identity }, T0 + 10), undefined);
  const { context, calls } = answerContext({ board, identity });
  await Promise.all([saveBoardAnswer(context, first), saveBoardAnswer(context, second)]);
  const answers = (await board.listMessages(organizationId, task.id)).filter(({ kind }) => kind === 'answer');
  assert.equal(answers.length, 1, 'one answer, never two');
  const notice = calls.find(({ method }) => method === 'postEphemeral');
  assert.ok(notice, 'the later one is told');
  assert.equal(notice.args.text, 'This question was already answered or withdrawn.');
  assert.equal(notice.args.user, answers[0]!.author.kind === 'member' && answers[0]!.author.membershipId === 'mem_U2' ? 'U1' : 'U2');
  assert.equal(notice.args.thread_ts, THREAD_TS);
});

test('a click or answer is refused for anyone but a full member, anywhere but the question\'s own message, and for a closed question', async () => {
  const { board, identity, organizationId } = await gatewayStores();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const read = { board, identity };
  const opens = (delivery: GatewayUiActionDelivery, at = T0 + 10) => boardAnswerReceiptNow(delivery, read, at) !== undefined;

  assert.equal(opens(gatewayClick(task, messageTs)), true);
  assert.equal(opens(gatewayClick(task, messageTs, 'U9')), false, 'no Chickpea member');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { workspaceId: 'T9' })), false, 'another workspace');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { channelId: 'C0OTHER' })), false, 'another Channel');
  assert.equal(opens(gatewayClick(task, '1800000009.000001')), false, 'another message');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { threadTs: '1800000009.000009' })), false, 'another thread');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { threadTs: null })), false, 'no thread');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { isEphemeral: true })), false, 'a private copy');
  assert.equal(opens(gatewayClick(task, messageTs, 'U1', { value: `${task.id}:bq_00000000-0000-4000-8000-00000000dead` })), false, 'another question');
  assert.equal(opens(gatewayClick(task, messageTs), T0 + 2 + BOARD_ASK_TTL_MS), false, 'an expired question');

  const metadata = metadataOf(boardAnswerReceiptNow(gatewayClick(task, messageTs), read, T0 + 10));
  const refusedFor = async (slack: Parameters<typeof answerContext>[1], userId = 'U1') => {
    const { context, calls } = answerContext(read, slack);
    await saveBoardAnswer(context, gatewaySubmission(metadata, `eu ${FAKE_KEY}`, userId, `V_${keys++}`));
    assert.equal(board.getTask(organizationId, task.id, Date.now())!.lifecycle.state, 'needs_input', 'nothing was written');
    assert.equal(calls.some(({ method }) => method === 'update'), false, 'the card is untouched');
    return String(calls.find(({ method }) => method === 'postEphemeral')?.args.text);
  };
  const fullMembersOnly = 'Only full members of this workspace can answer Work board questions.';
  assert.equal(await refusedFor({ people: { U1: { restricted: true } } }), fullMembersOnly, 'a guest');
  assert.equal(await refusedFor({ people: { U1: { ultraRestricted: true } } }), fullMembersOnly, 'a single-Channel guest');
  assert.equal(await refusedFor({ people: { U1: { bot: true } } }), fullMembersOnly, 'a bot');
  assert.equal(await refusedFor({ people: { U1: { deleted: true } } }), fullMembersOnly, 'a deactivated person');
  assert.equal(await refusedFor({ people: { U1: { teamId: 'T9' } } }), fullMembersOnly, 'a person from another organization');
  assert.equal(await refusedFor({ people: { U1: { stranger: true } } }), fullMembersOnly, 'a Slack Connect stranger');
  const notPublic = 'Work board questions can be answered only in public Channels, and this Channel is not public now.';
  assert.equal(await refusedFor({ channel: { private: true } }), notPublic);
  assert.equal(await refusedFor({ channel: { shared: true } }), notPublic);
  assert.equal(await refusedFor({ channel: { archived: true } }), notPublic);
  const unavailable = await refusedFor({ channel: 'unavailable' });
  assert.match(unavailable, /^Slack could not confirm this Channel right now, so your answer was not saved\./, 'Slack with no answer refuses');
  assert.match(unavailable, /> eu /, 'and gives the person their answer back');
  assert.ok(!unavailable.includes(FAKE_KEY), 'without the credential');
  assert.equal(await refusedFor({}, 'U9'), 'Only people in this workspace who use Chickpea can answer Work board questions.');

  // The task closes under an open form: the answer is refused, and the question's card loses its button.
  await board.updateTask({ organizationId, taskId: task.id, actor: ALICE, idempotencyKey: key(), at: Date.now(), action: 'cancel' });
  const { context, calls } = answerContext(read);
  await saveBoardAnswer(context, gatewaySubmission(metadata, 'eu', 'U1', 'V_closed'));
  assert.equal(calls.find(({ method }) => method === 'postEphemeral')?.args.text, 'This task is closed, so the question no longer takes answers.');
  assert.match(JSON.stringify(calls.find(({ method }) => method === 'update')?.args.blocks), /This question is closed: its task is closed\./);
  assert.ok(!JSON.stringify(calls.find(({ method }) => method === 'update')?.args.blocks).includes(BOARD_ANSWER_ACTION_ID));
});

test('a click on an expired question opens nothing; its card loses its button, and the person hears why', async () => {
  const { board, identity, organizationId } = await gatewayStores();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const { context, calls } = answerContext({ board, identity });
  const late = T0 + 2 + BOARD_ASK_TTL_MS + 1;
  const realNow = Date.now;
  Date.now = () => late;
  try {
    await explainBoardAnswerClick(context, gatewayClick(task, messageTs));
  } finally {
    Date.now = realNow;
  }
  assert.equal(calls.find(({ method }) => method === 'postEphemeral')?.args.text, 'This question expired without an answer.');
  const redraw = calls.find(({ method }) => method === 'update')!;
  assert.deepEqual([redraw.args.channel, redraw.args.ts], [CHANNEL, messageTs]);
  assert.match(JSON.stringify(redraw.args.blocks), /This question expired without an answer\./);
  assert.match(JSON.stringify(redraw.args.blocks), /Which region first/, 'the question stays, read from the timeline');
});

/** The context's reads fail as named; its writes go through as before. */
function failReads(context: BoardAnswerContext, failing: { board?: Error; identity?: Error }): void {
  const { board, identity } = context.stores;
  context.stores = {
    board: {
      getTask: (...args) => failing.board ? Promise.reject(failing.board) : board.getTask(...args),
      listMessages: (...args) => board.listMessages(...args),
      answerTask: (...args) => board.answerTask(...args),
    },
    identity: {
      resolveSlackIdentity: (...args) => failing.identity ? Promise.reject(failing.identity) : identity.resolveSlackIdentity(...args),
    },
  };
}

test('a store that cannot say refuses the answer and gives it back, never reading as a refusal for good', async () => {
  const { board, identity, organizationId } = await gatewayStores();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const metadata = metadataOf(boardAnswerReceiptNow(gatewayClick(task, messageTs), { board, identity }, T0 + 10));
  const updating = /^The work board is updating, so your answer was not saved\. Try again in a few minutes\./;
  const failed = /^Your answer was not saved\. Try again in a moment\./;
  const cases: Array<[string, { board?: Error; identity?: Error }, RegExp]> = [
    ['the board is updating', { board: new BoardStoreUpdatingError() }, updating],
    ['the board read failed', { board: new Error('SQLITE_BUSY') }, failed],
    ['the identity read failed', { identity: new Error('timeout') }, failed],
  ];
  for (const [what, failing, says] of cases) {
    const { context, calls } = answerContext({ board, identity });
    failReads(context, failing);
    await saveBoardAnswer(context, gatewaySubmission(metadata, `eu first\nthen us ${FAKE_KEY}`, 'U1', `V_${keys++}`));
    const notice = calls.find(({ method }) => method === 'postEphemeral');
    assert.ok(notice, what);
    const text = String(notice.args.text);
    assert.match(text, says, what);
    assert.match(text, /Your answer, so you can send it again:\n> eu first\n> then us /, `${what}: the answer comes back`);
    assert.ok(!text.includes(FAKE_KEY), `${what}: without the credential`);
    assert.equal(notice.args.thread_ts, THREAD_TS, what);
    assert.equal(calls.some(({ method }) => method === 'update'), false, `${what}: the card is untouched`);
    assert.equal(board.getTask(organizationId, task.id, Date.now())!.lifecycle.state, 'needs_input', `${what}: nothing was written`);
  }

  // At receipt, the form stays open with what the person typed, and says why.
  const busy = { board: { getTask: () => { throw new BoardStoreUpdatingError(); } }, identity };
  assert.deepEqual(boardAnswerReceiptNow(gatewaySubmission(metadata, 'eu'), busy, T0 + 10)?.interaction.responseAction, {
    response_action: 'errors',
    errors: { [BOARD_ANSWER_BLOCK_ID]: 'The work board is updating, so your answer was not saved. Try again in a few minutes.' },
  });
  assert.equal(boardAnswerReceiptNow(gatewayClick(task, messageTs), busy, T0 + 10), undefined, 'a click is admitted, and told to press again');
  const { context, calls } = answerContext({ board, identity });
  failReads(context, { board: new Error('SQLITE_BUSY') });
  await explainBoardAnswerClick(context, gatewayClick(task, messageTs));
  assert.equal(calls.find(({ method }) => method === 'postEphemeral')?.args.text, 'The answer form did not open. Press Answer again.');
});

test('a question card and its form stay within Slack\'s section cap however far the asker\'s name escapes', async () => {
  const logic = new BoardStoreLogic(openStateDb(':memory:'));
  const heavy: BoardActor = { ...ALICE, name: '&'.repeat(80), holderLabel: '<'.repeat(80) };
  const { task: created } = await logic.createTask({
    organizationId: 'org_1', actor: ONCALL, idempotencyKey: key(), at: T0,
    scope: { kind: 'channel', workspaceId: WORKSPACE, channelId: CHANNEL }, sourceVisibility: 'public',
    title: '&'.repeat(200), slackBinding: { workspaceId: WORKSPACE, channelId: CHANNEL, threadTs: THREAD_TS },
  });
  logic.claimTask({ organizationId: 'org_1', taskId: created.id, actor: heavy, idempotencyKey: key(), at: T0 + 1 });
  const { task } = logic.askTask({
    organizationId: 'org_1', taskId: created.id, actor: heavy, idempotencyKey: key(), at: T0 + 2, question: '<&>'.repeat(1_000),
  });
  const question = questionOf(task);
  const sections = (blocks: Array<Record<string, unknown>>) => blocks
    .filter(({ type }) => type === 'section').map((block) => (block.text as { text: string }).text);
  for (const state of [
    { is: 'open' as const },
    { is: 'answered' as const, by: { kind: 'member' as const, membershipId: 'mem_bob', label: '&'.repeat(200) }, answer: '<'.repeat(3_000) },
  ]) {
    const message = boardAskMessage(task, question, state);
    assert.deepEqual(checkSlackBlocks(message.blocks, { text: message.text }).ok, true, state.is);
    assert.ok(sections(message.blocks).every((text) => text.length < 3_000), state.is);
  }
  const card = sections(boardAskMessage(task, question, { is: 'open' }).blocks)[0]!;

  // The form shows the question as its card does, never more.
  await drainBoardOutbox(drainDeps(logic, slackBot(), T0 + 3));
  const posted = logic.getTask('org_1', task.id, T0 + 3)!;
  const owner = await createSlackOwner(promiseBackedStatePort(buildTagStateStores(new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage()),
    {} as PlatformEnv, { gatewayLeaseOwner: 'heavy' }).identity) as unknown as IdentityStore, { teamId: WORKSPACE, userId: 'U1' });
  const identity = { resolveSlackIdentity: () => ({ ...owner, membership: { ...owner.membership, organizationId: 'org_1' } }) };
  const opened = boardAnswerReceiptNow(gatewayClick(posted, questionOf(posted).askMessageTs!), { board: logic, identity }, T0 + 10);
  const view = opened?.interaction.openView as { blocks: Array<Record<string, unknown>> } | undefined;
  assert.ok(view, 'the form opens');
  // The input's ids are the form's own; every block shown is checked.
  assert.deepEqual(checkSlackBlocks(view.blocks.filter(({ type }) => type !== 'input'), { surface: 'modal' }).issues, []);
  const [formQuestion] = sections(view.blocks);
  assert.ok(formQuestion!.length < 3_000);
  assert.equal(formQuestion!.split('\n').slice(1).join('\n'), card.split('\n').slice(1).join('\n'), 'the same question text as the card');
});

test('only the Answer button carries a board question\'s value; any other button with one is refused', () => {
  const taskId = 'bt_00000000-0000-4000-8000-000000000001';
  const value = `${taskId}:bq_00000000-0000-4000-8000-000000000002`;
  const card = (actionId: string) => [{
    type: 'actions', block_id: `${BOARD_BLOCK_ID_PREFIX}ask.${taskId}.actions`,
    elements: [{ type: 'button', action_id: actionId, text: { type: 'plain_text', text: 'Answer' }, value }],
  }];
  assert.deepEqual(checkSlackBlocks(card(BOARD_ANSWER_ACTION_ID)).issues, []);
  for (const actionId of ['chickpea.host.v1.approval.0', 'chickpea.ui.v1.board_answer.0', 'chickpea.host.v1.board_answer.1']) {
    assert.ok(checkSlackBlocks(card(actionId)).issues.some((issue) => /value is not a structural host value/.test(issue)), actionId);
  }
});

// The state Durable Object's own wiring, as production code (TagStateStore's methods, transpiled).

const cloudflare = ts.createSourceFile(
  'cloudflare.ts', readFileSync(new URL('../src/cloudflare.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true,
);
const stateClass = cloudflare.statements.find((node): node is ts.ClassDeclaration =>
  ts.isClassDeclaration(node) && node.name?.text === 'TagStateStore')!;
const stateMethods = (names: string[]) => names.map((name) => {
  const method = stateClass.members.find((member) => ts.isMethodDeclaration(member) && member.name.getText(cloudflare) === name);
  assert.ok(method, `production method ${name} exists`);
  return method.getText(cloudflare);
}).join('\n');
const MODAL_IMPORT = "import('./slack/board-ask-modal.ts')";
const stateProbeCode = ts.transpileModule(
  `class StateProbe { ${stateMethods(['buildStores', 'armBoardDrain', 'admitGatewayDelivery', 'boardAnswerReceiptFor'])} }\nStateProbe`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
assert.ok(stateProbeCode.includes(MODAL_IMPORT), 'the receipt loads the form module lazily');

type StateProbe = {
  admitGatewayDelivery(delivery: GatewayUiActionDelivery | GatewayViewSubmissionDelivery): Promise<{ ok: boolean; value?: unknown }>;
};

/** A state store built and answering as TagStateStore does, recording each alarm it arms. */
async function stateStoreProbe() {
  const Probe = vm.runInNewContext(stateProbeCode.replaceAll(MODAL_IMPORT, 'loadBoardAskModal()'), {
    Date, Math, console: { warn() {} },
    buildTagStateStores, GATEWAY_HTTP_SETTING, parseHttpDeliveryState, gatewayUiReceiptNow, isBoardAnswerDelivery,
    loadKeyFormFor: async () => undefined,
    loadBoardAskModal: () => import('../src/slack/board-ask-modal.ts'),
  }) as new () => StateProbe & { buildStores(db: DoSqlStateDb): TagStateStores };
  const arms: Array<{ at: number; admission: boolean }> = [];
  const probe = Object.assign(new Probe(), {
    env: {}, instanceId: 'board-ask-probe',
    admissionWakeAt: () => 0,
    wakeRunnerAtReceipt() {},
    armAlarmNoLaterThan: async (at: number, admission = false) => { arms.push({ at, admission }); },
  });
  const stores = probe.buildStores(new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage()));
  Object.assign(probe, {
    call: <T>(fn: (value: TagStateStores) => T) => {
      try {
        return { ok: true, value: fn(stores) };
      } catch {
        return { ok: false, error: { code: 'internal', message: 'failed' } };
      }
    },
  });
  const owner = await createSlackOwner(promiseBackedStatePort(stores.identity) as unknown as IdentityStore, { teamId: WORKSPACE, userId: 'U1' });
  return { probe, stores, arms, board: await stores.board(), organizationId: owner.membership.organizationId };
}

test('the state Durable Object\'s receipt opens the form and keeps a refused answer open from its own tables', async () => {
  const { probe, stores, arms, board, organizationId } = await stateStoreProbe();
  const { task, messageTs } = await postedQuestion(board, organizationId);

  const opened = await probe.admitGatewayDelivery(gatewayClick(task, messageTs));
  assert.equal(opened.ok, true);
  const receipt = opened.value as ReturnType<typeof boardAnswerReceiptNow>;
  assert.equal((receipt?.interaction.openView as { callback_id?: string }).callback_id, BOARD_ANSWER_CALLBACK_ID);
  const metadata = metadataOf(receipt);
  assert.equal(JSON.parse(metadata).threadTs, THREAD_TS);
  assert.equal(stores.gatewayInbox.hasPending(), false, 'an opened form admits nothing');
  assert.deepEqual(arms, [], 'and wakes nothing');

  const blank = await probe.admitGatewayDelivery(gatewaySubmission(metadata, ' '));
  assert.deepEqual((blank.value as ReturnType<typeof boardAnswerReceiptNow>)?.interaction.responseAction, {
    response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: 'Type an answer before you send it.' },
  });
  const moved = JSON.stringify({ ...JSON.parse(metadata), threadTs: '1800000009.000009' });
  assert.deepEqual((await probe.admitGatewayDelivery(gatewaySubmission(moved, 'eu'))).value, {
    outcome: 'accepted',
    interaction: { responseAction: { response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: 'This question can\'t be answered here anymore.' } } },
  }, 'a form naming another thread is refused');
  assert.equal(stores.gatewayInbox.hasPending(), false);

  assert.equal((await probe.admitGatewayDelivery(gatewayClick(task, messageTs, 'U9'))).value, 'accepted',
    'a refused click goes to the inbox, which says why');
  assert.equal((await probe.admitGatewayDelivery(gatewaySubmission(metadata, 'eu', 'U1', 'V9'))).value, 'accepted',
    'a valid answer goes to the inbox, which saves it');
  assert.equal(stores.gatewayInbox.hasPending(), true);
  assert.deepEqual(arms.map(({ admission }) => admission), [true, true], 'each admission arms the alarm');
});

test('an answer saved through the state Durable Object\'s own ports arms its alarm for the task card it redraws', async () => {
  const { stores, arms, board, organizationId } = await stateStoreProbe();
  const { task, messageTs } = await postedQuestion(board, organizationId);
  const metadata = metadataOf(boardAnswerReceiptNow(gatewayClick(task, messageTs), { board, identity: stores.identity }, T0 + 10));
  assert.equal(board.nextOutboxDueAt(), undefined, 'nothing waits to post');

  // The ports the gateway's inbox drain saves through (drainGatewayInbox).
  const local = localGatewayAppStores(stores);
  const { context, calls } = answerContext({ board, identity: stores.identity });
  context.stores = { board: local.board, identity: local.identity };
  await context.stores.board.getTask(organizationId, task.id, Date.now());
  assert.equal(arms.length, 0, 'a read arms nothing');
  const before = Date.now();
  await saveBoardAnswer(context, gatewaySubmission(metadata, 'eu'));
  assert.equal(board.getTask(organizationId, task.id, Date.now())!.lifecycle.state, 'claimed');
  assert.ok(calls.some(({ method }) => method === 'update'), 'the question\'s card shows the answer');
  const due = board.nextOutboxDueAt();
  assert.ok(due !== undefined && board.listDueOutbox(due).some(({ row }) => row.kind === 'card' && row.taskId === task.id),
    'the task card waits to redraw');
  assert.equal(arms.length, 1, 'the write arms the alarm once');
  assert.ok(arms[0]!.at >= before && arms[0]!.at <= Math.max(Date.now(), due), 'no later than the card is due');
  assert.equal(arms[0]!.admission, false);
});

// Plain replies are untouched: the thread's Agent still answers them.

test('a plain reply in a thread with a question still routes to the thread\'s Agent', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const oncall = await config.createAgent({
    id: 'agent_oncall', name: 'Oncall', instructions: 'Triage.', enabled: true, lifecycle: 'active',
    creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins', model: 'local-stub/oncall',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
    slackPresence: {
      requestedHandle: 'oncall', normalizedHandle: 'oncall', desiredState: 'active', health: 'healthy', userGroupId: 'SONCALL',
      avatar: { kind: 'generated', revision: 1, seed: 'oncall', url: 'https://example.com/oncall.svg' },
    },
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', defaultAgentId: 'agent_default', runtimeContract: 'legacy' });
  await config.putAgentChannelGrant({
    workspaceId: WORKSPACE, channelId: CHANNEL, agentId: oncall.id, status: 'active',
    createdByMembershipId: 'membership_owner', channelLabel: 'eng', channelIsPrivate: false,
  }, undefined, 'system');
  const turn = (patch: Partial<NormalizedSlackTurn>): NormalizedSlackTurn => ({
    workspaceId: WORKSPACE, channelId: CHANNEL, eventId: 'Ev1', text: '<!subteam^SONCALL|@oncall> the deploy check is flaky',
    userId: 'U1', messageTs: THREAD_TS, threadTs: THREAD_TS, source: 'agent_mention', channelType: 'channel', contextMode: 'channel_history', ...patch,
  });
  const actor = { channelMember: true, fullMember: true };
  try {
    assert.equal((await resolveAgentRoute({ turn: turn({}), surface: 'channel', actor, config })).kind, 'routed');
    // The board's posts in the thread, and an answer through the form, change nothing here: they are host code's.
    const reply = await resolveAgentRoute({
      turn: turn({ eventId: 'Ev2', messageTs: '1800000003.000100', text: 'eu first', source: 'implicit_thread_reply', contextMode: 'thread' }),
      surface: 'channel', actor, config,
    });
    assert.equal(reply.kind, 'routed');
    if (reply.kind === 'routed') assert.deepEqual([reply.source, reply.assignment.agentId], ['thread_owner', oncall.id]);
  } finally {
    config.close();
  }
});
