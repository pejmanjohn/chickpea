import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRoutineAdminApi } from '../src/admin/routines-api.ts';
import { AGENT_AUTHORING_GUIDE_VERSION } from '../src/management/agent-authoring/index.ts';
import { renderRoutineDetail, WEB_CHAT_SOURCE_REQUEST } from '../src/routines/message-format.ts';
import { hashRoutineValue } from '../src/routines/ids.ts';
import { typedInWebChat } from '../src/routines/provenance.ts';
import {
  AGENT, buttons, opened, OWNER, OWNER_DM, PRIVATE_AGENT, PUBLIC_CHANNEL, said, TEAM, texts, withLane,
  type Json, type Lane,
} from './helpers/web-chat-lane.ts';

/** Every Slack method that changes something, or that a file upload needs. */
const SLACK_WRITE = /^(chat|files|reactions|assistant|agents|views|pins|canvases)\.|^conversations\.(open|join|create|invite|kick|archive|rename)/;
const slackWrites = (lane: Lane, since = 0) => lane.sentToSlack(since).filter((method) => SLACK_WRITE.test(method));

function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** The web conversation rows of the generation `channelId` names, by table. */
function conversationRows(lane: Lane, channelId: string): Record<string, number> {
  const count = (table: string) => Number(lane.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId)!.n);
  return { messages: count('web_chat_messages'), triggers: count('web_chat_triggers'), tombstones: count('web_chat_tombstones') };
}

/** The channel id of each generation of the person's conversation with the Agent, oldest first. */
function generations(lane: Lane, membershipId: string): Array<{ channelId: string; retired: boolean; content: boolean }> {
  return lane.db.all(
    `SELECT channel_id, retired_at, open_modal_json, status_line_json FROM web_chat_conversations
     WHERE membership_id = ? AND agent_id = ? ORDER BY generation`,
    membershipId, AGENT,
  ).map((row) => ({
    channelId: String(row.channel_id), retired: row.retired_at !== null,
    content: row.open_modal_json !== null || row.status_line_json !== null,
  }));
}

/** Waits for what a test can only see in the stores. */
async function eventually(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await ready())) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a person sends in web chat, and the reply is delivered into the conversation and read as the display model', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const thinking = gate();
    lane.models.push(async () => {
      await thinking.opened;
      return 'Two things are on today.';
    });
    const sending = lane.request('owner', '/messages', { key: 'message-1', body: { conversation, text: 'What is on today?' } });
    const sent = await Promise.race([sending, new Promise<undefined>((resolve) => setTimeout(resolve, 5_000))]);
    if (!sent) thinking.open();
    assert.ok(sent, 'the send answers once its turn is queued, not when it ends');
    assert.deepEqual([sent.status, sent.body.accepted], [200, true]);
    const running = await lane.request('owner', '', { query: `conversation=${conversation}` });
    assert.equal(running.body.running, true, 'the panel reads the turn as running');
    assert.deepEqual(texts(running.body), ['What is on today?']);

    thinking.open();
    const read = await lane.settled('owner', conversation);
    assert.deepEqual(texts(read), ['What is on today?', 'Two things are on today.']);
    const [person, reply] = read.messages as Json[];
    assert.deepEqual([person!.from, person!.clientMessageId, reply!.from, reply!.sender.name], ['person', 'message-1', 'agent', 'Sprout']);
    assert.match(JSON.stringify(reply!.blocks), /Sprout \| local-stub\/web-chat-e2e/, 'with the footer a Slack DM reply carries');
    assert.doesNotMatch(JSON.stringify(read), /Dweb_|"ts"|action_id|block_id|U0OWNER001/, 'no channel id, Slack id or internal field');
    assert.deepEqual(read.status, null);

    const [generation] = generations(lane, lane.owner.membership.id);
    assert.match(generation!.channelId, /^Dweb_[a-z2-7]{16}$/);
    assert.deepEqual(lane.db.all('SELECT thread_key FROM turn_jobs').map((row) => String(row.thread_key).split(':')[1]), [generation!.channelId],
      'one turn, in the conversation\'s own thread');
    const again = { conversation, text: 'What is on today?' };
    const retried = await lane.request('owner', '/messages', { key: 'message-1', body: again });
    assert.deepEqual([retried.status, retried.body.accepted, retried.body.conversation], [200, true, conversation], 'a retried send is accepted again');
    assert.deepEqual(await lane.request('owner', '/messages', { key: 'message-1', body: { ...again, text: 'What is on tomorrow?' } }),
      { status: 409, body: { error: 'duplicate_message' } }, 'and its id with other text is refused');
    assert.deepEqual(texts(await lane.settled('owner', conversation)), ['What is on today?', 'Two things are on today.']);
    assert.deepEqual(lane.ran.length, 1, 'one turn ran');
    assert.deepEqual(slackWrites(lane), [], 'nothing of the turn is written to Slack');
    assert.deepEqual([...new Set(lane.sentToSlack())].sort(), ['auth.test', 'conversations.info', 'users.info'],
      'Slack is asked only who the person is, where the Agent is, and who the bot is');
    assert.doesNotMatch(JSON.stringify(lane.wire()), /Dweb_/, 'and never sees the conversation\'s id');
  });
});

test('a self-edit applies, and the next read reports once that the Agent changed', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const before = await lane.stores.config.getAgent(AGENT);
    let applied: Json | undefined;
    lane.models.push(async (turn) => {
      applied = await turn.manage('apply_workspace_changes', {
        idempotencyKey: 'web-self-edit',
        operations: [{
          itemId: 'instructions', kind: 'update_agent', agentId: AGENT, expectedRevision: before.revision,
          patch: { instructions: 'Help the team, and always answer in one line.' },
        }],
      });
      return 'I will keep answers to one line from now on.';
    });
    const first = await lane.request('owner', '', { query: `conversation=${conversation}&since=0` });
    assert.equal(first.body.agentChanged, false);
    await said(lane, conversation, 'From now on, answer in one line.');

    assert.equal(applied?.result?.outcomes?.[0]?.disposition, 'applied', JSON.stringify(applied));
    const after = await lane.stores.config.getAgent(AGENT);
    assert.deepEqual([after.instructions, after.revision], ['Help the team, and always answer in one line.', before.revision + 1]);
    const next = await lane.request('owner', '', { query: `conversation=${conversation}&since=${first.body.revision}` });
    assert.equal(next.body.agentChanged, true, 'the page rereads the Agent');
    const later = await lane.request('owner', '', { query: `conversation=${conversation}&since=${next.body.revision}` });
    assert.equal(later.body.agentChanged, false, 'and is told once');
  });
});

const digest = {
  name: 'Morning digest', description: 'A digest of the day.', taskText: 'Post the morning digest.',
  timezone: 'America/Los_Angeles', outputPolicy: 'post', requiredConnectionAccountIds: [],
};

/** The Agent, asked for a schedule that posts in a Channel, proposes it; the card the host posts under its reply. */
async function proposedChannelSchedule(lane: Lane, conversation: string): Promise<{ card: Json; proposalId: string }> {
  let proposed: Json | undefined;
  lane.models.push(async (turn) => {
    proposed = await turn.manage('propose_workspace_changes', {
      idempotencyKey: 'web-channel-schedule', guideVersion: AGENT_AUTHORING_GUIDE_VERSION, authoringReason: 'agent_edit',
      operations: [{
        itemId: 'schedule', kind: 'save_routine', agentId: AGENT, workspaceId: TEAM, channelId: PUBLIC_CHANNEL,
        ...digest, schedule: { kind: 'cron', expression: '0 9 * * *' },
      }],
    });
    return 'Here is the schedule I would add. Approve it to turn it on.';
  });
  const read = await said(lane, conversation, 'Post the morning digest in #general every day at 9.');
  assert.equal(proposed?.result?.status, 'pending', JSON.stringify(proposed));
  const card = (read.messages as Json[]).at(-1)!;
  assert.deepEqual(buttons(card).map((button) => button.text.text), ['Approve', 'Cancel']);
  assert.deepEqual(await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL), [], 'nothing is scheduled before the approval');
  return { card, proposalId: proposed!.result.proposalId as string };
}

const proposalStatus = (lane: Lane, proposalId: string) =>
  String(lane.db.get('SELECT status FROM management_change_set_proposals WHERE proposal_id = ?', proposalId)?.status);

// Defect caught: a web chat answering a request for a Channel schedule with "ask in that Channel", as its schedule tool reached only the DM.
test('asked only for a schedule that posts in a Channel, the schedule tool proposes it, and Approve adds it to the Channel', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let outcome: Json | undefined;
    lane.models.push(async (turn) => {
      outcome = await turn.schedule({ action: 'create', channelId: PUBLIC_CHANNEL, ...digest, scheduleKind: 'cron', cronExpression: '0 9 * * 1-5' });
      return 'Here is the schedule I would add. Approve it to turn it on.';
    });
    const read = await said(lane, conversation, 'Post the morning digest in #general every weekday at 9.');

    assert.equal(outcome?.outcome, 'confirmation_required', JSON.stringify(outcome));
    const card = (read.messages as Json[]).at(-1)!;
    assert.deepEqual(buttons(card).map((button) => button.text.text), ['Approve', 'Cancel']);
    const scheduled = async () => Promise.all([PUBLIC_CHANNEL, OWNER_DM].map(async (place) =>
      (await lane.stores.routines.listRoutines(TEAM, place)).map(({ name, state, destination }) => [name, state, destination.kind])));
    assert.deepEqual(await scheduled(), [[], []], 'nothing is scheduled before the approval, in the Channel or the DM');

    lane.models.push(() => 'The digest is scheduled.');
    const pressed = await lane.request('owner', '/press', {
      key: 'press-1', body: { conversation, message: card.key, messageRevision: card.revision, control: buttons(card)[0]!.token },
    });
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
    await lane.settled('owner', conversation);
    assert.equal(proposalStatus(lane, outcome!.proposalId), 'completed');
    assert.deepEqual(await scheduled(), [[['Morning digest', 'active', 'channel']], []], 'the schedule posts in the Channel');
    assert.deepEqual(slackWrites(lane), [], 'and the request, the card and the approval stay in the conversation');
  });
});

test('the same request in a Slack DM is proposed and approved as before, and its schedule tool still reaches only the DM', async () => {
  await withLane(async (lane) => {
    await lane.stores.config.putWorkspaceModelDefault({
      workspaceId: TEAM, modelId: 'local-stub/web-chat-e2e', provenance: 'admin_selected',
      lastChangedByMembershipId: lane.owner.membership.id,
    }, (await lane.stores.config.getWorkspaceModelDefault(TEAM))?.revision ?? 0);
    const channelSchedule = { ownerAgentId: AGENT, ...digest, scheduleKind: 'cron', cronExpression: '0 9 * * 1-5' };
    let refused: unknown;
    let proposed: Json | undefined;
    lane.models.push(async (turn) => {
      refused = await turn.schedule({ action: 'create', channelId: PUBLIC_CHANNEL, ...channelSchedule }).catch((error: Error) => error.message);
      proposed = await turn.manage('propose_workspace_changes', {
        idempotencyKey: 'dm-channel-schedule', guideVersion: AGENT_AUTHORING_GUIDE_VERSION, authoringReason: 'agent_edit',
        operations: [{
          itemId: 'schedule', kind: 'save_routine', agentId: AGENT, workspaceId: TEAM, channelId: PUBLIC_CHANNEL,
          ...digest, schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        }],
      });
      return 'Here is the schedule I would add. Approve it to turn it on.';
    });
    const asked = '1797000000.000100';
    await lane.slackEvent({
      type: 'message', channel: OWNER_DM, channel_type: 'im', user: OWNER, text: 'Post the morning digest in #general every weekday at 9.', ts: asked,
    });
    assert.match(String(refused), /only in the conversation it is asked in/);
    assert.equal(proposed?.result?.status, 'pending', JSON.stringify(proposed));
    assert.deepEqual(await lane.stores.routines.listRoutines(TEAM, OWNER_DM), [], 'the tool put no schedule in the DM');
    assert.deepEqual(await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL), []);
    const card = lane.wire().filter(({ method, body }) => method === 'chat.postMessage' && /Approve/.test(JSON.stringify(body.blocks ?? '')));
    assert.deepEqual(card.map(({ body }) => body.channel), [OWNER_DM], 'the Approve card is posted in the DM');

    await lane.slackEvent({
      type: 'message', channel: OWNER_DM, channel_type: 'im', user: OWNER, text: 'approve', ts: '1797000001.000100', thread_ts: asked,
    });
    assert.equal(proposalStatus(lane, proposed!.result.proposalId), 'completed');
    const [routine] = await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL);
    assert.deepEqual([routine?.name, routine?.state, routine?.destination.kind], ['Morning digest', 'active', 'channel']);
  });
});

const PRIVATE_APPROVAL = 'Approve. Keep it from Dana until the reorg is announced.';

for (const how of ['pressed in the panel', 'typed in the panel'] as const) {
  test(`asked to post to a Channel on a schedule, the Agent proposes, and Approve ${how} applies it`, async () => {
    await withLane(async (lane) => {
      const conversation = await opened(lane);
      const { card, proposalId } = await proposedChannelSchedule(lane, conversation);
      const approve = { conversation, message: card.key, messageRevision: card.revision, control: buttons(card)[0]!.token };

      // Another person who may chat with this Agent, in their own conversation with it.
      const theirs = await opened(lane, 'member');
      assert.notEqual(theirs, conversation);
      assert.deepEqual(await lane.request('member', '/press', { key: 'press-theirs-1', body: approve }),
        { status: 409, body: { error: 'conversation_replaced', conversation: theirs } }, 'the card\'s conversation is not theirs to name');
      assert.deepEqual(await lane.request('member', '/press', { key: 'press-theirs-2', body: { ...approve, conversation: theirs } }),
        { status: 400, body: { error: 'invalid_request' } }, 'and its card and control open in no other conversation');
      assert.deepEqual((await lane.request('member', '/messages', { key: 'theirs-1', body: { conversation, text: 'approve' } })).status, 409);
      assert.equal(proposalStatus(lane, proposalId), 'pending');
      assert.deepEqual(await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL), []);

      lane.models.push(() => 'The digest is scheduled.');
      if (how === 'pressed in the panel') {
        const pressed = await lane.request('owner', '/press', { key: 'press-1', body: approve });
        assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
      } else {
        const typed = await lane.request('owner', '/messages', { key: 'approve-1', body: { conversation, text: 'approve' } });
        assert.deepEqual([typed.status, typed.body.accepted], [200, true], JSON.stringify(typed.body));
      }
      const read = await lane.settled('owner', conversation);

      assert.equal(proposalStatus(lane, proposalId), 'completed');
      const [routine] = await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL);
      assert.deepEqual([routine?.name, routine?.state, routine?.destination.kind], ['Morning digest', 'active', 'channel']);
      const redrawn = (read.messages as Json[]).find((message) => message.key === card.key)!;
      assert.ok(redrawn.revision > card.revision, 'the card is redrawn as answered, as Slack redraws it');
      assert.deepEqual(buttons(redrawn), [], 'and offers no control');
      assert.deepEqual(await lane.request('owner', '/press', { key: 'press-2', body: approve }), { status: 409, body: { error: 'stale_control' } });
      assert.equal((await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL)).length, 1, 'applied once');
      assert.deepEqual(slackWrites(lane), [], 'the approval and its receipt stay in the conversation');
    });
  });
}

// Defect caught: a schedule's history and its Slack detail quoting what its person typed in a web chat.
test('what a person types in a web chat to approve a Channel schedule is kept for the schedule and quoted to nobody', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const { proposalId } = await proposedChannelSchedule(lane, conversation);
    const sinceApproval = lane.slack.wireLog.length;
    // The side call that judges a typed approval, answered as a model that reads this one as an approval.
    lane.slack.configure({ provider: { mode: 'ok', replyText: '{"approval":"approve"}' } });
    const typed = await lane.request('owner', '/messages', { key: 'approve-1', body: { conversation, text: PRIVATE_APPROVAL } });
    assert.deepEqual([typed.status, typed.body.accepted], [200, true], JSON.stringify(typed.body));
    await lane.settled('owner', conversation);
    assert.equal(proposalStatus(lane, proposalId), 'completed');
    const [routine] = await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL);
    assert.ok(routine);

    const [kept] = lane.db.all('SELECT request_text, request_hash, event_id FROM routine_request_provenance WHERE routine_id = ?', routine.id);
    assert.equal(kept?.request_text, PRIVATE_APPROVAL, 'kept, for what the schedule\'s runs may do');
    assert.match(String(kept?.event_id), /^web_[a-f0-9]{32}$/, 'and marked as typed in a web chat');
    const [revision] = await lane.stores.routines.listRevisions(routine.id);
    assert.ok(revision?.provenance && typedInWebChat(revision.provenance));

    const detail = renderRoutineDetail(routine, [], revision.provenance);
    assert.ok(detail.includes(`**Source request:** ${WEB_CHAT_SOURCE_REQUEST}`), 'the schedule\'s detail in Slack says where it was asked for');
    // Admin's schedule history, as it answers a reader Slack says may read the Channel's schedule.
    const admin = createRoutineAdminApi({
      store: () => lane.stores.routines, contentAccess: () => ({ resolve: async () => 'public' }) as never,
    });
    const history = await (await admin.request(`/audit/scheduled_work/routines/${routine.id}`)).json() as Json;
    assert.equal(history.projection, 'public');
    assert.deepEqual(
      [history.revisions[0].definition.taskText, history.revisions[0].provenance.eventId, history.revisions[0].provenance.requestText],
      [digest.taskText, kept!.event_id, null], 'the schedule is shown, with none of the words its request was typed in',
    );
    assert.equal(kept?.request_hash, hashRoutineValue(PRIVATE_APPROVAL), 'the store keeps the words\' digest');
    assert.equal('requestHash' in history.revisions[0].provenance, false, 'and Admin gives no reader a digest to test a guess against');
    assert.equal(JSON.stringify(history).includes(String(kept?.request_hash)), false);
    for (const [where, readback] of Object.entries({
      'the Slack detail': detail, 'Admin\'s history': history, 'a Slack request': lane.wire(sinceApproval),
    })) {
      assert.doesNotMatch(JSON.stringify(readback), /Dana|reorg/, where);
    }
  });
});

test('an Approve pressed or typed after New chat applies nothing', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const { card, proposalId } = await proposedChannelSchedule(lane, conversation);
    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));

    const approve = { conversation, message: card.key, messageRevision: card.revision, control: buttons(card)[0]!.token };
    const replaced = { status: 409, body: { error: 'conversation_replaced', conversation: next.body.conversation } };
    assert.deepEqual(await lane.request('owner', '/press', { key: 'press-1', body: approve }), replaced);
    assert.deepEqual(await lane.request('owner', '/press', { key: 'press-2', body: { ...approve, conversation: next.body.conversation } }),
      { status: 400, body: { error: 'invalid_request' } }, 'the old card opens in no later conversation');
    lane.models.push(() => 'There is nothing waiting for your approval here.');
    const typed = await lane.request('owner', '/messages', { key: 'approve-1', body: { conversation: next.body.conversation, text: 'approve' } });
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    assert.deepEqual(texts(await lane.settled('owner', next.body.conversation)), ['approve', 'There is nothing waiting for your approval here.'],
      'in the new conversation the word is an ordinary message');
    assert.equal(proposalStatus(lane, proposalId), 'pending');
    assert.deepEqual(await lane.stores.routines.listRoutines(TEAM, PUBLIC_CHANNEL), []);
  });
});

test('a schedule made from web chat posts in a new thread of the person\'s real Slack DM with the Agent', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let outcome: Json | undefined;
    lane.models.push(async (turn) => {
      outcome = await turn.schedule({ action: 'create', ...digest, scheduleKind: 'cron', cronExpression: '0 9 * * *' });
      return 'Scheduled for 9 every morning.';
    });
    await said(lane, conversation, 'Send me the digest every morning at 9.');

    assert.equal(outcome?.outcome, 'applied', JSON.stringify(outcome));
    const [routine] = await lane.stores.routines.listRoutines(TEAM, OWNER_DM);
    assert.ok(routine && routine.destination.kind === 'direct_thread');
    const opens = lane.wire().filter(({ method }) => method === 'conversations.open');
    const posts = lane.wire().filter(({ method }) => method === 'chat.postMessage');
    assert.deepEqual([...new Set(opens.map(({ body }) => body.users))], [OWNER], 'the installation opens the person\'s DM');
    assert.deepEqual(posts.map(({ body }) => body.channel), [OWNER_DM], 'and starts one thread there, as a schedule made through MCP does');
    assert.deepEqual(
      [routine.destination.conversationId, routine.destination.threadTs],
      [OWNER_DM, posts[0]!.responseTs],
      'which is where the schedule posts',
    );
    assert.deepEqual([...new Set(slackWrites(lane))], ['conversations.open', 'chat.postMessage'], 'the only Slack writes of the turn');
    for (const table of ['routines', 'routine_revisions', 'routine_request_provenance', 'config_agent_schedule_references']) {
      assert.doesNotMatch(JSON.stringify(lane.db.all(`SELECT * FROM ${table}`)), /Dweb_/, `${table} stores no web id`);
    }
  });
});

test('a tool\'s Slack write or file upload in a web turn is refused, with no request sent', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const refused: Record<string, string> = {};
    let staged: Json | undefined;
    lane.models.push(async (turn) => {
      const client = await turn.slack();
      const { channelId, threadTs } = turn.plan.conversation;
      const attempt = async (name: string, call: () => Promise<unknown>) => {
        refused[name] = await call().then(() => 'sent', (error: { data?: { error?: string }; message?: string }) =>
          error.data?.error ?? String(error.message));
      };
      await attempt('a post to a real Channel', () => client.chat.postMessage({ channel: PUBLIC_CHANNEL, text: 'From web chat.' }));
      await attempt('a post to the person\'s DM', () => client.chat.postMessage({ channel: OWNER_DM, text: 'From web chat.' }));
      await attempt('a post to another web conversation', () => client.chat.postMessage({ channel: 'Dweb_aaaaaaaaaaaaaaaa', text: 'Hi.' }));
      await attempt('a reaction in a real Channel', () => client.reactions.add({ channel: PUBLIC_CHANNEL, timestamp: '1.000001', name: 'eyes' }));
      await attempt('joining a Channel', () => client.conversations.join({ channel: PUBLIC_CHANNEL }));
      await attempt('opening a DM', () => client.conversations.open({ users: OWNER }));
      await attempt('an upload ticket', () => client.files.getUploadURLExternal({ filename: 'report.txt', length: 6 }));
      await attempt('an upload completion', () => client.apiCall('files.completeUploadExternal', {
        files: [{ id: 'F0REPORT01' }], channel_id: channelId, thread_ts: threadTs,
      }));
      staged = await turn.stageFile('report.txt', new TextEncoder().encode('report'));
      return 'I cannot attach a file here.';
    });
    const read = await said(lane, conversation, 'Send the report to #general and attach it here.');

    assert.deepEqual(texts(read).at(-1), 'I cannot attach a file here.', 'the turn still answers');
    assert.deepEqual(Object.keys(refused).length, 8);
    for (const [name, answer] of Object.entries(refused)) assert.equal(answer, 'channel_not_found', name);
    assert.equal(staged?.attached, false, JSON.stringify(staged));
    assert.deepEqual(slackWrites(lane), [], 'no write and no file call left for Slack');
  });
});

test('New chat during a running turn asks it to stop, refuses its late writes, deletes the conversation and keeps the working records', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const started = gate();
    const working = gate();
    const late: Record<string, string> = {};
    lane.models.push(async (turn) => {
      const client = await turn.slack();
      const { channelId, threadTs } = turn.plan.conversation;
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: 'Working on the report.' });
      started.open();
      await working.opened;
      const refusal = (error: { data?: { error?: string } }) => String(error.data?.error);
      late.post = await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: 'The long report.' }).then(() => 'sent', refusal);
      late.read = await client.conversations.replies({ channel: channelId, ts: threadTs }).then(() => 'read', refusal);
      return 'The long report.';
    });
    const sent = await lane.request('owner', '/messages', { key: 'message-1', body: { conversation, text: 'Write the long report.' } });
    assert.equal(sent.status, 200);
    await started.opened;
    const [old] = generations(lane, lane.owner.membership.id);
    assert.deepEqual(conversationRows(lane, old!.channelId), { messages: 2, triggers: 0, tombstones: 0 });
    // The turn, the thread record and route, and the presentation name the conversation. The Run and its bodies are the lane's only ones.
    const kept = () => Object.fromEntries([
      'turn_jobs', 'config_slack_public_context', 'config_agent_thread_routes', 'slack_threads', 'slack_run_presentations',
      'runs', 'ledger_content',
    ].map((table) => [table, lane.db.all(`SELECT * FROM ${table}`).filter((row) =>
      table === 'runs' || table === 'ledger_content' || JSON.stringify(row).includes(old!.channelId)).length]));
    const before = kept();
    assert.ok(Object.values(before).every((rows) => rows > 0), JSON.stringify(before));

    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.notEqual(next.body.conversation, conversation);
    assert.equal(next.body.revision, 0);
    assert.match(String(lane.db.get('SELECT stop_json FROM turn_jobs')?.stop_json), /"source":"button"/, 'the running turn is asked to stop, as Stop asks');
    assert.deepEqual(conversationRows(lane, old!.channelId), { messages: 0, triggers: 0, tombstones: 1 }, 'the conversation is deleted at once');

    working.open();
    await eventually('the stopped turn ended', () => Number(lane.db.get('SELECT COUNT(*) AS n FROM turn_jobs WHERE delivered = 0')!.n) === 0);
    assert.deepEqual(late, { post: 'channel_not_found', read: 'channel_not_found' }, 'the turn\'s late write and read are refused');
    assert.deepEqual(conversationRows(lane, old!.channelId), { messages: 0, triggers: 0, tombstones: 1 }, 'and the conversation does not come back');
    assert.deepEqual(generations(lane, lane.owner.membership.id).map(({ retired, content }) => [retired, content]), [[true, false], [false, false]]);
    for (const [table, rows] of Object.entries(kept())) assert.ok(rows >= before[table]!, `${table} is kept, as a DM's is`);

    const fresh = await lane.request('owner', '', { query: `conversation=${next.body.conversation}` });
    assert.deepEqual([fresh.status, fresh.body.messages, fresh.body.running], [200, [], false], 'the new conversation is empty');
    assert.deepEqual(await lane.request('owner', '', { query: `conversation=${conversation}&since=1` }),
      { status: 409, body: { error: 'conversation_replaced', conversation: next.body.conversation } }, 'a stale tab learns the new one');
    assert.deepEqual(slackWrites(lane), []);
  });
});

test('a member removed while their turn is queued: the turn is refused before dispatch, and their conversation is gone', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane, 'member');
    const held = gate();
    lane.queue.until = held.opened;
    lane.models.push(() => assert.fail('a removed member\'s turn reaches no model'));
    const sent = await lane.request('member', '/messages', { key: 'message-1', body: { conversation, text: 'One last thing before I go.' } });
    assert.deepEqual([sent.status, sent.body.accepted], [200, true]);
    const [generation] = generations(lane, lane.member.membership.id);
    assert.equal(conversationRows(lane, generation!.channelId).messages, 1);

    await lane.stores.identity.updateMembershipAuthority({
      membershipId: lane.member.membership.id, actorMembershipId: lane.owner.membership.id, status: 'removed',
      correlationId: 'request_removal', authenticationSurface: 'better_auth', reasonCode: 'owner_removed_member',
    });
    assert.deepEqual(conversationRows(lane, generation!.channelId), { messages: 0, triggers: 0, tombstones: 1 }, 'deleted with the membership');
    assert.deepEqual(generations(lane, lane.member.membership.id).map(({ retired }) => retired), [true]);

    held.open();
    await eventually('the queued turn ended', () =>
      String(lane.db.get('SELECT status FROM turn_jobs WHERE thread_key LIKE ?', `${TEAM}:${generation!.channelId}:%`)?.status) === 'error');
    assert.deepEqual(lane.ran, [], 'nothing was dispatched');
    assert.equal(lane.db.get('SELECT dispatch_envelope_json FROM turn_jobs')?.dispatch_envelope_json ?? null, null, 'and no dispatch was prepared');
    assert.deepEqual(conversationRows(lane, generation!.channelId), { messages: 0, triggers: 0, tombstones: 1 });
    assert.deepEqual(slackWrites(lane), [], 'no refusal is posted to Slack');
  });
});

// Defect caught: on Node, a send whose final authorization check deferred its dispatch spending an attempt each time.
test('an Agent edit saved as a queued send is dispatched defers it with no attempt spent, and the send then runs', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let taken = 0;
    lane.queue.taken = async () => {
      taken += 1;
      if (taken > 1) return;
      // A teammate saves an edit after the relay authorized the turn: its authority is stale when the dispatch is to be sent.
      const agent = await lane.stores.config.getAgent(AGENT);
      await lane.stores.config.updateAgent(AGENT, { instructions: 'Help the whole team.' }, agent.revision);
    };
    lane.models.push(() => 'Two things are on today.');
    const sent = await lane.request('owner', '/messages', { key: 'message-1', body: { conversation, text: 'What is on today?' } });
    assert.deepEqual([sent.status, sent.body.accepted], [200, true]);
    await eventually('the first dispatch was deferred', () => taken === 1 &&
      Number(lane.db.get('SELECT attempts FROM turn_jobs')?.attempts) === 0);
    assert.deepEqual(lane.ran, [], 'nothing was submitted under the stale authority');
    assert.deepEqual((await lane.request('owner', '/messages', { key: 'message-1', body: { conversation, text: 'What is on today?' } })).status, 200,
      'the same send is still the admitted one');

    const read = await lane.settled('owner', conversation);
    assert.deepEqual(texts(read), ['What is on today?', 'Two things are on today.'], 'authorized afresh, the same send runs');
    assert.deepEqual([taken, lane.ran.length], [2, 1]);
    assert.deepEqual(lane.db.all('SELECT attempts, status FROM turn_jobs').map((row) => [Number(row.attempts), String(row.status)]), [[1, 'done']],
      'one attempt was spent, on the dispatch that was sent');
  });
});

test('a personal-token principal, and a person who may edit an Agent but not DM it, are refused by every route', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const memory = await lane.admin('member', `/admin/api/agents/${PRIVATE_AGENT}/memory`);
    assert.equal(memory.status, 200, 'the member may edit the Agent that only its creator may DM');

    for (const [who, as, agent] of [
      ['a personal token of the Owner', 'token', AGENT],
      ['a member who may edit but not DM', 'member', PRIVATE_AGENT],
    ] as const) {
      const refusal = { status: 403, body: { error: 'chat_unavailable' } };
      assert.deepEqual(await lane.request(as, '/availability', { agent }), { status: 200, body: { available: false } }, who);
      assert.deepEqual(await lane.request(as, '', { agent }), refusal, `${who}: read`);
      assert.deepEqual(await lane.request(as, '', { agent, query: `conversation=${conversation}&since=1` }), refusal, `${who}: poll`);
      for (const [route, body] of [
        ['/messages', { conversation, text: 'Hello' }],
        ['/press', { conversation, message: 'a'.repeat(96), messageRevision: 1, control: 'b'.repeat(96) }],
        ['/stop', { conversation }],
        ['/new', { conversation }],
      ] as const) {
        assert.deepEqual(await lane.request(as, route, { agent, key: `key-${who.length}-${route.slice(1)}`, body }), refusal, `${who}: ${route}`);
      }
    }
    assert.deepEqual(await lane.request('owner', '/availability'), { status: 200, body: { available: true } });
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM web_chat_conversations')!.n), 1, 'only the Owner\'s own conversation exists');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM turn_jobs')!.n), 0);
    assert.deepEqual(lane.ran, []);
  });
});

test('a Slack DM turn runs and answers in Slack as before, and touches no web conversation', async () => {
  await withLane(async (lane) => {
    // A DM to the installation's bot is Chickpea's own, which runs on the Workspace default model.
    await lane.stores.config.putWorkspaceModelDefault({
      workspaceId: TEAM, modelId: 'local-stub/web-chat-e2e', provenance: 'admin_selected',
      lastChangedByMembershipId: lane.owner.membership.id,
    }, (await lane.stores.config.getWorkspaceModelDefault(TEAM))?.revision ?? 0);
    lane.models.push(() => 'Two things are on today.');
    await lane.slackEvent({
      type: 'message', channel: OWNER_DM, channel_type: 'im', user: OWNER, text: 'What is on today?', ts: '1797000000.000100',
    });

    const finals = lane.slack.finals();
    assert.equal(finals.length, 1, 'the DM\'s event is held until its reply is delivered, as before');
    assert.match(JSON.stringify(finals[0]), /Two things are on today\./);
    const written = lane.wire().filter(({ method }) => SLACK_WRITE.test(method));
    assert.ok(written.length > 0);
    assert.deepEqual([...new Set(written.map(({ body }) => body.channel ?? body.channel_id))], [OWNER_DM], 'every write is in the DM');
    assert.deepEqual(lane.db.all("SELECT name FROM sqlite_master WHERE name LIKE 'web_chat_%'"), [],
      'the web conversation store was never opened');
    assert.equal(lane.ran.length, 1);
  });
});
