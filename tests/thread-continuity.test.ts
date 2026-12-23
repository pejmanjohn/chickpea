import { routeFor } from '../src/config/model-routing.ts';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFlueContext } from '@flue/runtime/internal';

import { ChickpeaSlack, CURRENT_SLACK_TURN_STATE_NAME } from '../src/agents/slack-thread.ts';
import {
  compileRuntimePlanV2,
  deriveLegacyRuntimePlanInstanceId,
  deriveRuntimePlanInstanceId,
  type RuntimePlanV2,
} from '../src/agents/runtime-plan.ts';
import { FLUE_CLOUDFLARE_EXTENSION_BRAND } from '../src/agents/cloudflare-extension.ts';
import { parseTurnEnvelope, TURN_ENVELOPE_SETTING_KEYS, type TurnEnvelopeV1 } from '../src/agents/turn-envelope.ts';
import {
  MAX_STAGED_TURN_INPUTS,
  createSlackTurnInput,
  parseSlackTurnInput,
  readStagedSlackObservationTarget,
  readStagedTurnInputJson,
  readStagedTurnInputJsonBySubmission,
  rememberInProcessTurnInput,
  resolveSlackTurnRenderInput,
  serializeSlackTurnInput,
  slackThreadCloudflareExtension,
  slackTurnSubmissionId,
  stageSlackTurnInputOnAgentObject,
  stagedConnectionToolkits,
  type TurnInputSql,
  useAgentObjectStorageForTests,
  wakeSlackAgentObject,
  writeStagedTurnInput,
} from '../src/agents/turn-input.ts';
import { cloudflareWorkerVersionId } from '../src/config/cloudflare-version.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import { requireConnectorDetails } from '../src/connections/catalog/index.ts';
import type { EffectiveConnectionAccount } from '../src/connections/types.ts';
import { CapabilityNotLoadedError } from '../src/runtime/on-demand.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import { slackContextSinceWatermark, threadContinuityNote } from '../src/slack/thread-continuity.ts';
import type { SlackTurnContext } from '../src/slack/thread-context.ts';
import type { FlueTurnObservationV1 } from '../src/slack/turn-job-types.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const AGENT: CustomAgentConfig = {
  id: 'agent_thread_continuity',
  kind: 'user',
  revision: 1,
  name: 'Continuity',
  instructions: 'Answer the thread.',
  enabled: true,
  model: 'openai/gpt-5.4-mini',
  skills: [],
  mcpServers: [],
  apiConnections: [],
  repositories: [],
};

function turn(overrides: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T_CONT',
    channelId: 'C_CONT',
    eventId: 'E_CONT',
    text: 'What did we decide?',
    userId: 'U_ALICE',
    actorMembershipId: 'membership_alice',
    messageTs: '1788000000.000200',
    threadTs: '1788000000.000100',
    source: 'app_mention',
    contextMode: 'thread',
    ...overrides,
  };
}

function assignment(overrides: Partial<ResolvedAssignment> = {}): ResolvedAssignment {
  return {
    workspaceId: 'T_CONT',
    channelId: 'C_CONT',
    agentId: AGENT.id,
    agent: structuredClone(AGENT),
    runtimeContract: 'chickpea-v1',
    ownerIncarnation: 1,
    model: 'openai/gpt-5.4-mini',
    modelAttribution: { source: 'pinned', providerId: 'openai' },
    ...overrides,
  };
}

function plan(overrides: {
  turn?: Partial<NormalizedSlackTurn>;
  assignment?: Partial<ResolvedAssignment>;
  memoryEpoch?: number;
  instructions?: string;
} = {}): RuntimePlanV2 {
  return compileRuntimePlanV2({
    turn: turn(overrides.turn),
    assignment: assignment(overrides.assignment),
    instructions: overrides.instructions ?? AGENT.instructions,
    memoryEpoch: overrides.memoryEpoch ?? 1,
  });
}

function sealedEnvelope(agentId = AGENT.id): TurnEnvelopeV1 {
  return parseTurnEnvelope({
    schemaVersion: 1,
    settingsRevision: 'c'.repeat(64),
    frozenAt: 1_788_000_000_000,
    agentId,
    agent: { id: agentId, kind: 'user', revision: 1, enabled: true, repositories: [] },
    settings: Object.fromEntries(TURN_ENVELOPE_SETTING_KEYS.map((key) => [key, null])),
    githubAppConnected: false,
  });
}

function observationOf(current: RuntimePlanV2): FlueTurnObservationV1 {
  return {
    generation: 'msg:C_CONT:1788000000.000200',
    workCorrelation: { runId: 'run_continuity', runExecutionId: 'exec_continuity', mode: 'enforce' },
    harnessRevision: current.harnessRevision,
    configurationRevision: { agent: 1 },
  };
}

test('the thread instance id is the same for another speaker, a memory write, and an Agent edit', () => {
  const first = plan();
  const otherSpeaker = plan({ turn: { userId: 'U_BOB', actorMembershipId: 'membership_bob', messageTs: '1788000000.000300' } });
  const memoryWritten = plan({ memoryEpoch: 2 });
  const edited = plan({
    assignment: { agent: { ...structuredClone(AGENT), revision: 2, instructions: 'Changed.' } },
    instructions: 'Changed.',
  });
  for (const later of [otherSpeaker, memoryWritten, edited]) {
    assert.notEqual(later.harnessRevision, first.harnessRevision);
    assert.equal(deriveRuntimePlanInstanceId(later), deriveRuntimePlanInstanceId(first));
  }
  const transferred = plan({ assignment: { ownerIncarnation: 2 } });
  assert.notEqual(deriveRuntimePlanInstanceId(transferred), deriveRuntimePlanInstanceId(first));
});

test('a turn input round-trips, binds its plan to its instance, and accepts a legacy instance', () => {
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const input = createSlackTurnInput({ turnJobId: 'turn_1', instanceId, runtimePlan: current, memoryBlock: '<agent_memory>\nx\n</agent_memory>' });
  const parsed = parseSlackTurnInput(serializeSlackTurnInput(input));
  assert.equal(parsed.turnJobId, 'turn_1');
  assert.equal(parsed.runtimePlan.harnessRevision, current.harnessRevision);
  assert.equal(parsed.memoryBlock, '<agent_memory>\nx\n</agent_memory>');

  const legacy = createSlackTurnInput({
    turnJobId: 'turn_legacy', instanceId: deriveLegacyRuntimePlanInstanceId(current), runtimePlan: current,
  });
  assert.equal(parseSlackTurnInput(legacy).instanceId, deriveLegacyRuntimePlanInstanceId(current));

  const otherThread = plan({ turn: { threadTs: '1788000000.000900', messageTs: '1788000000.000901' } });
  assert.throws(
    () => createSlackTurnInput({ turnJobId: 'turn_x', instanceId, runtimePlan: otherThread }),
    /belongs to another instance/,
  );
  assert.throws(() => parseSlackTurnInput({ ...input, extra: true }), /unknown field/);

  const observation = observationOf(current);
  const turnEnvelope = sealedEnvelope();
  const full = createSlackTurnInput({
    turnJobId: 'turn_full', instanceId, runtimePlan: current, submissionId: 'sub_ik_full', observation, turnEnvelope,
  });
  const fullParsed = parseSlackTurnInput(serializeSlackTurnInput(full));
  assert.equal(fullParsed.submissionId, 'sub_ik_full');
  assert.deepEqual(fullParsed.observation, observation);
  assert.deepEqual(fullParsed.turnEnvelope, turnEnvelope);
  assert.throws(
    () => parseSlackTurnInput({ ...full, observation: { ...observation, runnerKey: 'thread' } }),
    /executor is invalid/,
  );
  assert.throws(
    () => parseSlackTurnInput({ ...full, observation: { ...observation, workCorrelation: { runId: 'r', mode: 'enforce' } } }),
    /runExecutionId is invalid/,
  );
  assert.throws(
    () => parseSlackTurnInput({ ...full, turnEnvelope: { ...turnEnvelope, settings: { 'provider.anthropic.apiKey': 'sk-leak' } } }),
    /may not be frozen/,
  );
});

test('the agent object keeps the first staged input per turn, finds it by submission, and keeps a bounded window', async () => {
  const sql = sqlStorage();
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const submissionId = await slackTurnSubmissionId(instanceId, 'turn_1');
  assert.match(submissionId, /^sub_ik_[a-f0-9]{32}$/);
  const first = serializeSlackTurnInput(createSlackTurnInput({ turnJobId: 'turn_1', instanceId, runtimePlan: current, memoryBlock: 'first', submissionId }));
  const retry = serializeSlackTurnInput(createSlackTurnInput({ turnJobId: 'turn_1', instanceId, runtimePlan: current, memoryBlock: 'second', submissionId }));
  writeStagedTurnInput(sql, first, 1);
  writeStagedTurnInput(sql, retry, 2);
  assert.equal(parseSlackTurnInput(readStagedTurnInputJson(sql, 'turn_1')).memoryBlock, 'first');
  assert.equal(readStagedTurnInputJsonBySubmission(sql, submissionId), first);
  assert.equal(readStagedTurnInputJson(sql, 'turn_missing'), undefined);
  assert.equal(readStagedTurnInputJsonBySubmission(sql, 'sub_ik_missing'), undefined);

  for (let index = 0; index < MAX_STAGED_TURN_INPUTS + 5; index += 1) {
    writeStagedTurnInput(
      sql,
      serializeSlackTurnInput(createSlackTurnInput({ turnJobId: `turn_n${index}`, instanceId, runtimePlan: current })),
      10 + index,
    );
  }
  const count = sql.db.prepare('SELECT COUNT(*) AS n FROM chickpea_turn_inputs').get() as { n: number };
  assert.equal(count.n, MAX_STAGED_TURN_INPUTS);
  assert.equal(readStagedTurnInputJson(sql, 'turn_1'), undefined, 'the oldest input is pruned');
  assert.equal(readStagedTurnInputJsonBySubmission(sql, submissionId), undefined, 'and so is its submission index');
});

test('the agent object serves the staged observation target by submission, or defers to the state store', async () => {
  const sql = sqlStorage();
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const observation = observationOf(current);
  const withTarget = await slackTurnSubmissionId(instanceId, 'turn_target');
  const withoutTarget = await slackTurnSubmissionId(instanceId, 'turn_plain');
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: 'turn_target', instanceId, runtimePlan: current, submissionId: withTarget, observation,
  })), 1);
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: 'turn_plain', instanceId, runtimePlan: current, submissionId: withoutTarget,
  })), 2);
  useAgentObjectStorageForTests(() => ({ storage: { sql } }));
  try {
    await withCloudflareUserAgent(async () => {
      assert.deepEqual(
        readStagedSlackObservationTarget(instanceId, withTarget),
        { ...observation, turnJobId: 'turn_target', instanceId, submissionId: withTarget },
      );
      assert.equal(readStagedSlackObservationTarget(instanceId, withoutTarget), undefined, 'staged without an observation');
      assert.equal(readStagedSlackObservationTarget(instanceId, 'sub_ik_never_staged'), undefined);
      assert.throws(
        () => readStagedSlackObservationTarget(`agent_${'b'.repeat(40)}`, withTarget),
        /another submission/,
      );
    });
  } finally {
    useAgentObjectStorageForTests(undefined);
  }
  assert.equal(readStagedSlackObservationTarget(instanceId, withTarget), undefined, 'Node keeps the state store path');
});

test('a submission that maps to an input staged without one defers to the state store instead of throwing', async () => {
  const sql = sqlStorage();
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const submissionId = await slackTurnSubmissionId(instanceId, 'turn_mixed');
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: 'turn_mixed', instanceId, runtimePlan: current,
  })), 1);
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: 'turn_mixed', instanceId, runtimePlan: current, submissionId, observation: observationOf(current),
  })), 2);
  useAgentObjectStorageForTests(() => ({ storage: { sql } }));
  try {
    await withCloudflareUserAgent(async () => {
      assert.equal(readStagedSlackObservationTarget(instanceId, submissionId), undefined);
    });
  } finally {
    useAgentObjectStorageForTests(undefined);
  }
});

test('the render uses the staged plan, fails closed for a thread instance without one, and keeps legacy instances on their creation data', () => {
  const creation = plan();
  const instanceId = deriveRuntimePlanInstanceId(creation);
  const later = plan({ turn: { userId: 'U_BOB', actorMembershipId: 'membership_bob' }, memoryEpoch: 3 });
  const turnEnvelope = sealedEnvelope();
  const staged = parseSlackTurnInput(createSlackTurnInput({ turnJobId: 'turn_2', instanceId, runtimePlan: later, memoryBlock: 'memory', turnEnvelope }));
  const read = (turnJobId: string) => (turnJobId === 'turn_2' ? staged : undefined);

  const resolved = resolveSlackTurnRenderInput({ instanceId, initialData: creation, turnJobId: 'turn_2', read });
  assert.equal(resolved.runtimePlan.actorMembershipId, 'membership_bob');
  assert.equal(resolved.memoryBlock, 'memory');
  assert.deepEqual(resolved.turnEnvelope, turnEnvelope);

  assert.throws(
    () => resolveSlackTurnRenderInput({ instanceId, initialData: creation, turnJobId: 'turn_3', read }),
    /no staged input/,
  );
  assert.throws(
    () => resolveSlackTurnRenderInput({ instanceId: `agent_${'b'.repeat(40)}`, initialData: creation, turnJobId: 'turn_2', read }),
    /another instance/,
  );
  const legacyId = deriveLegacyRuntimePlanInstanceId(creation);
  assert.equal(
    resolveSlackTurnRenderInput({ instanceId: legacyId, initialData: creation, turnJobId: 'turn_3', read }).runtimePlan,
    creation,
  );
  assert.equal(
    resolveSlackTurnRenderInput({ instanceId, initialData: creation, turnJobId: undefined, read }).runtimePlan,
    creation,
  );
  let durableAsked: boolean | undefined;
  resolveSlackTurnRenderInput({
    instanceId: legacyId,
    initialData: creation,
    turnJobId: 'turn_2',
    read: (_id, durable) => { durableAsked = durable; return undefined; },
  });
  assert.equal(durableAsked, false, 'only a thread instance consults the host state DB');
});

function slackDelivery(current: RuntimePlanV2, turnJobId: string) {
  return {
    kind: 'signal' as const,
    type: 'slack.message',
    tagName: 'slack_message',
    body: serializeCurrentRequestEnvelope('What did we decide?', false, 'U_BOB', '1788000000.000300', {
      schemaVersion: 2,
      progressiveStreamingOffered: false,
    }),
    attributes: {
      workspaceId: current.conversation.workspaceId,
      channelId: current.conversation.channelId,
      threadTs: current.conversation.threadTs,
      slackUserId: 'U_BOB',
      eventId: 'E_CONT_2',
      messageTs: '1788000000.000300',
      turnJobId,
    },
  };
}

async function renderRejection(id: string, creation: RuntimePlanV2, turnJobId: string): Promise<Error> {
  const context = createFlueContext({
    id,
    agentName: 'chickpea-slack-v2',
    env: {},
    agentConfig: { resolveModel: () => undefined } as never,
  });
  try {
    await context.initializeRootHarness(ChickpeaSlack, slackDelivery(creation, turnJobId), creation);
  } catch (error) {
    return error as Error;
  }
  throw new Error('render unexpectedly succeeded');
}

test('the real ChickpeaSlack render runs the staged turn plan, not its creation data', async () => {
  const creation = plan();
  const instanceId = deriveRuntimePlanInstanceId(creation);
  const later = plan({
    turn: { userId: 'U_BOB', actorMembershipId: 'membership_bob', messageTs: '1788000000.000300' },
    assignment: { model: 'openai/gpt-5.4', agent: { ...structuredClone(AGENT), revision: 2, model: 'openai/gpt-5.4' } },
  });
  rememberInProcessTurnInput(createSlackTurnInput({ turnJobId: 'turn_render_staged', instanceId, runtimePlan: later }));

  const staged = await renderRejection(instanceId, creation, 'turn_render_staged');
  assert.match(staged.message, /openai\/gpt-5\.4" could not be resolved/, 'the model comes from the staged plan');

  const missing = await renderRejection(instanceId, creation, 'turn_render_missing');
  assert.match(missing.message, /no staged input/);
  assert.equal(CURRENT_SLACK_TURN_STATE_NAME, 'chickpeaSlackTurn');
});

test('the Cloudflare extension is branded as Flue expects and stages into the object storage', async (t) => {
  const boots: Record<string, unknown>[] = [];
  t.mock.method(console, 'info', (record: Record<string, unknown>) => {
    if (record?.event === 'agent_boot') boots.push(record);
  });
  assert.equal(FLUE_CLOUDFLARE_EXTENSION_BRAND, Symbol.for('@flue/runtime/cloudflare-extension'));
  // The installed Flue must still recognize extensions by this registry key.
  const dist = fileURLToPath(new URL('../node_modules/@flue/runtime/dist/', import.meta.url));
  const branded = readdirSync(dist).filter((name) => name.endsWith('.mjs'))
    .some((name) => readFileSync(`${dist}${name}`, 'utf8').includes('Symbol.for("@flue/runtime/cloudflare-extension")'));
  assert.ok(branded, 'Flue changed its Cloudflare extension brand');
  assert.equal((slackThreadCloudflareExtension as Record<symbol, unknown>)[FLUE_CLOUDFLARE_EXTENSION_BRAND], true);

  const sql = sqlStorage();
  class Base {
    ctx = { storage: { sql } };
    constructor(_ctx: unknown, readonlyEnv: unknown) { this.env = readonlyEnv; }
    env: unknown;
  }
  const Extended = slackThreadCloudflareExtension.base(Base as never) as unknown as new (
    ctx: { id: { name?: string } },
    env: unknown,
  ) => {
    chickpeaStageTurnInput(json: string, sentAt?: number, shadow?: typeof prediction): Promise<string | void>;
  };
  const prediction = { reason: 'render_failed' as const, lastInputAt: 10, renderMs: 1 };
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const input = createSlackTurnInput({ turnJobId: 'turn_do', instanceId, runtimePlan: current });
  const sentAt = Date.now() - 1_000;
  const objectEnv = { CF_VERSION_METADATA: { id: '11111111-1111-4111-8111-111111111111' } };
  const object = new Extended({ id: { name: instanceId } }, objectEnv);
  const version = cloudflareWorkerVersionId(objectEnv);
  assert.equal(await object.chickpeaStageTurnInput(serializeSlackTurnInput(input), sentAt, prediction), version);
  assert.equal(await object.chickpeaStageTurnInput(serializeSlackTurnInput(input), sentAt), version);
  assert.equal(parseSlackTurnInput(readStagedTurnInputJson(sql, 'turn_do')).instanceId, instanceId);
  assert.deepEqual(parseSlackTurnInput(readStagedTurnInputJson(sql, 'turn_do')).shadow, prediction,
    'the first stage retains its private prediction across a retry without one');
  assert.equal(boots.length, 1, 'the activation logs agent_boot at its first staging only');
  assert.equal(boots[0]?.firstMethod, 'stage');
  assert.equal(boots[0]?.agentClass, 'ChickpeaSlackThreadObject', 'the most derived class, which Flue names per agent');
  assert.ok(Number(boots[0]?.sentToConstructMs) >= 1_000);

  const calls: string[] = [];
  const binding = {
    idFromName: (name: string) => `id:${name}`,
    get: (id: string) => ({
      async setName(name: string) { calls.push(`setName:${id}:${name}`); },
      async chickpeaStageTurnInput(json: string, sent: number, shadow?: unknown) {
        assert.equal(json, serializeSlackTurnInput(input), 'a held strict reader gets the original payload');
        assert.deepEqual(shadow, prediction);
        calls.push(`stage:${parseSlackTurnInput(json).turnJobId}:${typeof sent}`);
      },
    }),
  };
  const runner = { CF_VERSION_METADATA: { id: '22222222-2222-4222-8222-222222222222' } };
  assert.notEqual(version, cloudflareWorkerVersionId(runner));
  const stage = (target: unknown) => stageSlackTurnInputOnAgentObject({
    ...runner, FLUE_AGENT: { idFromName: binding.idFromName, get: () => target },
  }, 'FLUE_AGENT', { ...input, shadow: prediction });
  assert.equal(await stage(object), version, 'only the object supplies the stage identity');
  assert.equal(await stage(new Extended({ id: { name: instanceId } }, {})), undefined);
  assert.equal(await stage(binding.get('legacy')), undefined, 'old objects return nothing');
  assert.deepEqual(calls, ['stage:turn_do:number'], 'the object is addressed by name; staging is the one call');
  await assert.rejects(stageSlackTurnInputOnAgentObject({}, 'FLUE_AGENT', input), /unavailable/);
});

type AgentObject = new (ctx: { id: { name?: string } }, env: unknown) => {
  chickpeaWake(sentAt?: number, turnJobId?: string): Promise<void>;
  chickpeaStageTurnInput(json: string, sentAt?: number): Promise<void>;
  onStart(props?: unknown): Promise<unknown>;
  started: number;
};

function agentObject(sql: TurnInputSql): AgentObject {
  class Base {
    ctx = { storage: { sql } };
    started = 0;
    onStart() { this.started += 1; }
  }
  return slackThreadCloudflareExtension.base(Base as never) as unknown as AgentObject;
}

// Defects caught: the wake writes (a table, a name) that staging would then
// repeat, or starts the object early; the staging after it logs a second
// boot or loses the wake's clock; the host addresses another object or names
// it first.
test('a wake activates the Agent object without writing or starting it, and its staging finds it awake', async (t) => {
  const entries: Record<string, unknown>[] = [];
  const boots: Record<string, unknown>[] = [];
  t.mock.method(console, 'info', (record: Record<string, unknown>) => {
    if (record?.event === 'handoff_entry') entries.push(record);
    if (record?.event === 'agent_boot') boots.push(record);
  });
  const sql = sqlStorage();
  const current = plan();
  const instanceId = deriveRuntimePlanInstanceId(current);
  const input = createSlackTurnInput({ turnJobId: 'turn_woken', instanceId, runtimePlan: current });
  const Agent = agentObject(sql);
  const wokenAt = Date.now() - 1_500;
  const object = new Agent({ id: { name: instanceId } }, {});
  await object.chickpeaWake(wokenAt, 'turn_woken');
  assert.deepEqual(sql.db.prepare('SELECT name FROM sqlite_master').all(), [], 'the wake writes nothing');
  assert.equal(object.started, 0, 'the wake runs no start');

  await object.chickpeaStageTurnInput(serializeSlackTurnInput(input), Date.now());
  assert.equal(parseSlackTurnInput(readStagedTurnInputJson(sql, 'turn_woken')).turnJobId, 'turn_woken');
  await import('../src/observability/handoff-timing.ts');
  const entry = entries.find(r => r.turnRef === opaqueTurnRef('turn_woken'));
  assert.ok(entry);
  assert.equal(entry.method, 'agent_wake');
  assert.equal(entry.objectFirst, true);
  assert.equal(typeof entry.isolateFirst, 'boolean');
  assert.ok(Number(entry.enteredAt) >= Number(entry.constructedAt));
  assert.equal(boots.length, 1, 'staging reuses the activation the wake made');
  assert.equal(boots[0]?.firstMethod, 'wake');
  assert.equal(boots[0]?.turnRef, opaqueTurnRef('turn_woken'));
  assert.ok(Number(boots[0]?.sentToConstructMs) >= 1_500, 'the activation is timed from the wake');

  const calls: unknown[][] = [];
  const binding = {
    idFromName: (name: string) => `id:${name}`,
    get: (id: string) => ({
      async setName(name: string) { calls.push(['setName', id, name]); },
      async chickpeaWake(...args: unknown[]) { calls.push(['wake', id, ...args]); },
      async chickpeaStageTurnInput() { calls.push(['stage', id]); },
    }),
  };
  await wakeSlackAgentObject({ FLUE_AGENT: binding }, 'FLUE_AGENT', instanceId, 'turn_woken');
  assert.equal(calls.length, 1, 'the wake is the one call');
  assert.deepEqual([calls[0]![0], calls[0]![1], typeof calls[0]![2], calls[0]![3]],
    ['wake', `id:${instanceId}`, 'number', 'turn_woken'], 'addressed by name, as staging addresses it');
  await assert.rejects(wakeSlackAgentObject({}, 'FLUE_AGENT', instanceId), /unavailable/);
});

test('staging a turn loads the connector details its render reads', async () => {
  const policy = {
    kind: 'managed' as const, adapterId: 'composio', toolkit: 'pagerduty',
    principalRef: 'principal_stage', accountRef: 'account_stage',
    allowedCapabilities: ['pagerduty.fetch_incident_list'],
  };
  const connection: EffectiveConnectionAccount = {
    account: {
      id: 'pagerduty-account', workspaceId: 'T_CONT', revision: 1, ownerKind: 'team',
      createdByMembershipId: 'membership_alice', providerId: 'pagerduty', label: 'On call', policy,
      secretRefId: 'secret_stage', lifecycle: 'ready', createdAt: 1, updatedAt: 1,
    },
    binding: {
      agentId: AGENT.id, connectionAccountId: 'pagerduty-account', providerId: 'pagerduty',
      allowedCapabilities: policy.allowedCapabilities, enabled: true, createdAt: 1, updatedAt: 1,
    },
    policy,
    scope: 'team',
  };
  const current = compileRuntimePlanV2({
    turn: turn(), assignment: assignment(), instructions: AGENT.instructions, memoryEpoch: 1,
    effectiveConnections: [connection],
  });
  assert.deepEqual(current.managedConnections?.map(({ toolkit }) => toolkit), ['pagerduty']);
  assert.throws(() => requireConnectorDetails(['pagerduty']), CapabilityNotLoadedError);
  const input = createSlackTurnInput({
    turnJobId: 'turn_stage_details', instanceId: deriveRuntimePlanInstanceId(current), runtimePlan: current,
  });
  const Agent = agentObject(sqlStorage());
  await new Agent({ id: { name: input.instanceId } }, {}).chickpeaStageTurnInput(serializeSlackTurnInput(input));
  assert.equal(requireConnectorDetails(['pagerduty']).get('pagerduty')?.manifest?.toolkit, 'pagerduty');
});

test('an Agent object loads its staged turns\' connector details when it starts', async () => {
  const sql = sqlStorage();
  assert.deepEqual(stagedConnectionToolkits(sql), []);
  const stage = (turnJobId: string, runtimePlan: unknown) => sql.exec(
    'INSERT INTO chickpea_turn_inputs (turn_job_id, input_json, staged_at) VALUES (?, ?, ?)',
    turnJobId, JSON.stringify({ turnJobId, runtimePlan }), 1,
  );
  stage('turn_zoom', { managedConnections: [{ toolkit: 'zoom' }, { toolkit: 'zoom' }] });
  stage('turn_without_connections', {});
  assert.deepEqual(stagedConnectionToolkits(sql), ['zoom']);
  assert.throws(() => requireConnectorDetails(['zoom']), CapabilityNotLoadedError);
  const Agent = agentObject(sql);
  const object = new Agent({ id: { name: 'thread_instance' } }, {});
  await object.onStart();
  assert.equal(object.started, 1, "the Agents SDK's own start still runs");
  assert.equal(requireConnectorDetails(['zoom']).get('zoom')?.manifest?.toolkit, 'zoom');
});

test('a continuing turn sends only rows after the watermark, edits since, and never its own replies', () => {
  const context: SlackTurnContext = {
    mode: 'thread',
    truncated: false,
    degradations: [],
    messages: [
      { ts: '1788000000.000100', userId: 'U_ALICE', text: 'Root question', isTrigger: false, role: 'human' },
      { ts: '1788000000.000150', userId: 'Agent a', text: 'Earlier answer', isTrigger: false, role: 'agent' },
      { ts: '1788000000.000180', userId: 'U_CAROL', text: 'Edited later', isTrigger: false, role: 'human', contentVersionTs: '1788000000.000250' },
      { ts: '1788000000.000220', userId: 'U_CAROL', text: 'Carol chimes in', isTrigger: false, role: 'human' },
      { ts: '1788000000.000230', userId: 'Agent a', text: 'Newer reply', isTrigger: false, role: 'agent' },
      { ts: '1788000000.000300', userId: 'U_BOB', text: 'What did we decide?', isTrigger: true, role: 'human' },
    ],
  };
  const since = slackContextSinceWatermark(context, '1788000000.000200');
  assert.deepEqual(since.messages.map(({ text }) => text), ['Edited later', 'Carol chimes in', 'What did we decide?']);
});

test('the continuity note names a new speaker, guards personal results in shared threads, and narrates memory and configuration changes', () => {
  const before = plan();
  const now = plan({
    turn: { userId: 'U_BOB', actorMembershipId: 'membership_bob' },
    memoryEpoch: 2,
    assignment: { agent: { ...structuredClone(AGENT), revision: 2 } },
  });
  const note = threadContinuityNote({
    previous: { messageTs: '1788000000.000200', slackUserId: 'U_ALICE', runtimePlan: before },
    plan: now,
    turn: { userId: 'U_BOB' },
    sharedThread: true,
    memory: 'instructions',
  });
  assert.ok(note);
  assert.match(note, /from <@U_BOB>.*answered <@U_ALICE>/);
  assert.match(note, /personal connected accounts/);
  assert.match(note, /configuration was changed/);
  assert.match(note, /memory was updated since your previous turn\. The memory in your current instructions is authoritative/);
  const memoryLine = (memory: Parameters<typeof threadContinuityNote>[0]['memory']) => threadContinuityNote({
    previous: { messageTs: '1788000000.000200', slackUserId: 'U_ALICE', runtimePlan: before },
    plan: plan({ memoryEpoch: 2 }),
    turn: { userId: 'U_ALICE' },
    sharedThread: false,
    memory,
  });
  assert.match(memoryLine('cleared') ?? '', /memory was cleared since your previous turn\. Earlier Agent memory blocks in this thread no longer apply/);
  assert.equal(memoryLine('prompt'), undefined, 'the block in the prompt says that it replaces earlier ones');

  const direct = threadContinuityNote({
    previous: { messageTs: '1788000000.000200', slackUserId: 'U_ALICE', runtimePlan: before },
    plan: before,
    turn: { userId: 'U_ALICE' },
    sharedThread: false,
    memory: 'held',
  });
  assert.equal(direct, undefined, 'nothing changed, nothing is said');
  const dmSpeaker = threadContinuityNote({
    previous: { messageTs: '1788000000.000200', slackUserId: 'U_ALICE' },
    plan: before,
    turn: { userId: 'U_BOB' },
    sharedThread: false,
    memory: 'held',
  });
  assert.doesNotMatch(dmSpeaker ?? '', /personal connected accounts/);
});

test('a turn frozen before thread continuity still dispatches to its plan-addressed instance, then the thread rotates once', async () => {
  const { openStateDb } = await import('../src/state/node-state-db.ts');
  const { TurnJobStoreLogic } = await import('../src/slack/turn-jobs.ts');
  const db = openStateDb(':memory:');
  try {
    const jobs = new TurnJobStoreLogic(db, () => 1_900_000_000_000);
    const legacyTurn = turn();
    const current = plan();
    const legacyId = deriveLegacyRuntimePlanInstanceId(current);
    jobs.enqueue({ id: 'turn_old', evtKey: 'evt_old', msgKey: 'msg_old', turn: legacyTurn, assignment: assignment() });
    db.run('UPDATE turn_jobs SET runtime_plan_json = ?, agent_instance_id = ? WHERE id = ?',
      JSON.stringify(current), legacyId, 'turn_old');
    const envelope = jobs.prepareFlueDispatch('turn_old', 'Old prompt', { generation: 'turn_old' });
    assert.equal(envelope.instanceId, legacyId);
    assert.ok(envelope.initialData);
    const uid = `inst_${'0'.repeat(25)}1`;
    jobs.recordFlueReceipt('turn_old', { uid, submissionId: 'submission_old', acceptedAt: new Date(0).toISOString() });
    jobs.markDelivered('turn_old');

    // The next turn derives the thread instance: no continuation into the
    // legacy transcript, and its dispatch rotates the binding.
    const nextTurn = turn({ messageTs: '1788000000.000300', eventId: 'E_NEXT' });
    jobs.enqueue({ id: 'turn_new', evtKey: 'evt_new', msgKey: 'msg_new', turn: nextTurn, assignment: assignment() });
    const decision = jobs.freezeRuntimePlan('turn_new', plan({ turn: { messageTs: '1788000000.000300' } }));
    assert.equal(decision.instanceId, deriveRuntimePlanInstanceId(current));
    assert.equal(
      jobs.getThreadContinuation(current.conversation.continuityKey, decision.instanceId, '1788000000.000300'),
      undefined,
    );
    const next = jobs.prepareFlueDispatch('turn_new', 'New prompt', { generation: 'turn_new' });
    assert.ok(next.initialData, 'the thread instance is created');
    assert.deepEqual(next.previousBinding, { instanceId: legacyId, uid });
    jobs.recordFlueReceipt('turn_new', { uid: `inst_${'0'.repeat(25)}2`, submissionId: 'submission_new', acceptedAt: new Date(0).toISOString() });
    jobs.markDelivered('turn_new');

    const continuation = jobs.getThreadContinuation(current.conversation.continuityKey, decision.instanceId, '1788000000.000400');
    assert.equal(continuation?.messageTs, '1788000000.000300');
    assert.equal(continuation?.slackUserId, 'U_ALICE');
    assert.equal(continuation?.runtimePlan?.conversation.continuityKey, current.conversation.continuityKey);
  } finally {
    db.close();
  }
});

// Only plans with a stored route use the early-start mirror.
function routedPlan(overrides: Parameters<typeof plan>[0] = {}) {
  return plan({ ...overrides, assignment: { ...overrides.assignment, modelRoute: routeFor('openai', 'workspace-key')! } });
}

test('the change-tool mirror follows the pinned receipt across a settlement crash and never falls back', async () => {
  const { openStateDb } = await import('../src/state/node-state-db.ts');
  const { TurnJobStoreLogic } = await import('../src/slack/turn-jobs.ts');
  const db = openStateDb(':memory:');
  try {
    const uid = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const { continuityKey } = routedPlan().conversation;
    // A previous installation holds a binding but has no mirror column.
    db.exec('CREATE TABLE slack_agent_bindings (continuity_key TEXT PRIMARY KEY, instance_id TEXT NOT NULL, uid TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    db.run('INSERT INTO slack_agent_bindings VALUES (?, ?, ?, ?)', continuityKey, deriveRuntimePlanInstanceId(routedPlan()), uid, Date.now());
    let clock = Date.now();
    let jobs = new TurnJobStoreLogic(db, () => ++clock);
    const dispatch = (id: string, expected?: boolean) => {
      jobs.enqueue({ id, evtKey: 'evt_' + id, msgKey: 'msg_' + id, turn: turn(), assignment: assignment() });
      jobs.freezeRuntimePlan(id, routedPlan());
      const envelope = jobs.prepareFlueDispatch(id, 'Question', { generation: id });
      assert.equal(envelope.schemaVersion, 2);
      assert.equal(envelope.uid, uid);
      assert.equal(envelope.workspaceChangeToolsKept, expected);
      assert.deepEqual(jobs.getDispatchEnvelope(id), envelope);
      assert.equal(jobs.getAgentBinding(continuityKey)?.workspaceChangeToolsKept, undefined);
      jobs.recordFlueReceipt(id, { uid, submissionId: id, acceptedAt: new Date(0).toISOString() });
    };
    const completed = {
      outcome: 'completed', settledAt: 1,
      result: { text: 'Answer', requestedModel: null, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported' },
    } as const;
    dispatch('legacy');
    jobs.recordFlueSettlement('legacy', completed);
    assert.deepEqual(jobs.getFlueSettlement('legacy'), completed);
    jobs.markDelivered('legacy');
    dispatch('plain');
    jobs.recordFlueSettlement('plain', { ...completed, workspaceChangeToolsKept: false });
    jobs.markDelivered('plain');
    dispatch('activate', false);
    const activated = { ...completed, workspaceChangeToolsKept: true };
    jobs.recordFlueSettlement('activate', activated);
    jobs = new TurnJobStoreLogic(db, () => ++clock);
    assert.equal(jobs.getAgentBinding(continuityKey)?.workspaceChangeToolsKept, true);
    jobs.recordFlueSettlement('activate', activated);
    jobs.markDelivered('activate');
    dispatch('interrupted', true);
    jobs.recordFlueSettlement('interrupted', { outcome: 'aborted', failureKind: 'agent', settledAt: 2 });
    jobs.markDelivered('interrupted');
    dispatch('unknown');
    db.run('UPDATE slack_agent_bindings SET uid = ?, mirror_job_id = ?', 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAW', 'activate');
    assert.equal(jobs.getAgentBinding(continuityKey)?.workspaceChangeToolsKept, undefined);
  } finally {
    db.close();
  }
});

test('late receipts, retries, edits, handoffs and rotation cannot restore an older false mirror', async t => {
  const { openStateDb } = await import('../src/state/node-state-db.ts');
  const { TurnJobStoreLogic, turnStopThreadKey } = await import('../src/slack/turn-jobs.ts');
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  let clock = Date.now();
  const jobs = new TurnJobStoreLogic(db, () => ++clock);
  const uid = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const rotatedUid = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const key = routedPlan().conversation.continuityKey;
  const pointer = () => db.get('SELECT mirror_job_id FROM slack_agent_bindings WHERE continuity_key = ?', key)?.mirror_job_id;
  const prepare = (id: string, candidate = routedPlan(), owner = assignment()) => {
    jobs.enqueue({ id, evtKey: 'evt_' + id, msgKey: 'msg_' + id, turn: turn(), assignment: owner });
    jobs.freezeRuntimePlan(id, candidate);
    const envelope = jobs.prepareFlueDispatch(id, 'Question', { generation: id });
    assert.equal(envelope.schemaVersion, 2);
    return envelope;
  };
  const receipt = (id: string, incarnation = uid) => jobs.recordFlueReceipt(id, {
    uid: incarnation, submissionId: id, acceptedAt: new Date(0).toISOString(),
  });
  const settle = (id: string, kept: boolean, repair = false) => jobs.recordFlueSettlement(id, {
    outcome: 'completed', settledAt: clock, workspaceChangeToolsKept: kept, fileRepairRequested: repair,
    result: { text: 'Answer', requestedModel: null, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported' },
  });
  const bits = (binding: { workspaceChangeToolsKept?: boolean; fileRepairRequested?: boolean } | undefined) =>
    [binding?.workspaceChangeToolsKept, binding?.fileRepairRequested];
  assert.equal(prepare('seed').uid, null);
  receipt('seed');
  settle('seed', false);
  jobs.markDelivered('seed');
  const older = prepare('older');
  assert.deepEqual(bits(older), [false, false]);
  assert.deepEqual(bits(prepare('newer')), [undefined, undefined]);
  receipt('newer');
  settle('newer', true, true);
  assert.deepEqual(jobs.prepareFlueDispatch('older', 'Question', { generation: 'retry' }), older);
  receipt('older');
  settle('older', false);
  assert.equal(pointer(), 'newer');
  assert.deepEqual(bits(jobs.getAgentBinding(key)), [true, true]);
  // An older writer can leave a stale pointer. Reject even a valid receipt.
  db.run("UPDATE slack_agent_bindings SET mirror_job_id = 'older'");
  assert.deepEqual(bits(jobs.getAgentBinding(key)), [undefined, undefined]);
  db.run("UPDATE slack_agent_bindings SET mirror_job_id = 'newer'");
  jobs.markDelivered('older');
  jobs.markDelivered('newer');
  const edited = assignment({ agent: { ...AGENT, revision: 2, instructions: 'Updated' } });
  assert.deepEqual(bits(prepare('edited', routedPlan({ assignment: edited, instructions: 'Updated' }), edited)), [true, true]);
  receipt('edited');
  settle('edited', true);
  jobs.markDelivered('edited');
  const guest = assignment({ threadGuest: true, agentId: 'guest', agent: { ...AGENT, id: 'guest' } });
  const other = prepare('guest', routedPlan({ assignment: guest }), guest);
  assert.equal(other.uid, null);
  assert.deepEqual(bits(other), [undefined, undefined]);
  receipt('guest', rotatedUid);
  settle('guest', false);
  jobs.markDelivered('guest');
  assert.deepEqual(bits(jobs.getAgentBinding(key)), [true, false]);
  for (const outcome of ['failed', 'aborted'] as const) {
    prepare(outcome);
    receipt(outcome);
    jobs.recordFlueSettlement(outcome, { outcome, failureKind: 'agent', settledAt: clock });
    assert.deepEqual(bits(jobs.getAgentBinding(key)), [undefined, undefined]);
    jobs.markDelivered(outcome);
  }
  prepare('stopped');
  receipt('stopped');
  jobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(turn(), assignment()), source: 'typed',
    stopperUserId: 'U_ALICE', cutoffTs: '1788000000.000300' });
  settle('stopped', false);
  assert.deepEqual(bits(jobs.getAgentBinding(key)), [undefined, undefined]);
  jobs.finishStop('stopped', 'released');
  jobs.markDelivered('stopped');
  const rotated = prepare('rotated', compileRuntimePlanV2({
    turn: turn(), assignment: assignment(), instructions: AGENT.instructions, memoryEpoch: 1, continuityPolicy: 'rotated',
  }));
  assert.equal(rotated.uid, null);
  assert.equal(rotated.freshInstance, undefined);
  assert.deepEqual(bits(rotated), [undefined, undefined]);
  receipt('rotated', rotatedUid);
  settle('rotated', false);
  assert.equal(pointer(), 'rotated');
  const returning = prepare('returning');
  assert.equal(returning.uid, null);
  assert.equal(returning.freshInstance, undefined);
  assert.deepEqual(bits(returning), [undefined, undefined]);
  const reconciled = jobs.reconcileFlueExistingInstance('returning', uid);
  assert.equal(reconciled.schemaVersion, 2);
  assert.deepEqual(bits(reconciled), [undefined, undefined]);
});

test('only the winning first dispatch of a recent Slack root proves a fresh instance', async t => {
  const { openStateDb } = await import('../src/state/node-state-db.ts');
  const { TurnJobStoreLogic, TURN_JOB_TTL_MS } = await import('../src/slack/turn-jobs.ts');
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const now = 1_788_000_060_000;
  const jobs = new TurnJobStoreLogic(db, () => now);
  const root = (channelId: string, overrides: Partial<NormalizedSlackTurn> = {}) =>
    turn({ channelId, threadTs: '1788000000.000200', contextMode: 'channel_history', ...overrides });
  const enqueue = (id: string, message: NormalizedSlackTurn, owner = assignment({ channelId: message.channelId })) => {
    jobs.enqueue({ id, evtKey: 'evt_' + id, msgKey: 'msg_' + id, turn: message, assignment: owner });
    return (policy?: string) => {
      jobs.freezeRuntimePlan(id, compileRuntimePlanV2({
        turn: message, assignment: owner, instructions: AGENT.instructions, memoryEpoch: 1,
        ...(policy ? { continuityPolicy: policy } : {}),
      }));
      const envelope = jobs.prepareFlueDispatch(id, 'Question', { generation: id });
      assert.equal(envelope.schemaVersion, 2);
      return envelope;
    };
  };
  const first = enqueue('root', root('C_ROOT'));
  assert.equal(first().freshInstance, true);
  assert.equal(first().freshInstance, undefined, 'a retry never reuses creation proof');
  const reconciled = jobs.reconcileFlueExistingInstance('root', 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV');
  assert.equal(reconciled.schemaVersion, 2);
  assert.equal(reconciled.freshInstance, undefined);
  const dm = root('D_ROOT', { source: 'dm_message', sessionThreadTs: 'dm', contextMode: 'dm_history' });
  assert.equal(enqueue('dm', dm)().freshInstance, true);
  const { runtimeContract: _, ...legacy } = assignment({ channelId: 'D_LEGACY' });
  assert.equal(enqueue('legacy', { ...dm, channelId: 'D_LEGACY' }, legacy)().freshInstance, undefined);
  const old = ((now - TURN_JOB_TTL_MS) / 1000).toFixed(6);
  assert.equal(enqueue('old', root('C_OLD', { threadTs: old, messageTs: old }))().freshInstance, undefined);
  assert.equal(enqueue('reply', turn())().freshInstance, undefined);
  assert.equal(enqueue('edit', root('C_EDIT', {
    edit: { editedTs: '1788000010.000200', previousText: 'Before.' },
  }))().freshInstance, undefined);
  assert.equal(enqueue('other_policy', root('C_POLICY'))('other').freshInstance, undefined);
  const failed = root('C_FAILED');
  enqueue('failed', failed)(); // Sent, then lost the receipt before settlement.
  const after = enqueue('after', failed)();
  assert.equal(after.uid, null);
  assert.equal(after.freshInstance, undefined);
  const prior = root('C_PRIOR');
  enqueue('prior', prior); // Even an earlier job that has no plan yet defeats the proof.
  assert.equal(enqueue('second', prior)().freshInstance, undefined);
});

test('only a matching Agent build persists an early reference and a conflicting stage cannot confirm it', async () => {
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const early = {
    executionId: crypto.randomUUID(), permit: 1 as const, lastInputAt: 1, attachBy: 2, expiresAt: 3,
    digests: submissionDigests({ instructions: 'a', tools: [], user: 'b',
      signals: { model: 'model', harness: 'test', effort: null } }),
  };
  const runtimePlan = plan();
  const instanceId = deriveRuntimePlanInstanceId(runtimePlan);
  for (const build of ['same', 'different', undefined]) {
    const sql = sqlStorage();
    const Agent = agentObject(sql);
    const object = new Agent({ id: { name: instanceId } }, {});
    let reads = 0;
    Object.assign(object, { env: { get CF_VERSION_METADATA() {
      return { id: ++reads === 1 ? build : 'rotated' };
    } } });
    const input = createSlackTurnInput({ turnJobId: 'candidate', instanceId, runtimePlan });
    const env = { FLUE: { idFromName: () => instanceId, get: () => object } };
    assert.equal(await stageSlackTurnInputOnAgentObject(env, 'FLUE', { ...input, early }, 'same'), build);
    assert.equal(reads, 1);
    reads = 0;
    const held = parseSlackTurnInput(readStagedTurnInputJson(sql, 'candidate'));
    assert.deepEqual(held.early, build === 'same' ? early : undefined);
    if (build === 'same') {
      await assert.rejects(stageSlackTurnInputOnAgentObject(env, 'FLUE',
        { ...input, early: { ...early, executionId: crypto.randomUUID() } }, 'same'), /Conflicting early engine stage/);
    }
  }
});

test('a held Agent can stage ordinary turns but never receives a native plan', async () => {
  const runtimePlan = plan();
  const input = createSlackTurnInput({ turnJobId: 'held', instanceId: deriveRuntimePlanInstanceId(runtimePlan), runtimePlan });
  let stages = 0;
  let accepts = false;
  const object = {
    async chickpeaWake() { return accepts ? true : undefined; },
    async chickpeaStageTurnInput(json: string) {
      stages++;
      const staged = JSON.parse(json);
      if (accepts) return 'new';
      // 803d7fb1 agents/turn-input.ts:139 and agents/runtime-plan.ts:2022.
      const keys = ['schemaVersion', 'turnJobId', 'instanceId', 'runtimePlan', 'memoryBlock', 'submissionId', 'observation', 'turnEnvelope'];
      assert.ok(Object.keys(staged).every(key => keys.includes(key)));
      assert.notEqual(staged.runtimePlan.runtimeModelRoute?.source, 'native_engine');
      parseSlackTurnInput(json);
    },
  };
  const env = { FLUE: { idFromName: () => input.instanceId, get: () => object } };
  await stageSlackTurnInputOnAgentObject(env, 'FLUE', input);
  const native = { ...input, runtimePlan: { ...input.runtimePlan,
    runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' } as const } };
  await assert.rejects(stageSlackTurnInputOnAgentObject(env, 'FLUE', native), /lacks engine support/);
  assert.equal(stages, 1);
  accepts = true;
  assert.equal(await stageSlackTurnInputOnAgentObject(env, 'FLUE', native), 'new');
  assert.equal(stages, 2);
});

test('native workspace staging needs a direct-tool reader and still accepts old native writers', async () => {
  const native = (codingWorkspace: boolean) => compileRuntimePlanV2({
    turn: turn(), assignment: assignment({ model: 'openai/gpt-5.5' }), instructions: 'Answer.', memoryEpoch: 1,
    runtimeModel: 'codex/gpt-5.5', runtimeModelRoute: { source: 'native_engine', engine: 'codex' }, codingWorkspace,
  });
  const input = (runtimePlan: RuntimePlanV2) => createSlackTurnInput({
    turnJobId: 'coding', instanceId: deriveRuntimePlanInstanceId(runtimePlan), runtimePlan,
  });
  const previous = input(native(false));
  const current = input(native(true));
  const held: string[] = [];
  const env = (object: unknown) => ({ FLUE: { idFromName: (id: string) => id, get: () => object } });
  // The first native reader returned true for every wake and delegated on every writable plan.
  const old = env({
    async chickpeaWake() { return true; },
    async chickpeaStageTurnInput(json: string) { held.push(json); },
  });
  await assert.rejects(stageSlackTurnInputOnAgentObject(old, 'FLUE', current), /lacks engine support/);
  assert.equal(held.length, 0);
  await stageSlackTurnInputOnAgentObject(old, 'FLUE', previous);
  assert.equal(held.length, 1);
  for (const writer of [previous, current]) {
    const sql = sqlStorage();
    const Agent = agentObject(sql);
    const reader = new Agent({ id: { name: writer.instanceId } }, {});
    if (writer === previous) {
      assert.equal(await reader.chickpeaWake(Date.now(), writer.turnJobId), true);
      await reader.chickpeaStageTurnInput(held[0]!);
    } else {
      await stageSlackTurnInputOnAgentObject(env(reader), 'FLUE', writer);
    }
    assert.deepEqual(parseSlackTurnInput(readStagedTurnInputJson(sql, writer.turnJobId)).runtimePlan, writer.runtimePlan);
  }
});

test('a history-aware Agent advertises support only to runners that ask for it', async () => {
  const Agent = agentObject(sqlStorage());
  const object = new Agent({ id: { name: 'history' } }, {});
  const wake = (...args: unknown[]) => Reflect.apply(object.chickpeaWake, object, args);
  assert.equal(await wake(1, 'old'), true);
  assert.equal(await wake(1, 'old', 'direct'), 'direct');
  assert.equal(await wake(1, 'new', undefined, true), 'history');
});

test('history support is checked on the specific Agent object, including a guest and a held reader', async t => {
  const owner = deriveRuntimePlanInstanceId(plan());
  const guest = deriveRuntimePlanInstanceId(plan({
    assignment: { threadGuest: true, agentId: 'guest', agent: { ...AGENT, id: 'guest' } },
  }));
  assert.notEqual(owner, guest);
  const Agent = agentObject(sqlStorage());
  const current = new Agent({ id: { name: owner } }, {});
  const old = { async chickpeaWake() { return true; } };
  const visited: string[] = [];
  const env = { FLUE: { idFromName: (name: string) => name, get(name: string) {
    visited.push(name);
    return name === owner ? current : old;
  } } };
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
  const input = await import('../src/agents/turn-input.ts');
  assert.ok('agentReadsHistory' in input, 'no negotiation before thinning Slack rows');
  assert.equal(await input.agentReadsHistory(env, 'FLUE', owner, 'a'), true);
  assert.equal(await input.agentReadsHistory(env, 'FLUE', guest, 'b'), false);
  assert.deepEqual(visited, [owner, guest]);
});
