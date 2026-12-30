import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import {
  antigravityModel, selectWorkspaceTurn, type SelectedWorkspaceTurn, type WorkspaceTurnReader,
} from '../src/config/whole-turn-selection.ts';
import { antigravityRunner } from '../src/sandbox/antigravity/runner.ts';
import { createWorkspaceTurnDriver, wholeTurnHost, workspaceTurnTarget } from '../src/slack/whole-turn-driver.ts';
import { wholeTurnReaders } from '../src/slack/whole-turn-readers.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { peer } from './helpers/antigravity-peer.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE, type RunPlanLane } from './helpers/run-plan-lane.ts';

const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'installation_a' });
const selection: SelectedWorkspaceTurn = {
  kind: 'subscription', installationId: 'installation_a', workspaceId: WORKSPACE, profileRef: 'profile',
  profileGeneration: 'g1', selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
};

function setup(t: TestContext) {
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
}

async function job(lane: RunPlanLane, index: number, ownBot = false) {
  const fixture = SLACK_FIXTURES[index]!;
  const turn = lane.turn(fixture);
  turn.speaker = ownBot ? { kind: 'own_bot', botUserId: 'USUPPORT' } : { kind: 'chickpea_as_agent' };
  const original = await lane.assignment(fixture.agentId, fixture.place);
  const assignment: ResolvedAssignment = {
    ...original, runtimeContract: 'chickpea-v1', model: antigravityModel,
    agent: { ...original.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
  };
  const read: WorkspaceTurnReader = async () => selection;
  const selected = await selectWorkspaceTurn(env, read, { workspaceId: WORKSPACE, model: antigravityModel });
  assert(selected?.kind === 'subscription');
  return { env, read, selected, turn, assignment, memoryEpoch: 1 };
}

test('a workspace selection prepares both Slack apps, DMs and shared threads without a Google key', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    for (const own of [true, false]) {
      for (const index of [0, 1, 2]) {
        const request = await job(lane, index, own);
        const { turn } = request;
        const prepared = await prepareWorkspaceTurn(request);
        const { plan, route } = prepared;
        assert.equal(plan.actorMembershipId, turn.actorMembershipId);
        assert.equal(route.memberId, turn.actorMembershipId);
        assert.equal(route.profileGeneration, selection.profileGeneration);
        assert.equal(route.workspaceId, WORKSPACE);
        assert.equal(route.surface, index ? 'channel_thread' : 'direct_message');
        assert.equal(route.channelId, turn.channelId);
        assert.equal(plan.modelCredential, undefined);
        assert.equal(plan.modelRoute, undefined);
        assert.equal(plan.runtimeModel, 'antigravity/gemini-4-neon');
        const switched = await prepareWorkspaceTurn({
          ...request, turn: { ...turn, speaker: { kind: 'own_bot', botUserId: 'UOTHER' } },
        });
        assert.notEqual(switched.route.agentRevision, route.agentRevision);
        assert.equal(switched.route.profileGeneration, route.profileGeneration);
        assert.equal(await prepared.current(), true);
      }
    }
  });
});

test('a workspace session can settle a contextual answer and replay only with the original selection', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 2, true);
    let active = selection;
    const prepared = await prepareWorkspaceTurn({ ...request, read: async () => active });
    const catalog = wholeTurnReaders({
      async service() { return assert.fail(); }, async execute() { return assert.fail(); },
      reviewWithoutRead: value => value === 'ok 🌱',
    });
    const input = prepared.input({
      message: 'Please acknowledge the update.', turnId: 'turn-1',
      execution: { runId: 'run-1', executionId: 'execution-1', fence: 1 },
    }, catalog);
    const target = workspaceTurnTarget(input);
    let row: unknown;
    const host = wholeTurnHost({
      async edit(subject, change) {
        assert.deepEqual(subject, target);
        const changed = change(row);
        if (changed.entry) row = changed.entry;
        return changed.result;
      },
    }, async () => await prepared.current() ? {
      target, actorId: request.turn.actorMembershipId!, route: input.route,
      conversationKey: input.conversationKey, turnId: input.turnId,
    } : undefined);
    const local = peer('context');
    let claims = 0;
    const driver = createWorkspaceTurnDriver(host, antigravityRunner({
      target, catalog, signal: AbortSignal.timeout(10_000), current: prepared.current, authorized: prepared.current,
      async claim(subject, message) {
        assert.deepEqual(subject, target);
        assert.equal(message, input.message);
        return ++claims === 1;
      },
      async launch() { return local.channel; },
    }));
    const result = await driver.execute(input);
    assert.equal(result.text, 'ok 🌱');
    assert.equal(result.requestedModel, antigravityModel);
    assert.deepEqual(await driver.execute(input), result);
    active = { ...selection, selectionRevision: 's2' };
    assert.equal(await prepared.current(), false);
    await assert.rejects(driver.execute(input), { kind: 'authority' });
    assert.equal(claims, 1);
    assert.deepEqual(local.events, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'close']);
  });
});

test('a saved memory that exceeds 64,000 units reaches the workspace target in full', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const prepared = await prepareWorkspaceTurn(await job(lane, 1));
    const request = {
      message: 'Saved notes: ' + '&'.repeat(65_536) + '\nWhich dates are open?', turnId: 'turn-1',
      execution: { runId: 'run-1', executionId: 'execution-1', fence: 1 },
    };
    const input = prepared.input(request);
    assert(input.message.includes('&amp;'.repeat(65_536) + '\nWhich dates are open?'));
    workspaceTurnTarget(input);
    assert.throws(() => prepared.input({ ...request, message: request.message + '字'.repeat(20_000) }), { kind: 'unsupported' });
    assert.throws(() => workspaceTurnTarget({ ...input, message: '字'.repeat(128_001) }), { kind: 'invalid' });
  });
});

test('preparation refuses an ordinary job, a different workspace or a missing actor', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 0);
    const ordinary = routeFor('google', 'workspace-key');
    assert(ordinary);
    for (const change of [
      { modelRoute: ordinary }, { workspaceId: 'TOTHER' }, { channelId: 'DOTHER' },
      { modelUnavailable: true }, { model: 'openai/other' }, { effort: 'high' },
    ] as const) {
      await assert.rejects(prepareWorkspaceTurn({
        ...request, assignment: { ...request.assignment, ...change },
      }), { kind: 'refused' });
    }
    await assert.rejects(prepareWorkspaceTurn(await job(lane, 3)), { kind: 'refused' });
    await assert.rejects(prepareWorkspaceTurn({
      ...request, read: async () => ({ ...selection, profileGeneration: 'changed' }),
    }), { kind: 'authority' });
  });
});

test('a long Agent fits once inside the instruction boundary and an oversized request is refused before dispatch', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    request.assignment.agent.instructions = 'Long Agent instructions. '.repeat(1500);
    request.assignment.teammates = [{ name: 'Another Agent', handle: 'another-agent', botUserId: 'UOTHER' }];
    const prepared = await prepareWorkspaceTurn(request);
    const execution = { runId: 'run-1', executionId: 'execution-1', fence: 1 };
    const input = prepared.input({ message: 'Tell me the status.', turnId: 'turn-1', execution });
    assert.equal(input.message.split(request.assignment.agent.instructions).length, 2);
    assert(input.message.includes('<saved_agent_instructions>'));
    assert(!input.message.includes('@another-agent'));
    const longer = prepared.input({ message: '&'.repeat(12_000), turnId: 'turn-1', execution });
    assert(longer.message.includes('&amp;'.repeat(12_000)));
    assert.throws(() => prepared.input({ message: '&'.repeat(72_000), turnId: 'turn-1', execution }), { kind: 'unsupported' });
  });
});
