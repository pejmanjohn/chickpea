import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as v from 'valibot';

import { scheduleToolOperation, type SlackManagementSignal } from '../src/management/slack-tools.ts';
import { parseSlackArtifactReceipts, SlackArtifactReceiptSchema } from '../src/slack/artifact-receipts.ts';
import { SlackReadError } from '../src/slack/reading/errors.ts';
import { resolveSlackReadTarget } from '../src/slack/reading/links.ts';
import { SlackReadingService } from '../src/slack/reading/service.ts';
import { hydrateTurnSlackContext } from '../src/slack/turn-context-reads.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { parseSlackAgentSessionStopped } from '../src/slack/types.ts';
import { readCardSetMessage } from '../src/slack/ui/card-set-message.ts';
import { hydrateSlackContextViaWebClient } from '../src/slack/web-client-context.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { dmTurn } from './helpers/admission-fixture.ts';

const WEB = 'Dweb_abcdefghijklmnop';
const OTHER_WEB = 'Dweb_bcdefghijklmnopa';

/** The shared app's budget with nothing left: any reservation is refused. */
function spentGate() {
  const reserved: string[] = [];
  return {
    reserved,
    gated: true,
    reserve: async (method: string) => {
      reserved.push(method);
      return { ok: false as const, retryAt: Date.now() + 60_000 };
    },
    rateLimited: async () => {},
  };
}

function conversationClient() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const page = (ts: string) => ({ ok: true, messages: [{ type: 'message', user: 'U1', ts, text: 'Earlier words.' }] });
  return {
    calls,
    conversations: {
      async replies(args: Record<string, unknown>) { calls.push(['replies', args]); return page('5000.000100'); },
      async history(args: Record<string, unknown>) { calls.push(['history', args]); return page('5000.000100'); },
      async info(args: Record<string, unknown>) {
        calls.push(['info', args]);
        return { ok: true, channel: { id: args.channel, is_im: true, is_member: true } };
      },
    },
    users: { async info() { return { ok: true, user: { id: 'U1' } }; } },
  };
}

test('turn context for a web conversation is read from its client with no Slack read reserved; a Slack DM still spends the budget', async () => {
  for (const [channelId, read] of [[WEB, true], ['D1', false]] as const) {
    const gate = spentGate();
    const client = conversationClient();
    const turn = dmTurn('5000.000200', 'And now?', { channelId, threadTs: '5000.000100' });
    const context = await hydrateSlackContextViaWebClient(client as never, turn, {
      readGate: gate as never,
      // A paced install answers a recorded thread from its record; a web conversation never takes that path.
      threadRecord: read ? [{ messageTs: '5000.000100', rootTs: '5000.000100' } as never] : [],
    });
    assert.deepEqual(gate.reserved, read ? [] : ['conversations.replies'], channelId);
    assert.deepEqual(client.calls.map(([method]) => method), read ? ['replies'] : [], channelId);
    assert.equal(context.degradations.some((code) => code.endsWith('read_budget')), !read, channelId);
    if (read) assert.equal(client.calls[0]![1].limit, 200, 'the page is not the paced app\'s 15');
  }
});

test('a turn on a shared app reads a web conversation unpaced and seeds its record uncapped; a Slack DM is paced and capped', async () => {
  for (const [channelId, web] of [[WEB, true], ['D1', false]] as const) {
    const client = conversationClient();
    const turn = dmTurn('5000.000200', 'And now?', { channelId, threadTs: '5000.000100', workspaceId: `T_PACED_${web}` });
    const unpaced = await hydrateTurnSlackContext({ client: client as never, turn, sharedAppReads: true, pacedReads: false });
    assert.equal(unpaced.degradations.includes('slack_context.thread:not_read'), !web, channelId);
    assert.deepEqual(client.calls.map(([method]) => method), web ? ['replies'] : [], channelId);

    const seeded: Array<{ gapBeforeTs?: string }> = [];
    const more = { ...client, conversations: { ...client.conversations, replies: async (args: Record<string, unknown>) => ({
      ...await client.conversations.replies(args), response_metadata: { next_cursor: 'more' },
    }) } };
    await hydrateTurnSlackContext({
      client: more as never, turn, sharedAppReads: true, maxPages: 1,
      record: {
        listSlackPublicContext: async () => [],
        seedSlackPublicContext: async (rows: never[]) => { seeded.push(...rows); return rows.length; },
      } as never,
    });
    assert.equal(client.calls.at(-1)![1].limit, web ? 200 : 15, channelId);
    assert.equal(seeded.length, 1, channelId);
    assert.equal(seeded[0]!.gapBeforeTs !== undefined, !web, 'only a capped Slack read marks a gap');
  }
});

test('a card redraw reads a web conversation with no Slack read reserved; a Slack thread waits for the budget', async () => {
  for (const [channelId, web] of [[WEB, true], ['D1', false]] as const) {
    const gate = spentGate();
    const client = conversationClient();
    const read = await readCardSetMessage(client as never, gate as never, {
      id: 'surface_1', channelId, threadTs: '5000.000100', messageTs: '5000.000100', createdAt: 5_000_000,
    } as never);
    assert.deepEqual(gate.reserved, web ? [] : ['conversations.replies'], channelId);
    assert.deepEqual(client.calls.map(([method]) => method), web ? ['replies'] : [], channelId);
    assert.equal(read, web ? 'not_in_thread' : 'read_budget', channelId);
  }
});

function reader(channelId: string) {
  const gate = spentGate();
  const client = conversationClient();
  const service = new SlackReadingService({
    client: client as never,
    gate: gate as never,
    self: { botUserId: 'UBOT' },
    authority: {
      workspaceId: 'T1',
      managementAgent: false,
      requesterSlackUserId: 'U1',
      current: { channelId, threadTs: '5000.000100', messageTs: '5000.000200' },
      assertActive: async () => {},
      conversation: async (id) => ({ id, im: true, mpim: false, private: true, member: true, shared: false }) as never,
      isMember: async () => true,
      hasActiveGrant: async () => true,
    },
  });
  return { gate, client, service };
}

test('the read tool reads the current web conversation outside the Slack read budget, and a Slack DM inside it', async () => {
  const web = reader(WEB);
  assert.equal(web.service.currentChannelId, WEB);
  const result = await web.service.readChannel({ target: resolveSlackReadTarget({ channel: WEB }, web.service.currentChannelId) });
  assert.equal(result.status, 'ok');
  await web.service.readThread({ target: { channelId: WEB, ts: '5000.000100' } });
  assert.deepEqual(web.gate.reserved, []);
  assert.deepEqual(web.client.calls.filter(([method]) => method !== 'info').map(([method]) => method), ['history', 'replies']);

  const slack = reader('D1');
  await assert.rejects(slack.service.readChannel({ target: { channelId: 'D1' } }), (error: unknown) =>
    error instanceof SlackReadError && error.code === 'rate_limited');
  assert.deepEqual(slack.gate.reserved, ['conversations.history']);
});

test('a web conversation id names a read target only as the conversation the turn runs in', () => {
  assert.deepEqual(resolveSlackReadTarget({ channel: WEB, ts: '5000.000100' }, WEB), { channelId: WEB, ts: '5000.000100' });
  for (const current of [undefined, 'D1', OTHER_WEB]) {
    assert.throws(() => resolveSlackReadTarget({ channel: WEB }, current), SlackReadError, String(current));
  }
  assert.throws(() => resolveSlackReadTarget({ link: `https://acme.slack.com/archives/${WEB}` }, WEB), SlackReadError);
  assert.deepEqual(resolveSlackReadTarget({ channel: 'C123' }, WEB), { channelId: 'C123' });
});

// Defect caught: either validator widened for a web id, so a Slack file could be
// shared into a web conversation, or a Slack delivery could stop a web turn.
test('a Slack artifact receipt and Slack\'s stop event name no web conversation: the web path uses neither', () => {
  const receipt = (channelId: string) => ({
    schemaVersion: 2, fileId: 'F0REPORT001', permalink: 'https://acme.slack.com/files/U1/F0REPORT001/report.txt',
    filename: 'report.txt', kind: 'file', byteLength: 6, stagedAt: 1, completedAt: 2,
    destination: { workspaceId: 'T1', agentId: 'agent_support', channelId, threadTs: '5000.000100' },
  });
  assert.equal(v.safeParse(SlackArtifactReceiptSchema, receipt('D1')).success, true, 'a Slack DM\'s receipt reads as before');
  for (const channelId of [WEB, OTHER_WEB]) {
    assert.equal(v.safeParse(SlackArtifactReceiptSchema, receipt(channelId)).success, false, channelId);
    assert.throws(() => parseSlackArtifactReceipts([{ schemaVersion: 1, receipts: [receipt(channelId)] }]), /receipts are invalid/,
      'a reply that carries one fails closed, so no Slack file is shared into a web conversation');
  }

  const stopped = (channel: string) => parseSlackAgentSessionStopped({
    type: 'agent_session_stopped', user: 'U1', channel, thread_ts: '5000.000100', event_ts: '5000.000300',
  });
  assert.deepEqual(stopped('D1'), { userId: 'U1', channelId: 'D1', threadTs: '5000.000100', eventTs: '5000.000300' });
  assert.equal(stopped(WEB), undefined, 'a web turn is stopped by its conversation\'s own store, never by a Slack event');

  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db);
    const turn = dmTurn('5000.000100', 'Run something long.', { channelId: WEB });
    turns.enqueueInTransaction({
      id: 'turn_web', evtKey: 'evt:web', msgKey: 'msg:web', turn,
      assignment: { workspaceId: 'T1', channelId: WEB, agentId: 'agent_support', agent: { id: 'agent_support' } } as never,
    });
    const decision = turns.stopWebTurnInTransaction({
      kind: 'stop', threadKey: `T1:${WEB}:5000.000100`, source: 'button', stopperUserId: 'U1',
    });
    assert.equal(decision.outcome, 'stopped', 'which takes the web thread key the Slack stop refuses');
    assert.throws(() => turns.steer({
      kind: 'stop', threadKey: `T1:${WEB}:5000.000100`, source: 'button', stopperUserId: 'U1', cutoffTs: '5000.000300',
    }), /admits nothing into a web conversation/);
  } finally {
    db.close();
  }
});

const signal: SlackManagementSignal = {
  agentId: 'agent_support', workspaceId: 'T1', channelId: WEB, conversationKind: 'im',
  threadTs: '5000.000100', slackUserId: 'U1', eventId: 'web:1', messageTs: '5000.000200', turnJobId: `msg:${WEB}:5000.000200`,
};
const create = {
  action: 'create' as const, name: 'Morning digest', description: '', taskText: 'Send me the digest.',
  scheduleKind: 'in' as const, minutes: 5, timezone: 'America/Los_Angeles', outputPolicy: 'post' as const,
  requiredConnectionAccountIds: [],
};

test('a schedule made in a web conversation posts in the person\'s Slack DM, and never stores the web id', () => {
  const made = scheduleToolOperation(signal, create);
  assert.equal(made.kind, 'save_routine');
  assert.deepEqual('destination' in made && made.destination, { kind: 'initiator_dm' });
  assert.equal('channelId' in made ? made.channelId : undefined, undefined);
  assert.doesNotMatch(JSON.stringify(made), /Dweb_/);

  const edited = scheduleToolOperation(signal, { ...create, action: 'edit', routineId: 'routine_1', expectedVersion: 2 });
  assert.equal('destination' in edited ? edited.destination : undefined, undefined, 'an edit keeps its schedule\'s place');
  assert.doesNotMatch(JSON.stringify(edited), /Dweb_/);

  const dm = scheduleToolOperation({ ...signal, channelId: 'D1' }, create);
  assert.deepEqual('destination' in dm && dm.destination, { kind: 'current_dm_thread' }, 'a Slack DM is unchanged');
});

test('only a new schedule made in a web conversation names a Channel; a Slack turn\'s schedule stays where it is asked', () => {
  const named = scheduleToolOperation(signal, { ...create, channelId: 'C1' });
  assert.deepEqual(['channelId' in named && named.channelId, 'destination' in named], ['C1', false]);
  const elsewhere = /only in the conversation it is asked in/;
  assert.throws(() => scheduleToolOperation(signal, { ...create, action: 'edit', routineId: 'routine_1', expectedVersion: 2, channelId: 'C1' }), elsewhere);
  assert.throws(() => scheduleToolOperation({ ...signal, channelId: 'D1' }, { ...create, channelId: 'C1' }), elsewhere);
  const channel = { ...signal, channelId: 'C1', conversationKind: 'channel' as const };
  assert.throws(() => scheduleToolOperation(channel, { ...create, channelId: 'C2' }), elsewhere);
  assert.deepEqual(scheduleToolOperation(channel, { ...create, channelId: 'C1' }), scheduleToolOperation(channel, create),
    'a Slack Channel\'s own id changes nothing');
});

test('a web turn row is refused without a thread key; a Slack row is written as before', () => {
  const db = openStateDb(':memory:');
  try {
    const turnJobs = new TurnJobStoreLogic(db);
    const job = (channelId: string, workspaceId: string) => ({
      id: `msg:${channelId}:5000.000200`, evtKey: `evt:${channelId}${workspaceId}`, msgKey: `msg:${channelId}:5000.000200:${workspaceId}`,
      turn: dmTurn('5000.000200', 'Hello.', { channelId, workspaceId }),
      assignment: { agentId: 'agent_support' },
    }) as never;
    assert.throws(() => turnJobs.enqueueInTransaction(job(WEB, 'T:1')), /needs a thread key/);
    turnJobs.enqueueInTransaction(job(WEB, 'T1'));
    turnJobs.enqueue(job('D1', 'T:1'));
    assert.deepEqual(
      db.all('SELECT thread_key FROM turn_jobs ORDER BY id').map((row) => row.thread_key === null),
      [true, false],
      'the Slack row with unusable coordinates is kept without a key, the web row has one',
    );
  } finally {
    db.close();
  }
});
