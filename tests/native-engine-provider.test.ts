import assert from 'node:assert/strict';
import { EngineStepError, engineStepCauses, type EngineStepCause } from '../src/observability/engine-failure.ts';
import { runFailure } from '../src/routines/execution-failure.ts';
import { after, test } from 'node:test';

import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import type { FlueExecutionInterceptor } from '@flue/runtime';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import type { EngineTurn, OpenEngineTurn } from '../src/agents/engine-turn.ts';
import {
  createNativeEngineInterceptor, registerNativeEngineModel, TRANSCRIPT_OMITTED_NOTICE, withEngineTurn,
} from '../src/agents/native-engine-provider.ts';
import { compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { WebAccessUnavailable, SubscriptionPlanLimit } from '../src/slack/agent-failure.ts';
import { EngineLinkRefused, SubscriptionBusy } from '../src/sandbox/native/engine-host.ts';
import { opaqueId } from '../src/work/admission.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import type { SlackHarnessStep } from '../src/agents/slack-harness.ts';
import {
  configureModelRequestRecorder, createModelAccessInterceptor, resetModelAccessForTests, withDeploymentLane, withModelRequestPurpose,
} from '../src/config/model-access.ts';
import { registerBuiltinPiProvider } from '../src/config/pi-provider.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import type { EngineReport } from '../src/sandbox/native/engine-contract.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import type { ModelRequestPurpose, ModelRequestRecord } from '../src/usage/model-requests.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';

const ENGINE = 'claude-code';
const MODEL_ID = 'claude-sonnet-4-6';
const AGENT = 'agent_sprout';
const OWNER = 'membership_owner';

const records: ModelRequestRecord[] = [];
configureModelRequestRecorder(async (record) => { records.push(record); });
after(() => resetModelAccessForTests());

registerBuiltinPiProvider('anthropic');
registerNativeEngineModel(ENGINE, MODEL_ID);
const provider = registeredPiProvider(ENGINE)!;
const model = provider.getModels().find(({ id }) => id === MODEL_ID)!;

const context = normalizeContext({
  systemPrompt: 'Answer in Slack.', messages: [{ role: 'user', content: 'Where is order 43?', timestamp: 0 }],
});
const finalReport: EngineReport = {
  seq: 1, responseId: 'msg_01Final', state: 'final', usage: { input: 40, output: 9, cacheRead: 100, cacheWrite: 7 },
};

/** An engine turn whose one step is `step`, with the report its request left. */
function engineTurn(step: () => Promise<SlackHarnessStep>, report?: EngineReport) {
  const seen = { steps: [] as Message[][], closed: 0 };
  let pending = report;
  const turn: EngineTurn = {
    harness: {
      async step(messages) {
        seen.steps.push(messages);
        return step();
      },
    },
    takeReport() {
      const taken = pending;
      pending = undefined;
      return taken;
    },
    async close() { seen.closed += 1; },
  };
  return { turn, seen };
}

/** One model request of `purpose` through the registered provider, and the usage row it left. */
async function request(purpose: ModelRequestPurpose, turn?: EngineTurn, signal = new AbortController().signal): Promise<{ message: AssistantMessage; row: ModelRequestRecord }> {
  const before = records.length;
  const send = () => provider.streamSimple(model, context, { signal }).result();
  const message = await withDeploymentLane(undefined, `run_${before}`, purpose, () => turn ? withEngineTurn(turn, send) : send());
  assert.equal(records.length, before + 1, 'one usage row for the request');
  return { message, row: records[before]! };
}

const text = (message: AssistantMessage) => message.content.map((part) => part.type === 'text' ? part.text : '').join('');
const tokens = (row: ModelRequestRecord) =>
  [row.inputTokens, row.outputTokens.total, row.cacheReadTokens, row.cacheWriteTokens.total];

// Defect caught: Flue compacting at the wrong size or sending images to a
// text-only engine, a price put on a request the owner's subscription pays, or
// the model resolving under the Anthropic provider, which would bind an API key.
test('the engine\'s provider carries the Anthropic model\'s limits, takes text only and has no price', () => {
  const anthropic = registeredPiProvider('anthropic')!.getModels().find(({ id }) => id === MODEL_ID)!;
  assert.ok(anthropic.contextWindow > 0 && anthropic.maxTokens > 0);
  assert.deepEqual(
    { ...model, compat: undefined },
    {
      id: MODEL_ID, name: anthropic.name, provider: ENGINE, api: 'anthropic-messages', baseUrl: 'https://native-engine.invalid',
      reasoning: anthropic.reasoning, input: ['text'], contextWindow: anthropic.contextWindow, maxTokens: anthropic.maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: undefined,
    },
  );
  assert.equal(provider.name, 'Claude Code');
  registerNativeEngineModel(ENGINE, 'claude-opus-4-7');
  assert.deepEqual(registeredPiProvider(ENGINE)!.getModels().map(({ id }) => id).sort(), ['claude-opus-4-7', MODEL_ID]);
});

// Defect caught: a reply answered without the engine's step, its usage row
// carrying the CLI's own counts or a price, a tool call renamed on its way to
// Flue, or a step that sent no request recording an earlier request's id.
test('a reply runs one engine step and records the Worker\'s count of its request, with no price', async () => {
  const answer = engineTurn(async () => ({ kind: 'answer', text: 'Order 43 ships Tuesday.' }), finalReport);
  const { message, row } = await request('reply', answer.turn);
  assert.equal(answer.seen.steps.length, 1);
  assert.deepEqual(answer.seen.steps[0], context.messages, 'the step reads the transcript Flue sent');
  assert.equal(text(message), 'Order 43 ships Tuesday.');
  assert.deepEqual([message.stopReason, message.responseId, message.provider, message.model], ['stop', 'msg_01Final', ENGINE, MODEL_ID]);
  assert.deepEqual(message.usage, {
    input: 40, output: 9, cacheRead: 100, cacheWrite: 7, totalTokens: 156,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.deepEqual(
    {
      provider: row.provider, model: row.model, purpose: row.purpose, fundingSource: row.fundingSource, outcome: row.outcome,
      providerResponseId: row.providerResponseId, tokens: tokens(row), listPriceUsdMicros: row.listPriceUsdMicros,
      priceVersionId: row.priceVersionId, providerCostUsdMicros: row.providerCostUsdMicros,
    },
    {
      provider: ENGINE, model: MODEL_ID, purpose: 'reply', fundingSource: 'customer', outcome: 'completed',
      providerResponseId: 'msg_01Final', tokens: [40, 9, 100, 7], listPriceUsdMicros: null,
      priceVersionId: null, providerCostUsdMicros: null,
    },
  );

  const call = engineTurn(async () => ({
    kind: 'tool', name: 'mcp__connection_orders__lookup_order', callId: 'toolu_1', args: { order: '43' },
  }), { ...finalReport, responseId: 'msg_02Tool' });
  const tool = await request('reply', call.turn);
  assert.deepEqual(tool.message.content, [{
    type: 'toolCall', id: 'toolu_1', name: 'mcp__connection_orders__lookup_order', arguments: { order: '43' },
  }]);
  assert.deepEqual([tool.message.stopReason, tool.row.outcome, tool.row.providerResponseId], ['toolUse', 'completed', 'msg_02Tool']);

  const unsent = engineTurn(async () => { throw new Error('Slack turn access ended.'); });
  const failed = await request('reply', unsent.turn);
  assert.equal(failed.message.stopReason, 'error');
  assert.deepEqual([failed.row.outcome, failed.row.providerResponseId, tokens(failed.row)], ['error', null, [0, 0, 0, 0]]);

  const cut = engineTurn(async () => { throw new Error('Slack worker expired.'); }, { ...finalReport, state: 'started', responseId: 'msg_03Cut' });
  const interrupted = await request('reply', cut.turn);
  assert.deepEqual(
    [interrupted.row.outcome, interrupted.row.providerResponseId, tokens(interrupted.row)],
    ['error', 'msg_03Cut', [40, 9, 100, 7]],
    'a request that was sent keeps its id and count when its step then fails',
  );
});

test('a turn without a thread projection keeps the zero-cost omission and refuses other side requests', async () => {
  const idle = engineTurn(async () => ({ kind: 'answer', text: 'never asked' }), finalReport);

  const fallback = await request('compaction', idle.turn);
  assert.equal(text(fallback.message), TRANSCRIPT_OMITTED_NOTICE);
  assert.equal(fallback.message.stopReason, 'stop');
  assert.equal(fallback.message.usage.totalTokens, 0);
  assert.equal((await request('compaction')).message.stopReason, 'error', 'a turn must still be open');
  for (const purpose of ['attachment', 'intent', 'vision', 'image'] as const) {
    const refused = await request(purpose, idle.turn);
    assert.deepEqual([refused.message.stopReason, refused.message.content, refused.row.outcome, refused.row.providerResponseId],
      ['error', [], 'error', null], purpose);
    assert.equal(runFailure(new Error(refused.message.errorMessage), 'model', 'native_engine').cause, 'engine_purpose_refused');
    assert.doesNotMatch(refused.message.errorMessage ?? '', /\d/, 'no digits, which Flue reads as a retryable status');
  }
  const unbound = await request('reply');
  assert.equal(runFailure(new Error(unbound.message.errorMessage), 'model', 'native_engine').cause, 'engine_scope_missing');
  assert.deepEqual([unbound.message.stopReason, unbound.row.outcome, unbound.row.providerResponseId], ['error', 'error', null]);
  assert.equal(idle.seen.steps.length, 0, 'no step ran');
  assert.deepEqual(idle.turn.takeReport(), finalReport, 'and no report was taken');
});

const agent: CustomAgentConfig = {
  id: AGENT, kind: 'user', revision: 1, name: 'Sprout', instructions: 'Answer.', enabled: true,
  skills: [], mcpServers: [], apiConnections: [], repositories: [],
};
function plan(model: string, native: boolean): RuntimePlanV2 {
  const assignment: ResolvedAssignment = { workspaceId: 'T_ENGINE', channelId: 'C_ENGINE', agentId: AGENT, model, agent };
  const turn: NormalizedSlackTurn = {
    workspaceId: 'T_ENGINE', channelId: 'C_ENGINE', eventId: 'Ev_ENGINE', text: 'Hello', userId: 'U_OWNER',
    actorMembershipId: OWNER, messageTs: '100.000001', threadTs: '100.000001', source: 'app_mention',
    contextMode: 'thread', channelType: 'channel',
  };
  return compileRuntimePlanV2({
    turn, assignment, instructions: 'Answer.', memoryEpoch: 1,
    ...(native ? engineRuntimeModel({ engine: ENGINE }, model) : {}),
  });
}

const target = {
  turnJobId: 'msg:C_ENGINE:100.000001', instanceId: `agent_${'e'.repeat(40)}`, submissionId: 'submission_engine',
  generation: 'msg:C_ENGINE:100.000001',
  workCorrelation: { runId: 'run_engine', runExecutionId: 'execution_engine', mode: 'observe' as const },
};
const slack = { instanceId: target.instanceId, submissionId: target.submissionId, agentName: 'chickpea-slack-v2' };
const agentOperation = { type: 'agent', operationId: 'operation', operationKind: 'prompt' } as const;
const LANE = {
  ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: ENGINE }]),
};

test('compaction in a callback inherited from a closed operation cannot spend or even write an omission', async () => {
  const idle = engineTurn(async () => ({ kind: 'answer', text: 'Unexpected.' }));
  const access = createModelAccessInterceptor({
    lookup: async () => ({ env: undefined, agentId: AGENT, engineModel: ENGINE + '/' + MODEL_ID }),
    installationGrants: async () => { throw new Error('unexpected installation lookup'); },
  });
  const before = records.length;
  const release = Promise.withResolvers<void>();
  await access(agentOperation, slack, () => withModelRequestPurpose('compaction', async () => {
    const send = () => provider.streamSimple(model, context, { maxTokens: 1000 }).result();
    const { late } = await withEngineTurn(idle.turn, async () => {
      assert.equal(text(await send()), TRANSCRIPT_OMITTED_NOTICE);
      return { late: release.promise.then(send) };
    });
    release.resolve();
    assert.equal((await late).stopReason, 'error');
  }));
  assert.equal(idle.seen.steps.length, 0);
  assert.equal(records.length, before);
});

/** `interceptor` as app.ts mounts it: inside the work interceptor, which names the attempt's TurnJob. */
function mounted(interceptor: FlueExecutionInterceptor): FlueExecutionInterceptor {
  const work = createWorkModelInvocationInterceptor({ resolveTarget: async () => target, markInvocation: async () => {} });
  return (operation, flueContext, next) => work(operation, flueContext, () => interceptor(operation, flueContext, next));
}

function probe(env: unknown, staged: RuntimePlanV2 | undefined) {
  const seen = { env: 0, staged: [] as string[], opened: [] as OpenEngineTurn[], turns: [] as ReturnType<typeof engineTurn>[] };
  const interceptor = mounted(createNativeEngineInterceptor({
    env() {
      seen.env += 1;
      return env;
    },
    staged(turnJobId) {
      seen.staged.push(turnJobId);
      return staged && { turnJobId, instanceId: target.instanceId, submissionId: target.submissionId, runtimePlan: staged };
    },
    open(input) {
      seen.opened.push(input);
      const turn = engineTurn(async () => ({ kind: 'answer', text: 'From the engine.' }), finalReport);
      seen.turns.push(turn);
      return turn.turn;
    },
  }));
  return { interceptor, seen };
}

// Defect caught: a lane without engines paying a state read on every Slack
// turn, or opening an engine from a plan frozen before the variable was removed.
test('without the variable and the binding the interceptor passes every operation through and reads no state', async () => {
  const native = plan('anthropic/claude-sonnet-4-6', true);
  const { CHICKPEA_NATIVE_ENGINES: _engines, ...noVariable } = LANE;
  const { ENGINE: _binding, ...noBinding } = LANE;
  for (const [label, env] of [['no env', undefined], ['no variable', noVariable], ['no binding', noBinding], ['an empty env', {}]] as const) {
    const { interceptor, seen } = probe(env, native);
    assert.equal(await interceptor(agentOperation, slack, async () => 'rendered'), 'rendered', label);
    assert.deepEqual([seen.env, seen.staged, seen.opened.length], [1, [], 0], label);
  }
});

// Defect caught: a Pi turn on an engine lane opening an engine, another
// agent's operation or a model step costing a staged-plan read, or an attempt
// with no TurnJob behind it reaching the engine.
test('with engines configured a Pi turn costs one read of its staged plan and opens nothing', async () => {
  const pi = probe(LANE, plan('anthropic/claude-sonnet-4-6', false));
  assert.equal(await pi.interceptor(agentOperation, slack, async () => 'rendered'), 'rendered');
  assert.deepEqual([pi.seen.staged, pi.seen.opened.length], [[target.turnJobId], 0]);

  const native = plan('anthropic/claude-sonnet-4-6', true);
  const routine = probe(LANE, native);
  await routine.interceptor(agentOperation, { ...slack, agentName: 'chickpea-routine-execution-v2' }, async () => undefined);
  const modelStep = probe(LANE, native);
  await modelStep.interceptor({ type: 'model', turnId: 'turn-1' }, slack, async () => undefined);
  const unstaged = probe(LANE, undefined);
  await unstaged.interceptor(agentOperation, slack, async () => undefined);
  const bare = createNativeEngineInterceptor({ env: () => LANE, staged: () => { throw new Error('read'); }, open: () => { throw new Error('opened'); } });
  await bare(agentOperation, slack, async () => undefined);
  assert.deepEqual([routine.seen.staged, modelStep.seen.staged, unstaged.seen.opened.length, routine.seen.opened.length], [[], [], 0, 0]);
});

// Defect caught: a native plan's render meeting Flue's unknown-provider error,
// a model step of the turn missing its engine, a second engine opened by a
// nested operation, or a turn left open (its CLI running and its grant live)
// when the agent operation ends or fails.
test('a native plan opens one engine turn around the agent operation and closes it however the operation ends', async () => {
  const native = plan('anthropic/claude-haiku-4-5', true);
  const { interceptor, seen } = probe(LANE, native);
  const answer = await interceptor(agentOperation, slack, async () => {
    const registered = registeredPiProvider(ENGINE)!.getModels().find(({ id }) => id === 'claude-haiku-4-5');
    assert.ok(registered, 'the provider knows the model before the render resolves it');
    assert.equal(seen.turns[0]!.seen.closed, 0);
    await interceptor({ ...agentOperation, operationId: 'nested' }, slack, async () => undefined);
    const reply = await withDeploymentLane(undefined, 'run_native', 'reply',
      () => provider.streamSimple(registered, context, { signal: new AbortController().signal }).result());
    return text(reply);
  });
  assert.equal(answer, 'From the engine.');
  assert.equal(seen.opened.length, 1, 'the nested operation shares the turn');
  assert.deepEqual(seen.opened[0], {
    env: LANE, plan: native, turnJobId: target.turnJobId, instanceId: target.instanceId, submissionId: target.submissionId,
  });
  assert.deepEqual([seen.turns[0]!.seen.steps.length, seen.turns[0]!.seen.closed], [1, 1]);

  const failing = probe(LANE, native);
  await assert.rejects(failing.interceptor(agentOperation, slack, async () => { throw new Error('The render failed.'); }), /render failed/);
  assert.equal(failing.seen.turns[0]!.seen.closed, 1);
});

test('a second tool without a model request leaves one completed zero-usage row and no response id', async () => {
  const tool = { kind: 'tool', name: 'lookup', callId: 'next', args: {} } as const;
  const next = await request('reply', engineTurn(async () => ({ ...tool, afterTool: true })).turn);
  assert.deepEqual([next.message.stopReason, next.message.responseId, next.row.outcome, next.row.providerResponseId, tokens(next.row)],
    ['toolUse', undefined, 'completed', null, [0, 0, 0, 0]]);
  for (const step of [tool, { kind: 'answer', text: 'Unreported.' } as const]) {
    const missing = await request('reply', engineTurn(async () => step).turn);
    assert.deepEqual([missing.message.stopReason, missing.row.outcome], ['error', 'error']);
  }
});

test('Codex registration uses the subscription model limits and a keyless text provider', () => {
  registerNativeEngineModel('codex', 'gpt-5.5');
  const codex = registeredPiProvider('codex')!;
  const selected = codex.getModels().find(m => m.id === 'gpt-5.5')!;
  assert.equal(codex.name, 'Codex');
  assert.deepEqual([selected.name, selected.api, selected.contextWindow, selected.maxTokens, selected.input],
    ['GPT-5.5', 'openai-codex-responses', 272_000, 128_000, ['text']]);
  assert.equal(selected.baseUrl, 'https://native-engine.invalid');
});

test('a plan refusal reaches the occurrence even when the CLI failed and its usage is unknown', async () => {
  const reports: string[] = [];
  const { turn } = engineTurn(async () => { throw new Error('CLI exited'); }, {
    ...finalReport, state: 'unknown', refusal: { v: 1, kind: 'plan_limit' },
  });
  turn.onPlanLimit = async () => { reports.push('plan_limit'); };
  const { message, row } = await request('reply', turn);
  assert.deepEqual(reports, ['plan_limit']);
  assert.equal(message.stopReason, 'error');
  assert.deepEqual(tokens(row), [0, 0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(message), /CLI exited/);
  assert.equal(runFailure(new Error(message.errorMessage), 'model', 'native_engine').cause, 'engine_plan_limit');
});

test('a scheduled engine failure carries the same opaque submission reference as its step', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { turn } = engineTurn(async () => { throw new Error('untrusted'); });
  const scheduled = { ...turn, failureJobId: () => 'job', submissionId: 'private-submission' };
  await request('reply', scheduled);
  assert.equal(warn.mock.calls[0]?.arguments[0].flueSubmissionRef, opaqueId('fluesubmission', scheduled.submissionId));
});

type TypedCause = Exclude<EngineStepCause, 'other' | `engine_link_${string}`>;
const typed = engineStepCauses.filter((word): word is TypedCause => word !== 'other' && !word.startsWith('engine_link_'));
const links = ['capacity', 'busy', 'no_grant', 'expired', 'lost', 'unavailable', 'launch_limit'] as const;
type Covered = typeof typed[number] | `engine_link_${typeof links[number]}` | 'other';
type AllCovered<T extends never> = T;
export type MissingStepFixture = AllCovered<Exclude<EngineStepCause, Covered>>;

for (const [cause, error] of [
  ...typed.map(word => [word, new EngineStepError(word)] as const),
  ...links.map(word => [`engine_link_${word}`, new EngineLinkRefused(word)] as const),
  ['engine_container_gone', new EngineLinkRefused('lost', undefined, 'engine_container_gone')],
  ['claude_startup', new EngineLinkRefused('lost', undefined, 'claude_startup')],
  ['subscription_busy', new SubscriptionBusy()],
  ['web_access_unavailable', new WebAccessUnavailable()],
  ['engine_plan_limit', new SubscriptionPlanLimit()],
  ['other', new TypeError('Slack worker expired.')],
  ['other', Object.assign(new Error('private'), { name: 'private' })],
] as const) test('step and settlement agree on ' + cause, async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const job = 'private job';
  const { turn } = engineTurn(async () => { throw error; }, { ...finalReport, ending: { stop: 'tool_use', blocks: ['tool', 'text'] } });
  const { message } = await request('reply', { ...turn, failureJobId: () => job });
  assert.equal(message.stopReason, 'error');
  assert.doesNotMatch(message.errorMessage!, /private|\d|overloaded|rate.?limit|service.?unavailable|server.?error|network.?error|connection.?(reset|refused|lost|error)|timed? out|timeout|terminated|retryable_interruption/i);
  const ending = { stopReason: 'tool_use', blocks: 'text+tool' };
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[{
    event: 'chickpea.native_engine.step_failed', reason: cause, turnRef: opaqueTurnRef(job), ...ending,
    ...(cause === 'other' && { errorKind: error instanceof TypeError ? 'TypeError' : 'unknown' }),
  }]]);
  const failure = runFailure({ type: 'operation_failed', message: 'Agent turn failed: ' + message.errorMessage }, 'model', 'native_engine');
  assert.equal(failure.cause, cause === 'codex_context' ? 'context_too_long' : cause);
  assert.deepEqual(failure.ending, ending);
});

test('a context refusal survives an unknown usage report without claiming any tokens', async () => {
  for (const error of [new EngineStepError('codex_context'), new EngineLinkRefused('lost', undefined, 'codex_context')]) {
    const { turn } = engineTurn(async () => { throw error; }, { ...finalReport, state: 'unknown' });
    const { message, row } = await request('reply', turn);
    assert.equal(runFailure(new Error(message.errorMessage), 'model', 'native_engine').cause, 'context_too_long');
    assert.deepEqual(tokens(row), [0, 0, 0, 0]);
    assert.equal(row.outcome, 'error');
  }
});

test('stopping a turn produces no step failure', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const job = 'private job';
  const stop = new AbortController();
  const stopped = engineTurn(async () => { stop.abort(); throw new Error('stopped'); });
  await request('reply', { ...stopped.turn, failureJobId: () => job, stopped: () => true }, stop.signal);
  assert.deepEqual(warn.mock.calls, []);
});

test('failed steps log only closed stop reasons and canonical block kinds from either companion', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const job = 'input';
  for (const stop of ['end_turn', 'tool_use', 'max_tokens', 'refusal', 'pause', 'none', 'other', 'private']) {
    const ending = { stop, blocks: ['unknown_tool', 'text', 'thinking', 'tool', 'tool', 'private'] };
    const { turn } = engineTurn(async () => { throw new Error('failed'); }, { ...finalReport, ending } as EngineReport);
    const { row } = await request('reply', { ...turn, failureJobId: () => job });
    assert.deepEqual(tokens(row), [40, 9, 100, 7]);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [{
      event: 'chickpea.native_engine.step_failed', reason: 'other', errorKind: 'Error', turnRef: opaqueTurnRef(job),
      stopReason: stop === 'private' ? 'other' : stop, blocks: 'thinking+text+tool+unknown_tool',
    }]);
  }
});

test('a CLI that exits before its follow-up keeps the last ending without charging the request twice', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const job = 'input';
  let first = true;
  const { turn } = engineTurn(async () => {
    if (!first) throw new EngineStepError('engine_worker_stopped');
    first = false;
    return { kind: 'tool', name: 'cp_rejected_tool', args: {}, callId: 'retry' };
  }, { ...finalReport, ending: { stop: 'end_turn', blocks: ['thinking'] } });
  await withEngineTurn({ ...turn, failureJobId: () => job }, async () => {
    const initial = await request('reply');
    const failed = await request('reply');
    assert.deepEqual(tokens(initial.row), [40, 9, 100, 7]);
    assert.deepEqual(tokens(failed.row), [0, 0, 0, 0]);
    assert.equal(failed.message.stopReason, 'error');
  });
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [{
    event: 'chickpea.native_engine.step_failed', turnRef: opaqueTurnRef(job), reason: 'engine_worker_stopped',
    stopReason: 'end_turn', blocks: 'thinking',
  }]);
});

for (const cause of ['engine_summary_usage', 'engine_summary_blank', 'engine_summary_tool', 'engine_summary_closed'] as const) {
  test('summary completion classifies ' + cause, async () => {
    const { turn } = engineTurn(async () => cause === 'engine_summary_tool'
      ? { kind: 'tool', name: 'secret', callId: 'call', args: {} }
      : { kind: 'answer', text: '  ' }, cause === 'engine_summary_usage' ? undefined : finalReport);
    const summary = { ...turn, stopped: () => cause === 'engine_summary_closed',
      prepareSummary: () => ({ turn: { instructions: 'summarize', message: 'text', reads: [], exactReadHistory: true as const }, finish() {} }) };
    await withEngineTurn(summary, async () => {
      const first = await request('compaction');
      assert.equal(runFailure(new Error(first.message.errorMessage), 'model', 'native_engine').cause, cause);
      const next = await request('compaction');
      assert.equal(runFailure(new Error(next.message.errorMessage), 'model', 'native_engine').cause, 'engine_summary_predecessor');
    });
  });
}

for (const kind of ['renew', 'rejected', 'unknown'] as const) test('unavailable usage distinguishes ' + kind, async () => {
  const { turn } = engineTurn(async () => { throw new Error('private'); }, {
    ...finalReport, state: 'unknown', ...(kind !== 'unknown' && { refusal: { v: 1, kind, id: 'a'.repeat(64) } }),
  });
  const { message, row } = await request('reply', turn);
  assert.deepEqual(tokens(row), [0, 0, 0, 0]);
  assert.equal(runFailure(new Error(message.errorMessage), 'model', 'native_engine').cause,
    kind === 'renew' ? 'engine_credential_renewal' : kind === 'rejected' ? 'engine_credential_rejected' : 'engine_usage_unknown');
});

test('a step with neither an active turn reference nor a submission does not log', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { turn } = engineTurn(async () => { throw new EngineStepError('engine_sequence'); });
  const { message } = await request('reply', turn);
  assert.match(message.errorMessage!, /engine_sequence/);
  assert.equal(warn.mock.calls.length, 0);
  await request('reply', { ...turn, submissionId: 'submission-only' });
  assert.equal(warn.mock.calls.length, 1);
  assert.equal(warn.mock.calls[0]!.arguments[0].flueSubmissionRef, opaqueId('fluesubmission', 'submission-only'));
});
