import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { createRuntimePlanCodingTools, runtimePlanCodingTasks } from '../src/agents/coding-worker-task.ts';
import { createWorkspaceRoster, EMPTY_WORKSPACE_ROSTER } from '../src/sandbox/workspace-limits.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES, WORKSPACE_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import { createArtifactReceiptAccumulator } from '../src/slack/artifact-receipts.ts';
import { buildRuntimePlanActivityContext, compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { createRuntimePlanArtifactTools, prepareRuntimePlanModel, runtimePlanWorkspaceToolsMounted } from '../src/agents/slack-thread.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const AGENT_ID = 'agent_render';
const OWNER = 'membership_owner';
const ANTHROPIC = 'anthropic/claude-sonnet-4-6';

const agent: CustomAgentConfig = {
  id: AGENT_ID, kind: 'user', revision: 1, name: 'Render', instructions: 'Answer.', enabled: true,
  skills: [], mcpServers: [], apiConnections: [], repositories: [],
};

function plan(model: string, native: boolean): RuntimePlanV2 {
  const assignment: ResolvedAssignment = { workspaceId: 'T_RENDER', channelId: 'C_RENDER', agentId: AGENT_ID, model, agent };
  if (native) assignment.modelRoute = frozenSubscription(assignment.workspaceId, 'claude-code');
  const turn: NormalizedSlackTurn = {
    workspaceId: 'T_RENDER', channelId: 'C_RENDER', eventId: 'Ev_RENDER', text: 'Hello', userId: 'U_OWNER',
    actorMembershipId: OWNER, messageTs: '100.001', threadTs: '100.001', source: 'app_mention',
    contextMode: 'thread', channelType: 'channel',
  };
  return compileRuntimePlanV2({
    turn, assignment, instructions: 'Answer.', memoryEpoch: 1,
    ...(native ? engineRuntimeModel({ engine: 'claude-code' }, model) : {}),
  });
}

/** The singleton stub the Agent-side code reads through, recording every call. */
function stateStub() {
  const calls: string[] = [];
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    configGetAgent: () => agent,
    settingGet: () => null,
    settingGetMany: (keys) => (keys as string[]).map(() => null),
  };
  const rpc = new Proxy({}, {
    get: (_target, method: string) => async (...args: unknown[]) => {
      calls.push(method);
      const handler = handlers[method];
      if (!handler) throw new Error(`Unexpected singleton RPC: ${method}`);
      return { ok: true, value: handler(...args) };
    },
  });
  return { calls, env: { TAG_STATE: { getByName: () => rpc }, ENGINE: unusedEngineBinding } };
}

const engines = (agentId: string, owner = OWNER) =>
  JSON.stringify([{ agentId, engine: 'claude-code', ownerMembershipId: owner }]);

const VARIABLES: ReadonlyArray<[string, Record<string, string>]> = [
  ['present and the same', { CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]) }],
  ['absent', {}],
  ['changed to another Agent', { CHICKPEA_NATIVE_ENGINES: engines('agent_other') }],
  ['changed owner', {
    CHICKPEA_NATIVE_ENGINES: engines(AGENT_ID, 'membership_other'),
  }],
];

async function render(current: RuntimePlanV2, variables: Record<string, string>) {
  const stub = stateStub();
  const outcome = await withCloudflareUserAgent(() =>
    prepareRuntimePlanModel(current, { ...stub.env, ...variables }).then(
      (resolved) => ({ model: resolved.model }),
      (error: Error) => ({ error: error.message }),
    ));
  return { outcome, calls: stub.calls };
}

// Defects caught: a native turn moving to Pi or to another engine when the
// variable changes after admission (or a native plan resolving an Anthropic
// key it does not have), and a Pi turn gaining an engine check, a state read,
// or a failure because of the variable.
test('the render requires the frozen client to remain installed, and accepts a Pi plan as before', async () => {
  const native = plan(ANTHROPIC, true);
  const { modelRoute, ...legacy } = native;
  assert.ok(modelRoute);
  assert.deepEqual((await render(legacy, VARIABLES[0]![1])).outcome,
    { error: 'Runtime model route changed after this Slack turn was admitted.' });
  const pi = plan('local-stub/canary', false);
  const piBaseline = await render(pi, {});
  assert.deepEqual(piBaseline.outcome, { model: 'local-stub/canary' });
  // A route belongs to Anthropic models only, so this Pi plan's model is one the variable could name.
  const piAnthropic = plan(ANTHROPIC, false);
  const piAnthropicBaseline = await render(piAnthropic, {});
  assert.ok('error' in piAnthropicBaseline.outcome, 'no Anthropic key on this lane');

  const expected: Record<string, { model: string } | { error: string }> = {
    'present and the same': { model: 'claude-code/claude-sonnet-4-6' },
    absent: { error: 'Runtime model route changed after this Slack turn was admitted.' },
    'changed to another Agent': { error: 'Runtime model route changed after this Slack turn was admitted.' },
    'changed owner': { error: 'Runtime model route changed after this Slack turn was admitted.' },
  };
  for (const [label, variables] of VARIABLES) {
    const nativeResult = await render(native, variables);
    assert.deepEqual(nativeResult.outcome, expected[label], `native plan, variable ${label}`);
    assert.deepEqual(nativeResult.calls, ['configGetAgent'], `native plan, variable ${label}: only the Agent read`);

    assert.deepEqual(await render(pi, variables), piBaseline, `Pi plan, variable ${label}`);
    assert.deepEqual(await render(piAnthropic, variables), piAnthropicBaseline, `Anthropic Pi plan, variable ${label}`);
  }
});

test('native workspaces mount direct tools and export without inheriting the ordinary worker', async () => {
  const ordinary = plan(ANTHROPIC, false);
  const codingModel = {
    model: ANTHROPIC, runtimeModel: ANTHROPIC,
    attribution: { role: 'coding', source: 'agent_model', providerId: 'anthropic', fallback: false },
  } as const;
  await withCloudflareUserAgent(async () => {
    for (const engine of [undefined, 'claude-code', 'codex'] as const) {
      for (const frozen of [false, true]) {
        const current: RuntimePlanV2 = {
          ...ordinary,
          ...(engine ? engineRuntimeModel({ engine },
            engine === 'codex' ? 'openai/gpt-5.5' : ANTHROPIC) : {}),
          codingWorkspace: { available: true, ...(frozen ? { codingModel } : {}) },
        };
        const tools = createRuntimePlanCodingTools({
          plan: current, coordinatorId: 'coordinator', resolve: () => undefined,
          roster: createWorkspaceRoster(EMPTY_WORKSPACE_ROSTER, () => {}), taskRunning: () => false,
          onWorkerStarted: () => assert.fail(), onWorkerUsage: () => assert.fail(), onMilestone: () => assert.fail(),
        });
        const expected = engine ? WORKSPACE_DIRECT_TOOL_NAMES : WORKSPACE_TOOL_NAMES;
        assert.deepEqual(tools.map(t => t.name), expected);
        assert.equal(runtimePlanCodingTasks(current), !engine);
        assert.deepEqual(buildRuntimePlanActivityContext(current).toolDescriptors!
          .map(t => t.toolName).filter(name => name.startsWith('workspace_')), expected);
        assert.equal(runtimePlanWorkspaceToolsMounted(current, true), false);
        const reads: unknown[] = [];
        const [post] = createRuntimePlanArtifactTools(current, createArtifactReceiptAccumulator(() => {}), () => {}, {
          resolveWorkspace: (name, access) => { reads.push([name, access]); return undefined; },
        });
        assert.equal(post!.name, 'post_artifact');
        await post!.run!({ data: { workspace: 'main', path: '/workspace/a', filename: 'a' } } as never);
        assert.deepEqual(reads, [['main', 'inspect']]);
      }
    }
  });
});
