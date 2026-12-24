/**
 * A practice run reads the Agent's code: its repositories through the shell
 * and its coding workspace through the workspace tools, read-only. It hands
 * nothing to a coding worker, never keeps its container, and never shares
 * one with a Slack thread. Egress itself is covered in
 * hosted-github-writes.test.ts and sandbox-egress-handler.test.ts.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRuntimePlanCodingTools, runtimePlanCodingTasks } from '../src/agents/coding-worker-task.ts';
import { practiceCodeAccess } from '../src/agents/practice-code-framing.ts';
import { practiceSteps } from '../src/agents/practice-steps.ts';
import { compileAgentRunPlan } from '../src/agents/run-plan-resolution.ts';
import { runtimePlanWorkspaceConversationKey, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { endRuntimePlanWorkspace, runtimePlanSkills } from '../src/agents/slack-thread.ts';
import { compileTestRunPlan } from '../src/agents/test-run-plan.ts';
import { testTurnFraming } from '../src/agents/test-turn.ts';
import { previewFraming } from '../src/management/mcp-v5/schedule-preview.ts';
import { practiceAvailable, practiceOff } from '../src/management/mcp-v5/test-runs.ts';
import { createWorkspaceRoster, EMPTY_WORKSPACE_ROSTER } from '../src/sandbox/workspace-limits.ts';
import { defaultWorkspaceId, workspaceIdFor } from '../src/sandbox/workspace-session.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES, WORKSPACE_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import { WORKSPACE, withTestRunLane, type TestRunLane } from './helpers/test-run-lane.ts';

const REQUESTER = { name: 'Ada Lovelace', timezone: 'Europe/London', askedAt: Date.UTC(2026, 10, 9, 14, 5) };

async function plans(lane: TestRunLane, coordinateToken = 'abcdefghijklmnopqrst234567'): Promise<{ practice: RuntimePlanV2; slack: RuntimePlanV2 }> {
  const parts = await lane.parts();
  return {
    practice: compileTestRunPlan(parts, {
      workspaceId: WORKSPACE, actorMembershipId: lane.actorMembershipId, testRunId: `testrun_${coordinateToken}`,
      coordinateToken, instructions: 'Answer questions about orders.', memoryEpoch: 1,
    }),
    slack: compileAgentRunPlan(parts, { turn: lane.turn, instructions: 'Answer.', memoryEpoch: 1 }),
  };
}

function codingToolNames(plan: RuntimePlanV2): string[] {
  return createRuntimePlanCodingTools({
    plan, coordinatorId: 'coordinator_practice', resolve: async () => undefined,
    roster: createWorkspaceRoster(EMPTY_WORKSPACE_ROSTER, () => {}), taskRunning: () => false,
    onWorkerStarted() {}, onWorkerUsage() {}, onMilestone() {},
  }).map(({ name }) => name);
}

/**
 * Every coding-workspace tool, and whether a practice run may have it. A
 * tool that acts in the container is safe there, since the container's
 * egress only reads; a tool that hands work to a coding worker is not, since
 * the worker pushes. A new tool fails this test until it is classified here.
 */
const PRACTICE_CODING_TOOLS: Record<(typeof WORKSPACE_TOOL_NAMES)[number], 'reads through egress' | 'hands work to a worker that pushes'> = {
  workspace_open: 'reads through egress',
  workspace_list: 'reads through egress',
  workspace_close: 'reads through egress',
  workspace_exec: 'reads through egress',
  workspace_read: 'reads through egress',
  workspace_write: 'reads through egress',
  workspace_list_files: 'reads through egress',
  workspace_task: 'hands work to a worker that pushes',
  workspace_task_resume: 'hands work to a worker that pushes',
  workspace_task_steer: 'hands work to a worker that pushes',
};

test('a practice run mounts the workspace tools and none that hand work to a coding worker; a Slack turn mounts all', async () => {
  assert.deepEqual(Object.keys(PRACTICE_CODING_TOOLS).sort(), [...WORKSPACE_TOOL_NAMES].sort(), 'every coding tool is classified');
  const allowed = Object.entries(PRACTICE_CODING_TOOLS).flatMap(([name, why]) => why === 'reads through egress' ? [name] : []);
  assert.deepEqual([...WORKSPACE_DIRECT_TOOL_NAMES].sort(), allowed.sort());
  await withTestRunLane(async (lane) => {
    const { practice, slack } = await plans(lane);
    assert.deepEqual(codingToolNames(practice).sort(), allowed.sort());
    assert.deepEqual(codingToolNames(slack).sort(), [...WORKSPACE_TOOL_NAMES].sort());
    // The same answer gates the delegation instruction and the check that waits on a running task.
    assert.deepEqual([runtimePlanCodingTasks(practice), runtimePlanCodingTasks(slack)], [false, true]);
    const instructions = (plan: RuntimePlanV2) => {
      const skill = runtimePlanSkills(plan).find(skill => skill.name === 'workspace');
      assert.ok(skill && 'instructions' in skill);
      return skill.instructions;
    };
    assert.match(instructions(practice), /read-only/);
    assert.doesNotMatch(instructions(practice), /workspace_task|push|checkpoint|post_artifact|pull request|coding worker/i);
    assert.match(instructions(slack), /workspace_task/);
  });
});

test('a practice run destroys a workspace it opened and never checkpoints it; a thread keeps its own', async () => {
  await withTestRunLane(async (lane) => {
    const { practice, slack } = await plans(lane);
    const ended = async (plan: RuntimePlanV2, release: boolean) => {
      const calls: string[] = [];
      await endRuntimePlanWorkspace(plan, release, {
        async destroy() { calls.push('destroy'); },
        async endTurn() { calls.push('endTurn'); },
      });
      return calls;
    };
    assert.deepEqual(await ended(practice, false), ['destroy'], 'whatever its caller asked');
    assert.deepEqual(await ended(slack, false), ['endTurn'], 'a thread keeps its workspace warm and checkpointed');
    assert.deepEqual(await ended(slack, true), ['destroy'], 'a scheduled run releases its own');
  });
});

test('each practice run\'s workspace is its own, never a Slack conversation\'s', async () => {
  await withTestRunLane(async (lane) => {
    const { practice, slack } = await plans(lane);
    const { practice: next } = await plans(lane, 'zyxwvutsrqponmlkjihgfedcba');
    const practiceKey = runtimePlanWorkspaceConversationKey(practice);
    const keys = [practiceKey, runtimePlanWorkspaceConversationKey(slack), runtimePlanWorkspaceConversationKey(next)];
    assert.equal(new Set(keys).size, 3, 'apart from the Slack DM and from the next practice run');
    for (const name of ['main', 'api']) {
      const ids = keys.map((key) => workspaceIdFor(key, name));
      assert.equal(new Set(ids).size, 3, `the ${name} workspace`);
    }
    assert.match(defaultWorkspaceId(practiceKey), /:test_[a-z2-7]{26}:test$/, 'a practice coordinate, which names no Slack channel');
  });
});

test('a practice run lists its code as GitHub, read-only, and leaves out only changes on GitHub', async () => {
  await withTestRunLane(async (lane) => {
    const parts = await lane.parts();
    const { practice } = await plans(lane);
    const available = practiceAvailable(practice);
    assert.deepEqual(available.map(({ service }) => service).slice(0, 3), ['the web', 'Slack', 'GitHub (read-only)'],
      'ahead of the connections, so the tool cap never drops it');
    assert.deepEqual(available[2]?.tools, [...WORKSPACE_DIRECT_TOOL_NAMES, 'bash']);
    const off = practiceOff(parts, []);
    assert.ok(off.includes('Changes on GitHub: pushes, branches, pull requests and coding tasks'));
    assert.ok(!off.includes('Coding workspaces'));

    const withoutWorkspace = { ...practice, codingWorkspace: undefined } as unknown as RuntimePlanV2;
    assert.deepEqual(practiceAvailable(withoutWorkspace).find(({ service }) => service === 'GitHub (read-only)')?.tools, ['bash']);
    const noCode = { ...withoutWorkspace, repositories: [] };
    assert.equal(practiceAvailable(noCode).some(({ service }) => service === 'GitHub (read-only)'), false);
  });
});

test('practice steps show each workspace call as GitHub, a search that finds nothing as a read, and a refused write as refused', async () => {
  const refused = 'A practice run only reads GitHub, so Chickpea refused this request.';
  await withTestRunLane(async (lane) => {
    const { practice } = await plans(lane);
    const steps = practiceSteps(practice, [
      { toolName: 'workspace_open', input: {}, output: { ok: true, workspace: 'main' } },
      { toolName: 'workspace_exec', input: { command: 'git clone https://github.com/acme/orders.git' },
        output: { ok: true, exitCode: 0, stdout: 'Cloning into \'orders\'...', stderr: '' } },
      { toolName: 'workspace_exec', input: { command: 'grep -rn parseRefund src' }, output: { ok: true, exitCode: 1, stdout: '', stderr: '' } },
      { toolName: 'workspace_exec', input: { command: 'git push origin HEAD' },
        output: { ok: true, exitCode: 128, stdout: '', stderr: 'fatal: unable to access: The requested URL returned error: 520' } },
      { toolName: 'workspace_open', input: { workspace: 'web' }, output: { ok: false, reason: 'workspace_limit', message: 'Two workspaces are open.' } },
    ]);
    assert.deepEqual(steps.steps.map(({ service, tool, outcome, why }) => ({ service, tool, outcome, why })), [
      { service: 'GitHub', tool: 'workspace_open', outcome: 'ok', why: undefined },
      { service: 'GitHub', tool: 'workspace_exec', outcome: 'ok', why: undefined },
      { service: 'GitHub', tool: 'workspace_exec', outcome: 'ok', why: undefined },
      { service: 'GitHub', tool: 'workspace_exec', outcome: 'refused', why: refused },
      { service: 'GitHub', tool: 'workspace_open', outcome: 'failed', why: 'Two workspaces are open.' },
    ]);
    assert.match(steps.steps[1]!.input ?? '', /git clone/);
    assert.match(steps.steps[3]!.result?.data ?? '', /error: 520/);
    assert.deepEqual(steps.read, ['GitHub']);

    // The shell counts as a GitHub read only when its command names GitHub, and its refusal is a refused step.
    const shell = practiceSteps(practice, [
      { toolName: 'bash', input: { command: 'echo hi' }, output: 'hi' },
      { toolName: 'bash', input: { command: 'curl -s https://api.github.com/repos/acme/orders/issues' }, output: '[]' },
      { toolName: 'bash', input: { command: 'curl -s -X POST https://api.github.com/repos/acme/orders/issues' },
        output: 'curl: This run only reads GitHub, so POST https://api.github.com/repos/acme/orders/issues was not sent.' },
    ]);
    assert.deepEqual(shell.read, ['GitHub']);
    assert.deepEqual(shell.steps.map(({ outcome, why }) => ({ outcome, why })),
      [{ outcome: 'ok', why: undefined }, { outcome: 'ok', why: undefined }, { outcome: 'refused', why: refused }]);
    assert.deepEqual(practiceSteps(practice, [{ toolName: 'bash', input: { command: 'echo hi' }, output: 'hi' }]).read, []);
  });
});

test('the framing says what a practice run can do with code, and stays as it was for an Agent without code', async () => {
  const workspace = testTurnFraming(REQUESTER, false, 'workspace');
  assert.match(workspace, /files, images and the browser are off\./);
  assert.match(workspace, /A coding workspace opens read-only: you can clone, read, search and run code, and change files inside it, but nothing can push, open a branch or pull request, or change anything on GitHub, and no coding worker is available, so do the work yourself with the workspace tools\./);
  const repositories = testTurnFraming(REQUESTER, false, 'repositories');
  assert.match(repositories, /the browser and coding workspaces are off\./);
  assert.match(repositories, /Your shell can read your repositories on GitHub, but nothing can push, open a branch or pull request, or change anything on GitHub\./);
  assert.equal(testTurnFraming(REQUESTER, false, 'none'), testTurnFraming(REQUESTER));
  assert.doesNotMatch(testTurnFraming(REQUESTER), /GitHub/);
  assert.match(previewFraming('Ada', 'repositories'), /coding workspaces are off\. If the task needs one of those, do the reading part, then say in your result what you would have done\. Your shell can read your repositories on GitHub/);
  assert.equal(previewFraming('Ada', 'none'), previewFraming('Ada'));
  await withTestRunLane(async (lane) => {
    const { practice } = await plans(lane);
    assert.equal(practiceCodeAccess(practice), 'workspace');
    assert.equal(practiceCodeAccess({ ...practice, codingWorkspace: undefined } as unknown as RuntimePlanV2), 'repositories');
    assert.equal(practiceCodeAccess({ ...practice, codingWorkspace: undefined, repositories: [] } as unknown as RuntimePlanV2), 'none');
  });
});
