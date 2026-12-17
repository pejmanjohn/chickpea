import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { prepareRuntimePlanModel } from '../src/agents/slack-thread.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import { NATIVE_ENGINE_TOKEN_ENV } from '../src/sandbox/egress-outbound.ts';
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
  const turn: NormalizedSlackTurn = {
    workspaceId: 'T_RENDER', channelId: 'C_RENDER', eventId: 'Ev_RENDER', text: 'Hello', userId: 'U_OWNER',
    actorMembershipId: OWNER, messageTs: '100.001', threadTs: '100.001', source: 'app_mention',
    contextMode: 'thread', channelType: 'channel',
  };
  return compileRuntimePlanV2({
    turn, assignment, instructions: 'Answer.', memoryEpoch: 1,
    ...(native ? engineRuntimeModel({ agentId: AGENT_ID, engine: 'claude-code', ownerMembershipId: OWNER }, model) : {}),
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
  return { calls, env: { TAG_STATE: { getByName: () => rpc }, SANDBOX: {} } };
}

const engines = (agentId: string, owner = OWNER) =>
  JSON.stringify([{ agentId, engine: 'claude-code', ownerMembershipId: owner }]);

const VARIABLES: ReadonlyArray<[string, Record<string, string>]> = [
  ['present and the same', { CHICKPEA_NATIVE_ENGINES: engines(AGENT_ID), [NATIVE_ENGINE_TOKEN_ENV]: 'sk-ant-oat01-test' }],
  ['absent', {}],
  ['changed to another Agent', { CHICKPEA_NATIVE_ENGINES: engines('agent_other'), [NATIVE_ENGINE_TOKEN_ENV]: 'sk-ant-oat01-test' }],
  ['changed owner', {
    CHICKPEA_NATIVE_ENGINES: engines(AGENT_ID, 'membership_other'), [NATIVE_ENGINE_TOKEN_ENV]: 'sk-ant-oat01-test',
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
test('the render accepts a native plan only while its Agent keeps the same engine, and a Pi plan as before', async () => {
  const native = plan(ANTHROPIC, true);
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
    // Who may spend the token is checked before each step (U6), not by the route.
    'changed owner': { model: 'claude-code/claude-sonnet-4-6' },
  };
  for (const [label, variables] of VARIABLES) {
    const nativeResult = await render(native, variables);
    assert.deepEqual(nativeResult.outcome, expected[label], `native plan, variable ${label}`);
    assert.deepEqual(nativeResult.calls, ['configGetAgent'], `native plan, variable ${label}: only the Agent read`);

    assert.deepEqual(await render(pi, variables), piBaseline, `Pi plan, variable ${label}`);
    assert.deepEqual(await render(piAnthropic, variables), piAnthropicBaseline, `Anthropic Pi plan, variable ${label}`);
  }
});
