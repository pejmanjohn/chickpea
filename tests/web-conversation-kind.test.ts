import assert from 'node:assert/strict';
import type { DeliveredMessage } from '@flue/runtime';
import { test } from 'node:test';
import { compileRuntimePlanV2, parseRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { createSlackTurnInput, parseSlackTurnInput, serializeSlackTurnInput } from '../src/agents/turn-input.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { ManagementStoreLogic, SqliteManagementStore } from '../src/management/store.ts';
import type { ManagementReceiptOutboxRecord } from '../src/management/types.ts';
import { slackManagementOrigin } from '../src/management/service.ts';
import { parseSlackManagementSignal } from '../src/management/slack-tools.ts';
import { slackAttachmentTurnContext } from '../src/slack/attachment-context.ts';
import { resolveSlackRunPrincipal } from '../src/slack/run-principal.ts';
import {
  ConversationKindMismatchError,
  parseWebConversationDestination,
  type WebConversationDestination,
} from '../src/slack/conversation-kind.ts';
import { SlackRunPresentationStoreLogic } from '../src/slack/run-presentations.ts';
import { conversationKind, slackConversationKind } from '../src/slack/thread-key.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { deliverHostApprovalSurfaces, prepareDisplaySurfaces } from '../src/slack/ui/host-surfaces.ts';
import { UiSurfaceStoreLogic } from '../src/slack/ui/surface-store.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { isWebChannelId } from '../src/slack/web-conversation-id.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const WEB: WebConversationDestination = { kind: 'web', conversationId: 'wc_0123', generation: 3 };

function dm(patch: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId: 'D1', eventId: 'Ev1', text: 'What changed this week?',
    userId: 'U1', messageTs: '1793440000.000100', threadTs: '1793440000.000100',
    source: 'dm_message', channelType: 'im', contextMode: 'thread', ...patch,
  };
}

function webTurn(patch: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return dm({ channelId: WEB_CHANNEL, webDestination: WEB, ...patch });
}

function assignment(channelId: string): ResolvedAssignment {
  return {
    workspaceId: 'T1', channelId, agentId: CHICKPEA_AGENT_ID, model: 'local-stub/chickpea',
    runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
    agent: {
      id: CHICKPEA_AGENT_ID, kind: 'system', revision: 1, name: 'Chickpea', instructions: 'Help.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}

function plan(turn: NormalizedSlackTurn) {
  return compileRuntimePlanV2({ turn, assignment: assignment(turn.channelId), instructions: 'Help.', memoryEpoch: 1 });
}

const jsonCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The turn's frozen plan and the signal its Agent is sent, through the stored job. */
function dispatched(jobs: TurnJobStoreLogic, turn: NormalizedSlackTurn) {
  const id = `msg:${turn.channelId}:${turn.messageTs}`;
  jobs.enqueue({ id, evtKey: `evt:${turn.eventId}`, msgKey: id, turn, assignment: assignment(turn.channelId) });
  const { runtimePlan } = jobs.freezeRuntimePlan(id, plan(turn));
  jobs.prepareFlueDispatch(id, turn.text, { generation: id });
  const envelope = jobs.getDispatchEnvelope(id);
  assert.ok(envelope?.schemaVersion === 2);
  return { runtimePlan, message: envelope.message satisfies Extract<DeliveredMessage, { kind: 'signal' }> };
}

test('the web channel id is Dweb_ and exactly 16 lowercase base32 characters', () => {
  assert.equal(isWebChannelId(WEB_CHANNEL), true);
  assert.equal(isWebChannelId('Dweb_abcdefghij234567'), true);
  for (const id of ['D1', 'D0AB12CD3', 'Dweb_abcdefghijklmno', 'Dweb_abcdefghijklmnopq', 'Dweb_ABCDEFGHIJKLMNOP',
    'Dweb_abcdefghijklmn01', 'dweb_abcdefghijklmnop', 'xDweb_abcdefghijklmnop']) {
    assert.equal(isWebChannelId(id), false, id);
  }
});

test('a web turn keeps a DM\'s Slack shape and names its own kind', () => {
  assert.equal(slackConversationKind(webTurn()), 'im');
  assert.equal(conversationKind(webTurn()), 'web');
  assert.equal(conversationKind(dm()), 'im');
  assert.equal(conversationKind(dm({ channelType: 'mpim' })), 'mpim');
  assert.equal(conversationKind(dm({ channelId: 'C1', channelType: 'channel', source: 'agent_mention' })), 'channel');
});

test('a web destination is read strictly', () => {
  assert.deepEqual(parseWebConversationDestination(jsonCopy(WEB)), WEB);
  for (const bad of [
    null, 'web', [], { kind: 'web' }, { ...WEB, kind: 'im' }, { ...WEB, generation: 0 }, { ...WEB, generation: 1.5 },
    { ...WEB, generation: '3' }, { ...WEB, conversationId: '' }, { ...WEB, conversationId: 'a b' }, { ...WEB, extra: 1 },
  ]) {
    assert.throws(() => parseWebConversationDestination(bad), JSON.stringify(bad));
  }
});

test('the kind and generation go from the stored job to the frozen plan, the signal and the staged input', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const turn = webTurn();
    const id = `msg:${WEB_CHANNEL}:${turn.messageTs}`;
    jobs.enqueue({ id, evtKey: 'evt:Ev1', msgKey: id, turn, assignment: assignment(WEB_CHANNEL) });
    assert.deepEqual(jobs.listPending().find((job) => job.id === id)?.turn.webDestination, WEB, 'stored job');

    const frozen = jobs.freezeRuntimePlan(id, plan(turn));
    assert.deepEqual(frozen.runtimePlan.conversation.webDestination, WEB, 'frozen plan');
    assert.deepEqual(jobs.getFrozenRuntimePlan(id)?.runtimePlan.conversation.webDestination, WEB, 'plan read back');

    jobs.prepareFlueDispatch(id, turn.text, { generation: id });
    const envelope = jobs.getDispatchEnvelope(id);
    assert.equal(envelope?.schemaVersion, 2);
    const attributes = envelope?.schemaVersion === 2 ? envelope.message.attributes : undefined;
    assert.equal(attributes?.conversationKind, 'im', 'an earlier Agent build reads a DM');
    assert.equal(attributes?.webConversationId, 'wc_0123');
    assert.equal(attributes?.webGeneration, '3');
    assert.deepEqual(parseRuntimePlanV2(envelope?.initialData).conversation.webDestination, WEB, 'creation data');

    const staged = parseSlackTurnInput(serializeSlackTurnInput(createSlackTurnInput({
      turnJobId: id, instanceId: frozen.instanceId, runtimePlan: frozen.runtimePlan,
    })));
    assert.deepEqual(staged.runtimePlan.conversation.webDestination, WEB, 'staged input');
  } finally {
    db.close();
  }
});

test('a later turn whose destination left its plan\'s is not dispatched', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const first = webTurn();
    const firstId = `msg:${WEB_CHANNEL}:${first.messageTs}`;
    jobs.enqueue({ id: firstId, evtKey: 'evt:Ev1', msgKey: firstId, turn: first, assignment: assignment(WEB_CHANNEL) });
    jobs.freezeRuntimePlan(firstId, plan(first));
    jobs.prepareFlueDispatch(firstId, first.text, { generation: firstId });
    jobs.recordFlueReceipt(firstId, {
      submissionId: 'sub_1', acceptedAt: '2026-10-31T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });

    // A reply in the same thread continues the instance, so its dispatch carries no plan to check the signal against.
    const reply = webTurn({ eventId: 'Ev2', messageTs: '1793440000.000300' });
    const replyId = `msg:${WEB_CHANNEL}:${reply.messageTs}`;
    jobs.enqueue({ id: replyId, evtKey: 'evt:Ev2', msgKey: replyId, turn: reply, assignment: assignment(WEB_CHANNEL) });
    jobs.freezeRuntimePlan(replyId, plan(reply));
    db.run('UPDATE turn_jobs SET turn_json = ? WHERE id = ?',
      JSON.stringify({ ...reply, webDestination: { ...WEB, generation: 4 } }), replyId);
    assert.throws(() => jobs.prepareFlueDispatch(replyId, reply.text, { generation: replyId }),
      /coordinates do not match RuntimePlanV2/);
  } finally {
    db.close();
  }
});

test('a Slack turn\'s plan and signal keep the shape earlier releases read', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const turn = dm();
    const id = `msg:D1:${turn.messageTs}`;
    jobs.enqueue({ id, evtKey: 'evt:Ev1', msgKey: id, turn, assignment: assignment('D1') });
    const frozen = jobs.freezeRuntimePlan(id, plan(turn));
    assert.deepEqual(Object.keys(frozen.runtimePlan.conversation).sort(), [
      'channelId', 'continuityKey', 'surface', 'threadTs', 'workspaceId',
    ]);
    const stored = jsonCopy(frozen.runtimePlan);
    assert.deepEqual(parseRuntimePlanV2(stored), frozen.runtimePlan, 'a stored plan with no kind reads as before');

    jobs.prepareFlueDispatch(id, turn.text, { generation: id });
    const envelope = jobs.getDispatchEnvelope(id);
    const attributes = envelope?.schemaVersion === 2 ? envelope.message.attributes : undefined;
    assert.equal(attributes?.conversationKind, 'im');
    assert.equal('webConversationId' in (attributes ?? {}), false);
    assert.equal('webGeneration' in (attributes ?? {}), false);

    // A signal frozen before the kind existed carries none.
    const raw = db.get('SELECT dispatch_envelope_json FROM turn_jobs WHERE id = ?', id);
    const legacy = JSON.parse(String(raw?.dispatch_envelope_json)) as { message: { attributes: Record<string, unknown> } };
    delete legacy.message.attributes.conversationKind;
    db.run('UPDATE turn_jobs SET dispatch_envelope_json = ? WHERE id = ?', JSON.stringify(legacy), id);
    const read = jobs.getDispatchEnvelope(id);
    assert.equal(read?.schemaVersion === 2 && 'conversationKind' in read.message.attributes, false);
  } finally {
    db.close();
  }
});

test('a plan whose kind and channel id disagree is refused', () => {
  const web = jsonCopy(plan(webTurn()));
  assert.deepEqual(parseRuntimePlanV2(web).conversation.webDestination, WEB);

  const webIdWithoutKind = jsonCopy(web);
  delete webIdWithoutKind.conversation.webDestination;
  assert.throws(() => parseRuntimePlanV2(webIdWithoutKind), ConversationKindMismatchError);

  const kindWithoutWebId = jsonCopy(plan(dm()));
  kindWithoutWebId.conversation.webDestination = WEB;
  assert.throws(() => parseRuntimePlanV2(kindWithoutWebId), ConversationKindMismatchError);

  const noGeneration = jsonCopy(web) as { conversation: { webDestination?: unknown } };
  noGeneration.conversation.webDestination = { kind: 'web', conversationId: 'wc_0123' };
  assert.throws(() => parseRuntimePlanV2(noGeneration), /Web conversation destination is invalid/);

  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const turn = dm();
    jobs.enqueue({ id: 'msg:D1:stray', evtKey: 'evt:Ev1', msgKey: 'msg:D1:stray', turn, assignment: assignment('D1') });
    assert.throws(() => jobs.freezeRuntimePlan('msg:D1:stray', plan({ ...turn, webDestination: WEB })),
      ConversationKindMismatchError);
  } finally {
    db.close();
  }
});

test('a signal whose kind and channel id disagree is refused', () => {
  const frozenEnvelope = (turn: NormalizedSlackTurn, mutate: (attributes: Record<string, unknown>) => void) => {
    const db = openStateDb(':memory:');
    try {
      const jobs = new TurnJobStoreLogic(db);
      const id = `msg:${turn.channelId}:${turn.messageTs}`;
      jobs.enqueue({ id, evtKey: 'evt:Ev1', msgKey: id, turn, assignment: assignment(turn.channelId) });
      jobs.freezeRuntimePlan(id, plan(turn));
      jobs.prepareFlueDispatch(id, turn.text, { generation: id });
      const raw = db.get('SELECT dispatch_envelope_json FROM turn_jobs WHERE id = ?', id);
      const envelope = JSON.parse(String(raw?.dispatch_envelope_json)) as { message: { attributes: Record<string, unknown> } };
      mutate(envelope.message.attributes);
      db.run('UPDATE turn_jobs SET dispatch_envelope_json = ? WHERE id = ?', JSON.stringify(envelope), id);
      return jobs.getDispatchEnvelope(id);
    } finally {
      db.close();
    }
  };
  for (const kind of ['channel', 'mpim', 'web']) {
    assert.throws(() => frozenEnvelope(webTurn(), (a) => { a.conversationKind = kind; }), ConversationKindMismatchError,
      `a destination under kind ${kind}`);
  }
  assert.throws(() => frozenEnvelope(webTurn(), (a) => { delete a.webConversationId; delete a.webGeneration; }),
    ConversationKindMismatchError, 'a web id with no destination');
  assert.throws(() => frozenEnvelope(webTurn(), (a) => { delete a.webGeneration; }), /generation is invalid/);
  assert.throws(() => frozenEnvelope(webTurn(), (a) => { a.webGeneration = '03'; }), /generation is invalid/);
  assert.throws(() => frozenEnvelope(webTurn(), (a) => { a.webGeneration = '4'; }), /does not match its RuntimePlanV2/,
    'another generation than its plan');
  assert.throws(() => frozenEnvelope(dm(), (a) => { a.conversationKind = 'web'; }), /conversation kind is invalid/,
    'web is no signal kind');
  assert.throws(() => frozenEnvelope(dm(), (a) => { a.webConversationId = 'wc_0123'; a.webGeneration = '3'; }),
    ConversationKindMismatchError, 'a destination on a Slack id');
});

test('a web signal gives the Agent a message principal in a DM, with the destination', () => {
  const db = openStateDb(':memory:');
  try {
    const { message, runtimePlan } = dispatched(new TurnJobStoreLogic(db), webTurn());
    const principal = resolveSlackRunPrincipal(message, runtimePlan);
    assert.equal(principal?.origin, 'message');
    assert.equal(principal?.conversationKind, 'im');
    assert.deepEqual(principal?.origin === 'message' && principal.signal.webDestination, WEB);

    // An upload turn's later renders read the attachment analysis signal in the message's place.
    const { workspaceId, channelId, threadTs } = message.attributes;
    const later: DeliveredMessage = {
      kind: 'signal', type: 'slack.attachment_context', tagName: 'slack_attachment_context', body: '',
      attributes: { workspaceId, channelId, threadTs, ...slackAttachmentTurnContext(message).attributes },
    };
    assert.deepEqual(parseSlackManagementSignal(later, runtimePlan)?.webDestination, WEB);

    const otherGeneration = { ...message, attributes: { ...message.attributes, webGeneration: '4' } };
    assert.equal(resolveSlackRunPrincipal(otherGeneration, runtimePlan), undefined, 'not its plan\'s generation');
    const { webConversationId: _id, webGeneration: _generation, ...bare } = message.attributes ?? {};
    assert.equal(resolveSlackRunPrincipal({ ...message, attributes: bare }, runtimePlan), undefined, 'no destination');
  } finally {
    db.close();
  }
});

test('a Slack signal\'s principal and origin carry no destination', () => {
  const db = openStateDb(':memory:');
  try {
    const { message, runtimePlan } = dispatched(new TurnJobStoreLogic(db), dm());
    const signal = parseSlackManagementSignal(message, runtimePlan);
    assert.ok(signal);
    assert.equal('webDestination' in signal, false);
    assert.equal('webDestination' in slackManagementOrigin(signal), false);
  } finally {
    db.close();
  }
});

test('a stored turn whose destination and channel id disagree is not enqueued, decoded or dispatched', () => {
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db);
    const job = (turn: NormalizedSlackTurn) => {
      const id = `msg:${turn.channelId}:${turn.messageTs}`;
      return { id, evtKey: `evt:${turn.eventId}`, msgKey: id, turn, assignment: assignment(turn.channelId) };
    };
    assert.throws(() => jobs.enqueue(job(dm({ webDestination: WEB }))), ConversationKindMismatchError);
    assert.throws(() => jobs.enqueue(job(dm({ channelId: WEB_CHANNEL }))), ConversationKindMismatchError);
    assert.deepEqual(jobs.listPending(), []);

    const turn = webTurn();
    const { id } = job(turn);
    jobs.enqueue(job(turn));
    jobs.freezeRuntimePlan(id, plan(turn));
    const { webDestination: _destination, ...stripped } = turn;
    for (const stored of [stripped, { ...turn, webDestination: { ...WEB, generation: '3' } }]) {
      db.run('UPDATE turn_jobs SET turn_json = ? WHERE id = ?', JSON.stringify(stored), id);
      assert.throws(() => jobs.prepareFlueDispatch(id, turn.text, { generation: id }));
      assert.throws(() => jobs.resumeAfterOAuth(id, 'continuation_1'));
    }
  } finally {
    db.close();
  }
});

function surface(patch: Partial<UiSurfaceRecord> = {}): UiSurfaceRecord {
  return {
    id: 'a'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId: 'D1',
    threadTs: '1793440000.000100', conversationThreadTs: '1793440000.000100', conversationKind: 'im',
    agentId: 'agent_support', turnJobId: 'msg:D1:1793440000.000100', requesterUserId: 'U1',
    spec: { kind: 'chart', chart: { title: 'Orders' } } as unknown as UiSurfaceRecord['spec'],
    status: 'pending_delivery', createdAt: 1, updatedAt: 1, expiresAt: Date.now() + 60_000,
    ...patch,
  };
}

test('a surface keeps its web destination, a Slack surface reads as before, and a mismatch is refused', () => {
  const db = openStateDb(':memory:');
  try {
    const surfaces = new UiSurfaceStoreLogic(db);
    const web = surfaces.put(surface({ id: 'b'.repeat(32), channelId: WEB_CHANNEL, webDestination: WEB }));
    assert.deepEqual(web.webDestination, WEB);
    assert.equal(web.conversationKind, 'im');
    assert.deepEqual(surfaces.get('b'.repeat(32))?.webDestination, WEB);

    const im = surfaces.put(surface());
    const channel = surfaces.put(surface({ id: 'c'.repeat(32), channelId: 'C1', conversationKind: 'channel' }));
    assert.equal(im.conversationKind, 'im');
    assert.equal(channel.conversationKind, 'channel');
    assert.equal('webDestination' in im || 'webDestination' in channel, false);
    assert.deepEqual(
      db.all('SELECT conversation_kind FROM ui_surfaces WHERE id IN (?, ?) ORDER BY id', 'a'.repeat(32), 'c'.repeat(32))
        .map((row) => row.conversation_kind),
      ['im', 'channel'],
      'a Slack surface\'s row is written as before',
    );

    assert.throws(() => surfaces.put(surface({ id: 'd'.repeat(32), webDestination: WEB })), ConversationKindMismatchError);
    assert.throws(() => surfaces.put(surface({ id: 'd'.repeat(32), channelId: WEB_CHANNEL })), ConversationKindMismatchError);
    assert.throws(() => surfaces.put(surface({
      id: 'd'.repeat(32), channelId: WEB_CHANNEL, webDestination: WEB, conversationKind: 'channel',
    })), ConversationKindMismatchError);

    db.run('UPDATE ui_surfaces SET channel_id = ? WHERE id = ?', 'D1', 'b'.repeat(32));
    assert.equal(surfaces.get('b'.repeat(32)), undefined, 'a stored web destination on a Slack id is not read');
    db.run('UPDATE ui_surfaces SET channel_id = ? WHERE id = ?', WEB_CHANNEL, 'a'.repeat(32));
    assert.equal(surfaces.get('a'.repeat(32)), undefined, 'a stored Slack kind on a web id is not read');
  } finally {
    db.close();
  }
});

test('a web surface row reads as a DM to an earlier release, and rows written before the column still read', () => {
  const db = openStateDb(':memory:');
  try {
    // The table as the release before the column created it, with one row of each Slack kind.
    db.exec(`CREATE TABLE ui_surfaces (
      id TEXT PRIMARY KEY, namespace TEXT NOT NULL, workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL, conversation_thread_ts TEXT NOT NULL, conversation_kind TEXT NOT NULL,
      agent_id TEXT NOT NULL, turn_job_id TEXT NOT NULL, requester_user_id TEXT NOT NULL, spec_json TEXT NOT NULL,
      status TEXT NOT NULL, message_ts TEXT, resolution_json TEXT, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`);
    for (const [id, channelId, kind] of [['a'.repeat(32), 'D1', 'im'], ['c'.repeat(32), 'C1', 'channel']] as const) {
      const old = surface({ id, channelId });
      db.run(
        `INSERT INTO ui_surfaces VALUES (?, 'ui', 'T1', ?, ?, ?, ?, ?, ?, 'U1', ?, 'pending_delivery', NULL, NULL, 1, 1, ?)`,
        id, channelId, old.threadTs, old.conversationThreadTs, kind, old.agentId, old.turnJobId,
        JSON.stringify(old.spec), old.expiresAt,
      );
    }

    const surfaces = new UiSurfaceStoreLogic(db);
    assert.equal(surfaces.get('a'.repeat(32))?.conversationKind, 'im');
    assert.equal(surfaces.get('c'.repeat(32))?.conversationKind, 'channel');
    assert.equal('webDestination' in surfaces.get('a'.repeat(32))!, false);

    surfaces.put(surface({ id: 'b'.repeat(32), channelId: WEB_CHANNEL, webDestination: WEB }));
    const row = db.get('SELECT conversation_kind, web_destination_json FROM ui_surfaces WHERE id = ?', 'b'.repeat(32));
    // An earlier release reads only this column, and reads anything but `im` as a Channel.
    assert.equal(row?.conversation_kind, 'im');
    assert.deepEqual(JSON.parse(String(row?.web_destination_json)), WEB);
    assert.equal(
      db.get('SELECT web_destination_json FROM ui_surfaces WHERE id = ?', 'a'.repeat(32))?.web_destination_json,
      null,
    );

    db.run('UPDATE ui_surfaces SET conversation_kind = ? WHERE id = ?', 'channel', 'b'.repeat(32));
    assert.equal(surfaces.get('b'.repeat(32)), undefined, 'a destination beside a Channel kind is not read');
    db.run('UPDATE ui_surfaces SET conversation_kind = ?, web_destination_json = ? WHERE id = ?',
      'im', JSON.stringify({ ...WEB, generation: 0 }), 'b'.repeat(32));
    assert.equal(surfaces.get('b'.repeat(32)), undefined, 'a destination that does not parse is not read');
  } finally {
    db.close();
  }
});

test('a surface posted from a web turn carries the turn\'s destination', async () => {
  const db = openStateDb(':memory:');
  try {
    const surfaces = new UiSurfaceStoreLogic(db);
    const state = {
      executeUiSurface: async (request: Parameters<UiSurfaceStoreLogic['execute']>[0]) => surfaces.execute(request),
    };
    const [stored] = await prepareDisplaySurfaces({
      state: state as never,
      turn: webTurn(),
      agentId: 'agent_support',
      turnJobId: `msg:${WEB_CHANNEL}:1793440000.000100`,
      fresh: [{ kind: 'chart', chart: { title: 'Orders' } } as never],
    });
    assert.deepEqual(stored?.webDestination, WEB);
    assert.equal(stored?.conversationKind, 'im');

    await deliverHostApprovalSurfaces({
      turn: webTurn(),
      assignment: assignment(WEB_CHANNEL),
      turnJobId: `msg:${WEB_CHANNEL}:1793440000.000100`,
      state: state as never,
      messenger: { post: async () => '1793440000.000200' } as never,
      approvals: Promise.resolve([{ kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_1' }]),
    });
    const approval = surfaces.listForTurn(`msg:${WEB_CHANNEL}:1793440000.000100`)
      .find((record) => record.spec.kind === 'approval');
    assert.deepEqual(approval?.webDestination, WEB, 'the approval card');
  } finally {
    db.close();
  }
});

const WEB_THREAD = {
  kind: 'thread' as const, workspaceId: 'T1', channelId: WEB_CHANNEL, threadTs: '1793440000.000100', webDestination: WEB,
};

const RECEIPT: ManagementReceiptOutboxRecord = {
  outboxId: 'receipt_web_1',
  operationId: 'operation_web_1',
  destination: WEB_THREAD,
  receipt: { kind: 'routine_saved_reaction', emojiName: 'white_check_mark' },
  status: 'pending',
  attempts: 0,
  nextAttemptAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

test('a delayed receipt keeps its web destination, and a mismatched one is refused before it is stored', async () => {
  const management = new SqliteManagementStore(':memory:');
  try {
    await management.putOutbox(RECEIPT);
    const stored = await management.getOutboxForOperation('operation_web_1');
    assert.deepEqual(stored?.destination, RECEIPT.destination);

    const slack = { ...RECEIPT, outboxId: 'receipt_slack_1', operationId: 'operation_slack_1',
      destination: { kind: 'thread' as const, workspaceId: 'T1', channelId: 'D1', threadTs: '1793440000.000100' } };
    await management.putOutbox(slack);
    assert.deepEqual((await management.getOutboxForOperation('operation_slack_1'))?.destination, slack.destination);

    const wake = { agentId: 'agent_support', slackUserId: 'U1', note: 'The key is saved.' };
    const refused: Array<[string, ManagementReceiptOutboxRecord['destination'], RegExp | typeof ConversationKindMismatchError]> = [
      ['a web destination on a Slack id',
        { kind: 'thread', workspaceId: 'T1', channelId: 'D1', threadTs: '1793440000.000100', webDestination: WEB },
        ConversationKindMismatchError],
      ['a web id with no destination',
        { kind: 'reaction', workspaceId: 'T1', channelId: WEB_CHANNEL, messageTs: '1793440000.000100' },
        ConversationKindMismatchError],
      ['a wake with no destination on a web id', { ...WEB_THREAD, wake }, ConversationKindMismatchError],
      ['a wake whose destination does not parse',
        { ...WEB_THREAD, wake: { ...wake, webDestination: { ...WEB, generation: '3' } as never } },
        /generation is invalid/],
    ];
    for (const [label, destination, error] of refused) {
      await assert.rejects(
        management.putOutbox({ ...RECEIPT, outboxId: 'receipt_bad', operationId: 'operation_bad', destination }),
        error,
        label,
      );
      assert.equal(await management.getOutboxForOperation('operation_bad'), undefined, `${label}: nothing is stored`);
    }
    const waking = { ...WEB_THREAD, wake: { ...wake, webDestination: WEB } };
    await management.putOutbox({ ...RECEIPT, outboxId: 'receipt_wake', operationId: 'operation_wake', destination: waking });
    assert.deepEqual((await management.getOutboxForOperation('operation_wake'))?.destination, waking);
  } finally {
    management.close();
  }
});

test('a stored receipt this release refuses fails alone, and the receipts due with it are claimed', () => {
  const db = openStateDb(':memory:');
  try {
    const management = new ManagementStoreLogic(db);
    management.putOutbox({ ...RECEIPT, nextAttemptAt: 2 });
    const bad = (outboxId: string, destination: unknown) => db.run(
      `INSERT INTO management_receipt_outbox (
        outbox_id, operation_id, destination_json, receipt_json, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, 1, 1, 1)`,
      outboxId, outboxId, JSON.stringify(destination), JSON.stringify(RECEIPT.receipt),
    );
    bad('receipt_bad_1', { kind: 'thread', workspaceId: 'T1', channelId: 'D1', threadTs: '1793440000.000100', webDestination: WEB });
    bad('receipt_bad_2', {
      ...WEB_THREAD,
      wake: { agentId: 'agent_support', slackUserId: 'U1', note: 'The key is saved.', webDestination: { ...WEB, generation: 0 } },
    });

    const claimed = management.claimDueOutbox(10, 25, 60_000);
    assert.deepEqual(claimed.map(({ outboxId, status }) => [outboxId, status]), [['receipt_web_1', 'delivering']]);
    assert.deepEqual(
      db.all('SELECT outbox_id, status, failure_code, attempts FROM management_receipt_outbox ORDER BY outbox_id')
        .map((row) => [row.outbox_id, row.status, row.failure_code, row.attempts]),
      [
        ['receipt_bad_1', 'failed', 'unreadable_record', 0],
        ['receipt_bad_2', 'failed', 'unreadable_record', 0],
        ['receipt_web_1', 'delivering', null, 1],
      ],
    );
    assert.deepEqual(management.claimDueOutbox(120_000, 25, 180_000).map(({ outboxId }) => outboxId), ['receipt_web_1']);
  } finally {
    db.close();
  }
});

test('a presentation root with a mismatched destination is refused', () => {
  const db = openStateDb(':memory:');
  try {
    const presentations = new SlackRunPresentationStoreLogic(db);
    const create = (root: { channelId: string; webDestination?: WebConversationDestination }) => presentations.create({
      runId: `run_${root.channelId}`, turnJobId: `msg:${root.channelId}:1`, bindingId: 'binding_1',
      workBindingGeneration: 1, runFencingToken: 1,
      root: { workspaceId: 'T1', threadTs: '1793440000.000100', requesterUserId: 'U1', ...root },
    });
    assert.throws(() => create({ channelId: 'D1', webDestination: WEB }), /does not match its conversation kind/);
    assert.throws(() => create({ channelId: WEB_CHANNEL }), /does not match its conversation kind/);

    const web = create({ channelId: WEB_CHANNEL, webDestination: WEB });
    assert.deepEqual(presentations.get(web.runId)?.root.webDestination, WEB);
    const stored = JSON.parse(String(db.get(
      'SELECT presentation_json FROM slack_run_presentations WHERE run_id = ?', web.runId,
    )?.presentation_json)) as { root: { webDestination?: unknown } };
    delete stored.root.webDestination;
    db.run('UPDATE slack_run_presentations SET presentation_json = ? WHERE run_id = ?', JSON.stringify(stored), web.runId);
    assert.throws(() => presentations.get(web.runId), /does not match its conversation kind/, 'a stored row');
  } finally {
    db.close();
  }
});
