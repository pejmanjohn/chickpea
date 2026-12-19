import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
import { TurnJobStoreLogic, oauthResumeTurnJobId } from '../src/slack/turn-jobs.ts';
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

/**
 * The stores a Slack coordinate reaches: the state store's port, and the
 * claim and turn queue logic behind it. A method that takes a channel, a
 * thread or claim key, a job, an edit or a delivery is a candidate, and so
 * is one whose parameter's declared type carries such a field, however the
 * parameter is named. Each must be one of these: an entry behavior-tested
 * below, or exempt for a reason.
 */
const STORES: ReadonlyArray<[file: string, declaration: string]> = [
  ['slack/claim-store.ts', 'SlackClaimStore'], ['slack/claim-store.ts', 'SlackThreadRegistry'],
  ['slack/claim-store.ts', 'SlackStateStore'], ['slack/claim-store.ts', 'SlackStateLogic'],
  ['slack/turn-jobs.ts', 'TurnJobStoreLogic'],
];
const TAKES_COORDINATE = /\bkey\b|Key\b|[cC]hannel|[tT]hread(Key|Ts)\b|\bjob\b|\bTurnJob\b|[dD]eliver|Steering|Fold|Admission|Edit\b|Query\b|Root\b|Note\b|\brequest\b/;

/** The fields of a parameter's type that name a conversation, a thread, or a claim. */
const COORDINATE_FIELD = /^(channel|channelId|threadKey|continuityKey|claimKey|evtKey|msgKey)$/;
const SRC = new URL('../src/', import.meta.url);
const parsed = new Map<string, ts.SourceFile>();

function sourceOf(file: string): ts.SourceFile {
  const source = parsed.get(file) ?? ts.createSourceFile(file, readFileSync(new URL(file, SRC), 'utf8'), ts.ScriptTarget.Latest, true);
  parsed.set(file, source);
  return source;
}

/** The interface, type alias or class `name` means in `file`, followed through its imports and re-exports. */
function declarationOf(name: string, file: string, seen = new Set<string>()): { node: ts.Node; file: string } | undefined {
  if (seen.has(`${file}#${name}`) || !existsSync(new URL(file, SRC))) return undefined;
  seen.add(`${file}#${name}`);
  for (const node of sourceOf(file).statements) {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name) {
      return { node, file };
    }
    if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier) ||
        !node.moduleSpecifier.text.startsWith('.')) {
      continue;
    }
    const target = new URL(node.moduleSpecifier.text, new URL(file, SRC)).href.slice(SRC.href.length);
    const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
    if (!bindings) {
      const starred = ts.isExportDeclaration(node) ? declarationOf(name, target, seen) : undefined;
      if (starred) return starred;
    } else if (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) {
      const element = bindings.elements.find((item) => item.name.text === name);
      if (element) return declarationOf((element.propertyName ?? element.name).text, target, seen);
    }
  }
  return undefined;
}

/** Whether a type, as declared, carries a coordinate field: in itself, or in a type it names, `depth` references down. */
function carriesCoordinate(node: ts.Node, file: string, depth = 3, seen = new Set<ts.Node>()): boolean {
  if (depth < 0 || seen.has(node)) return false;
  seen.add(node);
  if ((ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) && COORDINATE_FIELD.test(node.name.getText())) return true;
  if (ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isFunctionTypeNode(node)) return false;
  if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
    const named = declarationOf((ts.isTypeReferenceNode(node) ? node.typeName : node.expression).getText(), file);
    if (named && carriesCoordinate(named.node, named.file, depth - 1, seen)) return true;
  }
  return ts.forEachChild(node, (child) => carriesCoordinate(child, file, depth, seen)) ?? false;
}

/** The candidates that refuse a web conversation, by the entry that proves it. */
const CHECKED: Readonly<Record<string, string>> = {
  'SlackStateStore.admitCanonical': 'admitCanonical', 'SlackStateLogic.admitCanonical': 'admitCanonical',
  'TurnJobStoreLogic.permitsPaidJob': 'paid web job',
  'SlackStateStore.admitEdit': 'admitEdit', 'SlackStateLogic.admitEdit': 'admitEdit',
  'SlackStateStore.enqueueTurn': 'enqueueTurn', 'TurnJobStoreLogic.enqueue': 'enqueueTurn',
  'SlackStateStore.steerTurn': 'steerTurn', 'TurnJobStoreLogic.steer': 'steerTurn',
  'SlackStateStore.resumeTurnAfterOAuth': 'resumeTurnAfterOAuth', 'TurnJobStoreLogic.resumeAfterOAuth': 'resumeTurnAfterOAuth',
  'SlackStateStore.runningDirectThreads': 'runningDirectThreads', 'TurnJobStoreLogic.runningDirectThreadKeys': 'runningDirectThreads',
};

/** The candidates that take a web conversation's coordinates, and why each may. */
const EXEMPT: ReadonlyArray<{ reason: string; methods: readonly string[] }> = [
  {
    reason: 'web admission itself: each checks the generation live, its person and the authority in its own transaction',
    methods: ['SlackStateStore.admitWebTurn', 'SlackStateStore.retireWebChat'],
  },
  {
    reason: 'the in-transaction forms web admission and the Slack admissions run inside the transaction that decided them; their callers are pinned below',
    methods: [
      'SlackStateLogic.admitCanonicalInTransaction', 'TurnJobStoreLogic.enqueueInTransaction',
      'TurnJobStoreLogic.steerInTransaction', 'TurnJobStoreLogic.stopWebTurnInTransaction',
    ],
  },
  {
    reason: 'an opaque claim key or thread marker: it holds no turn, queues nothing and steers nothing, and a web admission takes its own inside admitWebTurn',
    methods: [
      'SlackClaimStore.claim', 'SlackClaimStore.release', 'SlackStateLogic.claim', 'SlackStateLogic.release',
      'SlackThreadRegistry.start', 'SlackThreadRegistry.has', 'SlackThreadRegistry.isActiveWork', 'SlackThreadRegistry.setActiveWork',
      'SlackStateLogic.start', 'SlackStateLogic.has', 'SlackStateLogic.isActiveWork', 'SlackStateLogic.setActiveWork',
      'SlackStateLogic.markCodingActiveWork', 'SlackStateLogic.isCodingActiveWork',
    ],
  },
  {
    reason: 'a Slack delivery: Slack ingress and the gateway refuse a delivery that names a web conversation before any of these is asked',
    methods: ['SlackStateStore.noteDelivery', 'SlackStateStore.admitDelivery', 'SlackStateStore.noteFrontDeskHandoff'],
  },
  {
    reason: 'a read: it answers rows web admission already queued, to that admission or to the turn\'s own executor, and writes nothing',
    methods: [
      'SlackStateStore.listProposalApprovalTurns', 'SlackStateStore.latestAgentTurnMessageTs', 'SlackStateStore.typedSlackMessage',
      'SlackStateStore.getLatestThreadSessionGeneration', 'SlackStateStore.getAgentBinding', 'SlackStateStore.getBoundRuntimePlan',
      'SlackStateStore.getThreadContinuation',
      'TurnJobStoreLogic.listProposalApprovalTurns', 'TurnJobStoreLogic.latestAgentTurnMessageTs', 'TurnJobStoreLogic.typedSlackMessage',
      'TurnJobStoreLogic.getAgentBinding', 'TurnJobStoreLogic.getBoundRuntimePlan', 'TurnJobStoreLogic.getThreadContinuation',
      'TurnJobStoreLogic.countAgentAskTurns', 'TurnJobStoreLogic.hasQueuedExchangeTurn', 'TurnJobStoreLogic.editVersions',
      'TurnJobStoreLogic.listPendingByThread', 'TurnJobStoreLogic.listDispatchable', 'TurnJobStoreLogic.runnerThreadKey',
    ],
  },
  {
    reason: 'the executor of a turn already admitted folds its follow-ups, named by that turn\'s id, behind the turn\'s own fences',
    methods: ['SlackStateStore.foldTurn', 'TurnJobStoreLogic.fold'],
  },
  {
    reason: 'interactive surfaces: the surface store checks a web conversation\'s generation live in its own writes',
    methods: ['SlackStateStore.executeUiSurface'],
  },
  {
    reason: 'the executor of a turn already admitted writes that turn\'s own row, named by its id: no row is made, and the dispatch that follows asks the web fence',
    methods: [
      'SlackStateStore.freezeRuntimePlan', 'TurnJobStoreLogic.freezeRuntimePlan',
      'SlackStateStore.prepareFlueDispatch', 'TurnJobStoreLogic.prepareFlueDispatch',
      'SlackStateStore.recordSlackInteractionProgress', 'TurnJobStoreLogic.recordSlackInteractionProgress',
    ],
  },
  {
    reason: 'the Flue instance a thread\'s admitted turns ran in, kept by continuity key: it holds no turn, queues nothing, and a turn reads it only after web admission and its fences',
    methods: ['SlackStateStore.pinAgentBinding', 'TurnJobStoreLogic.pinAgentBinding'],
  },
];

const ENTRY_POINTS: ReadonlyArray<{ entry: string; refuses(world: World, work: WebWork): Promise<void> }> = [
  {
    entry: 'admitCanonical',
    refuses: async ({ stores }, { canonical }) => {
      await assert.rejects(stores.slackState.admitCanonical(canonical), refusedEntry);
    },
  },
  {
    entry: 'paid web job',
    refuses: async ({ stores, db, membershipId }, { canonical, queued }) => {
      // Slack rejects the coordinate before payer verification. Web admission can queue
      // its own turn, but the read-only payer check still requires that person's membership.
      await assert.rejects(stores.slackState.admitCanonical(canonical), refusedEntry);
      const jobs = new TurnJobStoreLogic(db);
      const agentId = queued.assignment.agentId;
      assert.equal(jobs.permitsPaidJob(queued, { agentId, ownerMembershipId: 'another_member' }), false);
      assert.equal(jobs.permitsPaidJob(queued, { agentId, ownerMembershipId: membershipId }), true);
    },
  },
  {
    entry: 'admitCanonical: every coordinate',
    refuses: async ({ stores }, { canonical, job }) => {
      const slackJob = { ...job, turn: { ...job.turn, channelId: 'D1' }, assignment: { ...job.assignment, channelId: 'D1' } };
      const { presentation: _presentation, steering: _steering, midRun: _midRun, ...bare } = canonical;
      const slack = { ...bare, turnJob: slackJob, threadKey: 'T1:D1:1.0', evtKey: 'evt:Ev1', msgKey: 'msg:D1:1.0' };
      const webKey = canonical.threadKey;
      for (const [coordinate, input] of Object.entries({
        'the assignment\'s channel': { ...slack, turnJob: { ...slackJob, assignment: job.assignment } },
        'the presentation\'s root': { ...slack, presentation: canonical.presentation! },
        'the thread key': { ...slack, threadKey: webKey },
        'the steering thread key': { ...slack, steering: { kind: 'check_in' as const, threadKey: webKey } },
        'the mid-run thread key': { ...slack, midRun: { threadKey: webKey, receipt: { channelId: 'D1', messageTs: '1.0', reaction: 'seen_mid_run' } } },
        'the event key': { ...slack, evtKey: canonical.evtKey },
        'the message key': { ...slack, msgKey: canonical.msgKey },
      })) {
        await assert.rejects(stores.slackState.admitCanonical(input as SlackCanonicalAdmissionInput), refusedEntry, coordinate);
      }
    },
  },
  {
    entry: 'enqueueTurn',
    refuses: async ({ stores, db }, { job, queued }) => {
      await assert.rejects(stores.slackState.enqueueTurn!(job), refusedEntry);
      await assert.rejects(stores.slackState.enqueueTurn!({ ...job, turn: { ...job.turn, channelId: 'D1' } }), refusedEntry,
        'a job whose assignment alone names the conversation');
      assert.equal(await stores.slackState.enqueueTurn!(queued), false, 'a repeat of the row web admission queued is a repeat');
      // The row ended long ago, so the queue's sweep would drop it: its repeat still queues nothing in its place.
      db.run('UPDATE turn_jobs SET delivered = 1, enqueued_at = 1 WHERE id = ?', queued.id);
      assert.equal(await stores.slackState.enqueueTurn!(queued), false);
      assert.equal(Number(db.get('SELECT delivered FROM turn_jobs WHERE id = ?', queued.id)?.delivered), 1, 'the ended row is not queued again');
    },
  },
  {
    entry: 'steerTurn',
    refuses: async ({ stores }, { canonical, job }) => {
      const { threadKey } = canonical;
      await assert.rejects(stores.slackState.steerTurn!({ kind: 'message', threadKey }, job), refusedEntry);
      // With no job to queue, by the thread key alone.
      for (const request of [
        { kind: 'message' as const, threadKey },
        { kind: 'check_in' as const, threadKey },
        { kind: 'stop' as const, threadKey, source: 'button' as const, stopperUserId: 'U1', cutoffTs: '1900000000.000900' },
      ]) {
        await assert.rejects(stores.slackState.steerTurn!(request), refusedEntry, request.kind);
      }
    },
  },
  {
    entry: 'runningDirectThreads',
    refuses: async ({ stores, channelId }) => {
      await assert.rejects(
        stores.slackState.runningDirectThreads!({ workspaceId: 'T1', channelId, requesterUserId: 'U1' }), refusedEntry,
      );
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

test('every store method that takes a Slack coordinate refuses a web conversation, or is exempt for a stated reason', () => {
  const candidates = STORES.flatMap(([file, declaration]) => {
    const source = sourceOf(file);
    const store = source.statements.find((node): node is ts.InterfaceDeclaration | ts.ClassDeclaration =>
      (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === declaration);
    assert.ok(store, declaration);
    return (store.members as ts.NodeArray<ts.Node>)
      .filter((member): member is ts.MethodSignature | ts.MethodDeclaration => ts.isMethodSignature(member) || ts.isMethodDeclaration(member))
      .filter((member) => !ts.getCombinedModifierFlags(member as ts.Declaration) ||
        !(ts.getCombinedModifierFlags(member as ts.Declaration) & ts.ModifierFlags.Private))
      .filter((member) => /^resume/.test(member.name.getText(source)) ||
        member.parameters.some((parameter) => TAKES_COORDINATE.test(parameter.getText(source)) ||
          (parameter.type !== undefined && carriesCoordinate(parameter.type, file))))
      .map((member) => `${declaration}.${member.name.getText(source)}`);
  });
  assert.ok(candidates.length > 40, 'the stores were read');
  // Its parameter is `input: SlackAgentBinding`: only the type says it takes a continuity key.
  assert.ok(candidates.includes('TurnJobStoreLogic.pinAgentBinding'), 'a coordinate inside a parameter\'s type is found');
  const exempt = new Map(EXEMPT.flatMap(({ reason, methods }) => methods.map((method) => [method, reason] as const)));
  const entries = new Set(ENTRY_POINTS.map(({ entry }) => entry));
  for (const candidate of candidates) {
    const entry = CHECKED[candidate];
    assert.ok(entry ? entries.has(entry) : (exempt.get(candidate) ?? '').length > 20,
      `${candidate} takes a Slack coordinate: test that it refuses a web conversation, or exempt it with a reason`);
    assert.ok(!(entry && exempt.has(candidate)), `${candidate} is tested or exempt, not both`);
  }
  const known = new Set(candidates);
  for (const listed of [...Object.keys(CHECKED), ...exempt.keys()]) assert.ok(known.has(listed), `${listed} is no longer a candidate`);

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
  assert.deepEqual([...new Set(callers('steerInTransaction'))], ['slack/claim-store.ts'], 'canonical admission again');
  assert.deepEqual(callers('stopWebTurnInTransaction'), ['cloudflare.ts', 'slack/local-state-store.ts'],
    'the web conversation store\'s own stop, on each host');
});

// Defect caught: an OAuth callback or the repair pass cloning a web turn
// through the Slack resume, with no chat rule and no live-generation check.
test('a web task resumes after OAuth only through web admission: admitted, refused for good, or left to be asked again', async () => {
  await withWorld(async (world) => {
    const { stores, provided } = world;
    assert.equal((await world.send('m1', 'Connect my calendar.')).outcome, 'accepted');
    const [task] = world.enqueued;
    let made = 0;
    const continuationFor = async (overrides: { actorMembershipId?: string; agentId?: string; taskVerified?: boolean; threadTs?: string } = {}) => {
      const { continuation, state } = await createOAuthContinuation({
        settings: stores.settings, workspaceId: 'T1', actorMembershipId: world.membershipId, agentId: 'agent_support',
        channelId: world.channelId, threadTs: task!.turn.threadTs, taskId: task!.id, providerId: 'calendar', accountId: 'account_1',
        taskVerified: true, randomId: () => `c${made += 1}`, ...overrides,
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

    // A continuation of another person's, for another Agent, for a thread that is not the conversation's, or
    // whose coordinates a browser supplied and no task asked for, is cancelled by the pass that finds it.
    for (const stranger of [
      { actorMembershipId: 'membership_of_someone_else' }, { agentId: 'agent_other' },
      { taskVerified: false }, { threadTs: '1900000000.999999' },
    ]) {
      const continuation = await continuationFor(stranger);
      assert.equal(await resume(continuation), 'refused', JSON.stringify(stranger));
      assert.deepEqual(await repair(), { resumed: 0, pending: 0, pruned: 1 });
      assert.equal(await statusOf(continuation.id), 'cancelled');
    }

    // The conversation's store cannot say, on its first read or on the admission's own: not refused, and asked again.
    const store = stores.webChat!;
    const execute = store.execute.bind(store);
    for (const failing of [1, 2]) {
      const unsure = await continuationFor();
      let reads = 0;
      store.execute = async (request) => request.op === 'describe' && (reads += 1) === failing
        ? { ok: false, error: 'service_unavailable' }
        : execute(request);
      const attempt = (continuation: typeof unsure) => {
        reads = 0;
        return resume(continuation);
      };
      await assert.rejects(attempt(unsure), `read ${failing}`);
      assert.deepEqual(await repairPendingOAuthContinuationResumes({ settings: stores.settings, onReady: attempt }), { resumed: 0, pending: 1, pruned: 0 });
      assert.equal(await statusOf(unsure.id), 'authorized', `read ${failing}: the continuation is kept`);
      store.execute = execute;
      assert.deepEqual(await repair(), { resumed: 1, pending: 0, pruned: 0 });
    }
    const resumedTwice = world.enqueued.length;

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
    assert.equal(world.enqueued.length, resumedTwice);
  });
});
