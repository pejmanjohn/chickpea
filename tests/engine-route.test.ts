import assert from 'node:assert/strict';
import { test } from 'node:test';

import { activateModelCatalog, resetModelCatalogActivationForTests } from '../src/model-catalog/catalog.ts';
import { engineRouteFor, engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineSandboxId, parseEngineRoutes, type EngineRoute } from '../src/sandbox/native/engine-config.ts';
import { compileRuntimePlanV2, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { opaqueId } from '../src/work/admission.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const AGENT = 'agent_engine';
const OWNER = 'membership_owner';
const MODEL = 'anthropic/claude-sonnet-4-6';
const funding = { kind: 'engine', comparison: '', ownerMembershipId: OWNER, engine: 'claude-code',
  modelPin: MODEL, agentRevision: 1, createdAt: 1, updatedAt: 1 } as const;
const ROUTE: EngineRoute = { engine: 'claude-code' };

function laneEnv(overrides: Record<string, unknown> = {}): PlatformEnv {
  return {
    ENGINE: unusedEngineBinding,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([ROUTE]),
    ...overrides,
  };
}

async function errorLines(run: () => Promise<void>): Promise<unknown[]> {
  const original = console.error;
  const lines: unknown[] = [];
  console.error = (...args: unknown[]) => { lines.push(args); };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

// Runs first: the line is once per isolate, and this file is one isolate.
// Defect caught: a misconfigured lane logging on every turn, or logging
// content (the variable, an Agent id, a model) instead of a reason.
test('an engine that cannot run logs one content-free line per isolate, and a working one logs nothing', async () => {
  const lines = await errorLines(() => withCloudflareUserAgent(async () => {
    assert.ok(engineRouteFor(laneEnv(), AGENT, MODEL));
    assert.equal(engineRouteFor(laneEnv({ CHICKPEA_NATIVE_ENGINES: '[{"agentId":' }), AGENT, MODEL), undefined);
    assert.equal(engineRouteFor(laneEnv({ ENGINE: undefined }), AGENT, MODEL), undefined);
    assert.equal(engineRouteFor(laneEnv(), AGENT, 'openai/gpt-5.4'), undefined);
  }));
  assert.deepEqual(lines, [[{ event: 'chickpea.native_engine.unavailable', reason: 'invalid_variable' }]]);
});

// Defect caught: a typo or a hand-edited variable naming a wrong shape, an
// unknown engine, or one harness twice, and an engine being chosen anyway.
test('the variable parses only as an array of exact routes, each harness once', () => {
  assert.deepEqual(parseEngineRoutes(JSON.stringify([ROUTE])), [ROUTE]);
  const other = { engine: 'codex' };
  assert.deepEqual(parseEngineRoutes(JSON.stringify([ROUTE, other])), [ROUTE, other]);
  for (const invalid of [
    '', 'not json', '{', 'null', '{}', JSON.stringify(ROUTE),
    JSON.stringify([{ ...ROUTE, agentId: 7 }]),
    JSON.stringify([{ ...ROUTE, agentId: '' }]),
    JSON.stringify([{ ...ROUTE, ownerMembershipId: null }]),
    JSON.stringify([{ agentId: AGENT, engine: 'claude-code' }]),
    JSON.stringify([{ ...ROUTE, engine: 'unknown' }]),
    JSON.stringify([{ ...ROUTE, extra: true }]),
    // Two entries for one harness refuse the whole variable, even when they agree.
    JSON.stringify([ROUTE, { ...ROUTE, ownerMembershipId: 'membership_other' }]),
    JSON.stringify([ROUTE, ROUTE]),
  ]) {
    assert.deepEqual(parseEngineRoutes(invalid), [], invalid);
  }
  assert.deepEqual(parseEngineRoutes(undefined), []);
  assert.deepEqual(parseEngineRoutes(42), []);
});

// Defect caught: an engine route on Node, on a deployment serving many
// installations, without the engine binding, for an Agent the variable
test('a route needs every precondition; any one missing gives none', async () => {
  assert.equal(engineRouteFor(laneEnv(), AGENT, MODEL), undefined, 'not the Cloudflare target');
  await withCloudflareUserAgent(async () => {
    assert.deepEqual(engineRouteFor(laneEnv(), AGENT, MODEL), ROUTE);
    assert.deepEqual(engineRouteFor(laneEnv(), 'agent_other', MODEL), ROUTE);
    const missing: Array<[string, PlatformEnv | undefined, string, string]> = [
      ['no env', undefined, AGENT, MODEL],
      ['no variable', laneEnv({ CHICKPEA_NATIVE_ENGINES: undefined }), AGENT, MODEL],
      ['empty variable', laneEnv({ CHICKPEA_NATIVE_ENGINES: '' }), AGENT, MODEL],
      ['malformed variable', laneEnv({ CHICKPEA_NATIVE_ENGINES: 'claude-code' }), AGENT, MODEL],
      ['no namespace get', laneEnv({ ENGINE: { idFromName() {} } }), AGENT, MODEL],
      ['no namespace naming', laneEnv({ ENGINE: { get() {} } }), AGENT, MODEL],
      ['no engine binding', laneEnv({ ENGINE: undefined }), AGENT, MODEL],
      ['serving many installations', laneEnv({ CHICKPEA_TENANCY: 'installation' }), AGENT, MODEL],
      ['malformed tenancy', laneEnv({ CHICKPEA_TENANCY: 'many' }), AGENT, MODEL],
      ['an OpenAI model', laneEnv(), AGENT, 'openai/gpt-5.4'],
      ['a provider named like Anthropic', laneEnv(), AGENT, 'anthropic-compatible/claude'],
      ['an Anthropic prefix with no model id', laneEnv(), AGENT, 'anthropic/'],
    ];
    for (const [label, env, agentId, model] of missing) {
      assert.equal(engineRouteFor(env, agentId, model), undefined, label);
    }
  });
});

test('turn addresses are separate from old Agent names, other turns and installations', () => {
  const id = engineSandboxId('job');
  assert.notEqual(id, opaqueId('engine', 'job'));
  assert.match(id, /^turn\/v2\/[0-9a-f]{64}$/);
  assert.equal(engineSandboxId('job'), id);
  assert.notEqual(engineSandboxId('other'), id);
  assert.notEqual(engineSandboxId('job', 'standalone'), id);
});

function plan(model: string, runtime?: { runtimeModel: string; runtimeModelRoute?: unknown }): RuntimePlanV2 {
  const assignment: ResolvedAssignment = {
    workspaceId: 'T_ENGINE', channelId: 'D_ENGINE', agentId: AGENT, model,
    agent: {
      id: AGENT, kind: 'user', revision: 1, name: 'Engine', instructions: 'Answer.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
  const turn: NormalizedSlackTurn = {
    workspaceId: 'T_ENGINE', channelId: 'D_ENGINE', channelType: 'im', eventId: 'Ev_ENGINE', text: 'Hello',
    userId: 'U_OWNER', actorMembershipId: OWNER, messageTs: '1790300000.000100', threadTs: '1790300000.000100',
    source: 'dm_message', contextMode: 'thread',
  };
  return compileRuntimePlanV2({
    turn, assignment, instructions: 'Answer.', memoryEpoch: 1,
    ...(runtime as Pick<RuntimePlanV2, 'runtimeModel' | 'runtimeModelRoute'>),
  });
}

// Defect caught: a native plan that a TurnJob row or an Agent object's
// staged input cannot read back, or reads back changed.
test('a native plan round-trips byte for byte', () => {
  const native = plan(MODEL, engineRuntimeModel(ROUTE, MODEL));
  assert.equal(native.runtimeModel, 'claude-code/claude-sonnet-4-6');
  assert.deepEqual(native.runtimeModelRoute, { source: 'native_engine', engine: 'claude-code' });
  const stored = JSON.stringify(native);
  assert.equal(JSON.stringify(parseRuntimePlanV2(JSON.parse(stored))), stored);
});

// Defect caught: a plan that names the engine route but runs another model,
// another engine, or carries fields this release does not know.
test('Codex freezes the selected subscription model and keeps the catalog and deployment checks', async () => {
  const route = { ...ROUTE, engine: 'codex' as const };
  const choice = { ...funding, engine: route.engine, modelPin: 'openai/gpt-6.1-terra' };
  const runtime = engineRuntimeModel(route, choice.modelPin);
  assert.equal(runtime.runtimeModel, 'codex/gpt-6.1-terra');
  const frozen = plan(choice.modelPin, runtime);
  assert.equal(JSON.stringify(parseRuntimePlanV2(JSON.parse(JSON.stringify(frozen)))), JSON.stringify(frozen));
  for (const other of ['openai/gpt-malformed', MODEL]) {
    assert.throws(() => plan(other, engineRuntimeModel(route, other)), /Engine model route does not match/);
  }
  await withCloudflareUserAgent(async () => {
    for (const slug of ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      const modelPin = 'openai/' + slug;
      assert.equal(plan(modelPin, engineRuntimeModel(route, modelPin)).runtimeModel, 'codex/' + slug);
    }
  });
});

test('Codex model membership is independent of the v1 subscription lane', async t => {
  t.after(resetModelCatalogActivationForTests);
  const route = { ...ROUTE, engine: 'codex' as const };
  const env = laneEnv({ CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]) });
  const models = ['openai/gpt-938-api-only'] as const;
  activateModelCatalog({ sha256: 'a'.repeat(64), document: {
    schemaVersion: 1, revision: 1, generatedAt: '2026-11-06T00:00:00Z',
    entries: models.map(canonical => ({ canonical, lanes: { subscription: 'openai-codex-responses-standard@1' } })),
  } });
  await withCloudflareUserAgent(async () => {
    const accepts = (model: string) => engineRouteFor(env, AGENT, model);
    for (const model of models) assert.equal(accepts(model), undefined);
    assert.deepEqual(accepts('openai/gpt-6.1-terra'), route);
    assert.equal(accepts('openai/gpt-5.5'), undefined);
    assert.equal(plan('openai/gpt-5.5', engineRuntimeModel(route, 'openai/gpt-5.5')).runtimeModel, 'codex/gpt-5.5');
  });
});

test('the parser refuses a Claude route with a mismatched model or any other shape', () => {
  const engine = { source: 'native_engine', engine: 'claude-code' };
  for (const [model, runtimeModel] of [
    ['openai/gpt-5.4', 'claude-code/gpt-5.4'],
    ['openrouter/anthropic/claude-sonnet-4-6', 'claude-code/anthropic/claude-sonnet-4-6'],
    [MODEL, 'claude-code/claude-opus-4-6'],
    [MODEL, 'anthropic/claude-sonnet-4-6'],
    [MODEL, 'codex/claude-sonnet-4-6'],
  ] as const) {
    assert.throws(() => plan(model, { runtimeModel, runtimeModelRoute: engine }), /Engine model route does not match/,
      `${model} as ${runtimeModel}`);
  }
  const stored = JSON.parse(JSON.stringify(plan(MODEL, engineRuntimeModel(ROUTE, MODEL))));
  for (const runtimeModelRoute of [
    { source: 'native_engine', engine: 'unknown' },
    { source: 'native_engine' },
    { ...engine, ownerMembershipId: OWNER },
  ]) {
    assert.throws(() => parseRuntimePlanV2({ ...stored, runtimeModelRoute }), /runtimeModelRoute/);
  }
  const { runtimeModel: _omitted, ...withoutRuntimeModel } = stored;
  assert.throws(() => parseRuntimePlanV2(withoutRuntimeModel), /Engine model route does not match/);
});

// Defect caught: a native plan hashing like the Pi plan of the same Agent
// and model, so the Agent object would take one for the other.
test('the engine route is part of the plan identity', () => {
  const native = plan(MODEL, engineRuntimeModel(ROUTE, MODEL));
  const pi = plan(MODEL);
  assert.equal(pi.runtimeModelRoute, undefined);
  assert.notEqual(native.harnessRevision, pi.harnessRevision);
});
