import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  workspaceSubscriptionEnrollmentConfigured as configured, configureWorkspaceSubscriptionEnrollment as configure, engineEnrolled,
  engineEnrollment, enginesConfigured, resetInstallationAdmissionForTests, workspaceSubscriptionEnabled as enabled,
} from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  freezeToolSelections, installedEngines, resolveModelRoute, routeFor, type ModelConnection, type Vendor,
} from '../src/config/model-routing.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const claude = { engine: 'claude-code' } as const;
const codex = { engine: 'codex' } as const;
const bindings = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([codex]), ENGINE: unusedEngineBinding };
const many = { ...bindings, CHICKPEA_TENANCY: 'installation' };
const scoped = (installationId: string) => scopeInstallationEnv(many, { installationId });
const a = scoped('a'), b = scoped('b');

function clock(t: TestContext) {
  const time = { now: 0 };
  resetInstallationAdmissionForTests({ now: () => time.now });
  t.after(() => resetInstallationAdmissionForTests());
  return time;
}

test('missing reader, unknown provider, unscoped or malformed tenancy and malformed answers fail closed', async t => {
  clock(t);
  assert.equal(await enabled(a, 'anthropic'), false);
  assert.deepEqual(engineEnrollment(a)?.routes, []);
  const read = t.mock.fn(async () => true);
  configure(read);
  for (const env of [undefined, {}, bindings, many, { CHICKPEA_TENANCY: 'invalid' }]) {
    assert.equal(await enabled(env, 'anthropic'), false);
  }
  assert.equal(await enabled(a, 'other' as Vendor), false);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(engineEnrollment(many)?.routes, []);
  for (const value of [null, undefined, 'true', { enabled: true }, 1, new Boolean(true)]) {
    configure(async () => value as boolean);
    assert.equal(await enabled(a, 'anthropic'), false);
    assert.deepEqual(engineEnrollment(a)?.routes, []);
  }
  const failure = t.mock.fn(() => { throw new Error('offline'); });
  configure(failure);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(failure.mock.callCount(), 1);
});

test('the enrollment probe and rate-limited warning reveal no installation or reader details', async t => {
  const time = clock(t);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(configured(), false);
  configure(async () => false);
  assert.equal(configured(), true);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(warn.mock.callCount(), 0);
  configure(() => { throw new Error('private'); });
  assert.equal(await enabled(a, 'anthropic'), false);
  time.now = 59_999;
  configure(async () => { throw new Error('private'); });
  assert.equal(await enabled(b, 'openai'), false);
  const message = JSON.stringify({ component: 'installation_admission', event: 'workspace_subscription_enrollment_unavailable' });
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[message]]);
  time.now++;
  configure(async () => 'invalid' as unknown as boolean);
  assert.equal(await enabled(a, 'openai'), false);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[message], [message]]);
  configure(undefined);
  assert.equal(configured(), false);
});

test('a hung enrollment read times out for all waiters and a late success cannot replace cached off', async t => {
  const time = clock(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const gate = Promise.withResolvers<boolean>();
  const read = t.mock.fn(() => gate.promise);
  configure(read);
  const pending = [enabled(a, 'anthropic'), enabled(a, 'anthropic')];
  await Promise.resolve();
  assert.equal(read.mock.callCount(), 1);
  time.now = 3000;
  t.mock.timers.tick(3000);
  assert.deepEqual(await Promise.all(pending), [false, false]);
  assert.equal(warn.mock.callCount(), 1);
  gate.resolve(true);
  time.now += 29_999;
  assert.equal(await enabled(a, 'anthropic'), false);
  assert.equal(engineEnrolled(a, claude), false);
  assert.equal(read.mock.callCount(), 1);
  time.now++;
  assert.equal(await enabled(a, 'anthropic'), true);
  assert.equal(read.mock.callCount(), 2);
});

test('the 2049th pair evicts only the oldest fresh enrollment decision', async t => {
  clock(t);
  configure(async () => true);
  for (let index = 0; index < 1024; index++) {
    const env = scoped(String(index));
    assert.ok(await enabled(env, 'anthropic'));
    assert.ok(await enabled(env, 'openai'));
  }
  assert.ok(engineEnrolled(scoped('0'), claude));
  assert.ok(await enabled(a, 'anthropic'));
  assert.equal(engineEnrolled(scoped('0'), claude), false);
  assert.ok(engineEnrolled(scoped('0'), codex));
  assert.ok(engineEnrolled(a, claude));
});

test('concurrent scoped decisions expire at 30 seconds on all four synchronous paths', async t => {
  const time = clock(t);
  const calls: string[] = [];
  configure(async (id, provider) => {
    calls.push(id + '/' + provider);
    return (id === 'a' && provider === 'anthropic' || id === 'b' && provider === 'openai') && time.now < 30_000;
  });
  await withCloudflareUserAgent(async () => {
    assert.deepEqual(await Promise.all([enabled(a, 'anthropic'), enabled(scoped('a'), 'anthropic'),
      enabled(b, 'anthropic'), enabled(a, 'openai'), enabled(b, 'openai')]), [true, true, false, false, true]);
    const first = ['a/anthropic', 'b/anthropic', 'a/openai', 'b/openai'];
    assert.deepEqual(calls, first);
    time.now = 29_999;
    assert.equal(await enabled(a, 'anthropic'), true);
    assert.equal(await enabled(a, 'openai'), false);
    assert.deepEqual(calls, first);
    assert.deepEqual(installedEngines(a), [claude]);
    assert.deepEqual(installedEngines(b), [codex]);
    assert.deepEqual(installedEngines(scoped('c')), []);
    assert.equal(enginesConfigured(a), true);
    assert.equal(enginesConfigured(scoped('c')), false);
    assert.equal(engineEnrolled(b, claude), false);
    assert.equal(engineEnrolled(a, claude), true);
    assert.deepEqual(engineEnrollment(a)?.routes, [claude]);
    assert.deepEqual(engineEnrollment(b)?.routes, [codex]);
    assert.deepEqual(engineEnrollment(scoped('c'))?.routes, []);
    time.now++;
    assert.deepEqual(installedEngines(a), []);
    assert.equal(enginesConfigured(a), false);
    assert.equal(engineEnrolled(a, claude), false);
    assert.deepEqual(engineEnrollment(a)?.routes, []);
    assert.deepEqual(calls, first);
    assert.equal(await enabled(a, 'anthropic'), false);
    assert.equal(await enabled(a, 'openai'), false);
    assert.deepEqual(calls, [...first, 'a/anthropic', 'a/openai']);
  });
});

test('replacing a reader invalidates pending results and cached answers', async t => {
  clock(t);
  const gate = Promise.withResolvers<boolean>();
  configure(() => gate.promise);
  const pending = [enabled(a, 'anthropic'), enabled(a, 'anthropic')];
  await Promise.resolve();
  configure(async () => false);
  assert.equal(await enabled(a, 'anthropic'), false);
  gate.resolve(true);
  assert.deepEqual(await Promise.all(pending), [false, false]);
  assert.equal(engineEnrolled(a, claude), false);
  configure(async () => true);
  assert.equal(await enabled(a, 'anthropic'), true);
  configure(undefined);
  assert.equal(engineEnrolled(a, claude), false);
});

test('only the requested subscription warms enrollment, never a key, an unrelated selection or a failed read', async t => {
  clock(t);
  const model = 'anthropic/claude-sonnet-4-6';
  const calls: string[] = [];
  configure(async (id, provider) => { calls.push(id + '/' + provider); return id === 'a'; });
  const frozen = frozenSubscription('workspace', 'claude-code');
  frozen.connection!.installationId = 'a';
  const view: ModelConnection = { ...frozen.connection!, vendor: 'anthropic', revision: 'selection',
    method: 'subscription', accessRevision: 'access', state: 'active', usable: true };
  const config = { getModelConnection: async (vendor: Vendor) => ({ ...view, vendor }) };
  const key = { getModelConnection: async () => ({ ...view, method: 'api_key' as const, revision: null }) };
  await withCloudflareUserAgent(async () => {
    await freezeToolSelections(config, a);
    await assert.rejects(resolveModelRoute(model, { getModelConnection: async () => { throw new Error(); } }, a));
    const standard = await resolveModelRoute(model, key, a);
    assert.equal(standard?.payer, 'workspace-key');
    assert.equal(await resolveModelRoute(model, config, a, standard), undefined);
    assert.deepEqual(calls, []);
    assert.equal(await resolveModelRoute(model, config, a), undefined);
    assert.equal(await resolveModelRoute(model, config, b), undefined);
    assert.equal(await resolveModelRoute(model, key, scoped('c'), frozen), undefined);
    assert.deepEqual(calls, ['a/anthropic', 'b/anthropic', 'c/anthropic']);
    assert.deepEqual(installedEngines(a), [claude]);
    assert.deepEqual(installedEngines(b), []);
    assert.equal(routeFor('anthropic', 'workspace-subscription', a)?.harness, 'claude-code');
    assert.equal(routeFor('openai', 'workspace-subscription', a), undefined);
    assert.equal(routeFor('anthropic', 'workspace-subscription', b), undefined);
    assert.equal(await resolveModelRoute(model, config, a, frozen), undefined);
    assert.equal((await resolveModelRoute(model, config, { ...bindings,
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([claude]) }, frozen))?.harness, 'claude-code');
    assert.deepEqual(installedEngines(bindings), [codex]);
    assert.deepEqual(calls, ['a/anthropic', 'b/anthropic', 'c/anthropic']);
  });
});

test('a missing hosted occurrence makes no native fallback read even with a warm route', async t => {
  clock(t);
  const { lookupAttemptModelAccess } = await import('../src/agents/model-access-lookup.ts');
  const { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } = await import('../src/agents/names.ts');
  const calls: string[] = [];
  const env = { ...a, TAG_STATE: { getByName: () => ({
    async routinesExecute(request: { kind: string }) {
      calls.push(request.kind);
      return { ok: true, value: { kind: 'agent_dispatch', envelope: null } };
    },
  }) } };
  configure(async () => true);
  assert.ok(await enabled(env, 'anthropic'));
  await withCloudflareUserAgent(async () => {
    await assert.rejects(lookupAttemptModelAccess({
      agentName: CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, instanceId: 'instance', submissionId: 'submission',
    }, async () => env), { code: 'scope_missing' });
  });
  assert.deepEqual(calls, ['find_running_agent_dispatch']);
});
