import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { isModelCredentialStore } from '../src/config/settings-store.ts';
import { dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import {
  antigravityModel, type SelectedWorkspaceTurn, type WorkspaceTurnReader, type WorkspaceTurnSelection,
} from '../src/config/whole-turn-selection.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost, resumeWorkspaceTurn } from '../src/slack/workspace-turn-host.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE, type RunPlanLane } from './helpers/run-plan-lane.ts';

const scope = { installationId: 'installation_a', workspaceId: WORKSPACE };
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, scope);
const ordinary = { kind: 'ordinary', ...scope } as const;
const selection: SelectedWorkspaceTurn = {
  kind: 'subscription', ...scope, profileRef: 'fixture-profile', profileGeneration: 'fixture-generation',
  selectionRevision: 'fixture-selection', runnerId: 'fixture-runner', policyRevision: 'fixture-policy',
  catalogRevision: 'fixture-catalog',
};

function install(read: WorkspaceTurnReader) {
  configureWorkspaceTurnHost({ read, catalog: async () => assert.fail(), connect: async () => assert.fail() });
}

function setup(t: TestContext, read: WorkspaceTurnReader = async () => ({ ...selection })) {
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  install(read);
  t.after(() => {
    configureWorkspaceTurnHost(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
}

async function job(lane: RunPlanLane, index: number) {
  const fixture = SLACK_FIXTURES[index]!;
  const turn = lane.turn(fixture);
  turn.speaker = { kind: 'chickpea_as_agent' };
  const original = await lane.assignment(fixture.agentId, fixture.place);
  const assignment: ResolvedAssignment = {
    ...original, runtimeContract: 'chickpea-v1', model: antigravityModel,
    agent: { ...original.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
  };
  return { env, turn, assignment, memoryEpoch: 1 };
}

function refused(result: ResolvedAssignment | undefined) {
  assert.equal(result?.modelUnavailable, true);
  assert.equal(result?.workspaceTurnKey, undefined);
}

test('queued turns share a workspace subscription and retain each requester after readback', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const state = lane.stores.slackState;
    for (const index of [1, 2]) {
      const { turn, assignment } = await job(lane, index);
      if (index === 2) turn.messageTs = '1793440000.000200';
      const pinned = await admitWorkspaceTurn(assignment, env);
      assert(pinned?.workspaceTurnKey);
      assert.equal(pinned.modelUnavailable, true);
      const id = turn.eventId;
      assert(await state.enqueueTurn!({ id, evtKey: 'evt:' + id, msgKey: 'msg:' + id, turn, assignment: pinned }));
      const saved = (await state.listPendingTurns!()).find(row => row.id === id);
      assert(saved);
      assert.equal(saved.assignment.workspaceTurnKey, pinned.workspaceTurnKey);
      assert.doesNotMatch(JSON.stringify(saved), /fixture-(profile|generation|selection|runner|policy|catalog)|"profileRef"/);
      install(async () => ({ ...selection }));
      const resumed = await resumeWorkspaceTurn({ env, turn: saved.turn, assignment: saved.assignment, memoryEpoch: 1 });
      assert.equal(resumed.route.profileRef, selection.profileRef);
      assert.equal(resumed.route.memberId, turn.actorMembershipId);
      assert.equal(resumed.plan.actorMembershipId, turn.actorMembershipId);
      assert.equal(resumed.plan.runtimeModel, 'antigravity/gemini-4-neon');
      assert.equal(await resumed.current(), true);
    }
  });
});

test('ordinary selections, other providers and unconfigured hosts leave standard admission alone', async t => {
  setup(t, async () => ordinary);
  await withRunPlanLane(async lane => {
    const { assignment } = await job(lane, 0);
    const original = structuredClone(assignment);
    assert.equal(await admitWorkspaceTurn(assignment, env), undefined);
    const read = t.mock.fn(async () => selection);
    install(read);
    assert.equal(await admitWorkspaceTurn({ ...assignment, model: 'openai/example' }, env), undefined);
    assert.equal(read.mock.callCount(), 0);
    configureWorkspaceTurnHost(undefined);
    assert.equal(await admitWorkspaceTurn(assignment, env), undefined);
    assert.deepEqual(assignment, original);
  });
});

test('a missing selection or funding and conflicting model details cannot launch a subscription turn', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const pinned = await admitWorkspaceTurn(request.assignment, env);
    assert(pinned?.workspaceTurnKey);
    const modelRoute = routeFor('google', 'workspace-key');
    assert(modelRoute);
    const modelCredential = {
      providerId: 'google', credentialRefId: 'stored_example', version: 1, sourceKind: 'stored',
      scopeLabel: null, label: 'Example', unknownRotation: false,
    } as const;
    for (const change of [{ modelRoute }, { modelCredential }]) {
      refused(await admitWorkspaceTurn({ ...request.assignment, ...change }, env));
      await assert.rejects(resumeWorkspaceTurn({ ...request, assignment: { ...pinned, ...change } }));
    }
    const { modelUnavailable: _, ...unmarked } = pinned;
    const { workspaceTurnKey: _key, ...unselected } = pinned;
    for (const assignment of [unselected, unmarked, { ...pinned, workspaceTurnKey: 'other' }]) {
      await assert.rejects(resumeWorkspaceTurn({ ...request, assignment }));
    }
    const missing = await job(lane, 3);
    for (const turn of [missing.turn, { ...request.turn, workspaceId: 'TOTHER' }]) {
      await assert.rejects(resumeWorkspaceTurn({ ...request, turn, assignment: pinned }));
    }
    configureWorkspaceTurnHost(undefined);
    await assert.rejects(resumeWorkspaceTurn({ ...request, assignment: pinned }));
    install(async () => undefined);
    refused(await admitWorkspaceTurn(request.assignment, env));
    install(async () => selection);
    configurePlatformFunding(undefined);
    refused(await admitWorkspaceTurn(request.assignment, env));
  });
});

test('promotion and resumption refuse a change of connection or payer', async t => {
  let active: WorkspaceTurnSelection = selection;
  setup(t, async () => active);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 0);
    const pinned = await admitWorkspaceTurn(request.assignment, env);
    assert(pinned?.workspaceTurnKey);
    const promoted = await admitWorkspaceTurn(request.assignment, env, pinned);
    assert.equal(promoted?.workspaceTurnKey, pinned.workspaceTurnKey);
    refused(await admitWorkspaceTurn(request.assignment, env, request.assignment));
    const resume = () => resumeWorkspaceTurn({ ...request, assignment: pinned });
    const prepared = await resume();
    for (const next of [{ ...selection, selectionRevision: 'replacement' }, ordinary]) {
      active = next;
      assert.equal(await prepared.current(), false);
      await assert.rejects(resume());
      refused(await admitWorkspaceTurn(request.assignment, env, pinned));
    }
  });
});

test('Slack DM admission consults the Google API credential only after an explicit ordinary choice', async t => {
  let choice: WorkspaceTurnSelection['kind'] | undefined = 'subscription';
  setup(t, async requested => choice === 'subscription' ? { ...selection, ...requested } :
    choice === 'ordinary' ? { kind: 'ordinary', ...requested } : undefined);
  await withAdmissionFixture(async ({ admission, enqueued, stores }) => {
    const agent = await stores.config.getAgent('agent_support');
    await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
    const settings = stores.settings;
    assert(isModelCredentialStore(settings));
    const read = t.mock.method(settings, 'readModelCredential');
    for (const [index, next] of (['subscription', undefined, 'ordinary'] as const).entries()) {
      choice = next;
      const turn = dmTurn('520' + index + '.000100', '<!subteam^SSUPPORT|@support> Tell me the status.');
      const result = await admitSlackTurn(await admission(turn, { platformEnv: env }));
      assert.equal(result.kind, 'admitted');
      const assignment = enqueued[index]?.assignment;
      assert(assignment);
      assert.equal(!!assignment.workspaceTurnKey, choice === 'subscription');
      assert.equal(assignment.modelUnavailable, choice === 'ordinary' ? undefined : true);
      assert.equal(assignment.modelRoute?.payer, choice === 'ordinary' ? 'workspace-key' : undefined);
      assert.equal(read.mock.calls.some(call => call.arguments[0] === 'google'), choice === 'ordinary');
    }
  });
});
