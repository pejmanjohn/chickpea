import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizeContext, type AssistantMessageEvent, type Model } from '@earendil-works/pi-ai';
import type { FlueObservation } from '@flue/runtime';
import { agentFailureDiagnosticsInterceptor, observeAgentResultDiagnostics, settlementFailureFacts } from '../src/slack/agent-failure-diagnostics.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { opaqueId } from '../src/work/admission.ts';
import { AgentPromptFailure, StateStoreUnavailable } from '../src/slack/flue-dispatch.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { PersistedSlackDeliveryError } from '../src/slack/web-client-presenter.ts';
import { WorkStateError } from '../src/work/types.ts';
import { catalogModelForLane } from '../src/model-catalog/index.ts';
import { createModelCompatibilityStream } from '../src/model-compat/provider.ts';
import { providerStreamErrorTurnInterceptor } from '../src/model-compat/provider-stream-errors.ts';

const operation = { type: 'agent', operationId: 'private-submission', operationKind: 'prompt' } as const;
const context = { agentName: CHICKPEA_SLACK_AGENT_NAME, submissionId: 'private-submission' };

test('durable failure facts retain serialized cause kinds without private error content', () => {
  const cause = { type: 'tool_input_validation', message: 'private SQL and credentials',
    meta: { input: 'private' }, cause: { name: 'Error', message: 'terminated' } };
  const error = new Error('private run', { cause });
  assert.deepEqual(settlementFailureFacts(error), [
    { kind: 'Error' }, { kind: 'tool_input_validation' },
    { kind: 'Error', providerFailureKind: 'stream_terminated' },
  ]);
  assert.deepEqual(settlementFailureFacts({ type: 'private', message: 'private' }), [{ kind: 'unknown' }]);
  assert.deepEqual(settlementFailureFacts({ type: 'operation_failed', meta: {
    reason: 'server_error: private provider response',
  } }), [{ kind: 'operation_failed', providerFailureKind: 'provider_stream_error', providerErrorCode: 'server_error' }]);
  const cyclic = { type: 'internal_error', cause: undefined as unknown };
  cyclic.cause = cyclic;
  assert.equal(settlementFailureFacts(cyclic).length, 1);
  assert.deepEqual(settlementFailureFacts(new Error('Slack terminal delivery requires reconciliation.')), [
    { kind: 'Error', presentationFailureKind: 'terminal_reconciliation' },
  ]);
});

test('a failed Slack write names what Slack refused, never the payload', () => {
  // A rejected stream correction used to log "durable reattachment failed: unknown".
  assert.deepEqual(settlementFailureFacts(new SlackTransportError('chat.update', 'msg_too_long')), [
    { kind: 'SlackTransportError', slackErrorCode: 'msg_too_long', slackEffectOutcome: 'unknown' },
  ]);
  assert.deepEqual(settlementFailureFacts(
    new PersistedSlackDeliveryError('failed', 'slack_stream_correction_failed'),
  ), [{
    kind: 'PersistedSlackDeliveryError',
    slackDeliveryFailureCode: 'slack_stream_correction_failed',
    slackEffectOutcome: 'failed',
  }]);
  const platform = Object.assign(new Error('An API error occurred: msg_too_long'), {
    code: 'slack_webapi_platform_error', data: { ok: false, error: 'msg_too_long', private: 'x' },
  });
  assert.deepEqual(settlementFailureFacts(platform), [{ kind: 'Error', slackErrorCode: 'msg_too_long' }]);
  assert.deepEqual(settlementFailureFacts(new SlackTransportError('chat.update', 'Private Prose Here')), [
    { kind: 'SlackTransportError', slackEffectOutcome: 'unknown' },
  ]);
});

type ModelTurn = Extract<FlueObservation, { type: 'turn' }>;
function terminalEvent(overrides: Partial<ModelTurn> = {}): ModelTurn {
  return {
    type: 'turn', purpose: 'agent', isError: false,
    submissionId: 'private-submission', turnId: 'private-turn', durationMs: 1,
    v: 3, eventIndex: 1, timestamp: '2026-09-03T18:00:00Z',
    request: { providerId: 'cloudflare', providerName: 'private-provider',
      requestedModel: 'private-model', api: 'private-api' },
    response: {
      finishReason: 'length', providerFinishReason: 'length',
      output: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }] },
      usage: { input: 200, output: 256, totalTokens: 456, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    },
    ...overrides,
  };
}

test('a retried turn names the failure it retries and its cause, never the text', () => {
  // "durable reattachment failed" used to log kind "unknown" with no cause.
  const cause = new TypeError('private detail https://example.test/secret');
  assert.deepEqual(settlementFailureFacts(new AgentPromptFailure('agent', 503, false, true, cause)), [
    { kind: 'AgentPromptFailure' },
    { kind: 'TypeError' },
  ]);
  assert.deepEqual(settlementFailureFacts(new StateStoreUnavailable()), [{ kind: 'StateStoreUnavailable' }]);
  assert.deepEqual(settlementFailureFacts(new WorkStateError(
    'work_execution_conflict', 'private detail', { runId: 'run_private' },
  )), [{ kind: 'WorkStateError', workStateCode: 'work_execution_conflict' }]);
});

test('empty model completion diagnostics retain finish and token facts but no content', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  observeAgentResultDiagnostics(terminalEvent(), context);
  assert.deepEqual(logs, [[
    '[chickpea] agent model returned no text:', {
      submissionRef: opaqueId('fluesubmission', 'private-submission'),
      finishReason: 'length', providerFinishReason: 'length',
      requestedMaxTokens: null, inputTokens: 200, cacheReadTokens: 0, outputTokens: 256, hasText: false,
      hasThinking: true, hasToolCalls: false,
    },
  ]]);
  assert.doesNotMatch(JSON.stringify(logs), /private|reasoning/);
});

test('model diagnostics ignore valid text, normal tool calls, compaction and other agents', (t) => {
  const logger = t.mock.method(console, 'error', () => {});
  for (const event of [
    terminalEvent({ response: { finishReason: 'stop', output: {
      role: 'assistant', content: [{ type: 'text', text: 'done' }],
    } } }),
    terminalEvent({ response: { finishReason: 'toolUse', output: {
      role: 'assistant', content: [{ type: 'toolCall', id: 'private', name: 'private', arguments: {} }],
    } } }),
    terminalEvent({ purpose: 'compaction' }),
  ]) observeAgentResultDiagnostics(event, context);
  observeAgentResultDiagnostics(terminalEvent(), { ...context, agentName: 'other-agent' });
  assert.equal(logger.mock.callCount(), 0);
});

test('serialized provider failures retain fixed transport facts without error bodies', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  for (const [message, expected] of [
    ['OpenAI API error (429): private credential and query', { providerFailureKind: 'http', providerHttpStatus: 429 }],
    ['OpenAI API error (400): private tool input', { providerFailureKind: 'http', providerHttpStatus: 400 }],
    ['429: private response', { providerFailureKind: 'http', providerHttpStatus: 429 }],
    ['503 private response', { providerFailureKind: 'http', providerHttpStatus: 503 }],
    ['Network connection lost.', { providerFailureKind: 'network_connection_lost' }],
    ['Request was aborted.', { providerFailureKind: 'request_aborted' }],
    ['private prose mentioning 429 and Network connection lost.', {}],
    ['OpenAI API error (999): private', {}],
    ['constructor', {}],
  ] as const) {
    observeAgentResultDiagnostics(terminalEvent({ isError: true, response: {
      finishReason: 'error', error: { type: 'unknown', message },
    } }), context);
    const facts = logs.at(-1)![1] as Record<string, unknown>;
    assert.deepEqual(Object.fromEntries(Object.entries(facts).filter(([key]) =>
      key === 'providerFailureKind' || key === 'providerHttpStatus')), expected);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private|credential|query|tool input|Network connection lost/);
});

test('an HTTP provider failure keeps only the fixed error type and code from its JSON body', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const facts = (message: string) => {
    observeAgentResultDiagnostics(terminalEvent({ isError: true, response: {
      finishReason: 'error', error: { type: 'unknown', message },
    } }), context);
    const record = logs.at(-1)![1] as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).filter(([key]) =>
      ['providerFailureKind', 'providerHttpStatus', 'providerBodyKind', 'providerErrorType', 'providerErrorCode', 'providerEdgeErrorCode'].includes(key)));
  };
  assert.deepEqual(
    facts('OpenAI API error (503): {"message":"private backend prose","type":"server_error","param":null,"code":null}'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'json', providerErrorType: 'server_error' },
  );
  assert.deepEqual(
    facts('OpenAI API error (429): {"error":{"message":"private","type":"tokens","code":"rate_limit_exceeded"}}'),
    { providerFailureKind: 'http', providerHttpStatus: 429, providerBodyKind: 'json', providerErrorType: 'tokens', providerErrorCode: 'rate_limit_exceeded' },
  );
  assert.deepEqual(
    facts('503 <html><body>private edge page</body></html>'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' },
  );
  assert.deepEqual(
    facts('OpenAI API error (500): {"type":"Not A Token; private","code":"' + 'x'.repeat(41) + '"}'),
    { providerFailureKind: 'http', providerHttpStatus: 500, providerBodyKind: 'json' },
  );
  assert.deepEqual(
    facts('OpenAI API error (502): {not json private'),
    { providerFailureKind: 'http', providerHttpStatus: 502, providerBodyKind: 'text' },
  );
  // A Cloudflare edge in front of the provider answers non-browser clients
  // with exactly "error code: NNNN". Only that anchored numeric code is kept.
  assert.deepEqual(
    facts('503 error code: 1019\n'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'cloudflare_error', providerEdgeErrorCode: 1019 },
  );
  assert.deepEqual(
    facts('OpenAI API error (429): error code: 1015'),
    { providerFailureKind: 'http', providerHttpStatus: 429, providerBodyKind: 'cloudflare_error', providerEdgeErrorCode: 1015 },
  );
  for (const unanchored of ['503 error code: 10195', '503 error code: 1019 private trailer', '503 private error code: 1019']) {
    assert.deepEqual(facts(unanchored), { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' }, unanchored);
  }
  assert.deepEqual(facts('503 '), { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'none' });
  assert.doesNotMatch(JSON.stringify(logs), /private|prose|edge page|html|trailer/);
});

// Defects caught: only three stream codes recognized, so a policy code read
// as `errorCode other` with no provider fact (#775's activity log).
test('a failed response keeps only recognized provider codes, never its message', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const facts = (message: string) => {
    observeAgentResultDiagnostics(terminalEvent({ isError: true, response: {
      finishReason: 'error', error: { type: '_OTHER', message },
    } }), context);
    const record = logs.at(-1)![1] as Record<string, unknown>;
    return [record.providerFailureKind, record.providerErrorCode, record.errorCode];
  };
  for (const code of ['invalid_prompt', 'misalignment_policy_violation', 'bio_policy', 'context_length_exceeded']) {
    assert.deepEqual(facts(`${code}: private policy prose`), ['provider_stream_error', code, 'other'], code);
    assert.deepEqual(facts(`Error Code ${code}: private`), ['provider_stream_error', code, 'other'], code);
  }
  assert.deepEqual(facts('Error Code private_word: prose'), ['provider_stream_error', undefined, 'other']);
  assert.deepEqual(facts('Error Code overloaded: private'), ['provider_stream_error', 'overloaded', 'other'],
    'after pi-ai\'s prefix, a one-word code too');
  for (const prose of [
    'private_word: prose', 'private: prose', 'Private prose: x', 'two words: private', `a_${'x'.repeat(39)}: private`,
    'invalid_prompt private', '_leading: private', 'trailing_: private',
  ]) {
    assert.deepEqual(facts(prose), [undefined, undefined, 'other'], prose);
  }
  assert.deepEqual(settlementFailureFacts({ type: 'operation_failed', meta: { reason: 'invalid_prompt: private' } }),
    [{ kind: 'operation_failed', providerFailureKind: 'provider_stream_error', providerErrorCode: 'invalid_prompt' }]);
  assert.doesNotMatch(JSON.stringify(logs), /private|prose/);
});

// Defects caught: the code of an error OpenAI sends inside the stream lost
// between the SDK and the failure line, the stream changed by reading it, a
// code kept for one turn read by another.
test('an error OpenAI sends inside the stream reaches the failure line with its code, through pi-ai and the OpenAI SDK', async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const created = JSON.stringify({ type: 'response.created', sequence_number: 0,
    response: { id: 'resp_1', object: 'response', status: 'in_progress', output: [], error: null } });
  const failure = JSON.stringify({ type: 'error', code: 'misalignment_policy_violation',
    message: 'private policy prose', param: null, sequence_number: 1 });
  // One event split across chunks, as a network delivers it.
  const body = `event: response.created\ndata: ${created}\n\nevent: error\ndata: ${failure}\n\n`;
  const encoder = new TextEncoder();
  let requests = 0;
  const provider: typeof fetch = async () => {
    requests += 1;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const payload = requests === 3 ? body.replace('misalignment_policy_violation', 'private_word') : body;
        for (let at = 0; at < payload.length; at += 37) controller.enqueue(encoder.encode(payload.slice(at, at + 37)));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const incoming: Model<string> = {
    id: 'gpt-5.6-sol', name: 'synthetic', api: 'chickpea-openai-platform-responses-r1-deadbeef',
    provider: 'chickpea-openai-platform-r1-deadbeef', baseUrl: 'https://api.openai.com/v1', reasoning: false,
    input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272_000, maxTokens: 128_000,
  };
  const step = async (): Promise<string | undefined> => {
    const stream = createModelCompatibilityStream(incoming, normalizeContext({ systemPrompt: 'x', messages: [
      { role: 'user', content: 'private request', timestamp: 1 },
    ] }), { apiKey: 'sk-test', fetch: provider }, true, {
      route: { provider: 'openai', lane: 'openai_api_key' },
      resolveModel: (model, lane) => catalogModelForLane(model, lane, { nativeFirst: false }),
    });
    let last: AssistantMessageEvent | undefined;
    for await (const event of stream) last = event;
    assert.equal(last?.type, 'error');
    return last?.type === 'error' ? last.error.errorMessage : undefined;
  };
  const failed = (turnId: string, message: string | undefined) => {
    observeAgentResultDiagnostics(terminalEvent({ turnId, isError: true, response: {
      finishReason: 'error', error: { type: '_OTHER', ...(message === undefined ? {} : { message }) },
    } }), context);
    const record = logs.at(-1)![1] as Record<string, unknown>;
    return [record.providerFailureKind, record.providerErrorCode];
  };

  const message = await providerStreamErrorTurnInterceptor({ type: 'model', turnId: 'turn_in_stream' }, {}, step);
  assert.equal(message, 'private policy prose', 'pi-ai keeps only the message: the code is not in it');
  assert.deepEqual(failed('turn_other', message), [undefined, undefined], 'another turn reads no code');
  assert.deepEqual(failed('turn_in_stream', message), ['provider_stream_error', 'misalignment_policy_violation']);
  assert.deepEqual(failed('turn_in_stream', message), [undefined, undefined], 'a code is read once');

  // Outside a model turn, the stream is left alone and nothing is kept.
  assert.equal(await step(), 'private policy prose');
  assert.equal(requests, 2);
  const unknown = await providerStreamErrorTurnInterceptor({ type: 'model', turnId: 'unlisted' }, {}, step);
  assert.deepEqual(failed('unlisted', unknown), ['provider_stream_error', undefined]);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test('model diagnostics bound arbitrary provider facts and cannot interrupt execution', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const event = terminalEvent({
    request: { ...terminalEvent().request, maxTokens: Infinity },
    response: { finishReason: 'private', providerFinishReason: 'private',
      usage: { ...terminalEvent().response.usage!, output: -1 } },
  });
  observeAgentResultDiagnostics(event, context);
  assert.deepEqual(logs[0]?.[1], {
    submissionRef: opaqueId('fluesubmission', 'private-submission'),
    finishReason: 'other', providerFinishReason: 'other', requestedMaxTokens: null,
    inputTokens: 200, cacheReadTokens: 0, outputTokens: null, hasText: false, hasThinking: false, hasToolCalls: false,
  });
  t.mock.method(console, 'error', () => { throw new Error('unavailable'); });
  assert.doesNotThrow(() => observeAgentResultDiagnostics(event, context));
});

test('Agent failure diagnostics retain throw-site metadata before Flue replaces unexpected errors', async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const cause = Object.assign(new TypeError('private prompt and Bearer secret'), {
    status: 429,
    request: { authorization: 'private credential' },
  });
  cause.stack = 'TypeError: private prompt and Bearer secret\n    at privateFunction (/private/repository/slack-thread-AbCd1234.js:125:42)';
  const error = new Error('private provider response', { cause });
  error.stack = 'Error: private provider response';

  await assert.rejects(
    () => agentFailureDiagnosticsInterceptor(operation, context, async () => { throw error; }),
    (actual) => actual === error,
  );
  assert.deepEqual(logs, [[
    '[chickpea] agent execution failed:',
    {
      submissionRef: opaqueId('fluesubmission', context.submissionId),
      causes: [
        { kind: 'Error', frames: [] },
        {
          kind: 'TypeError', status: 429,
          frames: [{ fileRef: opaqueId('errorfile', 'slack-thread-AbCd1234.js'), line: 125, column: 42 }],
        },
      ],
    },
  ]]);
  assert.doesNotMatch(JSON.stringify(logs), /private|Bearer|secret|credential|slack-thread-AbCd1234/);
});

test('diagnostics bound cyclic causes, discard arbitrary fields, and never replace a failure', async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const error = Object.assign(new Error('private'), {
    name: 'private-name', type: 'private-type', code: 'private-code', status: 12_345,
    cause: undefined as unknown,
  });
  error.cause = error;
  error.stack = 'private';
  await assert.rejects(
    () => agentFailureDiagnosticsInterceptor(operation, context, async () => { throw error; }),
    (actual) => actual === error,
  );
  assert.deepEqual(logs[0]?.[1], {
    submissionRef: opaqueId('fluesubmission', context.submissionId),
    causes: [{ kind: 'unknown', frames: [] }],
  });
  t.mock.method(console, 'error', () => { throw new Error('logging unavailable'); });
  await assert.rejects(
    () => agentFailureDiagnosticsInterceptor(operation, context, async () => { throw error; }),
    (actual) => actual === error,
  );
});

test('successful execution and non-root operations do not emit failure diagnostics', async (t) => {
  const logger = t.mock.method(console, 'error', () => {});
  assert.equal(await agentFailureDiagnosticsInterceptor(operation, context, async () => 'done'), 'done');
  for (const [op, ctx] of [
    [{ type: 'model', turnId: 'private' } as const, context],
    [{ ...operation, operationKind: 'task' } as const, context],
    [operation, { ...context, agentName: 'other-agent' }],
  ] as const) {
    const error = new Error('private');
    await assert.rejects(
      () => agentFailureDiagnosticsInterceptor(op, ctx, async () => { throw error; }),
      (actual) => actual === error,
    );
  }
  assert.equal(logger.mock.callCount(), 0);
});

test('diagnostic output is bounded for deep chains, large stacks, and non-Error throws', async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  let error = new Error('private');
  for (let depth = 0; depth < 10; depth += 1) {
    error = new Error('private', { cause: error });
    error.stack = 'Error: private\n' + '    at fn (/private/index.js:100:12)\n'.repeat(1_000);
  }
  await assert.rejects(
    () => agentFailureDiagnosticsInterceptor(operation, context, async () => { throw error; }),
    (actual) => actual === error,
  );
  const expectedFrame = { fileRef: opaqueId('errorfile', 'index.js'), line: 100, column: 12 };
  assert.deepEqual(logs[0]?.[1], {
    submissionRef: opaqueId('fluesubmission', context.submissionId),
    causes: Array.from({ length: 4 }, () => ({ kind: 'Error', frames: Array(4).fill(expectedFrame) })),
  });
  await assert.rejects(
    () => agentFailureDiagnosticsInterceptor(operation, context, async () => { throw { message: 'private' }; }),
    (actual) => typeof actual === 'object',
  );
  assert.deepEqual(logs[1]?.[1], {
    submissionRef: opaqueId('fluesubmission', context.submissionId),
    causes: [{ kind: 'non_error', frames: [] }],
  });
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});


test('failed model turns retain bounded facts even after partial text and tools', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  observeAgentResultDiagnostics(terminalEvent({ isError: true, response: {
    ...terminalEvent().response,
    finishReason: 'error', providerFinishReason: 'private vendor finish',
    output: { role: 'assistant', content: [
      { type: 'text', text: 'private output' },
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'toolCall', id: 'private-id', name: 'private-tool', arguments: { credential: 'private' } },
    ] },
    error: { type: 'cloudflare_ai_binding_error', message: 'private provider body',
      stack: '/private/path', meta: { status: 429, statusText: 'private text', arbitrary: 'private' } },
  } }), context);
  assert.deepEqual(logs, [['[chickpea] agent model turn failed:', {
    submissionRef: opaqueId('fluesubmission', 'private-submission'),
    finishReason: 'error', providerFinishReason: 'other', requestedMaxTokens: null,
    inputTokens: 200, cacheReadTokens: 0, outputTokens: 256,
    hasText: true, hasThinking: true, hasToolCalls: true,
    errorCode: 'cloudflare_ai_binding_error', status: 429,
  }]]);
  assert.doesNotMatch(JSON.stringify(logs), /private|credential|provider body|reasoning/);
});

test('failed finish states are observed without error flags and arbitrary error codes never escape', (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  for (const finishReason of ['error', 'aborted']) {
    observeAgentResultDiagnostics(terminalEvent({ isError: false, response: {
      finishReason, error: { type: 'private type', code: 'private code', message: 'ECONNRESET private body',
        meta: { status: 1000 } },
      usage: { ...terminalEvent().response.usage!, input: NaN, cacheRead: -1, output: Infinity },
    } }), context);
  }
  for (const entry of logs) {
    assert.equal(entry[0], '[chickpea] agent model turn failed:');
    assert.deepEqual({ ...(entry[1] as object), finishReason: 'ignored' }, {
      submissionRef: opaqueId('fluesubmission', 'private-submission'),
      finishReason: 'ignored', providerFinishReason: null, requestedMaxTokens: null,
      inputTokens: null, cacheReadTokens: null, outputTokens: null,
      hasText: false, hasThinking: false, hasToolCalls: false, errorCode: 'other', status: null,
    });
  }
  assert.doesNotMatch(JSON.stringify(logs), /private|ECONNRESET/);
  t.mock.method(console, 'error', () => { throw new Error('private logger failure'); });
  assert.doesNotThrow(() => observeAgentResultDiagnostics(terminalEvent({ isError: true }), context));
});

test('the installed provider SDK pipeline yields the edge code through the doubled status prefix', async (t) => {
  // Real modules, not hand-written strings: the OpenAI SDK builds the error
  // exactly as its client does for a text body, and pi-ai formats it before
  // Flue records the message.
  const { APIError } = await import('openai');
  const errorBody = await import(new URL(
    '../node_modules/@earendil-works/pi-ai/dist/utils/error-body.js', import.meta.url,
  ).href) as {
    normalizeProviderError(error: unknown): unknown;
    formatProviderError(normalized: never, prefix: string): string;
  };
  const rendered = (status: number, body: Record<string, unknown> | undefined, text?: string) =>
    errorBody.formatProviderError(
      errorBody.normalizeProviderError(APIError.generate(status, body, text, new Headers())) as never,
      'OpenAI API error',
    );
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const facts = (message: string) => {
    observeAgentResultDiagnostics(terminalEvent({ isError: true, response: {
      finishReason: 'error', error: { type: 'unknown', message },
    } }), context);
    const record = logs.at(-1)![1] as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).filter(([key]) =>
      ['providerFailureKind', 'providerHttpStatus', 'providerBodyKind', 'providerErrorType', 'providerErrorCode', 'providerEdgeErrorCode'].includes(key)));
  };

  const textBody = rendered(503, undefined, 'error code: 1019\n');
  assert.equal(textBody, 'OpenAI API error (503): 503 error code: 1019\n', 'pi-ai doubles the status for text bodies');
  assert.deepEqual(facts(textBody), {
    providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'cloudflare_error', providerEdgeErrorCode: 1019,
  });

  const jsonBody = rendered(503, { error: { message: 'private backend prose', type: 'server_error', code: null } });
  assert.match(jsonBody, /^OpenAI API error \(503\): \{/, 'a JSON body is appended once, not doubled');
  assert.deepEqual(facts(jsonBody), {
    providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'json', providerErrorType: 'server_error',
  });

  // Only the same status unwraps, and only once.
  assert.deepEqual(facts('OpenAI API error (503): 502 error code: 1019'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' });
  assert.deepEqual(facts('OpenAI API error (503): 503 503 error code: 1019'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' });
  assert.deepEqual(facts('OpenAI API error (503): 503 error code: 1019 private trailer'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' });
  assert.deepEqual(facts('503 503 error code: 1019'),
    { providerFailureKind: 'http', providerHttpStatus: 503, providerBodyKind: 'text' },
    'the bare SDK form has no outer prefix and is never unwrapped');
  assert.doesNotMatch(JSON.stringify(logs), /private|prose|trailer/);
});

test('a failure the platform caused by resetting a Durable Object names the reset, never its reference', () => {
  const read = new AgentPromptFailure('agent', 503, false, true,
    new Error('Internal error in Durable Object storage caused object to be reset; reference = t1oi7n9lh71v530qvkk385fv'));
  assert.deepEqual(settlementFailureFacts(read), [
    { kind: 'AgentPromptFailure' }, { kind: 'Error', platformReset: 'storage_reset' },
  ]);
  assert.deepEqual(settlementFailureFacts(new Error('Durable Object reset because its code was updated.')), [
    { kind: 'Error', platformReset: 'code_updated' },
  ]);
  assert.doesNotMatch(JSON.stringify(settlementFailureFacts(read)), /reference|t1oi7n/);
  // Arbitrary prose that merely mentions a reset stays unnamed.
  assert.deepEqual(settlementFailureFacts(new Error('private: the object was reset by code')), [{ kind: 'Error' }]);
});
