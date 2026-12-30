import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { ErrorCode, type WebClient } from '@slack/web-api';

import { isDeliveredOnboardingReply } from '../src/admin/onboarding-proof.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { configureHostedActivity, resetHostedActivityForTests } from '../src/config/hosted-activity.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import {
  configurePlatformFunding,
  resetPlatformFundingForTests,
  type CreditBackReason,
  type RunRef,
} from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import {
  createLedgerSlackRunHandler,
  type LedgerSlackTurnExecutor,
} from '../src/slack/ledger-turn-driver.ts';
import { MAX_SLACK_ATTACHMENTS, parseAttachmentFileIds } from '../src/slack/attachment-file-ids.ts';
import { AgentPromptFailure, AgentReplyReadInterrupted } from '../src/slack/flue-dispatch.ts';
import { SlackInstallationUnavailableError } from '../src/slack/installation-execution.ts';
import { MAX_POST_DISPATCH_ATTEMPTS, replayTextForTurnProgress, TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { slackClientMessageId } from '../src/slack/transport/message-id.ts';
import { serializeThreadImageRecords } from '../src/slack/thread-images.ts';
import { serializeAdmittedSlackListIds } from '../src/slack/lists/admission.ts';
import {
  SlackRunPresentationStoreLogic,
  type SlackPresentationMutation,
  type SlackRunPresentation,
} from '../src/slack/run-presentations.ts';
import type { SlackPresentationStatePort } from '../src/slack/agent-view-presentation.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { opaqueId } from '../src/work/admission.ts';
import { ShadowWorkLifecycle } from '../src/work/lifecycle.ts';
import { prepareSubmitRun, type SubmitRunInput } from '../src/work/submit-run.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import type { WorkStore } from '../src/work/types.ts';
import type { UsageMicros } from '../src/usage/usage-display.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { captureSlackIdentityOperationalEvents } from './helpers/slack-identity-observability.ts';
import {
  ARTIFACT_UNDELIVERED_NOTE,
  DURABLE_RECOVERY_FAILURE_TEXT,
  rejectedFileFallbackPayload,
} from '../src/slack/web-client-presenter.ts';

const NOW = 1_940_000_000_000;
const CREDITED_BACK = 'Usage for this reply was credited back to your plan.';

test('a memory receipt survives durable settlement storage with legacy receipts still readable', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    for (const [index, summary] of [undefined, 'I updated my memory to use readable dates.'].entries()) {
      const id = `memory-replay-${index}`;
      turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
      turns.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: turn(), assignment: assignment(), instructions: 'Test memory.', memoryEpoch: 1,
      }));
      turns.prepareFlueDispatch(id, 'Test memory.', { generation: id });
      turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
      const memoryUpdate = {
        operationId: id, revision: 1, ...(summary ? { summary, preservesContext: true as const, chainedFrom: 0 } : {}),
      };
      turns.recordFlueSettlement(id, { outcome: 'completed', settledAt: NOW, result: {
        text: 'Hidden old draft', memoryUpdate, requestedModel: null, returnedModel: null,
        reportedUsage: null, usageCompleteness: 'not_reported',
      } });
      const restored = turns.getFlueSettlement(id);
      assert.equal(restored?.outcome, 'completed');
      // Older receipts also stored summary, preservesContext and chainedFrom; reading drops them.
      assert.deepEqual(restored?.outcome === 'completed' ? restored.result.memoryUpdate : undefined,
        { operationId: id, revision: 1 });
    }
  } finally { db.close(); }
});

test('a settlement an older host stored with a chained memory receipt re-records without a conflict', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const id = 'memory-chained-replay';
    turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Test memory.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Test memory.', { generation: id });
    turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    const settlement = { outcome: 'completed' as const, settledAt: NOW, result: {
      text: 'The answer.', memoryUpdate: { operationId: id, revision: 2, chainedFrom: 1 }, requestedModel: null,
      returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported' as const,
    } };
    // The row as the older host wrote it, chain mark included.
    db.run('UPDATE turn_jobs SET flue_settlement_json = ? WHERE id = ?', JSON.stringify(settlement), id);
    const recorded = turns.recordFlueSettlement(id, settlement);
    assert.deepEqual(recorded.outcome === 'completed' ? recorded.result.memoryUpdate : undefined,
      { operationId: id, revision: 2 });
    assert.equal(turns.getFlueSettlement(id)?.outcome, 'completed', 'the replay matched the stored settlement');
  } finally { db.close(); }
});

test('the coding model a worker ran on and its usage survive durable settlement storage', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const id = 'coding-worker-replay';
    const codingWorkerUsage = [{
      schemaVersion: 1 as const, toolCallId: 'call-1', model: 'openai/gpt-6', status: 'completed' as const,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 }, settledAt: NOW - 1_000,
    }];
    turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Test coding.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Test coding.', { generation: id });
    turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    turns.recordFlueSettlement(id, { outcome: 'completed', settledAt: NOW, result: {
      text: 'Opened the pull request.', codingModel: 'openai/gpt-6', codingWorkerUsage, requestedModel: null,
      returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported',
    } });
    const restored = turns.getFlueSettlement(id);
    assert.equal(restored?.outcome === 'completed' ? restored.result.codingModel : undefined, 'openai/gpt-6');
    // A replayed delivery records the same worker usage the first one did.
    assert.deepEqual(restored?.outcome === 'completed' ? restored.result.codingWorkerUsage : undefined, codingWorkerUsage);
  } finally { db.close(); }
});

test('one-hour cache writes survive durable settlement storage', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const id = 'one-hour-cache-replay';
    const reportedUsage = {
      inputTokens: 231, outputTokens: 732, cacheReadTokens: 85_706, cacheWriteTokens: 15_654,
      cacheWrite1hTokens: 15_654, totalTokens: 102_323,
    };
    const codingWorkerUsage = [{
      schemaVersion: 1 as const, toolCallId: 'call-1', model: 'anthropic/claude-haiku-4-5', status: 'completed' as const,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 40, cacheWrite1h: 40, totalTokens: 55 }, settledAt: NOW - 1_000,
    }];
    turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Test usage.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Test usage.', { generation: id });
    turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    turns.recordFlueSettlement(id, { outcome: 'completed', settledAt: NOW, result: {
      text: 'Answered.', codingModel: 'anthropic/claude-haiku-4-5', codingWorkerUsage,
      requestedModel: 'anthropic/claude-haiku-4-5', returnedModel: null, reportedUsage, usageCompleteness: 'complete',
    } });
    const restored = turns.getFlueSettlement(id);
    // A replayed delivery prices the turn and its worker as the first one did.
    assert.deepEqual(restored?.outcome === 'completed' ? restored.result.reportedUsage : undefined, reportedUsage);
    assert.deepEqual(restored?.outcome === 'completed' ? restored.result.codingWorkerUsage : undefined, codingWorkerUsage);
  } finally { db.close(); }
});

test('a failed settlement keeps the tools its run called through durable storage', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    for (const toolCallCount of [undefined, 3]) {
      const id = `tool-count-replay-${toolCallCount ?? 0}`;
      turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
      turns.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: turn(), assignment: assignment(), instructions: 'Test tools.', memoryEpoch: 1,
      }));
      turns.prepareFlueDispatch(id, 'Test tools.', { generation: id });
      turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
      const settlement = {
        outcome: 'failed' as const, settledAt: NOW, failureKind: 'invalid-output' as const,
        ...(toolCallCount ? { toolCallCount } : {}),
      };
      turns.recordFlueSettlement(id, settlement);
      assert.deepEqual(turns.getFlueSettlement(id), settlement);
    }
    for (const toolCallCount of [0, -1, 1.5, '2']) {
      assert.throws(() => turns.recordFlueSettlement('tool-count-replay-0', {
        outcome: 'failed', settledAt: NOW, failureKind: 'invalid-output', toolCallCount,
      } as never), /tool call count/, String(toolCallCount));
    }
    assert.throws(() => turns.recordFlueSettlement('tool-count-replay-0', {
      outcome: 'completed', settledAt: NOW, toolCallCount: 1, result: {
        text: 'Answered.', requestedModel: null, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported',
      },
    } as never), /outcome is invalid/);
  } finally { db.close(); }
});

test('a daily-limit settlement keeps its scope and resume time through durable storage, and no other kind has one', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const id = 'daily-limit-replay';
    turns.enqueue({ id, evtKey: id, msgKey: id, turn: turn(), assignment: assignment() });
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Test the limit.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Test the limit.', { generation: id });
    turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: '2026-08-01T12:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    const dailyLimit = { scope: 'workspace', resumesAt: 1_793_836_800_000 };
    const failed = (fields: Record<string, unknown>) => ({ outcome: 'failed', settledAt: NOW, ...fields });
    for (const malformed of [
      failed({ failureKind: 'daily-limit' }),
      failed({ failureKind: 'daily-limit', resumesAt: dailyLimit.resumesAt }),
      ...[0, -1, 1.5, '1793836800000', null].map((resumesAt) =>
        failed({ failureKind: 'daily-limit', dailyLimit: { ...dailyLimit, resumesAt } })),
      ...['team', '', null].map((scope) => failed({ failureKind: 'daily-limit', dailyLimit: { ...dailyLimit, scope } })),
      failed({ failureKind: 'daily-limit', dailyLimit: { ...dailyLimit, kind: 'daily_limit' } }),
      failed({ failureKind: 'credits-exhausted', dailyLimit }),
      {
        outcome: 'completed', settledAt: NOW, dailyLimit, result: {
          text: 'Answered.', requestedModel: null, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported',
        },
      },
    ]) {
      assert.throws(() => turns.recordFlueSettlement(id, malformed as never), /daily limit|outcome is invalid|unknown field/i,
        JSON.stringify(malformed));
    }
    const settlement = {
      outcome: 'failed' as const, settledAt: NOW, failureKind: 'daily-limit' as const,
      dailyLimit: { scope: 'fleet' as const, resumesAt: 1_793_836_800_000 },
    };
    turns.recordFlueSettlement(id, settlement);
    assert.deepEqual(turns.getFlueSettlement(id), settlement);
  } finally { db.close(); }
});

test('pull request recovery uses descriptive link text', () => {
  assert.equal(replayTextForTurnProgress({
    pullRequest: {
      number: 42,
      url: 'https://github.com/chickpea/slack-flue/pull/42',
      repository: 'chickpea/slack-flue',
    },
  }), 'Pull request #42 is already open: [View pull request](https://github.com/chickpea/slack-flue/pull/42)');
});

test('activated direct-message dispatch preserves DM kind without channel_type', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const dmTurn: NormalizedSlackTurn = {
      ...turn(),
      channelId: 'D_canary',
      messageTs: '100.009',
      threadTs: '100.009',
      sessionThreadTs: 'dm',
      source: 'dm_message',
    };
    const dmAssignment: ResolvedAssignment = {
      ...assignment(),
      channelId: 'D_canary',
      runtimeContract: 'chickpea-v1',
      ownerIncarnation: 2,
    };
    turns.enqueue({
      id: 'turn_activated-dm',
      evtKey: 'evt_activated-dm',
      msgKey: 'msg_activated-dm',
      turn: dmTurn,
      assignment: dmAssignment,
    });
    turns.freezeRuntimePlan('turn_activated-dm', compileRuntimePlanV2({
      turn: dmTurn,
      assignment: dmAssignment,
      instructions: 'Frozen DM instructions.',
      memoryEpoch: 1,
    }));

    const envelope = turns.prepareFlueDispatch(
      'turn_activated-dm',
      'Answer the direct message.',
      { generation: 'dm-generation' },
    );

    assert.equal(envelope.schemaVersion, 2);
    if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
    assert.equal(envelope.message.attributes.threadTs, '100.009');
    assert.equal(envelope.message.attributes.conversationKind, 'im');
    assert.equal(envelope.message.attributes.requesterText, dmTurn.text);
    assert.equal(envelope.initialData?.conversation.threadTs, '100.009');
  } finally {
    db.close();
  }
});

test('a Flue Slack signal carries requester text only for a person\'s own message', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const dispatchAttributes = (id: string, signalTurn: NormalizedSlackTurn) => {
      turns.enqueue({ id, evtKey: `evt_${id}`, msgKey: `msg_${id}`, turn: signalTurn, assignment: assignment() });
      turns.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: signalTurn, assignment: assignment(), instructions: 'Frozen instructions.', memoryEpoch: 1,
      }));
      const envelope = turns.prepareFlueDispatch(id, 'Answer the message.', { generation: id });
      if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
      assert.deepEqual(turns.getDispatchEnvelope(id), envelope, 'a retry dispatches the same signal');
      return envelope.message.attributes;
    };
    const ask = {
      fromAgentId: 'agent_finance', fromAgentName: 'Finance', fromAgentHandle: 'finance',
      originMessageTs: '100.001',
    };

    assert.equal(dispatchAttributes('turn_person-signal', turn()).requesterText, turn().text);
    const long = dispatchAttributes('turn_long-signal', {
      ...turn(), eventId: 'Ev_canary_long', messageTs: '100.004', text: 'x'.repeat(40_001),
    });
    assert.equal(long.requesterText, 'x'.repeat(40_000));
    const coAddressed = dispatchAttributes('turn_co-addressed-signal', {
      ...turn(), eventId: 'Ev_canary_co', messageTs: '100.005',
      coAddressed: {
        agents: [
          { agentId: 'agent_finance', name: 'Finance', handle: 'finance' },
          { agentId: 'agent_canary', name: 'Canary', handle: 'canary' },
        ],
        position: 1,
      },
    });
    assert.equal(coAddressed.requesterText, turn().text);
    const asked = dispatchAttributes('turn_ask-signal', {
      ...turn(), eventId: 'Ev_canary_ask', messageTs: '100.002', source: 'agent_mention', agentAsk: ask,
    });
    assert.equal('requesterText' in asked, false);
    const handedBack = dispatchAttributes('turn_handed-back-signal', {
      ...turn(), eventId: 'Ev_canary_back', messageTs: '100.003', source: 'agent_mention',
      agentAsk: { ...ask, threadOwnerAgentId: 'agent_canary', handedBack: true },
    });
    assert.equal('requesterText' in handedBack, false);
  } finally {
    db.close();
  }
});

test('existing Flue instance reconciliation compares the exact persisted Slack envelope', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const zonedTurn: NormalizedSlackTurn = {
      ...turn(),
      requesterTimezone: 'America/Los_Angeles',
    };
    const zonedAssignment = assignment();
    const id = 'turn_existing-zoned-instance';
    turns.enqueue({
      id,
      evtKey: 'evt_existing-zoned-instance',
      msgKey: 'msg_existing-zoned-instance',
      turn: zonedTurn,
      assignment: zonedAssignment,
    });
    const decision = turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: zonedTurn,
      assignment: zonedAssignment,
      instructions: 'Frozen zoned instructions.',
      memoryEpoch: 1,
    }));
    const priorBinding = {
      continuityKey: decision.runtimePlan.conversation.continuityKey,
      instanceId: `agent_${'b'.repeat(40)}`,
      uid: 'inst_00000000000000000000000001',
      updatedAt: NOW,
    };
    turns.pinAgentBinding(priorBinding);

    const created = turns.prepareFlueDispatch(
      id,
      'Continue the zoned conversation.',
      { generation: 'existing-zoned-generation' },
    );
    assert.equal(created.schemaVersion, 2);
    assert.equal(created.uid, null);
    assert.ok(created.initialData);
    assert.deepEqual(created.previousBinding, {
      instanceId: priorBinding.instanceId,
      uid: priorBinding.uid,
    });

    const existingUid = 'inst_00000000000000000000000002';
    const reconciled = turns.reconcileFlueExistingInstance(id, existingUid);
    assert.equal(reconciled.uid, existingUid);
    assert.equal(reconciled.initialData, undefined);
    assert.deepEqual(turns.getDispatchEnvelope(id), reconciled);

    turns.recordFlueReceipt(id, {
      uid: existingUid,
      submissionId: 'submission_existing-zoned-instance',
      acceptedAt: '2026-09-13T00:00:00.000Z',
    });
    assert.deepEqual(turns.getAgentBinding(priorBinding.continuityKey), {
      continuityKey: priorBinding.continuityKey,
      instanceId: decision.instanceId,
      uid: existingUid,
      updatedAt: NOW,
    });
  } finally {
    db.close();
  }
});

test('Flue Slack signals retain trusted attachment file ids without durable bytes or URLs', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const imageTurn: NormalizedSlackTurn = {
      ...turn(),
      attachments: [{ fileId: 'F_IMAGE_1' }],
      attachmentIntake: { status: 'ok', count: 1 },
    };
    const imageAssignment = assignment();
    turns.enqueue({
      id: 'turn_image-signal',
      evtKey: 'evt_image-signal',
      msgKey: 'msg_image-signal',
      turn: imageTurn,
      assignment: imageAssignment,
    });
    turns.freezeRuntimePlan('turn_image-signal', compileRuntimePlanV2({
      turn: imageTurn,
      assignment: imageAssignment,
      instructions: 'Frozen image instructions.',
      memoryEpoch: 1,
    }));

    const envelope = turns.prepareFlueDispatch(
      'turn_image-signal',
      'Inspect the image.',
      { generation: 'image-generation' },
    );

    assert.equal(envelope.schemaVersion, 2);
    if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
    assert.equal(envelope.message.attributes.attachmentFileIds, 'F_IMAGE_1');
    assert.equal(envelope.message.attributes.attachmentIntakeStatus, 'ok');
    assert.equal(envelope.message.attributes.attachmentCount, '1');
    assert.doesNotMatch(JSON.stringify(envelope), /private-image|image\/png|url_private/i);
  } finally {
    db.close();
  }
});

test('Flue Slack signals carry Slack\'s maximum file count at the longest file id, and refuse one more file', () => {
  assert.equal(MAX_SLACK_ATTACHMENTS, 10, 'Slack\'s own per-message file maximum');
  const longestIds = (count: number) =>
    Array.from({ length: count }, (_, index) => `F${String(index).padStart(255, '0')}`);
  const exact = longestIds(MAX_SLACK_ATTACHMENTS);
  const over = longestIds(MAX_SLACK_ATTACHMENTS + 1);
  assert.ok(exact.every((fileId) => fileId.length === 256));
  assert.deepEqual(parseAttachmentFileIds(exact.join(',')), exact);
  assert.equal(parseAttachmentFileIds(over.join(',')), undefined);

  const prepare = (fileIds: string[]) => {
    const db = openStateDb(':memory:');
    try {
      const turns = new TurnJobStoreLogic(db, () => NOW);
      const filesTurn: NormalizedSlackTurn = {
        ...turn(),
        attachments: fileIds.map((fileId) => ({ fileId })),
        attachmentIntake: { status: 'ok', count: fileIds.length },
      };
      const filesAssignment = assignment();
      turns.enqueue({
        id: 'turn_longest-files',
        evtKey: 'evt_longest-files',
        msgKey: 'msg_longest-files',
        turn: filesTurn,
        assignment: filesAssignment,
      });
      turns.freezeRuntimePlan('turn_longest-files', compileRuntimePlanV2({
        turn: filesTurn,
        assignment: filesAssignment,
        instructions: 'Frozen attachment instructions.',
        memoryEpoch: 1,
      }));
      return turns.prepareFlueDispatch(
        'turn_longest-files',
        'Read every attachment.',
        { generation: 'longest-files-generation' },
      );
    } finally {
      db.close();
    }
  };

  const envelope = prepare(exact);
  if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
  assert.equal(envelope.message.attributes.attachmentFileIds, exact.join(','));
  assert.equal(envelope.message.attributes.attachmentCount, String(MAX_SLACK_ATTACHMENTS));
  assert.throws(() => prepare(over), /^Error: Slack attachment file ids are invalid\.$/);
});

test('Flue Slack signals carry the turn thread image inventory, and omit it when empty', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const records = [{
      conversationKey: 'ignored-by-the-wire',
      fileId: 'F00000000AA',
      filename: 'logo.png',
      mimeType: 'image/png',
      origin: 'person' as const,
      messageTs: '100.001',
      byteLength: 2_048,
    }];
    for (const [index, images] of [records, undefined].entries()) {
      const id = `turn_thread-images-${index}`;
      const imageTurn = turn();
      const imageAssignment = assignment();
      turns.enqueue({ id, evtKey: `evt_${id}`, msgKey: `msg_${id}`, turn: imageTurn, assignment: imageAssignment });
      turns.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: imageTurn,
        assignment: imageAssignment,
        instructions: 'Frozen image instructions.',
        memoryEpoch: 1,
      }));
      const envelope = turns.prepareFlueDispatch(id, 'Use the logo.', { generation: id }, images);
      assert.equal(envelope.schemaVersion, 2);
      if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
      assert.equal(
        envelope.message.attributes.threadImages,
        images ? serializeThreadImageRecords(images) : undefined,
      );
      // The wire never names a conversation; the Agent stamps its own plan's.
      assert.doesNotMatch(String(envelope.message.attributes.threadImages ?? ''), /conversationKey/);
    }
  } finally {
    db.close();
  }
});

test('Flue Slack signals checkpoint the admitted List set across replay', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const id = 'turn_list-admission';
    const admittedTurn = turn();
    const admittedAssignment = assignment();
    turns.enqueue({ id, evtKey: `evt_${id}`, msgKey: `msg_${id}`, turn: admittedTurn, assignment: admittedAssignment });
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: admittedTurn, assignment: admittedAssignment,
      instructions: 'Frozen List instructions.', memoryEpoch: 1,
    }));
    const first = turns.prepareFlueDispatch(id, 'Use the admitted List.', { generation: id }, undefined, ['FSECOND', 'FFIRST']);
    const replay = turns.prepareFlueDispatch(id, 'Use the admitted List.', { generation: id }, undefined, ['FCHANGED']);
    assert.deepEqual(replay, first);
    assert.equal(first.schemaVersion, 2);
    if (first.schemaVersion !== 2) throw new Error('expected a signal dispatch');
    assert.equal(first.message.attributes.admittedListIds, serializeAdmittedSlackListIds(['FFIRST', 'FSECOND']));
  } finally {
    db.close();
  }
});

test('Flue Slack signals carry the conversation\'s file IDs in handle order, and refuse a malformed list', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    for (const [id, archives] of [
      ['turn_archives', ['F0SECOND001', 'F0FIRST0001']],
      ['turn_no-archives', undefined],
      ['turn_repeated-archive', ['F0FIRST0001', 'F0FIRST0001']],
    ] as const) {
      const archiveTurn = turn();
      const archiveAssignment = assignment();
      turns.enqueue({ id, evtKey: `evt_${id}`, msgKey: `msg_${id}`, turn: archiveTurn, assignment: archiveAssignment });
      turns.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: archiveTurn, assignment: archiveAssignment, instructions: 'Frozen archive instructions.', memoryEpoch: 1,
      }));
      const prepare = () => turns.prepareFlueDispatch(id, 'Open the Q3 file.', { generation: id }, undefined, undefined, undefined, archives);
      if (id === 'turn_repeated-archive') {
        assert.throws(prepare, /Slack thread file ids are invalid/);
        continue;
      }
      const envelope = prepare();
      if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
      assert.equal(envelope.message.attributes.threadFileIds, archives?.join(','));
    }
  } finally {
    db.close();
  }
});

test('Flue Slack signals retain explicit attachment intake failures without file metadata', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const failedTurn: NormalizedSlackTurn = {
      ...turn(),
      attachmentIntake: { status: 'too_many', count: MAX_SLACK_ATTACHMENTS + 1 },
    };
    const failedAssignment = assignment();
    turns.enqueue({
      id: 'turn_attachment-limit',
      evtKey: 'evt_attachment-limit',
      msgKey: 'msg_attachment-limit',
      turn: failedTurn,
      assignment: failedAssignment,
    });
    turns.freezeRuntimePlan('turn_attachment-limit', compileRuntimePlanV2({
      turn: failedTurn,
      assignment: failedAssignment,
      instructions: 'Frozen attachment instructions.',
      memoryEpoch: 1,
    }));

    const envelope = turns.prepareFlueDispatch(
      'turn_attachment-limit',
      'Inspect every attachment.',
      { generation: 'attachment-limit-generation' },
    );

    assert.equal(envelope.schemaVersion, 2);
    if (envelope.schemaVersion !== 2) throw new Error('expected a signal dispatch');
    assert.equal(envelope.message.attributes.attachmentFileIds, undefined);
    assert.equal(envelope.message.attributes.attachmentIntakeStatus, 'too_many');
    assert.equal(envelope.message.attributes.attachmentCount, String(MAX_SLACK_ATTACHMENTS + 1));
  } finally {
    db.close();
  }
});

test('delivery-only recovery replays the exact persisted Slack payload without executing again', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('delivery-retry')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    });
    assert.equal(first?.phase, 'execute');
    const payload = {
      channel: 'C_canary',
      thread_ts: '100.001',
      text: 'Persisted answer',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Persisted answer' } }],
    };
    const lifecycle = lifecycleFor(work, admission.run.id, first!.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_post_message',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload }),
    });
    await lifecycle.afterDelivery({
      attemptId,
      outcome: 'failed',
      safeFailureCode: 'slack_rate_limited',
    });
    work.releaseRunLease({
      runId: admission.run.id,
      ownerId: first!.leaseOwner,
      fencingToken: first!.fencingToken,
      outcome: 'requeue',
      reasonCode: 'confirmed_delivery_failure',
      releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id));
    turns.recordAttempt('turn_delivery-retry', 1);
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    });
    assert.equal(second?.phase, 'delivery');

    const sent: unknown[] = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {
        chat: {
          postMessage: async (actual: unknown) => {
            sent.push(actual);
            return { ok: true, channel: 'C_canary', ts: '100.002' };
          },
        },
      } as unknown as WebClient,
      executeTurn: (async () => {
        executions += 1;
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });
    assert.deepEqual(await handler(second!), { kind: 'completed' });
    assert.equal(executions, 0);
    assert.deepEqual(sent, [payload]);
    assert.equal(work.getRun(admission.run.id)?.status, 'settled');
    assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'delivered');
    assert.equal(turns.getPendingByRunId(admission.run.id), undefined);
  } finally {
    db.close();
  }
});

test('an ambiguous persisted Slack retry enters recovery and cannot be claimed again', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const presentations = new SlackRunPresentationStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('delivery-unknown')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const payload = { channel: 'C_canary', thread_ts: '100.001', text: 'Persisted answer' };
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_post_message',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload }),
    });
    await lifecycle.afterDelivery({ attemptId, outcome: 'failed', safeFailureCode: 'confirmed' });
    let presentation = presentations.create({
      schemaVersion: 3,
      runId: admission.run.id,
      turnJobId: 'turn_delivery-unknown',
      bindingId: admission.binding.id,
      workBindingGeneration: admission.binding.generation,
      runFencingToken: first.fencingToken,
      owner: {
        kind: 'selected_agent',
        persona: {
          name: 'Canary',
          avatarUrl: 'https://chickpea.example/assets/agents/canary/avatar/1',
          avatarRevision: 1,
        },
      },
      sessionGeneration: 1,
      currentActivity: {
        kind: 'checking',
        action: 'Checking',
        object: 'the request',
        generation: 1,
        sequence: 1,
        operation: { operationId: 'activity_delivery_unknown', certainty: 'pending' },
      },
      root: {
        workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001',
        requesterUserId: 'U_member',
      },
    });
    presentation = transitionPresentation(presentations, presentation, {
      kind: 'select_activity_projection', surface: 'assistant_status',
    });
    presentation = transitionPresentation(presentations, presentation, {
      kind: 'record_activity_receipt', operationId: 'activity_delivery_unknown',
      certainty: 'acknowledged',
    });
    presentation = transitionPresentation(presentations, presentation, {
      kind: 'set_agent_session_desired', desired: 'processing',
      operationId: 'session_delivery_unknown_processing',
    });
    presentation = transitionPresentation(presentations, presentation, {
      kind: 'record_agent_session_receipt',
      operationId: 'session_delivery_unknown_processing',
      certainty: 'acknowledged', acknowledged: 'processing',
    });
    presentation = transitionPresentation(presentations, presentation, {
      kind: 'record_terminal_delivery_intent',
      operationId: 'terminal_delivery_unknown', result: 'answer',
    });
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'confirmed_delivery_failure', releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id, 'delivery-unknown'));
    turns.recordAttempt('turn_delivery-unknown', 1);
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    const presentationCalls: string[] = [];
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {
        apiCall: async () => {
          presentationCalls.push('agent_session');
          return { ok: true };
        },
        assistant: { threads: { setStatus: async () => {
          presentationCalls.push('assistant_status_clear');
          return { ok: true };
        } } },
        chat: { postMessage: async () => { throw new Error('socket closed after send'); } },
      } as unknown as WebClient,
      presentationState: presentationPort(presentations, turns),
      now: () => ++clock,
    });
    assert.deepEqual(await handler(second), { kind: 'completed' });
    assert.equal(work.getRun(admission.run.id)?.status, 'recovery_required');
    assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'unknown');
    assert.equal(turns.getPendingByRunId(admission.run.id), undefined);
    const settledPresentation = presentations.get(admission.run.id);
    assert.equal(settledPresentation?.schemaVersion, 3);
    if (settledPresentation?.schemaVersion !== 3) assert.fail('expected V3 presentation');
    assert.equal(settledPresentation.terminalDelivery.state, 'abandoned');
    assert.equal(settledPresentation.agentSession.acknowledged, 'suspended');
    assert.equal(settledPresentation.activityProjection.state, 'cleared');
    assert.equal(settledPresentation.lifecyclePhase, 'settled');
    assert.deepEqual(presentationCalls, ['agent_session', 'assistant_status_clear']);
    assert.equal(work.claimNextInteractiveRun({
      ownerId: 'third_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    }), undefined);
  } finally {
    db.close();
  }
});

test('delivery recovery never repeats a stream start without a proven Slack coordinate', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const presentations = new SlackRunPresentationStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('stream-start-unknown')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_stream',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({
        method: 'slack_chat_stream',
        start: { channel: 'C_canary', thread_ts: '100.001', markdown_text: 'Persisted answer' },
        stop: {},
      }),
    });
    assert.ok(attemptId);
    let presentation = presentations.create({
      runId: admission.run.id,
      turnJobId: 'turn_stream-start-unknown',
      bindingId: admission.binding.id,
      workBindingGeneration: admission.binding.generation,
      runFencingToken: first.fencingToken,
      root: {
        workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001',
        requesterUserId: 'U_member',
      },
    });
    presentation = transitionPresentation(
      presentations,
      presentation,
      { kind: 'stream_start_intent' },
    );
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'delivery_pending', releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id, 'stream-start-unknown'));
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    let slackCalls = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: { chat: { startStream: async () => { slackCalls += 1; } } } as unknown as WebClient,
      presentationState: presentationPort(presentations, turns),
      now: () => ++clock,
    });

    assert.deepEqual(await handler(second), {
      kind: 'recovery_required',
      reasonCode: 'slack_presentation_effect_unresolved',
    });
    assert.equal(slackCalls, 0);
    assert.equal(presentation.stream.state, 'starting');
  } finally {
    db.close();
  }
});

test('delivery recovery finalizes one exact known stream and its presentation', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const presentations = new SlackRunPresentationStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('known-stream-recovery')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_stream_resume',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({
        method: 'slack_chat_stream_resume',
        channel: 'C_canary', ts: '100.002', stop: { chunks: [] },
        terminalTaskStatus: 'complete',
      }),
    });
    await lifecycle.afterDelivery({
      attemptId,
      outcome: 'failed',
      safeFailureCode: 'slack_stream_finalize_failed',
    });
    let presentation = presentations.create({
      runId: admission.run.id,
      turnJobId: 'turn_known-stream-recovery',
      bindingId: admission.binding.id,
      workBindingGeneration: admission.binding.generation,
      runFencingToken: first.fencingToken,
      root: {
        workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001',
        requesterUserId: 'U_member',
      },
    });
    for (const mutation of [
      { kind: 'freeze_progressive_eligibility', eligibility: {
        allowed: false, reason: 'other' as const,
      } } as const,
      { kind: 'stream_start_intent' } as const,
      { kind: 'stream_started', messageTs: '100.002', flue: {
        instanceId: 'instance_recovery', submissionId: 'submission_recovery',
      } } as const,
      { kind: 'close_stream', outcome: 'terminal_only' as const } as const,
      { kind: 'mark_finalizing' } as const,
    ]) {
      presentation = transitionPresentation(presentations, presentation, mutation);
    }
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'confirmed_delivery_failure', releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id, 'known-stream-recovery'));
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    const calls: unknown[] = [];
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {
        chat: { stopStream: async (input: unknown) => { calls.push(input); } },
      } as unknown as WebClient,
      presentationState: presentationPort(presentations, turns),
      now: () => ++clock,
    });

    assert.deepEqual(await handler(second), { kind: 'completed' });
    assert.deepEqual(calls, [{ channel: 'C_canary', ts: '100.002', chunks: [] }]);
    assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'delivered');
    assert.equal(presentations.get(admission.run.id)?.stream.state, 'finalized');
  } finally {
    db.close();
  }
});

function saveInvalidOutput(turns: TurnJobStoreLogic) {
  const id = 'turn_v3-delivery-recovery';
  turns.freezeRuntimePlan(id, compileRuntimePlanV2({
    turn: turn(), assignment: assignment(), instructions: 'Test delivery.', memoryEpoch: 1,
  }));
  turns.prepareFlueDispatch(id, 'Test delivery.', { generation: id });
  turns.recordFlueReceipt(id, { submissionId: id, acceptedAt: new Date(NOW).toISOString(), uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
  turns.recordFlueSettlement(id, { outcome: 'failed', failureKind: 'invalid-output', settledAt: NOW });
}

for (const terminal of ['answer', 'failure'] as const) {
test(`delivery recovery settles an acknowledged V3 ${terminal} before completing its Work run`, async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const presentations = new SlackRunPresentationStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('v3-delivery-recovery')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_stream_resume',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({
        method: 'slack_chat_stream_resume',
        channel: 'C_canary', ts: '100.002', stop: { chunks: [] },
      }),
    });
    await lifecycle.afterDelivery({
      attemptId,
      outcome: 'failed',
      safeFailureCode: 'slack_stream_finalize_failed',
    });
    let presentation = presentations.create({
      schemaVersion: 3,
      runId: admission.run.id,
      turnJobId: 'turn_v3-delivery-recovery',
      bindingId: admission.binding.id,
      workBindingGeneration: admission.binding.generation,
      runFencingToken: first.fencingToken,
      owner: { kind: 'chickpea' },
      sessionGeneration: 1,
      currentActivity: {
        kind: 'preparing', action: 'Preparing', object: 'your request', generation: 1, sequence: 1,
        operation: { operationId: 'activity_v3_delivery_recovery_1', certainty: 'pending' },
      },
      root: {
        workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001',
        requesterUserId: 'U_member',
      },
    });
    for (const mutation of [
      { kind: 'select_activity_projection', surface: 'message' as const } as const,
      {
        kind: 'record_activity_receipt', operationId: 'activity_v3_delivery_recovery_1',
        certainty: 'acknowledged' as const, messageTs: '100.003',
      } as const,
      { kind: 'freeze_progressive_eligibility', eligibility: {
        allowed: false, reason: 'other' as const,
      } } as const,
      { kind: 'stream_start_intent' } as const,
      { kind: 'stream_started', messageTs: '100.002', flue: {
        instanceId: 'instance_v3_recovery', submissionId: 'submission_v3_recovery',
      } } as const,
      { kind: 'close_stream', outcome: 'terminal_only' as const } as const,
      { kind: 'mark_finalizing' } as const,
      {
        kind: 'record_terminal_delivery_intent', operationId: 'terminal_v3_delivery_recovery_1',
        result: terminal,
      } as const,
      {
        kind: 'record_terminal_delivery_receipt', operationId: 'terminal_v3_delivery_recovery_1',
        certainty: 'acknowledged' as const,
      } as const,
    ]) {
      presentation = transitionPresentation(presentations, presentation, mutation);
    }
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'confirmed_delivery_failure', releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id, 'v3-delivery-recovery'));
    if (terminal === 'failure') saveInvalidOutput(turns);
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    const calls: string[] = [];
    let cleanupAttempts = 0;
    const publicReplies: unknown[] = [];
    const handler = createLedgerSlackRunHandler({
      onPublicMessageDelivered: (_turn, _assignment, delivery) => { publicReplies.push(delivery); },
      work: work as unknown as WorkStore,
      turns,
      client: {
        apiCall: async () => { calls.push('session'); return { ok: true }; },
        chat: {
          stopStream: async () => { calls.push('stream'); return { ok: true }; },
          delete: async () => {
            calls.push('activity');
            cleanupAttempts += 1;
            if (cleanupAttempts === 1) {
              throw Object.assign(new Error('cleanup rejected'), { code: ErrorCode.PlatformError });
            }
            return { ok: true };
          },
        },
      } as unknown as WebClient,
      presentationState: presentationPort(presentations, turns),
      now: () => ++clock,
    });

    assert.deepEqual(await handler(second), {
      kind: 'requeue', reasonCode: 'slack_presentation_terminal_repair_pending',
    });
    assert.equal(work.getRun(admission.run.id)?.status, 'response_ready');
    assert.deepEqual(publicReplies, []);
    const pending = presentations.get(admission.run.id);
    assert.equal(pending?.schemaVersion, 3);
    if (pending?.schemaVersion === 3) {
      assert.equal(pending.activityProjection.state, 'visible');
      assert.equal(pending.repairRequired, true);
    }
    work.releaseRunLease({
      runId: admission.run.id, ownerId: second.leaseOwner, fencingToken: second.fencingToken,
      outcome: 'requeue', reasonCode: 'slack_presentation_terminal_repair_pending', releasedAt: ++clock,
    });
    const third = work.claimNextInteractiveRun({
      ownerId: 'third_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    assert.deepEqual(await handler(third), { kind: 'completed' });
    const lines = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
    assert.deepEqual(lines.map(r => [r.cause, r.notice]), terminal === 'failure' ? [['result_invalid', 'posted']] : []);
    assert.deepEqual(calls, ['stream', 'session', 'activity', 'activity']);
    assert.deepEqual(publicReplies, [{ messageTs: '100.002', text: 'Persisted answer' }]);
    const settled = presentations.get(admission.run.id);
    assert.equal(settled?.schemaVersion, 3);
    if (settled?.schemaVersion !== 3) return;
    assert.equal(settled.lifecyclePhase, 'settled');
    assert.equal(settled.activityProjection.state, 'cleared');
    assert.equal(settled.repairRequired, false);
    assert.equal(work.getRun(admission.run.id)?.status, 'settled');
  } finally {
    db.close();
  }
});

}

for (const [scenario, stage, cause, notice] of [
  ['missing payload', 'storage', 'result_invalid', 'not_posted'],
  ['unsupported adapter', 'prepare', 'admission_failed', 'not_posted'],
  ['missing client', 'authorization', 'credential_unavailable', 'not_posted'],
  ['installation refusal', 'authorization', 'credential_unavailable', 'not_posted'],
  ['missing render', 'delivery', 'delivery_failed', 'unknown'],
  ['persisted rejection', 'delivery', 'delivery_failed', 'not_posted'],
  ['persisted uncertain', 'delivery', 'delivery_failed', 'unknown'],
  ['persisted receipt lost', 'delivery', 'delivery_failed', 'unknown'],
  ['persisted file fallback unavailable', 'delivery', 'delivery_failed', 'unknown'],
  ['missing run', 'prepare', 'unknown', 'unknown'],
  ['unknown delivery', 'prepare', 'unknown', 'unknown'],
  ['exhausted delivery', 'delivery', 'delivery_failed', 'not_posted'],
  ['ambiguous execution', 'prepare', 'unknown', 'unknown'],
  ['exhausted preparation', 'prepare', 'unknown', 'unknown'],
  ['recovery required', 'prepare', 'unknown', 'unknown'],
] as const) {
  test(`ledger ending reports one classified failure for ${scenario}`, async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    const work = new WorkStoreLogic(db, { now: () => NOW });
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const { run } = work.admitShadowRun(prepareSubmitRun(submission('ending')));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW,
    })!;
    if (scenario !== 'missing payload') turns.enqueue(turnJob(run.id, 'ending'));
    const persisted = scenario.startsWith('persisted');
    if (scenario.startsWith('exhausted') || persisted) turns.recordAttempt('turn_ending', 1);
    if (scenario === 'missing render' || persisted) claim.phase = 'delivery';
    if (scenario === 'unsupported adapter') claim.binding.adapterKind = 'other' as never;
    const handler = createLedgerSlackRunHandler({
      turns,
      work: {
        getRun: async () => persisted ? { ...run, renderedPayloadRef: 'content', deliveryStatus: 'failed',
          safeFailureCode: 'slack_files_complete_failed' }
          : scenario === 'missing run' ? undefined
          : scenario === 'unknown delivery' ? { ...run, deliveryStatus: 'unknown' }
          : scenario === 'exhausted delivery' ? { ...run, status: 'response_ready', deliveryStatus: 'failed' }
          : scenario === 'recovery required' ? { ...run, status: 'recovery_required' }
          : { ...run, status: 'preparing_input' },
        getContent: async () => ({ body: JSON.stringify({
          method: scenario === 'persisted file fallback unavailable' ? 'slack_files_complete' : 'slack_chat_post_message',
          payload: { channel: 'C_canary', text: 'canary' },
        }) }),
        startRunDelivery: async () => {},
        finalizeRunDelivery: async () => { if (scenario === 'persisted receipt lost') throw new Error('canary'); },
        settleRunWithoutDelivery: async () => {},
        latestRunExecution: async () => scenario === 'ambiguous execution' ? { modelInvocationStatus: 'invoked' } : undefined,
      } as unknown as WorkStore,
      ...(scenario === 'missing client' ? {} : { client: { chat: { postMessage: async () => {
        if (scenario === 'persisted rejection') throw { code: ErrorCode.PlatformError };
        throw new Error('canary');
      } } } as unknown as WebClient }),
      ...(scenario === 'installation refusal' && { resolveInstallation: async () => {
        throw new SlackInstallationUnavailableError('T_canary', 'installation_unknown', { retryable: false });
      } }),
      executeTurn: async () => { if (scenario !== 'recovery required') throw new Error('canary'); },
      now: () => NOW,
    });
    const result = await handler(claim);
    assert.notEqual(result.kind, 'requeue');
    const lines = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
    assert.deepEqual(lines.map(r => [r.runRef, r.stage, r.cause, r.notice, r.swallowedAt]),
      [[opaqueRunRef(run.id), stage, cause, notice, cause === 'unknown' ? 'turn_prepare' : undefined]]);
    assert.doesNotMatch(JSON.stringify(lines), /canary/);
  });
}

test('a pre-submit executor failure is safely requeued instead of quarantined', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('pre-submit')));
    turns.enqueue(turnJob(admission.run.id, 'pre-submit'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      executeTurn: (async () => { throw new Error('hydration unavailable'); }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });
    assert.deepEqual(await handler(claim), {
      kind: 'requeue',
      reasonCode: 'ledger_turn_failed_before_submit',
    });
  } finally {
    db.close();
  }
});

test('a transient ledger installation preflight requeues without quarantining its TurnJob', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('identity-preflight')));
    turns.enqueue(turnJob(admission.run.id, 'identity-preflight'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      resolveInstallation: async () => {
        throw new SlackInstallationUnavailableError('T_canary', 'ratelimited', {
          retryAfterMs: 3_000,
        });
      },
      verifyInstallationAccess: async () => undefined,
      executeTurn: (async () => { executions += 1; }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    const captured = await captureSlackIdentityOperationalEvents(() => handler(claim));
    assert.deepEqual(captured.result, {
      kind: 'requeue',
      reasonCode: 'slack_installation_temporarily_unavailable',
      retryAfterMs: 3_000,
    });
    assert.deepEqual(captured.events, [{
      operation: 'egress_unavailable',
      workspaceId: 'T_canary',
      outcome: 'retry',
      failureClass: 'ratelimited',
      fallbackPrevented: true,
    }]);
    assert.equal(executions, 0);
    assert.ok(turns.getPendingByRunId(admission.run.id));
  } finally {
    db.close();
  }
});

test('a Flue reconciliation conflict quarantines the ledger Run and retains its TurnJob', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('flue-conflict')));
    turns.enqueue(turnJob(admission.run.id, 'flue-conflict'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      executeTurn: (async () => {
        turns.markRecoveryRequired('turn_flue-conflict', 'flue_dispatch_payload_conflict');
        throw new AgentPromptFailure('agent', 409, true);
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'flue_dispatch_reconciliation_required',
    });
    assert.equal(turns.runtimeDrainCounts().pendingLedgerTurnJobs, 1);
    assert.equal(turns.getPendingByRunId(admission.run.id), undefined);
  } finally {
    db.close();
  }
});

test('a delivered recovery notice still quarantines the ambiguous canonical Run', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('recovery-notice')));
    turns.enqueue(turnJob(admission.run.id, 'recovery-notice'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const replayed: Array<{ text: string | undefined; result: string | undefined }> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) {
          turns.markRecoveryRequired(
            'turn_recovery-notice',
            'flue_dispatch_payload_conflict',
          );
          throw new AgentPromptFailure('agent', 409, true);
        }
        replayed.push({
          text: options?.replayText,
          result: options?.replayTerminalResult,
        });
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'flue_dispatch_reconciliation_required',
    });
    const endings = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
    assert.deepEqual(endings.map(r => [r.stage, r.cause, r.notice]), [['dispatch', 'uncertain_write', 'posted']]);
    assert.equal(executions, 2);
    assert.equal(replayed.length, 1);
    assert.match(replayed[0]?.text ?? '', /couldn't finish this request after retrying/i);
    assert.equal(replayed[0]?.result, 'failure');
    assert.equal(turns.getPendingByRunId(admission.run.id), undefined);
  } finally {
    db.close();
  }
});

test('exhausted ledger reattachment posts the recovery notice fresh when the presentation is stuck', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('stuck-notice')));
    turns.enqueue(turnJob(admission.run.id, 'stuck-notice'));
    turns.recordAttempt('turn_stuck-notice', MAX_POST_DISPATCH_ATTEMPTS - 1);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const posted: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        async postMessage(input: Record<string, unknown>) {
          posted.push(input);
          return { ok: true, ts: '100.009' };
        },
      },
    } as unknown as WebClient;
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client,
      // The run keeps losing its reattachment, and the recovery notice then
      // fails through the same stuck presentation.
      executeTurn: (async () => {
        executions += 1;
        if (executions === 1) throw new AgentReplyReadInterrupted(new Error('fetch failed'));
        throw new Error('Slack Agent View presentation requires reconciliation.');
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'post_dispatch_attempts_exhausted',
    });
    const lines = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
    assert.deepEqual(lines.map(r => [r.stage, r.cause, r.notice]), [['dispatch', 'submission_interrupted', 'posted']]);
    assert.equal(executions, 2);
    assert.equal(posted.length, 1, 'the notice reaches the thread once');
    assert.match(String(posted[0]!.text), /couldn't finish this request after retrying/i);
    assert.equal(posted[0]!.channel, 'C_canary');
    assert.equal(posted[0]!.thread_ts, '100.001');
    assert.equal(
      posted[0]!.client_msg_id,
      slackClientMessageId(`recovery_notice:${admission.run.id}`),
    );
  } finally {
    db.close();
  }
});

test('a hosted ledger Run given up on in the attempt that recorded its receipt is credited back as evicted, and its recovery text says so', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('credited-notice')));
    turns.enqueue(turnJob(admission.run.id, 'credited-notice'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const replayed: Array<string | undefined> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      platformEnv,
      // The dispatch is accepted, then its reconciliation cannot be settled.
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) {
          const dispatch = options?.flueDispatch;
          assert.ok(dispatch, 'the attempt carries its dispatch state');
          dispatch.dispatchReceipt = {
            submissionId: 'sub_credited', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'uid_credited',
          };
          throw new AgentPromptFailure('agent', 409, true);
        }
        replayed.push(options?.replayText);
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'flue_dispatch_reconciliation_required',
    });
    assert.equal(executions, 2);
    assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
    assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_canary', runId: 'sub_credited' }, reason: 'evicted' }]);
  } finally {
    db.close();
  }
});

test('a ledger turn that delivers a succeeded reply on an installation tells its host once; a failed one or a standalone one tells nobody', async (t) => {
  t.after(() => resetHostedActivityForTests());
  const scoped = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_canary' });
  const cases = [
    ['succeeded', scoped, ['inst_canary']],
    ['failed', scoped, []],
    ['succeeded', undefined, []],
  ] as const;
  for (const [outcome, platformEnv, expected] of cases) {
    const label = `${outcome} on ${platformEnv ? 'an installation' : 'standalone'}`;
    let clock = NOW;
    const db = openStateDb(':memory:');
    try {
      const work = new WorkStoreLogic(db, { now: () => clock });
      const turns = new TurnJobStoreLogic(db, () => clock);
      const admission = work.admitShadowRun(prepareSubmitRun(submission('activity')));
      turns.enqueue(turnJob(admission.run.id, 'activity'));
      const claim = work.claimNextInteractiveRun({
        ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
      })!;
      const reported: string[] = [];
      const pendingWhenReported: boolean[] = [];
      configureHostedActivity({ interactiveDelivered: (installationId) => {
        reported.push(installationId);
        pendingWhenReported.push(turns.getPendingByRunId(admission.run.id) !== undefined);
      } });
      const handler = createLedgerSlackRunHandler({
        work: work as unknown as WorkStore,
        turns,
        client: {} as WebClient,
        ...(platformEnv ? { platformEnv } : {}),
        executeTurn: (async (_turn, _assignment, _env, options) => {
          const lifecycle = lifecycleFor(work, admission.run.id, claim.fencingToken, () => ++clock);
          await lifecycle.prepareExecution('Prepared input');
          await lifecycle.markInvoked();
          await lifecycle.settleExecution({
            outcome, rawStatus: `flue_${outcome}`, ...(outcome === 'failed' ? { safeFailureCode: 'agent_failed' } : {}),
          });
          const attemptId = await lifecycle.beforeDelivery({
            method: 'slack_chat_post_message', approvedOutput: 'Answer', renderedPayload: '{}',
          });
          await lifecycle.afterDelivery({ attemptId, outcome: 'delivered', deliveryRef: 'slack:D_canary:100.002' });
          await options?.onDelivered?.(outcome);
        }) as LedgerSlackTurnExecutor,
        now: () => ++clock,
      });
      assert.deepEqual(await handler(claim), { kind: 'completed' }, label);
      assert.deepEqual(reported, expected, label);
      assert.deepEqual(pendingWhenReported, expected.map(() => false), `${label}: the job is already delivered when the host hears`);
    } finally {
      db.close();
    }
  }
});

test('exhausted hosted ledger reattachment with a stuck presentation posts the credited-back notice fresh', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('stuck-credited')));
    const id = 'turn_stuck-credited';
    turns.enqueue(turnJob(admission.run.id, 'stuck-credited'));
    // An earlier attempt dispatched the run and checkpointed its receipt.
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Do the work.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Do the work', { generation: id });
    turns.recordFlueReceipt(id, {
      submissionId: 'sub_stuck_credited', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
    turns.recordAttempt(id, MAX_POST_DISPATCH_ATTEMPTS - 1);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const posted: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        async postMessage(input: Record<string, unknown>) {
          posted.push(input);
          return { ok: true, ts: '100.009' };
        },
      },
    } as unknown as WebClient;
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client,
      platformEnv,
      // The run keeps losing its reattachment, and the recovery notice then
      // fails through the same stuck presentation.
      executeTurn: (async () => {
        executions += 1;
        if (executions === 1) throw new AgentPromptFailure('agent', 503, false, true);
        throw new Error('Slack Agent View presentation requires reconciliation.');
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'post_dispatch_attempts_exhausted',
    });
    assert.equal(executions, 2);
    assert.deepEqual(posted.map((post) => post.text), [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
    assert.equal(posted[0]!.client_msg_id, slackClientMessageId(`recovery_notice:${admission.run.id}`));
    assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_canary', runId: 'sub_stuck_credited' }, reason: 'evicted' }]);
  } finally {
    db.close();
  }
});

test('exhausted hosted ledger reattachment whose last attempt recorded the receipt is credited back as evicted', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('last-receipt')));
    turns.enqueue(turnJob(admission.run.id, 'last-receipt'));
    turns.recordAttempt('turn_last-receipt', MAX_POST_DISPATCH_ATTEMPTS - 1);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const replayed: Array<string | undefined> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      platformEnv,
      // The last attempt dispatches, records the receipt, then loses its read.
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) {
          const dispatch = options?.flueDispatch;
          assert.ok(dispatch, 'the attempt carries its dispatch state');
          dispatch.dispatchReceipt = {
            submissionId: 'sub_last', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'uid_last',
          };
          throw new AgentPromptFailure('agent', 503, false, true);
        }
        replayed.push(options?.replayText);
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'post_dispatch_attempts_exhausted',
    });
    assert.equal(executions, 2);
    assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
    assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_canary', runId: 'sub_last' }, reason: 'evicted' }]);
  } finally {
    db.close();
  }
});

test('exhausted hosted ledger reattachment whose replayed ending is out of usage is not credited back', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('out-of-usage')));
    const id = 'turn_out-of-usage';
    turns.enqueue(turnJob(admission.run.id, 'out-of-usage'));
    turns.freezeRuntimePlan(id, compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Do the work.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch(id, 'Do the work', { generation: id });
    turns.recordFlueReceipt(id, {
      submissionId: 'sub_out_of_usage', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
    turns.recordFlueSettlement(id, { outcome: 'failed', settledAt: clock, failureKind: 'credits-exhausted' });
    turns.recordAttempt(id, MAX_POST_DISPATCH_ATTEMPTS - 1);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const replayed: Array<string | undefined> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      platformEnv,
      // The out-of-usage reply the run settled with keeps failing to post.
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) throw new AgentPromptFailure('agent', 503, false, true);
        replayed.push(options?.replayText);
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'post_dispatch_attempts_exhausted',
    });
    assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
    assert.deepEqual(creditBacks, []);
  } finally {
    db.close();
  }
});

/** A plan this installation's platform funds; only its funding decides a give-up. */
function platformPlan() {
  return compileRuntimePlanV2({
    turn: turn(),
    assignment: {
      ...assignment(),
      modelCredential: {
        credentialRefId: 'platform:anthropic', version: 1, providerId: 'anthropic', sourceKind: 'platform',
        label: "Chickpea's models", scopeLabel: null, unknownRotation: false,
      },
    },
    instructions: 'Do the work.',
    memoryEpoch: 1,
  });
}

test('exhausted hosted ledger reattachment whose replayed ending is invalid output after a tool call is not credited back', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('invalid-after-tool')));
    const id = 'turn_invalid-after-tool';
    turns.enqueue(turnJob(admission.run.id, 'invalid-after-tool'));
    turns.freezeRuntimePlan(id, platformPlan());
    turns.prepareFlueDispatch(id, 'Do the work', { generation: id });
    turns.recordFlueReceipt(id, {
      submissionId: 'sub_invalid_after_tool', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
    turns.recordFlueSettlement(id, { outcome: 'failed', settledAt: clock, failureKind: 'invalid-output', toolCallCount: 1 });
    turns.recordAttempt(id, MAX_POST_DISPATCH_ATTEMPTS - 1);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const replayed: Array<string | undefined> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      platformEnv,
      // The failure reply the run settled with keeps failing to post.
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) throw new AgentPromptFailure('agent', 503, false, true);
        replayed.push(options?.replayText);
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'post_dispatch_attempts_exhausted',
    });
    assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
    assert.deepEqual(creditBacks, []);
  } finally {
    db.close();
  }
});

test('a hosted ledger Run given up on in the attempt that froze its plan is credited back by that plan\'s funding', async (t) => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('frozen-funding')));
    turns.enqueue(turnJob(admission.run.id, 'frozen-funding'));
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const { platformEnv, creditBacks } = hostedCanary(t);
    const replayed: Array<string | undefined> = [];
    let executions = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      platformEnv,
      // This attempt freezes the plan and reads the run's provider failure,
      // then its reconciliation cannot be settled.
      executeTurn: (async (_turn, _assignment, _env, options) => {
        executions += 1;
        if (executions === 1) {
          await options?.onRuntimePlan?.(platformPlan());
          const dispatch = options?.flueDispatch;
          assert.ok(dispatch, 'the attempt carries its dispatch state');
          dispatch.dispatchReceipt = {
            submissionId: 'sub_frozen_funding', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'uid_frozen_funding',
          };
          dispatch.flueSettlement = { outcome: 'failed', settledAt: clock, failureKind: 'provider' };
          throw new AgentPromptFailure('agent', 409, true);
        }
        replayed.push(options?.replayText);
        await options?.onDelivered?.();
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });

    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required',
      reasonCode: 'flue_dispatch_reconciliation_required',
    });
    assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
    assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_canary', runId: 'sub_frozen_funding' }, reason: 'provider' }]);
  } finally {
    db.close();
  }
});

test('failure classification uses the newest immutable RunExecution', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('known-safe-retry')));
    turns.enqueue(turnJob(admission.run.id, 'known-safe-retry'));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const firstLifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await firstLifecycle.prepareExecution('Prepared input');
    await firstLifecycle.settleExecution({
      outcome: 'not_submitted', rawStatus: 'credential_unavailable',
      safeFailureCode: 'credential_unavailable',
    });
    const instanceIds: string[] = [];
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      executeTurn: (async (_turn, _assignment, _env, options) => {
        const decision = options?.runtimePlanDecision ?? await options?.onRuntimePlan?.(
          compileRuntimePlanV2({
            turn: turn(),
            assignment: assignment(),
            instructions: 'Frozen recovery instructions.',
            memoryEpoch: 1,
          }),
        );
        instanceIds.push(decision?.instanceId ?? 'missing');
        if (options?.runFencingToken === 2) {
          const secondLifecycle = lifecycleFor(
            work,
            admission.run.id,
            options.runFencingToken,
            () => ++clock,
          );
          await secondLifecycle.prepareExecution('Prepared input');
          await secondLifecycle.markInvoked();
        }
        throw new Error('known safe refusal');
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });
    assert.deepEqual(await handler(first), {
      kind: 'requeue', reasonCode: 'ledger_turn_failed_before_submit',
    });
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'ledger_turn_failed_before_submit', releasedAt: ++clock,
    });
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    assert.deepEqual(await handler(second), {
      kind: 'recovery_required', reasonCode: 'ledger_turn_outcome_ambiguous',
    });
    const executions = work.listRunExecutions(admission.run.id, 10);
    assert.equal(second.fencingToken, first.fencingToken + 1);
    assert.equal(executions.length, 2);
    assert.deepEqual(executions.map((execution) => execution.fencingToken), [1, 2]);
    assert.equal(executions[0]?.outcome, 'not_submitted');
    assert.equal(executions[1]?.outcome, 'pending');
    assert.equal(instanceIds.length, 2);
    assert.equal(instanceIds[0], instanceIds[1], 'retry keeps the frozen Flue target');
    assert.match(instanceIds[0] ?? '', /^agent_[a-f0-9]{40}$/);
    assert.doesNotMatch(instanceIds.join(' '), /T_canary|C_canary|100\.001/);
  } finally {
    db.close();
  }
});

test('a ledger-owned workspace job cannot create a second execution after an interruption', async t => {
  for (const interrupted of [false, true]) {
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    const work = new WorkStoreLogic(db, { now: () => NOW });
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('workspace')));
    const job = turnJob(admission.run.id, 'workspace');
    job.assignment.workspaceTurnKey = 'workspace_turn_fixture';
    job.assignment.modelUnavailable = true;
    turns.enqueue(job);
    if (interrupted) turns.recordAttempt(job.id, 1);
    const executeTurn = t.mock.fn(async () => { throw new Error('unknown outcome'); });
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore, turns, client: {} as WebClient, executeTurn, now: () => NOW,
    });
    const claim = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW,
    });
    assert(claim);
    assert.deepEqual(await handler(claim), {
      kind: 'recovery_required', reasonCode: 'workspace_turn_reconciliation_required',
    });
    assert.equal(executeTurn.mock.callCount(), interrupted ? 0 : 1);
    assert.equal(turns.runnerView(job.id).status, 'recovery_required');
  }
});

for (const scenario of ['delivered', 'pending', 'unknown', 'missing host', 'withdrawn', 'replaced', 'authorized'] as const) {
  test(`a workspace delivery interrupted before cleanup respects the Work receipt and host (${scenario})`, async t => {
    const delivery = scenario === 'delivered' || scenario === 'pending' || scenario === 'unknown' ? scenario : 'failed';
    const { platformEnv } = hostedCanary(t);
    configureInstallationAdmission(async () => 'admitted');
    t.after(() => {
      configureWorkspaceTurnHost(undefined);
      resetInstallationAdmissionForTests();
    });
    let profileGeneration = 'first';
    const checked: unknown[] = [];
    configureWorkspaceTurnHost({
      read: async scope => ({
        ...scope, kind: 'subscription', profileGeneration, profileRef: 'fixture', runnerId: 'runner',
        selectionRevision: 'selection', policyRevision: 'policy', catalogRevision: 'catalog',
      }),
      catalog: async () => assert.fail(), connect: async () => assert.fail(),
      async confirmRedelivery({ execution, turnId, approvedOutput, renderedPayload, turn }) {
        checked.push({ execution, turnId, approvedOutput, payload: JSON.parse(renderedPayload).payload,
          member: turn.actorMembershipId });
        return scenario === 'authorized';
      },
    });
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    let clock = NOW;
    const now = () => ++clock;
    const work = new WorkStoreLogic(db, { now });
    const turns = new TurnJobStoreLogic(db, now);
    const input = submission('workspace-delivery');
    const model = 'google/gemini-4-neon';
    input.safeConfig.configuredModel = model;
    const { run } = work.admitShadowRun(prepareSubmitRun(input));
    const job = turnJob(run.id, 'workspace-delivery');
    job.turn.actorMembershipId = 'membership_canary';
    job.turn.speaker = { kind: 'chickpea_as_agent' };
    const pinned = await admitWorkspaceTurn({
      ...job.assignment, runtimeContract: 'chickpea-v1', model,
      modelAttribution: { providerId: 'google', source: 'pinned' },
    }, platformEnv);
    assert(pinned?.workspaceTurnKey);
    job.assignment = pinned;
    assert(turns.enqueue(job));
    const claim = () => work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: now(),
    });
    const first = claim();
    assert(first?.phase === 'execute');
    const payload = { channel: job.turn.channelId, thread_ts: job.turn.threadTs, text: 'Persisted answer' };
    const executeTurn = t.mock.fn(async () => {
      const lifecycle = lifecycleFor(work, run.id, first.fencingToken, now, model);
      await lifecycle.prepareExecution('Prepared input');
      await lifecycle.markInvoked();
      await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'whole_turn_succeeded' });
      const method = 'slack_chat_post_message';
      const attemptId = await lifecycle.beforeDelivery({
        method, approvedOutput: payload.text, renderedPayload: JSON.stringify({ method, payload }),
      });
      if (delivery === 'delivered') {
        await lifecycle.afterDelivery({ attemptId, outcome: delivery, deliveryRef: 'slack:C_canary:100.002' });
      } else if (delivery === 'unknown') {
        await lifecycle.afterDelivery({ attemptId, outcome: delivery, safeFailureCode: 'slack_delivery_unknown' });
      } else if (delivery === 'failed') {
        await lifecycle.afterDelivery({ attemptId, outcome: delivery, safeFailureCode: 'slack_rate_limited' });
      }
      throw new Error('interrupted before closing the turn');
    });
    const postMessage = t.mock.fn(async (_payload: unknown) => ({ ok: true, ts: '100.003' }));
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore, turns, now, executeTurn,
      client: { chat: { postMessage } } as unknown as WebClient,
      platformEnv,
    });
    const outcome = await handler(first);
    const persisted = work.getRun(run.id);
    assert(persisted?.deliveryAttemptId);
    assert.equal(persisted.deliveryStatus, delivery);
    const hold = { kind: 'recovery_required', reasonCode: 'workspace_turn_reconciliation_required' };
    if (delivery === 'delivered') {
      assert.deepEqual(outcome, { kind: 'completed' });
      assert.equal(persisted.status, 'settled');
      assert.equal(turns.runnerView(job.id).status, 'done');
    } else if (delivery === 'unknown') {
      // Work already ended the lease. The driver must not release it again.
      assert.deepEqual(outcome, { kind: 'completed' });
      assert.equal(persisted.status, 'recovery_required');
      assert.equal(persisted.leaseOwner, null);
      assert.equal(turns.runnerView(job.id).status, 'recovery_required');
      assert.equal(claim(), undefined);
      assert.deepEqual(checked, []);
    } else if (delivery === 'pending') {
      assert.deepEqual(outcome, hold);
      assert.equal(turns.runnerView(job.id).status, 'recovery_required');
    } else {
      assert.equal(persisted.status, 'response_ready');
      assert.deepEqual(outcome, { kind: 'requeue', reasonCode: 'confirmed_delivery_failure' });
      assert.equal(turns.runnerView(job.id).status, 'pending');
      work.releaseRunLease({
        runId: run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
        outcome: 'requeue', reasonCode: 'confirmed_delivery_failure', releasedAt: now(),
      });
      if (scenario === 'missing host') configureWorkspaceTurnHost(undefined);
      if (scenario === 'replaced') profileGeneration = 'second';
      const second = claim();
      assert(second?.phase === 'delivery');
      const redelivery = await handler(second);
      assert.deepEqual(checked, scenario === 'authorized' || scenario === 'withdrawn' ? [{
        execution: { runId: run.id, executionId: work.latestRunExecution(run.id)?.id, fence: second.fencingToken },
        turnId: job.id, approvedOutput: payload.text, payload, member: job.turn.actorMembershipId,
      }] : []);
      if (scenario === 'authorized') {
        assert.deepEqual(redelivery, { kind: 'completed' });
        assert.equal(turns.runnerView(job.id).status, 'done');
        assert.equal(work.getRun(run.id)?.deliveryStatus, 'delivered');
      } else {
        assert.deepEqual(redelivery, hold);
        assert.equal(turns.runnerView(job.id).status, 'recovery_required');
        assert.equal(work.getRun(run.id)?.deliveryAttemptId, persisted.deliveryAttemptId);
      }
    }
    assert.equal(executeTurn.mock.callCount(), 1);
    assert.equal(work.listRunExecutions(run.id).length, 1);
    assert.deepEqual(postMessage.mock.calls.map(call => call.arguments[0]), scenario === 'authorized' ? [payload] : []);
  });
}

test('known-safe pre-submit failures stop at the bounded turn-attempt ceiling', async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('safe-retry-ceiling')));
    turns.enqueue(turnJob(admission.run.id, 'safe-retry-ceiling'));
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {} as WebClient,
      executeTurn: (async (_turn, _assignment, _env, options) => {
        const fencingToken = options?.runFencingToken ?? 0;
        const lifecycle = lifecycleFor(work, admission.run.id, fencingToken, () => ++clock);
        await lifecycle.prepareExecution('Prepared input');
        await lifecycle.settleExecution({
          outcome: 'not_submitted',
          rawStatus: 'credential_unavailable',
          safeFailureCode: 'credential_unavailable',
        });
        throw new Error('known safe refusal');
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    assert.deepEqual(await handler(first), {
      kind: 'requeue', reasonCode: 'ledger_turn_failed_before_submit',
    });
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'ledger_turn_failed_before_submit', releasedAt: ++clock,
    });
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    assert.deepEqual(await handler(second), {
      kind: 'recovery_required', reasonCode: 'ledger_turn_attempts_exhausted',
    });
    assert.equal(await turns.getPendingByRunId(admission.run.id), undefined);
  } finally {
    db.close();
  }
});

function lifecycleFor(
  work: WorkStoreLogic,
  runId: string,
  fencingToken: number,
  now: () => number,
  canonicalModel = 'local-stub/canary',
): ShadowWorkLifecycle {
  return new ShadowWorkLifecycle({
    store: work as unknown as WorkStore,
    runId: runId as never,
    attemptNumber: fencingToken,
    fencingToken,
    agentName: 'agent_canary',
    canonicalModel,
    sensitivity: 'public',
    routeEvidence: {},
    now,
    mode: 'enforce',
  });
}

function transitionPresentation(
  store: SlackRunPresentationStoreLogic,
  current: SlackRunPresentation,
  mutation: SlackPresentationMutation,
): SlackRunPresentation {
  const result = store.transition({
    runId: current.runId,
    workBindingGeneration: current.workBindingGeneration,
    runFencingToken: current.runFencingToken,
    expectedProjectionVersion: current.projectionVersion,
    expectedStreamState: current.stream.state,
    mutation,
  });
  assert.equal(result.outcome, 'applied');
  if (result.outcome !== 'applied') throw new Error('presentation transition failed');
  return result.presentation;
}

function presentationPort(
  store: SlackRunPresentationStoreLogic,
  turns: TurnJobStoreLogic,
): SlackPresentationStatePort {
  return {
    getRunPresentation: (runId) => store.get(runId),
    getLatestThreadSessionGeneration: (root) =>
      store.getLatestThreadSessionGeneration(root),
    transitionRunPresentation: (input) => store.transition(input),
    reserveSlackAppend: (workspaceId) => store.reserveAppend(workspaceId),
    applySlackAppendCooldown: (workspaceId, retryAfterMs) =>
      store.applyAppendCooldown(workspaceId, retryAfterMs),
    matchFlueObservation: (instanceId, submissionId) =>
      turns.matchFlueObservation(instanceId, submissionId),
  };
}

/** A hosted installation whose host credits back every run it is asked about. */
function hostedCanary(t: TestContext) {
  const creditBacks: Array<{ run: RunRef; reason: CreditBackReason }> = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED,
    funding: async () => 'customer', admit: async () => 'admitted', charge: async () => undefined,
    ...NO_RUN_FEES,
    creditBack: async (run, reason) => {
      creditBacks.push({ run, reason });
      return { kind: 'credited', usageMicros: 80_000 as UsageMicros };
    },
  });
  t.after(() => resetPlatformFundingForTests());
  return {
    platformEnv: scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_canary' }),
    creditBacks,
  };
}

function turnJob(runId: string, suffix = 'delivery-retry') {
  return {
    id: `turn_${suffix}`,
    evtKey: `evt_${suffix}`,
    msgKey: `msg_${suffix}`,
    turn: turn(),
    assignment: assignment(),
    runId,
    executionAuthority: 'ledger' as const,
  };
}

function turn(): NormalizedSlackTurn {
  return {
    workspaceId: 'T_canary', channelId: 'C_canary', eventId: 'Ev_canary',
    text: 'Do the work', userId: 'U_member', messageTs: '100.001', threadTs: '100.001',
    source: 'app_mention', contextMode: 'thread', channelType: 'channel',
  };
}

function assignment(): ResolvedAssignment {
  return {
    workspaceId: 'T_canary', channelId: 'C_canary', agentId: 'agent_canary',
    model: 'local-stub/canary',
    agent: {
      id: 'agent_canary', kind: 'user', revision: 1, name: 'Canary', instructions: 'Help.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}

function submission(suffix: string): SubmitRunInput {
  const scope = `recovery:${suffix}`;
  return {
    work: { id: opaqueId('work', scope), kind: 'conversation', createdAt: NOW },
    binding: {
      id: opaqueId('binding', scope), adapterKind: 'slack',
      externalAccountId: opaqueId('account', 'recovery'),
      externalConversationId: opaqueId('conversation', scope), generation: 1,
      sourceVisibility: 'public', configMode: 'frozen_on_open',
      orderingKey: opaqueId('ordering', scope), createdAt: NOW,
    },
    trigger: {
      runId: opaqueId('run', scope), runKind: 'interactive', kind: 'slack_fixture',
      ref: opaqueId('trigger', scope), dedupeKey: opaqueId('dedupe', scope),
      body: 'Do the work', createdAt: NOW,
    },
    actor: { ref: opaqueId('actor', 'recovery'), trustTier: 'member' },
    sourceContextWatermark: opaqueId('watermark', scope),
    safeConfig: {
      schemaVersion: 1, profileId: 'agent_canary', configuredModel: 'local-stub/canary',
      snapshotDigest: 'a'.repeat(64), capabilityDigest: 'b'.repeat(64),
      skillNames: [], connectionIds: [], repositoryIds: [], memoryMode: 'public',
      ceilings: {
        maxModelAttempts: 20, maxToolCalls: 1_000, maxActionAttempts: 0,
        timeoutMs: 900_000,
      },
    },
    execution: { authority: 'ledger', coordinatorKind: 'interactive', authorityEpoch: 1 },
    audit: {
      eventId: opaqueId('audit', scope), idempotencyKey: opaqueId('auditkey', scope),
    },
  };
}

for (const recovery of [
  { outcome: 'failed', contextThrows: false },
  { outcome: 'succeeded', contextThrows: false },
  { outcome: 'succeeded', contextThrows: true },
] as const) {
test(`recovered ${recovery.outcome} delivery preserves disposition and records context (throws=${recovery.contextThrows})`, async () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const input = submission('delivery-retry');
    input.binding.externalAccountId = opaqueId('account', 'slack:T_canary');
    input.binding.configMode = 'resolve_each_run';
    input.trigger.kind = 'slack_dm_message';
    input.actor.ref = opaqueId('actor', 'slack:T_canary:U_member');
    const admission = work.admitShadowRun(prepareSubmitRun(input));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    });
    assert.equal(first?.phase, 'execute');
    const payload = {
      channel: 'D_canary',
      thread_ts: '100.001',
      text: 'Persisted answer',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Persisted answer' } }],
    };
    const lifecycle = lifecycleFor(work, admission.run.id, first!.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: recovery.outcome, rawStatus: `flue_${recovery.outcome}`,
      ...(recovery.outcome === 'failed' ? { safeFailureCode: 'provider_failed' } : {}), });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_post_message',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload }),
    });
    await lifecycle.afterDelivery({
      attemptId,
      outcome: 'failed',
      safeFailureCode: 'slack_rate_limited',
    });
    work.releaseRunLease({
      runId: admission.run.id,
      ownerId: first!.leaseOwner,
      fencingToken: first!.fencingToken,
      outcome: 'requeue',
      reasonCode: 'confirmed_delivery_failure',
      releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id));
    turns.recordAttempt('turn_delivery-retry', 1);
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    });
    assert.equal(second?.phase, 'delivery');

    const sent: unknown[] = [];
    let executions = 0;
    let publicReplies = 0;
    const handler = createLedgerSlackRunHandler({
      onPublicMessageDelivered: async (_turn, _assignment, delivery) => {
        assert.deepEqual(delivery, { messageTs: '100.002', text: 'Persisted answer' });
        assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'delivered');
        publicReplies += 1;
        if (recovery.contextThrows) throw new Error('context unavailable');
      },
      work: work as unknown as WorkStore,
      turns,
      client: {
        chat: {
          postMessage: async (actual: unknown) => {
            sent.push(actual);
            return { ok: true, channel: 'D_canary', ts: '100.002' };
          },
        },
      } as unknown as WebClient,
      executeTurn: (async () => {
        executions += 1;
      }) as LedgerSlackTurnExecutor,
      now: () => ++clock,
    });
    assert.deepEqual(await handler(second!), { kind: 'completed' });
    assert.equal(executions, 0);
    assert.equal(publicReplies, 1);
    assert.deepEqual(sent, [payload]);
    assert.equal(work.getRun(admission.run.id)?.status, 'settled');
    assert.equal(work.getRun(admission.run.id)?.terminalDisposition, recovery.outcome);
    const deliveredRun = work.getRun(admission.run.id)!;
    assert.equal(isDeliveredOnboardingReply({
      work: admission.work, binding: admission.binding, run: deliveredRun,
    }, { workspaceId: 'T_canary', slackUserId: 'U_member', tryStartedAt: NOW }),
    recovery.outcome === 'succeeded');
    assert.deepEqual(work.finalizeRunDelivery({
      runId: deliveredRun.id, fencingToken: second!.fencingToken,
      attemptId: deliveredRun.deliveryAttemptId!, outcome: 'delivered',
      deliveryRef: deliveredRun.deliveryRef!, finalizedAt: deliveredRun.deliveryFinalizedAt!,
    }), deliveredRun);
    assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'delivered');
    assert.equal(turns.getPendingByRunId(admission.run.id), undefined);
  } finally {
    db.close();
  }
});

}

for (const terminal of ['answer', 'failure'] as const) {
for (const certainty of ['failed', 'pending', 'unknown'] as const) {
test(`fallback recovery respects ${certainty} ${terminal} receipt`, async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const work = new WorkStoreLogic(db, { now: () => clock });
    const turns = new TurnJobStoreLogic(db, () => clock);
    const presentations = new SlackRunPresentationStoreLogic(db, () => clock);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('v3-delivery-recovery')));
    const first = work.claimNextInteractiveRun({
      ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock,
    })!;
    const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, () => ++clock);
    await lifecycle.prepareExecution('Prepared input');
    await lifecycle.markInvoked();
    await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
    const attemptId = await lifecycle.beforeDelivery({
      method: 'slack_chat_post_message',
      approvedOutput: 'Persisted answer',
      renderedPayload: JSON.stringify({
        method: 'slack_chat_post_message',
        payload: {channel: 'C_canary', thread_ts: '100.001', text:'Persisted answer'},
      }),
    });
    await lifecycle.afterDelivery({
      attemptId,
      outcome: 'failed',
      safeFailureCode: 'slack_stream_finalize_failed',
    });
    let presentation = presentations.create({
      schemaVersion: 3,
      runId: admission.run.id,
      turnJobId: 'turn_v3-delivery-recovery',
      bindingId: admission.binding.id,
      workBindingGeneration: admission.binding.generation,
      runFencingToken: first.fencingToken,
      owner: { kind: 'chickpea' },
      sessionGeneration: 1,
      currentActivity: {
        kind: 'preparing', action: 'Preparing', object: 'your request', generation: 1, sequence: 1,
        operation: { operationId: 'activity_v3_delivery_recovery_1', certainty: 'pending' },
      },
      root: {
        workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001',
        requesterUserId: 'U_member',
      },
    });
    for (const mutation of [
      { kind: 'select_activity_projection', surface: 'message' as const } as const,
      {
        kind: 'record_activity_receipt', operationId: 'activity_v3_delivery_recovery_1',
        certainty: 'acknowledged' as const, messageTs: '100.003',
      } as const,
      { kind: 'freeze_progressive_eligibility', eligibility: {
        allowed: false, reason: 'other' as const,
      } } as const,
      { kind: 'stream_start_intent' } as const,
      { kind: 'mark_fallback', outcome: 'fallback' as const } as const,
      {
        kind: 'record_terminal_delivery_intent', operationId: 'terminal_v3_delivery_recovery_1',
        result: terminal,
      } as const,
      ...(certainty === 'pending' ? [] : [{
        kind: 'record_terminal_delivery_receipt', operationId: 'terminal_v3_delivery_recovery_1',
        certainty,
      } as const]),
    ]) {
      presentation = transitionPresentation(presentations, presentation, mutation);
    }
    work.releaseRunLease({
      runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
      outcome: 'requeue', reasonCode: 'confirmed_delivery_failure', releasedAt: ++clock,
    });
    turns.enqueue(turnJob(admission.run.id, 'v3-delivery-recovery'));
    if (terminal === 'failure') saveInvalidOutput(turns);
    const second = work.claimNextInteractiveRun({
      ownerId: 'second_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })!;
    const calls: string[] = [];
    let cleanupAttempts = 0;
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore,
      turns,
      client: {
        apiCall: async () => { calls.push('session'); return { ok: true }; },
        chat: {
          postMessage: async () => { calls.push('post'); return {ok:true,channel:'C_canary',ts:'100.002'}; },
          delete: async () => {
            calls.push('activity');
            cleanupAttempts += 1;
            return { ok: true };
          },
        },
      } as unknown as WebClient,
      presentationState: presentationPort(presentations, turns),
      now: () => ++clock,
    });

    const firstResult=await handler(second);
    const lines = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
    assert.deepEqual(lines.map(r => [r.cause, r.notice]), certainty !== 'failed'
      ? [['delivery_failed', 'unknown']] : terminal === 'failure' ? [['result_invalid', 'posted']] : []);

    if (certainty !== 'failed') {
      assert.deepEqual(firstResult, { kind: 'recovery_required', reasonCode: 'slack_presentation_effect_unresolved' });
      assert.equal(calls.filter((call) => call === 'post').length, 0);
      // The driver records this result. Unknown effects retain their ordering
      // fence until the existing authenticated operator quarantine resolves it.
      work.releaseRunLease({
        runId: admission.run.id, ownerId: second.leaseOwner, fencingToken: second.fencingToken,
        outcome: 'recovery_required', reasonCode: firstResult.reasonCode, releasedAt: ++clock,
      });
      const nextInput = submission('next-delivery');
      nextInput.trigger.createdAt = ++clock;
      nextInput.binding.orderingKey = admission.binding.orderingKey;
      const next = work.admitShadowRun(prepareSubmitRun(nextInput));
      assert.equal(work.getRun(admission.run.id)?.status, 'recovery_required');
      assert.equal(work.claimNextInteractiveRun({
        ownerId: 'next_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
      }), undefined);
      work.quarantineRun({
        runId: admission.run.id, adminCredentialId: 'admin_fixture', operatorLabel: 'Test operator',
        authOrigin: 'admin_session', safeReasonCode: 'accepted_unknown',
        requestId: 'request_fallback_quarantine', idempotencyKey: 'work:quarantine:fallback',
        resolvedAt: ++clock,
      });
      assert.equal(work.getRun(admission.run.id)?.terminalDisposition, 'quarantined');
      assert.equal(work.claimNextInteractiveRun({
        ownerId: 'next_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
      })?.run.id, next.run.id);
      return;
    }
    assert.deepEqual(firstResult,{kind:'completed'});
    assert.equal(work.getRun(admission.run.id)?.status,'settled');
    assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'delivered');
    assert.equal(calls.filter((call) => call === 'post').length, 1);
    assert.equal(cleanupAttempts, 1);
    const final = presentations.get(admission.run.id)!;
    assert.equal(final.stream.state, 'finalized');
    assert.equal(final.stream.messageTs, '100.002');
    assert.equal(final.schemaVersion, 3);
    if (final.schemaVersion !== 3 || final.terminalDelivery.state !== 'intended') throw new Error('missing receipt');
    assert.equal(final.terminalDelivery.operation.certainty, 'acknowledged');
    assert.notEqual(final.terminalDelivery.operation.operationId, 'terminal_v3_delivery_recovery_1');
    const nextInput = submission('next-delivery');
    nextInput.binding.orderingKey = admission.binding.orderingKey;
    const next = work.admitShadowRun(prepareSubmitRun(nextInput));
    assert.equal(work.claimNextInteractiveRun({
      ownerId: 'next_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: ++clock,
    })?.run.id, next.run.id);

  } finally {
    db.close();
  }
});


}

}

const recoveredFileIds = ['F1234567', 'F2345678'];

async function stagedFileRecoveryFixture(input: {
  certainty: 'pending' | 'unknown';
  workOutcome?: 'failed' | 'unknown';
  failureCode?: string;
}) {
  let clock = NOW;
  const db = openStateDb(':memory:');
  const now = () => ++clock;
  const work = new WorkStoreLogic(db, { now });
  const turns = new TurnJobStoreLogic(db, now);
  const presentations = new SlackRunPresentationStoreLogic(db, now);
  const admission = work.admitShadowRun(prepareSubmitRun(submission('file-recovery')));
  const first = work.claimNextInteractiveRun({
    ownerId: 'first_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: now(),
  })!;
  const lifecycle = lifecycleFor(work, admission.run.id, first.fencingToken, now);
  await lifecycle.prepareExecution('Prepared input');
  await lifecycle.markInvoked();
  await lifecycle.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
  const fallback = {
    channel: 'C_canary', thread_ts: '100.001', username: 'Canary',
    text: `Persisted answer\n\n${ARTIFACT_UNDELIVERED_NOTE}`,
  };
  const rendered = JSON.stringify({
    method: 'slack_files_complete',
    completion: {
      files: recoveredFileIds.map((id) => ({ id })), channel_id: 'C_canary', thread_ts: '100.001',
      username: 'Canary', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Persisted answer' } }],
    },
    share: { fileIds: recoveredFileIds, channel: 'C_canary', threadTs: '100.001' },
    rejectedFallback: fallback,
  });
  const originalAttemptId = await lifecycle.beforeDelivery({
    method: 'slack_files_complete', approvedOutput: 'Persisted answer', renderedPayload: rendered,
  });
  if (input.workOutcome) await lifecycle.afterDelivery({
    attemptId: originalAttemptId, outcome: input.workOutcome,
    safeFailureCode: input.failureCode ?? `slack_files_complete_${input.workOutcome}`,
  });
  let presentation = presentations.create({
    schemaVersion: 3, runId: admission.run.id, turnJobId: 'turn_file-recovery',
    bindingId: admission.binding.id, workBindingGeneration: admission.binding.generation,
    runFencingToken: first.fencingToken, owner: { kind: 'chickpea' }, sessionGeneration: 1,
    currentActivity: {
      kind: 'preparing', action: 'Preparing', object: 'your request', generation: 1, sequence: 1,
      operation: { operationId: 'activity_file_recovery', certainty: 'pending' },
    },
    root: {
      workspaceId: 'T_canary', channelId: 'C_canary', threadTs: '100.001', requesterUserId: 'U_member',
    },
  });
  for (const mutation of [
    { kind: 'select_activity_projection', surface: 'message' } as const,
    { kind: 'record_activity_receipt', operationId: 'activity_file_recovery', certainty: 'acknowledged', messageTs: '100.003' } as const,
    { kind: 'mark_file_share_intent' } as const,
    { kind: 'record_terminal_delivery_intent', operationId: 'terminal_file_recovery', result: 'answer' } as const,
    ...(input.certainty === 'unknown' ? [{
      kind: 'record_terminal_delivery_receipt', operationId: 'terminal_file_recovery', certainty: 'unknown',
    } as const] : []),
  ]) presentation = transitionPresentation(presentations, presentation, mutation);
  turns.enqueue(turnJob(admission.run.id, 'file-recovery'));
  if (input.workOutcome !== 'unknown') work.releaseRunLease({
    runId: admission.run.id, ownerId: first.leaseOwner, fencingToken: first.fencingToken,
    outcome: 'requeue', reasonCode: 'interrupted', releasedAt: now(),
  });
  const claim = () => work.claimNextInteractiveRun({
    ownerId: 'recovery_worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: now(),
  });
  return { db, work, turns, presentations, presentation, admission, originalAttemptId, rendered, fallback, now, claim };
}

for (const certainty of ['pending', 'unknown'] as const) {
  test(`pending file completion reconciles every exact share with ${certainty} terminal certainty`, async () => {
    const fixture = await stagedFileRecoveryFixture({ certainty });
    const { db, work, turns, presentations, admission, originalAttemptId, now } = fixture;
    try {
      const reads: string[] = [];
      const deletes: string[] = [];
      const publicReplies: unknown[] = [];
      const handler = createLedgerSlackRunHandler({
        work: work as unknown as WorkStore, turns, now,
        presentationState: presentationPort(presentations, turns),
        executeTurn: async () => { assert.fail('File recovery must not run the Agent.'); },
        onPublicMessageDelivered: async (_turn, _assignment, delivery) => { publicReplies.push(delivery); },
        client: {
          apiCall: async () => ({ ok: true }),
          files: {
            completeUploadExternal: async () => { assert.fail('Never complete a persisted file again.'); },
            info: async ({ file }: { file: string }) => {
              reads.push(file);
              return { ok: true, file: { id: file, shares: { public: {
                C_canary: [{ ts: '100.004', thread_ts: '100.001' }],
              } } } };
            },
          },
          chat: {
            postMessage: async () => { assert.fail('Readback must not post another message.'); },
            delete: async ({ ts }: { ts: string }) => { deletes.push(ts); return { ok: true }; },
          },
        } as unknown as WebClient,
      });
      assert.deepEqual(await handler(fixture.claim()!), { kind: 'completed' });
      assert.deepEqual(reads, recoveredFileIds);
      assert.equal(work.getRun(admission.run.id)?.deliveryAttemptId, originalAttemptId);
      assert.equal(work.getRun(admission.run.id)?.deliveryRef, 'slack:C_canary:100.004');
      assert.equal(work.getRun(admission.run.id)?.status, 'settled');
      assert.deepEqual(publicReplies, [{ messageTs: '100.004', text: 'Persisted answer' }]);
      assert.deepEqual(deletes, ['100.003'], 'Only the activity message is retired.');
      const final = presentations.get(admission.run.id)!;
      assert.equal(final.stream.state, 'finalized');
      assert.equal(final.stream.messageTs, '100.004');
      assert.equal(final.schemaVersion === 3 && final.terminalDelivery.state === 'intended' &&
        final.terminalDelivery.operation.certainty, 'acknowledged');
    } finally { db.close(); }
  });
}

for (const missing of ['all', 'one', 'different_thread', 'different_message'] as const) {
  test(`file reconciliation stays unknown with ${missing} shares and never posts`, async () => {
    const fixture = await stagedFileRecoveryFixture({ certainty: 'unknown' });
    const { db, work, turns, presentations, admission, originalAttemptId, now } = fixture;
    try {
      const handler = createLedgerSlackRunHandler({
        work: work as unknown as WorkStore, turns, now,
        presentationState: presentationPort(presentations, turns),
        client: {
          apiCall: async () => ({ ok: true }),
          files: {
            completeUploadExternal: async () => { assert.fail('Completion must not repeat.'); },
            info: async ({ file }: { file: string }) => ({ ok: true, file: { id: file, shares: { public: {
              C_canary: missing === 'all' || missing === 'one' && file === recoveredFileIds[1] ? [] : [{
                ts: missing === 'different_message' && file === recoveredFileIds[1] ? '100.005' : '100.004',
                thread_ts: missing === 'different_thread' ? '100.009' : '100.001',
              }],
            } } } }),
          },
          chat: {
            postMessage: async () => { assert.fail('Ambiguous file completion cannot fall back.'); },
            delete: async () => ({ ok: true }),
          },
        } as unknown as WebClient,
      });
      assert.deepEqual(await handler(fixture.claim()!), { kind: 'completed' });
      assert.equal(work.getRun(admission.run.id)?.deliveryAttemptId, originalAttemptId);
      assert.equal(work.getRun(admission.run.id)?.deliveryStatus, 'unknown');
      assert.equal(work.getRun(admission.run.id)?.status, 'recovery_required');
      assert.equal(fixture.claim(), undefined);
    } finally { db.close(); }
  });
}

for (const certainty of ['pending', 'unknown'] as const) {
for (const crashAt of ['after_rejection', 'after_fallback_render', 'after_terminal_intent'] as const) {
  test(`confirmed file rejection resumes its exact text fallback ${crashAt} with ${certainty} terminal`, async () => {
    const fixture = await stagedFileRecoveryFixture({ certainty, workOutcome: 'failed' });
    const { db, work, turns, presentations, admission, now, rendered, fallback } = fixture;
    try {
      if (crashAt !== 'after_rejection') {
        let presentation = transitionPresentation(presentations, fixture.presentation, {
          kind: 'record_terminal_delivery_receipt', operationId: 'terminal_file_recovery', certainty: 'failed',
        });
        const run = work.getRun(admission.run.id)!;
        work.recordRunResponse({
          runId: run.id, fencingToken: run.fencingToken, sensitivity: 'public',
          approvedOutput: 'Persisted answer', renderedPayload: rejectedFileFallbackPayload(rendered), recordedAt: now(),
        });
        if (crashAt === 'after_terminal_intent') presentation = transitionPresentation(presentations, presentation, {
          kind: 'retry_terminal_delivery', operationId: 'terminal_file_recovery_retry',
        });
      }
      const sent: unknown[] = [];
      const handler = createLedgerSlackRunHandler({
        work: work as unknown as WorkStore, turns, now,
        presentationState: presentationPort(presentations, turns),
        client: {
          apiCall: async () => ({ ok: true }),
          files: {
            completeUploadExternal: async () => { assert.fail('Rejected completion must not repeat.'); },
            info: async () => { assert.fail('A durable rejection already proves the fallback is owed.'); },
          },
          chat: {
            postMessage: async (payload: unknown) => { sent.push(payload); return { ok: true, channel: 'C_canary', ts: '100.004' }; },
            delete: async () => ({ ok: true }),
          },
        } as unknown as WebClient,
      });
      assert.deepEqual(await handler(fixture.claim()!), { kind: 'completed' });
      assert.deepEqual(sent, [fallback]);
      const run = work.getRun(admission.run.id)!;
      assert.equal(run.deliveryMethod, 'slack_chat_post_message');
      assert.equal(run.deliveryStatus, 'delivered');
      assert.equal(work.getContent(run.policyApprovedOutputRef!)?.body, 'Persisted answer');
      assert.equal(work.getContent(run.renderedPayloadRef!)?.body, rejectedFileFallbackPayload(rendered));
      assert.equal(presentations.get(admission.run.id)?.stream.state, 'finalized');
    } finally { db.close(); }
  });
}
}

test('a durable unknown file completion remains fenced outside automatic claims', async () => {
  const fixture = await stagedFileRecoveryFixture({ certainty: 'unknown', workOutcome: 'unknown' });
  try {
    assert.equal(fixture.claim(), undefined);
    assert.equal(fixture.work.getRun(fixture.admission.run.id)?.status, 'recovery_required');
  } finally { fixture.db.close(); }
});

test('a fresh state store finds an interrupted alarm dispatch to resume', () => {
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => NOW);
    assert.equal(turns.hasInterruptedAlarmDispatch(), false);
    turns.enqueue({ id: 'queued', evtKey: 'evt_q', msgKey: 'msg_q', turn: turn(), assignment: assignment() });
    assert.equal(turns.hasInterruptedAlarmDispatch(), false, 'a turn not yet dispatched waits for its own wake');
    turns.freezeRuntimePlan('queued', compileRuntimePlanV2({
      turn: turn(), assignment: assignment(), instructions: 'Test.', memoryEpoch: 1,
    }));
    turns.prepareFlueDispatch('queued', 'Test.', { generation: 'queued' });
    assert.equal(turns.hasInterruptedAlarmDispatch(), true, 'a dispatched alarm turn needs an observer');
    // A retried Slack delivery admits the same message once (the gateway
    // inbox reclaims orphaned deliveries on that guarantee).
    assert.equal(
      turns.enqueue({ id: 'queued', evtKey: 'evt_q', msgKey: 'msg_q', turn: turn(), assignment: assignment() }),
      false,
    );
    turns.markDelivered('queued');
    assert.equal(turns.hasInterruptedAlarmDispatch(), false);
  } finally { db.close(); }
});

test('the ledger executes and retries an interrupted teammate request', async () => {
  const { enroll, unusedEngineBinding, useOfflineEngineLaneForTests } = await import('./fixtures/engine-binding.ts');
  const { getConfigStore, closeNodeStateStores } = await import('../src/config/state-backend.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const dir = mkdtempSync((await import('node:os')).tmpdir() + '/ledger-fold-');
  const previous = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = dir + '/test.db';
  const db = openStateDb(process.env.SLACK_STATE_DB_PATH);
  try {
    const work = new WorkStoreLogic(db, { now: () => NOW });
    const turns = new TurnJobStoreLogic(db, () => NOW);
    const admission = work.admitShadowRun(prepareSubmitRun(submission('foreign')));
    const job = turnJob(admission.run.id, 'foreign');
    job.assignment.model = 'anthropic/claude-sonnet-4-6';
    job.turn.actorMembershipId = 'other';
    await getConfigStore().createAgent({ ...job.assignment.agent, creatorMembershipId: 'owner' });
    await enroll(getConfigStore(), job.assignment.agentId);
    turns.enqueue(job);
    const claim = work.claimNextInteractiveRun({
      ownerId: 'worker', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: NOW,
    })!;
    useOfflineEngineLaneForTests({
      ENGINE: unusedEngineBinding,
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    });
    const actors: unknown[] = [];
    const handler = createLedgerSlackRunHandler({
      work: work as unknown as WorkStore, turns, client: {} as WebClient,
      executeTurn: (async turn => {
        actors.push(turn.actorMembershipId);
        throw new Error('interrupted before submit');
      }) as LedgerSlackTurnExecutor,
    });
    assert.deepEqual(await handler(claim), {
      kind: 'requeue', reasonCode: 'ledger_turn_failed_before_submit',
    });
    assert.deepEqual(actors, ['other']);
  } finally {
    useOfflineEngineLaneForTests(undefined);
    db.close();
    closeNodeStateStores();
    if (previous === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
