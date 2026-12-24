import { opaqueId } from '../src/work/admission.ts';
import { claudeSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { setup } from './fixtures/engine-container.ts';
import type { EngineDeps } from '../src/sandbox/native/engine-container.ts';
import type { EngineTrace } from '../src/sandbox/native/engine-timing.ts';

import { fauxAssistantMessage, fauxToolCall, type Message, type UserMessage } from '@earendil-works/pi-ai';

import type { EngineRoute } from '../src/sandbox/native/engine-config.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import {
  authorizeEngineStep, engineStepRefusal, openEngineTurn,
  type EngineAuthority, type EngineStepRefusal,
} from '../src/agents/engine-turn.ts';
import { compileMcpConnections, compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { decideEngineAuthority } from '../src/config/engine-authority.ts';
import { HistoryOverflow, type CompletedSlackTool } from '../src/agents/slack-harness.ts';
import type { CustomAgentConfig, McpConnectionConfig, ResolvedAssignment } from '../src/config/types.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import type { EngineLinkCall, EngineLinkResult, EngineTurnRef } from '../src/sandbox/native/engine-contract.ts';
import { engineHost, type EngineHost } from '../src/sandbox/native/engine-host.ts';
import type { LinkProgress, LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { promptMemoryText } from '../src/slack/web-client-context.ts';

const AGENT = 'agent_sprout';
const OWNER = 'membership_owner';
const MEMBER = 'membership_member';
const MODEL = 'anthropic/claude-sonnet-4-6';
const TURN = 'msg:C_ENGINE:100.000001';
const INSTANCE = 'instance_engine';
const SUBMISSION = 'submission_engine';
const ROUTE: EngineRoute = { engine: 'claude-code' };
const READ = 'mcp__connection_orders__lookup_order';

const orders: McpConnectionConfig = {
  id: 'connection_orders', displayName: 'Orders', url: 'https://203.0.114.10/mcp', transport: 'streamable-http',
  authMode: 'none', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: 'Orders is connected.',
  discoveredTools: [{ name: 'lookup_order' }, { name: 'refund_order' }],
  toolPolicies: { lookup_order: { effect: 'read' }, refund_order: { effect: 'write' } },
  allowedTools: ['lookup_order', 'refund_order'],
};
function plan(change: Partial<RuntimePlanV2> = {}, actorMembershipId: string | null = OWNER): RuntimePlanV2 {
  const agent: CustomAgentConfig = {
    id: AGENT, kind: 'user', revision: 7, name: 'Sprout', instructions: 'Answer.', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
  const assignment: ResolvedAssignment = { workspaceId: 'T_ENGINE', channelId: 'C_ENGINE', agentId: AGENT, model: MODEL, agent };
  const turn: NormalizedSlackTurn = {
    workspaceId: 'T_ENGINE', channelId: 'C_ENGINE', eventId: 'Ev_ENGINE', text: 'Where is order 43?', userId: 'U_OWNER',
    ...(actorMembershipId ? { actorMembershipId } : {}), messageTs: '100.000001', threadTs: '100.000001',
    source: 'app_mention', contextMode: 'thread', channelType: 'channel',
  };
  return {
    ...compileRuntimePlanV2({ turn, assignment, instructions: 'Answer.', memoryEpoch: 4, ...engineRuntimeModel(ROUTE, MODEL) }),
    mcpConnections: compileMcpConnections([orders]),
    ...change,
  };
}

interface TestAuthority extends Pick<EngineAuthority, 'staged' | 'route'> {
  liveTurnJobId(instanceId: string, submissionId: string): Promise<string | undefined>;
  agent(agentId: string): Promise<Pick<CustomAgentConfig, 'enabled' | 'lifecycle' | 'revision'>>;
  activeMember(workspaceId: string, membershipId: string): Promise<boolean>;
}

function authority(change: Partial<TestAuthority> = {}, staged: RuntimePlanV2 = plan()) {
  const reads: string[] = [];
  const base: TestAuthority = {
    staged: () => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION, runtimePlan: staged }),
    route: () => ROUTE,
    liveTurnJobId: async () => TURN,
    agent: async () => ({ enabled: true, lifecycle: 'active', revision: 7 }),
    activeMember: async () => true,
  };
  const merged = { ...base, ...change };
  const counted: EngineAuthority = {
    staged(id) { reads.push('staged'); return merged.staged(id); },
    route(id, model) { reads.push('route'); return merged.route(id, model); },
    async check(request) {
      reads.push('check');
      const { workspaceId, agentId, actorMembershipId } = request;
      return decideEngineAuthority(request, {
        liveTurnJobId: await merged.liveTurnJobId(request.instanceId, request.submissionId),
        agent: await merged.agent(agentId),
        activeMember: !actorMembershipId || await merged.activeMember(workspaceId, actorMembershipId),
      });
    },
  };
  return { authority: counted, reads };
}

const context = <T>(given: T) => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION, authority: given });

async function warnings<T>(run: () => Promise<T>): Promise<{ result: T; warned: unknown[][] }> {
  const warned: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args); };
  try {
    return { result: await run(), warned };
  } finally {
    console.warn = original;
  }
}

// Defect caught: a step authorized after any one of the table's facts stopped
// holding. Each row changes one fact and names the refusal it must produce, so
// a row that is skipped, or answered by another row's check, fails here.
test('a step is authorized only while every row of the table holds, and each row refuses by its own name', async () => {
  const edited = authority({ agent: async () => ({ enabled: true, lifecycle: 'active', revision: 8 }) });
  assert.equal(await engineStepRefusal(context(edited.authority)), undefined);
  const passing = authority();
  assert.equal(await engineStepRefusal(context(passing.authority)), undefined);
  assert.equal((await warnings(() => authorizeEngineStep(context(passing.authority)))).result, true);

  const { runtimeModelRoute: _route, ...piPlan } = plan();
  const rows: Array<[string, EngineStepRefusal, Partial<TestAuthority>, RuntimePlanV2?]> = [
    ['no staged input', 'not_staged', { staged: () => undefined }],
    ['staged for another submission', 'not_staged',
      { staged: () => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: 'submission_other', runtimePlan: plan() }) }],
    ['staged for another instance', 'not_staged',
      { staged: () => ({ turnJobId: TURN, instanceId: 'instance_other', submissionId: SUBMISSION, runtimePlan: plan() }) }],
    ['the variable no longer names the Agent', 'route_changed', { route: () => undefined }],
    ['a plan that froze no engine', 'route_changed', {}, piPlan],
    ['the turn ended', 'turn_ended', { liveTurnJobId: async () => undefined }],
    ['the submission answers another turn', 'turn_ended', { liveTurnJobId: async () => 'msg:C_ENGINE:200.000001' }],
    ['the Agent is disabled', 'agent_changed', { agent: async () => ({ enabled: false, lifecycle: 'active', revision: 7 }) }],
    ['the Agent is archived', 'agent_changed', { agent: async () => ({ enabled: true, lifecycle: 'archived', revision: 7 }) }],
    ['the requester left', 'member_inactive', { activeMember: async () => false }],
  ];
  for (const [label, refusal, change, staged] of rows) {
    const { authority: failing } = authority(change, staged);
    assert.equal(await engineStepRefusal(context(failing)), refusal, label);
    const { result, warned } = await warnings(() => authorizeEngineStep(context(failing)));
    assert.equal(result, false, label);
    assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.step_refused', refusal }]], label);
  }
});

test('a teammate must pass the same live authority check as the creator', async () => {
  const { authority: allowed, reads } = authority({}, plan({}, MEMBER));
  assert.equal(await engineStepRefusal(context(allowed)), undefined);
  assert.deepEqual(reads, ['staged', 'route', 'check']);
});

const system: Extract<Message, { role: 'system' }> = {
  role: 'system', timestamp: 0, content: 'Answer in Slack.',
  toolsAdded: [{ name: READ, description: 'Look up an order', parameters: { type: 'object' } }],
};
function request(body: string): UserMessage {
  const envelope = serializeCurrentRequestEnvelope(body, false, 'U_OWNER', '100.000001', { schemaVersion: 2 });
  return {
    role: 'user', timestamp: 0,
    content: `<slack_message type="slack.message" turnJobId="${TURN}" slackUserId="U_OWNER" messageTs="100.000001">\n${body}\n${envelope}\n</slack_message>`,
  };
}

/** An engine host whose link answers each command from `progress`, recording what it was asked. */
function fakeHost(progress: LinkProgress[], stop: () => LinkProgress = () => ({ kind: 'stopped' })) {
  const seen = { opened: [] as EngineTurnRef[], sent: [] as LinkRequest['command']['kind'][], released: 0 };
  const starts: Extract<LinkRequest['command'], { kind: 'start' }>[] = [];
  const restores: (readonly CompletedSlackTool[])[] = [];
  const host: EngineHost = {
    async prepare() { throw new Error(); },
    open(turn, expiresAt) {
      seen.opened.push(turn);
      const job = {
        hostId: 'engine_host', harness: 'claude-code', model: MODEL, fundingId: 'member_owner',
        instanceId: turn.instanceId, submissionId: randomUUID(), generation: 1, expiresAt: expiresAt ?? Date.now() + 30_000,
      };
      return {
        job, firstPermit: true,
        restore(completed) { restores.push(completed); },
        async exchange({ command }) {
          if (command.kind === 'start') starts.push(command);
          seen.sent.push(command.kind);
          if (command.kind === 'stop') return { job, progress: stop() };
          if (command.kind === 'erase') return { job, progress: { kind: 'erased' } };
          return { job, progress: progress.shift() ?? { kind: 'running' } };
        },
      };
    },
    takeReport: () => undefined,
    async release() {
      seen.released += 1;
      return true;
    },
  };
  return { host, seen, starts, restores };
}

function open(given: { authority: EngineAuthority; host: EngineHost; plan?: RuntimePlanV2 }) {
  return openEngineTurn({
    env: undefined, plan: given.plan ?? plan(), turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION,
    host: given.host, authority: { ...given.authority, async check(request) {
      const decision = await given.authority.check(request);
      return given.host.authorizeSource && decision === 'allowed' ? { kind: 'workspace', source: claudeSource } : decision;
    } },
  });
}

const signal = new AbortController().signal;

test('a conversational Slack requester gets a step check, a missing deployment launches nothing', async () => {
  async function refused(label: string, staged: RuntimePlanV2, change: Partial<TestAuthority>, refusal: string) {
    const { host, seen } = fakeHost([]);
    const turn = open({ authority: authority(change, staged).authority, host, plan: staged });
    const { warned } = await warnings(() =>
      assert.rejects(turn.harness.step([system, request('Where is order 43?')], signal), { reason: 'engine_launch_refused' }, label));
    assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.launch_refused', refusal }]], label);
    await turn.close();
    assert.deepEqual({ ...seen, released: 0 }, { opened: [], sent: [], released: 0 }, label);
  }
  assert.equal(await engineStepRefusal(context(authority({}, plan({}, null)).authority)), undefined);
  await refused('the variable no longer names the Agent', plan(), { route: () => undefined }, 'route_changed');
});

test('the owner\'s turn waits for the first authorized step, offers the mounted tools and refuses a mid-turn message', async () => {
  const { host, seen, starts } = fakeHost([
    { kind: 'running' }, { kind: 'running' },
    { kind: 'read', seq: 2, name: READ, args: { order: '43' }, callId: 'toolu_1' },
    { kind: 'answer', text: 'Unwanted launch.' },
  ]);
  const turn = open({ authority: authority().authority, host });
  assert.deepEqual(seen.opened, [], 'before any step');
  const names = [READ, 'mcp__connection_orders__refund_order', 'stream_answer', 'mcp__orders__' + 'x'.repeat(49), 'cp_test'];
  const messages = [mounted(...names), request('Where is order 43?')];
  assert.deepEqual(await turn.harness.step(messages, signal), { kind: 'tool', name: READ, callId: 'toolu_1', args: { order: '43' } });
  assert.deepEqual(starts[0]!.turn.reads.map(({ name }) => name), [...names.slice(0, -1), 'cp_4_cp_test']);
  assert.deepEqual(seen.opened, [{
    turnJobId: TURN, instanceId: INSTANCE, flueSubmissionId: SUBMISSION, agentId: AGENT,
    apiModel: 'claude-sonnet-4-6',
  }]);
  assert.deepEqual(seen.sent, ['start', 'poll', 'poll']);

  // A message folded into the turn asks the harness for a fresh launch.
  const { warned } = await warnings(() =>
    assert.rejects(turn.harness.step([...messages, request('And order 44?')], signal), { reason: 'engine_launch_refused' }));
  assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.launch_refused', refusal: 'relaunch' }]]);
  assert.equal(seen.opened.length, 1, 'no second launch');
  await turn.close();
  assert.equal(seen.released, 1);
});

// Defect caught: a cleanup that cannot be confirmed throwing out of the turn's
// end, where it would replace an answer Flue already holds with a failure, or
// leaving the grant open.
test('closing a turn whose engine does not confirm its stop still ends the grant and never throws', async () => {
  const { host, seen } = fakeHost([{ kind: 'running' }], () => { throw new Error('The link is lost.'); });
  const turn = open({ authority: authority().authority, host });
  const stopped = new AbortController();
  const step = turn.harness.step([system, request('Where is order 43?')], stopped.signal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  stopped.abort(new Error('Stopped.'));
  await assert.rejects(step);
  const { warned } = await warnings(() => turn.close());
  assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.cleanup_unconfirmed' }]]);
  assert.equal(seen.sent.at(-1), 'stop');
  assert.equal(seen.released, 1);
});

// Defect caught: a Slack turn that never ends because the Sandbox keeps the
// release call open, an unconfirmed release that leaves no trace, or a close
// whose log cannot say which part took the time.
test('close returns at the cleanup deadline when the Sandbox never answers the release, and logs how long each part took', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const ref: EngineTurnRef = {
    turnJobId: TURN, instanceId: INSTANCE, flueSubmissionId: SUBMISSION, agentId: AGENT, apiModel: 'claude-sonnet-4-6',
  };
  /** A turn over the real host whose one launch is still to be released. */
  function launched(release: () => Promise<EngineLinkResult>) {
    const sandbox = { engineLink: async (call: EngineLinkCall): Promise<EngineLinkResult> => call.op === 'release' ? release() : { ok: true } };
    const host = engineHost(undefined, TURN, { sandbox });
    const turn = open({ authority: authority().authority, host });
    host.open(ref);
    return turn;
  }
  const warned = t.mock.method(console, 'warn', () => {});
  const logged = t.mock.method(console, 'log', () => {});
  const lines = (spy: typeof warned) => spy.mock.calls.map((call) => call.arguments);

  let returned = false;
  void launched(() => new Promise(() => {})).close().then(() => { returned = true; });
  await settle();
  t.mock.timers.tick(5_999);
  await settle();
  assert.equal(returned, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(returned, true, 'close returned at the deadline');
  assert.deepEqual(lines(warned), [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.cleanup_unconfirmed' }]]);
  assert.deepEqual(lines(logged), [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.closed', sessionMs: 0, releaseMs: 6_000, released: false }]]);

  warned.mock.resetCalls();
  logged.mock.resetCalls();
  const closing = launched(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250))).close();
  await settle();
  t.mock.timers.tick(250);
  await closing;
  assert.deepEqual(lines(warned), []);
  assert.deepEqual(lines(logged), [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.closed', sessionMs: 0, releaseMs: 250, released: true }]]);
});

function mounted(...names: string[]): Message {
  return { ...system, toolsAdded: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })) };
}

function finish(messages: Message[], name: string, id: string, args: Record<string, string | number>, text: string) {
  messages.push(fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' }),
    { role: 'toolResult', toolName: name, toolCallId: id, content: [{ type: 'text', text }], isError: false, timestamp: 0 });
}

function historyTurn(host: EngineHost, access = authority().authority) {
  return openEngineTurn({ env: undefined, plan: plan(), turnJobId: TURN, instanceId: INSTANCE,
    submissionId: SUBMISSION, host, authority: access, shadow: { reason: 'thread_history' } });
}

test('an answered history turn refuses a reply relaunch for a folded message', async () => {
  const { host, seen } = fakeHost([{ kind: 'answer', text: 'Done.' }, { kind: 'answer', text: 'Unexpected.' }]);
  const turn = historyTurn(host);
  const messages = [system, request('First')];
  assert.deepEqual(await turn.harness.step(messages, signal), { kind: 'answer', text: 'Done.' });
  const { warned } = await warnings(() => assert.rejects(
    turn.harness.step([...messages, fauxAssistantMessage('Done.'), request('And another?')], signal), { reason: 'engine_launch_refused' }));
  assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.launch_refused', refusal: 'relaunch' }]]);
  assert.equal(seen.opened.length, 1);
  await turn.close();
});

test('a rebuilt reply cannot bypass an incomplete summary plan', async () => {
  const { host, seen } = fakeHost([{ kind: 'answer', text: 'Unexpected.' }]);
  const turn = historyTurn(host);
  const old = (body: string) => ({ ...request(body), content: String(request(body).content).replace(TURN, 'earlier') });
  const history: Message[] = [system, old('Look it up')];
  finish(history, READ, 'old', {}, '<'.repeat(600_000));
  const tail = [old('w'.repeat(33_000)), fauxAssistantMessage('Tuesday.'), request('Current question')];
  await assert.rejects(turn.harness.step([...history, ...tail], signal), HistoryOverflow);
  await assert.rejects(turn.harness.step([system, ...tail], signal), { reason: 'engine_summary_incomplete' });
  assert.deepEqual(seen.opened, []);
  await turn.close();
});

const summary = { instructions: 'Summarize.', message: 'Earlier work.', reads: [], exactReadHistory: true as const };

test('losing authority between summary start and permit prevents even the claim', async () => {
  let live = true;
  const access = authority({ async liveTurnJobId() {
    if (!live) return undefined;
    live = false;
    return TURN;
  } });
  const { host, seen } = fakeHost([{ kind: 'answer', text: 'Unexpected.' }]);
  const turn = historyTurn(host, access.authority);
  await assert.rejects(turn.harness.step([], signal, undefined, summary), { reason: 'engine_access_ended' });
  assert.ok(!seen.sent.includes('start'));
  await turn.close();
});

for (const next of ['prefix', 'reply']) {
  test('an expired summary deadline prevents opening the ' + next + ' link', async t => {
    const { host, seen } = fakeHost([{ kind: 'answer', text: 'Checkpoint.' }]);
    const turn = historyTurn(host);
    assert.deepEqual(await turn.harness.step([], signal, undefined, summary), { kind: 'answer', text: 'Checkpoint.' });
    const late = Date.now() + 31_000;
    t.mock.method(Date, 'now', () => late);
    await assert.rejects(next === 'prefix' ? turn.harness.step([], signal, undefined, summary) :
      turn.harness.step([system, request('Current question')], signal), { reason: 'engine_session_ended' });
    assert.equal(seen.opened.length, 1);
    await turn.close();
  });
}

test('a memory replacement preserves earlier calls through a fourth launch', async () => {
  const inspect = 'inspect_memory';
  const save = 'update_agent_memory';
  const before = { agentId: AGENT, revision: 3, body: 'Blue calendar.' };
  const saved = { agentId: AGENT, revision: 4, body: 'Orange calendar.' };
  const readArgs = { agentId: AGENT };
  const saveArgs = { body: saved.body, expectedRevision: before.revision };
  const block = promptMemoryText(agentMemoryPromptBlock(before.body)!).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const messages = [mounted(READ, inspect, save), request(block)];
  const events: LinkProgress[] = [];
  const { host, seen, restores } = fakeHost(events);
  const turn = open({ authority: authority().authority, host });
  const output = (result: unknown) => JSON.stringify(JSON.stringify({ ok: true, result }));
  for (let i = 1; i <= 4; i++) {
    events.push({ kind: 'read', seq: 2, name: inspect, args: readArgs, callId: 'read' + i });
    assert.equal((await turn.harness.step(messages, signal)).kind, 'tool');
    assert.equal(seen.opened.length, i);
    if (i > 1) {
      const calls = restores.at(-1)!;
      assert.deepEqual(calls.map(({ callId }) => callId), Array.from({ length: i - 1 }, (_, j) => ['read' + (j + 1), 'save' + (j + 1)]).flat());
      for (const call of calls.slice(0, -1)) {
        assert.deepEqual(call.args, {});
        assert.match(call.output, /must not be repeated/);
      }
      assert.deepEqual(calls.at(-1), { name: save, callId: 'save' + (i - 1), args: saveArgs,
        output: JSON.stringify({ operationId: 'save', revision: 4 }) });
    }
    finish(messages, inspect, 'read' + i, readArgs, output(before));
    events.push({ kind: 'model', seq: 3 }, { kind: 'read', seq: 4, name: save, args: saveArgs, callId: 'save' + i });
    await turn.harness.step(messages, signal);
    finish(messages, save, 'save' + i, saveArgs, output({
      operationId: 'save', status: 'completed', outcomes: [{ operationKind: save, disposition: 'applied',
        changed: [{ kind: 'memory', id: AGENT, revision: 4 }] }],
    }));
  }
  assert.equal(seen.opened.length, 4);
  await turn.close();
  assert.deepEqual(seen.sent, Array(4).fill(['start', 'result', 'permit', 'stop', 'erase']).flat());
});

test('Claude uses the frozen effort or Flue default and the catalog output budget', async () => {
  for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    const staged = plan(effort ? { effort } : {});
    const { host, starts } = fakeHost([{ kind: 'answer', text: 'done' }]);
    const turn = open({ authority: authority({}, staged).authority, host, plan: staged });
    await turn.harness.step([mounted(READ), request('Order?')], signal);
    const launch = starts[0]!.turn;
    assert.equal(launch.effort, effort === 'xhigh' ? 'high' : effort ?? 'medium');
    assert.equal(launch.maxOutputTokens, 128_000);
    await turn.close();
  }
});

test('the file check starts after erase with the mounted tools and the completed write', async () => {
  const { host, seen, starts, restores } = fakeHost([
    { kind: 'read', seq: 2, name: 'write', args: {}, callId: 'file' },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Draft' },
    { kind: 'answer', text: 'Checked' },
  ]);
  const turn = open({ authority: authority().authority, host });
  const messages = [mounted('write', 'glob', READ), request('Send it.')];
  await turn.harness.step(messages, signal);
  finish(messages, 'write', 'file', {}, 'Written.');
  await turn.harness.step(messages, signal);
  assert.equal(seen.sent.at(-1), 'erase', 'the draft is already erased before the repair arrives');
  assert.equal(seen.released, 0, 'the erased reservation can still refresh');
  const envelope = serializeCurrentRequestEnvelope('Send it.', false, 'U_OWNER', '100.000001', { schemaVersion: 2 });
  messages.push(fauxAssistantMessage('Draft'), {
    role: 'user', timestamp: 0,
    content: `<slack_file_delivery_check type="slack.file_delivery_check" turnJobId="${TURN}" workspaceId="T_ENGINE" channelId="C_ENGINE" boundThreadTs="100.000001" originalType="slack.message" slackUserId="U_OWNER" messageTs="100.000001">\nCheck.\n${envelope}\n</slack_file_delivery_check>`,
  });
  await memoryToolPolicyInterceptor(
    { type: 'agent', operationId: 'export', operationKind: 'prompt' },
    { agentName: 'chickpea-slack-v2', submissionId: SUBMISSION }, async () => {
      bindCurrentRequestConversation({ workspaceId: 'T_ENGINE', channelId: 'C_ENGINE', threadTs: '100.000001' });
      assert.deepEqual(await turn.harness.step(messages, signal), { kind: 'answer', text: 'Checked' });
    },
  );
  assert.equal(seen.released, 1, 'the checked answer already closed the reservation');
  await turn.close();
  assert.deepEqual(seen.sent, ['start', 'result', 'permit', 'erase', 'start', 'erase']);
  assert.deepEqual(starts[1]!.turn.reads.map(({ name }) => name), ['write', 'glob', READ]);
  assert.equal(starts[1]!.turn.effort, 'medium');
  assert.equal(starts[1]!.turn.message, starts[0]!.turn.message);
  assert.deepEqual(restores, [[{ name: 'write', callId: 'file', args: {}, output: 'Written.' }]]);
});

test('a tool change or a large result cannot replace the engine when the link lacks support', async () => {
  for (const change of ['tools', 'result']) {
    const { host, seen } = fakeHost([
      { kind: 'read', seq: 2, name: READ, args: {}, callId: 'call' },
      { kind: 'answer', text: 'Unwanted launch.' },
    ]);
    const turn = open({ authority: authority().authority, host });
    const messages: Message[] = [system, request('Lookup')];
    await turn.harness.step(messages, signal);
    finish(messages, READ, 'call', {}, change === 'result' ? 'x'.repeat(32_001) : 'Found.');
    if (change === 'tools') messages.push(mounted('extra'));
    const { warned } = await warnings(() => assert.rejects(turn.harness.step(messages, signal), { reason: 'engine_launch_refused' }));
    assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', SUBMISSION), event: 'chickpea.native_engine.launch_refused', refusal: 'relaunch' }]]);
    assert.equal(seen.opened.length, 1);
    await turn.close();
  }
});

// Real host, grant, daemon and store. The fixture CLI calls the first tool
// between two permits. Stand in for the intercepted POST on each permit.
async function answering(t: TestContext, loseErase = false) {
  const fixture = setup(t);
  const { container, deps, egress, grant, link } = fixture;
  const tasks: Promise<void>[] = [];
  const engine: EngineDeps = deps;
  engine.defer = task => { tasks.push(task()); };
  const traces: EngineTrace[] = [];
  t.mock.method(console, 'info', (trace: EngineTrace) => traces.push(trace));
  const report = (seq: number) => ({
    seq, responseId: 'msg_' + seq, state: 'final' as const,
    usage: { input: 10, output: seq, cacheRead: 0, cacheWrite: 0 },
  });
  const spend = () => egress({ op: 'spend', placeholder: container.launches[0]!.placeholder, model: MODEL.slice('anthropic/'.length) });
  container.state.beforeFetch = async body => {
    const wire = JSON.parse(body);
    const command = wire.kind === 'claim' ? { kind: 'permit', seq: wire.firstPermit } : wire.request?.command;
    if (command?.kind !== 'permit') return;
    const { seq } = command;
    assert.deepEqual(await spend(), { allow: true, seq });
    assert.deepEqual(await egress({ op: 'report', placeholder: grant()!.placeholder, report: report(seq) }), { allow: true, seq });
  };
  const calls: string[] = [];
  const releases: EngineLinkResult[] = [];
  const host = engineHost(undefined, TURN, { sandbox: { async engineLink(call) {
    calls.push(call.op === 'exchange' ? call.request.command.kind : call.op);
    const result = await link(call);
    if (loseErase && result.ok && result.released) {
      loseErase = false;
      fixture.restart();
      throw new Error('Lost terminal reply');
    }
    if (call.op === 'release') releases.push(result);
    return result;
  } } });
  const turn = open({ authority: authority().authority, host });
  const messages = [system, request('Order?')];
  const tool = await turn.harness.step(messages, signal);
  assert.equal(tool.kind, 'tool');
  assert.deepEqual(turn.takeReport(), report(1));
  finish(messages, READ, 'toolu_1', { order: '43' }, 'shipped');
  const stop = new AbortController();
  const answer = () => turn.harness.step(messages, stop.signal);
  return { ...fixture, calls, releases, engine, turn, answer, stop, tasks, traces, spend, last: report(3) };
}

test('Flue receives the answer and last usage while destroy is blocked, with the same turn still fenced', { timeout: 3000 }, async t => {
  const { container, answer, turn, stop, tasks, traces, deps, storage, spend, link, last } = await answering(t);
  const blocked = Promise.withResolvers<void>();
  const destroying = Promise.withResolvers<void>();
  const destroy = container.api.destroy;
  container.api.destroy = async () => { destroying.resolve(); await blocked.promise; await destroy(); };
  assert.deepEqual(await answer(), { kind: 'answer', text: 'Order 43: shipped' });
  assert.deepEqual(turn.takeReport(), last);
  assert.equal(turn.takeReport(), undefined);
  assert.equal((await deps.store.read()).phase, 'closing');
  assert.ok(storage.synced && storage.alarm);
  stop.abort(); // Stop after delivery must leave the existing cleanup in charge.
  await turn.close();
  assert.equal(tasks.length, 1);
  await destroying.promise;
  assert.equal(traces.filter(trace => trace.process === 'main').length, 1);
  assert.equal(container.api.running, true);
  assert.deepEqual(await spend(), { allow: false });
  const next = engineHost(undefined, TURN, { sandbox: { engineLink: link } });
  const other = open({ authority: authority().authority, host: next });
  await assert.rejects(other.harness.step([system, request('Next?')], signal), { reason: 'busy' });
  await other.close();
  assert.equal(container.calls.started.length, 1);
  const main = traces.find(trace => trace.process === 'main')!;
  const end = main.spans.find(span => span.phase === 'answer_to_flue')!;
  assert.ok(end.endMs >= main.spans.find(span => span.phase === 'erase')!.endMs);
  blocked.resolve();
  await Promise.all(tasks);
  assert.equal((await deps.store.read()).phase, 'retired');
  assert.ok(traces.some(trace => trace.launchRef === main.launchRef && trace.process === 'companion' &&
    trace.spans.some(span => span.phase === 'destroy' && span.outcome === 'ok')));
});

test('eviction after the answer leaves the alarm alone to retry until inspection proves absence', { timeout: 3000 }, async t => {
  const { answer, turn, engine, restart, alarm, storage, clock, container, deps, last } = await answering(t);
  engine.defer = () => {}; // Lose all in-memory work, including the initial attempt.
  const syncing = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    if ((await deps.store.read()).phase === 'closing') { syncing.resolve(); await commit.promise; }
    await sync();
  };
  let delivered = false;
  const result = answer().then(step => { delivered = true; return step; });
  await syncing.promise;
  assert.equal(delivered, false);
  assert.equal(storage.alarm, clock.now + 5000);
  commit.resolve();
  assert.equal((await result).kind, 'answer');
  assert.ok(storage.synced);
  restart();
  assert.deepEqual(turn.takeReport(), last);
  await turn.close();
  assert.equal(container.calls.killed, 0);
  const inspect = container.api.inspect;
  const lingering = await inspect();
  assert.ok(lingering);
  container.api.inspect = async () => lingering;
  clock.now = storage.alarm!;
  await alarm();
  assert.equal(container.calls.killed, 1);
  assert.equal((await deps.store.read()).phase, 'closing');
  assert.equal(storage.alarm, clock.now + 5000);
  container.api.inspect = inspect;
  clock.now = storage.alarm!;
  await alarm();
  assert.equal((await deps.store.read()).phase, 'retired');
  assert.ok(storage.alarm);
  clock.now = storage.alarm;
  await alarm();
  assert.equal(storage.alarm, null);
});

test('a silent daemon gets 2500 ms of the 6000 ms caller deadline', async t => {
  const { answer, turn, container } = await answering(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const caller = t.mock.method(globalThis, 'setTimeout');
  const daemon = t.mock.method(AbortSignal, 'timeout');
  const before = container.state.beforeFetch!;
  let deadlines: (number | undefined)[] | undefined;
  container.state.beforeFetch = async body => {
    await before(body);
    if (JSON.parse(body).request?.command.kind !== 'erase') return;
    deadlines = [daemon.mock.calls.at(-1)!.arguments[0], caller.mock.calls.at(-1)!.arguments[1]];
    throw new Error('Lost daemon.');
  };
  assert.equal((await answer()).kind, 'answer');
  await turn.close();
  assert.deepEqual(deadlines, [2500, 6000]);
});

test('platform destruction confirms a lost daemon erase and preserves the answer and last report', async t => {
  const { answer, turn, container, last, spend } = await answering(t);
  const before = container.state.beforeFetch!;
  container.state.beforeFetch = async body => {
    await before(body);
    if (JSON.parse(body).request?.command.kind === 'erase') throw new Error('Lost daemon.');
  };
  assert.deepEqual(await answer(), { kind: 'answer', text: 'Order 43: shipped' });
  assert.deepEqual(turn.takeReport(), last);
  await turn.close();
  assert.deepEqual(await spend(), { allow: false });
  assert.equal(container.calls.killed, 1);
});

for (const phase of ['erase', 'closing'] as const) {
  test('Stop during ' + phase + ' suppresses the answer and completes cleanup', async t => {
    const { answer, stop, turn, tasks, storage, deps, container, spend, last } = await answering(t);
    const before = container.state.beforeFetch!;
    container.state.beforeFetch = async body => {
      await before(body);
      if (phase === 'erase' && JSON.parse(body).request?.command.kind === 'erase') stop.abort(new Error('Stopped.'));
    };
    const sync = storage.sync.bind(storage);
    storage.sync = async () => {
      await sync();
      if (phase === 'closing' && (await deps.store.read()).phase === 'closing') stop.abort(new Error('Stopped.'));
    };
    await assert.rejects(answer(), /Stopped/);
    assert.deepEqual(turn.takeReport(), last);
    await turn.close();
    await Promise.all(tasks);
    assert.equal(container.calls.killed, 1);
    assert.deepEqual(await spend(), { allow: false });
    assert.equal((await deps.store.read()).phase, 'retired');
  });
}

test('failed revocation withholds a final answer or fails operation close for an unrepaired draft', async () => {
  for (const name of ['lookup', 'write']) {
    const { host, seen } = fakeHost([
      { kind: 'read', seq: 2, name, args: {}, callId: 'call' },
      { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Draft' },
    ]);
    host.release = async () => false;
    const turn = open({ authority: authority().authority, host });
    const messages = [mounted(name), request('Send it.')];
    await turn.harness.step(messages, signal);
    finish(messages, name, 'call', {}, 'Done.');
    const result = turn.harness.step(messages, signal);
    if (name === 'write') {
      assert.equal((await result).kind, 'answer');
      await assert.rejects(turn.close(), { reason: 'engine_revocation_unconfirmed' });
    } else {
      await assert.rejects(result, { reason: 'engine_revocation_unconfirmed' });
      await turn.close();
    }
    assert.deepEqual(seen.sent, ['start', 'result', 'permit', 'erase']);
  }
});

test('loss of authority between start and the first permit sends no claim or private projection', async () => {
  const { host, seen } = fakeHost([]);
  const live = authority().authority;
  let checks = 0;
  live.check = async () => ++checks === 1 ? 'allowed' : 'turn_ended';
  const turn = open({ host, authority: live });
  await assert.rejects(turn.harness.step([system, request('Order?')], signal), { reason: 'engine_access_ended' });
  assert.equal(checks, 2);
  assert.deepEqual(seen.sent, []);
  await turn.close();
});

test('withdrawal during cold proof refuses permit one before any input', async t => {
  const f = setup(t);
  const live = authority().authority;
  const host = engineHost(undefined, TURN, { sandbox: { engineLink: f.link } });
  const turn = open({ host, authority: live });
  let verified = false;
  f.container.state.verify = async () => { verified = true; };
  const checks: boolean[] = [];
  live.check = async () => {
    checks.push(verified);
    return verified ? 'member_inactive' : 'allowed';
  };
  await assert.rejects(turn.harness.step([system, request('Lookup')], signal), { reason: 'engine_access_ended' });
  assert.deepEqual(checks, [false, false, true]);
  assert.equal(f.grant()!.permittedSeq, 0);
  assert.deepEqual(f.container.inputs, []);
  assert.equal(f.container.calls.posted.some(m => m.kind === 'claim'), false);
  await turn.close();
});

test('a recorded Stop during revocation suppresses the answer before local abort arrives', async () => {
  const { host } = fakeHost([{ kind: 'answer', text: 'Do not deliver' }]);
  const live = authority().authority;
  let stopped = false;
  host.release = async () => { stopped = true; return true; };
  live.check = async () => stopped ? 'turn_ended' : 'allowed';
  const turn = open({ host, authority: live });
  await assert.rejects(turn.harness.step([system, request('Lookup')], signal), { reason: 'engine_access_ended' });
  assert.ok(stopped);
  await turn.close();
});

test('a vanished native route still discards its unopened prediction', async () => {
  const { host } = fakeHost([]);
  const releases: Parameters<EngineHost['release']>[0][] = [];
  host.release = async target => { releases.push(target); return true; };
  const turn = open({ host, authority: authority({ route: () => undefined }).authority });
  await assert.rejects(turn.harness.step([system, request('Lookup')], signal), { reason: 'engine_launch_refused' });
  await turn.close();
  assert.equal(releases[0]?.unclaimedOnly, true);
  assert.equal(releases[0]?.turn.turnJobId, TURN);
});

test('a native answer checks authority during erase, then again after revocation', async () => {
  const { host, seen } = fakeHost([{ kind: 'answer', text: 'Done' }]);
  const live = authority().authority;
  const checking = Promise.withResolvers<void>();
  const decision = Promise.withResolvers<void>();
  let checks = 0;
  live.check = async () => {
    if (++checks === 3) { checking.resolve(); await decision.promise; }
    if (checks === 4) assert.equal(seen.released, 1);
    return 'allowed';
  };
  const turn = open({ host, authority: live });
  const step = turn.harness.step([system, request('Answer')], signal);
  await checking.promise;
  await new Promise(resolve => setImmediate(resolve));
  const during = [...seen.sent];
  decision.resolve();
  await step;
  await turn.close();
  assert.equal(checks, 4);
  assert.deepEqual(during, ['start', 'erase']);
});

test('a lost terminal erase reply resumes from the exact receipt after companion eviction', async t => {
  const { answer, turn, tasks, calls, releases, deps } = await answering(t, true);
  assert.deepEqual(await answer(), { kind: 'answer', text: 'Order 43: shipped' });
  await turn.close();
  await Promise.all(tasks);
  assert.equal((await deps.store.read()).phase, 'retired');
  assert.deepEqual(releases, []);
  assert.deepEqual(calls.filter(kind => kind !== 'poll'), ['claim', 'permit', 'result', 'permit', 'erase', 'erase']);
});

test('a final erase closes the grant with one durable write and one round trip', async t => {
  const { answer, turn, storage, container, traces, engine, deps, last } = await answering(t);
  engine.defer = () => {};
  let before = 0;
  const prior = container.state.beforeFetch!;
  container.state.beforeFetch = async body => {
    await prior(body);
    if (JSON.parse(body).request?.command.kind === 'erase') before = storage.syncs;
  };
  assert.equal((await answer()).kind, 'answer');
  assert.deepEqual(turn.takeReport(), last);
  await turn.close();
  assert.ok(before > 0);
  assert.equal((await deps.store.read()).phase, 'closing');
  const syncs = storage.syncs - before;
  const spans = traces.find(trace => trace.process === 'main')!.spans;
  const calls = spans.filter(span => span.phase === 'erase' || span.phase === 'release').length;
  t.diagnostic(JSON.stringify({ syncs, calls }));
  assert.deepEqual({ syncs, calls }, { syncs: 1, calls: 1 });
});

test('native tool projection overlaps start but claim waits for the separate permit', async t => {
  const { host, seen } = fakeHost([{ kind: 'running' }, { kind: 'answer', text: 'Done' }]);
  const live = authority().authority;
  const events: string[] = [];
  const waits: number[] = [];
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms); });
  const starting = Promise.withResolvers<void>();
  const permit = Promise.withResolvers<void>();
  live.check = async () => {
    events.push('check');
    if (events.length === 1) await starting.promise;
    else if (!seen.sent.length) await permit.promise;
    return 'allowed';
  };
  const turn = open({ host, authority: live });
  const messages = [{ ...system, toolsAdded: [{
    name: READ, description: 'Lookup', get parameters() { events.push('bind'); return { type: 'object' }; },
  }] }, request('Answer')];
  const step = turn.harness.step(messages, signal);
  await new Promise(resolve => setImmediate(resolve));
  const duringStart = [...events];
  starting.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen.sent, []);
  permit.resolve();
  await step;
  await turn.close();
  assert.deepEqual(duringStart, ['check', 'bind']);
  assert.deepEqual(waits, []);
});

test('a Slack answer stays withheld after every cleanup inspection finds the container', async t => {
  // Mock clearTimeout cannot cancel a real worker deadline.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { answer, turn, container, deps, calls, spend } = await answering(t);
  const lingering = await container.api.inspect();
  assert.ok(lingering);
  const before = container.state.beforeFetch!;
  container.state.beforeFetch = async body => {
    await before(body);
    if (JSON.parse(body).request?.command.kind === 'erase') {
      container.api.inspect = async () => lingering;
      throw new Error('Lost daemon.');
    }
  };
  async function advance() {
    for (let elapsed = 0; elapsed < 18_000; elapsed += 100) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
  }
  await Promise.all([assert.rejects(answer(), { reason: 'lost' }).then(() => turn.close()), advance()]);
  assert.ok(calls.filter(kind => kind === 'erase').length > 1);
  const slot = await deps.store.read();
  assert.ok(slot.phase === 'closing' && slot.pendingErase && !slot.erased?.cleanup && !slot.erased?.digest);
  assert.deepEqual(await spend(), { allow: false });
});

test('a waiting answer resumes after an inconclusive platform inspection and companion restart', async t => {
  const { answer, turn, container, deps, restart, last, spend } = await answering(t);
  const inspect = container.api.inspect;
  const lingering = await inspect();
  assert.ok(lingering);
  const before = container.state.beforeFetch!;
  const pending = Promise.withResolvers<void>();
  container.state.beforeFetch = async body => {
    await before(body);
    if (JSON.parse(body).request?.command.kind === 'erase') {
      container.api.inspect = async () => {
        pending.resolve();
        return lingering;
      };
      throw new Error('Lost daemon.');
    }
  };
  let delivered = false;
  const result = answer().then(step => { delivered = true; return step; });
  await Promise.race([pending.promise, result]);
  assert.equal(delivered, false);
  assert.equal((await deps.store.read()).phase, 'closing');
  assert.deepEqual(await spend(), { allow: false });
  container.api.inspect = inspect;
  restart();
  assert.equal((await result).kind, 'answer');
  assert.equal((await deps.store.read()).phase, 'retired');
  assert.deepEqual(turn.takeReport(), last);
  await turn.close();
  assert.equal(container.calls.started.length, 1);
});

test('an interrupted second request recovers its outbound report before the provider settles', async t => {
  const { answer, turn, container, last, spend } = await answering(t);
  const before = container.state.beforeFetch!;
  container.state.beforeFetch = async body => {
    await before(body);
    if (JSON.parse(body).request?.command.kind === 'permit') container.state.reachable = false;
    if (!container.state.reachable) throw new Error('Lost engine.');
  };
  await assert.rejects(answer());
  assert.deepEqual(turn.takeReport(), last);
  assert.equal(turn.takeReport(), undefined);
  await turn.close();
  assert.deepEqual(await spend(), { allow: false });
});
