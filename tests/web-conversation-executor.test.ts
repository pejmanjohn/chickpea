import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createBrowserAction, getBrowserAction } from '../src/browser/actions.ts';
import { admitWebConversationMessage } from '../src/channels/slack.ts';
import { CfSlackStateStore } from '../src/config/cf-state-proxies.ts';
import type { TagStateRpc, TurnJob } from '../src/config/state-rpc.ts';
import { ManagementStoreLogic } from '../src/management/store.ts';
import { ManagementError } from '../src/management/types.ts';
import { webProposalClaims } from '../src/management/web-proposal-claim.ts';
import { runNodeScheduledDuties } from '../src/routines/node-duties.ts';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import { createGatewaySlackWebClient } from '../src/slack/gateway/web-client.ts';
import {
  SlackInstallationUnavailableError,
  verifySlackInstallationTurnAccess,
  type SlackInstallationExecutionContext,
  type SlackInstallationExecutionResolver,
} from '../src/slack/installation-execution.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import type { SlackTransport } from '../src/slack/transport/types.ts';
import { bindWebConversation, webRepairAuthorizer } from '../src/slack/web-conversation-binding.ts';
import { isWebTurnRefusal, WEB_TURN_REFUSED_REASON } from '../src/slack/web-conversation-support.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb, type NodeStateDb } from '../src/state/node-state-db.ts';
import { startNewWebChat } from '../src/web-chat/retirement.ts';
import { sendWebChatMessage, type WebChatSendInput } from '../src/web-chat/send.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import { authorizeWebTurn } from '../src/web-chat/turn-fence.ts';
import { type AdmissionFixture, dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';

interface World extends AdmissionFixture {
  db: NodeStateDb;
  logic: WebChatStoreLogic;
  channelId: string;
  membershipId: string;
  /** What Slack says of the person now, over the workspace's full member. */
  slack: { user: Record<string, unknown>; fails: boolean; asked: string[] };
  send(clientMessageId: string, text: string, overrides?: Partial<WebChatSendInput>): ReturnType<typeof sendWebChatMessage>;
  /** A web turn's preflight where it would be dispatched, repaired or reattached. */
  dispatch(turn: TurnJob['turn']): Promise<void>;
  /** Whether the run the conversation's person started may have its presentation repaired. */
  mayRepair(): Promise<'allowed' | 'denied' | 'unavailable'>;
  messages(channelId?: string): Array<{ ts: string; text: string; thread: string | null }>;
  count(table: string, channelId?: string): number;
}

/**
 * An installation whose stores share one database file, as they do in
 * service, with a live web conversation for the Agent's creator. The stores
 * are asked as a build that runs web turns: this build's own level is raised
 * by its own change.
 */
async function withWorld(run: (world: World) => Promise<void>, level = 1): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-executor-'));
  const stateDbPath = join(directory, 'state.db');
  try {
    await withAdmissionFixture(async (fixture) => {
      const db = openStateDb(stateDbPath);
      const logic = new WebChatStoreLogic(db, Date.now, 1);
      fixture.stores.webChat = promisify(logic, { close: () => undefined });
      const state = new SqliteSlackStateStore(stateDbPath, Date.now, { webConversationLevel: level });
      fixture.stores.slackState = state;
      const support = await fixture.stores.config.getAgent('agent_support');
      const membershipId = support.creatorMembershipId!;
      const { channelId } = logic.open({ workspaceId: 'T1', agentId: 'agent_support', membershipId, slackUserId: 'U1' });
      const { stores, gateway, enqueued } = fixture;
      const slack: World['slack'] = { user: {}, fails: false, asked: [] };
      const call = gateway.call.bind(gateway) as (operation: string, ...rest: unknown[]) => Promise<{ user?: object }>;
      (gateway as unknown as { call: typeof call }).call = async (operation, ...rest) => {
        slack.asked.push(operation);
        if (operation !== 'users.info') return call(operation, ...rest);
        if (slack.fails) throw new Error('Slack did not answer.');
        return { user: { ...(await call(operation, ...rest)).user, ...slack.user } };
      };
      // An executor's resolver: the installation's context, bound to the turn's conversation with the stores the rule reads.
      const context: SlackInstallationExecutionContext & { transport: SlackTransport } = {
        workspaceId: 'T1', transportMode: 'gateway', sharedAppReads: false, botUserId: 'UBOT',
        transport: createGatewaySlackTransport(gateway), client: createGatewaySlackWebClient(gateway),
      };
      const resolve: SlackInstallationExecutionResolver = (_workspaceId, _run, conversation) => bindWebConversation(
        context, 'T1', conversation, () => stores.webChat!, () => ({ identity: stores.identity, config: stores.config }),
      );
      const world: World = {
        ...fixture,
        db,
        logic,
        channelId,
        membershipId,
        slack,
        send: (clientMessageId, text, overrides = {}) => sendWebChatMessage({
          workspaceId: 'T1', channelId, agentId: 'agent_support', membershipId, slackUserId: 'U1',
          clientMessageId, text, stores,
          admit: (message) => admitWebConversationMessage({
            ...message,
            provided: {
              stores,
              gatewayClient: gateway,
              enqueueTurn: async (job: TurnJob) => {
                enqueued.push(job);
                return { ok: true, value: null };
              },
            },
          }),
          ...overrides,
        }),
        dispatch: async (turn) => verifySlackInstallationTurnAccess(await resolve('T1', undefined, turn.channelId), turn),
        mayRepair: () => webRepairAuthorizer(resolve)({ workspaceId: 'T1', channelId, requesterUserId: 'U1' }),
        messages: (id = channelId) => db.all(
          'SELECT ts, text, thread_ts FROM web_chat_messages WHERE channel_id = ? ORDER BY ts', id,
        ).map((row) => ({ ts: String(row.ts), text: String(row.text), thread: row.thread_ts === null ? null : String(row.thread_ts) })),
        count: (table, id = channelId) => Number(db.get(
          table === 'turn_jobs'
            ? 'SELECT COUNT(*) AS n FROM turn_jobs WHERE thread_key LIKE ?'
            : `SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`,
          table === 'turn_jobs' ? `T1:${id}:%` : id,
        )?.n),
      };
      try {
        await run(world);
      } finally {
        state.close();
        db.close();
      }
    }, { stateDbPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const refusedFinally = (error: unknown) =>
  error instanceof SlackInstallationUnavailableError && error.reasonCode === WEB_TURN_REFUSED_REASON && !error.retryable;

/** Each way the conversation's person stops passing the chat rule, and how to put it back. */
const LOST_ACCESS: ReadonlyArray<[string, (world: World) => Promise<() => Promise<void>>]> = [
  ['a guest', async ({ slack }) => {
    slack.user = { is_restricted: true };
    return async () => { slack.user = {}; };
  }],
  ['a deactivated Slack user', async ({ slack }) => {
    slack.user = { deleted: true };
    return async () => { slack.user = {}; };
  }],
  ['a suspended access overlay', async ({ stores, membershipId }) => {
    const { organizationId } = (await stores.identity.getMembership(membershipId))!;
    await stores.identity.setMembershipAccessOverlay({ membershipId, organizationId, accessStatus: 'suspended' });
    return async () => { await stores.identity.setMembershipAccessOverlay({ membershipId, organizationId, accessStatus: 'active' }); };
  }],
  ['a person demoted out of edit access', async ({ db, membershipId }) => {
    // Another member's Agent that Admins may also DM: an Owner or Admin passes the rule, a Member does not.
    db.run("UPDATE config_agents SET creator_membership_id = 'membership_of_someone_else', unplaced_dm_access = 'creator_and_admins'");
    db.run("UPDATE identity_memberships SET role = 'member' WHERE membership_id = ?", membershipId);
    return async () => {
      db.run("UPDATE identity_memberships SET role = 'owner' WHERE membership_id = ?", membershipId);
    };
  }],
  ['a membership whose Slack link moved to another Slack user', async ({ db, membershipId }) => {
    db.run("UPDATE identity_slack_bindings SET slack_user_id = 'U7' WHERE membership_id = ?", membershipId);
    return async () => {
      db.run("UPDATE identity_slack_bindings SET slack_user_id = 'U1' WHERE membership_id = ?", membershipId);
    };
  }],
];

test('a send stores the person\'s message and queues its turn in one admission, as a DM to the conversation\'s Agent', async () => {
  await withWorld(async (world) => {
    const first = await world.send('m1', 'What changed in the plan?');
    assert.equal(first.outcome, 'accepted');
    const [stored] = world.messages();
    assert.deepEqual({ text: stored?.text, thread: stored?.thread }, { text: 'What changed in the plan?', thread: null });
    const [job] = world.enqueued;
    assert.equal(job?.evtKey, `evt:web:${world.channelId}:m1`);
    assert.equal(job?.assignment.agentId, 'agent_support');
    assert.deepEqual(
      { channel: job?.turn.channelId, ts: job?.turn.messageTs, thread: job?.turn.threadTs, user: job?.turn.userId, kind: job?.turn.channelType },
      { channel: world.channelId, ts: stored?.ts, thread: stored?.ts, user: 'U1', kind: 'im' },
    );
    assert.equal(world.count('turn_jobs'), 1, 'the turn row is written with a thread key');
    assert.equal(first.outcome === 'accepted' && first.conversation.rootTs, stored?.ts);
    assert.equal(world.count('config_slack_public_context'), 1, 'the accepted message enters the thread record');

    const second = await world.send('m2', 'And the budget?');
    assert.equal(second.outcome, 'accepted');
    const [, reply] = world.messages();
    assert.equal(reply?.thread, stored?.ts, 'a later message replies in the one thread');
    assert.equal(world.enqueued[1]?.turn.threadTs, stored?.ts);
    assert.ok(reply!.ts > stored!.ts);
    assert.equal(world.count('config_slack_public_context'), 2, 'once each, by the admission alone');
    await world.dispatch(job!.turn);
  });
});

test('a retried send returns the earlier admission, and the same id with other text is refused', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const again = await world.send('m1', 'Hello there.');
    assert.deepEqual({ outcome: again.outcome, duplicate: 'duplicate' in again && again.duplicate }, { outcome: 'accepted', duplicate: true });
    assert.equal((await world.send('m1', 'Something else.')).outcome, 'duplicate_message');
    assert.equal(world.messages().length, 1);
    assert.equal(world.enqueued.length, 1);
    assert.equal(world.count('turn_jobs'), 1);
    for (const id of ['', 'has space', 'a:b', 'x'.repeat(129)]) {
      assert.equal((await world.send(id, 'Hello.')).outcome, 'invalid_message', JSON.stringify(id));
    }
    assert.equal(world.messages().length, 1);
  });
});

test('a typed stop is accepted: its message is stored and the running turn takes it', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Write the long report.')).outcome, 'accepted');
    world.db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE thread_key LIKE ?', Date.now(), `T1:${world.channelId}:%`);
    const stopped = await world.send('m2', 'stop');
    assert.equal(stopped.outcome, 'accepted', 'the message is stored and the stop taken');
    assert.deepEqual(world.messages().map(({ text }) => text), ['Write the long report.', 'stop']);
    assert.equal(world.enqueued.length, 1, 'a stop queues no turn of its own');
    const [head] = world.db.all('SELECT stop_json FROM turn_jobs WHERE thread_key LIKE ?', `T1:${world.channelId}:%`);
    assert.match(String(head?.stop_json), /"source":"typed"/, 'the running turn carries the stop');
    const retry = await world.send('m2', 'stop');
    assert.deepEqual({ outcome: retry.outcome, duplicate: 'duplicate' in retry && retry.duplicate }, { outcome: 'accepted', duplicate: true });
  });

});

test('an edit of the Agent during a send refuses nothing: the rule is decided again and the send admitted', async () => {
  await withWorld(async (world) => {
    let edits = 0;
    const racing = await world.send('m1', 'Hello there.', {
      admit: async (message) => {
        const admit = world.stores.slackState.admitWebTurn!.bind(world.stores.slackState);
        // The Agent changes after the rule was decided and before the store's transaction, once.
        world.stores.slackState.admitWebTurn = async (request) => {
          if (request.kind === 'admit' && edits++ === 0) await world.stores.config.updateAgent('agent_support', { instructions: 'Changed.' });
          return admit(request);
        };
        try {
          return await admitWebConversationMessage({
            ...message,
            provided: { stores: world.stores, gatewayClient: world.gateway, enqueueTurn: async (job: TurnJob) => (world.enqueued.push(job), { ok: true, value: null }) },
          });
        } finally {
          world.stores.slackState.admitWebTurn = admit;
        }
      },
    });
    assert.equal(racing.outcome, 'accepted');
    assert.ok(edits >= 2, 'the store was asked again with the authority decided again');
    assert.equal(world.messages().length, 1);
    assert.equal(world.enqueued.length, 1);
  });
});

for (const [who, lose] of LOST_ACCESS) {
  test(`${who} is refused at send and at dispatch, with nothing stored, queued, recorded or classified`, async () => {
    await withWorld(async (world) => {
      assert.equal((await world.send('m1', 'Before.')).outcome, 'accepted');
      const [queued] = world.enqueued;
      await world.dispatch(queued!.turn);
      const browserAction = await createBrowserAction(world.stores.settings, {
        workspaceId: 'T1', channelId: world.channelId, threadTs: queued!.turn.threadTs, agentId: 'agent_support',
        actorSlackUserId: 'U1', actorMembershipId: world.membershipId,
        loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
        title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
        description: 'click "Confirm change"',
      });

      const restore = await lose(world);
      world.slack.asked.length = 0;
      for (const [id, text] of [['m2', 'The secret plan is ready.'], ['m3', 'approve']] as const) {
        assert.equal((await world.send(id, text)).outcome, 'chat_unavailable', text);
      }
      assert.deepEqual(world.messages().map(({ text }) => text), ['Before.']);
      assert.equal(world.enqueued.length, 1);
      assert.equal(world.count('turn_jobs'), 1);
      assert.equal(world.count('config_slack_public_context'), 1, 'a refused send leaves no text in the thread record');
      assert.equal((await getBrowserAction(world.stores.settings, browserAction.id))?.status, 'pending', 'and answers no browser step');
      assert.deepEqual(world.slack.asked.filter((operation) => operation !== 'users.info'), [],
        'refused before anything reads the turn: no routing, no classification');
      await assert.rejects(world.dispatch(queued!.turn), refusedFinally, 'the queued turn is refused where it would run');
      assert.equal(await world.mayRepair(), 'denied', 'and its presentation is not repaired');

      await restore();
      await world.dispatch(queued!.turn);
      assert.equal(await world.mayRepair(), 'allowed');
      assert.equal((await world.send('m4', 'approve')).outcome, 'accepted');
      const answered = await getBrowserAction(world.stores.settings, browserAction.id);
      assert.deepEqual(
        { status: answered?.status, by: answered?.approvedMessageTs },
        { status: 'approved', by: world.messages().at(-1)?.ts },
        'an admitted approve answers the step with its committed message',
      );
    });
  });
}

test('a send the store refuses answers no browser step, and a turn that is not its person\'s is not admitted', async () => {
  await withWorld(async (world) => {
    const { stores } = world;
    assert.equal((await world.send('m1', 'Before.')).outcome, 'accepted');
    const browserAction = await createBrowserAction(stores.settings, {
      workspaceId: 'T1', channelId: world.channelId, threadTs: world.enqueued[0]!.turn.threadTs, agentId: 'agent_support',
      actorSlackUserId: 'U1', actorMembershipId: world.membershipId,
      loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
      title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
      description: 'click "Confirm change"',
    });
    const provided = { stores, gatewayClient: world.gateway, enqueueTurn: async (job: TurnJob) => (world.enqueued.push(job), { ok: true as const, value: null }) };
    const stranger = await admitWebConversationMessage({
      workspaceId: 'T1', channelId: world.channelId, slackUserId: 'U2', messageTs: '1900000000.000001',
      threadTs: world.enqueued[0]!.turn.threadTs, send: { clientMessageId: 'x1', text: 'approve' }, provided,
    });
    assert.deepEqual([stranger?.refusal, stranger?.stored], ['conversation_replaced', undefined]);

    // New chat commits after the rule passed and the step was read, before the store's transaction.
    const admit = stores.slackState.admitWebTurn!.bind(stores.slackState);
    stores.slackState.admitWebTurn = async (request) => {
      if (request.kind === 'admit') world.logic.retire('T1', world.channelId);
      return admit(request);
    };
    assert.equal((await world.send('m2', 'approve', { admit: (message) => admitWebConversationMessage({ ...message, provided }) })).outcome,
      'conversation_replaced');
    assert.equal((await getBrowserAction(stores.settings, browserAction.id))?.status, 'pending');
    assert.equal(world.enqueued.length, 1);
  });
});

test('Slack not answering for the person leaves a send and a queued turn to be asked again', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Before.')).outcome, 'accepted');
    world.slack.fails = true;
    assert.equal((await world.send('m2', 'Hello?')).outcome, 'unavailable');
    assert.equal(world.messages().length, 1);
    await assert.rejects(world.dispatch(world.enqueued[0]!.turn), (error: unknown) =>
      error instanceof SlackInstallationUnavailableError && error.reasonCode === WEB_TURN_REFUSED_REASON && error.retryable);
  });
});

test('a web turn is authorized again where it would run: the generation, its person, and the authority the rule read', async () => {
  await withWorld(async (world) => {
    const { stores, gateway } = world;
    const transport = createGatewaySlackTransport(gateway);
    const ask = (turn: { channelId: string; userId?: string; actorMembershipId?: string }, store = stores.webChat!) => authorizeWebTurn({
      turn: { workspaceId: 'T1', userId: 'U1', ...turn },
      store, identity: stores.identity, config: stores.config,
      slackMember: (id) => transport.lookupMember(id), placementFacts: transport,
    });
    assert.equal(await ask({ channelId: world.channelId }), 'allowed');
    assert.equal(await ask({ channelId: world.channelId, actorMembershipId: world.membershipId }), 'allowed');
    assert.equal(await ask({ channelId: world.channelId, userId: 'U2' }), 'denied', 'only the conversation\'s person');
    assert.equal(await ask({ channelId: world.channelId, actorMembershipId: 'membership_of_someone_else' }), 'denied', 'and their membership');
    assert.equal(await ask({ channelId: 'Dweb_aaaaaaaaaaaaaaaa' }), 'denied', 'a generation never minted');
    assert.equal(await ask({ channelId: world.channelId }, { execute: async () => ({ ok: false, error: 'service_unavailable' }) }), 'unavailable');
    // The Agent changes between the rule and the store's recheck: asked again, never allowed on the stale read.
    let described = 0;
    assert.equal(await ask({ channelId: world.channelId }, {
      execute: async (request) => {
        if (described++ === 1) await stores.config.updateAgent('agent_support', { instructions: 'Changed.' });
        return stores.webChat!.execute(request);
      },
    }), 'unavailable');
    assert.equal(await ask({ channelId: world.channelId }), 'allowed');

    const turn = dmTurn('7000.000100', 'Hello.', { channelId: world.channelId });
    await world.dispatch(turn);
    // A context that cannot ask refuses: admission's word alone runs no web turn.
    const context = { workspaceId: 'T1', transportMode: 'gateway', sharedAppReads: false, botUserId: 'UBOT', client: {} as never } satisfies SlackInstallationExecutionContext;
    const unasked = await bindWebConversation(context, 'T1', world.channelId, () => stores.webChat!);
    await assert.rejects(verifySlackInstallationTurnAccess(unasked, turn), isWebTurnRefusal);
    assert.equal(await webRepairAuthorizer(async () => unasked)({ workspaceId: 'T1', channelId: world.channelId, requesterUserId: 'U1' }), 'denied');
    assert.equal(await world.mayRepair(), 'allowed');
    await verifySlackInstallationTurnAccess(context, dmTurn('7000.000200', 'Hello.'));

    await stores.config.updateAgent('agent_support', { enabled: false });
    await assert.rejects(world.dispatch(turn), isWebTurnRefusal);
    await stores.config.updateAgent('agent_support', { enabled: true });
    await world.dispatch(turn);
  });
});

test('New chat with a queued turn: the turn is refused at dispatch and the conversation is gone', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const next = await startNewWebChat({
      workspaceId: 'T1', channelId: world.channelId, membershipId: world.membershipId, slackUserId: 'U1',
      stores: world.stores, webChat: world.stores.webChat!,
    });
    assert.ok(next && next.channelId !== world.channelId && next.generation === 2 && next.slackUserId === 'U1');
    await assert.rejects(world.dispatch(world.enqueued[0]!.turn), refusedFinally);
    assert.equal((await world.send('m2', 'Still there?')).outcome, 'conversation_replaced');
    assert.deepEqual(world.messages(), []);
    assert.equal((await world.send('m3', 'A fresh start.', { channelId: next.channelId })).outcome, 'accepted');
    assert.equal(world.messages(next.channelId)[0]?.thread, null, 'the next generation is a new thread');
  });
});

test('New chat with a running turn: Stop is asked, the conversation is deleted, late writes are refused, and the DM\'s records stay', async () => {
  await withWorld(async (world) => {
    const { stores, db } = world;
    assert.equal((await world.send('m1', 'Write the long report.')).outcome, 'accepted');
    db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE thread_key LIKE ?', Date.now(), `T1:${world.channelId}:%`);
    const bot = { workspaceId: 'T1', channelId: world.channelId, botUserId: 'UBOT' };
    const working = await stores.webChat!.execute({ op: 'post', ...bot, text: 'Working on it.' });
    assert.ok(working.ok && working.message);
    await stores.webChat!.execute({ op: 'set_status', workspaceId: 'T1', channelId: world.channelId, status: { text: 'Reading…' } });
    world.logic.issueTrigger('T1', world.channelId);
    await stores.config.putSlackPublicContext({
      workspaceId: 'T1', channelId: world.channelId, rootTs: world.messages()[0]!.ts, messageTs: working.message.ts,
      role: 'agent', agentId: 'agent_support', text: 'Working on it.',
    });
    const kept = ['turn_jobs', 'config_slack_public_context', 'config_agent_thread_routes'].map((table) => [table, world.count(table)] as const);
    assert.deepEqual(kept.map(([, n]) => n > 0), [true, true, true]);

    const stale = { workspaceId: 'T1', channelId: world.channelId, slackUserId: 'U1', stores, webChat: stores.webChat! };
    assert.equal(await startNewWebChat({ ...stale, membershipId: 'membership_of_someone_else' }), undefined, 'another person clears nothing');
    assert.equal(world.messages().length, 2);
    const next = await startNewWebChat({ ...stale, membershipId: world.membershipId });
    assert.ok(next && next.generation === 2);
    assert.equal(await startNewWebChat({ ...stale, membershipId: world.membershipId }), undefined, 'a stale tab stops and clears nothing');

    const [head] = db.all('SELECT stop_json FROM turn_jobs WHERE thread_key LIKE ?', `T1:${world.channelId}:%`);
    assert.match(String(head?.stop_json), /"source":"button"/, 'the running turn was asked to stop, as the Stop button asks');
    for (const table of ['web_chat_messages', 'web_chat_triggers']) assert.equal(world.count(table), 0, table);
    assert.deepEqual(
      db.all('SELECT retired_at IS NOT NULL AS retired, open_modal_json, status_line_json FROM web_chat_conversations WHERE channel_id = ?', world.channelId)
        .map((row) => ({ ...row })),
      [{ retired: 1, open_modal_json: null, status_line_json: null }],
      'the generation\'s row keeps whose it was and no content',
    );
    assert.equal(world.count('web_chat_tombstones'), 1, 'the tombstone is kept');
    for (const [table, before] of kept) assert.equal(world.count(table), before, `${table} is kept as a DM's`);

    for (const late of [
      { op: 'post' as const, ...bot, text: 'Done.' },
      { op: 'update' as const, ...bot, ts: working.message.ts, text: 'Done.' },
      { op: 'set_status' as const, workspaceId: 'T1', channelId: world.channelId, status: null },
    ]) {
      assert.deepEqual(await stores.webChat!.execute(late), { ok: false, error: 'channel_not_found' }, late.op);
    }
    await assert.rejects(stores.config.putSlackPublicContext({
      workspaceId: 'T1', channelId: world.channelId, rootTs: '1700000000.000001', messageTs: '1700000000.000002',
      role: 'agent', agentId: 'agent_support', text: 'Done.',
    }), /channel_not_found/, 'a late copy for the thread record is refused');
    assert.equal(await stores.config.seedSlackPublicContext([{
      workspaceId: 'T1', channelId: world.channelId, rootTs: '1700000000.000001', messageTs: '1700000000.000003',
      role: 'human', text: 'Late.', authorId: 'U1',
    }]), 0);
    assert.equal(world.count('web_chat_messages'), 0, 'the conversation cannot come back');
    await assert.rejects(world.dispatch(world.enqueued[0]!.turn), refusedFinally, 'a reattach is refused');
  });
});

test('removing a member and deleting an Agent delete the conversation in the same write', async () => {
  await withWorld(async (world) => {
    const { stores, db, logic } = world;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const other = logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: world.membershipId, slackUserId: 'U1' });
    logic.appendPersonMessage({ workspaceId: 'T1', channelId: other.channelId, clientMessageId: 'o1', text: 'To the other Agent.' });
    const someone = logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: 'membership_of_someone_else', slackUserId: 'U2' });
    logic.appendPersonMessage({ workspaceId: 'T1', channelId: someone.channelId, clientMessageId: 's1', text: 'Mine.' });

    // The deletion rolls back with its caller's transaction.
    assert.throws(() => db.transaction(() => {
      db.run('DELETE FROM web_chat_messages WHERE channel_id = ?', someone.channelId);
      throw new Error('rolled back');
    }), /rolled back/);
    await stores.config.deleteAgent('agent_support');
    assert.deepEqual(logic.tombstones('T1'), [world.channelId]);
    assert.equal(world.count('web_chat_messages'), 0);
    assert.equal(world.count('web_chat_messages', other.channelId), 1, 'another Agent\'s conversation is untouched');
    await assert.rejects(world.dispatch(world.enqueued[0]!.turn), refusedFinally);

    const second = await stores.identity.provisionSlackMember({ slackTeamId: 'T1', slackUserId: 'U9' });
    assert.ok('resolution' in second && second.resolution);
    const removed = logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: second.resolution.membership.id, slackUserId: 'U9' });
    logic.appendPersonMessage({ workspaceId: 'T1', channelId: removed.channelId, clientMessageId: 'r1', text: 'Before I go.' });
    await stores.identity.updateMembershipAuthority({
      membershipId: second.resolution.membership.id, actorMembershipId: world.membershipId, status: 'removed',
      correlationId: 'request_removal', authenticationSurface: 'better_auth', reasonCode: 'owner_removed_member',
    });
    assert.equal(world.count('web_chat_messages', removed.channelId), 0, 'a removed member\'s conversation is deleted with the membership');
    assert.ok(logic.tombstones('T1').includes(removed.channelId));
    assert.equal(world.count('web_chat_messages', someone.channelId), 1);
    assert.equal(world.count('web_chat_messages', other.channelId), 1);
  });
});

test('a proposal made in a web conversation is claimed only while its generation is live, by the scope it was stored with', async () => {
  await withWorld(async (world) => {
    const { db } = world;
    const management = new ManagementStoreLogic(db, 1);
    const scopeOf = (channelId: string) => `slack:T1:${channelId}:dm:agent:agent_support`;
    const propose = (proposalId: string, channelId: string) => db.run(
      `INSERT INTO management_change_set_proposals (
         proposal_id, organization_id, actor_user_id, actor_membership_id, origin_key, approval_scope_key,
         idempotency_key, guide_version, authoring_reason, operations_json, digest, preview_json, target_revisions_json,
         status, created_at, updated_at
       ) VALUES (?, 'org', 'user', ?, 'origin', ?, ?, '1', 'request', '[]', 'digest', '{}', '{}', 'pending', 1, 1)`,
      proposalId, world.membershipId, scopeOf(channelId), proposalId,
    );
    const claimOf = (proposalId: string) => ({
      proposalId, organizationId: 'org', actorUserId: 'user', actorMembershipId: world.membershipId,
      originKey: 'origin', approvalScopeKey: scopeOf(world.channelId), at: 2,
    });
    const conversation = { workspaceId: 'T1', channelId: world.channelId };
    const stale = (error: unknown) => error instanceof ManagementError && error.code === 'proposal_stale';
    propose('proposal_before', world.channelId);
    propose('proposal_after', world.channelId);
    propose('proposal_slack', 'D1');

    const other = world.logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: world.membershipId, slackUserId: 'U1' });
    assert.throws(() => management.claimWebChangeSetProposal({
      conversation: { workspaceId: 'T1', channelId: other.channelId }, claim: claimOf('proposal_before'),
    }), stale, 'a claim that names another live conversation than the proposal\'s own');
    assert.throws(() => management.claimWebChangeSetProposal({ conversation, claim: claimOf('proposal_slack') }), stale,
      'a proposal stored for a Slack DM is no web proposal');
    assert.throws(() => new ManagementStoreLogic(db).claimWebChangeSetProposal({ conversation, claim: claimOf('proposal_before') }), stale,
      'this build\'s store claims none');

    // Claimed before New chat: it is applying, and goes on to apply.
    assert.equal(management.claimWebChangeSetProposal({ conversation, claim: claimOf('proposal_before') }).status, 'applying');
    world.logic.restart('T1', world.channelId);
    assert.equal(management.saveChangeSetProposalProgress('proposal_before', { outcomes: [] } as never, 2, 3).status, 'applying');
    // Claimed after New chat: refused, and so is a recovery claim.
    for (const claim of [claimOf('proposal_after'), { ...claimOf('proposal_after'), expectedUpdatedAt: 1 }]) {
      assert.throws(() => management.claimWebChangeSetProposal({ conversation, claim }), stale);
    }
    assert.equal(String(db.get("SELECT status FROM management_change_set_proposals WHERE proposal_id = 'proposal_after'")?.status), 'pending');

    const asked: string[] = [];
    const store = { claimWebChangeSetProposal: async (input: { conversation: unknown }) => (asked.push(JSON.stringify(input.conversation)), {} as never) };
    await webProposalClaims(store, conversation, 1).claim(claimOf('proposal_after'));
    await webProposalClaims(store, conversation, 1).reclaim({ ...claimOf('proposal_after'), expectedUpdatedAt: 1 });
    assert.deepEqual(asked, [JSON.stringify(conversation), JSON.stringify(conversation)]);
    assert.throws(() => webProposalClaims(store, conversation), /cannot apply a change proposed in a web conversation/, 'this build applies none');
    assert.throws(() => webProposalClaims({}, conversation, 1), /cannot apply a change proposed in a web conversation/);
    assert.equal(asked.length, 2, 'a refused proposal is never claimed');
  });
});

test('a store that admits no web turn, or is from before the methods, admits nothing and starts no generation', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'chat_not_ready');
    assert.deepEqual(world.messages(), []);
    assert.equal(world.count('turn_jobs'), 0);
    assert.deepEqual(world.enqueued, []);
    assert.equal(world.count('config_slack_public_context'), 0);
    assert.deepEqual(
      await world.stores.slackState.retireWebChat!({ op: 'restart', workspaceId: 'T1', channelId: world.channelId, slackUserId: 'U1' }),
      { op: 'restart' },
      'New chat starts no generation there',
    );
    assert.equal((await world.stores.webChat!.execute({ op: 'describe', workspaceId: 'T1', channelId: world.channelId })).ok, true);
    assert.throws(() => new WebChatStoreLogic(world.db).open({ workspaceId: 'T1', agentId: 'agent_x', membershipId: 'm', slackUserId: 'U' }),
      /starts no web conversation/);
  }, 0);

  const older: Array<[string, Partial<TagStateRpc>]> = [
    ['an older store', {
      webChatAdmit: () => Promise.reject(new TypeError('The RPC receiver does not implement the method "webChatAdmit".')),
      webChatRetire: () => Promise.reject(new TypeError('The RPC receiver does not implement the method "webChatRetire".')),
    }],
    ['a store with no such method', {}],
    ['a disconnected store', {
      webChatAdmit: () => Promise.reject(new Error('Network connection lost.')),
      webChatRetire: () => Promise.reject(new Error('Network connection lost.')),
    }],
  ];
  for (const [label, stub] of older) {
    const store = new CfSlackStateStore(stub as TagStateRpc);
    assert.deepEqual(
      await store.admitWebTurn({ kind: 'prepare', workspaceId: 'T1', channelId: 'Dweb_aaaaaaaaaaaaaaaa', clientMessageId: 'm1', text: 'x' }),
      { ok: false, error: 'unsupported' },
      label,
    );
    assert.deepEqual(
      await store.retireWebChat({ op: 'restart', workspaceId: 'T1', channelId: 'Dweb_aaaaaaaaaaaaaaaa', slackUserId: 'U1' }),
      { op: 'unsupported' },
      label,
    );
  }
});

test('no scheduled duty reads or writes a web conversation', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    world.db.run('UPDATE turn_jobs SET dispatch_started_at = 1 WHERE thread_key LIKE ?', `T1:${world.channelId}:%`);
    const retired = world.logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: world.membershipId, slackUserId: 'U1' });
    world.logic.retire('T1', retired.channelId);
    const snapshot = () => JSON.stringify(['web_chat_conversations', 'web_chat_messages', 'web_chat_tombstones', 'web_chat_triggers', 'turn_jobs']
      .map((table) => world.db.all(`SELECT * FROM ${table} ORDER BY 1, 2, 3`)));
    const before = snapshot();
    const state = world.stores.slackState;
    const touched: string[] = [];
    for (const method of ['admitWebTurn', 'retireWebChat'] as const) {
      state[method] = (async () => { touched.push(method); throw new Error(`${method} was called`); }) as never;
    }
    await runNodeScheduledDuties({ scheduledTime: Date.now() + 48 * 60 * 60_000, owner: 'node:test' }, {
      routines: { nextScheduleActionDueAt: async () => undefined } as never,
      management: {} as never, service: {} as never, settings: {} as never, config: {} as never,
      board: { purgeExpiredBodies: async () => undefined } as never,
      work: { purgeContent: async () => ({}) } as never,
      retryScheduleActions: async () => ({ attempted: 0 }) as never,
      reconcileReceipts: async () => 0,
      runHeartbeat: async () => undefined as never,
      purgeImages: async () => undefined,
      maintainWebsiteLogins: async () => undefined as never,
      keepAliveSchedule: {},
      keepCredentialsAlive: async () => ({}) as never,
    });
    assert.deepEqual(touched, []);
    assert.equal(snapshot(), before, 'a dispatched turn that never settled and a tombstone are both left as they are');
  });
});
