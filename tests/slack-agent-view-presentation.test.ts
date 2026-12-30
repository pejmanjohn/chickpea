import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ErrorCode, type WebClient } from '@slack/web-api';

import { openStateDb } from '../src/state/node-state-db.ts';
import {
  SlackAgentViewPresentation,
  deriveSlackThreadTitle,
  type SlackPresentationDeliveryObserver,
  type SlackPresentationStatePort,
} from '../src/slack/agent-view-presentation.ts';
import {
  SlackRunPresentationStoreLogic,
  type SlackPresentationMutation,
} from '../src/slack/run-presentations.ts';
import type { SlackPresentationFinalizationRecord } from '../src/slack/run-presentations.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { WebClientPresenter } from '../src/slack/web-client-presenter.ts';
import { slackClientMessageId } from '../src/slack/transport/message-id.ts';
import type { SlackArtifactReceipt } from '../src/slack/artifact-receipts.ts';
import type { SlackReadGate } from '../src/slack/read-budget.ts';
import { AnswerMarks } from '../src/slack/answer-marks.ts';
import type { HostReleaseRecord } from '../src/slack/host-release-relay.ts';

const HARNESS_START_MS = 1_785_700_100_000;

const ROOT = {
  workspaceId: 'T_AGENT_VIEW',
  channelId: 'D_AGENT_VIEW',
  threadTs: '1785700100.000100',
  requesterUserId: 'U_AGENT_VIEW',
};

function harness(input: {
  tasks?: string[];
  progressive?: boolean;
  native?: boolean;
  schemaVersion?: 1 | 2 | 3;
  singleMessageOnly?: true;
  failIntentMutation?: boolean;
  startStreamError?: unknown;
  stopStreamError?: unknown;
  updateError?: unknown;
  appendStreamError?: unknown;
  /** Runs while chat.startStream is in flight, e.g. a concurrent row writer. */
  duringStartStream?: () => void;
  duringStopStream?: () => void;
  /** Grants this many progressive appends, then reports an exhausted budget. */
  appendReservations?: number;
  deleteError?: unknown;
  failRetirementReceipt?: boolean;
  sessionError?: unknown;
  onNativeStarted?: () => Promise<void>;
  onStreamStarted?: () => void;
  cancelled?: () => boolean;
  attemptSignal?: AbortSignal;
  onAnswerTextStreamed?: () => void;
  onTaskCardStreamed?: () => void;
  readGate?: SlackReadGate;
  /** The workspace read budget a deployment serving many shares (SlackPresentationStatePort). */
  sharedSlackReads?: SlackPresentationStatePort['sharedSlackReads'];
  persona?: { name: string; avatarUrl: string; avatarRevision: number };
  owner?:
    | { kind: 'selected_agent'; persona: { name: string; avatarUrl: string; avatarRevision: number } }
    | { kind: 'agent_app'; agentName: string }
    | { kind: 'chickpea' };
  wait?: (milliseconds: number) => Promise<void>;
  /** Host answer release on, with this hold. */
  answerRelease?: { holdChars: number };
  onHostRelease?: (record: HostReleaseRecord) => void;
  root?: typeof ROOT;
} = {}) {
  // Slack stream timestamps below are seconds on this clock, so a stream's
  // age reads as it would in production.
  let clock = HARNESS_START_MS;
  const db = openStateDb(':memory:');
  const store = new SlackRunPresentationStoreLogic(db, () => clock);
  const runId = input.tasks ? 'run_native_plan' : 'run_progressive';
  const sharedInput = {
    runId,
    turnJobId: `turn_${runId}`,
    bindingId: 'binding_agent_view',
    workBindingGeneration: 1,
    runFencingToken: 0,
    root: input.root ?? ROOT,
    ...(input.tasks ? { taskLabels: input.tasks } : {}),
  };
  store.create(input.schemaVersion === 3
    ? {
        ...sharedInput,
        schemaVersion: 3,
        owner: input.owner ?? { kind: 'chickpea' },
        sessionGeneration: 1785700100000100,
        currentActivity: {
          kind: 'preparing',
          action: 'Preparing',
          object: 'your request',
          generation: 1785700100000100,
          sequence: 1,
          operation: { operationId: `activity_${runId}_1`, certainty: 'pending' },
        },
      }
    : {
        ...sharedInput,
        ...(input.schemaVersion ? { schemaVersion: input.schemaVersion } : {}),
        features: {
          progressiveStreaming: input.progressive ?? true,
          nativeTasks: input.native ?? false,
        },
        ...(input.persona ? { persona: input.persona } : {}),
      });
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const finalizationRecords: SlackPresentationFinalizationRecord[] = [];
  let threadReplies: Array<Record<string, unknown>> = [];
  let threadRepliesComplete = true;
  let stream = 0;
  let reservedAppends = 0;
  const client = {
    async apiCall(method: string, value: Record<string, unknown>) {
      calls.push({ method, input: value });
      if (input.sessionError) throw input.sessionError;
      return { ok: true };
    },
    assistant: {
      threads: {
        async setTitle(value: Record<string, unknown>) {
          calls.push({ method: 'assistant.threads.setTitle', input: value });
          return { ok: true };
        },
      },
    },
    chat: {
      async startStream(value: Record<string, unknown>) {
        calls.push({ method: 'chat.startStream', input: value });
        input.duringStartStream?.();
        if (input.startStreamError) throw input.startStreamError;
        stream += 1;
        return { ok: true, ts: `1785700100.00020${stream}` };
      },
      async appendStream(value: Record<string, unknown>) {
        calls.push({ method: 'chat.appendStream', input: value });
        if (input.appendStreamError) throw input.appendStreamError;
        return { ok: true };
      },
      async postMessage(value: Record<string, unknown>) {
        calls.push({ method: 'chat.postMessage', input: value });
        return { ok: true, ts: '1785700100.000950' };
      },
      async stopStream(value: Record<string, unknown>) {
        calls.push({ method: 'chat.stopStream', input: value });
        input.duringStopStream?.();
        if (input.stopStreamError) throw input.stopStreamError;
        return { ok: true };
      },
      async update(value: Record<string, unknown>) {
        calls.push({ method: 'chat.update', input: value });
        if (input.updateError) throw input.updateError;
        return { ok: true };
      },
      async delete(value: Record<string, unknown>) {
        calls.push({ method: 'chat.delete', input: value });
        if (input.deleteError) throw input.deleteError;
        return { ok: true };
      },
    },
    conversations: {
      async replies(value: Record<string, unknown>) {
        calls.push({ method: 'conversations.replies', input: value });
        return {
          ok: true,
          messages: structuredClone(threadReplies),
          has_more: !threadRepliesComplete,
        };
      },
    },
  } as unknown as WebClient;
  const state: SlackPresentationStatePort = {
    getRunPresentation: (id) => store.get(id),
    getLatestThreadSessionGeneration: (root) =>
      store.getLatestThreadSessionGeneration(root),
    transitionRunPresentation: (value) => {
      if (input.failIntentMutation && value.mutation.kind === 'progressive_intent_requested') {
        throw new Error('synthetic intent persistence failure');
      }
      if (input.failRetirementReceipt && value.mutation.kind === 'file_share_stream_retired') {
        throw new Error('synthetic retirement receipt persistence failure');
      }
      return store.transition(value);
    },
    reserveSlackAppend: (workspaceId) => {
      if (input.appendReservations !== undefined && reservedAppends >= input.appendReservations) {
        return { outcome: 'exhausted', retryAt: clock + 60_000, budgetVersion: 0 };
      }
      reservedAppends += 1;
      return store.reserveAppend(workspaceId);
    },
    applySlackAppendCooldown: (workspaceId, retryAfterMs) =>
      store.applyAppendCooldown(workspaceId, retryAfterMs),
    matchFlueObservation: (instanceId, submissionId) => ({
      turnJobId: `turn_${runId}`,
      instanceId,
      ...(submissionId ? { submissionId } : {}),
      generation: `turn_${runId}`,
      workCorrelation: {
        runId,
        runExecutionId: `execution_${runId}`,
        mode: 'observe',
      },
    }),
    ...(input.sharedSlackReads ? { sharedSlackReads: input.sharedSlackReads } : {}),
  };
  const marks = new AnswerMarks(input.answerRelease?.holdChars, () => clock);
  const presentation = new SlackAgentViewPresentation({
    ...(input.singleMessageOnly && { singleMessageOnly: true }),
    ...(input.answerRelease ? { answerMarks: marks } : {}),
    client,
    state,
    runId,
    runFencingToken: 0,
    footer: { agentName: 'Chickpea', agentId: 'agent_default' },
    minAppendIntervalMs: 750,
    now: () => clock,
    wait: input.wait ?? (async (milliseconds) => { clock += milliseconds; }),
    onFinalized: (record) => { finalizationRecords.push(structuredClone(record)); },
    ...(input.onNativeStarted ? { onNativeStarted: input.onNativeStarted } : {}),
    ...(input.onStreamStarted ? { onStreamStarted: input.onStreamStarted } : {}),
    ...(input.attemptSignal ? { attemptSignal: input.attemptSignal } : {}),
    ...(input.cancelled ? { cancelled: input.cancelled } : {}),
    ...(input.onAnswerTextStreamed ? { onAnswerTextStreamed: input.onAnswerTextStreamed } : {}),
    ...(input.onTaskCardStreamed ? { onTaskCardStreamed: input.onTaskCardStreamed } : {}),
    ...(input.readGate ? { readGate: input.readGate } : {}),
    ...(input.answerRelease ? { answerRelease: input.answerRelease } : {}),
    ...(input.onHostRelease ? { onHostRelease: input.onHostRelease } : {}),
  });
  return {
    db,
    store,
    runId,
    calls,
    client,
    finalizationRecords,
    presentation,
    presentationState: state,
    marks: () => marks.fields(at => at),
    advanceClock(milliseconds: number) { clock += milliseconds; },
    setThreadReplies(messages: Array<Record<string, unknown>>, complete = true) {
      threadReplies = structuredClone(messages);
      threadRepliesComplete = complete;
    },
  };
}

function observer(events: Array<Record<string, unknown>>): SlackPresentationDeliveryObserver {
  return {
    async before(input) {
      events.push({ phase: 'before', ...input });
      return 'delivery_attempt';
    },
    async after(input) {
      events.push({ phase: 'after', ...input });
    },
  };
}

async function prepareReceipt(
  h: ReturnType<typeof harness>,
  input: Parameters<SlackAgentViewPresentation['prepareReceipt']>[0],
) {
  await h.presentation.freezeProgressiveEligibility(input.eligibility);
  return h.presentation.prepareReceipt(input);
}

function applyPresentationMutation(
  h: ReturnType<typeof harness>,
  mutation: SlackPresentationMutation,
  runId = h.runId,
): void {
  const current = h.store.get(runId);
  assert.ok(current);
  const result = h.store.transition({
    runId: current.runId,
    workBindingGeneration: current.workBindingGeneration,
    runFencingToken: current.runFencingToken,
    expectedProjectionVersion: current.projectionVersion,
    expectedStreamState: current.stream.state,
    mutation,
  });
  assert.equal(result.outcome, 'applied');
}

function declareProgressiveIntent(
  relay: NonNullable<Awaited<ReturnType<typeof prepareReceipt>>>,
  input: { submissionId: string; messageId: string; firstBatch?: number },
): void {
  const first = input.firstBatch ?? 2;
  relay.onEvent({
    type: 'tool-input', conversationId: 'conversation', messageId: input.messageId,
    toolCallId: 'stream_call_1', toolName: 'stream_answer', input: {},
    position: { batch: first, index: 0 },
  });
  relay.onEvent({
    type: 'tool-output', conversationId: 'conversation', toolCallId: 'stream_call_1',
    output: 'Delivery preference noted. Continue with the answer.',
    position: { batch: first + 1, index: 0 },
  });
  void input.submissionId;
}

const STAGED_CHART: SlackArtifactReceipt = {
  schemaVersion: 1,
  fileId: 'F12345678',
  filename: 'bookings.png',
  kind: 'chart',
  byteLength: 100,
  stagedAt: 1_800_000_000_000,
  destination: {
    workspaceId: ROOT.workspaceId,
    agentId: 'agent_default',
    channelId: ROOT.channelId,
    threadTs: ROOT.threadTs,
  },
};

for (const mode of ['native', 'progressive'] as const) {
  test(`an existing ${mode} stream retires before one combined file terminal`, async () => {
    const h = harness({
      schemaVersion: 3,
      ...(mode === 'native' ? { tasks: ['Inspect bookings', 'Prepare chart'] } : {}),
    });
    try {
      if (mode === 'native') {
        const stored = h.store.get(h.runId)!;
        await h.presentation.transitionMilestone({ taskId: stored.plan!.tasks[0]!.id, to: 'in_progress' });
      }
      const relay = await prepareReceipt(h, {
        instanceId: 'instance_files',
        receipt: { submissionId: 'submission_files', acceptedAt: 'now', uid: 'uid' },
        eligibility: mode === 'native'
          ? { allowed: false, reason: 'effect_capable' }
          : { allowed: true, reason: 'safe_early_release' },
      });
      if (mode === 'progressive') {
        assert.ok(relay);
        relay.onEvent({
          type: 'message-started', conversationId: 'conversation', submissionId: 'submission_files',
          messageId: 'message_files', position: { batch: 1, index: 0 },
        });
        declareProgressiveIntent(relay, { submissionId: 'submission_files', messageId: 'message_files' });
        relay.onEvent({
          type: 'message-delta', conversationId: 'conversation', messageId: 'message_files',
          kind: 'text', delta: 'Preparing the chart.', position: { batch: 4, index: 0 },
        });
        await relay.closeAndDrain();
      }
      const prior = h.store.get(h.runId)!;
      assert.equal(prior.stream.state, 'streaming');
      assert.ok(prior.stream.messageTs);
      const initialCallCount = h.calls.length;
      const events: Array<Record<string, unknown>> = [];
      const result = await h.presentation.finalize(
        'Here is the bookings chart.', 'markdown', 'complete', observer(events), undefined, [STAGED_CHART],
      );
      assert.equal(result.handled, false);
      assert.equal(result.fallbackPresentation, true);
      assert.deepEqual(h.calls.slice(initialCallCount), [
        { method: 'chat.stopStream', input: { channel: ROOT.channelId, ts: prior.stream.messageTs } },
        { method: 'chat.delete', input: { channel: ROOT.channelId, ts: prior.stream.messageTs } },
      ]);
      assert.deepEqual(events, [], 'interim cleanup must not acknowledge canonical delivery');
      const ready = h.store.get(h.runId)!;
      assert.equal(ready.stream.state, 'fallback');
      assert.equal(ready.stream.messageTs, undefined);
      assert.equal(ready.stream.priorStreamMessageTs, undefined);
      assert.equal(ready.schemaVersion === 3 && ready.terminalDelivery.state === 'intended'
        ? ready.terminalDelivery.operation.certainty : undefined, 'pending');

      // The presenter's completion receipt, not the retired stream, owns final delivery.
      await h.presentation.markFallbackDelivered('1785700100.000999');
      await h.presentation.markCanonicalFinalized();
      const final = h.store.get(h.runId)!;
      assert.equal(final.stream.state, 'finalized');
      assert.equal(final.stream.messageTs, '1785700100.000999');
    } finally { h.db.close(); }
  });
}

for (const interruption of ['stop', 'delete', 'receipt'] as const) {
  test(`file stream retirement resumes after an interrupted ${interruption} without delivering early`, async () => {
    const controls: Parameters<typeof harness>[0] = {
      schemaVersion: 3,
      ...(interruption === 'stop' ? { stopStreamError: new Error('synthetic connection lost') } : {}),
      ...(interruption === 'delete' ? { deleteError: new Error('synthetic connection lost') } : {}),
      ...(interruption === 'receipt' ? { failRetirementReceipt: true } : {}),
    };
    const h = harness(controls);
    try {
      applyPresentationMutation(h, { kind: 'stream_start_intent' });
      applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000288',
        flue: { instanceId: 'instance_cleanup', submissionId: 'submission_cleanup' } });
      const events: Array<Record<string, unknown>> = [];
      await assert.rejects(h.presentation.finalize(
        'Here is the chart.', 'markdown', 'complete', observer(events), undefined, [STAGED_CHART],
      ), /synthetic/);
      const interrupted = h.store.get(h.runId)!;
      assert.equal(interrupted.stream.state, 'fallback');
      assert.equal(interrupted.stream.priorStreamMessageTs, '1785700100.000288');
      assert.equal(interrupted.stream.messageTs, undefined);
      assert.equal(interrupted.schemaVersion === 3 ? interrupted.terminalDelivery.state : undefined, 'none');
      assert.deepEqual(events, []);

      controls.stopStreamError = { code: ErrorCode.PlatformError, data: { error: 'message_not_found' } };
      controls.deleteError = { code: ErrorCode.PlatformError, data: { error: 'message_not_found' } };
      controls.failRetirementReceipt = false;
      const replay = new SlackAgentViewPresentation({
        client: h.client, state: h.presentationState, runId: h.runId, runFencingToken: 0,
        footer: { agentName: 'Chickpea', agentId: 'agent_default' },
      });
      assert.equal(await replay.prepareDeferredTerminalDelivery('answer'), true);
      assert.deepEqual(h.calls.slice(-2), [
        { method: 'chat.stopStream', input: { channel: ROOT.channelId, ts: '1785700100.000288' } },
        { method: 'chat.delete', input: { channel: ROOT.channelId, ts: '1785700100.000288' } },
      ]);
      assert.equal(h.store.get(h.runId)?.stream.priorStreamMessageTs, undefined);
      assert.deepEqual(events, [], 'replay cleanup still cannot settle Work');
    } finally { h.db.close(); }
  });
}

test('file retirement accepts an already-stopped stream but retains explicit cleanup failures', async () => {
  const controls = {
    schemaVersion: 3 as const,
    stopStreamError: { code: ErrorCode.PlatformError, data: { error: 'message_not_in_streaming_state' } },
    deleteError: { code: ErrorCode.PlatformError, data: { error: 'missing_scope' } } as unknown,
  };
  const h = harness(controls);
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000288',
      flue: { instanceId: 'instance_cleanup', submissionId: 'submission_cleanup' } });
    await assert.rejects(h.presentation.finalize(
      'Here is the chart.', 'markdown', 'complete', observer([]), undefined, [STAGED_CHART],
    ));
    assert.equal(h.store.get(h.runId)?.stream.priorStreamMessageTs, '1785700100.000288');
    controls.deleteError = undefined;
    const result = await h.presentation.finalize(
      'Here is the chart.', 'markdown', 'complete', observer([]), undefined, [STAGED_CHART],
    );
    assert.equal(result.handled, false);
    assert.equal(h.store.get(h.runId)?.stream.priorStreamMessageTs, undefined);
  } finally { h.db.close(); }
});

for (const boundary of ['starting', 'unknown', 'pending_terminal', 'finalizing', 'finalized'] as const) {
  test(`file retirement preserves the ${boundary} presentation boundary`, async () => {
    const h = harness({ schemaVersion: 3 });
    try {
      applyPresentationMutation(h, { kind: 'stream_start_intent' });
      if (boundary !== 'starting') {
        applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000288',
          flue: { instanceId: 'instance_boundary', submissionId: 'submission_boundary' } });
      }
      if (boundary === 'unknown') {
        applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
      }
      if (boundary === 'pending_terminal' || boundary === 'finalizing' || boundary === 'finalized') {
        applyPresentationMutation(h, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_boundary', result: 'answer' });
      }
      if (boundary === 'finalizing' || boundary === 'finalized') {
        applyPresentationMutation(h, { kind: 'close_stream', outcome: 'terminal_only' });
        applyPresentationMutation(h, { kind: 'mark_finalizing' });
      }
      if (boundary === 'finalized') {
        applyPresentationMutation(h, { kind: 'mark_artifact_delivered', outcome: 'terminal_only' });
        await h.presentation.recordTerminalDeliveryReceipt('acknowledged');
        applyPresentationMutation(h, { kind: 'mark_finalized' });
      }
      const before = h.store.get(h.runId);
      const deliver = () => h.presentation.finalize(
        'Here is the chart.', 'markdown', 'complete', observer([]), undefined, [STAGED_CHART],
      );
      if (boundary === 'finalized') assert.equal((await deliver()).handled, true);
      else await assert.rejects(deliver);
      assert.deepEqual(h.calls, []);
      assert.deepEqual(h.store.get(h.runId), before);
    } finally { h.db.close(); }
  });
}

test('file retirement must acquire the current presentation fence before touching Slack', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000288',
      flue: { instanceId: 'instance_fence', submissionId: 'submission_fence' } });
    const original = h.presentationState.transitionRunPresentation;
    h.presentationState.transitionRunPresentation = (input) => {
      if (input.mutation.kind === 'retire_stream_for_file_share') return { outcome: 'stale' };
      return original(input);
    };
    await assert.rejects(h.presentation.finalize(
      'Here is the chart.', 'markdown', 'complete', observer([]), undefined, [STAGED_CHART],
    ));
    assert.deepEqual(h.calls, []);
    assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
  } finally { h.db.close(); }
});

const LONG_TRIAGE_ANSWER = [
  '**GMAT Data Sufficiency drill has an incorrect answer key and a misleading explanation**',
  '',
  ...Array.from({ length: 30 }, (_, index) =>
    `${index + 1}. **Finding ${index + 1}.** The drill's stored answer disagrees with the ` +
    'worked solution, and the explanation cites a statement that the question never gives. ' +
    'Learners who chose the correct option were marked wrong.'),
].join('\n');

async function streamFirstChunkThenDegrade(h: ReturnType<typeof harness>, answer: string) {
  const relay = await prepareReceipt(h, {
    instanceId: 'instance_degraded',
    receipt: { submissionId: 'submission_degraded', acceptedAt: 'now', uid: 'uid' },
    eligibility: { allowed: true, reason: 'safe_early_release' },
  });
  assert.ok(relay);
  relay.onEvent({
    type: 'message-started', conversationId: 'conversation',
    submissionId: 'submission_degraded', messageId: 'message_degraded',
    position: { batch: 1, index: 0 },
  });
  declareProgressiveIntent(relay, {
    submissionId: 'submission_degraded',
    messageId: 'message_degraded',
  });
  const firstBreak = answer.indexOf('\n\n') + 2;
  relay.onEvent({
    type: 'message-delta', conversationId: 'conversation', messageId: 'message_degraded',
    kind: 'text', delta: answer.slice(0, firstBreak), position: { batch: 4, index: 0 },
  });
  // Let the first chunk open the stream before the rest of the answer arrives.
  for (let turn = 0; turn < 100 && h.store.get(h.runId)?.stream.state !== 'streaming'; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
  relay.onEvent({
    type: 'message-delta', conversationId: 'conversation', messageId: 'message_degraded',
    kind: 'text', delta: answer.slice(firstBreak), position: { batch: 5, index: 0 },
  });
  relay.onEvent({
    type: 'message-completed', conversationId: 'conversation', messageId: 'message_degraded',
    position: { batch: 6, index: 0 },
  });
  await relay.closeAndDrain();
}

test('a close ends the append pace wait; the terminal carries the text that was waiting', async () => {
  let release: (() => void) | undefined;
  const h = harness({
    schemaVersion: 3,
    wait: () => new Promise<void>((resolve) => { release = resolve; }),
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_pace',
      receipt: { submissionId: 'submission_pace', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_pace', messageId: 'message_pace',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, { submissionId: 'submission_pace', messageId: 'message_pace' });
    const first = 'First paragraph.\n\n';
    const second = 'Second paragraph.\n\n';
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_pace',
      kind: 'text', delta: first, position: { batch: 4, index: 0 },
    });
    for (let turn = 0; turn < 100 && h.store.get(h.runId)?.stream.state !== 'streaming'; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_pace',
      kind: 'text', delta: second, position: { batch: 5, index: 0 },
    });
    for (let turn = 0; turn < 100 && !release; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(release, 'the second chunk waits for the append pace');
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation', messageId: 'message_pace',
      position: { batch: 6, index: 0 },
    });
    const outcome = await Promise.race([
      relay.closeAndDrain().then(() => 'drained'),
      new Promise<string>((resolve) => { setTimeout(() => resolve('still waiting'), 250); }),
    ]);
    assert.equal(outcome, 'drained', 'closeAndDrain waited out the append pace instead of ending it');
    assert.equal(h.calls.some((call) => call.method === 'chat.appendStream'), false);

    const events: Array<Record<string, unknown>> = [];
    await h.presentation.finalize(first + second, 'markdown', 'complete', observer(events));
    const writes = h.calls.filter((call) => call.method.startsWith('chat.'));
    assert.deepEqual(writes.map((call) => call.method), ['chat.startStream', 'chat.stopStream']);
    assert.ok(markdownChunkText(writes[1]!.input).includes(second.trimEnd()),
      'the stop carries the paragraph the pace wait was holding');
    assert.equal(markdownChunkText(writes[0]!.input) + markdownChunkText(writes[1]!.input), (first + second).trimEnd());
    await h.presentation.markCanonicalFinalized();
    assert.equal(h.store.get(h.runId)?.stream.state, 'finalized');
  } finally {
    release?.();
    h.db.close();
  }
});

function markdownChunkText(input: Record<string, unknown>): string {
  return ((input.chunks as Array<{ type: string; text?: string }> | undefined) ?? [])
    .filter((chunk) => chunk.type === 'markdown_text')
    .map((chunk) => chunk.text ?? '')
    .join('');
}

test('finalize delivers the whole unstreamed suffix once after early degradation', async () => {
  const h = harness({ schemaVersion: 3, appendReservations: 0 });
  try {
    await streamFirstChunkThenDegrade(h, LONG_TRIAGE_ANSWER);
    const streamed = h.store.get(h.runId)!;
    assert.equal(streamed.stream.state, 'streaming');
    assert.ok(streamed.stream.acknowledgedByteLength > 0);
    assert.equal(h.calls.some((call) => call.method === 'chat.appendStream'), false);

    const events: Array<Record<string, unknown>> = [];
    const result = await h.presentation.finalize(
      LONG_TRIAGE_ANSWER, 'markdown', 'complete', observer(events),
    );
    await h.presentation.markCanonicalFinalized();
    // A redelivered terminal must not write again.
    assert.deepEqual(
      await h.presentation.finalize(LONG_TRIAGE_ANSWER, 'markdown', 'complete', observer([])),
      result,
    );

    const writes = h.calls.filter((call) => call.method.startsWith('chat.'));
    assert.deepEqual(writes.map((call) => call.method), ['chat.startStream', 'chat.stopStream']);
    const [start, stop] = writes;
    // Slack rejects terminal chunks on a stream opened with markdown_text.
    assert.equal(start!.input.markdown_text, undefined);
    assert.equal(stop!.input.markdown_text, undefined);
    assert.equal(
      markdownChunkText(start!.input) + markdownChunkText(stop!.input),
      LONG_TRIAGE_ANSWER,
    );
    const blocks = stop!.input.blocks as Array<{ type: string }>;
    assert.deepEqual(blocks.map(({ type }) => type), ['context']);
    assert.deepEqual(events.map((event) => [event.phase, event.outcome]), [
      ['before', undefined],
      ['after', 'delivered'],
    ]);

    assert.equal(h.store.get(h.runId)?.stream.state, 'finalized');
    assert.equal(h.finalizationRecords.length, 1);
    const record = h.finalizationRecords[0]!;
    // The reader closed while the budget was spent: the terminal carried the
    // text without booking a slot, and the record counts the yielded append.
    assert.equal(record.degradation, 'none');
    assert.ok((record.appendBudget?.yielded ?? 0) >= 1);
    assert.equal(record.acceptedBytes, streamed.stream.acknowledgedByteLength);
    assert.equal(
      record.terminalSuffixBytes,
      Buffer.byteLength(LONG_TRIAGE_ANSWER) - streamed.stream.acknowledgedByteLength,
    );
    assert.equal(JSON.stringify(record).includes('GMAT'), false);
  } finally {
    h.db.close();
  }
});

test('a streamed answer withholds a partial broadcast mention and never sends a live one', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_broadcast',
      receipt: { submissionId: 'submission_broadcast', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_broadcast', messageId: 'message_broadcast',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, {
      submissionId: 'submission_broadcast',
      messageId: 'message_broadcast',
    });
    const delta = (text: string, batch: number) => relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_broadcast',
      kind: 'text', delta: text, position: { batch, index: 0 },
    });
    delta('Heads up <!he', 4);
    for (let turn = 0; turn < 100 && h.store.get(h.runId)?.stream.state !== 'streaming'; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
    const start = h.calls.find((call) => call.method === 'chat.startStream')!;
    assert.equal(markdownChunkText(start.input), 'Heads up');

    delta('re> and @ever', 5);
    delta('yone: done.', 6);
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation', messageId: 'message_broadcast',
      position: { batch: 7, index: 0 },
    });
    await relay.closeAndDrain();
    await h.presentation.finalize(
      'Heads up <!here> and @everyone: done.', 'markdown', 'complete', observer([]),
    );
    await h.presentation.markCanonicalFinalized();

    const streamed = h.calls.filter((call) =>
      ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(call.method));
    assert.equal(streamed.at(-1)?.method, 'chat.stopStream');
    for (const call of streamed) {
      assert.doesNotMatch(
        markdownChunkText(call.input),
        /<!|(?<![\p{L}\p{N}])@(?:here|channel|everyone)(?![\p{L}\p{N}])/iu,
      );
    }
    assert.equal(
      streamed.map((call) => markdownChunkText(call.input)).join(''),
      'Heads up @⁠here and @⁠everyone: done.',
    );
    assert.equal(h.store.get(h.runId)?.stream.state, 'finalized');
  } finally {
    h.db.close();
  }
});

test('ordinary eligible answers start once, append ordered suffixes, and stop once', async () => {
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'selected_agent', persona: {
      name: 'Support Triage',
      avatarUrl: 'https://chickpea.example/assets/agents/support/avatar/2',
      avatarRevision: 2,
    } },
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_progressive',
      receipt: { submissionId: 'submission_progressive', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_progressive', messageId: 'message_progressive',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, {
      submissionId: 'submission_progressive',
      messageId: 'message_progressive',
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_progressive',
      kind: 'text', delta: 'Hello', position: { batch: 4, index: 0 },
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_progressive',
      kind: 'text', delta: ' progressive world.', position: { batch: 5, index: 0 },
    });
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation', messageId: 'message_progressive',
      position: { batch: 6, index: 0 },
    });
    await relay.closeAndDrain();

    const events: Array<Record<string, unknown>> = [];
    assert.deepEqual(
      await h.presentation.finalize(
        'Hello progressive world.',
        'markdown',
        'complete',
        observer(events),
      ),
      { handled: true, messageTs: '1785700100.000201', text: 'Hello progressive world.', closes: true },
    );
    await h.presentation.markCanonicalFinalized();
    await h.presentation.markCanonicalFinalized();

    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1);
    assert.equal(
      h.calls.find((call) => call.method === 'chat.startStream')?.input.username,
      'Support Triage',
    );
    assert.equal(
      h.calls.find((call) => call.method === 'chat.startStream')?.input.icon_url,
      'https://chickpea.example/assets/agents/support/avatar/2',
    );
    assert.equal(
      Object.hasOwn(h.calls.find((call) => call.method === 'chat.startStream')!.input, 'is_stoppable'),
      false,
    );
    assert.ok(h.calls.filter((call) => call.method === 'chat.appendStream').length <= 1);
    assert.equal(h.calls.filter((call) => call.method === 'chat.stopStream').length, 1);
    // The last word streams with the stop, once nothing can follow it.
    const visible = h.calls
      .filter((call) => ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(call.method))
      .flatMap((call) => {
        // Slack fixes a stream's mode at start, so every write uses chunks.
        assert.equal(call.input.markdown_text, undefined);
        return (call.input.chunks as Array<{ type: string; text?: string }>)
          .filter((chunk) => chunk.type === 'markdown_text')
          .map((chunk) => chunk.text ?? '');
      })
      .join('');
    assert.equal(visible, 'Hello progressive world.');
    assert.equal(h.store.get(h.runId)?.stream.state, 'finalized');
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.equal(stored.progressiveIntent.status, 'requested');
    }
    assert.deepEqual(events.map((event) => [event.phase, event.outcome]), [
      ['before', undefined],
      ['after', 'delivered'],
    ]);
    assert.equal(h.finalizationRecords.length, 1);
    assert.equal(h.finalizationRecords[0]?.policyOutcome, 'requested_progressive');
    // `world.` could still grow, so it waited for the stop.
    assert.equal(h.finalizationRecords[0]?.acceptedBytes, 'Hello progressive'.length);
    assert.equal(JSON.stringify(h.finalizationRecords).includes('Hello progressive world.'), false);
  } finally {
    h.db.close();
  }
});

test('V3 native streams project the frozen selected owner and base-app Chickpea identity', async () => {
  const persona = {
    name: 'Frozen Support',
    avatarUrl: 'https://chickpea.example/assets/agents/frozen/avatar/7',
    avatarRevision: 7,
  };
  const selected = harness({
    schemaVersion: 3,
    owner: { kind: 'selected_agent', persona },
  });
  const chickpea = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    await selected.presentation.finalize('Selected answer.', 'markdown', 'complete', observer([]));
    await chickpea.presentation.finalize('Base app answer.', 'markdown', 'complete', observer([]));

    const selectedStart = selected.calls.find((call) => call.method === 'chat.startStream')?.input;
    assert.equal(selectedStart?.username, persona.name);
    assert.equal(selectedStart?.icon_url, persona.avatarUrl);

    const chickpeaStart = chickpea.calls.find((call) => call.method === 'chat.startStream')?.input;
    assert.equal(Object.hasOwn(chickpeaStart ?? {}, 'username'), false);
    assert.equal(Object.hasOwn(chickpeaStart ?? {}, 'icon_url'), false);
  } finally {
    selected.db.close();
    chickpea.db.close();
  }
});

test('V3 terminal delivery preserves a native data table before the footer', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    await h.presentation.finalize(
      'The queue is ready to explore.',
      'markdown',
      'complete',
      observer([]),
      {
        caption: 'Synthetic support queue',
        presentation: 'explore',
        columns: [{ header: 'Ticket' }, { header: 'Age', type: 'number' }],
        rows: Array.from({ length: 7 }, (_, index) => [`SUP-${index + 1}`, 12 - index]),
        pageSize: 2,
        rowHeaderIndex: 0,
      },
    );

    const stop = h.calls.find((call) => call.method === 'chat.stopStream')?.input;
    const blocks = stop?.blocks as Array<Record<string, unknown>>;
    assert.deepEqual(blocks.map(({ type }) => type), ['data_table', 'context']);
    assert.equal(blocks[0]?.caption, 'Synthetic support queue');
    assert.equal(blocks[0]?.page_size, 2);
    assert.equal(blocks[0]?.row_header_column_index, 0);
  } finally {
    h.db.close();
  }
});

test('effect-capable Work starts honest native tasks but emits no progressive answer text', async () => {
  const h = harness({
    tasks: ['Inspect the customer', 'Prepare the update'],
    progressive: true,
    native: true,
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_native',
      receipt: { submissionId: 'submission_native', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    assert.equal(relay, undefined);
    const start = h.calls.find((call) => call.method === 'chat.startStream');
    assert.equal(start?.input.task_display_mode, 'plan');
    assert.deepEqual(
      (start?.input.chunks as Array<{ type: string; status: string }>).map((chunk) => [
        chunk.type,
        chunk.status,
      ]),
      [['task_update', 'in_progress'], ['task_update', 'in_progress']],
    );
    assert.equal(start?.input.markdown_text, undefined);

    await h.presentation.finalize(
      'The customer is ready for review.',
      'markdown',
      'complete',
      observer([]),
    );
    const stop = h.calls.find((call) => call.method === 'chat.stopStream');
    const chunks = stop?.input.chunks as Array<{ type: string; text?: string; status?: string }>;
    assert.equal(chunks[0]?.text, 'The customer is ready for review.');
    assert.deepEqual(chunks.slice(1).map((chunk) => chunk.status), ['complete', 'complete']);
    assert.equal(h.calls.some((call) => call.method === 'chat.appendStream'), false);
  } finally {
    h.db.close();
  }
});

test('V3 milestones stay hidden until an authoritative transition and project one row at a time', async () => {
  const h = harness({
    schemaVersion: 3,
    tasks: ['Inspect the customer', 'Prepare the update', 'Publish the result'],
  });
  try {
    const receipt = {
      instanceId: 'instance_v3_milestones',
      receipt: { submissionId: 'submission_v3_milestones', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false as const, reason: 'effect_capable' as const },
    };
    assert.equal(await prepareReceipt(h, receipt), undefined);
    assert.equal(h.calls.some((call) => call.method === 'chat.startStream'), false);

    const persisted = h.store.get(h.runId);
    assert.equal(persisted?.schemaVersion, 3);
    if (persisted?.schemaVersion !== 3 || !persisted.plan) return;
    const [inspectId, updateId, publishId] = persisted.plan.tasks.map((task) => task.id);
    await h.presentation.transitionMilestone({ taskId: inspectId!, to: 'in_progress' });
    assert.equal(await h.presentation.prepareReceipt(receipt), undefined);

    const start = h.calls.find((call) => call.method === 'chat.startStream');
    const startedTasks = start?.input.chunks as Array<Record<string, unknown>>;
    assert.deepEqual(startedTasks.map((task) => [task.id, task.status]), [
      [inspectId, 'in_progress'],
      [updateId, 'pending'],
      [publishId, 'pending'],
    ]);

    await h.presentation.transitionMilestone({
      taskId: inspectId!, to: 'completed', detail: 'Completed: customer inspected.',
    });
    await h.presentation.transitionMilestone({ taskId: updateId!, to: 'in_progress' });
    await h.presentation.recordExecutionFailure('the update could not be prepared');

    const failed = h.store.get(h.runId);
    assert.equal(failed?.schemaVersion, 3);
    if (failed?.schemaVersion !== 3) return;
    assert.deepEqual(failed.plan?.tasks.map((task) => [task.outcome, task.detail]), [
      ['completed', 'Completed: customer inspected.'],
      ['failed', 'Failed: the update could not be prepared'],
      ['not_run', 'Not run: work stopped after the prior milestone failed.'],
    ]);
    const projected = h.calls.filter((call) => call.method === 'chat.appendStream').at(-1)
      ?.input.chunks as Array<Record<string, unknown>>;
    // Slack appends details on every update that carries them: the failure
    // update names only the rows it moved.
    assert.deepEqual(projected.map((task) => [task.id, task.details]), [
      [updateId, 'Failed: the update could not be prepared'],
      [publishId, 'Not run: work stopped after the prior milestone failed.'],
    ]);
    assert.deepEqual(detailsSent(h), [
      'Completed: customer inspected.',
      'Failed: the update could not be prepared',
      'Not run: work stopped after the prior milestone failed.',
    ]);
  } finally {
    h.db.close();
  }
});

const WORKSPACE_TARGET = { instanceId: 'instance_workspace', submissionId: 'submission_workspace' };

/**
 * An open Agent View stream started now on the harness clock, as a long turn
 * leaves it (an answer that began streaming before a long tool call).
 */
function openStream(h: ReturnType<typeof harness>, messageTs = '1785700100.000201'): void {
  applyPresentationMutation(h, { kind: 'stream_start_intent' });
  applyPresentationMutation(h, { kind: 'stream_started', messageTs, flue: WORKSPACE_TARGET });
}

/** Every task detail this run sent to Slack, in order: each must appear once. */
function detailsSent(h: { calls: Array<{ method: string; input: Record<string, unknown> }> }): unknown[] {
  return h.calls
    .filter((call) => ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(call.method))
    .flatMap((call) => ((call.input.chunks ?? []) as Array<Record<string, unknown>>)
      .filter((chunk) => chunk.type === 'task_update' && chunk.details !== undefined)
      .map((chunk) => chunk.details));
}

test('a durable artifact coordinate reconciles a crashed terminal receipt without another Slack write', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    let current = h.store.get(h.runId)!;
    const apply = (mutation: Parameters<typeof h.store.transition>[0]['mutation']) => {
      const result = h.store.transition({
        runId: current.runId,
        workBindingGeneration: current.workBindingGeneration,
        runFencingToken: current.runFencingToken,
        expectedProjectionVersion: current.projectionVersion,
        expectedStreamState: current.stream.state,
        mutation,
      });
      assert.equal(result.outcome, 'applied');
      if (result.outcome === 'applied') current = result.presentation;
    };
    apply({ kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_crash_boundary_1', result: 'answer' });
    apply({ kind: 'stream_start_intent' });
    apply({ kind: 'stream_started', messageTs: '1785700100.000299', flue: {
      instanceId: 'instance_crash_boundary', submissionId: 'submission_crash_boundary',
    } });
    apply({ kind: 'close_stream', outcome: 'terminal_only' });
    apply({ kind: 'mark_finalizing' });
    apply({ kind: 'mark_artifact_delivered', outcome: 'terminal_only' });
    assert.equal(h.calls.length, 0);

    const result = await h.presentation.finalize(
      'Already delivered.', 'markdown', 'complete', observer([]),
    );
    assert.equal(result.handled, true);
    assert.equal(h.calls.length, 0);
    const recovered = h.store.get(h.runId);
    assert.equal(recovered?.schemaVersion === 3 &&
      recovered.terminalDelivery.state === 'intended'
      ? recovered.terminalDelivery.operation.certainty
      : undefined, 'acknowledged');
  } finally {
    h.db.close();
  }
});

test('V3 supersedes a failed answer delivery with failure, but never pending, unknown, or acknowledged answer', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_answer_failed',
      result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_answer_failed',
      certainty: 'failed',
    });
    await h.presentation.finalize('The work failed.', 'markdown', 'error', observer([]));
    const superseded = h.store.get(h.runId);
    assert.equal(superseded?.schemaVersion, 3);
    if (superseded?.schemaVersion === 3 && superseded.terminalDelivery.state === 'intended') {
      assert.equal(superseded.terminalDelivery.result, 'failure');
      assert.equal(superseded.terminalDelivery.operation.certainty, 'acknowledged');
      assert.notEqual(superseded.terminalDelivery.operation.operationId, 'terminal_answer_failed');
    } else {
      assert.fail('the failed answer delivery was not superseded');
    }

    for (const certainty of ['pending', 'unknown', 'acknowledged'] as const) {
      const blocked = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
      try {
        applyPresentationMutation(blocked, {
          kind: 'record_terminal_delivery_intent',
          operationId: `terminal_answer_${certainty}`,
          result: 'answer',
        });
        if (certainty !== 'pending') {
          applyPresentationMutation(blocked, {
            kind: 'record_terminal_delivery_receipt',
            operationId: `terminal_answer_${certainty}`,
            certainty,
          });
        }
        await assert.rejects(
          blocked.presentation.finalize('The work failed.', 'markdown', 'error', observer([])),
          /requires reconciliation/,
        );
        const stored = blocked.store.get(blocked.runId);
        assert.equal(stored?.schemaVersion, 3);
        if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
          assert.equal(stored.terminalDelivery.result, 'answer');
          assert.equal(stored.terminalDelivery.operation.certainty, certainty);
        }
        assert.equal(blocked.calls.some((call) => call.method.startsWith('chat.')), false);
      } finally {
        blocked.db.close();
      }
    }
  } finally {
    h.db.close();
  }
});

test('V3 lets an answer supersede a failed failure delivery, but never pending, unknown, or acknowledged failure', async () => {
  // A retried attempt that has an answer after an earlier attempt's failure
  // notice never reached Slack delivers the answer, not a recovery notice.
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_failure_failed',
      result: 'failure',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_failure_failed',
      certainty: 'failed',
    });
    const result = await h.presentation.finalize('The answer.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, true);
    const superseded = h.store.get(h.runId);
    assert.equal(superseded?.schemaVersion, 3);
    if (superseded?.schemaVersion === 3 && superseded.terminalDelivery.state === 'intended') {
      assert.equal(superseded.terminalDelivery.result, 'answer');
      assert.equal(superseded.terminalDelivery.operation.certainty, 'acknowledged');
      assert.notEqual(superseded.terminalDelivery.operation.operationId, 'terminal_failure_failed');
    } else {
      assert.fail('the failed failure delivery was not superseded');
    }

    for (const certainty of ['pending', 'unknown', 'acknowledged'] as const) {
      const blocked = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
      try {
        applyPresentationMutation(blocked, {
          kind: 'record_terminal_delivery_intent',
          operationId: `terminal_failure_${certainty}`,
          result: 'failure',
        });
        if (certainty !== 'pending') {
          applyPresentationMutation(blocked, {
            kind: 'record_terminal_delivery_receipt',
            operationId: `terminal_failure_${certainty}`,
            certainty,
          });
        }
        await assert.rejects(
          blocked.presentation.finalize('The answer.', 'markdown', 'complete', observer([])),
          /requires reconciliation/,
        );
        const stored = blocked.store.get(blocked.runId);
        assert.equal(stored?.schemaVersion, 3);
        if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
          assert.equal(stored.terminalDelivery.result, 'failure');
          assert.equal(stored.terminalDelivery.operation.certainty, certainty);
        }
        assert.equal(blocked.calls.some((call) => call.method.startsWith('chat.')), false);
      } finally {
        blocked.db.close();
      }
    }
  } finally {
    h.db.close();
  }
});

test('a receipt read waits for the shared app\'s read budget and leaves the receipt unknown', async () => {
  const asked: string[] = [];
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'chickpea' },
    readGate: {
      gated: true,
      async reserve(method) { asked.push(method); return { ok: false, retryAt: 60_000 }; },
      async rateLimited() {},
    },
  });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
    }, 'message');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(prepared.operationId, 'unknown');
    h.setThreadReplies([{ ts: '1785700100.000355', client_msg_id: slackClientMessageId(prepared.operationId) }]);
    await h.presentation.reconcileActivityReceipts();
    assert.deepEqual(asked, ['conversations.replies']);
    assert.equal(h.calls.some((call) => call.method === 'conversations.replies'), false);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion === 3 && stored.currentActivity?.operation.certainty, 'unknown');
  } finally {
    h.db.close();
  }
});

test('a receipt read in a web conversation reserves no Slack read and settles from the conversation', async () => {
  const asked: string[] = [];
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'chickpea' },
    root: { ...ROOT, channelId: 'Dweb_abcdefghijklmnop' },
    readGate: {
      gated: true,
      async reserve(method) { asked.push(method); return { ok: false, retryAt: 60_000 }; },
      async rateLimited() {},
    },
  });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
    }, 'message');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(prepared.operationId, 'unknown');
    h.setThreadReplies([{ ts: '1785700100.000355', client_msg_id: slackClientMessageId(prepared.operationId) }]);
    await h.presentation.reconcileActivityReceipts();
    assert.deepEqual(asked, []);
    assert.equal(h.calls.filter((call) => call.method === 'conversations.replies').length, 1);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion === 3 && stored.currentActivity?.operation.certainty, 'acknowledged');
  } finally {
    h.db.close();
  }
});

test('a receipt read of a deployment serving many installations books from the workspace read budget', async () => {
  const booked: string[] = [];
  let reads = 1;
  const sharedSlackReads = {
    async reserveSlackRead(workspaceId: string, method: string) {
      booked.push(`${workspaceId}:${method}`);
      return reads-- > 0
        ? { outcome: 'reserved' as const, budgetVersion: 1 }
        : { outcome: 'exhausted' as const, retryAt: 60_000, budgetVersion: 1 };
    },
    async applySlackReadCooldown() { return { cooldownUntil: 0, budgetVersion: 1 }; },
  };
  for (const shared of [sharedSlackReads, undefined]) {
    const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' }, ...(shared ? { sharedSlackReads: shared } : {}) });
    try {
      const prepared = await h.presentation.beginActivity({
        kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
      }, 'message');
      assert.ok(prepared);
      await h.presentation.recordActivityReceipt(prepared.operationId, 'unknown');
      // An incomplete page leaves the receipt unknown, so a later pass reads again.
      h.setThreadReplies([], false);
      await h.presentation.reconcileActivityReceipts();
      await h.presentation.reconcileActivityReceipts();
      const replies = h.calls.filter((call) => call.method === 'conversations.replies').length;
      if (shared) {
        assert.deepEqual(booked, [`${ROOT.workspaceId}:conversations.replies`, `${ROOT.workspaceId}:conversations.replies`]);
        assert.equal(replies, 1, 'the second read waits for the workspace\'s next minute');
      } else {
        assert.equal(replies, 2, 'a customer\'s own app reads its receipts unpaced');
      }
    } finally {
      h.db.close();
    }
  }
});

test('V3 reconciles unknown activity posts and cleanup receipts without replaying incomplete reads', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
    }, 'message');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(prepared.operationId, 'unknown');
    h.setThreadReplies([{
      ts: '1785700100.000355',
      client_msg_id: slackClientMessageId(prepared.operationId),
    }]);
    await h.presentation.reconcileActivityReceipts();
    let stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion !== 3) return;
    assert.deepEqual(stored.currentActivity?.operation, {
      operationId: prepared.operationId, certainty: 'acknowledged',
    });
    assert.deepEqual(stored.activityProjection, {
      surface: 'message', state: 'visible', messageTs: '1785700100.000355',
    });

    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent', operationId: 'terminal_activity_cleanup', result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_activity_cleanup', certainty: 'acknowledged',
    });
    const cleanup = await h.presentation.prepareActivityCleanup();
    assert.equal(cleanup.kind, 'prepared');
    if (cleanup.kind !== 'prepared') return;
    await h.presentation.recordActivityCleanupReceipt(cleanup.operationId, 'unknown');
    h.setThreadReplies([{ ts: ROOT.threadTs }]);
    await h.presentation.reconcileActivityReceipts();
    stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.equal(stored.cleanup.state, 'required');
      assert.equal(stored.cleanup.state === 'required'
        ? stored.cleanup.operation.certainty
        : undefined, 'acknowledged');
      assert.equal(stored.activityProjection.state, 'cleared');
    }

    const incomplete = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
    try {
      const unproven = await incomplete.presentation.beginActivity({
        kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
      }, 'message');
      assert.ok(unproven);
      await incomplete.presentation.recordActivityReceipt(unproven.operationId, 'unknown');
      incomplete.setThreadReplies([], false);
      await incomplete.presentation.reconcileActivityReceipts();
      const unresolved = incomplete.store.get(incomplete.runId);
      assert.equal(
        unresolved?.schemaVersion === 3
          ? unresolved.currentActivity?.operation.certainty
          : undefined,
        'unknown',
      );
      assert.equal(await incomplete.presentation.beginActivity({
        kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
      }, 'message'), undefined);
      incomplete.setThreadReplies([], true);
      await incomplete.presentation.reconcileActivityReceipts();
      const absent = incomplete.store.get(incomplete.runId);
      assert.equal(absent?.schemaVersion, 3);
      if (absent?.schemaVersion === 3) {
        assert.equal(absent.currentActivity?.operation.certainty, 'failed');
      }
    } finally {
      incomplete.db.close();
    }

    const stillVisible = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
    try {
      const visible = await stillVisible.presentation.beginActivity({
        kind: 'reading', action: 'Reading', object: 'the request', text: 'Reading the request',
      }, 'message');
      assert.ok(visible);
      await stillVisible.presentation.recordActivityReceipt(
        visible.operationId,
        'acknowledged',
        '1785700100.000356',
      );
      applyPresentationMutation(stillVisible, {
        kind: 'record_terminal_delivery_intent',
        operationId: 'terminal_cleanup_visible', result: 'answer',
      });
      applyPresentationMutation(stillVisible, {
        kind: 'record_terminal_delivery_receipt',
        operationId: 'terminal_cleanup_visible', certainty: 'acknowledged',
      });
      const cleanup = await stillVisible.presentation.prepareActivityCleanup();
      assert.equal(cleanup.kind, 'prepared');
      if (cleanup.kind !== 'prepared') return;
      await stillVisible.presentation.recordActivityCleanupReceipt(cleanup.operationId, 'unknown');
      stillVisible.setThreadReplies([{ ts: '1785700100.000356' }]);
      await stillVisible.presentation.reconcileActivityReceipts();
      const cleanupFailed = stillVisible.store.get(stillVisible.runId);
      assert.equal(cleanupFailed?.schemaVersion, 3);
      if (cleanupFailed?.schemaVersion === 3 && cleanupFailed.cleanup.state === 'required') {
        assert.equal(cleanupFailed.cleanup.operation.certainty, 'failed');
        assert.equal(cleanupFailed.activityProjection.state, 'visible');
      }
    } finally {
      stillVisible.db.close();
    }
  } finally {
    h.db.close();
  }
});

test('a newer durable thread generation fences stale native activity across isolates', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    h.store.create({
      schemaVersion: 3,
      runId: 'run_newer_thread_generation',
      turnJobId: 'turn_newer_thread_generation',
      bindingId: 'binding_newer_thread_generation',
      workBindingGeneration: 1,
      runFencingToken: 0,
      root: ROOT,
      owner: { kind: 'chickpea' },
      sessionGeneration: 1785700100000200,
      currentActivity: {
        kind: 'preparing',
        action: 'Preparing',
        object: 'your request',
        generation: 1785700100000200,
        sequence: 1,
        operation: {
          operationId: 'activity_run_newer_thread_generation_1',
          certainty: 'pending',
        },
      },
    });
    applyPresentationMutation(h, {
      kind: 'set_agent_session_desired',
      desired: 'processing',
      operationId: 'session_newer_thread_generation_1',
    }, 'run_newer_thread_generation');

    assert.equal(await h.presentation.beginActivity({
      kind: 'checking',
      action: 'Checking',
      object: 'Gmail',
      text: 'Checking Gmail…',
    }, 'assistant_status'), undefined);
    const old = h.store.get(h.runId);
    assert.equal(old?.schemaVersion, 3);
    if (old?.schemaVersion === 3) {
      assert.deepEqual(old.activityProjection, { surface: 'unselected', state: 'absent' });
      assert.equal(old.currentActivity?.operation.certainty, 'pending');
    }
  } finally {
    h.db.close();
  }
});

test('a native rejection latches the durable projection unavailable across presenters', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'preparing',
      action: 'Preparing',
      object: 'your request',
      family: 'unknown',
      phase: 'thinking',
      text: 'Preparing your request…',
    }, 'assistant_status');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(
      prepared.operationId,
      'failed',
      undefined,
      true,
    );

    const replacement = new SlackAgentViewPresentation({
      client: {} as WebClient,
      state: h.presentationState,
      runId: h.runId,
      runFencingToken: 0,
      footer: { agentName: 'Chickpea', agentId: 'agent_chickpea' },
    });
    assert.equal(await replacement.beginActivity({
      kind: 'checking',
      action: 'Checking',
      object: 'Gmail',
      family: 'managed_connector',
      phase: 'working',
      text: 'Checking Gmail…',
    }, 'assistant_status'), undefined);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.deepEqual(stored.activityProjection, {
        surface: 'assistant_status', state: 'unavailable',
      });
    }
  } finally {
    h.db.close();
  }
});

test('an ambiguous native write remains eligible for terminal clear', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'preparing', action: 'Preparing', object: 'your request',
      text: 'Preparing your request…',
    }, 'assistant_status');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(
      prepared.operationId,
      'unknown',
      undefined,
      true,
    );
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_ambiguous_native',
      result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_ambiguous_native',
      certainty: 'acknowledged',
    });

    const cleanup = await h.presentation.prepareActivityCleanup();
    assert.equal(cleanup.kind, 'prepared');
    if (cleanup.kind === 'prepared') {
      assert.deepEqual(cleanup.projection, {
        surface: 'assistant_status', state: 'unavailable',
      });
    }
  } finally {
    h.db.close();
  }
});

test('a rehydrated refresh must match the acknowledged current native fact', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const initial = {
      kind: 'preparing' as const,
      action: 'Preparing',
      object: 'your request',
      family: 'unknown' as const,
      phase: 'working' as const,
      text: 'Preparing your request…',
    };
    const prepared = await h.presentation.beginActivity(initial, 'assistant_status');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(prepared.operationId, 'acknowledged');

    assert.deepEqual(await h.presentation.prepareActivityRefresh(initial), {
      operationId: prepared.operationId,
      surface: 'assistant_status',
    });
    assert.equal(await h.presentation.prepareActivityRefresh({
      ...initial,
      text: 'Checking Gmail…',
    }), undefined);
  } finally {
    h.db.close();
  }
});

test('terminal cleanup is fenced when a newer durable generation owns the thread', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const prepared = await h.presentation.beginActivity({
      kind: 'preparing', action: 'Preparing', object: 'your request',
      text: 'Preparing your request…',
    }, 'assistant_status');
    assert.ok(prepared);
    await h.presentation.recordActivityReceipt(prepared.operationId, 'acknowledged');
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_old_generation',
      result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_old_generation',
      certainty: 'acknowledged',
    });
    h.store.create({
      schemaVersion: 3,
      runId: 'run_cleanup_newer_generation',
      turnJobId: 'turn_cleanup_newer_generation',
      bindingId: 'binding_cleanup_newer_generation',
      workBindingGeneration: 1,
      runFencingToken: 0,
      root: ROOT,
      owner: { kind: 'chickpea' },
      sessionGeneration: 1785700100000200,
    });
    applyPresentationMutation(h, {
      kind: 'set_agent_session_desired',
      desired: 'processing',
      operationId: 'session_cleanup_newer_generation_1',
    }, 'run_cleanup_newer_generation');

    assert.deepEqual(await h.presentation.prepareActivityCleanup(), { kind: 'fenced' });
  } finally {
    h.db.close();
  }
});

test('V3 keeps one native processing status active until an acknowledged terminal reply', async () => {
  const persona = {
    name: 'Sprout',
    avatarUrl: 'https://chickpea.example/assets/agents/sprout/avatar/4',
    avatarRevision: 4,
  };
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'selected_agent', persona },
  });
  try {
    assert.equal(await h.presentation.beginAgentSessionProcessing(), true);
    assert.equal(await h.presentation.beginAgentSessionProcessing(), true);
    assert.deepEqual(h.calls.filter(({ method }) => method === 'agents.sessions.setStatus'), [{
      method: 'agents.sessions.setStatus',
      input: {
        channel_id: ROOT.channelId,
        thread_ts: ROOT.threadTs,
        status: 'processing',
        initiator_user_id: ROOT.requesterUserId,
        username: persona.name,
        icon_url: persona.avatarUrl,
      },
    }]);

    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent', operationId: 'terminal_session_answer', result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_session_answer', certainty: 'acknowledged',
    });
    await h.presentation.settleAgentSession('answer');
    assert.deepEqual(
      h.calls.filter(({ method }) => method === 'agents.sessions.setStatus')
        .map(({ input }) => input.status),
      ['processing', 'active'],
    );
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.equal(stored.agentSession.desired, 'active');
      assert.equal(stored.agentSession.acknowledged, 'active');
      assert.equal(stored.agentSession.operation?.certainty, 'acknowledged');
    }
  } finally {
    h.db.close();
  }
});

test('KTD6: a native processing keepalive is transport-only, keeps the owner persona, and stops once settled', async () => {
  const persona = {
    name: 'Sprout',
    avatarUrl: 'https://chickpea.example/assets/agents/sprout/avatar/4',
    avatarRevision: 4,
  };
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'selected_agent', persona },
  });
  try {
    assert.equal(await h.presentation.reassertNativeProcessing(), false, 'nothing to keep before a start');
    assert.equal(await h.presentation.beginAgentSessionProcessing(), true);
    const started = h.store.get(h.runId);
    // The keepalive, twice across a long quiet stretch.
    assert.equal(await h.presentation.reassertNativeProcessing(), true);
    assert.equal(await h.presentation.reassertNativeProcessing(), true);
    const sessionCalls = h.calls.filter(({ method }) => method === 'agents.sessions.setStatus');
    assert.equal(sessionCalls.length, 3);
    for (const call of sessionCalls) {
      assert.deepEqual(call.input, {
        channel_id: ROOT.channelId,
        thread_ts: ROOT.threadTs,
        status: 'processing',
        initiator_user_id: ROOT.requesterUserId,
        username: persona.name,
        icon_url: persona.avatarUrl,
      });
    }
    assert.deepEqual(h.store.get(h.runId), started, 'no durable receipt: the session was already processing');

    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_intent', operationId: 'terminal_keepalive_answer', result: 'answer',
    });
    applyPresentationMutation(h, {
      kind: 'record_terminal_delivery_receipt',
      operationId: 'terminal_keepalive_answer', certainty: 'acknowledged',
    });
    await h.presentation.settleAgentSession('answer');
    const settled = h.calls.length;
    assert.equal(await h.presentation.reassertNativeProcessing(), false);
    assert.equal(h.calls.length, settled, 'a settled session is never kept processing');
  } finally {
    h.db.close();
  }
});

test('V3 quarantines an unknown native processing receipt instead of blindly retrying', async () => {
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'chickpea' },
    sessionError: Object.assign(new Error('timeout'), { code: ErrorCode.RequestError }),
  });
  try {
    assert.equal(await h.presentation.beginAgentSessionProcessing(), false);
    assert.equal(await h.presentation.beginAgentSessionProcessing(), false);
    assert.equal(
      h.calls.filter(({ method }) => method === 'agents.sessions.setStatus').length,
      1,
    );
    const stored = h.store.get(h.runId);
    assert.equal(
      stored?.schemaVersion === 3 ? stored.agentSession.operation?.certainty : undefined,
      'unknown',
    );
  } finally {
    h.db.close();
  }
});

test('V3 marks a permanently unsupported native processing surface unavailable', async () => {
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'chickpea' },
    sessionError: new SlackTransportError('agents.sessions.setStatus', 'gateway_http_403', {
      retryable: false,
      effectOutcome: 'failed',
    }),
  });
  try {
    assert.equal(await h.presentation.beginAgentSessionProcessing(), false);
    const stored = h.store.get(h.runId);
    assert.equal(
      stored?.schemaVersion === 3 ? stored.agentSession.disposition : undefined,
      'unavailable',
    );
  } finally {
    h.db.close();
  }
});

// Defect caught: Slack refusing an Agent app's own bot the session start left no trace, so a Stop control that never
// showed could not be told from one Slack never offered.
test("a refused native processing start logs the method, the run's owner and Slack's code, once", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...values: unknown[]) => { warnings.push(values.join(' ')); });
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'agent_app', agentName: 'Support' },
    sessionError: { code: ErrorCode.PlatformError, data: { error: 'not_allowed_token_type' } },
  });
  try {
    assert.equal(await h.presentation.beginAgentSessionProcessing(), false);
    assert.equal(await h.presentation.beginAgentSessionProcessing(), false);
    assert.deepEqual(warnings, [
      '[chickpea] Slack agents.sessions.setStatus processing failed for agent_app: not_allowed_token_type',
    ]);
  } finally {
    h.db.close();
  }
});

test('new V2 work falls back cleanly when Slack rejects its native task stream', async () => {
  const h = harness({
    tasks: ['Inspect the customer'],
    startStreamError: { code: ErrorCode.PlatformError, data: { error: 'invalid_blocks' } },
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_native_rejected',
      receipt: { submissionId: 'submission_native_rejected', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    assert.equal(relay, undefined);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 2);
    assert.equal(stored?.stream.state, 'fallback');
    const fallback = await h.presentation.finalize(
      'The checklist fallback remains authoritative.',
      'markdown',
      'complete',
      observer([]),
    );
    // The fresh post carries the Run's own idempotency key.
    assert.deepEqual({ ...fallback, operationId: undefined },
      { handled: false, fallbackPresentation: true, operationId: undefined });
    assert.match(String((fallback as { operationId?: string }).operationId), /^terminal_[0-9a-f]{24}$/);
    assert.deepEqual(
      h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method),
      ['chat.startStream'],
    );
  } finally {
    h.db.close();
  }
});

test('new V2 work falls back when the gateway confirms its native task stream was rejected', async () => {
  const gatewayRejection = new SlackTransportError('chat.startStream', 'gateway_rejected', {
    effectOutcome: 'failed',
  });
  const h = harness({
    tasks: ['Inspect the customer'],
    native: true,
    startStreamError: gatewayRejection,
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_native_gateway_rejected',
      receipt: {
        submissionId: 'submission_native_gateway_rejected', acceptedAt: 'now', uid: 'uid',
      },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    assert.equal(relay, undefined);
    assert.equal(h.store.get(h.runId)?.stream.state, 'fallback');
    const fallback = await h.presentation.finalize(
      'The ordinary Slack reply remains available.',
      'markdown',
      'complete',
      observer([]),
    );
    assert.deepEqual({ ...fallback, operationId: undefined },
      { handled: false, fallbackPresentation: true, operationId: undefined });
    assert.match(String((fallback as { operationId?: string }).operationId), /^terminal_[0-9a-f]{24}$/);
  } finally {
    h.db.close();
  }
});

test('native task start logs only the safe Slack transport code when acceptance is unknown', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...values: unknown[]) => {
    warnings.push(values.map(String).join(' '));
  });
  const h = harness({
    tasks: ['Inspect the customer'],
    native: true,
    startStreamError: {
      code: ErrorCode.RequestError,
      message: 'secret-shaped transport diagnostic',
    },
  });
  try {
    await assert.rejects(prepareReceipt(h, {
      instanceId: 'instance_native_start_unknown',
      receipt: {
        submissionId: 'submission_native_start_unknown', acceptedAt: 'now', uid: 'uid',
      },
      eligibility: { allowed: false, reason: 'effect_capable' },
    }));
    assert.deepEqual(warnings, [
      '[chickpea] Slack Agent View native stream start unknown: slack_webapi_request_error',
    ]);
    assert.equal(h.store.get(h.runId)?.stream.state, 'unknown');
  } finally {
    h.db.close();
  }
});

test('native finalization logs only the safe Slack rejection code', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...values: unknown[]) => {
    warnings.push(values.map(String).join(' '));
  });
  const h = harness({
    tasks: ['Inspect the customer'],
    native: true,
    stopStreamError: {
      code: ErrorCode.PlatformError,
      data: {
        error: 'invalid_chunks',
        response_metadata: { messages: ['[ERROR] secret-shaped diagnostic'] },
      },
    },
  });
  try {
    await prepareReceipt(h, {
      instanceId: 'instance_native_finalize_rejected',
      receipt: {
        submissionId: 'submission_native_finalize_rejected', acceptedAt: 'now', uid: 'uid',
      },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });

    await assert.rejects(h.presentation.finalize(
      'The customer is ready for review.',
      'markdown',
      'complete',
      observer([]),
    ));
    assert.deepEqual(warnings, [
      '[chickpea] Slack Agent View stream finalization failed: invalid_chunks',
    ]);
  } finally {
    h.db.close();
  }
});

test('a late-attached plan opens a native task card and supersedes the interim checklist', async () => {
  const cleanups: string[] = [];
  // A late-classified mention is frozen WITHOUT tasks but WITH native tasks on.
  const h = harness({
    native: true,
    onNativeStarted: async () => { cleanups.push('deleted'); },
  });
  try {
    // No plan yet: nothing to open.
    assert.equal(h.store.get(h.runId)?.plan, undefined);

    await h.presentation.adoptLatePlan(['Mention result artifact']);
    const withPlan = h.store.get(h.runId);
    assert.equal(withPlan?.plan?.displayMode, 'timeline');
    assert.deepEqual(
      withPlan?.plan?.tasks.map((task) => task.status),
      ['pending'],
    );

    await prepareReceipt(h, {
      instanceId: 'instance_late_plan',
      receipt: { submissionId: 'submission_late_plan', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    const start = h.calls.find((call) => call.method === 'chat.startStream');
    assert.deepEqual(
      (start?.input.chunks as Array<{ type: string; status: string }>).map((chunk) => [
        chunk.type,
        chunk.status,
      ]),
      [['task_update', 'in_progress']],
    );
    // The native stream is proven started, so the interim checklist cleanup ran.
    assert.deepEqual(cleanups, ['deleted']);
    assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
  } finally {
    h.db.close();
  }
});

test('adoptLatePlan is a no-op without native tasks and never overwrites an existing plan', async () => {
  const off = harness({ schemaVersion: 1, native: false });
  try {
    await off.presentation.adoptLatePlan(['Mention result artifact']);
    assert.equal(off.store.get(off.runId)?.plan, undefined);
  } finally {
    off.db.close();
  }
  const withPlan = harness({ tasks: ['Ambient artifact'], native: true });
  try {
    await withPlan.presentation.adoptLatePlan(['Mention result artifact']);
    // The admission plan is preserved byte-for-byte; the late label is ignored.
    assert.deepEqual(
      withPlan.store.get(withPlan.runId)?.plan?.tasks.map((task) => task.title),
      ['Ambient artifact'],
    );
  } finally {
    withPlan.db.close();
  }
});

// Defect caught: a Clef-decided work turn's late labels attach a plan after
// the final began, or the refusal surfaces as a warning on every such turn.
test('adoptLatePlan is silent once a V3 terminal delivery began', async () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...values: unknown[]) => { warnings.push(values.map(String).join(' ')); };
  const h = harness({ schemaVersion: 3 });
  try {
    assert.equal(await h.presentation.prepareDeferredTerminalDelivery('answer'), true);
    assert.equal(h.store.get(h.runId)?.stream.state, 'absent');
    await h.presentation.adoptLatePlan(['Release summary', 'Notable changes']);
    assert.equal(h.store.get(h.runId)?.plan, undefined);
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = warn;
    h.db.close();
  }
  const open = harness({ schemaVersion: 3 });
  try {
    await open.presentation.adoptLatePlan(['Release summary', 'Notable changes']);
    assert.deepEqual(
      open.store.get(open.runId)?.plan?.tasks.map((task) => task.title),
      ['Release summary', 'Notable changes'],
    );
  } finally {
    open.db.close();
  }
});

test('a V1 progressive-off presentation stays terminal-only after the V2 deploy', async () => {
  const h = harness({ schemaVersion: 1, progressive: false, native: false });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_v1_terminal',
      receipt: { submissionId: 'submission_v1_terminal', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.equal(relay, undefined);
    assert.equal(h.calls.some((call) => call.method === 'chat.startStream'), false);

    assert.deepEqual(
      await h.presentation.finalize('Legacy terminal answer.', 'markdown', 'complete', observer([])),
      { handled: true, messageTs: '1785700100.000201', text: 'Legacy terminal answer.', closes: true },
    );
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 1);
    if (stored?.schemaVersion === 1) {
      assert.deepEqual(stored.features, { progressiveStreaming: false, nativeTasks: false });
    }
  } finally {
    h.db.close();
  }
});

test('a retry reuses frozen eligibility after the operations environment changes', async () => {
  const h = harness();
  try {
    assert.deepEqual(
      await h.presentation.freezeProgressiveEligibility({
        allowed: true,
        reason: 'safe_early_release',
      }),
      {
        allowed: true,
        reason: 'safe_early_release',
        presentationSchemaVersion: 2,
      },
    );
    assert.deepEqual(
      await h.presentation.freezeProgressiveEligibility({
        allowed: false,
        reason: 'operations_disabled',
      }),
      {
        allowed: true,
        reason: 'safe_early_release',
        presentationSchemaVersion: 2,
      },
    );
    assert.equal(h.store.get(h.runId)?.projectionVersion, 2);
  } finally {
    h.db.close();
  }
});

test('a V3 eligible answer without a declaration remains terminal and records not_requested', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_terminal_choice',
      receipt: { submissionId: 'submission_terminal_choice', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_terminal_choice', messageId: 'message_terminal_choice',
      position: { batch: 1, index: 0 },
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_terminal_choice',
      kind: 'text', delta: 'Short terminal answer.', position: { batch: 2, index: 0 },
    });
    await relay.closeAndDrain();
    assert.equal(h.calls.some((call) => call.method.startsWith('chat.')), false);
    const beforeFinal = h.store.get(h.runId);
    assert.equal(beforeFinal?.schemaVersion, 3);
    if (beforeFinal?.schemaVersion === 3) {
      assert.equal(beforeFinal.progressiveIntent.status, 'not_requested');
    }

    await h.presentation.finalize('Short terminal answer.', 'markdown', 'complete', observer([]));
    assert.deepEqual(
      h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method),
      ['chat.startStream', 'chat.stopStream'],
    );
  } finally {
    h.db.close();
  }
});

test('a V3 late progressive declaration is denied before any answer text is exposed', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_v3_late_intent',
      receipt: { submissionId: 'submission_v3_late_intent', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_v3_late_intent', messageId: 'message_v3_late_intent',
      position: { batch: 1, index: 0 },
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_v3_late_intent',
      kind: 'text', delta: 'This must remain terminal.', position: { batch: 2, index: 0 },
    });
    declareProgressiveIntent(relay, {
      submissionId: 'submission_v3_late_intent',
      messageId: 'message_v3_late_intent',
      firstBatch: 3,
    });
    const summary = await relay.closeAndDrain();
    assert.equal(summary.acceptedBytes, 0);
    assert.equal(h.calls.some((call) => call.method.startsWith('chat.')), false);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.deepEqual(stored.progressiveIntent, {
        status: 'denied', reason: 'late_declaration', decidedAt: HARNESS_START_MS,
      });
    }
  } finally {
    h.db.close();
  }
});

test('replaying a requested receipt repeats neither intent transitions nor Slack effects', async () => {
  const h = harness();
  try {
    const receipt = {
      submissionId: 'submission_replay', acceptedAt: 'now', uid: 'uid',
    } as const;
    const first = await prepareReceipt(h, {
      instanceId: 'instance_replay',
      receipt,
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(first);
    const replayEvents = (relay: NonNullable<typeof first>) => {
      relay.onEvent({
        type: 'conversation-reset', conversationId: 'conversation',
        snapshot: { v: 1, conversationId: 'conversation', offset: '0', messages: [], settlements: [] },
        position: { batch: 0, index: 0 },
      });
      relay.onEvent({
        type: 'message-started', conversationId: 'conversation',
        submissionId: receipt.submissionId, messageId: 'message_replay',
        position: { batch: 1, index: 0 },
      });
      declareProgressiveIntent(relay, {
        submissionId: receipt.submissionId,
        messageId: 'message_replay',
      });
      relay.onEvent({
        type: 'message-delta', conversationId: 'conversation', messageId: 'message_replay',
        kind: 'text', delta: 'Replay-safe answer.', position: { batch: 4, index: 0 },
      });
    };
    replayEvents(first);
    await first.closeAndDrain();
    const afterFirst = h.store.get(h.runId);
    assert.equal(afterFirst?.schemaVersion, 2);
    const requestedVersion = afterFirst?.projectionVersion;
    const visibleEffects = () => h.calls.filter((call) =>
      call.method === 'chat.startStream' || call.method === 'chat.appendStream'
    );
    assert.equal(visibleEffects().length, 1);

    const replay = await h.presentation.prepareReceipt({
      instanceId: 'instance_replay',
      receipt,
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(replay);
    replayEvents(replay);
    await replay.closeAndDrain();
    assert.equal(visibleEffects().length, 1);
    assert.equal(h.store.get(h.runId)?.projectionVersion, requestedVersion);

    await h.presentation.finalize('Replay-safe answer.', 'markdown', 'complete', observer([]));
    assert.equal(h.calls.filter((call) => call.method === 'chat.stopStream').length, 1);
  } finally {
    h.db.close();
  }
});

test('a retained V1 progressive-on row keeps its immediate legacy relay', async () => {
  const h = harness({ schemaVersion: 1, progressive: true, native: false });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_v1_progressive',
      receipt: { submissionId: 'submission_v1_progressive', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_v1_progressive', messageId: 'message_v1_progressive',
      position: { batch: 1, index: 0 },
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_v1_progressive',
      kind: 'text', delta: 'Legacy progressive answer.', position: { batch: 2, index: 0 },
    });
    await relay.closeAndDrain();
    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 1);
    assert.equal(stored && 'progressiveIntent' in stored, false);
  } finally {
    h.db.close();
  }
});

test('V3 intent persistence failure emits no answer text and marks presentation for repair', async () => {
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'chickpea' },
    failIntentMutation: true,
  });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_intent_failure',
      receipt: { submissionId: 'submission_intent_failure', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_intent_failure', messageId: 'message_intent_failure',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, {
      submissionId: 'submission_intent_failure',
      messageId: 'message_intent_failure',
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_intent_failure',
      kind: 'text', delta: 'must not escape', position: { batch: 4, index: 0 },
    });
    assert.equal((await relay.closeAndDrain()).invalidationReason, 'intent_persistence_failed');
    assert.equal(h.calls.some((call) => call.method.startsWith('chat.')), false);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'unknown');
    assert.equal(stored?.repairRequired, true);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3) {
      assert.deepEqual(stored.progressiveIntent, {
        status: 'denied',
        reason: 'persistence_failure',
        decidedAt: HARNESS_START_MS,
      });
    }
  } finally {
    h.db.close();
  }
});

test('legacy checklist cleanup cannot make a proven native stream ambiguous', async () => {
  const h = harness({
    tasks: ['Inspect the customer'],
    native: true,
    onNativeStarted: async () => { throw new Error('cleanup unavailable'); },
  });
  try {
    await prepareReceipt(h, {
      instanceId: 'instance_native_cleanup',
      receipt: { submissionId: 'submission_native_cleanup', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });

    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'streaming');
    assert.equal(stored?.repairRequired, false);
  } finally {
    h.db.close();
  }
});

test('a divergent terminal answer corrects the exact stream instead of posting a second answer', async () => {
  const h = harness();
  const deliveryEvents: Array<Record<string, unknown>> = [];
  const credentialCanary = ['xox', 'b'].join('') + '-' +
    ['1234567890', 'abcdefghijklmnop'].join('-');
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_correction',
      receipt: { submissionId: 'submission_correction', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_correction', messageId: 'message_correction',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, {
      submissionId: 'submission_correction',
      messageId: 'message_correction',
    });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_correction',
      kind: 'text', delta: 'Draft answer', position: { batch: 4, index: 0 },
    });
    await relay.closeAndDrain();

    await h.presentation.finalize(
      `Approved answer ${credentialCanary}`,
      'markdown',
      'complete',
      observer(deliveryEvents),
    );
    assert.deepEqual(
      h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method),
      ['chat.startStream', 'chat.stopStream', 'chat.update'],
    );
    const update = h.calls.find((call) => call.method === 'chat.update')?.input;
    assert.equal(update?.ts, '1785700100.000201');
    assert.match(JSON.stringify(update), /Approved answer/);
    assert.match(JSON.stringify(update), /Corrected/);
    for (const durableOutput of [JSON.stringify(update), JSON.stringify(deliveryEvents)]) {
      assert.equal(durableOutput.includes(credentialCanary), false);
      assert.match(durableOutput, /credential redacted/);
    }
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'corrected');
  } finally {
    h.db.close();
  }
});

test('a safe prefix that stops extending the stream freezes it until the final corrects it', async () => {
  const h = harness();
  const infos: string[] = [];
  const info = console.info;
  console.info = (...args: unknown[]) => { infos.push(args.join(' ')); };
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_frozen',
      receipt: { submissionId: 'submission_frozen', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_frozen', messageId: 'message_frozen',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, { submissionId: 'submission_frozen', messageId: 'message_frozen' });
    const delta = (text: string, batch: number) => relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_frozen',
      kind: 'text', delta: text, position: { batch, index: 0 },
    });
    delta('First line.\n', 4);
    for (let turn = 0; turn < 100 && !h.store.get(h.runId)?.stream.acknowledgedByteLength; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Slack now shows text the safe prefix does not start with.
    const shown = h.store.get(h.runId)!.stream.acknowledgedByteLength;
    applyPresentationMutation(h, {
      kind: 'append_intent', position: { batch: 4, index: 1 }, from: shown, to: shown + 3, hash: 'b'.repeat(64),
    });
    applyPresentationMutation(h, {
      kind: 'append_acknowledged',
      cursor: h.store.get(h.runId)!.stream.pendingAppend!.cursor,
      acknowledgedPrefixHash: 'b'.repeat(64),
    });
    delta('Second line.\n', 5);
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation', messageId: 'message_frozen',
      position: { batch: 6, index: 0 },
    });
    await relay.closeAndDrain();
    assert.equal(h.store.get(h.runId)?.stream.state, 'streaming');
    assert.equal(h.calls.some((call) => call.method === 'chat.appendStream'), false);

    await h.presentation.finalize('First line.\nSecond line.', 'markdown', 'complete', observer([]));
    const update = h.calls.find((call) => call.method === 'chat.update')?.input;
    assert.match(JSON.stringify(update), /Second line/);
    assert.match(JSON.stringify(update), /Corrected/);
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'corrected');
    assert.ok(infos.some((line) =>
      line.includes('divergent stream corrected') && line.includes('"redactsStreamedText":false')));
  } finally {
    console.info = info;
    h.db.close();
  }
});

test('thread titles are deterministic, bounded, and reject credential-shaped input', async () => {
  assert.equal(deriveSlackThreadTitle('  <@U123> **Review** the release  '), 'Review the release');
  assert.equal(
    deriveSlackThreadTitle('<!subteam^S0BRSUAUTUL> hey bud'),
    'hey bud',
  );
  assert.equal(
    deriveSlackThreadTitle('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456'),
    'New request',
  );
  assert.ok(deriveSlackThreadTitle('x'.repeat(200)).length <= 80);

  const h = harness();
  try {
    await h.presentation.setTitle('Review the release');
    await h.presentation.setTitle('Review the release');
    assert.equal(
      h.calls.filter((call) => call.method === 'assistant.threads.setTitle').length,
      1,
    );
    assert.equal(h.store.get(h.runId)?.title?.outcome, 'set');
  } finally {
    h.db.close();
  }
});

// Defects caught: a title sent ahead is sent again when it is recorded, its
// record is skipped, or a retry whose title is already recorded sends one more.
test('a title sent ahead is recorded through that same call, and a recorded title is not sent ahead again', async () => {
  const h = harness();
  try {
    const titleCalls = () => h.calls.filter((call) => call.method === 'assistant.threads.setTitle').length;
    const sent = h.presentation.sendTitle('Review the release', h.store.get(h.runId)!);
    assert.equal(titleCalls(), 1, 'the Slack call goes at once');
    assert.equal(h.store.get(h.runId)?.title, undefined, 'nothing is recorded until setTitle');
    await h.presentation.setTitle('Review the release', sent);
    assert.equal(titleCalls(), 1, 'setTitle records the call already made');
    assert.equal(h.store.get(h.runId)?.title?.outcome, 'set');
    assert.equal(h.presentation.sendTitle('Review the release', h.store.get(h.runId)!), undefined);
    assert.equal(titleCalls(), 1, 'a recorded title is not sent again');
  } finally {
    h.db.close();
  }
});

for (const alreadyStopped of [false, true]) {
  test(`V3 recovers a finalizing stream after receipt loss (already stopped: ${alreadyStopped})`, async () => {
    const h = harness({ schemaVersion: 3, stopStreamError: alreadyStopped
      ? { code: ErrorCode.PlatformError, data: { error: 'message_not_in_streaming_state' } } : undefined });
    try {
      applyPresentationMutation(h, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_lost_receipt', result: 'answer' });
      applyPresentationMutation(h, { kind: 'stream_start_intent' });
      applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000299',
        flue: { instanceId: 'instance_lost_receipt', submissionId: 'submission_lost_receipt' } });
      applyPresentationMutation(h, { kind: 'close_stream', outcome: 'terminal_only' });
      applyPresentationMutation(h, { kind: 'mark_finalizing' });
      const events: Array<Record<string, unknown>> = [];
      const result = await h.presentation.finalize('Saved answer CEDAR.', 'markdown', 'complete', observer(events));
      assert.equal(result.handled, true);
      if (!result.handled) assert.fail('the known message must be recovered');
      assert.equal(result.messageTs, '1785700100.000299');
      assert.deepEqual(h.calls.map(call => call.method), ['chat.stopStream', 'chat.update']);
      assert.deepEqual(h.calls[0]?.input, { channel: ROOT.channelId, ts: '1785700100.000299' });
      assert.match(String(h.calls[1]?.input.text), /Saved answer CEDAR/);
      assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');
      await h.presentation.finalize('Saved answer CEDAR.', 'markdown', 'complete', observer(events));
      assert.equal(h.calls.length, 2, 'a saved receipt must make replay silent');
      assert.equal(events.at(-1)?.outcome, 'delivered');
    } finally { h.db.close(); }
  });
}

test('V3 finalizing recovery retains uncertainty when Slack cannot stop the known message', async () => {
  const h = harness({ schemaVersion: 3, stopStreamError: { code: ErrorCode.PlatformError, data: { error: 'missing_scope' } } });
  try {
    applyPresentationMutation(h, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_lost_receipt', result: 'answer' });
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000299',
      flue: { instanceId: 'instance_lost_receipt', submissionId: 'submission_lost_receipt' } });
    applyPresentationMutation(h, { kind: 'close_stream', outcome: 'terminal_only' });
    applyPresentationMutation(h, { kind: 'mark_finalizing' });
    await assert.rejects(h.presentation.finalize('Saved answer.', 'markdown', 'complete', observer([])));
    assert.deepEqual(h.calls.map(call => call.method), ['chat.stopStream']);
    assert.equal(h.store.get(h.runId)?.stream.state, 'finalizing');
  } finally { h.db.close(); }
});

test('V3 reconciles an unknown stream with a known coordinate instead of refusing every reattachment', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000377',
      flue: { instanceId: 'instance_unknown_effect', submissionId: 'submission_unknown_effect' } });
    applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    const events: Array<Record<string, unknown>> = [];
    const result = await h.presentation.finalize('The work failed.', 'plain_text', 'error', observer(events));
    assert.equal(result.handled, true);
    if (!result.handled) assert.fail('the known message must be recovered');
    assert.equal(result.messageTs, '1785700100.000377');
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.stopStream', 'chat.update']);
    assert.deepEqual(h.calls[0]?.input, { channel: ROOT.channelId, ts: '1785700100.000377' });
    assert.match(String(h.calls[1]?.input.text), /The work failed/);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    assert.equal(stored?.stream.presentationOutcome, 'terminal_only');
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
      assert.equal(stored.terminalDelivery.result, 'failure');
      assert.equal(stored.terminalDelivery.operation.certainty, 'acknowledged');
    } else {
      assert.fail('the failure terminal must be frozen and acknowledged');
    }
    assert.equal(events.at(-1)?.outcome, 'delivered');
    await h.presentation.finalize('The work failed.', 'plain_text', 'error', observer(events));
    assert.equal(h.calls.length, 2, 'a saved receipt must make replay silent');
  } finally { h.db.close(); }
});

test('V3 reconciles a frozen failure terminal whose stop lost certainty', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_failure_lost', result: 'failure' });
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000378',
      flue: { instanceId: 'instance_stop_lost', submissionId: 'submission_stop_lost' } });
    applyPresentationMutation(h, { kind: 'close_stream', outcome: 'terminal_only' });
    applyPresentationMutation(h, { kind: 'mark_finalizing' });
    applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    applyPresentationMutation(h, { kind: 'record_terminal_delivery_receipt', operationId: 'terminal_failure_lost', certainty: 'unknown' });
    const result = await h.presentation.finalize('The work failed.', 'plain_text', 'error', observer([]));
    assert.equal(result.handled, true);
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.stopStream', 'chat.update']);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
      assert.equal(stored.terminalDelivery.operation.operationId, 'terminal_failure_lost');
      assert.equal(stored.terminalDelivery.operation.certainty, 'acknowledged');
    } else {
      assert.fail('the frozen failure terminal must be acknowledged');
    }
  } finally { h.db.close(); }
});

test('V3 reconciles a stream interrupted between close and finalizing', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000379',
      flue: { instanceId: 'instance_reconciling', submissionId: 'submission_reconciling' } });
    applyPresentationMutation(h, { kind: 'close_stream', outcome: 'terminal_only' });
    assert.equal(h.store.get(h.runId)?.stream.state, 'reconciling');
    const result = await h.presentation.finalize('Saved answer MAPLE.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, true);
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.stopStream', 'chat.update']);
    assert.match(String(h.calls[1]?.input.text), /Saved answer MAPLE/);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
      assert.equal(stored.terminalDelivery.result, 'answer');
      assert.equal(stored.terminalDelivery.operation.certainty, 'acknowledged');
    } else {
      assert.fail('the answer terminal must be frozen and acknowledged');
    }
  } finally { h.db.close(); }
});

test('V3 still refuses an unknown terminal stream without a coordinate and never overwrites a different frozen terminal', async () => {
  const noCoordinate = harness({ schemaVersion: 3 });
  try {
    // The terminal was intended before the ambiguous start, so that start may
    // have carried the answer: posting fresh could duplicate it.
    applyPresentationMutation(noCoordinate, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_failure_pending', result: 'failure' });
    applyPresentationMutation(noCoordinate, { kind: 'stream_start_intent' });
    applyPresentationMutation(noCoordinate, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    await assert.rejects(
      noCoordinate.presentation.finalize('The work failed.', 'plain_text', 'error', observer([])),
      /requires reconciliation/,
    );
    assert.equal(noCoordinate.calls.length, 0);
    assert.equal(noCoordinate.store.get(noCoordinate.runId)?.stream.state, 'unknown');
    const current = noCoordinate.store.get(noCoordinate.runId);
    assert.ok(current);
    let applied = false;
    try {
      applied = noCoordinate.store.transition({
        runId: current.runId,
        workBindingGeneration: current.workBindingGeneration,
        runFencingToken: current.runFencingToken,
        expectedProjectionVersion: current.projectionVersion,
        expectedStreamState: current.stream.state,
        mutation: { kind: 'reconcile_unknown_stream' },
      }).outcome === 'applied';
    } catch {
      applied = false;
    }
    assert.equal(applied, false, 'no coordinate means nothing to reconcile against');
  } finally { noCoordinate.db.close(); }

  const differentResult = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(differentResult, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_answer_pending', result: 'answer' });
    applyPresentationMutation(differentResult, { kind: 'stream_start_intent' });
    applyPresentationMutation(differentResult, { kind: 'stream_started', messageTs: '1785700100.000380',
      flue: { instanceId: 'instance_answer_pending', submissionId: 'submission_answer_pending' } });
    applyPresentationMutation(differentResult, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    await assert.rejects(
      differentResult.presentation.finalize('The work failed.', 'plain_text', 'error', observer([])),
      /requires reconciliation/,
    );
    assert.equal(differentResult.calls.length, 0);
    const stored = differentResult.store.get(differentResult.runId);
    assert.equal(stored?.stream.state, 'unknown');
    if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
      assert.equal(stored.terminalDelivery.result, 'answer');
    } else {
      assert.fail('the frozen answer terminal must be retained');
    }
  } finally { differentResult.db.close(); }
});

test('V3 reconciles an unknown progressive stream as a progressive answer on its known message', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'freeze_progressive_eligibility',
      eligibility: { allowed: true, reason: 'safe_early_release' } });
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000381',
      flue: { instanceId: 'instance_progressive_unknown', submissionId: 'submission_progressive_unknown', messageId: 'message_progressive_unknown' } });
    applyPresentationMutation(h, { kind: 'append_intent', position: { batch: 5, index: 0 }, from: 0, to: 5, hash: 'a'.repeat(64) });
    applyPresentationMutation(h, { kind: 'append_acknowledged', cursor: 1, acknowledgedPrefixHash: 'a'.repeat(64) });
    applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    const result = await h.presentation.finalize('Today bookings by product.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, true);
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.stopStream', 'chat.update']);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    assert.equal(stored?.stream.presentationOutcome, 'progressive');
    assert.equal(stored?.stream.pendingAppend, undefined);
  } finally { h.db.close(); }
});

test('V3 unknown-stream reconciliation re-validates after a competing actor changes the terminal between reads', async () => {
  const competingResult = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(competingResult, { kind: 'stream_start_intent' });
    applyPresentationMutation(competingResult, { kind: 'stream_started', messageTs: '1785700100.000382',
      flue: { instanceId: 'instance_race_answer', submissionId: 'submission_race_answer' } });
    applyPresentationMutation(competingResult, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    const port = competingResult.presentationState;
    const originalRead = port.getRunPresentation;
    let reads = 0;
    port.getRunPresentation = (id) => {
      reads += 1;
      // The second read belongs to prepareTerminalDelivery. A deferred delivery
      // path freezes an answer terminal just before it.
      if (reads === 2) {
        applyPresentationMutation(competingResult, {
          kind: 'record_terminal_delivery_intent', operationId: 'terminal_race_answer', result: 'answer',
        });
      }
      return originalRead(id);
    };
    await assert.rejects(
      competingResult.presentation.finalize('The work failed.', 'plain_text', 'error', observer([])),
      /requires reconciliation/,
    );
    assert.equal(competingResult.calls.length, 0, 'a different frozen terminal is never overwritten');
    const stored = competingResult.store.get(competingResult.runId);
    assert.equal(stored?.stream.state, 'unknown');
    if (stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended') {
      assert.equal(stored.terminalDelivery.result, 'answer');
      assert.equal(stored.terminalDelivery.operation.certainty, 'pending');
    } else {
      assert.fail('the competing answer terminal must be retained');
    }
  } finally { competingResult.db.close(); }

  const competingAbandonment = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(competingAbandonment, { kind: 'stream_start_intent' });
    applyPresentationMutation(competingAbandonment, { kind: 'stream_started', messageTs: '1785700100.000383',
      flue: { instanceId: 'instance_race_abandon', submissionId: 'submission_race_abandon' } });
    applyPresentationMutation(competingAbandonment, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    const port = competingAbandonment.presentationState;
    const originalRead = port.getRunPresentation;
    let reads = 0;
    port.getRunPresentation = (id) => {
      reads += 1;
      if (reads === 2) {
        applyPresentationMutation(competingAbandonment, {
          kind: 'record_terminal_delivery_intent', operationId: 'terminal_race_abandon', result: 'failure',
        });
        applyPresentationMutation(competingAbandonment, {
          kind: 'abandon_terminal_delivery', operationId: 'terminal_race_abandon',
        });
      }
      return originalRead(id);
    };
    const result = await competingAbandonment.presentation.finalize('The work failed.', 'plain_text', 'error', observer([]));
    assert.equal(result.handled, true, 'an abandoned terminal is already closed by durable repair');
    assert.equal(competingAbandonment.calls.length, 0);
    const stored = competingAbandonment.store.get(competingAbandonment.runId);
    assert.equal(stored?.stream.state, 'unknown');
    assert.equal(stored?.schemaVersion === 3 ? stored.terminalDelivery.state : undefined, 'abandoned');
  } finally { competingAbandonment.db.close(); }
});

function finalAnswerEvents(
  relay: NonNullable<Awaited<ReturnType<typeof prepareReceipt>>>,
  input: {
    submissionId: string;
    messageId: string;
    toolFailed?: boolean;
    declare?: boolean;
    between?: () => Promise<void>;
  },
) {
  const conversationId = 'conversation';
  const { messageId } = input;
  return {
    async beforeDeclaration() {
      relay.onEvent({
        type: 'message-started', conversationId, submissionId: input.submissionId, messageId,
        position: { batch: 1, index: 0 },
      });
      relay.onEvent({
        type: 'message-delta', conversationId, messageId, kind: 'text',
        delta: 'Let me look that up.', position: { batch: 2, index: 0 },
      });
      relay.onEvent({
        type: 'tool-input', conversationId, messageId, toolCallId: 'lookup_1',
        toolName: 'mcp__docs__search', input: {}, position: { batch: 3, index: 0 },
      });
      relay.onEvent({
        type: 'message-completed', conversationId, messageId, position: { batch: 4, index: 0 },
      });
      relay.onEvent(input.toolFailed
        ? {
            type: 'tool-output-error', conversationId, toolCallId: 'lookup_1',
            errorText: 'synthetic lookup failure', position: { batch: 5, index: 0 },
          }
        : {
            type: 'tool-output', conversationId, toolCallId: 'lookup_1',
            output: 'synthetic lookup result', position: { batch: 5, index: 0 },
          });
      relay.onEvent({
        type: 'message-started', conversationId, submissionId: input.submissionId, messageId,
        position: { batch: 6, index: 0 },
      });
    },
    async declaration() {
      declareProgressiveIntent(relay, { submissionId: input.submissionId, messageId, firstBatch: 7 });
      relay.onEvent({
        type: 'message-started', conversationId, submissionId: input.submissionId, messageId,
        position: { batch: 9, index: 0 },
      });
    },
    text(delta: string, batch: number) {
      relay.onEvent({
        type: 'message-delta', conversationId, messageId, kind: 'text', delta,
        position: { batch, index: 0 },
      });
    },
  };
}

test('a final-answer declaration streams after an activity message without retiring it early', async () => {
  const h = harness({
    schemaVersion: 3,
    owner: { kind: 'selected_agent', persona: {
      name: 'Docs Helper',
      avatarUrl: 'https://chickpea.example/assets/agents/docs/avatar/1',
      avatarRevision: 1,
    } },
  });
  try {
    const activity = await h.presentation.beginActivity({
      kind: 'reading', action: 'Reading', object: 'the docs', text: 'Reading the docs',
    }, 'message');
    assert.ok(activity);
    await h.presentation.recordActivityReceipt(
      activity.operationId, 'acknowledged', '1785700100.000150',
    );

    const relay = await prepareReceipt(h, {
      instanceId: 'instance_final_activity',
      receipt: { submissionId: 'submission_final_activity', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.ok(relay);
    const events = finalAnswerEvents(relay, {
      submissionId: 'submission_final_activity', messageId: 'message_final_activity',
    });
    await events.beforeDeclaration();
    assert.equal(h.calls.some((call) => call.method === 'chat.startStream'), false);
    await events.declaration();
    events.text('## Result\n\n', 10);
    events.text('The final answer streams.', 11);
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation',
      messageId: 'message_final_activity', position: { batch: 12, index: 0 },
    });
    const summary = await relay.closeAndDrain();
    assert.equal(summary.invalidated, false);

    const streaming = h.store.get(h.runId);
    assert.equal(streaming?.schemaVersion, 3);
    if (streaming?.schemaVersion === 3) {
      assert.equal(streaming.progressiveIntent.status, 'requested');
      assert.equal(streaming.stream.state, 'streaming');
      // Retirement stays at terminal delivery, as for every other answer.
      assert.deepEqual(streaming.activityProjection, {
        surface: 'message', state: 'visible', messageTs: '1785700100.000150',
      });
    }
    const start = h.calls.find((call) => call.method === 'chat.startStream')?.input;
    assert.equal(start?.username, 'Docs Helper');
    assert.equal(start?.icon_url, 'https://chickpea.example/assets/agents/docs/avatar/1');

    await h.presentation.finalize(
      '## Result\n\nThe final answer streams.', 'markdown', 'complete', observer([]),
    );
    const visible = h.calls
      .filter((call) => ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(call.method))
      .flatMap((call) => ((call.input.chunks ?? []) as Array<{ type: string; text?: string }>)
        .filter((chunk) => chunk.type === 'markdown_text')
        .map((chunk) => chunk.text ?? ''))
      .join('');
    assert.equal(visible, '## Result\n\nThe final answer streams.');
    assert.equal(visible.includes('Let me look that up.'), false);
    assert.equal(h.calls.some((call) => call.method === 'chat.update'), false);
    const stop = h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.equal(stop.length, 1);
    const blocks = stop[0]?.input.blocks as Array<{ type: string }>;
    assert.deepEqual(blocks.map((block) => block.type), ['context']);
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'progressive');
    await h.presentation.markCanonicalFinalized();
    assert.equal(h.finalizationRecords[0]?.policyOutcome, 'requested_final_progressive');
    assert.equal(h.finalizationRecords[0]?.offer, 'offered:final_answer_release');

    const cleanup = await h.presentation.prepareActivityCleanup();
    assert.equal(cleanup.kind, 'prepared');
  } finally {
    h.db.close();
  }
});

test('final-answer text appends onto an open native plan stream while milestones update', async () => {
  const h = harness({
    schemaVersion: 3,
    tasks: ['Search the docs', 'Write the answer'],
  });
  try {
    const persisted = h.store.get(h.runId);
    assert.equal(persisted?.schemaVersion, 3);
    if (persisted?.schemaVersion !== 3 || !persisted.plan) return;
    const [searchId, writeId] = persisted.plan.tasks.map((task) => task.id);
    await h.presentation.transitionMilestone({ taskId: searchId!, to: 'in_progress' });
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_final_plan',
      receipt: { submissionId: 'submission_final_plan', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.ok(relay);
    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1);

    const events = finalAnswerEvents(relay, {
      submissionId: 'submission_final_plan', messageId: 'message_final_plan',
    });
    await events.beforeDeclaration();
    await h.presentation.transitionMilestone({
      taskId: searchId!, to: 'completed', detail: 'Completed: docs searched.',
    });
    await h.presentation.transitionMilestone({ taskId: writeId!, to: 'in_progress' });
    await events.declaration();
    events.text('First part. ', 10);
    const firstAppend = () => h.calls.some((call) => call.method === 'chat.appendStream' &&
      JSON.stringify(call.input.chunks).includes('First part.'));
    for (let attempt = 0; attempt < 50 && !firstAppend(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.ok(firstAppend(), 'the declared answer appends onto the open plan stream');
    await h.presentation.transitionMilestone({
      taskId: writeId!, to: 'completed', detail: 'Completed: answer written.',
    });
    events.text('Second part.', 11);
    relay.onEvent({
      type: 'message-completed', conversationId: 'conversation',
      messageId: 'message_final_plan', position: { batch: 12, index: 0 },
    });
    const summary = await relay.closeAndDrain();
    assert.equal(summary.invalidated, false);

    await h.presentation.finalize('First part. Second part.', 'markdown', 'complete', observer([]));
    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1);
    assert.equal(h.calls.some((call) => call.method === 'chat.update'), false);
    const writes = h.calls.filter((call) =>
      call.method === 'chat.startStream' || call.method === 'chat.appendStream' ||
      call.method === 'chat.stopStream');
    const visible = writes
      .flatMap((call) => ((call.input.chunks ?? []) as Array<{ type: string; text?: string }>)
        .filter((chunk) => chunk.type === 'markdown_text')
        .map((chunk) => chunk.text ?? ''))
      .join('');
    assert.equal(visible, 'First part. Second part.');
    // Task updates and answer text share one ordered stream: the milestone
    // completed between the two text appends, and never repeats answer bytes.
    const order = writes.flatMap((call) =>
      ((call.input.chunks ?? []) as Array<{ type: string; text?: string; id?: string; status?: string }>)
        .map((chunk) => chunk.type === 'markdown_text'
          ? `text:${chunk.text}`
          : `task:${chunk.id === searchId ? 'search' : 'write'}:${chunk.status}`));
    const firstText = order.findIndex((entry) => entry.startsWith('text:First part.'));
    const writeComplete = order.indexOf('task:write:complete');
    assert.ok(firstText >= 0 && writeComplete > firstText, order.join(' | '));
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'progressive');
  } finally {
    h.db.close();
  }
});

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 50 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(condition(), what);
}

// Defects caught: a task card counted as answer text (the measure would
// read a status as the answer), the first streamed text not counted, or
// every append counted again.
test('answer text is observed once: at a stream start with text, or at the first text on a task card', async () => {
  const marks: string[] = [];
  const observed = {
    onStreamStarted: () => marks.push('stream'),
    onAnswerTextStreamed: () => marks.push('answer_text'),
  };
  const appended = (h: ReturnType<typeof harness>, text: string) => () =>
    h.calls.some((call) => call.method === 'chat.appendStream' && JSON.stringify(call.input.chunks).includes(text));

  const plain = harness({ schemaVersion: 3, ...observed });
  try {
    const relay = await prepareReceipt(plain, {
      instanceId: 'instance_answer_text',
      receipt: { submissionId: 'submission_answer_text', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: 'submission_answer_text', messageId: 'message_answer_text',
      position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, { submissionId: 'submission_answer_text', messageId: 'message_answer_text' });
    assert.deepEqual(marks, []);
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_answer_text',
      kind: 'text', delta: 'First part. ', position: { batch: 4, index: 0 },
    });
    await until(() => marks.length > 0, 'the stream opened with text');
    assert.deepEqual(marks, ['stream', 'answer_text']);
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: 'message_answer_text',
      kind: 'text', delta: 'Second part. ', position: { batch: 5, index: 0 },
    });
    await until(appended(plain, 'Second part.'), 'the next text appended');
    await relay.closeAndDrain();
    assert.deepEqual(marks, ['stream', 'answer_text'], 'an append after the start adds nothing');
  } finally {
    plain.db.close();
  }

  marks.length = 0;
  const card = harness({ schemaVersion: 3, tasks: ['Search the docs', 'Write the answer'], ...observed });
  try {
    const persisted = card.store.get(card.runId);
    assert.ok(persisted?.schemaVersion === 3 && persisted.plan);
    await card.presentation.transitionMilestone({ taskId: persisted.plan.tasks[0]!.id, to: 'in_progress' });
    const relay = await prepareReceipt(card, {
      instanceId: 'instance_answer_card',
      receipt: { submissionId: 'submission_answer_card', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.ok(relay);
    assert.deepEqual(marks, ['stream'], 'the task card is a stream, not answer text');
    const events = finalAnswerEvents(relay, {
      submissionId: 'submission_answer_card', messageId: 'message_answer_card',
    });
    await events.beforeDeclaration();
    await events.declaration();
    events.text('First part. ', 10);
    await until(appended(card, 'First part.'), 'the first text appended onto the card');
    assert.deepEqual(marks, ['stream', 'answer_text']);
    events.text('Second part. ', 11);
    await until(appended(card, 'Second part.'), 'the next text appended');
    await relay.closeAndDrain();
    assert.deepEqual(marks, ['stream', 'answer_text']);
  } finally {
    card.db.close();
  }
});

// Defects caught: a stream that opened as the task card not marked, rows a
// milestone added to an open text stream not marked, or a text stream with
// no task card marked as one.
test('task card rows on a reply stream are observed: at the card start, or added to a text stream', async () => {
  let marks = 0;
  const onTaskCardStreamed = () => { marks += 1; };
  const textStream = async (h: ReturnType<typeof harness>, id: string) => {
    const relay = await prepareReceipt(h, {
      instanceId: `instance_${id}`,
      receipt: { submissionId: `submission_${id}`, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    assert.ok(relay);
    relay.onEvent({
      type: 'message-started', conversationId: 'conversation',
      submissionId: `submission_${id}`, messageId: `message_${id}`, position: { batch: 1, index: 0 },
    });
    declareProgressiveIntent(relay, { submissionId: `submission_${id}`, messageId: `message_${id}` });
    relay.onEvent({
      type: 'message-delta', conversationId: 'conversation', messageId: `message_${id}`,
      kind: 'text', delta: 'First part. ', position: { batch: 4, index: 0 },
    });
    await until(() => h.calls.some((call) => call.method === 'chat.startStream'), 'the text stream opened');
    return relay;
  };

  const plain = harness({ schemaVersion: 3, onTaskCardStreamed });
  try {
    await (await textStream(plain, 'plain')).closeAndDrain();
    assert.equal(marks, 0, 'a text stream without a task card');
  } finally {
    plain.db.close();
  }

  const card = harness({ schemaVersion: 3, tasks: ['Search the docs', 'Write the answer'], onTaskCardStreamed });
  try {
    const persisted = card.store.get(card.runId);
    assert.ok(persisted?.schemaVersion === 3 && persisted.plan);
    await card.presentation.transitionMilestone({ taskId: persisted.plan.tasks[0]!.id, to: 'in_progress' });
    await prepareReceipt(card, {
      instanceId: 'instance_card',
      receipt: { submissionId: 'submission_card', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    assert.equal(marks, 1, 'the stream opened as the task card');
  } finally {
    card.db.close();
  }

  marks = 0;
  const later = harness({ schemaVersion: 3, tasks: ['Search the docs', 'Write the answer'], onTaskCardStreamed });
  try {
    const persisted = later.store.get(later.runId);
    assert.ok(persisted?.schemaVersion === 3 && persisted.plan);
    const relay = await textStream(later, 'later');
    assert.equal(marks, 0, 'every task was pending: the stream opened with text alone');
    await later.presentation.transitionMilestone({ taskId: persisted.plan.tasks[0]!.id, to: 'in_progress' });
    assert.ok(later.calls.some((call) => call.method === 'chat.appendStream' &&
      JSON.stringify(call.input.chunks).includes('task_update')), 'the milestone added the card to the stream');
    assert.equal(marks, 1);
    await relay.closeAndDrain();
  } finally {
    later.db.close();
  }
});

test('a turn failure after final-answer text corrects the streamed message in place', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_final_failure',
      receipt: { submissionId: 'submission_final_failure', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.ok(relay);
    const events = finalAnswerEvents(relay, {
      submissionId: 'submission_final_failure', messageId: 'message_final_failure',
    });
    await events.beforeDeclaration();
    await events.declaration();
    events.text('A partial final answer', 10);
    await until(() => !!h.store.get(h.runId)?.stream.acknowledgedByteLength, 'the partial actually reached Slack');
    await relay.invalidateAndDrain('run_failed');

    await h.presentation.finalize(
      'Something went wrong while I was answering.', 'plain_text', 'error', observer([]),
    );
    const methods = h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method);
    assert.equal(methods.filter((method) => method === 'chat.startStream').length, 1);
    assert.ok(methods.includes('chat.update'), methods.join(','));
    const update = h.calls.find((call) => call.method === 'chat.update')?.input;
    assert.equal(update?.ts, '1785700100.000201');
    assert.match(JSON.stringify(update), /Something went wrong/);
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'corrected');
  } finally {
    h.db.close();
  }
});

test('a failed tool without a final-answer declaration stays terminal-only', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const relay = await prepareReceipt(h, {
      instanceId: 'instance_final_tool_failed',
      receipt: { submissionId: 'submission_final_tool_failed', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.ok(relay);
    const events = finalAnswerEvents(relay, {
      submissionId: 'submission_final_tool_failed',
      messageId: 'message_final_tool_failed',
      toolFailed: true,
    });
    await events.beforeDeclaration();
    events.text('The lookup failed, so here is what I know.', 7);
    const summary = await relay.closeAndDrain();
    assert.equal(summary.acceptedBytes, 0);
    assert.equal(h.calls.some((call) => call.method.startsWith('chat.')), false);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion === 3 ? stored.progressiveIntent.status : undefined, 'not_requested');

    await h.presentation.finalize(
      'The lookup failed, so here is what I know.', 'markdown', 'complete', observer([]),
    );
    assert.deepEqual(
      h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method),
      ['chat.startStream', 'chat.stopStream'],
    );
  } finally {
    h.db.close();
  }
});

test('a V1 row freezes a final-answer candidate as the effect-capable denial', async () => {
  const h = harness({ schemaVersion: 1, progressive: true, native: false });
  try {
    assert.deepEqual(
      await h.presentation.freezeProgressiveEligibility({
        allowed: true, reason: 'final_answer_release',
      }),
      { allowed: false, reason: 'effect_capable', presentationSchemaVersion: 1 },
    );
    assert.equal(await h.presentation.prepareReceipt({
      instanceId: 'instance_v1_final',
      receipt: { submissionId: 'submission_v1_final', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    }), undefined);
  } finally {
    h.db.close();
  }
});

test('a resumed final-answer read replays narration and tool work without correcting the stream', async () => {
  const h = harness({ schemaVersion: 3, owner: { kind: 'chickpea' } });
  try {
    const receipt = { submissionId: 'submission_final_resume', acceptedAt: 'now', uid: 'uid' } as const;
    const input = {
      instanceId: 'instance_final_resume',
      receipt,
      eligibility: { allowed: true, reason: 'final_answer_release' } as const,
    };
    const replayAll = async (relay: NonNullable<Awaited<ReturnType<typeof prepareReceipt>>>) => {
      const events = finalAnswerEvents(relay, {
        submissionId: receipt.submissionId, messageId: 'message_final_resume',
      });
      await events.beforeDeclaration();
      await events.declaration();
      events.text('Streamed final answer.', 10);
    };
    const first = await prepareReceipt(h, input);
    assert.ok(first);
    await replayAll(first);
    await first.closeAndDrain();
    const visible = () => h.calls.filter((call) =>
      call.method === 'chat.startStream' || call.method === 'chat.appendStream');
    const effectsAfterFirst = visible().length;
    assert.ok(effectsAfterFirst >= 1);

    // A later attempt reads the same receipt from its start.
    const resumed = await h.presentation.prepareReceipt(input);
    assert.ok(resumed);
    await replayAll(resumed);
    const summary = await resumed.closeAndDrain();
    assert.equal(summary.invalidated, false);
    assert.equal(visible().length, effectsAfterFirst);

    await h.presentation.finalize('Streamed final answer.', 'markdown', 'complete', observer([]));
    assert.equal(h.calls.some((call) => call.method === 'chat.update'), false);
    assert.equal(h.store.get(h.runId)?.stream.presentationOutcome, 'progressive');
    const text = h.calls
      .filter((call) => ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(call.method))
      .flatMap((call) => ((call.input.chunks ?? []) as Array<{ type: string; text?: string }>)
        .filter((chunk) => chunk.type === 'markdown_text').map((chunk) => chunk.text ?? ''))
      .join('');
    assert.equal(text, 'Streamed final answer.');
  } finally {
    h.db.close();
  }
});

function slackPlatformError(error: string) {
  return { code: ErrorCode.PlatformError, data: { ok: false, error } };
}

test('single-message recovery never replaces a known full reply with an update and follow-ups', async () => {
  for (const extra of ['', 'x']) {
    const h = harness({
      schemaVersion: 3, singleMessageOnly: true, stopStreamError: slackPlatformError('message_not_in_streaming_state'),
    });
    try {
      const events: Array<Record<string, unknown>> = [];
      const text = '&'.repeat(800) + extra;
      const finalize = () => h.presentation.finalize(text, 'markdown', 'complete', observer(events));
      if (extra) {
        await assert.rejects(finalize());
        assert.equal(events.at(-1)?.outcome, 'unknown');
        assert.equal(events.at(-1)?.safeFailureCode, 'slack_stream_finalize_unknown');
        assert.deepEqual(h.calls.map(call => call.method), ['chat.startStream', 'chat.stopStream']);
      } else {
        assert.equal((await finalize()).handled, true);
        assert.equal(events.at(-1)?.outcome, 'delivered');
        assert.deepEqual(h.calls.map(call => call.method),
          ['chat.startStream', 'chat.stopStream', 'chat.stopStream', 'chat.update']);
      }
      const stored = h.store.get(h.runId);
      assert(stored?.schemaVersion === 3);
      assert.equal(stored.continuations, undefined);
      await assert.rejects(h.presentation.planContinuations(['first', 'extra']), /requires reconciliation/);
    } finally {
      h.db.close();
    }
  }
});

test('a refused in-place update cannot authorize a fresh single-message post', async () => {
  for (const code of ['cant_update_message', 'edit_window_closed', 'streaming_state_conflict',
    'msg_too_long', 'message_not_found']) {
    const h = harness({
      schemaVersion: 3, singleMessageOnly: true,
      stopStreamError: slackPlatformError('message_not_in_streaming_state'),
      updateError: slackPlatformError(code),
    });
    try {
      const events: Array<Record<string, unknown>> = [];
      await assert.rejects(h.presentation.finalize('Done.', 'markdown', 'complete', observer(events)));
      assert.deepEqual(h.calls.map(call => call.method),
        ['chat.startStream', 'chat.stopStream', 'chat.stopStream', 'chat.update']);
      assert.equal(events.at(-1)?.outcome, 'unknown');
      assert.equal(events.at(-1)?.safeFailureCode, 'slack_stream_recovery_unknown');
      const stored = h.store.get(h.runId);
      assert(stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended');
      assert.equal(stored.terminalDelivery.operation.certainty, 'unknown');
      assert.equal(stored.stream.state, 'unknown');
      assert(stored.stream.messageTs);
      assert.equal(stored.continuations, undefined);
    } finally {
      h.db.close();
    }
  }
});

test('a sealed stream after a long gap is finalized in place on its known message', async () => {
  const h = harness({ schemaVersion: 3, stopStreamError: slackPlatformError('message_not_in_streaming_state') });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    const events: Array<Record<string, unknown>> = [];
    const result = await h.presentation.finalize('Opened acme/app#12.', 'markdown', 'complete', observer(events));
    assert.equal(result.handled, true);
    assert.deepEqual(h.calls.slice(-3).map((call) => call.method),
      ['chat.stopStream', 'chat.stopStream', 'chat.update']);
    assert.match(String(h.calls.at(-1)?.input.text), /Opened acme\/app#12/);
    assert.equal(h.calls.some((call) => call.method === 'chat.postMessage'), false);
    assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');
    assert.equal(events.at(-1)?.outcome, 'delivered');
  } finally {
    h.db.close();
  }
});

test('a stream whose message Slack no longer has posts the final once as a fresh message', async () => {
  const h = harness({
    schemaVersion: 3,
    stopStreamError: slackPlatformError('message_not_found'),
    updateError: slackPlatformError('message_not_found'),
  });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    const events: Array<Record<string, unknown>> = [];
    const result = await h.presentation.finalize('Opened acme/app#12.', 'markdown', 'complete', observer(events));
    assert.equal(result.handled, false, 'the presenter posts the terminal instead');
    if (result.handled) assert.fail('unreachable');
    assert.equal(result.fallbackPresentation, true);
    assert.ok(result.operationId, 'the fresh post carries the frozen terminal operation');
    assert.equal(events.at(-1)?.safeFailureCode, 'slack_stream_message_missing');
    let stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'fallback');
    assert.equal(stored?.stream.messageTs, undefined);

    // The presenter's fresh post records its coordinate; a replayed final is silent.
    await h.presentation.markFallbackDelivered('1785700100.000901');
    stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    assert.equal(stored?.stream.messageTs, '1785700100.000901');
    if (stored?.schemaVersion !== 3 || stored.terminalDelivery.state !== 'intended') {
      assert.fail('the answer terminal must stay frozen');
    }
    assert.equal(stored.terminalDelivery.operation.certainty, 'acknowledged');
    const callsAfterPost = h.calls.length;
    const replay = await h.presentation.finalize('Opened acme/app#12.', 'markdown', 'complete', observer([]));
    assert.equal(replay.handled, true);
    assert.equal(h.calls.length, callsAfterPost, 'the delivered terminal is never written again');
  } finally {
    h.db.close();
  }
});

test('a recovery that finds the stream message missing still delivers the terminal fresh', async () => {
  const h = harness({ schemaVersion: 3, updateError: slackPlatformError('message_not_found') });
  try {
    applyPresentationMutation(h, { kind: 'record_terminal_delivery_intent', operationId: 'terminal_lost_stream', result: 'answer' });
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000398',
      flue: { instanceId: 'instance_lost_stream', submissionId: 'submission_lost_stream' } });
    applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
    const result = await h.presentation.finalize('Saved answer.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, false);
    if (result.handled) assert.fail('unreachable');
    assert.equal(result.operationId, 'terminal_lost_stream');
    assert.equal(h.store.get(h.runId)?.stream.state, 'fallback');
  } finally {
    h.db.close();
  }
});

test('a stream Slack forgot during a long gateway turn still delivers exactly one fresh final', async () => {
  // Through the gateway, Slack's message_not_found arrives as a transport
  // error whose effect defaults to unknown. That must not spend every
  // reattachment on a coordinate that will never answer.
  const gone = (operation: string) => new SlackTransportError(operation, 'message_not_found');
  const h = harness({
    schemaVersion: 3,
    appendStreamError: gone('chat.appendStream'),
    stopStreamError: gone('chat.stopStream'),
    updateError: gone('chat.update'),
    deleteError: gone('chat.delete'),
  });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    // Slack has forgotten the stream message by the time the answer is ready.

    const presenter = new WebClientPresenter(h.client, {
      channelId: ROOT.channelId,
      threadTs: ROOT.threadTs,
      agentName: 'Chickpea',
      agentId: 'agent_default',
      userId: ROOT.requesterUserId,
      workspaceId: ROOT.workspaceId,
    }, undefined, { agentViewPresentation: h.presentation });
    await presenter.deliverFinal('Opened acme/app#12.', 'markdown');

    const posts = h.calls.filter((call) => call.method === 'chat.postMessage');
    assert.equal(posts.length, 1, 'the final posts once as a fresh message');
    assert.equal(posts[0]?.input.thread_ts, ROOT.threadTs);
    assert.match(JSON.stringify(posts[0]?.input), /Opened acme\/app#12/);
    assert.ok(posts[0]?.input.client_msg_id, 'the fresh post keeps the terminal idempotency key');
    assert.equal(h.calls.filter((call) => call.method === 'chat.delete').length, 1,
      'the empty shell is cleaned up best-effort');
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'artifact_delivered');
    assert.equal(stored?.stream.messageTs, '1785700100.000950');

    // A replayed final (another attempt) writes nothing more.
    const callsAfter = h.calls.length;
    await presenter.deliverFinal('Opened acme/app#12.', 'markdown');
    assert.equal(h.calls.length, callsAfter);
  } finally {
    h.db.close();
  }
});

test('a concurrent row write while Slack opens a stream never loses its coordinate', async () => {
  let h!: ReturnType<typeof harness>;
  let raced = false;
  h = harness({
    schemaVersion: 3,
    duringStartStream: () => {
      // The working indicator's status receipt lands mid-request.
      if (raced) return;
      raced = true;
      applyPresentationMutation(h, { kind: 'select_activity_projection', surface: 'assistant_status' });
      applyPresentationMutation(h, {
        kind: 'record_activity_receipt',
        operationId: `activity_${h.runId}_1`,
        certainty: 'acknowledged',
      });
    },
  });
  try {
    await streamFirstChunkThenDegrade(h, LONG_TRIAGE_ANSWER);
    assert.equal(raced, true);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.stream.state, 'streaming', 'the stream Slack opened is recorded, not unknown');
    assert.equal(stored?.stream.messageTs, '1785700100.000201');
    await h.presentation.finalize(LONG_TRIAGE_ANSWER, 'markdown', 'complete', observer([]));
    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1);
    assert.equal(h.calls.filter((call) => call.method === 'chat.stopStream').length, 1);
    assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');
  } finally {
    h.db.close();
  }
});

test('an activity receipt while Slack seals a failure does not cause a second delivery', async () => {
  const h = harness({
    schemaVersion: 3,
    duringStopStream: () => applyPresentationMutation(h, {
      kind: 'record_activity_receipt', operationId: `activity_${h.runId}_1`, certainty: 'acknowledged',
    }),
  });
  try {
    applyPresentationMutation(h, { kind: 'select_activity_projection', surface: 'assistant_status' });
    const events: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 2; i++) {
      const result = await h.presentation.finalize('The work failed.', 'plain_text', 'error', observer(events));
      assert.ok(result.handled);
      assert.equal(result.messageTs, '1785700100.000201');
    }
    assert.deepEqual(h.calls.map(({ method }) => method), ['chat.startStream', 'chat.stopStream']);
    assert.deepEqual(events.filter(({ phase }) => phase === 'after').map(({ outcome }) => outcome), ['delivered']);
    const saved = h.store.get(h.runId);
    assert.ok(saved?.schemaVersion === 3 && saved.terminalDelivery.state === 'intended');
    assert.equal(saved.terminalDelivery.operation.certainty, 'acknowledged');
    assert.equal(saved.currentActivity?.operation.certainty, 'acknowledged');
  } finally { h.db.close(); }
});

test('a terminal abandoned while Slack seals the stream cannot be acknowledged by a stale writer', async () => {
  const h = harness({
    schemaVersion: 3,
    duringStopStream() {
      const saved = h.store.get(h.runId);
      assert.ok(saved?.schemaVersion === 3 && saved.terminalDelivery.state === 'intended');
      applyPresentationMutation(h, {
        kind: 'abandon_terminal_delivery', operationId: saved.terminalDelivery.operation.operationId,
      });
    },
  });
  try {
    await assert.rejects(h.presentation.finalize('Answer', 'markdown', 'complete', observer([])), /writer is stale/);
    const saved = h.store.get(h.runId);
    assert.ok(saved?.schemaVersion === 3 && saved.terminalDelivery.state === 'abandoned');
    assert.equal(saved.stream.state, 'finalizing');
  } finally { h.db.close(); }
});

for (const stuck of ['starting', 'unknown'] as const) {
  test(`${stuck === 'unknown' ? 'an' : 'a'} ${stuck} checklist stream with no coordinate delivers the final fresh instead of looping`, async () => {
    const h = harness({ schemaVersion: 3 });
    try {
      applyPresentationMutation(h, { kind: 'stream_start_intent' });
      if (stuck === 'unknown') {
        applyPresentationMutation(h, { kind: 'mark_unknown', degradationReason: 'unknown_effect' });
      }
      const presenter = new WebClientPresenter(h.client, {
        channelId: ROOT.channelId,
        threadTs: ROOT.threadTs,
        agentName: 'Chickpea',
        agentId: 'agent_default',
        userId: ROOT.requesterUserId,
        workspaceId: ROOT.workspaceId,
      }, undefined, { agentViewPresentation: h.presentation });
      await presenter.deliverFinal('Pushed both branches.', 'markdown');
      const posts = h.calls.filter((call) => call.method === 'chat.postMessage');
      assert.equal(posts.length, 1);
      assert.match(JSON.stringify(posts[0]?.input), /Pushed both branches/);
      assert.ok(posts[0]?.input.client_msg_id);
      assert.equal(h.calls.some((call) => call.method === 'chat.startStream'), false);
      assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');
      const callsAfter = h.calls.length;
      await presenter.deliverFinal('Pushed both branches.', 'markdown');
      assert.equal(h.calls.length, callsAfter, 'a replayed final writes nothing');
    } finally {
      h.db.close();
    }
  });
}

test('a lost stream on a presentation without terminal receipts still posts with an idempotency key', async () => {
  const h = harness({
    schemaVersion: 2,
    stopStreamError: slackPlatformError('message_not_found'),
    updateError: slackPlatformError('message_not_found'),
  });
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000411',
      flue: { instanceId: 'instance_v2_lost', submissionId: 'submission_v2_lost' } });
    const result = await h.presentation.finalize('Saved answer.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, false);
    if (result.handled) assert.fail('unreachable');
    assert.match(String(result.operationId), /^terminal_[0-9a-f]{24}$/);
    assert.equal(h.store.get(h.runId)?.stream.state, 'fallback');
  } finally {
    h.db.close();
  }
});

test('a V2 fresh final retried after an unknown post repeats the same idempotency key', async () => {
  const h = harness({
    schemaVersion: 2,
    stopStreamError: slackPlatformError('message_not_found'),
    updateError: slackPlatformError('message_not_found'),
  });
  try {
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000412',
      flue: { instanceId: 'instance_v2_retry', submissionId: 'submission_v2_retry' } });
    const first = await h.presentation.finalize('Saved answer.', 'markdown', 'complete', observer([]));
    // The fresh post's outcome was unknown; a later attempt finalizes again.
    const retry = await h.presentation.finalize('Saved answer.', 'markdown', 'complete', observer([]));
    if (first.handled || retry.handled) assert.fail('both route to the fresh post');
    assert.ok(first.operationId);
    assert.equal(retry.operationId, first.operationId);
  } finally {
    h.db.close();
  }
});

function freshFinalPresenter(h: ReturnType<typeof harness>) {
  return new WebClientPresenter(h.client, {
    channelId: ROOT.channelId,
    threadTs: ROOT.threadTs,
    agentName: 'Chickpea',
    agentId: 'agent_default',
    userId: ROOT.requesterUserId,
    workspaceId: ROOT.workspaceId,
  }, undefined, { agentViewPresentation: h.presentation });
}

test('a long turn closes its stream before Slack seals it, adds no note, and posts the final fresh once', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);

    h.advanceClock(3 * 60_000);
    assert.equal(await h.presentation.retireAgedStream(), false, 'a young stream stays open');
    h.advanceClock(90_000);
    assert.equal(await h.presentation.retireAgedStream(), true);
    const stop = h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.equal(stop.length, 1);
    assert.deepEqual(stop[0]!.input, { channel: ROOT.channelId, ts: '1785700100.000201' },
      'the stream ends as it stands: the working indicator says the work goes on');
    assert.equal(await h.presentation.retireAgedStream(), false, 'retirement happens once');

    // A 45-minute task later, the final posts once.
    h.advanceClock(40 * 60_000);
    const presenter = freshFinalPresenter(h);
    await presenter.deliverFinal('Opened acme/app#12.', 'markdown');
    const posts = h.calls.filter((call) => call.method === 'chat.postMessage');
    assert.equal(posts.length, 1, 'the final posts once as a fresh thread message');
    assert.equal(posts[0]?.input.thread_ts, ROOT.threadTs);
    assert.match(JSON.stringify(posts[0]?.input), /Opened acme\/app#12/);
    assert.ok(posts[0]?.input.client_msg_id);
    assert.equal(h.calls.filter((call) => call.method === 'chat.stopStream').length, 1);
    assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');

    const callsAfter = h.calls.length;
    await presenter.deliverFinal('Opened acme/app#12.', 'markdown');
    assert.equal(h.calls.length, callsAfter, 'a replayed final posts nothing');
  } finally {
    h.db.close();
  }
});

test('a final reaching an aged stream closes it and posts fresh without a failing stop', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    h.advanceClock(45 * 60_000);
    await freshFinalPresenter(h).deliverFinal('Done.', 'markdown');
    assert.deepEqual(
      h.calls.filter((call) => call.method.startsWith('chat.')).map((call) => call.method),
      ['chat.stopStream', 'chat.postMessage'],
    );
  } finally {
    h.db.close();
  }
});

test('a short turn keeps its streamed card and final answer in place', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    h.advanceClock(3 * 60_000);
    assert.equal(await h.presentation.retireAgedStream(), false);
    await freshFinalPresenter(h).deliverFinal('Done quickly.', 'markdown');
    assert.equal(h.calls.some((call) => call.method === 'chat.postMessage'), false);
    const stops = h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.equal(stops.length, 1);
    assert.match(JSON.stringify(stops[0]?.input), /Done quickly/);
  } finally {
    h.db.close();
  }
});

test('streaming_state_conflict on stop and recovery posts the final fresh instead of exhausting', async () => {
  const conflict = (operation: string) => new SlackTransportError(operation, 'streaming_state_conflict');
  const h = harness({
    schemaVersion: 3,
    stopStreamError: conflict('chat.stopStream'),
    updateError: conflict('chat.update'),
  });
  try {
    await prepareReceipt(h, {
      ...WORKSPACE_TARGET,
      receipt: { submissionId: WORKSPACE_TARGET.submissionId, acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: false, reason: 'effect_capable' },
    });
    openStream(h);
    await freshFinalPresenter(h).deliverFinal('Done.', 'markdown');
    assert.equal(h.calls.filter((call) => call.method === 'chat.postMessage').length, 1);
    assert.equal(h.calls.some((call) => call.method === 'chat.delete'), false,
      'a message that still exists is never deleted');
    assert.equal(h.store.get(h.runId)?.stream.state, 'artifact_delivered');
  } finally {
    h.db.close();
  }
});

test('a stopped ending seals an open stream with the note after its prefix, never an update or a second message', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(h, { kind: 'freeze_progressive_eligibility',
      eligibility: { allowed: true, reason: 'safe_early_release' } });
    applyPresentationMutation(h, { kind: 'stream_start_intent' });
    applyPresentationMutation(h, { kind: 'stream_started', messageTs: '1785700100.000201',
      flue: { instanceId: 'instance_stopped', submissionId: 'submission_stopped', messageId: 'message_stopped' } });
    applyPresentationMutation(h, { kind: 'append_intent', position: { batch: 5, index: 0 }, from: 0, to: 12, hash: 'a'.repeat(64) });
    applyPresentationMutation(h, { kind: 'append_acknowledged', cursor: 1, acknowledgedPrefixHash: 'a'.repeat(64) });
    const events: Array<Record<string, unknown>> = [];
    const note = 'Stopped by <@U_STOPPER>.';
    const result = await h.presentation.finalize(note, 'markdown', 'complete', observer(events), undefined, [], {
      stopped: true,
    });
    assert.deepEqual(result, { handled: true, messageTs: '1785700100.000201', text: note, closes: true });
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.stopStream']);
    const stop = h.calls[0]!.input;
    assert.deepEqual(stop.chunks, [{ type: 'markdown_text', text: `\n\n${note}` }]);
    assert.equal((stop.blocks as unknown[]).length, 1, 'one compact footer');
    assert.equal(events[0]?.approvedOutput, note);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion !== 3 || stored.terminalDelivery.state !== 'intended') {
      assert.fail('expected the stopped terminal');
    }
    assert.equal(stored.terminalDelivery.result, 'answer');
    assert.equal(stored.terminalDelivery.reason, 'stopped');
    assert.equal(stored.terminalDelivery.operation.certainty, 'acknowledged');
    assert.equal(stored.stream.presentationOutcome, 'progressive', 'the streamed prefix stays');
  } finally { h.db.close(); }
});

test('a stopped ending with no stream posts the note as the terminal message', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    const note = 'Stopped by <@U_STOPPER>.';
    await h.presentation.finalize(note, 'markdown', 'complete', observer([]), undefined, [], { stopped: true });
    assert.deepEqual(h.calls.map((call) => call.method), ['chat.startStream', 'chat.stopStream']);
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion === 3 && stored.terminalDelivery.state === 'intended'
      ? stored.terminalDelivery.reason
      : undefined, 'stopped');
  } finally { h.db.close(); }
});

test('a stopped run marks its unfinished plan rows skipped, never as an error', async () => {
  const h = harness({ schemaVersion: 3, tasks: ['Inspect bookings', 'Prepare chart', 'Share it'] });
  try {
    const first = h.store.get(h.runId)!;
    assert.equal(first.schemaVersion, 3);
    if (first.schemaVersion !== 3) return;
    await h.presentation.transitionMilestone({ taskId: first.plan!.tasks[0]!.id, to: 'in_progress' });
    await h.presentation.recordExecutionStopped();
    const stored = h.store.get(h.runId);
    assert.equal(stored?.schemaVersion, 3);
    if (stored?.schemaVersion !== 3) return;
    assert.deepEqual(stored.plan?.tasks.map((task) => [task.outcome, task.detail]), [
      ['skipped', 'Skipped: the run was stopped before this finished.'],
      ['skipped', 'Skipped: the run was stopped.'],
      ['skipped', 'Skipped: the run was stopped.'],
    ]);
    // Slack draws an error row as "Something went wrong" under the stop
    // note; a stop is intentional, so no row may project as an error.
    assert.deepEqual(stored.plan?.tasks.map((task) => task.status), ['complete', 'complete', 'complete']);
  } finally { h.db.close(); }
});

test('a refused run ends its open stream as shown, adds no text, and records it only once Slack accepts the stop', async () => {
  const h = harness({ schemaVersion: 3 });
  try {
    openStream(h);
    await h.presentation.sealStreamWithoutReply();
    const stops = () => h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.deepEqual(stops().map((call) => call.input), [{ channel: ROOT.channelId, ts: '1785700100.000201' }]);
    assert.equal(h.store.get(h.runId)!.stream.state, 'artifact_delivered', 'ended, not finalizing awaiting a repair');
    await h.presentation.sealStreamWithoutReply();
    assert.equal(stops().length, 1, 'an ended stream is not stopped again');
  } finally {
    h.db.close();
  }

  // A stop whose effect is unknown is not recorded: the row stays streaming
  // (Slack seals an idle stream itself), never finalizing awaiting a repair.
  const unknown = harness({ schemaVersion: 3, stopStreamError: new SlackTransportError('chat.stopStream', 'internal_error') });
  try {
    openStream(unknown);
    const before = unknown.store.get(unknown.runId)!;
    await assert.rejects(unknown.presentation.sealStreamWithoutReply());
    const row = unknown.store.get(unknown.runId)!;
    assert.equal(row.stream.state, 'streaming');
    assert.equal(row.repairRequired, before.repairRequired, 'no repair is claimed for it');
    assert.equal(row.projectionVersion, before.projectionVersion, 'nothing was recorded');
  } finally {
    unknown.db.close();
  }

  // A stream Slack already sealed is recorded as ended.
  const halted = harness({ schemaVersion: 3, stopStreamError: slackPlatformError('message_not_in_streaming_state') });
  try {
    openStream(halted);
    await halted.presentation.sealStreamWithoutReply();
    assert.equal(halted.store.get(halted.runId)!.stream.state, 'artifact_delivered');
  } finally {
    halted.db.close();
  }
});

test('a refused run closes a V2 native task card as failed while ending its stream', async () => {
  const h = harness({ schemaVersion: 2, native: true, tasks: ['Read the thread', 'Draft a reply'] });
  try {
    openStream(h);
    await h.presentation.sealStreamWithoutReply();
    const stop = h.calls.find((call) => call.method === 'chat.stopStream')!;
    const chunks = stop.input.chunks as Array<{ type: string; status?: string }>;
    assert.ok(chunks.length > 0);
    assert.ok(chunks.every((chunk) => chunk.type === 'task_update' && chunk.status === 'error'),
      'task updates only: no text is appended');
    const row = h.store.get(h.runId)!;
    assert.ok(row.plan?.tasks.every((task) => task.status === 'error'));
    assert.equal(row.stream.state, 'artifact_delivered');
  } finally {
    h.db.close();
  }
});

const HOST_RELEASE = { holdChars: 400 };
const ROTA = 'The synthetic rota lists three early shifts and one late handover. ';
const HOST_ANSWER = ROTA.repeat(10).trim();

/** A reply read through the host release relay, one word per text chunk. */
async function hostReleaseRead(h: ReturnType<typeof harness>, id = 'host') {
  const submissionId = `submission_${id}`;
  const messageId = `message_${id}`;
  const relay = await prepareReceipt(h, {
    instanceId: `instance_${id}`,
    receipt: { submissionId, acceptedAt: 'now', uid: 'uid' },
    eligibility: { allowed: true, reason: 'final_answer_release' },
  });
  assert.ok(relay);
  let batch = 0;
  const emit = (body: Record<string, unknown>) => relay.onEvent({
    conversationId: 'conversation', ...body, position: { batch: ++batch, index: 0 },
  } as Parameters<typeof relay.onEvent>[0]);
  return {
    relay,
    step: () => emit({ type: 'message-started', submissionId, messageId }),
    text(text: string) {
      for (const delta of text.split(/(?= )/)) emit({ type: 'message-delta', messageId, kind: 'text', delta });
    },
    tool: (toolName: string) => emit({ type: 'tool-input', messageId, toolCallId: `call_${batch}`, toolName, input: {} }),
    complete: () => emit({ type: 'message-completed', messageId }),
  };
}

/** Markdown Slack received on the stream; `appends: false` when every append was refused. */
function markdownSent(h: ReturnType<typeof harness>, { appends = true } = {}): string {
  return h.calls
    .filter((call) => call.method === 'chat.startStream' || (appends && call.method === 'chat.appendStream') ||
      call.method === 'chat.stopStream')
    .flatMap((call) => ((call.input.chunks ?? []) as Array<{ type: string; text?: string }>)
      .filter((chunk) => chunk.type === 'markdown_text').map((chunk) => chunk.text ?? ''))
    .join('');
}

// Defect caught: host release off in the presenter, so an answer waits for its
// terminal (or for a declaration the model never makes).
test('a host-released answer streams while the model writes and closes as the reply with one footer', async () => {
  const records: HostReleaseRecord[] = [];
  const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE, onHostRelease: (record) => records.push(record) });
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER.slice(0, 450));
    await until(() => h.calls.some((call) => call.method === 'chat.startStream'), 'the stream opens before the step ends');
    read.text(HOST_ANSWER.slice(450));
    read.complete();
    await read.relay.closeAndDrain();
    const stored = h.store.get(h.runId)!;
    assert.deepEqual(stored.schemaVersion === 3 ? stored.progressiveIntent.status : undefined, 'requested');

    const result = await h.presentation.finalize(HOST_ANSWER, 'markdown', 'complete', observer([]));
    assert.equal(result.handled, true);
    assert.equal(markdownSent(h), HOST_ANSWER);
    assert.deepEqual(h.calls.filter((call) => ['chat.update', 'chat.delete', 'chat.postMessage'].includes(call.method)), []);
    const stops = h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.equal(stops.length, 1);
    assert.deepEqual((stops[0]!.input.blocks as Array<{ type: string }>).map(({ type }) => type), ['context']);
    await h.presentation.markCanonicalFinalized();
    assert.equal(h.finalizationRecords[0]?.policyOutcome, 'host_released_progressive');
    assert.ok(h.marks().admissionToAnswerAckMs);
    assert.equal(h.marks().shownAnswerRetired, false);
    assert.deepEqual(records, [{ outcome: 'released' }]);
  } finally {
    h.db.close();
  }
});

for (const [kind, channelId] of [['DM', 'D_HOST_RELEASE'], ['Channel thread', 'C_HOST_RELEASE']] as const) {
  // Defect caught: a late tool leaving the preamble in Slack, corrected in
  // place with a marker, instead of deleting it and posting the final fresh.
  test(`a tool call after host-released text deletes it, and the final posts fresh with no marker (${kind})`, async () => {
    const records: HostReleaseRecord[] = [];
    const h = harness({
      schemaVersion: 3, answerRelease: HOST_RELEASE, root: { ...ROOT, channelId },
      onHostRelease: (record) => records.push(record),
    });
    try {
      const read = await hostReleaseRead(h);
      read.step();
      read.text(HOST_ANSWER.slice(0, 500));
      await until(() => h.calls.some((call) => call.method === 'chat.startStream'), 'the preamble streams');
      const streamTs = h.store.get(h.runId)!.stream.messageTs;
      assert.ok(streamTs);
      h.advanceClock(1_500);
      read.tool('web_search');
      await read.relay.closeAndDrain();
      const afterStart = h.calls.slice(h.calls.findIndex((call) => call.method === 'chat.startStream') + 1)
        .filter((call) => call.method !== 'chat.appendStream');
      assert.deepEqual(afterStart, [
        { method: 'chat.stopStream', input: { channel: channelId, ts: streamTs } },
        { method: 'chat.delete', input: { channel: channelId, ts: streamTs } },
      ]);
      assert.equal(h.store.get(h.runId)!.stream.state, 'fallback');

      const before = h.calls.length;
      const result = await h.presentation.finalize('The final answer, after the search.', 'markdown', 'complete', observer([]));
      assert.deepEqual(result, { handled: false, fallbackPresentation: true, operationId: result.handled ? undefined : result.operationId });
      assert.deepEqual(h.calls.slice(before), [], 'the caller posts the final fresh; nothing corrects the deleted stream');
      assert.equal(JSON.stringify(h.calls).includes('_Corrected_'), false);
      await h.presentation.markFallbackDelivered('1785700100.000999');
      await h.presentation.markCanonicalFinalized();
      assert.equal(h.finalizationRecords[0]?.policyOutcome, 'host_released_fallback');
      assert.deepEqual(records, [
        { outcome: 'released' },
        { outcome: 'retired', late: 'tool', retiredVisibleMs: 1_500 },
      ]);
    } finally {
      h.db.close();
    }
  });
}

for (const scenario of ['ack', 'Stop', 'attempt loss', 'pending plan', 'unknown', 'unsaved ack'] as const) {
  test(`a late tool during a host append: ${scenario}`, async () => {
    const response = Promise.withResolvers<void>();
    const records: HostReleaseRecord[] = [];
    const abort = new AbortController();
    let stopped = false;
    let card = false;
    const h = harness({
      schemaVersion: 3, answerRelease: HOST_RELEASE, cancelled: () => stopped, attemptSignal: abort.signal,
      ...(scenario === 'pending plan' ? { tasks: ['Read the rota', 'Check the handover'] } : {}),
      onTaskCardStreamed: () => { card = true; },
      onHostRelease: record => records.push(record),
    });
    const append = h.client.chat.appendStream;
    h.client.chat.appendStream = async input => {
      const result = await append(input);
      await response.promise;
      return result;
    };
    try {
      const reader = await hostReleaseRead(h);
      reader.step();
      reader.text(HOST_ANSWER.slice(0, 480));
      await until(() => !!h.store.get(h.runId)?.stream.acknowledgedByteLength, 'start accepted');
      reader.text(HOST_ANSWER.slice(480));
      await until(() => h.calls.some(call => call.method === 'chat.appendStream'), 'append sent');
      const { messageTs, pendingAppend } = h.store.get(h.runId)!.stream;
      assert.ok(messageTs && pendingAppend);
      reader.tool('web_search');
      const drain = reader.relay.closeAndDrain();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(h.calls.map(c => c.method), ['chat.startStream', 'chat.appendStream']);
      if (scenario === 'Stop') stopped = true;
      if (scenario === 'attempt loss') abort.abort();
      if (scenario === 'unsaved ack') {
        const transition = h.presentationState.transitionRunPresentation;
        h.presentationState.transitionRunPresentation = async input => {
          if (input.mutation.kind === 'append_acknowledged') throw new Error('journal unavailable');
          return transition(input);
        };
      }
      if (scenario === 'unknown') response.reject(new Error('connection lost'));
      else response.resolve();
      await drain;

      const methods = () => h.calls.slice(2).map(c => c.method);
      if (scenario === 'attempt loss' || scenario === 'Stop') {
        assert.deepEqual(methods(), [], 'retirement must leave the stream open');
        const stream = h.store.get(h.runId)!.stream;
        assert.equal(stream.state, 'streaming');
        assert.equal(stream.acknowledgedByteLength, pendingAppend.to);
        assert.equal(h.marks().shownAnswerRetired, false);
        if (scenario === 'attempt loss') return;
        await h.presentation.finalize('Stopped.', 'markdown', 'complete', observer([]), undefined, [], { stopped: true });
        assert.deepEqual(methods(), ['chat.stopStream']);
        assert.match(markdownSent(h), /Stopped\.$/);
        const row = h.store.get(h.runId);
        assert.ok(row?.schemaVersion === 3 && row.terminalDelivery.state === 'intended');
        assert.equal(row.terminalDelivery.reason, 'stopped');
        assert.equal(h.marks().shownAnswerRetired, false);
      } else {
        const presenter = freshFinalPresenter(h);
        // Change only the suffix Slack acknowledged but the journal missed.
        const final = scenario === 'unsaved ack'
          ? HOST_ANSWER.slice(0, pendingAppend.from) + 'Changed.'
          : 'The handover is at noon.';
        await presenter.deliverFinal(final, 'markdown');
        await presenter.deliverFinal(final, 'markdown');
        assert.deepEqual(methods(), scenario === 'ack' ? ['chat.stopStream', 'chat.delete', 'chat.postMessage']
          : ['chat.stopStream', 'chat.update']);
        assert.equal(h.calls[2]!.input.ts, messageTs);
        assert.equal(h.calls[3]!.input.ts, messageTs);
        assert.ok(JSON.stringify(h.calls.at(-1)!.input).includes(final));
        assert.equal(JSON.stringify(h.calls).includes('_Corrected_'), scenario === 'pending plan');
        if (scenario === 'pending plan') {
          assert.equal(card, false);
          assert.equal(records.at(-1)?.outcome, 'corrected');
        }
        assert.equal(h.marks().shownAnswerRetired, true);
      }
      assert.equal(h.calls.flatMap(c => (c.input.blocks ?? []) as { type: string }[])
        .filter(b => b.type === 'context').length, 1);
      assert.equal(h.store.get(h.runId)?.stream.pendingAppend, undefined);
    } finally {
      response.resolve();
      h.db.close();
    }
  });
}

test('a failed correction does not count as a retirement until Slack accepts the update', async () => {
  const controls: NonNullable<Parameters<typeof harness>[0]> = {
    schemaVersion: 3, answerRelease: HOST_RELEASE, tasks: ['Check the rota', 'Report back'],
    updateError: new Error('lost update'),
  };
  const h = harness(controls);
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER);
    await until(() => !!h.store.get(h.runId)?.stream.acknowledgedByteLength, 'start accepted');
    read.tool('web_search');
    await read.relay.closeAndDrain();
    const finish = () => h.presentation.finalize('New answer.', 'markdown', 'complete', observer([]));
    await assert.rejects(finish(), /lost update/);
    assert.equal(h.marks().shownAnswerRetired, false);
    controls.updateError = undefined;
    await finish();
    assert.equal(h.marks().shownAnswerRetired, true);
    assert.equal(h.calls.filter(c => c.method === 'chat.postMessage').length, 0);
  } finally { h.db.close(); }
});

for (const changed of [false, true]) {
  test('an orphaned append recovers on its coordinate, acknowledged prefix changed: ' + changed, async () => {
    const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE });
    try {
      const read = await hostReleaseRead(h);
      read.step();
      read.text(HOST_ANSWER);
      await read.relay.suspendAndDrain();
      const { messageTs, acknowledgedByteLength: from } = h.store.get(h.runId)!.stream;
      assert.ok(messageTs && from > 0);
      applyPresentationMutation(h, { kind: 'append_intent', position: { batch: 500, index: 0 },
        from, to: from + 1, hash: 'a'.repeat(64) });
      const marks = new AnswerMarks();
      const resumed = new SlackAgentViewPresentation({
        state: h.presentationState, runId: h.runId, runFencingToken: 0, client: h.client, answerMarks: marks,
        now: () => HARNESS_START_MS, footer: { agentName: 'Chickpea', agentId: 'agent_default' },
      });
      await resumed.finalize(changed ? 'Different answer.' : HOST_ANSWER, 'markdown', 'complete', observer([]));
      assert.deepEqual(h.calls.slice(-2).map(c => [c.method, c.input.ts]),
        [['chat.stopStream', messageTs], ['chat.update', messageTs]]);
      assert.equal(marks.fields(at => at).shownAnswerRetired, changed);
    } finally { h.db.close(); }
  });
}

test('a tool in the release batch drops unshown text without counting a retirement', async () => {
  const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE });
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER);
    read.tool('web_search');
    await read.relay.closeAndDrain();
    assert.equal(h.marks().admissionToAnswerAckMs, undefined);
    assert.deepEqual(h.calls, []);
    await freshFinalPresenter(h).deliverFinal('Finished.', 'markdown');
    assert.equal(h.marks().shownAnswerRetired, false);
  } finally { h.db.close(); }
});

// Defect caught: a retirement Slack refused logged as a deletion, with a
// visible time that ends while Slack still shows the text.
test('a retirement Slack refuses reports no visible time, and the final finishes the deletion', async () => {
  const records: HostReleaseRecord[] = [];
  const controls: NonNullable<Parameters<typeof harness>[0]> = {
    schemaVersion: 3, answerRelease: HOST_RELEASE,
    onHostRelease: (record) => records.push(record),
  };
  const h = harness(controls);
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER.slice(0, 500));
    await until(() => h.calls.some((call) => call.method === 'chat.startStream'), 'the preamble streams');
    const streamTs = h.store.get(h.runId)!.stream.messageTs;
    assert.ok(streamTs);
    controls.stopStreamError = Object.assign(new Error('ratelimited'), { code: ErrorCode.RateLimitedError, retryAfter: 1 });
    h.advanceClock(1_500);
    read.tool('web_search');
    await read.relay.closeAndDrain();
    assert.equal(h.calls.some((call) => call.method === 'chat.delete'), false, 'the stop was refused, so nothing was deleted');
    assert.equal(h.store.get(h.runId)!.stream.priorStreamMessageTs, streamTs, 'the coordinate waits for the final');
    assert.deepEqual(records, [{ outcome: 'released' }, { outcome: 'retired', late: 'tool' }]);

    controls.stopStreamError = undefined;
    const result = await h.presentation.finalize('The final answer, after the search.', 'markdown', 'complete', observer([]));
    assert.equal(result.handled, false);
    assert.deepEqual(h.calls.slice(-2), [
      { method: 'chat.stopStream', input: { channel: ROOT.channelId, ts: streamTs } },
      { method: 'chat.delete', input: { channel: ROOT.channelId, ts: streamTs } },
    ]);
    assert.equal(h.store.get(h.runId)!.stream.priorStreamMessageTs, undefined);
  } finally {
    h.db.close();
  }
});

// Defect caught: deleting a stream that carries the native task card, which
// takes the card with it.
test('a tool call after host-released text on a task-card stream keeps the card and the final corrects it', async () => {
  const records: HostReleaseRecord[] = [];
  const h = harness({
    schemaVersion: 3, tasks: ['Search the docs', 'Write the answer'], answerRelease: HOST_RELEASE,
    onHostRelease: (record) => records.push(record),
  });
  try {
    const persisted = h.store.get(h.runId);
    assert.ok(persisted?.plan);
    await h.presentation.transitionMilestone({ taskId: persisted.plan.tasks[0]!.id, to: 'in_progress' });
    const read = await hostReleaseRead(h, 'card');
    assert.equal(h.calls.filter((call) => call.method === 'chat.startStream').length, 1, 'the card opened the stream');
    read.step();
    read.text(HOST_ANSWER.slice(0, 500));
    await until(() => markdownSent(h).length > 0, 'the released text appends onto the card');
    read.tool('web_search');
    await read.relay.closeAndDrain();
    assert.equal(h.calls.some((call) => call.method === 'chat.delete'), false);
    assert.equal(h.store.get(h.runId)!.stream.state, 'streaming');

    await h.presentation.finalize('A different final answer.', 'markdown', 'complete', observer([]));
    assert.equal(h.calls.some((call) => call.method === 'chat.delete'), false);
    assert.ok(JSON.stringify(h.calls).includes('_Corrected_'), 'today\'s correction path');
    assert.deepEqual(records, [{ outcome: 'released' }, { outcome: 'corrected', late: 'tool' }]);
    assert.equal(h.marks().shownAnswerRetired, true);
  } finally {
    h.db.close();
  }
});

test('a table closes a host-released answer in the stop call\'s blocks', async () => {
  const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE });
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER);
    read.complete();
    await read.relay.closeAndDrain();
    await h.presentation.finalize(HOST_ANSWER, 'markdown', 'complete', observer([]), {
      caption: 'Synthetic rota',
      presentation: 'explore',
      columns: [{ header: 'Shift' }, { header: 'Hours', type: 'number' }],
      rows: Array.from({ length: 7 }, (_, index) => [`Shift ${index + 1}`, 8 - index]),
    });
    const stops = h.calls.filter((call) => call.method === 'chat.stopStream');
    assert.equal(stops.length, 1);
    assert.deepEqual((stops[0]!.input.blocks as Array<{ type: string }>).map(({ type }) => type), ['data_table', 'context']);
    assert.equal(markdownSent(h), HOST_ANSWER);
  } finally {
    h.db.close();
  }
});

// Defect caught: a rate-limited append ending a host-released stream, or its
// text lost, instead of the terminal carrying the rest.
test('a rate-limited append keeps the host-released stream and the terminal carries the rest', async () => {
  const h = harness({
    schemaVersion: 3, answerRelease: HOST_RELEASE,
    appendStreamError: Object.assign(new Error('ratelimited'), { code: ErrorCode.RateLimitedError, retryAfter: 1 }),
  });
  try {
    const read = await hostReleaseRead(h);
    read.step();
    read.text(HOST_ANSWER.slice(0, 450));
    await until(() => h.calls.some((call) => call.method === 'chat.startStream'), 'the stream opens');
    read.text(HOST_ANSWER.slice(450));
    await until(() => h.calls.some((call) => call.method === 'chat.appendStream'), 'an append was tried');
    read.complete();
    await read.relay.closeAndDrain();
    await h.presentation.finalize(HOST_ANSWER, 'markdown', 'complete', observer([]));
    assert.equal(markdownSent(h, { appends: false }), HOST_ANSWER, 'Slack shows the whole answer once');
    assert.deepEqual(h.calls.filter((call) => call.method === 'chat.update' || call.method === 'chat.delete'), []);
    await h.presentation.markCanonicalFinalized();
    assert.ok((h.finalizationRecords[0]?.appendBudget?.rateLimited ?? 0) >= 1);
  } finally {
    h.db.close();
  }
});

// Defect caught: the setting deciding a resumed read whose intent the model's
// declaration already requested, or a host release resumed with the setting off.
test('the durable intent, not the setting, decides which relay a resumed read gets', async () => {
  const declared = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE });
  try {
    applyPresentationMutation(declared, { kind: 'freeze_progressive_eligibility', eligibility: { allowed: true, reason: 'final_answer_release' } });
    applyPresentationMutation(declared, { kind: 'progressive_intent_candidate', toolCallId: 'stream_call_1' });
    const relay = await declared.presentation.prepareReceipt({
      instanceId: 'instance_declared', receipt: { submissionId: 'submission_declared', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.equal(relay?.constructor.name, 'ReceiptScopedTextRelay');
  } finally {
    declared.db.close();
  }
  const resumed = harness({ schemaVersion: 3 });
  try {
    applyPresentationMutation(resumed, { kind: 'freeze_progressive_eligibility', eligibility: { allowed: true, reason: 'final_answer_release' } });
    applyPresentationMutation(resumed, { kind: 'progressive_intent_candidate', toolCallId: 'host_release' });
    applyPresentationMutation(resumed, { kind: 'progressive_intent_requested', toolCallId: 'host_release' });
    const relay = await resumed.presentation.prepareReceipt({
      instanceId: 'instance_resumed', receipt: { submissionId: 'submission_resumed', acceptedAt: 'now', uid: 'uid' },
      eligibility: { allowed: true, reason: 'final_answer_release' },
    });
    assert.equal(relay?.constructor.name, 'HostReleaseRelay');
  } finally {
    resumed.db.close();
  }
});

for (const boundary of ['stream_start_intent', 'append_intent']) {
  test('Stop after the ' + boundary + ' write prevents any further Slack bytes', async () => {
    let stopped = false;
    const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE, cancelled: () => stopped });
    try {
      const read = await hostReleaseRead(h);
      const transition = h.presentationState.transitionRunPresentation;
      h.presentationState.transitionRunPresentation = async input => {
        const row = await transition(input);
        if (input.mutation.kind === boundary && (boundary === 'stream_start_intent' ||
            (input.mutation.kind === 'append_intent' && input.mutation.from > 0))) stopped = true;
        return row;
      };
      read.step();
      read.text(HOST_ANSWER.slice(0, 500));
      if (boundary === 'append_intent') {
        await until(() => !!h.store.get(h.runId)?.stream.acknowledgedByteLength, 'first ack');
        read.text(HOST_ANSWER.slice(500));
        await until(() => stopped, 'append intent');
      }
      await read.relay.closeAndDrain();
      assert.ok(stopped);
      assert.equal(h.calls.filter(call => call.method === 'chat.startStream').length, boundary === 'append_intent' ? 1 : 0);
      assert.equal(h.calls.filter(call => call.method === 'chat.appendStream').length, 0);
      assert.equal(h.store.get(h.runId)?.stream.pendingAppend, undefined);
    } finally { h.db.close(); }
  });
}

const journal = ['progressive_intent_candidate', 'progressive_intent_requested', 'stream_start_intent',
  'chat.startStream', 'stream_started', 'append_intent', 'append_acknowledged', 'append_intent', 'chat.appendStream', 'append_acknowledged'];
for (const [cut, boundary] of journal.entries()) {
  test('a lost response at journal boundary ' + cut + ' (' + boundary + ') cannot send ahead or replay', async () => {
    const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE });
    try {
      const read = await hostReleaseRead(h);
      const seen: string[] = [];
      const hit = (name: string) => {
        if (!journal.includes(name)) return;
        seen.push(name);
        if (seen.length === cut + 1) throw new Error('lost response');
      };
      const transition = h.presentationState.transitionRunPresentation;
      h.presentationState.transitionRunPresentation = async input => {
        const row = await transition(input);
        hit(input.mutation.kind);
        return row;
      };
      for (const method of ['startStream', 'appendStream'] as const) {
        const chat = h.client.chat as unknown as Record<string, (input: unknown) => Promise<unknown>>;
        const call = chat[method]!;
        chat[method] = async input => {
          const result = await call(input);
          hit('chat.' + method);
          return result;
        };
      }
      read.step();
      read.text(HOST_ANSWER.slice(0, 500));
      if (cut > 6) {
        await until(() => seen.length >= 7, 'start acknowledged');
        read.text(HOST_ANSWER.slice(500));
        await until(() => seen.length >= cut + 1, 'append reached');
      }
      await read.relay.closeAndDrain();
      assert.deepEqual(seen, journal.slice(0, cut + 1));
      assert.equal(h.calls.filter(c => c.method === 'chat.startStream').length, cut < 3 ? 0 : 1);
      assert.equal(h.calls.filter(c => c.method === 'chat.appendStream').length, cut < 8 ? 0 : 1);
    } finally { h.db.close(); }
  });
}

test('a host attempt lost during start leaves recovery in charge and accepts no text', async () => {
  const abort = new AbortController();
  const h = harness({ schemaVersion: 3, answerRelease: HOST_RELEASE, attemptSignal: abort.signal });
  try {
    const read = await hostReleaseRead(h);
    const transition = h.presentationState.transitionRunPresentation;
    h.presentationState.transitionRunPresentation = async input => {
      const row = await transition(input);
      if (input.mutation.kind === 'stream_start_intent') abort.abort();
      return row;
    };
    read.step();
    read.text(HOST_ANSWER);
    const summary = await read.relay.closeAndDrain();
    assert.equal(abort.signal.aborted, true);
    assert.equal(h.store.get(h.runId)?.stream.state, 'starting');
    assert.equal(h.calls.some(call => call.method === 'chat.startStream'), false);
    assert.equal(summary.acceptedBytes, 0);
    assert.equal(summary.acceptedChunks, 0);
  } finally { h.db.close(); }
});
