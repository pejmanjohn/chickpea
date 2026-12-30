import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { WebClient } from '@slack/web-api';

import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { ModelRouteUnavailableError } from '../src/config/installation-model-access.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { antigravityModel, type WorkspaceTurnSelection } from '../src/config/whole-turn-selection.ts';
import { resolveReferenceAuthority, resolveRoutineAgentAuthority, RoutineAuthorityError } from '../src/routines/agent-authority.ts';
import { routineTurn } from '../src/routines/prompt.ts';
import { resolveRoutineRuntimeAccess, resolveRoutineTurnAccess } from '../src/routines/runtime.ts';
import { configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { AGENT, BYSTANDER, CHANNEL, CREATOR, WORKSPACE } from './helpers/agent-recipe-setup.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

const scope = { workspaceId: WORKSPACE, installationId: 'installation_schedule' };
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, scope);
const subscription = {
  kind: 'subscription', ...scope, profileRef: 'fixture-profile', profileGeneration: 'first',
  selectionRevision: 'selection', runnerId: 'runner', policyRevision: 'policy', catalogRevision: 'catalog',
} as const;
const ordinary = { kind: 'ordinary', ...scope } as const;

async function fixture(t: TestContext, source: 'pinned' | 'default' = 'pinned') {
  const kit = await scheduleKit();
  const { config, dependencies: { identity } } = kit;
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => {
    configureWorkspaceTurnHost(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    settings.close();
    kit.db.close();
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct' });
  const routine = await kit.add();
  await kit.join();
  if (source === 'pinned') {
    await config.updateAgent(AGENT, { model: antigravityModel }, (await config.getAgent(AGENT)).revision);
  } else {
    await config.putWorkspaceModelDefault({
      workspaceId: WORKSPACE, modelId: antigravityModel, provenance: 'admin_selected', lastChangedByMembershipId: CREATOR,
    }, (await config.getWorkspaceModelDefault(WORKSPACE))?.revision ?? 0);
  }
  const run = await kit.manual();
  let selection: WorkspaceTurnSelection | undefined = subscription;
  const read = t.mock.fn(async () => selection);
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('Unexpected execution'));
  const credential = t.mock.method(settings, 'readModelCredential', unexpected);
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer', admit: unexpected, charge: unexpected,
  });
  configureWorkspaceTurnHost({ read, connect: unexpected, catalog: unexpected });
  t.after(() => {
    assert.equal(credential.mock.callCount(), 0);
    assert.equal(unexpected.mock.callCount(), 0);
  });
  const authority = (options: { initialData?: unknown; notice?: boolean } = {}) =>
    resolveRoutineAgentAuthority(routine, env, { config, identity, settings, ...options });
  const access = {
    authority: () => authority(),
    installationExecution: async () => ({
      workspaceId: WORKSPACE, transportMode: 'gateway' as const, botUserId: 'UBOT', sharedAppReads: false,
      client: { conversations: {
        info: async () => ({ ok: true, channel: { id: CHANNEL, is_member: true, team_id: WORKSPACE } }),
        members: async () => ({ ok: true, members: ['U0CREATOR', 'UBOT'] }),
      } } as unknown as WebClient,
    }),
  };
  return {
    ...kit, routine, run, authority, read, access, settings,
    select(value: WorkspaceTurnSelection | undefined) { selection = value; },
  };
}

for (const source of ['pinned', 'default'] as const) {
  test('a fresh routine keeps the workspace selection apart from its ' + source + ' model and member', async t => {
    const f = await fixture(t, source);
    const { assignment, engine } = await f.authority();
    assert(assignment.workspaceTurnKey);
    assert.equal(assignment.runtimeContract, 'chickpea-v1');
    assert.equal(assignment.modelUnavailable, true);
    assert.equal(assignment.modelRoute, undefined);
    assert.equal(assignment.modelCredential, undefined);
    assert.equal(engine, undefined);
    assert.equal(f.read.mock.callCount(), 1);
    const access = () => resolveRoutineTurnAccess(f.run, f.routine, env, f.access);
    const first = await access();
    assert.equal(first.workspaceTurnKey, assignment.workspaceTurnKey);
    assert.equal(first.actorMembershipId, CREATOR);
    assert.equal(first.config.model, antigravityModel);
    assert.equal(first.config.modelAttribution.source, source === 'default' ? 'workspace_default' : 'pinned');
    assert(!first.config.modelCredential && !first.config.modelRoute);
    await assert.rejects(resolveRoutineRuntimeAccess(f.run, f.routine, env, f.access), ModelRouteUnavailableError);
    f.select({ ...subscription, profileGeneration: 'second' });
    const second = await access();
    assert.equal(first.accessHash, second.accessHash);
    assert(second.workspaceTurnKey && second.workspaceTurnKey !== first.workspaceTurnKey);
    f.select(ordinary);
    const api = await resolveRoutineRuntimeAccess(f.run, f.routine, env, f.access);
    assert.equal(api.config.modelRoute?.payer, 'workspace-key');
    assert.equal(api.config.modelRoute?.harness, 'standard');
  });
}

test('an unavailable selection cannot authorize a key, and a lost member stops before selection', async t => {
  const f = await fixture(t);
  f.select(undefined);
  await assert.rejects(f.authority(), ModelRouteUnavailableError);
  f.select({ ...subscription, workspaceId: 'TOTHER' });
  await assert.rejects(f.authority(), ModelRouteUnavailableError);
  f.people.get(CREATOR)!.status = 'suspended';
  await assert.rejects(f.authority(), error => error instanceof RoutineAuthorityError && error.reason === 'creator_ineligible');
  assert.equal(f.read.mock.callCount(), 2);
});

test('an event preview checks editing rights and uses the same workspace decision', async t => {
  const f = await fixture(t);
  const { reference, assignment } = await f.authority();
  const preview = (runsAsMembershipId: string) => resolveReferenceAuthority({ ...reference, runsAsMembershipId }, env, {
    event: true, config: f.config, identity: f.dependencies.identity, settings: f.settings,
  });
  assert.deepEqual((await preview(CREATOR)).assignment, assignment);
  await assert.rejects(preview(BYSTANDER), error => error instanceof RoutineAuthorityError && error.reason === 'creator_ineligible');
  assert.equal(f.read.mock.callCount(), 2);
});

test('notices and already dispatched runs never choose a new workspace subscription', async t => {
  const f = await fixture(t);
  f.select(ordinary);
  const { assignment } = await f.authority();
  const runtimePlan = compileRuntimePlanV2({
    assignment, turn: routineTurn(f.run, f.routine, {}), instructions: 'Report the total.', memoryEpoch: 1,
    effectiveConnections: [],
  });
  assert.equal(runtimePlan.modelRoute?.payer, 'workspace-key');
  f.select(subscription);
  const notice = await f.authority({ notice: true });
  assert(!notice.assignment.workspaceTurnKey && !notice.assignment.modelRoute);
  const { modelRoute, ...legacy } = runtimePlan;
  for (const plan of [runtimePlan, legacy]) {
    const result = await f.authority({ initialData: { runtimePlan: plan, requestedModel: assignment.model } });
    assert.deepEqual(result.assignment.modelRoute, modelRoute);
    assert(!result.assignment.workspaceTurnKey);
  }
  assert.equal(f.read.mock.callCount(), 1);
  configureWorkspaceTurnHost(undefined);
  assert.deepEqual((await f.authority()).assignment, assignment);
});
