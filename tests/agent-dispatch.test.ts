import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  agentFailureText,
  AgentObservationYield,
  AgentPromptFailure,
  AgentReplyReadInterrupted,
  classifyAgentPromptFailure,
  flueTurnDriver,
  WebTurnUnstaged,
  promptSlackThreadAgent,
  StateStoreUnavailable,
  type SlackFlueDispatchState,
} from '../src/slack/flue-dispatch.ts';
import { canonicalSlackMarkdownText, streamableSlackMarkdownPrefix } from '../src/slack/message-format.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from '../src/slack/presentation-intent.ts';
import type { AgentInstanceHandle } from '@flue/runtime';
import { AgentInstanceExistsError, AgentInstanceNotFoundError, AgentRunError } from '@flue/runtime';
import type {
  FlueDispatchEnvelopeV1,
  FlueDispatchReceiptV1,
  FlueSettlementCheckpointV1,
} from '../src/slack/turn-job-types.ts';
import {
  AGENT_FAILURE_TEXT,
  OPENAI_SUBSCRIPTION_POLICY_TEXT,
  OPENAI_SUBSCRIPTION_QUOTA_TEXT,
  OPENAI_SUBSCRIPTION_RECONNECT_TEXT,
  PROVIDER_FAILURE_TEXT,
} from '../src/slack/web-client-presenter.ts';
import type { SlackProgressiveReadRelay } from '../src/slack/progressive-relay.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME } from '../src/slack/table-presentation.ts';
import { CODING_WORKSPACE_USE_DATA_NAME } from '../src/sandbox/workspace-use.ts';
import { WORKSPACE_MILESTONE_DATA_NAME, type WorkspaceMilestoneRecord } from '../src/slack/coding-worker-run.ts';
import { createBoundedAgentReplyReader } from '../src/slack/bounded-agent-observation.ts';
import type { TurnWork } from '../src/observability/runtime-latency.ts';

function envelope(type: string, message: string): string {
  return JSON.stringify({ error: { type, message, details: 'private detail' } });
}

test('agent prompt failure classification distinguishes provider and unknown errors', () => {
  // A coding workspace never fails the turn; container-shaped errors are the Agent's.
  for (const [type, message] of [
    ['sandbox_unavailable', 'The coding workspace is temporarily unavailable.'],
    ['operation_failed', 'Agent turn failed: Maximum number of running container instances exceeded.'],
    ['sandbox_session_cap_reached', 'Monthly limit reached.'],
  ] as const) {
    assert.equal(classifyAgentPromptFailure(500, envelope(type, message)), 'agent', type);
  }
  assert.equal(
    classifyAgentPromptFailure(
      500,
      envelope('cloudflare_ai_binding_error', 'Cloudflare AI binding request failed.'),
    ),
    'provider',
  );
  assert.equal(
    classifyAgentPromptFailure(
      500,
      envelope('operation_failed', 'OpenAI subscription operation failed (auth_reconnect_required).'),
    ),
    'openai-subscription-reconnect',
  );
  assert.equal(
    classifyAgentPromptFailure(
      500,
      envelope('operation_failed', 'OpenAI subscription operation failed (subscription_quota_exhausted).'),
    ),
    'openai-subscription-quota',
  );
  assert.equal(
    classifyAgentPromptFailure(
      500,
      envelope('operation_failed', 'OpenAI subscription operation failed (originator_rejected).'),
    ),
    'openai-subscription-policy',
  );
  assert.equal(
    classifyAgentPromptFailure(500, envelope('operation_failed', 'Tool execution failed.')),
    'agent',
  );
  assert.equal(classifyAgentPromptFailure(500, 'not-json'), 'agent');
});

test('Slack failure copy uses only the public-safe failure category', () => {
  assert.equal(agentFailureText(new AgentPromptFailure('provider', 500)), PROVIDER_FAILURE_TEXT);
  const context = new AgentPromptFailure('provider');
  context.diagnostic = { stage: 'model', cause: 'context_too_long' };
  context.toolCallCount = 0;
  assert.equal(agentFailureText(context),
    'This conversation is too long for the selected model. Start a new conversation, or ask for less at once.');
  assert.equal(
    agentFailureText(new AgentPromptFailure('openai-subscription-reconnect', 500)),
    OPENAI_SUBSCRIPTION_RECONNECT_TEXT,
  );
  assert.equal(
    agentFailureText(new AgentPromptFailure('openai-subscription-quota', 500)),
    OPENAI_SUBSCRIPTION_QUOTA_TEXT,
  );
  assert.equal(
    agentFailureText(new AgentPromptFailure('openai-subscription-policy', 500)),
    OPENAI_SUBSCRIPTION_POLICY_TEXT,
  );
  assert.equal(agentFailureText(new AgentPromptFailure('agent', 500)), AGENT_FAILURE_TEXT);
  assert.equal(agentFailureText(new Error('raw secret')), AGENT_FAILURE_TEXT);
});

const ENVELOPE = {
  schemaVersion: 1,
  agentName: 'chickpea-slack-v2',
  instanceId: `agent_${'a'.repeat(40)}`,
  uid: null,
  message: { kind: 'user', body: 'hello' },
  initialData: { schemaVersion: 2 },
  idempotencyKey: 'turn_dispatch_test',
} as unknown as FlueDispatchEnvelopeV1;

const RECEIPT: FlueDispatchReceiptV1 = {
  submissionId: 'submission_dispatch_test',
  acceptedAt: '2026-08-01T12:00:00.000Z',
  uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
};

function state(
  overrides: Partial<SlackFlueDispatchState> = {},
): SlackFlueDispatchState {
  return {
    prepare: async () => ENVELOPE,
    reconcileExistingInstance: async (uid) => {
      const { initialData: _creationData, ...rest } = ENVELOPE;
      return { ...rest, uid };
    },
    recordReceipt: async (receipt) => receipt,
    recordSettlement: async (settlement) => settlement,
    markRecoveryRequired: async () => {},
    ...overrides,
  };
}

function historySnapshot(submissionId: string, text: string) {
  return {
    v: 1, conversationId: 'c', offset: '1',
    messages: [{ id: 'reply', role: 'assistant', submissionId, parts: [{ type: 'text', text }] }],
    settlements: [{ submissionId, outcome: 'completed' }],
  };
}

function handle(overrides: Partial<AgentInstanceHandle>): AgentInstanceHandle {
  return {
    id: ENVELOPE.instanceId,
    dispatch: async () => RECEIPT,
    read: async () => ({
      text: 'done',
      data: {},
      submissionId: RECEIPT.submissionId,
      uid: RECEIPT.uid,
      metadata: {
        chickpea: {
          schemaVersion: 1,
          requestedModel: 'local-stub/x',
          usage: { input: 2, output: 3, totalTokens: 5 },
          returnedModel: { provider: 'local-stub', id: 'x' },
        },
      },
    }),
    abort: async () => {},
    ...overrides,
  };
}

function promptInput(dispatchState: SlackFlueDispatchState, agent: AgentInstanceHandle) {
  return {
    message: 'hello',
    state: dispatchState,
    turnId: 'turn_dispatch_test',
    conversationKey: 'T1:C1:1.0',
    requestedModel: 'local-stub/x',
    handle: agent,
    now: () => 1_800_000_000_000,
  };
}


test('the host turn hands its thread images, archives, and change-tools signal to the durable dispatch preparation', async () => {
  const prepared: unknown[][] = [];
  const records = [{
    conversationKey: 'T1:C1:1.0',
    fileId: 'F00000000AA',
    filename: 'logo.png',
    mimeType: 'image/png',
    origin: 'person' as const,
    messageTs: '1.0',
  }];
  const prepare: SlackFlueDispatchState['prepare'] = async (
    _message, _observation, threadImages, admittedListIds, _envelope, threadFileIds, workspaceChangeTools,
  ) => {
    prepared.push([threadImages, admittedListIds, threadFileIds, workspaceChangeTools]);
    return ENVELOPE;
  };
  await promptSlackThreadAgent({
    ...promptInput(state({ prepare }), handle({})),
    threadImages: records,
    admittedListIds: ['FEXISTING'],
    threadFileIds: ['F0Q3PACK001'],
    workspaceChangeTools: true,
  });
  // Omitting the images is the no-image turn, not a different contract.
  await promptSlackThreadAgent({ ...promptInput(state({ prepare }), handle({})) });
  assert.deepEqual(prepared, [
    [records, ['FEXISTING'], ['F0Q3PACK001'], true],
    [undefined, undefined, undefined, undefined],
  ]);
});

test('the turn envelope is built before the first dispatch only, and a failed build still dispatches', async () => {
  const frozen = { schemaVersion: 1 } as unknown as NonNullable<
    Parameters<SlackFlueDispatchState['prepare']>[4]
  >;
  const prepared: unknown[] = [];
  let builds = 0;
  const prepare: SlackFlueDispatchState['prepare'] = async (...args) => {
    prepared.push(args[4]);
    return ENVELOPE;
  };
  await promptSlackThreadAgent({
    ...promptInput(state({ prepare }), handle({})),
    buildTurnEnvelope: async () => {
      builds += 1;
      return frozen;
    },
  });
  // A retry that already holds its dispatch envelope never rebuilds.
  await promptSlackThreadAgent({
    ...promptInput(state({ prepare, dispatchEnvelope: ENVELOPE }), handle({})),
    buildTurnEnvelope: async () => {
      builds += 1;
      return frozen;
    },
  });
  await promptSlackThreadAgent({
    ...promptInput(state({ prepare }), handle({})),
    buildTurnEnvelope: async () => {
      throw new Error('settings unavailable');
    },
  });
  assert.equal(builds, 1);
  assert.deepEqual(prepared, [frozen, undefined]);
});

test('dispatch persists only the completed assistant step after an interrupted prefix', async () => {
  const dispatchState = state();
  const agent = handle({ read: async (_receipt, options) => {
    let index = 0;
    for (const text of ['Found the original at 123.', 'Found the original. Complete answer.']) {
      // Flue deliberately maps both steps onto the same response message ID.
      options?.onEvent?.({ type: 'message-started', conversationId: 'conversation',
        messageId: 'response', submissionId: RECEIPT.submissionId, position: { batch: 1, index: index++ } });
      options?.onEvent?.({ type: 'message-delta', conversationId: 'conversation',
        messageId: 'response', kind: 'text', delta: text, position: { batch: 1, index: index++ } });
      options?.onEvent?.({ type: 'message-completed', conversationId: 'conversation',
        messageId: 'response', position: { batch: 1, index: index++ } });
    }
    return { text: 'Found the original at 123.\n\nFound the original. Complete answer.',
      submissionId: RECEIPT.submissionId, data: {} };
  } });
  const result = await promptSlackThreadAgent(promptInput(dispatchState, agent));
  assert.equal(result.text, 'Found the original. Complete answer.');
  assert.equal(dispatchState.flueSettlement?.outcome === 'completed' &&
    dispatchState.flueSettlement.result.text, result.text);
});

test('dispatch diagnostics distinguish failed settlement from an empty completed reply without logging content', async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  for (const stage of ['model', 'result'] as const) {
    const dispatchState = state();
    await assert.rejects(() => promptSlackThreadAgent(promptInput(dispatchState, handle({
      async read() {
        if (stage === 'model') throw new AgentRunError({
          outcome: 'failed', submissionId: RECEIPT.submissionId,
          cause: { type: 'internal_error', message: 'private prompt Bearer secret' },
        });
        return { text: '', data: { private: ['Bearer secret'] }, metadata: {},
          submissionId: RECEIPT.submissionId };
      },
    }))), (error: unknown) => error instanceof AgentPromptFailure && !error.retryable &&
      error.diagnostic?.stage === stage && error.diagnostic.cause === (stage === 'model' ? 'unknown' : 'result_invalid'));
    assert.equal(dispatchState.flueSettlement?.outcome, 'failed');
  }
  assert.deepEqual(logs, [], 'only the caller knows how the turn ended');
  assert.doesNotMatch(JSON.stringify(logs), /private|Bearer|secret|submission_dispatch_test/);
});

test('an unavailable diagnostic logger cannot prevent failed-result settlement', async (t) => {
  t.mock.method(console, 'error', () => { throw new Error('logger unavailable'); });
  const dispatchState = state();
  await assert.rejects(() => promptSlackThreadAgent(promptInput(dispatchState, handle({
    async read() { return { text: '', data: {}, metadata: {}, submissionId: RECEIPT.submissionId }; },
  }))), (error: unknown) => error instanceof AgentPromptFailure && error.kind === 'agent');
  assert.equal(dispatchState.flueSettlement?.outcome, 'failed');
});

test('lost dispatch acknowledgment repeats the identical key and adopts the receipt', async () => {
  const sent: unknown[] = [];
  const dispatchState = state({ dispatchEnvelope: ENVELOPE });
  await assert.rejects(
    () => promptSlackThreadAgent(promptInput(dispatchState, handle({
      async dispatch(request) {
        sent.push(structuredClone(request));
        throw new Error('ack lost');
      },
    }))),
    (error: unknown) => error instanceof AgentPromptFailure && error.retryable,
  );
  let recorded: FlueDispatchReceiptV1 | undefined;
  const result = await promptSlackThreadAgent(promptInput(state({
    dispatchEnvelope: ENVELOPE,
    async recordReceipt(receipt) {
      recorded = receipt;
      return receipt;
    },
  }), handle({
    async dispatch(request) {
      sent.push(structuredClone(request));
      return { ...RECEIPT, deduplicated: true };
    },
  })));
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(recorded?.deduplicated, true);
  assert.equal(result.text, 'done');
});

test('a create-only collision adopts the returned uid before retrying admission', async () => {
  const existingUid = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAZ';
  const requests: unknown[] = [];
  let reconciledUid: string | undefined;
  let calls = 0;
  const dispatchState = state({
    dispatchEnvelope: ENVELOPE,
    reconcileExistingInstance: async (uid) => {
      reconciledUid = uid;
      const { initialData: _creationData, ...rest } = ENVELOPE;
      return { ...rest, uid };
    },
  });
  const result = await promptSlackThreadAgent(promptInput(dispatchState, handle({
    async dispatch(request) {
      requests.push(structuredClone(request));
      calls += 1;
      if (calls === 1) {
        throw new AgentInstanceExistsError({ id: ENVELOPE.instanceId, uid: existingUid });
      }
      return { ...RECEIPT, uid: existingUid };
    },
  })));
  assert.equal(result.text, 'done');
  assert.equal(reconciledUid, existingUid);
  assert.equal(requests.length, 2);
  assert.equal('initialData' in (requests[1] as Record<string, unknown>), false);
  assert.equal(dispatchState.dispatchEnvelope?.uid, existingUid);
});

test('a transient read interruption retains the receipt and does not checkpoint failure', async () => {
  let settlements = 0;
  const dispatchState = state({
    dispatchEnvelope: ENVELOPE,
    dispatchReceipt: RECEIPT,
    recordSettlement: async (settlement) => {
      settlements += 1;
      return settlement;
    },
  });
  await assert.rejects(
    () => promptSlackThreadAgent(promptInput(dispatchState, handle({
      async read() { throw new TypeError('Network connection lost'); },
    }))),
    (error: unknown) => error instanceof AgentPromptFailure && error.retryable,
  );
  assert.equal(settlements, 0);
  assert.equal(dispatchState.flueSettlement, undefined);

  const recovered = await promptSlackThreadAgent(promptInput(dispatchState, handle({})));
  assert.equal(recovered.text, 'done');
  assert.equal(settlements, 1);
});

test('a missing expected instance enters recovery without fabricating a settlement', async () => {
  let reason: string | undefined;
  let settlements = 0;
  await assert.rejects(
    () => promptSlackThreadAgent(promptInput(state({
      dispatchEnvelope: ENVELOPE,
      dispatchReceipt: RECEIPT,
      recordSettlement: async (settlement) => {
        settlements += 1;
        return settlement;
      },
      markRecoveryRequired: async (value) => { reason = value; },
    }), handle({
      async read() { throw new AgentInstanceNotFoundError({ id: ENVELOPE.instanceId }); },
    }))),
    (error: unknown) => error instanceof AgentPromptFailure && error.recoveryRequired,
  );
  assert.equal(reason, 'flue_expected_instance_missing');
  assert.equal(settlements, 0);
});

test('the Flue driver cancels a refused early start and never sends the prepared envelope', async () => {
  const calls: string[] = [];
  await assert.rejects(flueTurnDriver.execute({
    ...promptInput(state({ dispatchEnvelope: ENVELOPE }), handle({
      dispatch: async () => assert.fail('no dispatch after refusal'),
    })),
    dispatchAllowed: async () => { calls.push('check'); return false; },
    onDispatchSent: () => calls.push('sent'),
    pendingStart: {
      cancel: async () => { calls.push('cancel'); },
      finish: () => calls.push('finish'),
    },
  }), WebTurnUnstaged);
  assert.deepEqual(calls, ['check', 'cancel', 'finish']);
});

test('the Flue driver transfers responsibility to the receipt before observation', async () => {
  const calls: string[] = [];
  const checkpoints = state({
    recordReceipt: async receipt => { calls.push('receipt'); return receipt; },
    recordSettlement: async settlement => { calls.push('commit'); return settlement; },
  });
  await flueTurnDriver.execute({
    ...promptInput(checkpoints, handle({})),
    dispatchAllowed: async () => { calls.push('check'); return true; },
    onDispatchSent: () => calls.push('sent'),
    onObservationStarted: () => calls.push('observe'),
    onSettlementObserved: () => calls.push('settled'),
    pendingStart: {
      cancel: async () => { calls.push('cancel'); },
      finish: () => calls.push('finish'),
    },
  });
  assert.deepEqual(calls, ['check', 'sent', 'receipt', 'observe', 'settled', 'commit', 'finish']);
  assert.equal(checkpoints.flueSettlement?.outcome, 'completed');
});

test('saved receipt reattaches with read and saved settlement skips Flue entirely', async () => {
  let reads = 0;
  const result = await flueTurnDriver.execute(promptInput(state({
    dispatchEnvelope: ENVELOPE,
    dispatchReceipt: RECEIPT,
  }), handle({
    async dispatch() {
      throw new Error('dispatch must not run');
    },
    async read(target) {
      reads += 1;
      assert.equal(typeof target === 'string' ? target : target.submissionId, RECEIPT.submissionId);
      return {
        text: 'reattached', data: {}, submissionId: RECEIPT.submissionId,
        metadata: {
          chickpea: {
            schemaVersion: 1,
            requestedModel: 'local-stub/x',
            usage: { input: 1, output: 1, totalTokens: 2 },
          },
        },
      };
    },
  })));
  assert.equal(reads, 1);
  assert.equal(result.text, 'reattached');

  const settlement: FlueSettlementCheckpointV1 = {
    outcome: 'completed',
    settledAt: 1_800_000_000_000,
    result,
  };
  let beforeResult = 0;
  const replay = await flueTurnDriver.execute({ ...promptInput(state({
    dispatchEnvelope: ENVELOPE,
    dispatchReceipt: RECEIPT,
    flueSettlement: settlement,
  }), handle({
    async dispatch() { throw new Error('dispatch must not run'); },
    async read() { throw new Error('read must not run'); },
  })), beforeResult: async () => { beforeResult += 1; } });
  assert.deepEqual(replay, result);
  assert.equal(beforeResult, 1, 'saved settlement still runs the pre-reply notice seam');
});

test('native table intent is reduced into and replayed from the durable settlement', async () => {
  let persisted: FlueSettlementCheckpointV1 | undefined;
  const dispatchState = state({
    async recordSettlement(settlement) {
      persisted = structuredClone(settlement);
      return settlement;
    },
  });
  const result = await promptSlackThreadAgent(promptInput(dispatchState, handle({
    async read() {
      return {
        text: 'The allocation is ready for review.',
        data: {
          [SLACK_TABLE_PRESENTATION_DATA_NAME]: [{
            caption: 'Synthetic allocation',
            presentation: 'static',
            columns: [
              { header: 'Component' },
              { header: 'Amount', type: 'number' },
            ],
            rows: [
              ['Taxable', 9_350],
              ['Non-taxable', 650],
              ['Employer tax', 420],
              ['Benefits', 80],
              ['Gross addition', 10_500],
              ['Net addition', 9_920],
              ['Total', 10_000],
            ],
            rowHeaderIndex: 0,
          }],
        },
        submissionId: RECEIPT.submissionId,
        uid: RECEIPT.uid,
        metadata: {},
      };
    },
  })));

  assert.equal(result.tablePresentations?.[0]?.caption, 'Synthetic allocation');
  assert.deepEqual(persisted?.outcome === 'completed'
    ? persisted.result.tablePresentations
    : undefined, result.tablePresentations);
  if (!persisted) assert.fail('completed settlement was not persisted');

  const replay = await promptSlackThreadAgent(promptInput(state({
    flueSettlement: persisted,
  }), handle({
    async dispatch() { throw new Error('dispatch must not run'); },
    async read() { throw new Error('read must not run'); },
  })));
  assert.deepEqual(replay.tablePresentations, result.tablePresentations);
});

// Also caught: the settled reply handed to the caller only after its
// settlement record, which delays the reads the caller starts on it.
test('receipt-scoped relay is prepared after durable receipt and drains after settlement', async () => {
  const operations: string[] = [];
  const relay: SlackProgressiveReadRelay = {
    onEvent(chunk) {
      operations.push(`event:${chunk.type}`);
    },
    async closeAndDrain() {
      operations.push('relay:closed');
      return {
        acceptedChunks: 1,
        acceptedBytes: 4,
        targetMessageCompleted: true,
        invalidated: false,
      };
    },
    async suspendAndDrain() {
      operations.push('relay:suspended');
      return {
        acceptedChunks: 0,
        acceptedBytes: 0,
        targetMessageCompleted: false,
        invalidated: false,
      };
    },
    async invalidateAndDrain(reason) {
      operations.push(`relay:invalid:${reason}`);
      return {
        acceptedChunks: 0,
        acceptedBytes: 0,
        targetMessageCompleted: false,
        invalidated: true,
        invalidationReason: reason,
      };
    },
  };
  const dispatchState = state({
    async recordReceipt(receipt) {
      operations.push('receipt:persisted');
      return receipt;
    },
    async recordSettlement(settlement) {
      operations.push('settlement:persisted');
      return settlement;
    },
  });
  const result = await promptSlackThreadAgent({
    ...promptInput(dispatchState, handle({
      async read(_receipt, options) {
        assert.equal(typeof options?.onEvent, 'function');
        options?.onEvent?.({
          type: 'message-delta',
          conversationId: 'conversation_dispatch',
          messageId: 'message_dispatch',
          kind: 'text',
          delta: 'done',
          position: { batch: 1, index: 0 },
        });
        return {
          text: 'done', data: {}, submissionId: RECEIPT.submissionId,
          metadata: {
            chickpea: {
              schemaVersion: 1,
              requestedModel: 'local-stub/x',
              usage: { input: 1, output: 1, totalTokens: 2 },
            },
          },
        };
      },
    })),
    prepareProgressiveRelay: async ({ instanceId, receipt }) => {
      operations.push(`relay:prepared:${instanceId}:${receipt.submissionId}`);
      return relay;
    },
    beforeResult: async () => { operations.push('before:result'); },
    onSettlementObserved: (settled) => { operations.push(`settlement:observed:${settled.text}`); },
  });

  assert.equal(result.text, 'done');
  assert.deepEqual(operations, [
    'receipt:persisted',
    `relay:prepared:${ENVELOPE.instanceId}:${RECEIPT.submissionId}`,
    'event:message-delta',
    'settlement:observed:done',
    'settlement:persisted',
    'relay:closed',
    'before:result',
  ]);
});

test('a relay that cannot be set up is logged and the turn is answered without live streaming', async (t) => {
  // A deterministic setup failure used to be rethrown as an anonymous
  // retryable failure before Flue was read: every reattachment failed the same
  // way and the finished answer was replaced by a failure notice.
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  let reads = 0;
  const agent = handle({
    async read() {
      reads++;
      return { text: 'done', data: {}, metadata: {}, submissionId: RECEIPT.submissionId };
    },
  });
  const result = await promptSlackThreadAgent({
    ...promptInput(state(), agent),
    prepareProgressiveRelay: async () => {
      throw new Error('Slack Agent View presentation writer is stale.');
    },
  });
  assert.equal(result.text, 'done');
  assert.equal(reads, 1);
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]![0]), /progressive relay setup failed/);
  // Content-free: a fixed kind and a presentation failure code, no message text.
  assert.deepEqual(warnings[0]![1], {
    causes: [{ kind: 'Error', presentationFailureKind: 'stale_writer' }],
  });

  // A state store being replaced is still a retry, never a turn without a relay.
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(state(), agent),
    prepareProgressiveRelay: async () => { throw new StateStoreUnavailable(); },
  }), (error: unknown) => error instanceof StateStoreUnavailable);
  assert.equal(reads, 1, 'no read without the relay the reattaching attempt expects');
});

test('extreme punctuation output settles as terminal failure and never repeats a possibly completed write', async (t) => {
  t.mock.method(console, 'error', () => {});
  let reads = 0;
  let dispatches = 0;
  const dispatchState = state();
  const agent = handle({
    async dispatch() { dispatches++; return RECEIPT; },
    async read() { reads++; return { text: '!'.repeat(4096), data: {}, metadata: {}, submissionId: RECEIPT.submissionId }; },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(() => promptSlackThreadAgent(promptInput(dispatchState, agent)),
      (error: unknown) => error instanceof AgentPromptFailure && error.kind === 'invalid-output' &&
        !error.retryable && /not retried/.test(agentFailureText(error)) &&
        /Check the connected service/.test(agentFailureText(error)));
  }
  assert.equal(dispatches, 1);
  assert.equal(reads, 1);
  assert.equal(dispatchState.flueSettlement?.outcome, 'failed');
});
test('a failed reply carries the tools its own submission called, apart from its answer declaration', async (t) => {
  t.mock.method(console, 'error', () => {});
  const toolInput = (messageId: string, toolCallId: string, toolName: string) => ({
    type: 'tool-input', conversationId: 'c', messageId, toolCallId, toolName, input: {},
  });
  const message = (id: string, submissionId: string, tools: Array<[string, string]>) => ({
    id, role: 'assistant', purpose: 'answer', display: 'visible', submissionId,
    parts: tools.map(([toolCallId, toolName]) => ({
      type: 'dynamic-tool', toolCallId, toolName, state: 'input-available', input: {},
    })),
  });
  const streams: Record<string, unknown[]> = {
    // A re-attached read replays an earlier submission first, and may repeat a chunk.
    live: [
      { type: 'message-started', conversationId: 'c', messageId: 'earlier', submissionId: 'submission_earlier' },
      toolInput('earlier', 'call_old', 'read_slack_channel'),
      { type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId },
      toolInput('response', 'call_a', 'read_slack_channel'),
      toolInput('response', 'call_a', 'read_slack_channel'),
      toolInput('response', 'call_b', SLACK_STREAM_ANSWER_TOOL_NAME),
      { type: 'message-started', conversationId: 'c', messageId: 'response_2', submissionId: RECEIPT.submissionId },
      toolInput('response_2', 'call_c', 'list_slack_channels'),
    ],
    snapshot: [
      { type: 'conversation-reset', conversationId: 'c', snapshot: {
        v: 1, conversationId: 'c', offset: '1', settlements: [], messages: [
          message('earlier', 'submission_earlier', [['call_old', 'read_slack_channel']]),
          message('response', RECEIPT.submissionId, [['call_a', 'read_slack_channel'], ['call_b', SLACK_STREAM_ANSWER_TOOL_NAME]]),
        ],
      } },
      { type: 'message-appended', conversationId: 'c',
        message: message('response_2', RECEIPT.submissionId, [['call_c', 'list_slack_channels']]) },
    ],
  };
  for (const [name, chunks] of Object.entries(streams)) {
    for (const ending of ['unusable', 'failed'] as const) {
      const agent = handle({ async read(_receipt, options) {
        chunks.forEach((chunk, index) => options?.onEvent?.({ ...(chunk as object), position: { batch: 1, index } } as never));
        if (ending === 'failed') {
          throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId, cause: new Error('private') });
        }
        return { text: '?'.repeat(1_500), data: {}, metadata: {}, submissionId: RECEIPT.submissionId };
      } });
      const dispatchState = state();
      await assert.rejects(() => promptSlackThreadAgent(promptInput(dispatchState, agent)), (error: unknown) =>
        error instanceof AgentPromptFailure && error.toolCallCount === 2, `${name} ${ending}`);
      // A later attempt replays the settlement and decides with the same facts.
      await assert.rejects(() => promptSlackThreadAgent(promptInput(dispatchState, agent)), (error: unknown) =>
        error instanceof AgentPromptFailure && error.toolCallCount === 2, `${name} ${ending} replayed`);
    }
  }
  const declaredOnly = handle({ async read(_receipt, options) {
    options?.onEvent?.({ type: 'message-started', conversationId: 'c', messageId: 'response',
      submissionId: RECEIPT.submissionId, position: { batch: 1, index: 0 } });
    options?.onEvent?.({ ...toolInput('response', 'call_b', SLACK_STREAM_ANSWER_TOOL_NAME), position: { batch: 1, index: 1 } } as never);
    return { text: '?'.repeat(1_500), data: {}, metadata: {}, submissionId: RECEIPT.submissionId };
  } });
  const declaredState = state();
  await assert.rejects(() => promptSlackThreadAgent(promptInput(declaredState, declaredOnly)), (error: unknown) =>
    error instanceof AgentPromptFailure && error.kind === 'invalid-output' && error.toolCallCount === 0);
  assert.deepEqual(declaredState.flueSettlement, {
    outcome: 'failed', settledAt: 1_800_000_000_000, failureKind: 'invalid-output',
  }, 'a run that called no tool settles as it always has');
});

// Defects caught: model start marked after the dispatch returns, or on a
// reattach that sends none; steps counted per message (Flue folds every step
// into the response's message id) instead of per model step; another
// submission's work counted; a redelivered chunk counted twice; and tool time
// missing for a tool whose output or failure timed it.
test('a dispatch marks its model start as it is sent, and the turn sees its own submission\'s steps, tools and tool time', async () => {
  const order: string[] = [];
  const works: TurnWork[] = [];
  const started = (messageId: string, submissionId: string, turnId: string) => ({
    type: 'message-started', conversationId: 'c', messageId, submissionId, turnId,
  });
  const toolInput = (messageId: string, toolCallId: string) => ({
    type: 'tool-input', conversationId: 'c', messageId, toolCallId, toolName: 'read_slack_channel', input: {},
  });
  const chunks = [
    started('earlier', 'submission_earlier', 'turn_old'),
    toolInput('earlier', 'call_old'),
    { type: 'tool-output', conversationId: 'c', toolCallId: 'call_old', output: {}, durationMs: 9_000 },
    started('response', RECEIPT.submissionId, 'step_1'),
    toolInput('response', 'call_a'),
    { type: 'tool-output', conversationId: 'c', toolCallId: 'call_a', output: {}, durationMs: 1_200 },
    started('response', RECEIPT.submissionId, 'step_2'),
    toolInput('response', 'call_b'),
    { type: 'tool-output-error', conversationId: 'c', toolCallId: 'call_b', errorText: 'U_LATENCY', durationMs: 300 },
    started('response', RECEIPT.submissionId, 'step_2'),
    started('response', RECEIPT.submissionId, 'step_3'),
  ];
  const agent = (dispatched: () => void) => handle({
    async dispatch() {
      dispatched();
      return RECEIPT;
    },
    async read(_receipt, options) {
      chunks.forEach((chunk, index) => options?.onEvent?.({ ...chunk, position: { batch: 1, index } } as never));
      return { text: 'done', data: {}, metadata: {}, submissionId: RECEIPT.submissionId };
    },
  });
  await promptSlackThreadAgent({
    ...promptInput(state(), agent(() => order.push('dispatch'))),
    onDispatchSent: () => order.push('model start'),
    onTurnWork: (work) => works.push(work),
  });
  assert.deepEqual(order, ['model start', 'dispatch']);
  assert.deepEqual(works.at(-1), { modelSteps: 3, toolCalls: 2, toolMs: 1_500 });

  order.length = 0;
  await promptSlackThreadAgent({
    ...promptInput(state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT }), agent(() => order.push('dispatch'))),
    onDispatchSent: () => order.push('model start'),
  });
  assert.deepEqual(order, [], 'a reattached turn sends no dispatch and marks no model start');
});

test('short punctuation, structured results and ordinary long answers remain valid', async () => {
  for (const text of ['!!!', '!'.repeat(1023), '{"ok":true}', '---\n# Answer\n---', 'Confirmed. '.repeat(1000), '!?'.repeat(1024)]) {
    const result = await promptSlackThreadAgent(promptInput(state(), handle({
      async read() { return { text, data: {}, metadata: {}, submissionId: RECEIPT.submissionId }; },
    })));
    assert.equal(result.text, text);
  }
});

test('terminal step selection falls back when a complete boundary cannot be proven', async () => {
  for (const scenario of ['incomplete', 'foreign', 'different', 'oversized'] as const) {
    const dispatchState = state();
    const agent = handle({ read: async (_receipt, options) => {
      options?.onEvent?.({ type: 'message-started', conversationId: 'conversation',
        messageId: 'response', submissionId: scenario === 'foreign' ? 'another-submission' : RECEIPT.submissionId,
        position: { batch: 1, index: 0 } });
      options?.onEvent?.({ type: 'message-delta', conversationId: 'conversation', messageId: 'response',
        kind: 'text', delta: scenario === 'oversized' ? 'x'.repeat(129 * 1024) : 'Final.', position: { batch: 1, index: 1 } });
      if (scenario !== 'incomplete') options?.onEvent?.({ type: 'message-completed',
        conversationId: 'conversation', messageId: 'response', position: { batch: 1, index: 2 } });
      return { text: scenario === 'different' ? 'Different final.' : 'Prefix.\n\nFinal.',
        submissionId: RECEIPT.submissionId, data: {} };
    } });
    const result = await promptSlackThreadAgent(promptInput(dispatchState, agent));
    assert.equal(result.text, scenario === 'different' ? 'Different final.' : 'Prefix.\n\nFinal.', scenario);
  }
});

test('real Flue durable read separates working narration from the final Slack answer', { timeout: 15_000 }, async () => {
  const { init, useModel, useTool } = await import('@flue/runtime');
  const { start } = await import('@flue/runtime/node');
  const { createCloudflareBindingProvider } = await import('../src/cloudflare-provider.ts');
  let calls = 0;
  let reads = 0;
  function TerminalProbe() {
    useModel('cloudflare/@cf/zai-org/glm-5.3-flash');
    useTool({ name: 'read_fixture', description: 'Read the fixture.', run: () => { reads++; return 'CEDAR'; } });
    return 'Write a self-contained final answer after reading the fixture.';
  }
  const provider = createCloudflareBindingProvider({ run: async () => {
    calls++;
    const deltas = calls === 1 ? [{ content: 'Checking the fixture.' },
      { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'read_fixture', arguments: '{}' } }] }]
      : [{ content: 'The fixture is CEDAR.' }];
    return new Response(deltas.map(delta => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`).join('') +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  const runtime = await start({ agents: [{ agent: TerminalProbe, name: 'terminal-step-probe' }], providers: [provider] });
  try {
    const agent = init(TerminalProbe, { id: 'terminal-step-probe' });
    const receipt = await agent.dispatch('Read the fixture.');
    const dispatchState = state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: receipt });
    const result = await promptSlackThreadAgent(promptInput(dispatchState, agent));
    assert.equal(result.text, 'The fixture is CEDAR.');
    assert.equal((await agent.read(receipt)).text, 'Checking the fixture.\n\nThe fixture is CEDAR.',
      'the real runtime folds both steps but the adapter retains the terminal step');
    assert.equal(reads, 1);
    assert.equal(calls, 2);
  } finally { await runtime.stop(); }
});

// --- Bounded reply observation (Cloudflare) -------------------------------

function withCloudflareTarget<T>(run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Cloudflare-Workers' },
    configurable: true,
  });
  return run().finally(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
}

test('an interrupted bounded observation retains the receipt and reconnects without re-dispatch', async () => {
  let dispatches = 0;
  let settlements = 0;
  const dispatchState = state({
    recordSettlement: async (settlement) => { settlements += 1; return settlement; },
  });
  const agent = handle({
    dispatch: async () => { dispatches += 1; return RECEIPT; },
    read: async (_receipt, options) => {
      assert.equal(options, undefined, 'after settlement Flue reads once, with nothing to long-poll for');
      return { text: 'settled reply', data: {}, submissionId: RECEIPT.submissionId };
    },
  });
  const observed: string[] = [];
  await assert.rejects(
    () => promptSlackThreadAgent({
      ...promptInput(dispatchState, agent),
      observeReply: async () => { throw new TypeError('Network connection lost'); },
    }),
    (error: unknown) => error instanceof AgentReplyReadInterrupted && error.retryable,
  );
  assert.equal(dispatches, 1);
  assert.equal(settlements, 0);
  assert.deepEqual(dispatchState.dispatchReceipt, RECEIPT, 'the durable receipt survives the interruption');

  let stalledReads = 0;
  const recovered = await promptSlackThreadAgent({
    ...promptInput(dispatchState, agent),
    onStalledRead: () => { stalledReads += 1; },
    observeReply: async ({ handle: reader, receipt, instanceId, onEvent, onStalledRead }) => {
      assert.equal(receipt.submissionId, RECEIPT.submissionId);
      assert.equal(instanceId, ENVELOPE.instanceId);
      onStalledRead?.();
      onEvent({ type: 'message-started', conversationId: 'c', messageId: 'response',
        submissionId: RECEIPT.submissionId, position: { batch: 1, index: 0 } });
      observed.push('observed');
      return reader.read(receipt as never);
    },
  });
  assert.equal(recovered.text, 'settled reply');
  assert.deepEqual(observed, ['observed']);
  assert.equal(stalledReads, 1, 'the reader\'s stalled reads reach the turn');
  assert.equal(dispatches, 1, 'the retry observes the same submission; it never re-dispatches');
  assert.equal(settlements, 1);
});

const hoursText = 'This workspace has used its 150 hours of subscription time this month. Subscription Agents answer again on the 1st at 00:00 UTC. An Agent on an API key works now.';
const HOURS_FAILURE = 'Agent turn failed: Slack worker failed (monthly_hours=1_5_0).';
const PLAN_LIMIT_FAILURE = 'Agent turn failed: Slack worker failed (plan_limit).';
const planLimitText = (name: string) =>
  `This workspace's ${name} subscription has reached its usage limit, so I can't answer right now. It works again when the limit resets.`;
for (const [name, payer, harness, channelId, message, text, failureKind = 'agent'] of [
  ['monthly hours', 'workspace-subscription', 'codex', 'C1', HOURS_FAILURE, hoursText],
  ['monthly hours on a key', 'workspace-key', 'codex', 'C1', HOURS_FAILURE, AGENT_FAILURE_TEXT],
  ['monthly hours on web', 'workspace-subscription', 'codex', 'Dweb_' + 'a'.repeat(16), HOURS_FAILURE, hoursText],
  ['monthly hours with a suffix', 'workspace-subscription', 'codex', 'C1', HOURS_FAILURE + ' extra', AGENT_FAILURE_TEXT],
  ['ChatGPT', 'workspace-subscription', 'codex', 'C1', PLAN_LIMIT_FAILURE, planLimitText('ChatGPT')],
  ['Claude', 'workspace-subscription', 'claude-code', 'C1', PLAN_LIMIT_FAILURE, planLimitText('Claude')],
  ['an API key', 'workspace-key', 'codex', 'C1', PLAN_LIMIT_FAILURE, AGENT_FAILURE_TEXT],
  ['models the operator pays for', 'platform-credit', 'codex', 'C1', PLAN_LIMIT_FAILURE, AGENT_FAILURE_TEXT],
  ['ChatGPT on web', 'workspace-subscription', 'codex', 'Dweb_' + 'a'.repeat(16), PLAN_LIMIT_FAILURE, planLimitText('ChatGPT')],
  ['Claude on web', 'workspace-subscription', 'claude-code', 'Dweb_' + 'a'.repeat(16), PLAN_LIMIT_FAILURE, planLimitText('Claude')],
  ['a key on web', 'workspace-key', 'standard', 'Dweb_' + 'a'.repeat(16), PLAN_LIMIT_FAILURE, AGENT_FAILURE_TEXT],
  ['operator models on web', 'platform-credit', 'standard', 'Dweb_' + 'a'.repeat(16), HOURS_FAILURE, AGENT_FAILURE_TEXT],
  ['a provider failure', 'workspace-subscription', 'codex', 'C1', 'The model provider failed: Slack worker failed (plan_limit).', PROVIDER_FAILURE_TEXT, 'provider'],
] as const) {
  test('a plan limit marker only changes subscription replies, never the settlement: ' + name, async () => {
    const dispatch = state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT });
    await assert.rejects(promptSlackThreadAgent({
      ...promptInput(dispatch, handle({ async read() {
        throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId, cause: { type: 'operation_failed', message } });
      } })),
      runtimePlan: { conversation: { channelId }, modelRoute: { payer, harness } } as never,
    }), (error: unknown) => {
      assert.equal(agentFailureText(error), text);
      return true;
    });
    assert.deepEqual(dispatch.flueSettlement, { outcome: 'failed', settledAt: 1_800_000_000_000, failureKind });
  });
}

test('a failed settlement read through the bounded reader keeps AgentRunError semantics', async () => {
  const dispatchState = state();
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(dispatchState, handle({
      async read() {
        throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId,
          cause: { type: 'internal_error', message: 'private' } });
      },
    })),
    observeReply: async ({ handle: reader, receipt }) => reader.read(receipt as never),
  }), (error: unknown) => error instanceof AgentPromptFailure && !error.retryable);
  assert.equal(dispatchState.flueSettlement?.outcome, 'failed');
});

test('on Cloudflare the adapter observes through the agent namespace binding without a long-poll', async () => {
  await withCloudflareTarget(async () => {
    // Missing binding: fail before admitting a turn nobody could observe.
    let dispatches = 0;
    await assert.rejects(
      () => promptSlackThreadAgent({
        ...promptInput(state(), handle({ dispatch: async () => { dispatches += 1; return RECEIPT; } })),
        env: {},
      }),
      { name: 'AgentObjectBindingUnavailableError' },
    );
    assert.equal(dispatches, 0);

    const requests: URL[] = [];
    const pages = [
      [{ type: 'stream-checkpoint', incarnation: 1 }],
      [{ type: 'stream-checkpoint', incarnation: 1 },
        { type: 'submission-settled', submissionId: RECEIPT.submissionId, outcome: 'completed' }],
    ];
    const namespace = {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          requests.push(url);
          assert.equal(id, ENVELOPE.instanceId);
          if (url.searchParams.get('view') === 'history') {
            return Response.json(historySnapshot(RECEIPT.submissionId, 'done'));
          }
          return Response.json(pages.shift(), { headers: {
            'Stream-Next-Offset': '0_1', ...(pages.length ? { 'Stream-Up-To-Date': 'true' } : {}),
          } });
        },
      }),
    };
    const dispatchState = state();
    const started = Date.now();
    const result = await promptSlackThreadAgent({
      ...promptInput(dispatchState, handle({
        read: async () => { throw new Error('Flue read() must not run; the reply comes from the history view'); },
      })),
      env: { FLUE_CHICKPEA_SLACK_V2_AGENT: namespace },
    });
    assert.equal(result.text, 'done');
    assert.deepEqual(requests.map((url) => url.searchParams.get('view')), ['updates', 'updates', 'history'],
      'the settlement is observed on the updates view, then the reply is read once from history');
    assert.ok(Date.now() - started >= 100, 'the idle page waited the real poll interval');
    for (const url of requests) {
      assert.equal(url.pathname, `/agents/chickpea-slack-v2/${ENVELOPE.instanceId}`);
      assert.equal(url.searchParams.has('live'), false);
    }
    assert.equal(dispatchState.flueSettlement?.outcome, 'completed');
  });
});

test('a completed reply reports whether the Agent opened a coding workspace, without persisting it', async () => {
  const opened = state();
  const result = await promptSlackThreadAgent(promptInput(opened, handle({
    read: async () => ({
      text: 'done',
      data: { [CODING_WORKSPACE_USE_DATA_NAME]: [{ opened: true }] },
      submissionId: RECEIPT.submissionId,
      uid: RECEIPT.uid,
      metadata: {},
    }),
  })));
  assert.equal(result.codingWorkspaceOpened, true);
  assert.equal(
    opened.flueSettlement?.outcome === 'completed' && 'codingWorkspaceOpened' in opened.flueSettlement.result,
    false,
  );

  const plain = await promptSlackThreadAgent(promptInput(state(), handle({})));
  assert.equal(plain.codingWorkspaceOpened, false);
});

test('a coding workspace never fails the turn as a sandbox failure', async () => {
  const sandboxFailure = () => handle({
    async read() {
      throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId,
        cause: { type: 'sandbox_unavailable', message: 'The coding workspace is temporarily unavailable.' } });
    },
  });
  // The Agent in the virtual sandbox never fails its turn on a workspace.
  await assert.rejects(
    () => promptSlackThreadAgent(promptInput(state(), sandboxFailure())),
    (error: unknown) => error instanceof AgentPromptFailure && error.kind === 'agent',
  );
});

test('a sandbox failure settled by an attached container replays as an Agent failure', async () => {
  // v0.1.26 and earlier could settle a turn this way; an update straight past
  // the attached container still reads and replays that record.
  for (const failureKind of ['sandbox', 'sandbox-session-cap'] as const) {
    const settled = state({
      dispatchEnvelope: ENVELOPE,
      dispatchReceipt: RECEIPT,
      flueSettlement: { outcome: 'failed', settledAt: 1, failureKind },
    });
    await assert.rejects(
      () => promptSlackThreadAgent(promptInput(settled, handle({
        async dispatch() { throw new Error('dispatch must not run'); },
        async read() { throw new Error('read must not run'); },
      }))),
      (error: unknown) => error instanceof AgentPromptFailure && error.kind === 'agent' &&
        agentFailureText(error) === AGENT_FAILURE_TEXT,
    );
  }
});

function milestone(
  name: WorkspaceMilestoneRecord['milestone'],
  milestoneState: WorkspaceMilestoneRecord['state'],
  toolCallId = 'call_a',
): WorkspaceMilestoneRecord {
  return { schemaVersion: 1, toolCallId, milestone: name, state: milestoneState };
}

test('workspace milestones of this submission reach the turn in order, once per task, before settlement', async () => {
  const applied: string[] = [];
  const targets = new Set<string>();
  let appliedAtSettlement: string[] | undefined;
  const dispatchState = state({
    recordSettlement: async (settlement) => {
      appliedAtSettlement = [...applied];
      return settlement;
    },
  });
  const part = (messageId: string, data: unknown) => ({
    type: 'data-part', conversationId: 'c', messageId, name: WORKSPACE_MILESTONE_DATA_NAME, data,
  });
  const agent = handle({ read: async (_receipt, options) => {
    const emit = (chunk: unknown) => options?.onEvent?.(chunk as never);
    // A re-attached read replays an earlier submission first.
    emit({ type: 'message-started', conversationId: 'c', messageId: 'earlier', submissionId: 'submission_earlier' });
    emit(part('earlier', milestone('workspace', 'started', 'call_old')));
    emit({ type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId });
    emit(part('response', milestone('workspace', 'started')));
    emit(part('response', { schemaVersion: 1, toolCallId: 'call_a', milestone: 'workspace', state: 'done' }));
    emit(part('response', milestone('workspace', 'completed')));
    emit(part('response', milestone('workspace', 'started', 'call_b')));
    emit(part('response', milestone('changes', 'started')));
    return {
      text: 'done',
      submissionId: RECEIPT.submissionId,
      data: {
        // The settled reply carries every record, including one the live
        // stream missed.
        [WORKSPACE_MILESTONE_DATA_NAME]: [
          milestone('workspace', 'started'),
          milestone('workspace', 'completed'),
          milestone('changes', 'started'),
          milestone('changes', 'changed'),
        ],
      },
    };
  } });
  const result = await promptSlackThreadAgent({
    ...promptInput(dispatchState, agent),
    onWorkspaceMilestone: async (record, target) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      targets.add(`${target.instanceId}/${target.submissionId}`);
      applied.push(`${record.toolCallId}:${record.milestone}:${record.state}`);
    },
  });
  assert.equal(result.text, 'done');
  assert.deepEqual(applied, [
    'call_a:workspace:started',
    'call_a:workspace:completed',
    'call_b:workspace:started',
    'call_a:changes:started',
    'call_a:changes:changed',
  ]);
  assert.deepEqual(appliedAtSettlement, applied, 'progress is applied before the answer settles');
  assert.deepEqual([...targets], [`${ENVELOPE.instanceId}/${RECEIPT.submissionId}`]);
});

test('the bounded reader sees an idle hint only while a milestone start is the last chunk', async () => {
  const hints: boolean[] = [];
  const part = (data: unknown) => ({
    type: 'data-part', conversationId: 'c', messageId: 'response', name: WORKSPACE_MILESTONE_DATA_NAME, data,
  });
  await promptSlackThreadAgent({
    ...promptInput(state(), handle({})),
    onWorkspaceMilestone: async () => {},
    observeReply: async ({ handle: reader, receipt, onEvent, isIdleCandidate }) => {
      assert.ok(isIdleCandidate, 'the dispatch passes the milestone relay hint');
      onEvent({ type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId } as never);
      hints.push(isIdleCandidate());
      onEvent(part(milestone('changes', 'started')) as never);
      hints.push(isIdleCandidate());
      onEvent(part(milestone('changes', 'changed')) as never);
      hints.push(isIdleCandidate());
      return reader.read(receipt as never);
    },
  });
  assert.deepEqual(hints, [false, true, false]);
});

test('a turn that already delegated a coding task seeds the reattached reader as idle', async () => {
  const seeds: unknown[] = [];
  for (const codingTaskStarted of [true, false]) {
    await promptSlackThreadAgent({
      ...promptInput(state(), handle({})),
      codingTaskStarted,
      observeReply: async ({ handle: reader, receipt, initialIdleCandidate }) => {
        seeds.push(initialIdleCandidate);
        return reader.read(receipt as never);
      },
    });
  }
  assert.deepEqual(seeds, [true, undefined]);
});

test('a failing progress update never fails or delays the answer', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const seen: string[] = [];
  const agent = handle({ read: async (_receipt, options) => {
    options?.onEvent?.({ type: 'message-started', conversationId: 'c', messageId: 'response',
      submissionId: RECEIPT.submissionId } as never);
    options?.onEvent?.({ type: 'data-part', conversationId: 'c', messageId: 'response',
      name: WORKSPACE_MILESTONE_DATA_NAME, data: milestone('workspace', 'started') } as never);
    return { text: 'done', submissionId: RECEIPT.submissionId,
      data: { [WORKSPACE_MILESTONE_DATA_NAME]: [milestone('workspace', 'completed')] } };
  } });
  const dispatchState = state();
  const result = await promptSlackThreadAgent({
    ...promptInput(dispatchState, agent),
    onWorkspaceMilestone: async (record) => {
      seen.push(record.state);
      throw new Error('Slack Agent View presentation writer is stale.');
    },
  });
  assert.equal(result.text, 'done');
  assert.equal(dispatchState.flueSettlement?.outcome, 'completed');
  assert.deepEqual(seen, ['started', 'completed'], 'a failed record does not stop later ones');
});

test('a turn whose reply never settles yields on abort, keeps its receipt, and reattaches once', async () => {
  let dispatches = 0;
  let settlements = 0;
  const relayOperations: string[] = [];
  const relay: SlackProgressiveReadRelay = {
    onEvent() {},
    async closeAndDrain() {
      relayOperations.push('closed');
      return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: true, invalidated: false };
    },
    async invalidateAndDrain(reason) {
      relayOperations.push(`invalid:${reason}`);
      return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: false, invalidated: true };
    },
    async suspendAndDrain() {
      relayOperations.push('suspended');
      return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: false, invalidated: false };
    },
  };
  const dispatchState = state({
    recordSettlement: async (settlement) => { settlements += 1; return settlement; },
  });
  const agent = handle({
    dispatch: async () => { dispatches += 1; return RECEIPT; },
    read: async () => ({ text: 'final answer', data: {}, submissionId: RECEIPT.submissionId }),
  });
  // The real bounded reader against an agent whose stream never settles.
  let polls = 0;
  const controller = new AbortController();
  const neverSettles = createBoundedAgentReplyReader({
    agentName: 'chickpea-slack-v2',
    resolveRoute: () => async () => {
      polls += 1;
      if (polls === 3) controller.abort(new Error('alarm budget'));
      return Response.json([{ type: 'stream-checkpoint', incarnation: 1 }], {
        headers: { 'Stream-Next-Offset': '1', 'Stream-Up-To-Date': 'true' },
      });
    },
    pollIntervalMs: 1,
  });
  let observing = 0;
  await assert.rejects(
    () => promptSlackThreadAgent({
      ...promptInput(dispatchState, agent),
      observeReply: neverSettles,
      observationSignal: controller.signal,
      onObservationStarted: () => { observing += 1; },
      prepareProgressiveRelay: async () => relay,
    }),
    (error: unknown) => error instanceof AgentObservationYield && error.retryable &&
      !error.recoveryRequired,
  );
  assert.equal(observing, 1);
  assert.equal(dispatches, 1);
  assert.equal(settlements, 0, 'a yield settles nothing');
  assert.deepEqual(dispatchState.dispatchReceipt, RECEIPT, 'the durable receipt survives the yield');
  assert.equal(dispatchState.flueSettlement, undefined);
  assert.deepEqual(relayOperations, ['suspended'], 'the stream stays open for reattachment');

  const settled = createBoundedAgentReplyReader({
    agentName: 'chickpea-slack-v2',
    resolveRoute: () => async (request) => new URL(request.url).searchParams.get('view') === 'history'
      ? Response.json(historySnapshot(RECEIPT.submissionId, 'final answer'))
      : Response.json([
          { type: 'stream-checkpoint', incarnation: 1 },
          { type: 'submission-settled', submissionId: RECEIPT.submissionId, outcome: 'completed',
            position: { batch: 1, index: 0 } },
        ]),
  });
  const result = await promptSlackThreadAgent({
    ...promptInput(dispatchState, agent),
    observeReply: settled,
    observationSignal: new AbortController().signal,
    prepareProgressiveRelay: async () => relay,
  });
  assert.equal(result.text, 'final answer');
  assert.equal(dispatches, 1, 'reattachment never re-dispatches');
  assert.equal(settlements, 1);
  assert.deepEqual(relayOperations, ['suspended', 'closed']);
});

test('a settled failure observed as the budget ends keeps its failure semantics', async () => {
  const controller = new AbortController();
  const dispatchState = state();
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(dispatchState, handle({
      async read() {
        controller.abort();
        throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId,
          cause: { type: 'internal_error', message: 'private' } });
      },
    })),
    observeReply: async ({ handle: reader, receipt }) => reader.read(receipt as never),
    observationSignal: controller.signal,
  }), (error: unknown) => error instanceof AgentPromptFailure &&
    !(error instanceof AgentObservationYield) && !error.retryable);
  assert.equal(dispatchState.flueSettlement?.outcome, 'failed');
});

test('a missing agent instance found after the budget abort still requires recovery', async () => {
  const controller = new AbortController();
  const reasons: string[] = [];
  const dispatchState = state({ markRecoveryRequired: async (reason) => { reasons.push(reason); } });
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(dispatchState, handle({})),
    observeReply: async () => {
      controller.abort(new Error('alarm budget'));
      throw new AgentInstanceNotFoundError({ id: ENVELOPE.instanceId });
    },
    observationSignal: controller.signal,
  }), (error: unknown) => error instanceof AgentPromptFailure &&
    !(error instanceof AgentObservationYield) && error.recoveryRequired);
  assert.deepEqual(reasons, ['flue_expected_instance_missing']);
});

// --- Version switch mid-turn ----------------------------------------------
// A code update resets the Flue agent object with the runner. Flue's recovery
// keeps the streamed text as an aborted step, appends two hidden advisories,
// and runs one continuation step on the same response message.

type Chunk = import('@flue/runtime').ConversationStreamChunk;

function recoveredStream(partial: string, continuation: string): Chunk[] {
  const chunks: Omit<Chunk, 'position'>[] = [
    { type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId },
    { type: 'message-delta', conversationId: 'c', messageId: 'response', kind: 'text', delta: partial },
    // The recovery materializes the interrupted stream as a completed (aborted) step.
    { type: 'message-completed', conversationId: 'c', messageId: 'response' },
    ...['The previous assistant stream was interrupted.', 'Continue from the durable partial assistant response.']
      .map((text, index) => ({
        type: 'message-appended' as const,
        conversationId: 'c',
        message: {
          id: `entry_recovery_${index}`, role: 'system' as const, purpose: 'advisory' as const,
          display: 'hidden' as const, submissionId: RECEIPT.submissionId,
          parts: [{ type: 'text' as const, text, state: 'done' as const }],
        },
      })),
    { type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId },
    { type: 'message-delta', conversationId: 'c', messageId: 'response', kind: 'text', delta: continuation },
    { type: 'message-completed', conversationId: 'c', messageId: 'response' },
  ] as Omit<Chunk, 'position'>[];
  return chunks.map((chunk, index) => ({ ...chunk, position: { batch: 1, index } }) as Chunk);
}

function recoveredAgent(partial: string, continuation: string, counter: { dispatches: number }) {
  return handle({
    dispatch: async () => { counter.dispatches += 1; return RECEIPT; },
    read: async (_receipt, options) => {
      for (const chunk of recoveredStream(partial, continuation)) options?.onEvent?.(chunk);
      // Flue folds the aborted partial and its continuation as two text parts.
      return { text: `${partial}\n\n${continuation}`, submissionId: RECEIPT.submissionId, data: {} };
    },
  });
}

test('a reattached turn whose agent was reset answers with the streamed prefix and its continuation, without dispatching again', async () => {
  const counter = { dispatches: 0 };
  const partial = '## Plan\n\n1. Inventory every consumer of the old col';
  const continuation = 'umn.\n2. Backfill.\n\nSummary: expand, migrate, contract.';
  // Reattachment: the receipt from before the code update is saved.
  const dispatchState = state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT });
  const result = await promptSlackThreadAgent(
    promptInput(dispatchState, recoveredAgent(partial, continuation, counter)));
  assert.equal(result.text, partial + continuation, 'one answer, the streamed prefix kept');
  assert.equal(counter.dispatches, 0, 'the successor reattaches; Flue runs the one recovery');
  assert.equal(dispatchState.flueSettlement?.outcome === 'completed' &&
    dispatchState.flueSettlement.result.text, partial + continuation);
});

test('a recovered step that rewrote the answer from its start replaces the partial instead of repeating it', async () => {
  const counter = { dispatches: 0 };
  const partial = '## Plan\n\nThis migration plan covers the schema change end to end, from inventory to';
  const regenerated = '## Plan\n\nThis migration plan covers the schema change end to end, from inventory to cleanup.';
  const result = await promptSlackThreadAgent(promptInput(
    state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT }),
    recoveredAgent(partial, regenerated, counter)));
  assert.equal(result.text, regenerated);
  assert.equal(counter.dispatches, 0);
});

test('a later step after ordinary narration is still the whole answer (no recovery advisories)', async () => {
  const agent = handle({ read: async (_receipt, options) => {
    const chunks = recoveredStream('Checking.', 'The answer.').filter((chunk) => chunk.type !== 'message-appended');
    for (const chunk of chunks) options?.onEvent?.(chunk);
    return { text: 'Checking.\n\nThe answer.', submissionId: RECEIPT.submissionId, data: {} };
  } });
  const result = await promptSlackThreadAgent(promptInput(state(), agent));
  assert.equal(result.text, 'The answer.');
});

// --- Conversation resets mid-response ---------------------------------------
// After a retried provider error, Flue sends a snapshot of the conversation in
// place of `message-started` for every later step of the response. The
// snapshot folds all steps into one message, so it carries no step boundaries.

type ChunkBody = Chunk extends infer C ? C extends Chunk ? Omit<C, 'position'> : never : never;
type StepChunk = { step: string; tool?: true } | { started: true } | { reset: true } | ChunkBody;

function responseStream(script: StepChunk[]): Chunk[] {
  let tool = 0;
  const chunks = script.flatMap((item): ChunkBody[] => {
    if ('step' in item) {
      const toolCallId = `call_${item.tool ? ++tool : tool}`;
      return [
        { type: 'message-delta', conversationId: 'c', messageId: 'response', kind: 'text', delta: item.step },
        ...(item.tool ? [{ type: 'tool-input' as const, conversationId: 'c', messageId: 'response',
          toolCallId, toolName: 'work', input: {} }] : []),
        { type: 'message-completed', conversationId: 'c', messageId: 'response' },
        ...(item.tool ? [{ type: 'tool-output' as const, conversationId: 'c', toolCallId, output: 'done' }] : []),
      ];
    }
    if ('started' in item) {
      return [{ type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId }];
    }
    if ('reset' in item) {
      return [{ type: 'conversation-reset', conversationId: 'c', snapshot: {
        v: 1, conversationId: 'c', offset: '1', messages: [], settlements: [] } }];
    }
    return [item];
  });
  return chunks.map((chunk, index) => ({ ...chunk, position: { batch: 1, index } }) as Chunk);
}

async function resetAnswer(script: StepChunk[], folded: string, relay?: SlackProgressiveReadRelay) {
  const logs: unknown[] = [];
  const info = console.info;
  console.info = (...args: unknown[]) => { if (args[0] === '[chickpea] interrupted answer recovered') logs.push(args[1]); };
  try {
    const agent = handle({ read: async (_receipt, options) => {
      for (const chunk of responseStream(script)) options?.onEvent?.(chunk);
      return { text: folded, submissionId: RECEIPT.submissionId, data: {} };
    } });
    const result = await promptSlackThreadAgent({
      ...promptInput(state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT }), agent),
      ...(relay ? { prepareProgressiveRelay: async () => relay } : {}),
    });
    return { text: result.text, logs };
  } finally {
    console.info = info;
  }
}

test('steps that start with a conversation reset after a retried provider error still answer with the final step', async () => {
  const { text, logs } = await resetAnswer([
    { started: true }, { step: 'Working on step 1.', tool: true },
    // The failed model call: an empty step, then the retry's reset.
    { started: true }, { step: '' },
    { reset: true }, { step: 'Working on step 2.', tool: true },
    { reset: true }, { step: 'Done.' },
  ], 'Working on step 1.\n\nWorking on step 2.\n\nDone.');
  assert.equal(text, 'Done.');
  assert.deepEqual(logs, []);
});

test('a reset after the final step keeps that step as the answer', async () => {
  const { text } = await resetAnswer([
    { started: true }, { step: 'Checking.', tool: true },
    { started: true }, { step: 'The answer.' },
    { reset: true },
  ], 'Checking.\n\nThe answer.');
  assert.equal(text, 'The answer.');
});

test('a reset with no completed step before it proves no boundary: the folded reply is kept', async () => {
  // A read that opens on a snapshot taken mid-step: the step's start is in the snapshot.
  const { text } = await resetAnswer([{ reset: true }, { step: 'rest of the answer.' }],
    'Checking.\n\nThe start of the rest of the answer.');
  assert.equal(text, 'Checking.\n\nThe start of the rest of the answer.');
});

test('a continuation that starts with a reset still joins the interrupted partial it continues', async () => {
  const partial = '## Plan\n\n1. Inventory every consumer of the old col';
  const continuation = 'umn.\n2. Backfill.';
  const recovery = recoveredStream(partial, continuation).map(({ position: _, ...chunk }) => chunk);
  const { text, logs } = await resetAnswer([
    ...recovery.slice(0, -3),
    { reset: true },
    ...recovery.slice(-2),
  ], `${partial}\n\n${continuation}`);
  assert.equal(text, partial + continuation);
  assert.deepEqual(logs, [{ recoveryResolution: 'continued', parts: 2,
    partialChars: partial.length, continuationChars: continuation.length, trimmedChars: 0 }]);
});

test('back-to-back resets and a tool-only step after a reset still leave the final step as the answer', async () => {
  const toolOnly: ChunkBody[] = [
    { type: 'tool-input', conversationId: 'c', messageId: 'response', toolCallId: 'call_x', toolName: 'work', input: {} },
    { type: 'message-completed', conversationId: 'c', messageId: 'response' },
    { type: 'tool-output', conversationId: 'c', toolCallId: 'call_x', output: 'done' },
  ];
  const { text, logs } = await resetAnswer([
    { started: true }, { step: 'Working on step 1.', tool: true },
    { reset: true }, { reset: true }, ...toolOnly,
    { reset: true }, { step: 'Done.' },
  ], 'Working on step 1.\n\nDone.');
  assert.equal(text, 'Done.');
  assert.deepEqual(logs, []);
});

test('a step that starts with message-started after a reset-marked step is tracked as usual', async () => {
  const { text } = await resetAnswer([
    { started: true }, { step: 'Working.', tool: true },
    { reset: true },
    { started: true }, { step: 'Done.' },
  ], 'Working.\n\nDone.');
  assert.equal(text, 'Done.');
});

test('a final step the tracker never saw after a reset cannot make an earlier step the answer', async () => {
  // The completed narration step stays tracked across the reset; the folded
  // reply does not end with it, so the reply is kept whole.
  const { text } = await resetAnswer([
    { started: true }, { step: 'Working on it.', tool: true },
    { reset: true },
  ], 'Working on it.\n\nDone.');
  assert.equal(text, 'Working on it.\n\nDone.');
});

test('a streamed partial continued after a reset is trimmed exactly as without the reset', async () => {
  const partial = 'Intro paragraph that sets the scene for the reader.\n\n## 8. Sustaining the Harvest\n\nA garden lasts only as long as the people who tend it. Keep a log of volunteer';
  const continuation = '## 8. Sustaining the Harvest\n\nA garden lasts only as long as the people who tend it. Keep a log of volunteer hours.';
  const recovery = recoveredStream(partial, continuation).map(({ position: _, ...chunk }) => chunk);
  const script: StepChunk[] = [...recovery.slice(0, -3), { reset: true }, ...recovery.slice(-2)];
  const folded = `${partial}\n\n${continuation}`;
  const drained = { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: true, invalidated: false };
  const relay = (streamed: boolean): SlackProgressiveReadRelay => ({
    onEvent() {},
    async closeAndDrain() { return drained; },
    async invalidateAndDrain() { return drained; },
    async suspendAndDrain() { return drained; },
    streamedAnswer: () => streamed,
    streamedPrefixBound: () => undefined,
  });
  assert.equal((await resetAnswer(script, folded, relay(true))).text, partial + continuation);
  assert.equal((await resetAnswer(script, folded, relay(false))).text, `${partial} hours.`);
});

test('a read that fails with the platform reset after a code-update yield is the same yield, keeping stream and receipt', async () => {
  const controller = new AbortController();
  const relayOperations: string[] = [];
  const relay: SlackProgressiveReadRelay = {
    onEvent() {},
    async closeAndDrain() { relayOperations.push('closed'); return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: true, invalidated: false }; },
    async invalidateAndDrain(reason) { relayOperations.push(`invalid:${reason}`); return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: false, invalidated: true }; },
    async suspendAndDrain() { relayOperations.push('suspended'); return { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: false, invalidated: false }; },
  };
  const dispatchState = state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT });
  const reset = new Error('Internal error in Durable Object storage caused object to be reset; reference = abc');
  let caught: unknown;
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(dispatchState, handle({})),
    observeReply: async () => {
      // The runner was superseded (the signal fired), then the read broke.
      controller.abort(new Error('code update'));
      throw reset;
    },
    observationSignal: controller.signal,
    prepareProgressiveRelay: async () => relay,
  }), (error: unknown) => { caught = error; return error instanceof AgentObservationYield; });
  assert.equal((caught as Error).cause, reset, 'the interruption stays attached for diagnostics');
  assert.deepEqual(relayOperations, ['suspended'], 'not read_interrupted: the stream stays open');
  assert.equal(dispatchState.flueSettlement, undefined);
  assert.deepEqual(dispatchState.dispatchReceipt, RECEIPT);
});

test('a read that fails before any yield is still a retryable interruption, not a yield', async () => {
  await assert.rejects(() => promptSlackThreadAgent({
    ...promptInput(state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT }), handle({})),
    observeReply: async () => { throw new Error('Network connection lost.'); },
    observationSignal: new AbortController().signal,
  }), (error: unknown) => error instanceof AgentPromptFailure &&
    !(error instanceof AgentObservationYield) && error.retryable);
});

/** A stream interrupted before each continuation after the first part. */
function chainedRecoveryStream(parts: string[]): Chunk[] {
  const chunks: Omit<Chunk, 'position'>[] = [];
  parts.forEach((part, index) => {
    if (index > 0) {
      for (const text of ['interrupted', 'continue']) {
        chunks.push({ type: 'message-appended', conversationId: 'c', message: {
          id: `recovery_${index}_${text}`, role: 'system', purpose: 'advisory', display: 'hidden',
          submissionId: RECEIPT.submissionId, parts: [{ type: 'text', text, state: 'done' }] } } as Omit<Chunk, 'position'>);
      }
    }
    chunks.push({ type: 'message-started', conversationId: 'c', messageId: 'response', submissionId: RECEIPT.submissionId } as Omit<Chunk, 'position'>);
    chunks.push({ type: 'message-delta', conversationId: 'c', messageId: 'response', kind: 'text', delta: part } as Omit<Chunk, 'position'>);
    chunks.push({ type: 'message-completed', conversationId: 'c', messageId: 'response' } as Omit<Chunk, 'position'>);
  });
  return chunks.map((chunk, index) => ({ ...chunk, position: { batch: 1, index } }) as Chunk);
}

async function recoveredAnswer(
  parts: string[],
  folded = parts.join('\n\n'),
  streamed?: boolean,
  streamedBound?: string,
  canonicalStreamText?: (text: string) => string,
) {
  const logs: unknown[] = [];
  const info = console.info;
  console.info = (...args: unknown[]) => { if (args[0] === '[chickpea] interrupted answer recovered') logs.push(args[1]); };
  try {
    const drained = { acceptedChunks: 0, acceptedBytes: 0, targetMessageCompleted: true, invalidated: false };
    const relay: SlackProgressiveReadRelay = {
      onEvent() {},
      async closeAndDrain() { return drained; },
      async invalidateAndDrain() { return drained; },
      async suspendAndDrain() { return drained; },
      streamedAnswer: () => streamed === true,
      streamedPrefixBound: () => streamedBound,
      ...(canonicalStreamText ? { canonicalStreamText } : {}),
    };
    const result = await promptSlackThreadAgent({
      ...promptInput(
        state({ dispatchEnvelope: ENVELOPE, dispatchReceipt: RECEIPT }),
        handle({ read: async (_receipt, options) => {
          for (const chunk of chainedRecoveryStream(parts)) options?.onEvent?.(chunk);
          return { text: folded, submissionId: RECEIPT.submissionId, data: {} };
        } })),
      ...(streamed === undefined ? {} : { prepareProgressiveRelay: async () => relay }),
    });
    return { text: result.text, logs };
  } finally {
    console.info = info;
  }
}

test('two interruptions with a restart in the middle keep one copy of the answer', async () => {
  const opening = '## Plan\n\nThis migration plan covers the schema change';
  const { text, logs } = await recoveredAnswer([opening, `${opening} cleanup, in`, ' three phases.']);
  assert.equal(text, `${opening} cleanup, in three phases.`);
  assert.deepEqual(logs, [{ recoveryResolution: 'restarted', parts: 3,
    partialChars: opening.length * 2 + ' cleanup, in'.length, continuationChars: ' three phases.'.length, trimmedChars: 0 }]);
});

test('a short partial proves no restart and is always continued', async () => {
  assert.equal((await recoveredAnswer(['## Pl', 'an\n\nExpand, migrate, contract.'])).text,
    '## Plan\n\nExpand, migrate, contract.');
  // Even a continuation that happens to begin with the same mark is continued.
  const { text, logs } = await recoveredAnswer(['#', '# Plan']);
  assert.equal(text, '## Plan');
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued');
});

test('a paraphrased restart is concatenated, as the relay streamed it (accepted; logged as continued)', async () => {
  const partial = '## Plan\n\nThis migration plan covers the schema';
  const paraphrase = '## Migration plan\n\nThis plan covers the schema change.';
  const { text, logs } = await recoveredAnswer([partial, paraphrase]);
  assert.equal(text, partial + paraphrase);
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued');
});

test('a continuation that re-opens its section (the Workers AI gpt-oss shape) keeps one copy and joins cleanly', async () => {
  const before = '## 7. Tools\n\nA hori-hori knife and a hand fork cover most small beds.\n\n';
  const section = '## 8. Sustaining the Harvest\n\n';
  const opening = 'A garden lasts only as long as the people who tend it, so plan the rota before the first frost. ';
  const partial = `${before}${section}${opening}Keep a log of volunteer`;
  // The model wrote the section heading and opening again, then went on.
  const continuation = `8. Sustaining the Harvest\n\n${opening}Keep a log of volunteer hours and tasks.\n\n## 9. Closing\n\nThank everyone.`;
  const { text, logs } = await recoveredAnswer([partial, continuation]);
  assert.equal(text, `${partial} hours and tasks.\n\n## 9. Closing\n\nThank everyone.`);
  assert.equal(text.split('Sustaining the Harvest').length, 2, 'the heading appears once');
  assert.equal(text.split(opening).length, 2, 'the opening sentence appears once');
  assert.doesNotMatch(text, /volunteer8\./);
  const trimmedChars = continuation.length - ' hours and tasks.\n\n## 9. Closing\n\nThank everyone.'.length;
  assert.deepEqual(logs, [{ recoveryResolution: 'continued_trimmed', parts: 2, partialChars: partial.length,
    continuationChars: continuation.length, trimmedChars }]);
});

test('a streamed answer is never trimmed: the final stays what the relay streamed', async () => {
  const partial = 'Intro paragraph that sets the scene for the reader.\n\n## 8. Sustaining the Harvest\n\nA garden lasts only as long as the people who tend it. Keep a log of volunteer';
  const continuation = '## 8. Sustaining the Harvest\n\nA garden lasts only as long as the people who tend it. Keep a log of volunteer hours.';
  const { text, logs } = await recoveredAnswer([partial, continuation], undefined, true);
  assert.equal(text, partial + continuation);
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued');
  // The same relay that streamed nothing lets the join trim.
  assert.equal((await recoveredAnswer([partial, continuation], undefined, false)).text, `${partial} hours.`);
});

test('a stream that stopped at its cap before the seam lets the join trim (Amber X18 F2)', async () => {
  const shown = 'Intro paragraph that the stream showed before it reached its cap.';
  const partial = `${shown}\n\nThe goal is to learn enough about use patterns to restock intelligently,`;
  // The model re-wrote the cut clause with its first word swapped.
  const continuation = 'understand enough about use patterns to restock intelligently, identify gaps early.';
  const capped = streamableSlackMarkdownPrefix(shown);
  const { text, logs } = await recoveredAnswer([partial, continuation], undefined, true, capped);
  assert.equal(text, `${partial} identify gaps early.`);
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued_trimmed');
  // A cap past the seam: the stream may show the repeat, so nothing is cut.
  const past = streamableSlackMarkdownPrefix(`${partial}understand enough`);
  assert.equal((await recoveredAnswer([partial, continuation], undefined, true, past)).text,
    partial + continuation);
  // A stream still under its cap may show everything: nothing is cut.
  assert.equal((await recoveredAnswer([partial, continuation], undefined, true)).text,
    partial + continuation);
});

test('a capped stream whose bound holds a live teammate mention still lets the join trim', async () => {
  const live = new Map([['finance', 'SFIN']]);
  const shown = 'Checking with @finance before the stream reached its cap.';
  const partial = `${shown}\n\nThe goal is to learn enough about use patterns to restock intelligently,`;
  const continuation = 'understand enough about use patterns to restock intelligently, identify gaps early.';
  // The relay rendered its bound with the reply's live handles.
  const capped = streamableSlackMarkdownPrefix(shown, live);
  assert.match(capped, /<!subteam\^SFIN\|@finance>/);
  const withLive = (text: string) =>
    streamableSlackMarkdownPrefix(text, live) || canonicalSlackMarkdownText(text, live);
  const { text, logs } = await recoveredAnswer([partial, continuation], undefined, true, capped, withLive);
  assert.equal(text, `${partial} identify gaps early.`);
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued_trimmed');
  // A relay that renders the join without the map can never match that bound.
  assert.equal((await recoveredAnswer([partial, continuation], undefined, true, capped)).text,
    partial + continuation);
});

test('a capped stream trims the seam even when the joined tail ends in a line still held', async () => {
  const shown = 'Intro paragraph that the stream showed before it reached its cap.';
  const partial = `${shown}\n\nThe goal is to learn enough about use patterns to restock intelligently,`;
  // URL spans hold their line, which never ends here.
  const bounds = ` Bounds: ${'**https://x @here_**'.repeat(3)}`;
  const continuation = `understand enough about use patterns to restock intelligently, identify gaps early.${bounds}`;
  const capped = streamableSlackMarkdownPrefix(shown);
  const { text, logs } = await recoveredAnswer([partial, continuation], undefined, true, capped);
  assert.equal(text, `${partial} identify gaps early.${bounds}`);
  assert.equal((logs[0] as { recoveryResolution: string }).recoveryResolution, 'continued_trimmed');
});

test('a continuation folded with other text blocks falls back to the last step and is logged unmatched', async () => {
  const partial = '## Plan\n\n1. Inventory the col';
  const { text, logs } = await recoveredAnswer([partial, 'umn.'], `${partial}\n\nA commentary block.\n\numn.`);
  assert.equal(text, 'umn.');
  assert.deepEqual(logs, [{ recoveryResolution: 'unmatched', parts: 2, partialChars: partial.length, continuationChars: 4, trimmedChars: 0 }]);
  assert.doesNotMatch(JSON.stringify(logs), /Plan|Inventory|umn/, 'the log carries no content');
});

test('a rejected Anthropic key and a failed subscription turn use the same safe Slack reply', async () => {
  for (const reason of ['401 invalid x-api-key', 'Slack worker failed.']) {
    await assert.rejects(() => promptSlackThreadAgent(promptInput(state(), handle({
      async read() {
        throw new AgentRunError({ outcome: 'failed', submissionId: RECEIPT.submissionId,
          cause: { type: 'operation_failed', message: 'dispatch(' + RECEIPT.submissionId + ') failed: ' + reason } });
      },
    }))), (error: unknown) => error instanceof AgentPromptFailure && agentFailureText(error) === AGENT_FAILURE_TEXT);
  }
});
