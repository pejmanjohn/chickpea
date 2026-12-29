import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests, type PlatformFundingPort } from '../src/config/platform-funding.ts';
import {
  antigravityModel, selectWorkspaceTurn, type SelectedWorkspaceTurn, type WorkspaceTurnReader,
} from '../src/config/whole-turn-selection.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

const hosted = { CHICKPEA_TENANCY: 'installation' };
const scope = { installationId: 'installation_a', workspaceId: 'TONE' };
const env = scopeInstallationEnv(hosted, scope);
const request = { workspaceId: scope.workspaceId, model: antigravityModel };
const ordinary = { kind: 'ordinary', ...scope } as const;
const selected: SelectedWorkspaceTurn = {
  kind: 'subscription', ...scope, profileRef: 'profile-a', profileGeneration: 'generation-1',
  selectionRevision: 'selection-1', runnerId: 'runner-a', policyRevision: 'policy-1', catalogRevision: 'catalog-1',
};

function host(t: TestContext, funding: PlatformFundingPort['funding'] = async () => 'customer') {
  configureInstallationAdmission(async () => 'admitted');
  const readFunding = t.mock.fn(funding);
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: readFunding,
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  t.after(() => {
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  return readFunding;
}

test('only an explicit ordinary choice allows Google API preparation, independently of subscription limits', async t => {
  const funding = host(t, async () => 'platform');
  const api = { ...request, model: 'google/gemini-4-carbon', effort: 'high' };
  assert.deepEqual(await selectWorkspaceTurn(env, async () => ordinary, api), ordinary);
  assert.equal(await selectWorkspaceTurn(env, async () => undefined, request), undefined);
  assert.equal(await selectWorkspaceTurn(env, async () => { throw new Error('unavailable'); }, request), undefined);
  assert.equal(await selectWorkspaceTurn(env, async () => ({ ...ordinary, profileRef: 'leftover' }), request), undefined);
  assert.equal(funding.mock.callCount(), 0);
});

test('a workspace lookup receives only the installation and workspace across requesters and Agents', async t => {
  host(t);
  const calls: unknown[] = [];
  const read: WorkspaceTurnReader = async input => {
    calls.push(input);
    return selected;
  };
  for (const memberId of ['member-a', 'member-b']) {
    const turn = { ...request, memberId, agentId: 'agent-' + memberId, channelId: 'CONE' };
    const result = await selectWorkspaceTurn(env, read, turn);
    assert.deepEqual(result, selected);
    assert(Object.isFrozen(result));
  }
  assert.deepEqual(calls, [scope, scope]);
});

test('neither an ordinary choice nor a subscription may come from another installation or workspace', async t => {
  const funding = host(t);
  for (const choice of [ordinary, selected]) {
    for (const change of [{ installationId: 'installation_b' }, { workspaceId: 'TTWO' }]) {
      assert.equal(await selectWorkspaceTurn(env, async () => ({ ...choice, ...change }), request), undefined);
    }
  }
  assert.equal(await selectWorkspaceTurn(env, async () => ({ ...selected, profileGeneration: '' }), request), undefined);
  assert.equal(funding.mock.callCount(), 0);
});

test('a missing scope, invalid workspace, other provider or suspended installation never reaches the reader', async t => {
  host(t);
  const read = t.mock.fn(async () => selected);
  for (const unscoped of [{}, hosted]) assert.equal(await selectWorkspaceTurn(unscoped, read, request), undefined);
  assert.equal(await selectWorkspaceTurn(env, read, { ...request, workspaceId: ' ' }), undefined);
  assert.equal(await selectWorkspaceTurn(env, read, { ...request, model: 'openai/example' }), undefined);
  configureInstallationAdmission(async () => 'refused');
  assert.equal(await selectWorkspaceTurn(env, read, request), undefined);
  assert.equal(read.mock.callCount(), 0);
});

test('a subscription needs customer funding for its own installation', async t => {
  const funding = host(t, async id => id === scope.installationId ? 'customer' : 'platform');
  const other = { installationId: 'installation_b', workspaceId: 'TTWO' };
  const read: WorkspaceTurnReader = async input => ({ ...selected, ...input });
  assert.deepEqual(await selectWorkspaceTurn(env, read, request), selected);
  assert.equal(await selectWorkspaceTurn(scopeInstallationEnv(hosted, other), read,
    { ...request, workspaceId: other.workspaceId }), undefined);
  assert.deepEqual(funding.mock.calls.map(call => call.arguments[0]), [scope.installationId, other.installationId]);
  configurePlatformFunding(undefined);
  assert.equal(await selectWorkspaceTurn(env, read, request), undefined);
});

test('an installation suspended during the funding check cannot start a subscription turn', async t => {
  host(t, async () => {
    configureInstallationAdmission(async () => 'refused');
    return 'customer';
  });
  assert.equal(await selectWorkspaceTurn(env, async () => selected, request), undefined);
});

test('resumption requires the same subscription, runner, policy and catalog as the frozen choice', async t => {
  host(t);
  const resume = (read: WorkspaceTurnReader) => selectWorkspaceTurn(env, read, request, selected);
  assert.deepEqual(await resume(async () => ({ ...selected })), selected);
  for (const field of ['profileRef', 'profileGeneration', 'selectionRevision', 'runnerId', 'policyRevision', 'catalogRevision']) {
    assert.equal(await resume(async () => ({ ...selected, [field]: 'replacement' })), undefined, field);
  }
  assert.equal(await resume(async () => ordinary), undefined);
  assert.equal(await resume(async () => undefined), undefined);
});

test('an unsupported model or effort cannot redirect a selected subscription to the API', async t => {
  host(t);
  const read = async () => selected;
  assert.deepEqual(await selectWorkspaceTurn(env, read, { ...request, effort: 'low' }), selected);
  assert.equal(await selectWorkspaceTurn(env, read, { ...request, effort: 'high' }), undefined);
  assert.equal(await selectWorkspaceTurn(env, read, { ...request, model: 'google/gemini-4-carbon' }), undefined);
});
