import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBrowserAction, getBrowserAction } from '../src/browser/actions.ts';
import { hostAddressedExecution, processSlackEvent } from '../src/channels/slack.ts';
import type { SlackWebTurnAdmissionRequest } from '../src/slack/claim-store.ts';
import { verifySlackInstallationTurnAccess } from '../src/slack/installation-execution.ts';
import { admitWebConversationMessage } from '../src/web-chat/admission.ts';
import { type World, withWorld } from './helpers/web-chat-world.ts';

/** Runs `before` ahead of each request of `kind` the store is sent, for as long as `run` lasts. */
async function intercepting<T>(
  world: World,
  kind: SlackWebTurnAdmissionRequest['kind'],
  before: (request: SlackWebTurnAdmissionRequest, nth: number) => Promise<void> | void,
  run: () => Promise<T>,
): Promise<T> {
  const state = world.stores.slackState;
  const admit = state.admitWebTurn!.bind(state);
  let nth = 0;
  state.admitWebTurn = async (request) => {
    if (request.kind === kind) await before(request, nth += 1);
    return admit(request);
  };
  try {
    return await run();
  } finally {
    state.admitWebTurn = admit;
  }
}

function browserStep(world: World, threadTs: string, scope: { agentId?: string } = {}) {
  return createBrowserAction(world.stores.settings, {
    workspaceId: 'T1', channelId: world.channelId, threadTs, agentId: scope.agentId ?? 'agent_support',
    actorSlackUserId: 'U1', actorMembershipId: world.membershipId,
    loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
    title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
    description: 'click "Confirm change"',
  });
}

// Defect caught: a first message that is a stop or check-in phrase taking the
// top-level DM branch, which claimed its keys outside web admission, stored
// nothing, and left the client message id unusable.
for (const phrase of ['stop', 'status']) {
  test(`"${phrase}" as a conversation's first message is admitted and stored as an ordinary message`, async () => {
    await withWorld(async (world) => {
      const first = await world.send('m1', phrase);
      assert.equal(first.outcome, 'accepted');
      assert.deepEqual(world.messages().map(({ text, thread }) => [text, thread]), [[phrase, null]]);
      assert.equal(world.enqueued.length, 1, 'nothing runs, so the message is its own turn');
      assert.equal(world.count('turn_jobs'), 1);
      const again = await world.send('m1', phrase);
      assert.deepEqual([again.outcome, 'duplicate' in again && again.duplicate], ['accepted', true]);
      assert.equal((await world.send('m2', 'What changed in the plan?')).outcome, 'accepted');
      assert.equal(world.enqueued.length, 2);
    });
  });
}

// Defects caught: a repeat of a send answered with the conversation before
// the chat rule was asked, and a caller who is not the conversation's person
// told whether a client message id was used, and with what text.
test('a repeated send is decided by the chat rule first, and only the conversation\'s own person is answered', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    world.slack.user = { is_restricted: true };
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'chat_unavailable', 'a guest now: the repeat answers nothing');
    assert.equal((await world.send('m1', 'Other words.')).outcome, 'chat_unavailable', 'nor that the id was sent with other text');
    world.slack.user = {};
    const again = await world.send('m1', 'Hello there.');
    assert.deepEqual([again.outcome, 'duplicate' in again && again.duplicate], ['accepted', true]);
    assert.equal(world.enqueued.length, 1);

    world.slack.asked.length = 0;
    const strangers = [
      { membershipId: 'membership_of_someone_else' }, { slackUserId: 'U2' }, { agentId: 'agent_other' },
    ];
    for (const stranger of strangers) {
      for (const [id, text] of [['m1', 'Hello there.'], ['m1', 'Other words.'], ['m9', 'New.'], ['has space', 'x']] as const) {
        assert.equal((await world.send(id, text, stranger)).outcome, 'chat_unavailable', `${JSON.stringify(stranger)} ${id}`);
      }
    }
    assert.deepEqual(world.slack.asked, [], 'refused by the store, before any admission');
    assert.equal(world.messages().length, 1);
  });
});

// Defects caught: a step that replaced the one the reply was read against
// being answered instead, and an approval recorded only after the turn was
// handed on.
test('a browser reply answers only the step it was read against, in the admission\'s transaction', async () => {
  await withWorld(async (world) => {
    const { settings } = world.stores;
    assert.equal((await world.send('m1', 'Before.')).outcome, 'accepted');
    const threadTs = world.enqueued[0]!.turn.threadTs;
    const status = async (id: string) => (await getBrowserAction(settings, id))?.status;

    for (const [id, word] of [['m2', 'approve'], ['m3', 'stop']] as const) {
      const read = await browserStep(world, threadTs);
      let replacement: Awaited<ReturnType<typeof browserStep>> | undefined;
      const sent = await intercepting(world, 'admit', async () => { replacement ??= await browserStep(world, threadTs); },
        () => world.send(id, word));
      assert.equal(sent.outcome, 'accepted', 'the message is an ordinary reply');
      assert.deepEqual([await status(read.id), await status(replacement!.id)], ['pending', 'pending'],
        `${word}: neither the step it read nor the one that replaced it is answered`);
    }

    const step = await browserStep(world, threadTs);
    const seen: Array<string | undefined> = [];
    const provided = {
      ...world.provided,
      enqueueTurn: async (job: Parameters<NonNullable<World['provided']['enqueueTurn']>>[0]) => {
        seen.push(await status(step.id));
        return world.provided.enqueueTurn!(job);
      },
    };
    const approved = await world.send('m4', 'approve', { admit: (message) => admitWebConversationMessage({ ...message, provided }) });
    assert.equal(approved.outcome, 'accepted');
    assert.deepEqual(seen, ['approved'], 'recorded before the turn is handed on');
    const answered = await getBrowserAction(settings, step.id);
    assert.equal(answered?.approvedMessageTs, world.messages().at(-1)?.ts, 'by its admitted message');
    assert.equal(world.enqueued.at(-1)?.turn.approvedBrowserActionId, step.id);
  });
});

/** A change set waiting on the conversation's person, proposed by the turn `proposedMessageTs` names. */
async function pendingProposal(world: World, proposedMessageTs: string, rootTs: string, proposalId = 'proposal_1'): Promise<string> {
  const identity = (await world.stores.identity.resolveSlackIdentity('T1', 'U1'))!;
  const conversation = `slack:T1:${world.channelId}`;
  world.db.run(
    `INSERT INTO management_change_set_proposals (
       proposal_id, organization_id, actor_user_id, actor_membership_id, origin_key, approval_scope_key,
       idempotency_key, guide_version, authoring_reason, operations_json, digest, preview_json, target_revisions_json,
       status, proposed_message_ts, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, '1', 'request', '[]', 'digest', '{}', '{}', 'pending', ?, 1, 1)`,
    proposalId, identity.membership.organizationId, identity.user.id, identity.membership.id,
    `${conversation}:${rootTs}:im:agent:agent_support`, `${conversation}:dm:agent:agent_support`, `key_${proposalId}`, proposedMessageTs,
  );
  return proposalId;
}

/** What the send's message records now (WebSendRecord), by the name of its state. */
function sendState(world: World, clientMessageId: string): string {
  const row = world.db.get('SELECT send_json FROM web_chat_messages WHERE channel_id = ? AND client_message_id = ?', world.channelId, clientMessageId);
  if (!row) return 'absent';
  return row.send_json === null ? 'stored' : Object.keys(JSON.parse(String(row.send_json)) as object).join();
}

const proposalStatus = (world: World, proposalId = 'proposal_1') =>
  String(world.db.get('SELECT status FROM management_change_set_proposals WHERE proposal_id = ?', proposalId)?.status);

// Defect caught: a send's words given to the approval judge, and its change
// set declined, before the store had admitted the message.
test('a typed answer to a waiting change set is judged only once its message is stored under the chat rule', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);

    // New chat wins while the send is prepared: its words reach no judge.
    const other = await withFreshWorldSend(world, 'm2', 'no, leave it as it is');
    assert.equal(other, 'conversation_replaced');
    assert.deepEqual([proposalStatus(world), world.messages().length], ['pending', 0]);
  });

  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    const order: string[] = [];
    const sent = await intercepting(world, 'store', () => { order.push(`store:${sendState(world, 'm2')}`); },
      () => intercepting(world, 'admit', () => { order.push(`admit:${sendState(world, 'm2')}`); },
        () => world.send('m2', 'yes, go ahead with that')));
    assert.equal(sent.outcome, 'accepted');
    assert.deepEqual(order, ['store:absent', 'admit:judging'], 'stored and held first, judged, then its turn admitted');
    assert.equal(sendState(world, 'm2'), 'admitted');
    assert.equal(world.messages().length, 2);
    assert.equal(world.enqueued.length, 2);

    // A repeat of the send is a repeat: its message stays admitted and nothing more is queued.
    const again = await world.send('m2', 'yes, go ahead with that');
    assert.deepEqual([again.outcome, 'duplicate' in again && again.duplicate, sendState(world, 'm2'), world.enqueued.length], ['accepted', true, 'admitted', 2]);
  });
});

// Defect caught: a retry of a send finding its message stored while the
// first call still read its words, taking them for judged, and queueing the
// turn as ordinary conversation ahead of the first call's answer.
test('a retry while a send\'s words are being read is turned away, and the first call\'s reading is the one admitted', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    let retry: Awaited<ReturnType<World['send']>> | undefined;
    const retried: number[] = [];
    const sent = await intercepting(world, 'admit', async (_request, nth) => {
      if (nth !== 1) return;
      retry = await world.send('m2', 'yes, go ahead with that');
      retried.push(world.enqueued.length, world.count('turn_jobs'));
    }, () => world.send('m2', 'yes, go ahead with that'));
    assert.deepEqual([retry?.outcome, retried], ['unavailable', [1, 1]], 'the retry queues nothing and may ask again');
    assert.deepEqual([sent.outcome, 'duplicate' in sent], ['accepted', false], 'the first call admits its own turn');
    assert.deepEqual([world.enqueued.length, world.messages().length, sendState(world, 'm2')], [2, 2, 'admitted']);
    const later = await world.send('m2', 'yes, go ahead with that');
    assert.deepEqual([later.outcome, 'duplicate' in later && later.duplicate, world.enqueued.length], ['accepted', true, 2]);
  });
});

/** The admission a send hands the store, which is not shown it: the send is left stored and unadmitted. */
async function unadmitted(world: World, clientMessageId: string, text: string) {
  const state = world.stores.slackState;
  const admit = state.admitWebTurn!.bind(state);
  let request: Extract<SlackWebTurnAdmissionRequest, { kind: 'admit' }> | undefined;
  state.admitWebTurn = async (asked) => {
    if (asked.kind !== 'admit') return admit(asked);
    request = asked;
    return { ok: false, error: 'conversation_replaced' };
  };
  try {
    assert.equal((await world.send(clientMessageId, text)).outcome, 'conversation_replaced');
  } finally {
    state.admitWebTurn = admit;
  }
  assert.ok(request);
  return { request, admit };
}

// Defects caught: a decline that retired the change set before the send was
// admitted, so New chat or a lost access could not stop it, and one applied
// again by a repeat of the same message.
test('a decline is written only by the transaction that admits its send, once, for the conversation\'s own change set', async () => {
  const declining = async (world: World) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    const { request, admit } = await unadmitted(world, 'm2', 'no, leave it as it is');
    return { admit, request: { ...request, declinedProposalId: 'proposal_1' } };
  };
  const refusal = (response: Awaited<ReturnType<Awaited<ReturnType<typeof declining>>['admit']>>) => response.ok ? undefined : response.error;

  await withWorld(async (world) => {
    const { admit, request } = await declining(world);
    world.logic.restart('T1', world.channelId, 'U1');
    assert.deepEqual([refusal(await admit(request)), proposalStatus(world)], ['conversation_replaced', 'pending'], 'after New chat');
  });

  await withWorld(async (world) => {
    const { admit, request } = await declining(world);
    world.db.run("UPDATE identity_memberships SET role = 'member' WHERE membership_id = ?", world.membershipId);
    assert.deepEqual([refusal(await admit(request)), proposalStatus(world)], ['authority_changed', 'pending'], 'after the person\'s access changed');
    world.slack.user = { is_restricted: true };
    assert.equal((await world.send('m2', 'no, leave it as it is')).outcome, 'chat_unavailable');
    assert.deepEqual([proposalStatus(world), sendState(world, 'm2')], ['pending', 'judging'], 'and the send itself, decided again, declines nothing');
  });

  await withWorld(async (world) => {
    const { admit, request } = await declining(world);
    world.db.run("UPDATE management_change_set_proposals SET approval_scope_key = 'slack:T1:Dweb_zzzzzzzzzzzzzzzz:dm:agent:agent_support'");
    const elsewhere = await admit(request);
    assert.ok(elsewhere.ok && elsewhere.kind === 'admitted' && elsewhere.result.claimed && !elsewhere.declined);
    assert.equal(proposalStatus(world), 'pending', 'a change set made in another conversation is not this send\'s to decline');
  });

  await withWorld(async (world) => {
    const { admit, request } = await declining(world);
    const admitted = await admit(request);
    assert.ok(admitted.ok && admitted.kind === 'admitted' && admitted.result.claimed && admitted.declined);
    assert.equal(proposalStatus(world), 'stale');

    // Its claims expire and another change set waits: a repeat of the message declines nothing more.
    world.db.run('DELETE FROM slack_claims');
    world.db.run("UPDATE management_change_set_proposals SET status = 'pending'");
    const again = await admit(request);
    assert.ok(again.ok && again.kind === 'admitted' && !again.result.claimed && !again.declined);
    assert.deepEqual([proposalStatus(world), world.count('turn_jobs')], ['pending', 2]);
  });
});

// Defect caught: a send left stored when its admission failed, recovered
// once its hold lapsed, and its old words approving or declining a change
// set proposed since, or answering a browser step asked for since.
test('a send recovered after a newer change set or browser step appears answers neither', async () => {
  /** A reply read against proposal_1 and never admitted; then a later turn, and proposal_2 in proposal_1's place. */
  const recovering = async (world: World, text = 'no, leave it as it is') => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    const { request, admit } = await unadmitted(world, 'm2', text);
    assert.equal(sendState(world, 'm2'), 'judging', 'stored as read against proposal_1');
    assert.equal((await world.send('m3', 'Archive it instead.')).outcome, 'accepted');
    world.db.run("UPDATE management_change_set_proposals SET status = 'stale'");
    await pendingProposal(world, world.enqueued[1]!.turn.messageTs, threadTs, 'proposal_2');
    world.db.run("UPDATE web_chat_messages SET send_json = json_set(send_json, '$.judging.until', 0) WHERE client_message_id = 'm2'");
    return { request, admit, threadTs };
  };

  // In other words, and in the exact approval words.
  for (const text of ['no, leave it as it is', 'approve']) {
    await withWorld(async (world) => {
      await recovering(world, text);
      const stores: unknown[] = [];
      const sent = await intercepting(world, 'store', (request) => { stores.push(request); }, () => world.send('m2', text));
      assert.deepEqual([sent.outcome, stores, sendState(world, 'm2')], ['accepted', [], 'admitted'], `${text}: admitted as conversation, read against nothing`);
      assert.deepEqual([proposalStatus(world, 'proposal_2'), world.enqueued.at(-1)?.turn.managementApprovalProposalId], ['pending', undefined], text);
    });
  }

  // The store alone, handed an answer to the newer set by a caller that read the old words against it.
  await withWorld(async (world) => {
    const { request, admit, threadTs } = await recovering(world);
    const job = request.admission.turnJob!;
    const approving = { ...request.admission, turnJob: { ...job, turn: { ...job.turn, managementApprovalProposalId: 'proposal_2' } } };
    const approved = await admit({ ...request, admission: approving });
    assert.deepEqual([!approved.ok && approved.error, world.count('turn_jobs')], ['judging', 2], 'an approval of it admits nothing');
    const step = await browserStep(world, threadTs);
    const { workspaceId, channelId } = job.turn;
    const scope = { workspaceId, channelId, threadTs, agentId: 'agent_support', actorSlackUserId: 'U1', actorMembershipId: world.membershipId };
    const admitted = await admit({ ...request, declinedProposalId: 'proposal_2', browserReply: { id: step.id, word: 'stop', scope } });
    assert.ok(admitted.ok && admitted.kind === 'admitted' && admitted.result.claimed && !admitted.declined && !admitted.browserAnswered);
    assert.deepEqual([proposalStatus(world, 'proposal_2'), (await getBrowserAction(world.stores.settings, step.id))?.status], ['pending', 'pending']);
  });

  // The set its words were read against still waits: the recovered send's answer is that set's.
  await withWorld(async (world) => {
    const { request, admit } = await recovering(world);
    world.db.run("UPDATE management_change_set_proposals SET status = 'stale' WHERE proposal_id = 'proposal_2'");
    world.db.run("UPDATE management_change_set_proposals SET status = 'pending' WHERE proposal_id = 'proposal_1'");
    const admitted = await admit({ ...request, declinedProposalId: 'proposal_1' });
    assert.ok(admitted.ok && admitted.kind === 'admitted' && admitted.declined);
    assert.equal(proposalStatus(world), 'stale');
  });
  await withWorld(async (world) => {
    await recovering(world, 'approve');
    world.db.run("UPDATE management_change_set_proposals SET status = 'stale' WHERE proposal_id = 'proposal_2'");
    world.db.run("UPDATE management_change_set_proposals SET status = 'pending' WHERE proposal_id = 'proposal_1'");
    assert.equal((await world.send('m2', 'approve')).outcome, 'accepted');
    assert.equal(world.enqueued.at(-1)?.turn.managementApprovalProposalId, 'proposal_1', 'the recovered approval is of the set it was read against');
  });
});

// Defect caught: a repeat of a send admitted before, answered with the
// conversation its repeat's transaction read when the read under the rule's
// authority reported that authority changed, or did not answer.
test('a repeat of an admitted send that cannot be read back answers nothing of the conversation', async () => {
  for (const fault of ['authority_changed', 'lost'] as const) {
    await withWorld(async (world) => {
      assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
      const state = world.stores.slackState;
      const admit = state.admitWebTurn!.bind(state);
      state.admitWebTurn = async (request) => {
        if (request.kind === 'prepare' && request.authority) {
          if (fault === 'lost') throw new Error('Network connection lost.');
          world.db.run('UPDATE config_agents SET revision = revision + 1');
        }
        return admit(request);
      };
      const repeat = await world.send('m1', 'Hello there.').finally(() => { state.admitWebTurn = admit; });
      assert.deepEqual(repeat, { outcome: 'unavailable' }, fault);
      const later = await world.send('m1', 'Hello there.');
      assert.deepEqual([later.outcome, 'duplicate' in later && later.duplicate], ['accepted', true], 'and may be asked again');
    });
  }
});

// Defect caught: the store answering whatever step a reply's own scope named,
// in another thread or held by another Agent, for a turn admitted here.
test('the store answers a browser step only in the admitted turn\'s own thread, held by the conversation\'s Agent', async () => {
  await withWorld(async (world) => {
    const { settings } = world.stores;
    assert.equal((await world.send('m1', 'Open the billing page.')).outcome, 'accepted');
    const threadTs = world.enqueued[0]!.turn.threadTs;
    const own = await browserStep(world, threadTs);
    const elsewhere = [
      { step: await browserStep(world, '1900000000.999999'), scope: { threadTs: '1900000000.999999' } },
      { step: await browserStep(world, threadTs, { agentId: 'agent_other' }), scope: { agentId: 'agent_other' } },
    ];
    const { request, admit } = await unadmitted(world, 'm2', 'stop');
    assert.equal(request.browserReply?.id, own.id);
    for (const [index, { step, scope }] of elsewhere.entries()) {
      world.db.run('DELETE FROM slack_claims WHERE key LIKE ?', `%${request.admission.turnJob!.turn.messageTs}%`);
      world.db.run("UPDATE web_chat_messages SET send_json = NULL WHERE client_message_id = 'm2'");
      const answered = await admit({ ...request, browserReply: { id: step.id, word: 'stop', scope: { ...request.browserReply!.scope, ...scope } } });
      assert.ok(answered.ok && answered.kind === 'admitted' && !answered.browserAnswered, `${index}: ${JSON.stringify(scope)}`);
      assert.equal((await getBrowserAction(settings, step.id))?.status, 'pending');
    }
    assert.equal((await getBrowserAction(settings, own.id))?.status, 'pending');
  });
});

// Defect caught: a send admitted by this call answered with the conversation
// read before the chat rule, when it could not be read back.
test('a send admitted by this call answers the conversation its admission read', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const state = world.stores.slackState;
    const admit = state.admitWebTurn!.bind(state);
    state.admitWebTurn = async (request) => {
      if (request.kind === 'prepare' && request.authority) throw new Error('Network connection lost.');
      const response = await admit(request);
      assert.ok(request.kind !== 'prepare' || !response.ok || response.kind !== 'prepared' || !response.conversation,
        'nothing of the conversation is read before the rule');
      return response;
    };
    const before = world.logic.open({ workspaceId: 'T1', agentId: 'agent_support', membershipId: world.membershipId, slackUserId: 'U1' });
    const sent = await world.send('m2', 'And the budget?').finally(() => { state.admitWebTurn = admit; });
    assert.deepEqual(
      [sent.outcome, 'conversation' in sent && sent.conversation.revision, world.messages().length],
      ['accepted', before.revision + 1, 2], 'the revision that stored its message, not the one before it',
    );
  });
});

// Defect caught: a completed send admitted again once its claims had
// expired, so its "stop" spent a browser step asked for later, or stopped a
// later run.
test('a completed stop sent again after its claims expire does nothing', async () => {
  await withWorld(async (world) => {
    const { settings } = world.stores;
    assert.equal((await world.send('m1', 'Open the billing page.')).outcome, 'accepted');
    const threadTs = world.enqueued[0]!.turn.threadTs;
    const first = await browserStep(world, threadTs);
    assert.equal((await world.send('m2', 'stop')).outcome, 'accepted');
    assert.equal((await getBrowserAction(settings, first.id))?.status, 'consumed');

    world.db.run('DELETE FROM slack_claims');
    const later = await browserStep(world, threadTs);
    const before = [world.enqueued.length, world.count('turn_jobs'), world.messages().length];
    const again = await world.send('m2', 'stop');
    assert.deepEqual([again.outcome, 'duplicate' in again && again.duplicate], ['accepted', true]);
    assert.equal((await getBrowserAction(settings, later.id))?.status, 'pending', 'the step asked for since is not the old message\'s to answer');
    assert.deepEqual([world.enqueued.length, world.count('turn_jobs'), world.messages().length], before);
  });

  await withWorld(async (world) => {
    const running = () => world.db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE thread_key LIKE ? AND delivered = 0', Date.now(), `T1:${world.channelId}:%`);
    assert.equal((await world.send('m1', 'Write the long report.')).outcome, 'accepted');
    running();
    assert.equal((await world.send('m2', 'stop')).outcome, 'accepted');
    world.db.run('UPDATE turn_jobs SET delivered = 1');
    world.db.run('DELETE FROM slack_claims');
    assert.equal((await world.send('m3', 'Write the short one instead.')).outcome, 'accepted');
    running();
    const again = await world.send('m2', 'stop');
    assert.deepEqual([again.outcome, 'duplicate' in again && again.duplicate], ['accepted', true]);
    assert.deepEqual(
      world.db.all('SELECT stop_json FROM turn_jobs WHERE delivered = 0').map((row) => row.stop_json), [null],
      'the run started since is not stopped, and the old stop is no turn of its own',
    );
    assert.equal(world.enqueued.length, 2);
  });
});

/** A send during which New chat commits before the store is asked to store the message. */
async function withFreshWorldSend(world: World, clientMessageId: string, text: string): Promise<string> {
  const sent = await intercepting(world, 'store', () => { world.logic.retire('T1', world.channelId); },
    () => world.send(clientMessageId, text));
  return sent.outcome;
}

// Defects caught: a stop whose run had ended reported as accepted when its
// re-admission was refused, and a send that rejects instead of answering.
test('a stop whose run ended is accepted only once its own turn is admitted, and a failing send is unavailable', async () => {
  await withWorld(async (world) => {
    const state = world.stores.slackState;
    assert.equal((await world.send('m1', 'Write the long report.')).outcome, 'accepted');
    world.db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE thread_key LIKE ?', Date.now(), `T1:${world.channelId}:%`);
    // The running turn takes the stop, then is found ended when the stop is settled.
    const admit = state.admitWebTurn!.bind(state);
    const steer = state.steerTurn!.bind(state);
    state.steerTurn = async () => ({ outcome: 'enqueue', undelivered: false });
    let admissions = 0;
    state.admitWebTurn = async (request) => {
      if (request.kind !== 'admit') return admit(request);
      admissions += 1;
      // New chat commits before the message is admitted again.
      if (admissions === 2) world.logic.retire('T1', world.channelId);
      const response = await admit(request);
      if (admissions === 1 && response.ok && response.kind === 'admitted') {
        assert.ok(response.stored && 'steered' in response.result, 'the stop is stored and taken');
        return { ...response, result: { claimed: true, steered: { outcome: 'other_agent', agentId: 'agent_support' } } };
      }
      return response;
    };
    try {
      let web: Awaited<ReturnType<typeof admitWebConversationMessage>>;
      const sent = await world.send('m2', 'stop', {
        admit: async (message) => web = await admitWebConversationMessage({ ...message, provided: world.provided }),
      });
      assert.equal(sent.outcome, 'conversation_replaced');
      assert.deepEqual([admissions, web?.refusal, web?.stored], [2, 'conversation_replaced', undefined],
        'the stop took nothing, and no turn was admitted for it');
    } finally {
      state.admitWebTurn = admit;
      state.steerTurn = steer;
    }
  });

  await withWorld(async (world) => {
    const state = world.stores.slackState;
    const admit = state.admitWebTurn!.bind(state);
    for (const failing of ['prepare', 'admit'] as const) {
      state.admitWebTurn = async (request) => {
        if (request.kind === failing) throw new Error('Network connection lost.');
        return admit(request);
      };
      assert.equal((await world.send('m1', 'Hello there.')).outcome, 'unavailable', failing);
    }
    state.admitWebTurn = admit;
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted', 'the same id is sent again');
    assert.equal(world.messages().length, 1);
  });
});

// Defect caught: a turn authorized at its preflight, then dispatched after
// its person's access, its Agent, or its generation had changed.
test('a web turn\'s dispatch is confirmed against the authority its preflight read', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const { turn } = world.enqueued[0]!;
    const context = await world.resolve('T1', undefined, world.channelId);
    assert.equal(await context.confirmWebTurn!(), false, 'never authorized, never confirmed');
    await verifySlackInstallationTurnAccess(context, turn);
    assert.equal(await context.confirmWebTurn!(), true);
    const expected = { ...turn, agentId: 'agent_support' };
    assert.equal(await context.confirmWebTurn!(expected), true);
    for (const change of [
      { workspaceId: 'T2' }, { channelId: 'Dweb_abcdefghijklmnop' }, { agentId: 'agent_other' },
      { userId: 'U_OTHER' }, { actorMembershipId: 'other_membership' },
    ]) assert.equal(await context.confirmWebTurn!({ ...expected, ...change }), false);

    await world.stores.config.updateAgent('agent_support', { instructions: 'Changed.' });
    assert.equal(await context.confirmWebTurn!(), false, 'the Agent changed since the rule was decided');
    await verifySlackInstallationTurnAccess(context, turn);
    assert.equal(await context.confirmWebTurn!(), true, 'decided again, on the authority it reads now');

    world.db.run("UPDATE identity_memberships SET role = 'member' WHERE membership_id = ?", world.membershipId);
    assert.equal(await context.confirmWebTurn!(), false, 'the person\'s role changed');
    world.db.run("UPDATE identity_memberships SET role = 'owner' WHERE membership_id = ?", world.membershipId);
    assert.equal(await context.confirmWebTurn!(), true);

    world.slack.user = { is_restricted: true };
    await assert.rejects(verifySlackInstallationTurnAccess(context, turn));
    world.slack.user = {};
    assert.equal(await context.confirmWebTurn!(), false, 'a refused preflight leaves nothing to confirm');
    await verifySlackInstallationTurnAccess(context, turn);

    world.logic.retire('T1', world.channelId);
    assert.equal(await context.confirmWebTurn!(), false, 'the generation was retired');
    const slack = await world.resolve('T1', undefined, 'D1');
    assert.equal(slack.confirmWebTurn, undefined, 'a Slack conversation has no such fence');
  });
});

// Defect caught: a plain message that reached admission without the web
// entry point's send being admitted as a turn with no message stored.
test('a message in a web conversation that did not come through the web entry point is admitted nowhere', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
    const host = await hostAddressedExecution('T1', world.stores, undefined, world.provided);
    const before = [world.claims(), world.count('turn_jobs')];
    await processSlackEvent({
      token: '', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev_stray', event_time: 1_900_000_000, type: 'event_callback',
      event: {
        type: 'message', channel: world.channelId, channel_type: 'im', ts: '1900000000.000001',
        thread_ts: world.enqueued[0]!.turn.threadTs, user: 'U1', text: 'Hello again.',
      },
    }, undefined, host!.execution);
    assert.deepEqual([world.claims(), world.count('turn_jobs')], before);
    assert.equal(world.enqueued.length, 1);
    assert.equal(world.messages().length, 1);
  });
});
