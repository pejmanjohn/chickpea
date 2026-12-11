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

function browserStep(world: World, threadTs: string) {
  return createBrowserAction(world.stores.settings, {
    workspaceId: 'T1', channelId: world.channelId, threadTs, agentId: 'agent_support',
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
async function pendingProposal(world: World, proposedMessageTs: string, rootTs: string): Promise<string> {
  const identity = (await world.stores.identity.resolveSlackIdentity('T1', 'U1'))!;
  const conversation = `slack:T1:${world.channelId}`;
  world.db.run(
    `INSERT INTO management_change_set_proposals (
       proposal_id, organization_id, actor_user_id, actor_membership_id, origin_key, approval_scope_key,
       idempotency_key, guide_version, authoring_reason, operations_json, digest, preview_json, target_revisions_json,
       status, proposed_message_ts, created_at, updated_at
     ) VALUES ('proposal_1', ?, ?, ?, ?, ?, 'key_1', '1', 'request', '[]', 'digest', '{}', '{}', 'pending', ?, 1, 1)`,
    identity.membership.organizationId, identity.user.id, identity.membership.id,
    `${conversation}:${rootTs}:im:agent:agent_support`, `${conversation}:dm:agent:agent_support`, proposedMessageTs,
  );
  return 'proposal_1';
}

// Defect caught: a send's words given to the approval judge, and its change
// set declined, before the store had admitted the message.
test('a typed answer to a waiting change set is judged only once its message is stored under the chat rule', async () => {
  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    const judged = () => world.claims().filter((key) => key.startsWith('approval:'));
    const proposal = () => String(world.db.get("SELECT status FROM management_change_set_proposals WHERE proposal_id = 'proposal_1'")?.status);

    // New chat wins while the send is prepared: its words reach no judge.
    const other = await withFreshWorldSend(world, 'm2', 'no, leave it as it is');
    assert.equal(other, 'conversation_replaced');
    assert.deepEqual([judged(), proposal(), world.messages().length], [[], 'pending', 0]);
  });

  await withWorld(async (world) => {
    assert.equal((await world.send('m1', 'Rename the Agent.')).outcome, 'accepted');
    const { messageTs, threadTs } = world.enqueued[0]!.turn;
    await pendingProposal(world, messageTs, threadTs);
    const judged = () => world.claims().filter((key) => key.startsWith('approval:'));
    const order: string[] = [];
    const sent = await intercepting(world, 'store', () => { order.push(`store:${judged().length}`); },
      () => intercepting(world, 'admit', () => { order.push(`admit:${judged().length}`); },
        () => world.send('m2', 'yes, go ahead with that')));
    assert.equal(sent.outcome, 'accepted');
    assert.deepEqual(order, ['store:0', 'admit:1'], 'stored first, judged once, then its turn admitted');
    assert.deepEqual(judged(), [`approval:msg:${world.channelId}:${world.messages().at(-1)!.ts}`], 'judged as the stored message');
    assert.equal(world.messages().length, 2);
    assert.equal(world.enqueued.length, 2);

    // A repeat of the send is not judged again.
    const again = await world.send('m2', 'yes, go ahead with that');
    assert.deepEqual([again.outcome, judged().length], ['accepted', 1]);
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
