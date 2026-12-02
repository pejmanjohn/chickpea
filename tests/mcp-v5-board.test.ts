import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { BoardStoreUpdatingError } from '../src/board/errors.ts';
import { SqliteBoardStore } from '../src/board/store.ts';
import type { BoardActor, BoardStore, BoardTaskId } from '../src/board/types.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { getBoardTask, type BoardTiming } from '../src/management/mcp-v5/board.ts';
import { FIVE_ZERO_TOOLS, servedToolNames } from '../src/management/mcp-v5/tools.ts';
import { FROZEN_MCP_SURFACE, NEXT_ONLY_NAMES, nextOnlyNameIn } from '../src/management/mcp-v5/surface.ts';
import type { ManagementActorContext } from '../src/management/types.ts';
import type { SlackChannel } from '../src/slack/transport/types.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Task = Record<string, unknown> & {
  taskId: string;
  state: string;
  where: { kind: string; channelId?: string };
  holder?: { name: string; you: boolean };
  createdBy: { name: string; you: boolean };
};
type Who = 'owner' | 'member';

const BOARD_TOOLS = [
  'list_board_tasks', 'get_board_task', 'create_board_task', 'claim_board_task', 'update_board_task', 'ask_board_task',
  'complete_board_task',
] as const;
const MUTATING = ['create_board_task', 'claim_board_task', 'update_board_task', 'ask_board_task', 'complete_board_task'];

/** Slack as it is now; tests change it in place. */
interface Slack {
  channels: Record<string, Omit<SlackChannel, 'id'>>;
  /** The Channels Slack shows each person in, or unavailable. */
  directory: Record<Who, string[]> | 'unavailable';
  reads: string[];
}

function slack(): Slack {
  return {
    channels: {
      C_ENG: { name: 'eng', private: false, member: true, archived: false },
      C_OPS: { name: 'ops', private: false, member: true, archived: false },
      G_SECRET: { name: 'secret', private: true, member: true, archived: false },
      C_GROUP: { name: 'mpdm-a--b', private: false, member: true, archived: false, mpim: true },
      C_SHARED: { name: 'partners', private: false, member: true, archived: false, shared: true },
    },
    directory: {
      owner: ['C_ENG', 'C_OPS', 'G_SECRET', 'C_GROUP', 'C_SHARED', 'D_OWNER'],
      member: ['C_ENG', 'G_SECRET', 'C_GROUP', 'C_SHARED'],
    },
    reads: [],
  };
}

/**
 * One workspace with an Owner and, by default, a Member (the fixture's Admin,
 * demoted). `board` wraps the store each test reads, to fail it on purpose.
 */
async function world(t: TestContext, suffix: string, options: { admin?: boolean; board?: (store: BoardStore) => BoardStore } = {}) {
  const share = slack();
  const store = new SqliteBoardStore(':memory:');
  t.after(() => store.close());
  const ids = new Map<string, Who>();
  const f = await createManagementAdapterFixture(suffix, () => ({
    board: options.board ? options.board(store) : store,
    slackFacts: async () => ({
      async lookupChannel(channelId: string) {
        share.reads.push(`lookup:${channelId}`);
        const channel = share.channels[channelId];
        if (!channel) throw new Error('channel_not_found');
        return { id: channelId, ...channel };
      },
      async listMemberChannels() {
        return new Set(Object.keys(share.channels));
      },
    }),
    discoverSlackChannels: async (actor) => {
      share.reads.push('directory');
      if (share.directory === 'unavailable') throw new Error('slack down');
      const who = ids.get(actor.membershipId)!;
      return {
        truncated: false,
        channels: share.directory[who].map((id) => ({
          id,
          name: share.channels[id]?.name ?? id,
          isPrivate: share.channels[id]?.private === true,
          isMember: true,
        })),
      };
    },
  }));
  t.after(() => f.close());
  ids.set(f.owner.membership.id, 'owner');
  ids.set(f.admin.membership.id, 'member');
  if (!options.admin) {
    await f.identity.updateMembershipAuthority({
      membershipId: f.admin.membership.id,
      role: 'member',
      actorMembershipId: f.owner.membership.id,
      correlationId: `${suffix}-demotion`,
      authenticationSurface: 'better_auth',
      reasonCode: 'board_test',
    });
  }
  const person = (who: Who) => who === 'member' ? f.admin : f.owner;
  const context = (who: Who): ManagementActorContext => ({
    userId: person(who).user.id,
    membershipId: person(who).membership.id,
    organizationId: person(who).membership.organizationId,
    origin: { kind: 'mcp', clientId: `client_${suffix}_${who}` },
  });
  const caller = (who: Who) => {
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: person(who).binding.betterAuthUserId ?? 'ba_owner',
      userId: person(who).user.id,
      membershipId: person(who).membership.id,
      organizationId: person(who).membership.organizationId,
      role: who,
      clientId: `client_${suffix}_${who}`,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test' }),
      { legacy: 'stateless' },
    );
    return async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
      const response = await handler.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }));
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
      return (JSON.parse(json) as { result: ToolResult }).result;
    };
  };
  const workspaceId = f.owner.user.slackTeamId!;
  let keys = 0;
  const key = () => `key_${++keys}`;
  return {
    f, share, store, workspaceId, key, context,
    owner: caller('owner'),
    member: caller('member'),
    organizationId: f.owner.membership.organizationId,
    actor: (who: Who): BoardActor => ({ kind: 'member', membershipId: person(who).membership.id, label: who }),
  };
}

type World = Awaited<ReturnType<typeof world>>;

function ok(result: ToolResult): Record<string, unknown> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function refused(result: ToolResult): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.structuredContent!.error!;
}

async function create(w: World, who: Who, args: Record<string, unknown> = {}): Promise<Task> {
  const call = who === 'owner' ? w.owner : w.member;
  return ok(await call('create_board_task', { title: 'Fix the flaky deploy check', idempotencyKey: w.key(), ...args })).task as Task;
}

async function listed(w: World, who: Who, args: Record<string, unknown> = {}): Promise<{ tasks: Task[]; complete: boolean; nextCursor?: string }> {
  return ok(await (who === 'owner' ? w.owner : w.member)('list_board_tasks', args)) as { tasks: Task[]; complete: boolean };
}

async function get(w: World, who: Who, taskId: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (who === 'owner' ? w.owner : w.member)('get_board_task', { taskId, ...args });
}

// The seven tools.

test('a task goes from create to claim, progress and complete, and its timeline reads in order from a seq', async (t) => {
  const w = await world(t, 'journey');
  const task = await create(w, 'owner', { channelId: '#eng', body: 'One run in five fails.', labels: { area: 'ci' } });
  assert.deepEqual(task.where, { kind: 'channel', channelId: 'C_ENG', channelName: 'eng' });
  assert.equal(task.state, 'open');
  assert.equal(task.ready, true);
  assert.deepEqual(task.createdBy, { name: 'Owner', you: true });

  const claim = ok(await w.member('claim_board_task', { taskId: task.taskId, holderLabel: 'Claude Code on my laptop', idempotencyKey: w.key() }));
  assert.equal(claim.claimed, true);
  const claimed = claim.task as Task;
  assert.equal(claimed.state, 'claimed');
  assert.deepEqual(claimed.holder, { name: 'Claude Code on my laptop', you: true });
  assert.ok(typeof claimed.leaseExpiresAt === 'string');

  const seenByOwner = ok(await get(w, 'owner', task.taskId)).task as Task;
  assert.deepEqual(seenByOwner.holder, { name: 'Claude Code on my laptop', you: false }, 'others see the label, never an ID');

  ok(await w.member('update_board_task', {
    taskId: task.taskId, action: 'progress', text: 'Found the race', percent: 40, data: { pr: 'https://example.test/pr/1' }, idempotencyKey: w.key(),
  }));
  const done = ok(await w.member('complete_board_task', { taskId: task.taskId, outcome: 'Fixed in PR 1.', idempotencyKey: w.key() }));
  assert.equal((done.task as Task).state, 'done');
  assert.equal((done.task as Task).outcome, 'Fixed in PR 1.');

  const all = ok(await get(w, 'member', task.taskId)) as { messages: Array<{ seq: number; kind: string; data?: unknown }>; lastSeq: number };
  assert.deepEqual(all.messages.map(({ seq, kind }) => [seq, kind]), [[1, 'claim'], [2, 'progress'], [3, 'outcome']]);
  assert.deepEqual(all.messages[1]!.data, { pr: 'https://example.test/pr/1', percent: 40 });
  assert.equal(all.lastSeq, 3);
  const after = ok(await get(w, 'member', task.taskId, { sinceSeq: 1 })) as { messages: Array<{ seq: number }>; lastSeq: number };
  assert.deepEqual(after.messages.map(({ seq }) => seq), [2, 3]);
  const none = ok(await get(w, 'member', task.taskId, { sinceSeq: 3 })) as { messages: unknown[]; lastSeq: number };
  assert.deepEqual(none.messages, []);
  assert.equal(none.lastSeq, 3);
});

test('list shows your personal tasks and your public Channels\' tasks, filtered by state, assignee, labels and Channel', async (t) => {
  const w = await world(t, 'list');
  const mine = await create(w, 'member', { title: 'Personal', assignee: 'me' });
  const eng = await create(w, 'member', { channelId: 'C_ENG', labels: { area: 'ci' } });
  await create(w, 'owner', { channelId: 'C_OPS' });
  const ownersOwn = await create(w, 'owner', { title: 'Owner only' });

  const all = await listed(w, 'member');
  assert.deepEqual(new Set(all.tasks.map(({ taskId }) => taskId)), new Set([mine.taskId, eng.taskId]),
    'never another person\'s personal task, nor a Channel they are not in');
  assert.equal(all.complete, true);
  assert.deepEqual((await listed(w, 'member', { scope: 'personal' })).tasks.map(({ taskId }) => taskId), [mine.taskId]);
  assert.deepEqual((await listed(w, 'member', { channelId: '#eng' })).tasks.map(({ taskId }) => taskId), [eng.taskId]);
  assert.deepEqual((await listed(w, 'member', { assignee: 'me' })).tasks.map(({ taskId }) => taskId), [mine.taskId]);
  assert.deepEqual((await listed(w, 'member', { labels: { area: 'ci' } })).tasks.map(({ taskId }) => taskId), [eng.taskId]);
  assert.deepEqual((await listed(w, 'member', { labels: { area: 'web' } })).tasks, []);
  assert.ok((await listed(w, 'owner')).tasks.some(({ taskId }) => taskId === ownersOwn.taskId));
  assert.equal(refused(await w.member('list_board_tasks', { channelId: 'C_OPS' })).code, 'not_allowed');

  ok(await w.member('claim_board_task', { taskId: eng.taskId, idempotencyKey: w.key() }));
  assert.deepEqual((await listed(w, 'member', { state: 'claimed' })).tasks.map(({ taskId }) => taskId), [eng.taskId]);
  assert.deepEqual((await listed(w, 'member', { state: 'ready' })).tasks.map(({ taskId }) => taskId), [mine.taskId]);

  const first = await listed(w, 'member', { limit: 1 });
  assert.equal(first.tasks.length, 1);
  assert.ok(first.nextCursor);
  const second = await listed(w, 'member', { limit: 1, cursor: first.nextCursor });
  assert.equal(second.tasks.length, 1);
  assert.notEqual(second.tasks[0]!.taskId, first.tasks[0]!.taskId);
  assert.equal(second.nextCursor, undefined, 'two tasks, two pages');
});

test('claim without a taskId takes the oldest ready matching task, replays by its key, and says when none is ready', async (t) => {
  const w = await world(t, 'claim-next');
  const first = await create(w, 'owner', { channelId: 'C_ENG', labels: { area: 'ci' } });
  const blocked = await create(w, 'owner', { channelId: 'C_ENG', labels: { area: 'ci' }, dependsOn: [first.taskId] });
  const later = await create(w, 'owner', { channelId: 'C_ENG', labels: { area: 'web' } });
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockedBy, [first.taskId]);

  const key = w.key();
  const taken = ok(await w.member('claim_board_task', { labels: { area: 'ci' }, idempotencyKey: key }));
  assert.equal((taken.task as Task).taskId, first.taskId);
  const again = ok(await w.member('claim_board_task', { labels: { area: 'ci' }, idempotencyKey: key }));
  assert.equal((again.task as Task).taskId, first.taskId);
  assert.equal(again.replayed, true);

  const none = ok(await w.member('claim_board_task', { labels: { area: 'ci' }, idempotencyKey: w.key() }));
  assert.deepEqual({ claimed: none.claimed, task: none.task }, { claimed: false, task: undefined }, 'the blocked one waits');

  ok(await w.member('complete_board_task', { taskId: first.taskId, idempotencyKey: w.key() }));
  const unblocked = ok(await w.member('claim_board_task', { channelId: 'C_ENG', idempotencyKey: w.key() }));
  assert.equal((unblocked.task as Task).taskId, blocked.taskId, 'oldest ready first');
  const last = ok(await w.member('claim_board_task', { idempotencyKey: w.key() }));
  assert.equal((last.task as Task).taskId, later.taskId);
  assert.equal(refused(await w.member('claim_board_task', { taskId: later.taskId, labels: { a: 'b' }, idempotencyKey: w.key() })).code,
    'invalid_input', 'filters go only with a claim of the next task');
});

test('a create retried with its key returns the same task; the key never names another call', async (t) => {
  const w = await world(t, 'create-replay');
  const key = w.key();
  const first = ok(await w.member('create_board_task', { title: 'Once', idempotencyKey: key }));
  const second = ok(await w.member('create_board_task', { title: 'Once', idempotencyKey: key }));
  assert.equal((second.task as Task).taskId, (first.task as Task).taskId);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  const ownerSame = ok(await w.owner('create_board_task', { title: 'Once', idempotencyKey: key }));
  assert.notEqual((ownerSame.task as Task).taskId, (first.task as Task).taskId, 'keys are per person');
});

test('get_board_task waits for a new message, checking who may see the task once before it waits', async (t) => {
  const w = await world(t, 'wait');
  const task = await create(w, 'owner', { channelId: 'C_ENG' });
  ok(await w.member('claim_board_task', { taskId: task.taskId, idempotencyKey: w.key() }));
  const deps = { service: w.f.service, context: async () => w.context('owner') };
  let now = 0;
  let sleeps = 0;
  const timing: BoardTiming = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      sleeps += 1;
      if (sleeps === 2) {
        await w.store.updateTask({
          organizationId: w.organizationId, actor: w.actor('member'), idempotencyKey: 'note-during-wait', at: Date.now(),
          taskId: task.taskId as BoardTaskId, action: 'note', text: 'Halfway',
        });
      }
    },
  };
  w.share.reads.length = 0;
  const arrived = await getBoardTask(deps, { taskId: task.taskId, sinceSeq: 1, waitSeconds: 20 }, timing);
  assert.deepEqual(arrived.messages.map(({ seq, text }) => [seq, text]), [[2, 'Halfway']]);
  assert.equal(arrived.lastSeq, 2);
  assert.equal(sleeps, 2);
  assert.deepEqual(w.share.reads, ['directory', 'lookup:C_ENG'], 'Slack is asked once, before the wait');

  now = 0;
  sleeps = 0;
  const quiet = await getBoardTask(deps, { taskId: task.taskId, sinceSeq: 2, waitSeconds: 3 }, timing);
  assert.deepEqual(quiet.messages, []);
  assert.equal(sleeps, 3, 'bounded by waitSeconds');
  assert.ok(now <= 3_000);
});

test('ask_board_task asks on a task tied to a Slack thread and refuses one that is not', async (t) => {
  const w = await world(t, 'ask');
  const { task: bound } = await w.store.createTask({
    organizationId: w.organizationId, actor: w.actor('owner'), idempotencyKey: 'bound', at: Date.now(),
    scope: { kind: 'channel', workspaceId: w.workspaceId, channelId: 'C_ENG' }, sourceVisibility: 'public',
    title: 'Pick the release name', slackBinding: { workspaceId: w.workspaceId, channelId: 'C_ENG', threadTs: '1800000000.000100' },
  });
  ok(await w.member('claim_board_task', { taskId: bound.id, idempotencyKey: w.key() }));
  const asked = ok(await w.member('ask_board_task', { taskId: bound.id, question: 'Which name?', idempotencyKey: w.key() }));
  const task = asked.task as Task & { question?: { text: string; questionId: string }; slackUrl?: string };
  assert.equal(task.state, 'needs_input');
  assert.equal(task.question?.text, 'Which name?');
  assert.match(task.question!.questionId, /^bq_/);
  assert.equal(task.slackUrl, 'https://slack.com/archives/C_ENG/p1800000000000100');
  assert.ok(typeof task.waitingUntil === 'string');

  const unbound = await create(w, 'member', { channelId: 'C_ENG' });
  ok(await w.member('claim_board_task', { taskId: unbound.taskId, idempotencyKey: w.key() }));
  const refusal = refused(await w.member('ask_board_task', { taskId: unbound.taskId, question: 'Anyone?', idempotencyKey: w.key() }));
  assert.equal(refusal.code, 'invalid_input');
  assert.match(String(refusal.message), /Slack thread/);
  assert.equal((ok(await get(w, 'member', unbound.taskId)).task as Task).state, 'claimed', 'nothing parked');
});

// Who sees what.

test('an Owner sees no private Channel, group DM, DM or shared Channel task, and cannot put one there', async (t) => {
  const w = await world(t, 'private');
  for (const channelId of ['G_SECRET', 'C_GROUP', 'D_OWNER', 'C_SHARED']) {
    assert.equal(refused(await w.owner('create_board_task', { title: 'x', channelId, idempotencyKey: w.key() })).code, 'not_allowed', channelId);
  }
  // Tasks the store holds there anyway (another path, or a Channel that changed) never show.
  const seeded = [];
  for (const [channelId, sourceVisibility] of [['G_SECRET', 'private'], ['C_GROUP', 'public'], ['C_SHARED', 'public'], ['C_ENG', 'private']] as const) {
    const { task } = await w.store.createTask({
      organizationId: w.organizationId, actor: w.actor('member'), idempotencyKey: `seed-${channelId}`, at: Date.now(),
      scope: { kind: 'channel', workspaceId: w.workspaceId, channelId }, sourceVisibility, title: 'Hidden',
    });
    seeded.push(task.id);
  }
  const { task: dm } = await w.store.createTask({
    organizationId: w.organizationId, actor: w.actor('member'), idempotencyKey: 'seed-dm', at: Date.now(),
    scope: { kind: 'personal', organizationId: w.organizationId, ownerMembershipId: w.f.admin.membership.id },
    sourceVisibility: 'private', title: 'The member\'s own',
  });
  seeded.push(dm.id);
  assert.deepEqual((await listed(w, 'owner')).tasks, []);
  for (const taskId of seeded) {
    assert.equal(refused(await get(w, 'owner', taskId)).code, 'not_found', taskId);
    assert.equal(refused(await w.owner('update_board_task', { taskId, action: 'cancel', idempotencyKey: w.key() })).code, 'not_found');
    assert.equal(refused(await w.owner('claim_board_task', { taskId, idempotencyKey: w.key() })).code, 'not_found');
  }
});

test('a Channel task hides once the Channel goes private or the person leaves it, and an Admin sees no more than anyone', async (t) => {
  const w = await world(t, 'channel-change', { admin: true });
  const task = await create(w, 'owner', { channelId: 'C_OPS' });
  assert.equal(refused(await get(w, 'member', task.taskId)).code, 'not_found', 'an Admin outside the Channel');
  ok(await get(w, 'owner', task.taskId));
  w.share.channels.C_OPS!.private = true;
  assert.equal(refused(await get(w, 'owner', task.taskId)).code, 'not_found');
  assert.deepEqual((await listed(w, 'owner', { scope: 'channel' })).tasks, []);
  w.share.channels.C_OPS!.private = false;
  (w.share.directory as Record<Who, string[]>).owner = ['C_ENG'];
  assert.equal(refused(await get(w, 'owner', task.taskId)).code, 'not_found');
});

test('Slack that cannot say hides Channel tasks and keeps personal ones', async (t) => {
  const w = await world(t, 'slack-down');
  const personal = await create(w, 'member');
  const channel = await create(w, 'member', { channelId: 'C_ENG' });
  w.share.directory = 'unavailable';
  const page = await listed(w, 'member');
  assert.deepEqual(page.tasks.map(({ taskId }) => taskId), [personal.taskId]);
  assert.equal(page.complete, false);
  assert.equal(refused(await get(w, 'member', channel.taskId)).code, 'not_found');
  assert.equal(refused(await w.member('create_board_task', { title: 'x', channelId: 'C_ENG', idempotencyKey: w.key() })).code, 'slack_unavailable');
  assert.equal(refused(await w.member('list_board_tasks', { scope: 'channel' })).code, 'slack_unavailable');
  ok(await get(w, 'member', personal.taskId));
  await create(w, 'member', { title: 'Still works' });
});

test('a create replay shows its task only if the caller sees it now (S4)', async (t) => {
  const w = await world(t, 'replay-scope');
  const key = w.key();
  const task = ok(await w.member('create_board_task', { title: 'In eng', channelId: 'C_ENG', idempotencyKey: key })).task as Task;
  (w.share.directory as Record<Who, string[]>).member = [];
  const replay = await w.member('create_board_task', { title: 'In eng', idempotencyKey: key });
  assert.equal(refused(replay).code, 'not_found');
  assert.ok(!JSON.stringify(replay).includes(task.taskId));
});

test('dependsOn names only tasks the caller sees, and a Channel task only its own Channel\'s', async (t) => {
  const w = await world(t, 'depends');
  const ownersPersonal = await create(w, 'owner', { title: 'Owner only' });
  const refusal = await w.member('create_board_task', { title: 'x', dependsOn: [ownersPersonal.taskId], idempotencyKey: w.key() });
  assert.equal(refused(refusal).code, 'not_found');
  assert.ok(!JSON.stringify(refusal).includes(ownersPersonal.taskId));
  const ops = await create(w, 'owner', { channelId: 'C_OPS' });
  assert.equal(refused(await w.member('create_board_task', { title: 'x', dependsOn: [ops.taskId], idempotencyKey: w.key() })).code, 'not_found');
  const mine = await create(w, 'member');
  assert.equal(refused(await w.member('create_board_task', {
    title: 'x', channelId: 'C_ENG', dependsOn: [mine.taskId], idempotencyKey: w.key(),
  })).code, 'invalid_input', 'a Channel task never names a personal task');
  const eng = await create(w, 'member', { channelId: 'C_ENG' });
  ok(await w.member('create_board_task', { title: 'Mine waits on eng', dependsOn: [eng.taskId, mine.taskId], idempotencyKey: w.key() }));
});

test('only the holder, the creator, or an Owner or Admin releases, cancels or fails a task', async (t) => {
  const w = await world(t, 'override');
  const ownerMade = await create(w, 'owner', { channelId: 'C_ENG' });
  ok(await w.owner('claim_board_task', { taskId: ownerMade.taskId, idempotencyKey: w.key() }));
  for (const action of ['release', 'cancel', 'fail']) {
    assert.equal(refused(await w.member('update_board_task', { taskId: ownerMade.taskId, action, idempotencyKey: w.key() })).code,
      'not_allowed', `a member who neither holds nor made it cannot ${action}`);
  }
  assert.equal(refused(await w.member('update_board_task', { taskId: ownerMade.taskId, action: 'note', text: 'hi', idempotencyKey: w.key() })).code,
    'not_allowed');

  const memberMade = await create(w, 'member', { channelId: 'C_ENG' });
  ok(await w.owner('claim_board_task', { taskId: memberMade.taskId, idempotencyKey: w.key() }));
  const released = ok(await w.member('update_board_task', { taskId: memberMade.taskId, action: 'release', reason: 'Reassigning', idempotencyKey: w.key() }));
  assert.equal((released.task as Task).state, 'open', 'its creator releases it');

  const held = await create(w, 'owner', { channelId: 'C_ENG' });
  ok(await w.member('claim_board_task', { taskId: held.taskId, idempotencyKey: w.key() }));
  const cancelled = ok(await w.owner('update_board_task', { taskId: held.taskId, action: 'cancel', reason: 'Not needed', idempotencyKey: w.key() }));
  assert.equal((cancelled.task as Task).state, 'cancelled');
  assert.equal((cancelled.task as Task).reason, 'Not needed');

  const adminWorld = await world(t, 'override-admin', { admin: true });
  const ownersTask = await create(adminWorld, 'owner', { channelId: 'C_ENG' });
  ok(await adminWorld.owner('claim_board_task', { taskId: ownersTask.taskId, idempotencyKey: adminWorld.key() }));
  const failed = ok(await adminWorld.member('update_board_task', { taskId: ownersTask.taskId, action: 'fail', idempotencyKey: adminWorld.key() }));
  assert.equal((failed.task as Task).state, 'failed', 'an Admin');

  const free = await create(w, 'member', { channelId: 'C_ENG' });
  assert.equal(refused(await w.owner('update_board_task', { taskId: free.taskId, action: 'release', idempotencyKey: w.key() })).code,
    'not_allowed', 'nothing to release on an open task');
});

test('a store mid-update answers a clean, retryable refusal', async (t) => {
  const w = await world(t, 'updating', {
    board: (store) => new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'listTasks' || property === 'claimNextTask') return async () => { throw new BoardStoreUpdatingError(); };
        return Reflect.get(target, property, receiver);
      },
    }),
  });
  for (const result of [await w.member('list_board_tasks', {}), await w.member('claim_board_task', { idempotencyKey: w.key() })]) {
    const error = refused(result);
    assert.equal(error.code, 'temporarily_unavailable');
    assert.equal(error.retryable, true);
    assert.match(String(error.message), /updating/);
  }
});

// The surface.

test('the board tools are next only, named as watched next-only names, with a key on every write', () => {
  const frozen = servedToolNames(FROZEN_MCP_SURFACE);
  const next = servedToolNames('next');
  const fixture = readFileSync(new URL('./fixtures/mcp-v5/directory-1.0.json', import.meta.url), 'utf8');
  for (const name of BOARD_TOOLS) {
    assert.ok(next.includes(name));
    assert.ok(!frozen.includes(name));
    assert.ok(NEXT_ONLY_NAMES.includes(name));
    const tool = FIVE_ZERO_TOOLS[name];
    const schema = tool.input.toJSONSchema() as { required?: string[]; properties: Record<string, unknown>; anyOf?: unknown };
    assert.equal(schema.anyOf, undefined, `${name} takes a flat object`);
    assert.equal(MUTATING.includes(name), tool.write !== undefined, `${name} declares its side effect`);
    if (MUTATING.includes(name)) assert.ok(schema.required?.includes('idempotencyKey'), `${name} requires idempotencyKey`);
    assert.ok(tool.description.split(/\s+/).length <= 70, `${name}'s description stays short`);
  }
  for (const name of ['taskId', 'dependsOn', 'questionId', 'sinceSeq', 'blockedBy', 'needs_input', 'holderLabel', 'leaseSeconds', 'postToSlack']) {
    assert.ok(NEXT_ONLY_NAMES.includes(name), name);
  }
  assert.ok(!NEXT_ONLY_NAMES.includes('idempotencyKey'));
  assert.equal(nextOnlyNameIn(fixture), undefined, 'the frozen surface names none of them, so watching them logs nothing false');
});
