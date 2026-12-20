import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { resolveAgentRunPlan, type AgentRunPlanRequest } from '../src/agents/run-plan-resolution.ts';
import { parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { scheduledAssignment } from '../src/routines/engine-dispatch.ts';
import { GITHUB_SETTING_KEYS } from '../src/config/github-app.ts';
import { SANDBOX_SETTING_KEYS } from '../src/config/sandbox-settings.ts';
import { codexOperatorMode, enroll, unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { fundedAssignment } from '../src/slack/turn-funding.ts';
import { freezeRuntimePlanForTurn } from '../src/slack/run-turn.ts';
import { withEnv } from './helpers/env.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import legacyFixture from './fixtures/runtime-plan/v0.1.26-attached-container.json' with { type: 'json' };
import {
  ALICE, BOB, WORKSPACE, READY_AGENT,
  SLACK_FIXTURES,
  UNREADY_AGENT,
  withRunPlanLane,
  type RunPlanLane,
  type SlackFixture,
} from './helpers/run-plan-lane.ts';

/**
 * The sha256 of each lane fixture's frozen plan JSON and its harnessRevision,
 * as ab8121aa (before engine routes) froze them. The last fixture's Agent runs
 * an Anthropic model with no key, so it fails before it has a plan.
 */
const GOLDEN: Record<string, string> = {
  'DM with Alice, by Alice':
    'aed83997c345f5b8ec832ba9e2a4608550ea5f6b4ca9b62772387ca62f532975 371f26dfadf137ce18f60498eff2dc193affff1ca6e04c99b02b9ef9edf7b4ae',
  'Channel, by Alice':
    'c4722a8e203f39959711ae5f6068ee1541152c834c462398adc85800ca9da038 e3d94c9b32a7ccdaa9f1f06300180fe11c12a4f089c328aa5997b6ece7065c70',
  'Channel, by Bob, who has no personal account':
    'f9ad3b6c37dcd4941248e3806aaddbe1ebf80b20c7eb263524b4471105ea65c2 1a33c2ffefcd10e88d1e58613459b34c6b30cca125cc551e676be8309d416673',
  'Channel, by a requester with no membership':
    'c5aaeaa327db1ba480366ab1be6b829569740ded7b9454e91e60d4cf6d8a0863 00cc98c9cae68e9ed1420789bd9260b9bb3f11057e7ed41e479968cf38aba76a',
  'DM with Alice, model with no provider key': 'error Provider anthropic needs setup before this model can run.',
};

/** The parse of each committed plan fixture, as ab8121aa read it. */
const LEGACY_GOLDEN = {
  slack: 'feecb27a95c67101974b146e6c5f2a25d45b940331af46f1d1373996d683b9af',
  routine: '0e75441cb513077c3e4a664b9d1e723838af57e7c2a4b27d7fb1221e61dac89c',
};

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const ENGINES = JSON.stringify([
  { agentId: UNREADY_AGENT, engine: 'claude-code', ownerMembershipId: 'membership_alice' },
]);
const ENGINE_LANE = { ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: ENGINES };

interface Frozen {
  request?: AgentRunPlanRequest;
  plan?: RuntimePlanV2;
  failure?: string;
}

async function freeze(lane: RunPlanLane, fixture: SlackFixture, platformEnv: PlatformEnv | undefined): Promise<Frozen> {
  const frozen: Frozen = {};
  try {
    const { decision } = await freezeRuntimePlanForTurn({
      turn: lane.turn(fixture),
      assignment: await lane.assignment(fixture.agentId, fixture.place),
      platformEnv,
      settingsStore: lane.stores.settings,
      configStore: lane.stores.config,
      memoryEpoch: Promise.resolve(3),
      resolveRunPlan: (request) => {
        frozen.request = request;
        return resolveAgentRunPlan(request);
      },
    });
    frozen.plan = decision.runtimePlan;
  } catch (error) {
    frozen.failure = `error ${(error as Error).message}`;
  }
  return frozen;
}

/** The request ab8121aa's freezeRuntimePlanForTurn built, written out from its source. */
async function requestAtBase(
  lane: RunPlanLane,
  fixture: SlackFixture,
  platformEnv: PlatformEnv | undefined,
): Promise<AgentRunPlanRequest> {
  const assignment = await lane.assignment(fixture.agentId, fixture.place);
  const turn = lane.turn(fixture);
  return {
    assignment,
    model: assignment.model!,
    workspaceId: turn.workspaceId,
    ...(turn.actorMembershipId ? { connections: { actorMembershipId: turn.actorMembershipId, config: lane.stores.config } } : {}),
    env: platformEnv,
    settings: lane.stores.settings,
    roles: lane.stores.config,
  };
}

// Defect caught: a Pi turn's plan request or plan changing when no Agent runs
// an engine: an added key (even an undefined one), a coding workspace or
// model route decided differently, or a different plan hash.
test('without an engine route, the plan request and the plan are what they were before engine routes', async () => {
  await withRunPlanLane(async (lane) => {
    const elsewhere = JSON.stringify([{ agentId: 'agent_elsewhere', engine: 'claude-code', ownerMembershipId: 'm' }]);
    for (const fixture of SLACK_FIXTURES) {
      for (const [label, env] of [
        ['no variable', lane.platformEnv(fixture)],
        ['a variable naming another Agent', { ...lane.platformEnv(fixture), ...ENGINE_LANE, CHICKPEA_NATIVE_ENGINES: elsewhere }],
        ['a malformed variable', { ...lane.platformEnv(fixture), ...ENGINE_LANE, CHICKPEA_NATIVE_ENGINES: '[' }],
      ] as const) {
        const frozen = await freeze(lane, fixture, env);
        const expected = await requestAtBase(lane, fixture, env);
        assert.deepEqual(Object.keys(frozen.request!), Object.keys(expected), `${fixture.name}, ${label}`);
        assert.deepEqual(frozen.request, expected, `${fixture.name}, ${label}`);
        const result = frozen.plan ? `${sha256(frozen.plan)} ${frozen.plan.harnessRevision}` : frozen.failure;
        assert.equal(result, GOLDEN[fixture.name], `${fixture.name}, ${label}`);
        if (frozen.plan) {
          const stored = JSON.stringify(frozen.plan);
          assert.equal(JSON.stringify(parseRuntimePlanV2(JSON.parse(stored))), stored, `${fixture.name} round-trips`);
        }
      }
    }
  });
});

// Defect caught: the parser reading a stored plan differently once it knows
// the engine route.
test('the committed plan fixtures parse exactly as before', () => {
  assert.equal(sha256(parseRuntimePlanV2(structuredClone(legacyFixture.slackTurnPlan))), LEGACY_GOLDEN.slack);
  assert.equal(sha256(parseRuntimePlanV2(structuredClone(legacyFixture.routineInitialData.runtimePlan),
    { legacyArtifactThread: 'none' })), LEGACY_GOLDEN.routine);
});

// Defect caught: an engine's Agent still resolving a provider key (so a
// keyless installation fails), bypassing workspace selection or freezing the Pi route.
test('an engine route freezes the engine model, resolves no provider key and leaves workspace selection to admission', async () => {
  await withRunPlanLane(async (lane) => {
    const fixture = SLACK_FIXTURES.find(({ agentId }) => agentId === UNREADY_AGENT)!;
    await enroll(lane.stores.config, UNREADY_AGENT);
    const frozen = await withCloudflareUserAgent(() => freeze(lane, fixture, ENGINE_LANE));
    assert.equal(frozen.failure, undefined);
    const { resolvedModel, decideCodingWorkspace, ...rest } = frozen.request!;
    const expected = await requestAtBase(lane, fixture, ENGINE_LANE);
    expected.assignment.modelAttribution = { source: 'pinned', providerId: 'anthropic' };
    assert.deepEqual(rest, expected);
    assert.deepEqual(resolvedModel, {
      runtimeModel: 'claude-code/claude-sonnet-4-6',
      runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' },
    });
    assert.equal(decideCodingWorkspace, undefined);
    assert.equal(frozen.plan!.model, 'anthropic/claude-sonnet-4-6');
    assert.equal(frozen.plan!.runtimeModel, 'claude-code/claude-sonnet-4-6');
    assert.deepEqual(frozen.plan!.runtimeModelRoute, { source: 'native_engine', engine: 'claude-code' });
    assert.equal(frozen.plan!.codingWorkspace, undefined);

    // The Pi Agent on the same lane keeps its plan request.
    const pi = SLACK_FIXTURES.find(({ agentId }) => agentId === READY_AGENT)!;
    const piFrozen = await withCloudflareUserAgent(() => freeze(lane, pi, ENGINE_LANE));
    assert.deepEqual(piFrozen.request, await requestAtBase(lane, pi, ENGINE_LANE));
  });
});

test('an unpinned subscription uses the newly admitted effort even with a stale thread snapshot', async () => {
  await withRunPlanLane(async lane => {
    const fixture = SLACK_FIXTURES.find(({ agentId }) => agentId === UNREADY_AGENT)!;
    const base = await lane.assignment(fixture.agentId, fixture.place);
    const { model: _, modelEffort, ...agent } = base.agent;
    const model = 'anthropic/claude-sonnet-4-6';
    const old = { ...base, agent, model, effort: 'low' as const };
    const next = fundedAssignment(old, model, { model, effort: 'high' });
    assert.equal(next.effort, 'high');
    assert.equal(fundedAssignment(next, model).effort, 'high');
    assert.equal(fundedAssignment(old, model, { model }).effort, undefined);
    assert.equal(fundedAssignment(old, model, { model: 'other', effort: 'high' }).effort, undefined);
  });
});

test('a funded plan keeps the workspace image role and teammate asks available on the ordinary control', async () => {
  await withRunPlanLane(async lane => {
    const env = ENGINE_LANE;
    const engine = SLACK_FIXTURES.find(({ agentId }) => agentId === UNREADY_AGENT)!;
    const pi = SLACK_FIXTURES.find(({ agentId }) => agentId === READY_AGENT)!;
    await enroll(lane.stores.config, UNREADY_AGENT);
    const { PROVIDER_KEY_SETTING_KEYS } = await import('../src/config/provider-keys.ts');
    await lane.stores.settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, 'sk-offline-image-decoy');
    await lane.stores.config.putWorkspaceModelRole({
      workspaceId: lane.turn(engine).workspaceId, role: 'image', modelId: 'openai/gpt-image-2.5-flare',
    }, 0);
    const named = {
      ...lane,
      assignment: async (...args: Parameters<RunPlanLane['assignment']>) => ({
        ...await lane.assignment(...args), teammates: [{ name: 'Finance', handle: 'finance', userGroupId: 'SFINANCE' }],
      }),
    };
    const ordinary = await withCloudflareUserAgent(() => freeze(named, pi, env));
    assert.equal(ordinary.plan?.imageCapability?.filled, true);
    assert.match(ordinary.plan!.instructions, /@finance/);
    const reserved = await withCloudflareUserAgent(() => freeze(named, engine, env));
    assert.deepEqual(reserved.plan?.imageCapability, ordinary.plan?.imageCapability);
    assert.match(reserved.plan!.instructions, /@finance/);
  });
});

for (const engine of ['claude-code', 'codex'] as const) {
  test(`${engine} freezes direct coding only for an eligible creator, without looking up a worker model`, async () => {
    await withEnv({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined }, () => withRunPlanLane(async lane => {
      const fixture = SLACK_FIXTURES.find(f => f.agentId === UNREADY_AGENT)!;
      const { settings, config } = lane.stores;
      const pin = engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-4-6';
      const route = { agentId: UNREADY_AGENT, engine, ownerMembershipId: ALICE };
      const env = { ...(engine === 'codex' ? codexOperatorMode : {}), ENGINE: unusedEngineBinding,
        CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), SANDBOX: {} };
      const grant = { id: 'fixture', accountLogin: 'fixture', fullName: 'fixture/example', installationId: 1, enabled: true };
      const assignment = await lane.assignment(fixture.agentId, fixture.place);
      await settings.setSetting(GITHUB_SETTING_KEYS.appId, '42');
      await settings.setSetting(SANDBOX_SETTING_KEYS.enabled, 'true');
      await config.putWorkspaceModelRole({ workspaceId: WORKSPACE, role: 'coding',
        modelId: engine === 'codex' ? 'anthropic/claude-sonnet-4-6' : 'openai/gpt-5.5' }, 0);
      await enroll(config, UNREADY_AGENT, pin, engine);
      const funding = await config.getAgentFunding(UNREADY_AGENT);
      const forbidden: string[] = [];
      const unexpected = (what: string): never => { forbidden.push(what); throw new Error(what); };
      const safeSettings = new Proxy(settings, {
        get(target, name) {
          if (name === 'getSetting' || name === 'getSettings') return (keys: string | string[]) => {
            if ([keys].flat().some(key => /^(?:model_)?provider\./.test(key))) unexpected('model key');
            return typeof keys === 'string' ? target.getSetting(keys) : target.getSettings(keys);
          };
          return Reflect.get(target, name);
        },
      });
      const resolveRunPlan = (request: AgentRunPlanRequest) => resolveAgentRunPlan({
        ...request, settings: safeSettings, resolveModel: async () => unexpected('ordinary route'),
        roles: {
          getAgentModelRole: (id, role) => role === 'coding' ? unexpected('agent coding role') : config.getAgentModelRole(id, role),
          getWorkspaceModelRole: (id, role) => role === 'coding' ? unexpected('workspace coding role') : config.getWorkspaceModelRole(id, role),
        },
      });
      const turn = lane.turn(fixture);
      const options = {
        turn, assignment: { ...assignment, agent: { ...assignment.agent, model: pin, modelEffort: 'high' as const, repositories: [grant] } },
        platformEnv: env, configStore: config, settingsStore: safeSettings, memoryEpoch: Promise.resolve(1), resolveRunPlan,
      };
      const freeze = (overrides: Partial<Parameters<typeof freezeRuntimePlanForTurn>[0]> = {}) =>
        freezeRuntimePlanForTurn({ ...options, ...overrides });
      useOfflineEngineLaneForTests(env);
      try {
        await withCloudflareUserAgent(async () => {
          assert.equal((await freeze()).decision.runtimePlan.codingWorkspace, undefined, 'no App');
          await settings.setSetting(GITHUB_SETTING_KEYS.privateKey, 'offline');
          const first = await freeze();
          const plan = first.decision.runtimePlan;
          assert.equal(plan.effort, 'high');
          assert.deepEqual(plan.codingWorkspace, { available: true });
          assert.equal(plan.modelCredential, undefined);
          assert.deepEqual(plan.runtimeModelRoute, { source: 'native_engine', engine });
          assert.deepEqual(parseRuntimePlanV2(JSON.parse(JSON.stringify(plan))), plan);
          assert.equal(first.unavailableFallback, false);
          const { SANDBOX, ...core } = env;
          const missing = await freeze({ platformEnv: core });
          assert.equal(missing.decision.runtimePlan.codingWorkspace, undefined);
          assert.equal(missing.unavailableFallback, true);
          for (const repositories of [[], [{ ...grant, enabled: false }], [{ ...grant, accountLogin: 'bad/name' }]]) {
            const result = await freeze({ assignment: { ...assignment, agent: { ...assignment.agent, repositories } } });
            assert.equal(result.decision.runtimePlan.codingWorkspace, undefined);
          }
          const scheduled = await scheduledAssignment(env, options.assignment, ALICE, funding, config);
          assert.equal(scheduled.assignment.effort, 'high');
          const { model, modelEffort, ...unpinned } = options.assignment.agent;
          const inherited = { ...options.assignment, agent: unpinned, runtimeContract: 'chickpea-v1' as const };
          const workspace = { workspaceId: WORKSPACE, modelId: pin, effort: 'low' as const, revision: 1,
            provenance: 'admin_selected' as const, createdAt: 1, updatedAt: 1 };
          const inherit = (modelId: string) => scheduledAssignment(env, inherited, ALICE, funding, {
            getWorkspaceInstallation: async () => undefined, getWorkspaceModelDefault: async () => ({ ...workspace, modelId }),
          });
          assert.equal((await inherit(pin)).assignment.effort, 'low');
          assert.equal((await inherit('other')).assignment.effort, undefined);
          const parts = await resolveRunPlan({ ...scheduled.engine, assignment: scheduled.assignment,
            workspaceId: WORKSPACE, model: pin, connections: { admitted: [] }, env, settings, roles: config });
          assert.equal(parts.codingWorkspace, undefined);
          assert.equal(parts.directCodingWorkspace, true);
          await assert.rejects(freeze({ turn: { ...turn, actorMembershipId: BOB } }), { reason: 'not_owner' });
          await assert.rejects(freeze({ platformEnv: { ...env, CHICKPEA_NATIVE_ENGINES: '[]' } }), { reason: 'deployment' });
          await settings.setSetting(SANDBOX_SETTING_KEYS.enabled, 'false');
          assert.equal((await freeze()).decision.runtimePlan.codingWorkspace, undefined);
          const replay = await freeze({ persist(candidate) {
            assert.equal(candidate.codingWorkspace, undefined);
            return first.decision;
          } });
          assert.deepEqual(replay.decision, first.decision);
        });
        await settings.setSetting(SANDBOX_SETTING_KEYS.enabled, 'true');
        assert.equal((await freeze()).decision.runtimePlan.codingWorkspace, undefined, 'Node');
        assert.deepEqual(forbidden, []);
      } finally {
        useOfflineEngineLaneForTests(undefined);
      }
    }, { sharedStore: engine === 'codex' }));
  });
}
