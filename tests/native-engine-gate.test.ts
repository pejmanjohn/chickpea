import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { nativeEngineInterceptor } from '../src/agents/native-engine-gate.ts';
import { compileRuntimePlanV2, deriveRuntimePlanInstanceId } from '../src/agents/runtime-plan.ts';
import {
  createSlackTurnInput, serializeSlackTurnInput, slackTurnSubmissionId, useAgentObjectStorageForTests, writeStagedTurnInput,
} from '../src/agents/turn-input.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import type { CustomAgentConfig, ResolvedAssignment } from '../src/config/types.ts';
import { NATIVE_ENGINE_TOKEN_ENV } from '../src/sandbox/egress-outbound.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const AGENT = 'agent_gate';
const TURN = 'turn_gate';
const agent: CustomAgentConfig = {
  id: AGENT, kind: 'user', revision: 1, name: 'Gate', instructions: 'Answer.', enabled: true,
  skills: [], mcpServers: [], apiConnections: [], repositories: [],
};
const assignment: ResolvedAssignment = {
  workspaceId: 'T_GATE', channelId: 'C_GATE', agentId: AGENT, model: 'anthropic/claude-sonnet-4-6', agent,
};
const turn: NormalizedSlackTurn = {
  workspaceId: 'T_GATE', channelId: 'C_GATE', eventId: 'Ev_GATE', text: 'Hello', userId: 'U_MEMBER',
  actorMembershipId: 'membership_member', messageTs: '100.000001', threadTs: '100.000001', source: 'app_mention',
  contextMode: 'thread', channelType: 'channel',
};
// The requester is not the owner, so the turn the gate opens wakes no Sandbox.
const route = { agentId: AGENT, engine: 'claude-code', ownerMembershipId: 'membership_owner' } as const;
const plan = compileRuntimePlanV2({
  turn, assignment, instructions: 'Answer.', memoryEpoch: 1, ...engineRuntimeModel(route, assignment.model!),
});
const instanceId = deriveRuntimePlanInstanceId(plan);
const LANE = {
  SANDBOX: {}, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), [NATIVE_ENGINE_TOKEN_ENV]: 'sk-ant-oat01-test-not-a-token',
};

/** The gate as app.ts mounts it, in an agent object whose storage holds the turn's staged native plan. */
async function inAgentObject<T>(env: unknown, run: (reads: () => number, submissionId: string) => Promise<T>): Promise<T> {
  const submissionId = await slackTurnSubmissionId(instanceId, TURN);
  const observation = {
    generation: TURN, harnessRevision: plan.harnessRevision,
    workCorrelation: { runId: 'run_gate', runExecutionId: 'execution_gate', mode: 'observe' as const },
  };
  const sql = sqlStorage();
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: TURN, instanceId, runtimePlan: plan, submissionId, observation,
  })), 1);
  let reads = 0;
  const counting = { ...sql, exec: (query: string, ...bindings: unknown[]) => { reads += 1; return sql.exec(query, ...bindings); } };
  useAgentObjectStorageForTests(() => ({ storage: { sql: counting }, env }));
  try {
    return await withCloudflareUserAgent(() => run(() => reads, submissionId));
  } finally {
    useAgentObjectStorageForTests(undefined);
  }
}

const operation = { type: 'agent', operationId: 'operation', operationKind: 'prompt' } as const;

// Defect caught: the default path changing. Without the variable the gate must
// make no read of the agent object's storage and must not load the engine's
// modules, on Cloudflare or off it.
test('without the variable the gate passes the operation through at once, with no storage read and no engine provider', async () => {
  let ran = 0;
  assert.equal(await nativeEngineInterceptor(operation, { agentName: 'chickpea-slack-v2' }, async () => { ran += 1; return 'node'; }), 'node');
  const { CHICKPEA_NATIVE_ENGINES: _engines, ...noVariable } = LANE;
  for (const env of [undefined, {}, noVariable]) {
    await inAgentObject(env, async (reads, submissionId) => {
      const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
      assert.equal(await nativeEngineInterceptor(operation, context, async () => { ran += 1; return 'rendered'; }), 'rendered');
      assert.equal(reads(), 0);
    });
  }
  assert.equal(ran, 4);
  assert.equal(registeredPiProvider('claude-code'), undefined);
});

// Defect caught: the gate never reaching the engine's interceptor on a lane
// that runs engines, so a native plan meets Flue's unknown-provider error.
test('with the variable and the token the gate hands a native plan\'s operation to the engine', async () => {
  await inAgentObject(LANE, async (reads, submissionId) => {
    const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
    const work = createWorkModelInvocationInterceptor({
      resolveTarget: async () => { throw new Error('The staged input names the turn.'); }, markInvocation: async () => {},
    });
    const rendered = await work(operation, context, () => nativeEngineInterceptor(operation, context, async () =>
      registeredPiProvider('claude-code')?.getModels().map(({ id }) => id)));
    assert.deepEqual(rendered, ['claude-sonnet-4-6']);
    assert.ok(reads() > 0, 'the staged plan was read');
  });
});
