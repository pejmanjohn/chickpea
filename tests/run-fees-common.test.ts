import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  configurePlatformFunding, resetPlatformFundingForTests, type FeePost, type RunRef,
} from '../src/config/platform-funding.ts';
import { refusedBeforeWork } from '../src/config/run-fee-refusals.ts';
import { createRunFees } from '../src/config/run-fee-state.ts';
import { SLACK_CANVAS_TOOL_NAMES } from '../src/slack/canvases/tools.ts';
import { SLACK_CREATE_CHANNEL_TOOL_NAME } from '../src/slack/channel-creation/tools.ts';
import { SLACK_GROUP_DM_TOOL_NAME } from '../src/slack/group-dm/tools.ts';
import { SLACK_LIST_TOOL_NAMES } from '../src/slack/lists/tools.ts';
import { MODEL_REQUEST_PURPOSES } from '../src/usage/model-requests.ts';
import { WEB_TOOL_NAMES } from '../src/web/names.ts';
import { EVERY_PROVIDER_FUNDED } from './helpers/platform-funding.ts';

const reply = {
  installationId: 'installation_a', runKind: 'interactive', purpose: 'reply', runId: 'run_a', agentId: 'agent_a',
} as const;

function recordFees(t: TestContext) {
  const admissions: RunRef[] = [];
  const posts: FeePost[] = [];
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('unexpected funding call'));
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, funding: unexpected, admit: unexpected, charge: unexpected, creditBack: unexpected,
    async admitTask(run) { admissions.push(run); return 'admitted'; },
    async postFee(post) { posts.push(post); return { kind: 'posted' }; },
  });
  t.after(() => {
    resetPlatformFundingForTests();
    assert.equal(unexpected.mock.callCount(), 0);
  });
  return { admissions, posts };
}

test('fees require a configured host, installation, run kind and reply purpose', t => {
  resetPlatformFundingForTests();
  assert.equal(createRunFees(reply), undefined);
  const recorded = recordFees(t);
  assert.equal(createRunFees({ ...reply, installationId: undefined }), undefined);
  assert.equal(createRunFees({ ...reply, installationId: '' }), undefined);
  assert.equal(createRunFees({ ...reply, runKind: undefined }), undefined);
  for (const purpose of MODEL_REQUEST_PURPOSES) {
    if (purpose !== 'reply') assert.equal(createRunFees({ ...reply, purpose }), undefined, purpose);
  }
  assert.deepEqual(recorded, { admissions: [], posts: [] });
});

test('fee creation is inert and each attempt uses its own installation, run and Agent', async t => {
  const { admissions, posts } = recordFees(t);
  const interactive = createRunFees(reply);
  const scheduled = createRunFees({
    installationId: 'installation_b', runId: 'run_b', agentId: null, purpose: 'reply', runKind: 'scheduled',
  });
  assert(interactive && scheduled);
  assert.deepEqual(interactive.feeRun, { kind: 'interactive', repositoryShell: false });
  assert.deepEqual(scheduled.feeRun, { kind: 'scheduled' });
  assert.equal(interactive.chatFee, undefined);
  assert.equal(scheduled.chatFee, undefined);
  await interactive.beforeRequest();
  assert.deepEqual(admissions, []);
  assert.deepEqual(posts, []);

  interactive.postChatFee();
  interactive.postChatFee();
  await interactive.chatFee;
  await scheduled.beforeRequest();
  await Promise.all([interactive.requireTaskAdmitted(), interactive.requireTaskAdmitted()]);
  await Promise.all([interactive.postTaskFee(), interactive.postTaskFee()]);
  await scheduled.postTaskFee();
  const a = { installationId: 'installation_a', runId: 'run_a' };
  const b = { installationId: 'installation_b', runId: 'run_b' };
  assert.deepEqual(admissions, [b, a]);
  assert.deepEqual(posts, [
    { ...a, agentId: 'agent_a', tier: 'chat' },
    { ...a, agentId: 'agent_a', tier: 'task' },
    { ...b, agentId: null, tier: 'task' },
  ]);
});

test('Slack tools report refusal in status, including not_written for List reads', () => {
  const statuses = new Map<string, string>([
    ['read_slack_channel', 'not_read'],
    [SLACK_GROUP_DM_TOOL_NAME, 'refused'],
    [SLACK_CREATE_CHANNEL_TOOL_NAME, 'refused'],
  ]);
  for (const name of SLACK_CANVAS_TOOL_NAMES) {
    statuses.set(name, name === 'read_slack_canvas' ? 'not_read' : 'not_written');
  }
  for (const name of SLACK_LIST_TOOL_NAMES) statuses.set(name, 'not_written');
  for (const [name, expected] of statuses) {
    for (const status of ['not_read', 'not_written', 'refused', 'ok']) {
      assert.equal(refusedBeforeWork(name, JSON.stringify({ status })), status === expected, name + ' ' + status);
    }
    assert.equal(refusedBeforeWork(name, JSON.stringify({ outcome: expected })), false, name);
  }
});

test('web tools report refusal only through outcome', () => {
  for (const name of WEB_TOOL_NAMES) {
    assert.equal(refusedBeforeWork(name, '{"outcome":"refused"}'), true, name);
    assert.equal(refusedBeforeWork(name, '{"status":"refused"}'), false, name);
    assert.equal(refusedBeforeWork(name, '{"outcome":"failed"}'), false, name);
  }
});

test('only raw JSON text from a recognized tool can establish a pre-work refusal', () => {
  const output = '{"status":"not_read"}';
  for (const value of [
    undefined, null, 0, { status: 'not_read' }, { details: { output } }, JSON.stringify({ details: { output } }),
    '', '{', 'null', 'false', '"not_read"', '[{"status":"not_read"}]', '{"status":["not_read"]}',
  ]) assert.equal(refusedBeforeWork('read_slack_channel', value), false);
  for (const name of ['unknown', 'read_slack_thread', 'mcp__library__lookup']) {
    assert.equal(refusedBeforeWork(name, output), false, name);
  }
});
