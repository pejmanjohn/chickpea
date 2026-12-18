import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import type { Message, UserMessage } from '@earendil-works/pi-ai';

import { engineRuntimeModel, type EngineRoute } from '../src/agents/engine-route.ts';
import {
  authorizeEngineStep, engineReadBindings, engineStepRefusal, openEngineTurn,
  type EngineAuthority, type EngineStepRefusal,
} from '../src/agents/engine-turn.ts';
import { compileMcpConnections, compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { CustomAgentConfig, McpConnectionConfig, ResolvedAssignment } from '../src/config/types.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import type { AgentMemory } from '../src/memory/types.ts';
import type { EngineLinkCall, EngineLinkResult, EngineTurnRef } from '../src/sandbox/native/engine-grant.ts';
import { engineHost, type EngineHost } from '../src/sandbox/native/engine-host.ts';
import type { LinkProgress, LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';

const AGENT = 'agent_sprout';
const OWNER = 'membership_owner';
const MEMBER = 'membership_member';
const MODEL = 'anthropic/claude-sonnet-4-6';
const TURN = 'msg:C_ENGINE:100.000001';
const INSTANCE = 'instance_engine';
const SUBMISSION = 'submission_engine';
const ROUTE: EngineRoute = { agentId: AGENT, engine: 'claude-code', ownerMembershipId: OWNER };
const READ = 'mcp__connection_orders__lookup_order';

const orders: McpConnectionConfig = {
  id: 'connection_orders', displayName: 'Orders', url: 'https://203.0.114.10/mcp', transport: 'streamable-http',
  authMode: 'none', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: 'Orders is connected.',
  discoveredTools: [{ name: 'lookup_order' }, { name: 'refund_order' }],
  toolPolicies: { lookup_order: { effect: 'read' }, refund_order: { effect: 'write' } },
  allowedTools: ['lookup_order', 'refund_order'],
};
const crm: McpConnectionConfig = {
  ...orders, id: 'connection_crm', displayName: 'CRM', discoveredTools: [{ name: 'find_contact' }],
  toolPolicies: { find_contact: { effect: 'read' } }, allowedTools: ['find_contact'],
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

function authority(change: Partial<EngineAuthority> = {}, staged: RuntimePlanV2 = plan()) {
  const reads: string[] = [];
  const base: EngineAuthority = {
    staged: () => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION, runtimePlan: staged }),
    route: () => ROUTE,
    liveTurnJobId: async () => TURN,
    agent: async () => ({ enabled: true, lifecycle: 'active', revision: 7 }),
    memory: async () => ({ agentId: AGENT, revision: 3, body: 'Blue calendar.' }),
    activeMember: async () => true,
    connections: async () => [orders],
  };
  const merged = { ...base, ...change };
  const counted = Object.fromEntries(Object.entries(merged).map(([name, read]) => [name, (...args: never[]) => {
    reads.push(name);
    return (read as (...args: never[]) => unknown)(...args);
  }])) as unknown as EngineAuthority;
  return { authority: counted, reads };
}

const context = (given: EngineAuthority) => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION, authority: given });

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
  const passing = authority();
  assert.equal(await engineStepRefusal(context(passing.authority)), undefined);
  assert.equal((await warnings(() => authorizeEngineStep(context(passing.authority)))).result, true);

  const saved: AgentMemory = { agentId: AGENT, revision: 4, body: 'Orange calendar.' };
  const { runtimeModelRoute: _route, ...piPlan } = plan();
  const rows: Array<[string, EngineStepRefusal, Partial<EngineAuthority>, RuntimePlanV2?]> = [
    ['no staged input', 'not_staged', { staged: () => undefined }],
    ['staged for another submission', 'not_staged',
      { staged: () => ({ turnJobId: TURN, instanceId: INSTANCE, submissionId: 'submission_other', runtimePlan: plan() }) }],
    ['staged for another instance', 'not_staged',
      { staged: () => ({ turnJobId: TURN, instanceId: 'instance_other', submissionId: SUBMISSION, runtimePlan: plan() }) }],
    ['the variable no longer names the Agent', 'route_changed', { route: () => undefined }],
    ['a plan that froze no engine', 'route_changed', {}, piPlan],
    ['the requester is another member', 'not_owner', {}, plan({}, MEMBER)],
    ['the requester has no membership', 'not_owner', {}, plan({}, null)],
    ['the variable names another owner', 'not_owner', { route: () => ({ ...ROUTE, ownerMembershipId: MEMBER }) }],
    ['the turn ended', 'turn_ended', { liveTurnJobId: async () => undefined }],
    ['the submission answers another turn', 'turn_ended', { liveTurnJobId: async () => 'msg:C_ENGINE:200.000001' }],
    ['the Agent is disabled', 'agent_changed', { agent: async () => ({ enabled: false, lifecycle: 'active', revision: 7 }) }],
    ['the Agent is archived', 'agent_changed', { agent: async () => ({ enabled: true, lifecycle: 'archived', revision: 7 }) }],
    ['the Agent was edited', 'agent_changed', { agent: async () => ({ enabled: true, lifecycle: 'active', revision: 8 }) }],
    ['the memory changed', 'memory_changed', { memory: async () => saved }],
    ['the requester left', 'member_inactive', { activeMember: async () => false }],
    ['the connection was withdrawn', 'connection_changed', { connections: async () => [crm] }],
    ['the connection allows other tools', 'connection_changed',
      { connections: async () => [{ ...orders, allowedTools: ['lookup_order'] }] }],
    ['the server now says the tool writes', 'tool_not_read', { connections: async () => [{
      ...orders, discoveredTools: [{ name: 'lookup_order', readOnlyHint: false }, { name: 'refund_order' }],
    }] }],
  ];
  for (const [label, refusal, change, staged] of rows) {
    const { authority: failing } = authority(change, staged);
    assert.equal(await engineStepRefusal(context(failing)), refusal, label);
    const { result, warned } = await warnings(() => authorizeEngineStep(context(failing)));
    assert.equal(result, false, label);
    assert.deepEqual(warned, [[{ event: 'chickpea.native_engine.step_refused', refusal }]], label);
  }

  // The memory this submission saved itself is the one change the epoch admits.
  assert.equal(await engineStepRefusal(context(authority({ memory: async () => saved }).authority), saved), undefined);
  // A plan holds only the connections its request selected, so the Agent's other connections do not refuse it.
  assert.equal(await engineStepRefusal(context(authority({ connections: async () => [crm, orders] }).authority)), undefined);
});

// Defect caught: a requester the variable already refuses costing the state
// stores a round of reads on every command.
test('a requester who is not the owner is refused before any store is read', async () => {
  const { authority: refusing, reads } = authority({}, plan({}, MEMBER));
  assert.equal(await engineStepRefusal(context(refusing)), 'not_owner');
  assert.deepEqual(reads, ['staged', 'route']);
});

// Defect caught: a write tool, a tool the connection no longer allows, or one
// of Chickpea's own tools crossing to the engine; an alias the CLI cannot
// list; or a binding for a name Flue mounts differently, which no call reaches.
test('only a held connection\'s declared reads cross to the engine, each under a numbered alias', () => {
  const long = 'x'.repeat(49);
  const { readOnlyTools: _reads, ...writesOnly } = compileMcpConnections([crm])[0]!;
  const held = [
    { ...compileMcpConnections([orders])[0]!, allowedTools: ['list.notes', 'lookup_order', long, 'refund_order', '_hidden'],
      readOnlyTools: ['_hidden', 'list.notes', 'lookup_order', long, 'not_allowed'], writeTools: ['refund_order'] },
    compileMcpConnections([crm])[0]!,
    { ...compileMcpConnections([crm])[0]!, id: 'odd id', allowedTools: ['read_it'], readOnlyTools: ['read_it'] },
    { ...writesOnly, id: 'connection_writes', allowedTools: ['send'] },
  ];
  assert.deepEqual(engineReadBindings({ mcpConnections: held }), [
    { name: READ, alias: 'read_1_lookup_order', connectionId: 'connection_orders', tool: 'lookup_order' },
    { name: 'mcp__connection_crm__find_contact', alias: 'read_2_find_contact', connectionId: 'connection_crm', tool: 'find_contact' },
  ]);
  assert.deepEqual(engineReadBindings({ mcpConnections: [] }), []);
});

const system: Message = {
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
  const seen = { prepared: 0, opened: [] as EngineTurnRef[], sent: [] as LinkRequest['command']['kind'][], released: 0 };
  const host: EngineHost = {
    prepare() { seen.prepared += 1; },
    open(turn, expiresAt) {
      seen.opened.push(turn);
      const job = {
        hostId: 'engine_host', harness: 'claude-code', model: MODEL, fundingId: turn.ownerMembershipId,
        instanceId: turn.instanceId, submissionId: randomUUID(), generation: 1, expiresAt: expiresAt ?? Date.now() + 30_000,
      };
      return {
        job,
        async exchange({ command }) {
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
  return { host, seen };
}

function open(given: { authority: EngineAuthority; host: EngineHost; plan?: RuntimePlanV2 }) {
  return openEngineTurn({
    env: undefined, plan: given.plan ?? plan(), turnJobId: TURN, instanceId: INSTANCE, submissionId: SUBMISSION,
    host: given.host, authority: given.authority,
  });
}

const signal = new AbortController().signal;

// Defect caught: a member who is not the owner waking the engine's container
// or launching its CLI on the owner's subscription.
test('a turn whose requester is not the owner wakes no container and launches nothing', async () => {
  async function refused(label: string, staged: RuntimePlanV2, change: Partial<EngineAuthority>, refusal: string) {
    const { host, seen } = fakeHost([]);
    const turn = open({ authority: authority(change, staged).authority, host, plan: staged });
    const { warned } = await warnings(() =>
      assert.rejects(turn.harness.step([system, request('Where is order 43?')], signal), /launch was refused/, label));
    assert.deepEqual(warned, [[{ event: 'chickpea.native_engine.launch_refused', refusal }]], label);
    await turn.close();
    assert.deepEqual({ ...seen, released: 0 }, { prepared: 0, opened: [], sent: [], released: 0 }, label);
  }
  await refused('another member', plan({}, MEMBER), {}, 'not_owner');
  await refused('no membership', plan({}, null), {}, 'not_owner');
  await refused('the variable no longer names the Agent', plan(), { route: () => undefined }, 'route_changed');
});

// Defect caught: the owner's turn launched for another member or model, the
// daemon started only at the first step, a tool call reaching Flue under the
// CLI's alias, or a second launch inside one turn, which a message from any
// member of the thread would otherwise cause.
test('the owner\'s turn starts the daemon early and launches the engine once, for the owner', async () => {
  const { host, seen } = fakeHost([
    { kind: 'running' }, { kind: 'model', seq: 1 }, { kind: 'running' },
    { kind: 'read', seq: 2, name: 'read_1_lookup_order', args: { order: '43' }, callId: 'toolu_1' },
  ]);
  const turn = open({ authority: authority().authority, host });
  assert.equal(seen.prepared, 1, 'before any step');
  const messages = [system, request('Where is order 43?')];
  assert.deepEqual(await turn.harness.step(messages, signal), { kind: 'tool', name: READ, callId: 'toolu_1', args: { order: '43' } });
  assert.deepEqual(seen.opened, [{
    turnJobId: TURN, instanceId: INSTANCE, flueSubmissionId: SUBMISSION, agentId: AGENT,
    ownerMembershipId: OWNER, apiModel: 'claude-sonnet-4-6',
  }]);
  assert.deepEqual(seen.sent, ['start', 'poll', 'permit', 'poll']);

  // A message folded into the turn asks the harness for a fresh launch.
  const { warned } = await warnings(() =>
    assert.rejects(turn.harness.step([...messages, request('And order 44?')], signal), /launch was refused/));
  assert.deepEqual(warned, [[{ event: 'chickpea.native_engine.launch_refused', refusal: 'relaunch' }]]);
  assert.equal(seen.opened.length, 1, 'no second launch');
  await turn.close();
  assert.equal(seen.released, 1);
});

// Defect caught: a cleanup that cannot be confirmed throwing out of the turn's
// end, where it would replace an answer Flue already holds with a failure, or
// leaving the grant open.
test('closing a turn whose engine does not confirm its stop still ends the grant and never throws', async () => {
  const { host, seen } = fakeHost([{ kind: 'model', seq: 1 }, { kind: 'running' }], () => { throw new Error('The link is lost.'); });
  const turn = open({ authority: authority().authority, host });
  const stopped = new AbortController();
  const step = turn.harness.step([system, request('Where is order 43?')], stopped.signal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  stopped.abort(new Error('Stopped.'));
  await assert.rejects(step);
  const { warned } = await warnings(() => turn.close());
  assert.deepEqual(warned, [[{ event: 'chickpea.native_engine.cleanup_unconfirmed' }]]);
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
    turnJobId: TURN, instanceId: INSTANCE, flueSubmissionId: SUBMISSION, agentId: AGENT, ownerMembershipId: OWNER, apiModel: 'claude-sonnet-4-6',
  };
  /** A turn over the real host whose one launch is still to be released. */
  function launched(release: () => Promise<EngineLinkResult>) {
    const sandbox = { engineLink: async (call: EngineLinkCall): Promise<EngineLinkResult> => call.op === 'release' ? release() : { ok: true } };
    const host = engineHost(undefined, AGENT, { sandbox });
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
  assert.deepEqual(lines(warned), [[{ event: 'chickpea.native_engine.cleanup_unconfirmed' }]]);
  assert.deepEqual(lines(logged), [[{ event: 'chickpea.native_engine.closed', sessionMs: 0, releaseMs: 6_000, released: false }]]);

  warned.mock.resetCalls();
  logged.mock.resetCalls();
  const closing = launched(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250))).close();
  await settle();
  t.mock.timers.tick(250);
  await closing;
  assert.deepEqual(lines(warned), []);
  assert.deepEqual(lines(logged), [[{ event: 'chickpea.native_engine.closed', sessionMs: 0, releaseMs: 250, released: true }]]);
});
