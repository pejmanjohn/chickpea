import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { admitWebConversationMessage } from '../src/channels/slack.ts';
import { CfSlackStateStore } from '../src/config/cf-state-proxies.ts';
import type { TagStateRpc, TurnJob } from '../src/config/state-rpc.ts';
import { ManagementStoreLogic } from '../src/management/store.ts';
import { ManagementError } from '../src/management/types.ts';
import { claimsWebProposal } from '../src/management/web-proposal-claim.ts';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import {
  SlackInstallationUnavailableError,
  verifySlackInstallationTurnAccess,
  type SlackInstallationExecutionContext,
} from '../src/slack/installation-execution.ts';
import { slackAgentContinuityKey } from '../src/slack/thread-key.ts';
import { createDirectSlackTransportFromWebClient } from '../src/slack/transport/direct.ts';
import { bindWebConversation } from '../src/slack/web-conversation-binding.ts';
import { isWebTurnRefusal, WEB_TURN_REFUSED_REASON } from '../src/slack/web-conversation-support.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb, type NodeStateDb } from '../src/state/node-state-db.ts';
import { purgeRetiredWebConversations, startNewWebChat } from '../src/web-chat/retirement.ts';
import { retireWebConversationsOf } from '../src/web-chat/retire.ts';
import { sendWebChatMessage, type WebChatSendInput } from '../src/web-chat/send.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import { authorizeWebTurn } from '../src/web-chat/turn-fence.ts';
import { opaqueId } from '../src/work/admission.ts';
import { type AdmissionFixture, dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';

interface World extends AdmissionFixture {
  db: NodeStateDb;
  logic: WebChatStoreLogic;
  channelId: string;
  membershipId: string;
  placementFacts: WebChatSendInput['placementFacts'];
  send(clientMessageId: string, text: string, overrides?: Partial<WebChatSendInput>): ReturnType<typeof sendWebChatMessage>;
  messages(channelId?: string): Array<{ ts: string; text: string; thread: string | null }>;
  count(table: string, channelId?: string): number;
}

/**
 * An installation whose stores share one database file, as they do in
 * service, with a live web conversation for the Agent's creator. The state
 * store is asked as a build that runs web turns: this build's own level is
 * raised only with the transcript erase every target needs.
 */
async function withWorld(run: (world: World) => Promise<void>, level = 1): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-executor-'));
  const stateDbPath = join(directory, 'state.db');
  try {
    await withAdmissionFixture(async (fixture) => {
      const db = openStateDb(stateDbPath);
      const logic = new WebChatStoreLogic(db);
      fixture.stores.webChat = promisify(logic, { close: () => undefined });
      const state = new SqliteSlackStateStore(stateDbPath, Date.now, { webConversationLevel: level });
      fixture.stores.slackState = state;
      const support = await fixture.stores.config.getAgent('agent_support');
      const membershipId = support.creatorMembershipId!;
      const { channelId } = logic.open({ workspaceId: 'T1', agentId: 'agent_support', membershipId, slackUserId: 'U1' });
      const { stores, gateway, enqueued } = fixture;
      const placementFacts = createDirectSlackTransportFromWebClient({} as never);
      const world: World = {
        ...fixture,
        db,
        logic,
        channelId,
        membershipId,
        placementFacts,
        send: (clientMessageId, text, overrides = {}) => sendWebChatMessage({
          workspaceId: 'T1', channelId, agentId: 'agent_support', membershipId, slackUserId: 'U1',
          clientMessageId, text, stores, placementFacts,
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

    const second = await world.send('m2', 'And the budget?');
    assert.equal(second.outcome, 'accepted');
    const [, reply] = world.messages();
    assert.equal(reply?.thread, stored?.ts, 'a later message replies in the one thread');
    assert.equal(world.enqueued[1]?.turn.threadTs, stored?.ts);
    assert.ok(reply!.ts > stored!.ts);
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
  });
});

test('a send is refused, with nothing stored or queued, when the generation was replaced or the authority changed', async () => {
  await withWorld(async (world) => {
    const next = world.logic.restart('T1', world.channelId)!;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'conversation_replaced');
    assert.deepEqual(world.messages(), []);

    // The Agent changes after access was decided and before the store's transaction.
    const racing = await world.send('m2', 'Hello there.', {
      channelId: next.channelId,
      admit: async (message) => {
        await world.stores.config.updateAgent('agent_support', { instructions: 'Changed.' });
        return admitWebConversationMessage({
          ...message,
          provided: { stores: world.stores, gatewayClient: world.gateway, enqueueTurn: async () => ({ ok: true, value: null }) },
        });
      },
    });
    assert.equal(racing.outcome, 'chat_unavailable');
    assert.deepEqual(world.messages(next.channelId), []);
    assert.equal(world.count('turn_jobs', next.channelId), 0);

    world.db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", world.membershipId);
    assert.equal((await world.send('m3', 'Hello there.', { channelId: next.channelId })).outcome, 'chat_unavailable');
    assert.equal((await world.send('m4', 'Hello.', { channelId: next.channelId, membershipId: 'membership_of_someone_else' })).outcome, 'chat_unavailable');
    assert.deepEqual(world.enqueued, []);
    assert.deepEqual(world.messages(next.channelId), []);
  });
});

test('a store that admits no web turn, or is from before the method, admits nothing', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'chat_not_ready');
    assert.deepEqual(world.messages(), []);
    assert.equal(world.count('turn_jobs'), 0);
    assert.deepEqual(world.enqueued, []);
  }, 0);

  const older: Array<[string, Partial<TagStateRpc>]> = [
    ['an older store', { webChatAdmit: () => Promise.reject(new TypeError('The RPC receiver does not implement the method "webChatAdmit".')) }],
    ['a store with no such method', {}],
    ['a disconnected store', { webChatAdmit: () => Promise.reject(new Error('Network connection lost.')) }],
  ];
  for (const [label, stub] of older) {
    const store = new CfSlackStateStore(stub as TagStateRpc);
    assert.deepEqual(
      await store.admitWebTurn({ kind: 'prepare', workspaceId: 'T1', channelId: 'Dweb_aaaaaaaaaaaaaaaa', clientMessageId: 'm1', text: 'x' }),
      { ok: false, error: 'unsupported' },
      label,
    );
    assert.deepEqual(await store.retireWebChat({ op: 'scan' }), { op: 'unsupported' }, label);
  }
});

test('a proposal made in a web conversation is claimed only while its generation is live', async () => {
  await withWorld(async (world) => {
    const management = new ManagementStoreLogic(world.db);
    const claim = { proposalId: 'proposal_missing', organizationId: 'org', actorUserId: 'user', actorMembershipId: world.membershipId, originKey: 'origin', at: 1 };
    const conversation = { workspaceId: 'T1', channelId: world.channelId };
    // A live generation reaches the proposal itself, which this one does not have.
    assert.throws(() => management.claimWebChangeSetProposal({ conversation, claim }),
      (error: unknown) => !(error instanceof ManagementError && error.code === 'proposal_stale'));
    world.logic.restart('T1', world.channelId);
    for (const input of [claim, { ...claim, expectedUpdatedAt: 1 }]) {
      assert.throws(() => management.claimWebChangeSetProposal({ conversation, claim: input }),
        (error: unknown) => error instanceof ManagementError && error.code === 'proposal_stale');
    }

    const asked: string[] = [];
    const store = {
      claimChangeSetProposal: async () => (asked.push('claim'), {} as never),
      reclaimChangeSetProposal: async () => (asked.push('reclaim'), {} as never),
      claimWebChangeSetProposal: async (input: { conversation: unknown }) => (asked.push(`web:${JSON.stringify(input.conversation)}`), {} as never),
    };
    const webOrigin = { kind: 'slack', workspaceId: 'T1', channelId: world.channelId };
    const scope = `slack:T1:${world.channelId}:dm:agent:agent_support`;
    await claimsWebProposal(store, webOrigin, scope, 1).claim(claim);
    await claimsWebProposal(store, { kind: 'mcp' }, scope, 1).reclaim({ ...claim, expectedUpdatedAt: 1 });
    await claimsWebProposal(store, { kind: 'slack', workspaceId: 'T1', channelId: 'D1' }, 'slack:T1:D1:dm', 1).claim(claim);
    assert.deepEqual(asked, [`web:${JSON.stringify(conversation)}`, `web:${JSON.stringify(conversation)}`, 'claim']);
    assert.throws(() => claimsWebProposal(store, webOrigin, scope, 0), /cannot apply a change proposed in a web conversation/);
    const { claimWebChangeSetProposal: _none, ...before } = store;
    assert.throws(() => claimsWebProposal(before, webOrigin, scope, 1), /cannot apply a change proposed in a web conversation/);
    assert.deepEqual(asked.length, 3, 'a refused proposal is never claimed');
  });
});

test('a web turn is authorized again where it would run: the generation, the membership and the DM access', async () => {
  await withWorld(async (world) => {
    const { stores, placementFacts } = world;
    const ask = (turn: { channelId: string; userId?: string }) => authorizeWebTurn({
      turn: { workspaceId: 'T1', userId: 'U1', ...turn },
      store: stores.webChat!, identity: stores.identity, config: stores.config, placementFacts,
    });
    assert.equal(await ask({ channelId: world.channelId }), 'allowed');
    assert.equal(await ask({ channelId: world.channelId, userId: 'U2' }), 'denied', 'only the conversation\'s person');
    assert.equal(await ask({ channelId: 'Dweb_aaaaaaaaaaaaaaaa' }), 'denied', 'a generation never minted');
    assert.equal(await authorizeWebTurn({
      turn: { workspaceId: 'T1', userId: 'U1', channelId: world.channelId },
      store: { execute: async () => ({ ok: false, error: 'service_unavailable' }) },
      identity: stores.identity, config: stores.config, placementFacts,
    }), 'unavailable');

    const turn = dmTurn('7000.000100', 'Hello.', { channelId: world.channelId });
    const context = { workspaceId: 'T1', transportMode: 'gateway', sharedAppReads: false, botUserId: 'UBOT', client: {} as never } satisfies SlackInstallationExecutionContext;
    const bound = await bindWebConversation(context, 'T1', world.channelId, () => stores.webChat!, () => ({ identity: stores.identity, config: stores.config }));
    await verifySlackInstallationTurnAccess(bound, turn);
    // A context that cannot ask refuses: admission's word alone runs no web turn.
    const unasked = await bindWebConversation(context, 'T1', world.channelId, () => stores.webChat!);
    await assert.rejects(verifySlackInstallationTurnAccess(unasked, turn), isWebTurnRefusal);
    await verifySlackInstallationTurnAccess(context, dmTurn('7000.000200', 'Hello.'));

    await stores.config.updateAgent('agent_support', { enabled: false });
    await assert.rejects(verifySlackInstallationTurnAccess(bound, turn), isWebTurnRefusal);
    await stores.config.updateAgent('agent_support', { enabled: true });
    world.db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", world.membershipId);
    await assert.rejects(verifySlackInstallationTurnAccess(bound, turn), isWebTurnRefusal);
    world.db.run("UPDATE identity_memberships SET status = 'active' WHERE membership_id = ?", world.membershipId);
    await verifySlackInstallationTurnAccess(bound, turn);

    world.logic.restart('T1', world.channelId);
    await assert.rejects(verifySlackInstallationTurnAccess(bound, turn), (error: unknown) =>
      error instanceof SlackInstallationUnavailableError && error.reasonCode === WEB_TURN_REFUSED_REASON && !error.retryable);
  });
});

test('New chat during a running turn: late writes are refused, the purge waits, then purges every row and the transcript', async () => {
  await withWorld(async (world) => {
    const { stores, db } = world;
    const state = stores.slackState;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const [job] = world.enqueued;
    const continuityKey = opaqueId('agent', slackAgentContinuityKey(job!.turn, job!.assignment));
    const instanceId = opaqueId('agent', 'instance-1');
    await state.pinAgentBinding!({ continuityKey, instanceId, uid: `inst_${'0'.repeat(26)}`, updatedAt: Date.now() });
    await stores.webChat!.execute({ op: 'post', workspaceId: 'T1', channelId: world.channelId, botUserId: 'UBOT', text: 'Working on it.' });

    const erased: string[] = [];
    const erase = async (instanceId: string) => void erased.push(instanceId);
    const next = await startNewWebChat({ state, workspaceId: 'T1', channelId: world.channelId, erase });
    assert.ok(next && next.channelId !== world.channelId && next.generation === 2);
    assert.equal(await startNewWebChat({ state, workspaceId: 'T1', channelId: world.channelId, erase }), undefined, 'a stale tab clears nothing');

    const late = await stores.webChat!.execute({ op: 'post', workspaceId: 'T1', channelId: world.channelId, botUserId: 'UBOT', text: 'Done.' });
    assert.deepEqual(late, { ok: false, error: 'channel_not_found' });
    assert.deepEqual(await purgeRetiredWebConversations({ state, erase }), { purged: 0, pending: 1 });
    assert.deepEqual(erased, [], 'nothing is erased while the turn may still run');
    assert.equal(world.messages().length, 2);

    // The run never settles: past a turn's own time the retired generation's turn is ended.
    db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE thread_key LIKE ?', Date.now() - 16 * 60_000, `T1:${world.channelId}:%`);
    // With no transcript erase the conversation is held, never purged around its transcript.
    assert.deepEqual(await purgeRetiredWebConversations({ state, erase: undefined }), { purged: 0, pending: 1 });
    assert.equal(world.messages().length, 2);
    assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM slack_agent_bindings')?.n), 1);

    assert.deepEqual(await purgeRetiredWebConversations({ state, erase }), { purged: 1, pending: 0 });
    assert.deepEqual(erased, [instanceId]);
    for (const table of ['web_chat_messages', 'web_chat_conversations', 'web_chat_tombstones', 'web_chat_triggers', 'turn_jobs',
      'config_slack_public_context', 'config_agent_thread_routes', 'ui_surfaces', 'slack_run_presentations']) {
      assert.equal(world.count(table), 0, table);
    }
    assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM slack_agent_bindings')?.n), 0);
    assert.equal(world.count('web_chat_conversations', next.channelId), 1, 'the next generation is untouched');
    assert.deepEqual(await stores.webChat!.execute({ op: 'describe', workspaceId: 'T1', channelId: world.channelId }),
      { ok: false, error: 'channel_not_found' }, 'a purged generation still refuses');
    assert.deepEqual(await purgeRetiredWebConversations({ state, erase }), { purged: 0, pending: 0 });
  });
});

test('a queued turn in a retired conversation holds the purge until it is refused where it would run', async () => {
  await withWorld(async (world) => {
    const { stores, db } = world;
    const state = stores.slackState;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    assert.equal(retireWebConversationsOf(db, { membershipId: world.membershipId }, Date.now()), 1);
    assert.equal(retireWebConversationsOf(db, { membershipId: world.membershipId }, Date.now()), 0);
    assert.equal((await world.send('m2', 'Still there?')).outcome, 'conversation_replaced');
    assert.deepEqual(await purgeRetiredWebConversations({ state, erase: undefined }), { purged: 0, pending: 1 });

    // The executor's preflight refuses it and ends it as not runnable (markError).
    const [job] = world.enqueued;
    await state.markTurnError!(job!.id);
    assert.deepEqual(await purgeRetiredWebConversations({ state, erase: undefined }), { purged: 1, pending: 0 });
    assert.equal(world.count('web_chat_messages'), 0);
    assert.equal(world.count('turn_jobs'), 0);
  });
});

test('deleting an Agent retires its web conversations in the same write', async () => {
  await withWorld(async (world) => {
    const other = world.logic.open({ workspaceId: 'T1', agentId: 'agent_other', membershipId: world.membershipId, slackUserId: 'U1' });
    await world.stores.config.deleteAgent('agent_support');
    assert.deepEqual(world.logic.tombstones('T1'), [world.channelId]);
    assert.equal((await world.stores.webChat!.execute({ op: 'describe', workspaceId: 'T1', channelId: other.channelId })).ok, true);
  });
});

test('a dispatched web turn whose run never settles is ended at its deadline; a Slack turn is left alone', async () => {
  await withWorld(async (world) => {
    const { db } = world;
    const state = world.stores.slackState;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const slack = { ...world.enqueued[0]!, id: 'msg:D1:7000.000100', evtKey: 'evt:slack', msgKey: 'msg:D1:7000.000100', turn: dmTurn('7000.000100', 'Hello.') };
    delete (slack as { runId?: string }).runId;
    await state.enqueueTurn!(slack);
    db.run('UPDATE turn_jobs SET dispatch_started_at = ?', 1_000);
    assert.equal(await state.endUnsettledWebTurns!(900), 0, 'not yet due');
    assert.equal(await state.endUnsettledWebTurns!(2_000), 1);
    assert.deepEqual(
      db.all('SELECT status, delivered FROM turn_jobs ORDER BY id').map((row) => `${row.status}/${row.delivered}`).sort(),
      ['error/1', 'pending/0'],
    );
  });
});
