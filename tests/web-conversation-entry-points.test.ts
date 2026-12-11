import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import ts from 'typescript';

import { steerTopLevelDirectMessage } from '../src/channels/slack-steering.ts';
import type { TurnJob } from '../src/config/state-rpc.ts';
import {
  authorizeOAuthContinuationFromProvider,
  claimOAuthContinuationResume,
  createOAuthContinuation,
  repairPendingOAuthContinuationResumes,
} from '../src/connections/oauth-continuation.ts';
import { ManagementStoreLogic } from '../src/management/store.ts';
import { ManagementError } from '../src/management/types.ts';
import type { SlackCanonicalAdmissionInput } from '../src/slack/claim-store.ts';
import { oauthResumeTurnJobId } from '../src/slack/turn-jobs.ts';
import { resumeWebTurnAfterOAuth } from '../src/web-chat/admission.ts';
import { type World, withWorld } from './helpers/web-chat-world.ts';

/**
 * Web work enters only through web admission. Every shared Slack entry point
 * that can admit, resume, claim or steer work is listed here and handed a web
 * conversation's own well-formed input, which it must refuse.
 */

/** What a well-formed web admission hands the store, taken from a send the store is not shown. */
interface WebWork {
  canonical: SlackCanonicalAdmissionInput;
  job: TurnJob;
  /** A turn already queued in the conversation, by web admission. */
  queued: TurnJob;
}

async function webWork(world: World): Promise<WebWork> {
  assert.equal((await world.send('m1', 'Hello there.')).outcome, 'accepted');
  const state = world.stores.slackState;
  const admit = state.admitWebTurn!.bind(state);
  let canonical: SlackCanonicalAdmissionInput | undefined;
  state.admitWebTurn = async (request) => {
    if (request.kind !== 'admit') return admit(request);
    canonical = request.admission;
    return { ok: false, error: 'conversation_replaced' };
  };
  try {
    assert.equal((await world.send('m2', 'And the budget?')).outcome, 'conversation_replaced');
  } finally {
    state.admitWebTurn = admit;
  }
  assert.ok(canonical?.turnJob);
  return { canonical, job: canonical.turnJob, queued: world.enqueued[0]! };
}

const proposalScope = (channelId: string) => `slack:T1:${channelId}:dm:agent:agent_support`;

function propose(world: World, proposalId: string, status: 'pending' | 'applying'): void {
  world.db.run(
    `INSERT INTO management_change_set_proposals (
       proposal_id, organization_id, actor_user_id, actor_membership_id, origin_key, approval_scope_key,
       idempotency_key, guide_version, authoring_reason, operations_json, digest, preview_json, target_revisions_json,
       status, created_at, updated_at
     ) VALUES (?, 'org', 'user', ?, 'origin', ?, ?, '1', 'request', '[]', 'digest', '{}', '{}', ?, 1, 1)`,
    proposalId, world.membershipId, proposalScope(world.channelId), proposalId, status,
  );
}

const claimOf = (world: World, proposalId: string) => ({
  proposalId, organizationId: 'org', actorUserId: 'user', actorMembershipId: world.membershipId,
  originKey: 'origin', approvalScopeKey: proposalScope(world.channelId), at: 2,
});

const stale = (error: unknown) => error instanceof ManagementError && error.code === 'proposal_stale';
const refusedEntry = /admits nothing into a web conversation/;

/** The state store's methods that take work: each is an entry below. */
const STATE_STORE_ENTRIES = ['admitCanonical', 'admitEdit', 'enqueueTurn', 'steerTurn', 'resumeTurnAfterOAuth'];

const ENTRY_POINTS: ReadonlyArray<{ entry: string; refuses(world: World, work: WebWork): Promise<void> }> = [
  {
    entry: 'admitCanonical',
    refuses: async ({ stores }, { canonical }) => {
      await assert.rejects(stores.slackState.admitCanonical(canonical), refusedEntry);
    },
  },
  {
    entry: 'enqueueTurn',
    refuses: async ({ stores }, { job, queued }) => {
      await assert.rejects(stores.slackState.enqueueTurn!(job), refusedEntry);
      assert.equal(await stores.slackState.enqueueTurn!(queued), false, 'a repeat of the row web admission queued is a repeat');
    },
  },
  {
    entry: 'steerTurn',
    refuses: async ({ stores }, { canonical, job }) => {
      await assert.rejects(stores.slackState.steerTurn!({ kind: 'message', threadKey: canonical.threadKey }, job), refusedEntry);
    },
  },
  {
    entry: 'admitEdit',
    refuses: async ({ stores, channelId }, { queued }) => {
      await assert.rejects(stores.slackState.admitEdit!({
        workspaceId: 'T1', channelId, messageTs: queued.turn.messageTs, editedTs: '1900000000.000900',
        userId: 'U1', text: 'Edited.', eventId: 'Ev_edit',
      }), refusedEntry);
    },
  },
  {
    entry: 'resumeTurnAfterOAuth',
    refuses: async ({ stores }, { queued }) => {
      assert.equal(await stores.slackState.resumeTurnAfterOAuth!(queued.id, 'oauthcontinuation_1'), false);
      assert.equal((await stores.slackState.turnJobView!(oauthResumeTurnJobId('oauthcontinuation_1'))).status, 'missing');
    },
  },
  {
    entry: 'steerTopLevelDirectMessage',
    refuses: async ({ stores }, { job }) => {
      await assert.rejects(steerTopLevelDirectMessage({
        command: 'stop', turn: job.turn, evtKey: job.evtKey, msgKey: job.msgKey,
        state: stores.slackState, client: {} as never, platformEnv: undefined,
      }), refusedEntry);
    },
  },
  {
    entry: 'claimChangeSetProposal',
    refuses: async (world) => {
      propose(world, 'proposal_pending', 'pending');
      const management = new ManagementStoreLogic(world.db, 1);
      assert.throws(() => management.claimChangeSetProposal(claimOf(world, 'proposal_pending')), stale);
      assert.throws(() => management.execute({ kind: 'claim_change_set_proposal', input: claimOf(world, 'proposal_pending') }), stale);
      assert.equal(management.claimWebChangeSetProposal({
        conversation: { workspaceId: 'T1', channelId: world.channelId }, claim: claimOf(world, 'proposal_pending'),
      }).status, 'applying', 'the web claim alone takes it');
    },
  },
  {
    entry: 'reclaimChangeSetProposal',
    refuses: async (world) => {
      propose(world, 'proposal_applying', 'applying');
      const management = new ManagementStoreLogic(world.db, 1);
      const reclaim = { ...claimOf(world, 'proposal_applying'), expectedUpdatedAt: 1 };
      assert.throws(() => management.reclaimChangeSetProposal(reclaim), stale);
      assert.throws(() => management.execute({ kind: 'reclaim_change_set_proposal', input: reclaim }), stale);
    },
  },
];

test('every shared Slack entry point refuses a web conversation and leaves it as it was', async () => {
  for (const { entry, refuses } of ENTRY_POINTS) {
    await withWorld(async (world) => {
      const work = await webWork(world);
      const before = [world.count('turn_jobs'), world.claims(), world.messages()];
      await refuses(world, work);
      assert.deepEqual([world.count('turn_jobs'), world.claims(), world.messages()], before, `${entry}: nothing queued, claimed or stored`);
    });
  }
});

test('the inventory names every method of the Slack state store that takes work', () => {
  const path = new URL('../src/slack/claim-store.ts', import.meta.url);
  const source = ts.createSourceFile('claim-store.ts', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const store = source.statements.find((node): node is ts.InterfaceDeclaration =>
    ts.isInterfaceDeclaration(node) && node.name.text === 'SlackStateStore');
  assert.ok(store);
  // A method takes work when it is handed a turn, an admission or an edit, or resumes one.
  const takesWork = /\b(TurnJob|SlackCanonicalAdmissionInput|SlackMessageEdit)\b/;
  const methods = store.members.filter(ts.isMethodSignature)
    .filter((member) => /^resume/.test(member.name.getText(source)) ||
      member.parameters.some((parameter) => takesWork.test(parameter.type?.getText(source) ?? '')))
    .map((member) => member.name.getText(source));
  assert.deepEqual(methods.sort(), [...STATE_STORE_ENTRIES].sort());
  const listed = new Set(ENTRY_POINTS.map(({ entry }) => entry));
  for (const method of STATE_STORE_ENTRIES) assert.ok(listed.has(method), `${method} is tested above`);

  // Their in-transaction forms skip the refusal: only web admission and the admissions themselves may call them.
  const callers = (name: string) => ['cloudflare.ts', 'slack/claim-store.ts', 'slack/local-state-store.ts', 'state/tag-state-stores.ts',
    'slack/turn-jobs.ts', 'channels/slack-admission-commit.ts', 'channels/slack.ts', 'web-chat/store.ts']
    .flatMap((file) => {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      return [...text.matchAll(new RegExp(`\\.${name}\\(`, 'g'))].map(() => file);
    });
  assert.deepEqual(callers('admitCanonicalInTransaction'), ['cloudflare.ts', 'slack/claim-store.ts', 'slack/local-state-store.ts'],
    'the web admission RPC, the Slack admission that wraps it, and Node\'s web admission');
  assert.deepEqual([...new Set(callers('enqueueInTransaction'))], ['slack/claim-store.ts'],
    'canonical admission, inside the transaction that decided it');
});

// Defect caught: an OAuth callback or the repair pass cloning a web turn
// through the Slack resume, with no chat rule and no live-generation check.
test('a web task resumes after OAuth only through web admission: admitted, refused for good, or left to be asked again', async () => {
  await withWorld(async (world) => {
    const { stores, provided } = world;
    assert.equal((await world.send('m1', 'Connect my calendar.')).outcome, 'accepted');
    const [task] = world.enqueued;
    let made = 0;
    const continuationFor = async (overrides: { actorMembershipId?: string; agentId?: string } = {}) => {
      const { continuation, state } = await createOAuthContinuation({
        settings: stores.settings, workspaceId: 'T1', actorMembershipId: world.membershipId, agentId: 'agent_support',
        channelId: world.channelId, threadTs: task!.turn.threadTs, taskId: task!.id, providerId: 'calendar', accountId: 'account_1',
        randomId: () => `c${made += 1}`, ...overrides,
      });
      return { ...await authorizeOAuthContinuationFromProvider({ settings: stores.settings, state }), id: continuation.id };
    };
    const resume = (continuation: Awaited<ReturnType<typeof continuationFor>>) => resumeWebTurnAfterOAuth(continuation, undefined, provided);
    const statusOf = async (id: string) =>
      (JSON.parse((await stores.settings.getSetting(`connection-oauth-continuation.${id}`))!) as { status: string }).status;
    const repair = () => repairPendingOAuthContinuationResumes({ settings: stores.settings, onReady: resume });

    const first = await continuationFor();
    assert.equal(await resume(first), 'admitted');
    const resumed = world.enqueued.at(-1)!;
    assert.deepEqual(
      [resumed.id, resumed.turn.channelId, resumed.turn.userId, resumed.assignment.agentId, resumed.turn.threadTs],
      [oauthResumeTurnJobId(first.id), world.channelId, 'U1', 'agent_support', task!.turn.threadTs],
      'one turn in the conversation\'s thread, as its person, for its Agent',
    );
    assert.equal(await resume(first), 'admitted', 'a replayed callback finds it admitted');
    assert.equal(world.enqueued.length, 2);
    assert.equal(world.messages().length, 1, 'a resume is no message of the person\'s');

    await claimOAuthContinuationResume({ settings: stores.settings, continuationId: first.id });

    // A continuation of another person's, or for another Agent, is cancelled by the pass that finds it.
    for (const stranger of [{ actorMembershipId: 'membership_of_someone_else' }, { agentId: 'agent_other' }]) {
      const continuation = await continuationFor(stranger);
      assert.equal(await resume(continuation), 'refused', JSON.stringify(stranger));
      assert.deepEqual(await repair(), { resumed: 0, pending: 0, pruned: 1 });
      assert.equal(await statusOf(continuation.id), 'cancelled');
    }

    // Slack cannot answer: nothing is admitted, and the continuation waits for the next pass.
    const waiting = await continuationFor();
    world.slack.fails = true;
    await assert.rejects(resume(waiting));
    assert.deepEqual(await repair(), { resumed: 0, pending: 1, pruned: 0 });
    assert.equal(await statusOf(waiting.id), 'authorized');
    world.slack.fails = false;

    // The person lost edit access but is still an active member: refused for good.
    world.db.run("UPDATE config_agents SET creator_membership_id = 'membership_of_someone_else', unplaced_dm_access = 'creator_and_admins'");
    world.db.run("UPDATE identity_memberships SET role = 'member' WHERE membership_id = ?", world.membershipId);
    assert.deepEqual(await repair(), { resumed: 0, pending: 0, pruned: 1 });
    assert.equal(await statusOf(waiting.id), 'cancelled');
    assert.deepEqual(await repair(), { resumed: 0, pending: 0, pruned: 0 }, 'and never asked again');
    world.db.run("UPDATE identity_memberships SET role = 'owner' WHERE membership_id = ?", world.membershipId);

    const late = await continuationFor();
    world.logic.restart('T1', world.channelId, 'U1');
    assert.equal(await resume(late), 'refused', 'New chat retired the generation the task ran in');
    assert.equal(world.enqueued.length, 2);
  });
});
