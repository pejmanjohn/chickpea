import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { commands, createHarness, runHarness, writeCutoverArtifact } from './deploy-with-epilogue.fixture.ts';
// @ts-expect-error Deployment tooling is JavaScript.
import { applyCloudflareDeploymentProfile as apply, classifyCloudflareDeploymentProfile as classify } from '../scripts/cloudflare-deployment-profile.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { validateNativeEngineOverlay } from '../scripts/lib/native-engine-profile.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { exportsNativeEngine } from '../scripts/worker-artifact.mjs';

const workerName = 'chickpea-cobalt-live';
const registration = { target: 'cobalt', role: 'branch', workerName, authDatabaseId: 'test-database-id' };
const nativeEngineClaim = { registration, claim: { target: 'cobalt', leaseNonce: 'nonce' } };
const route = { agentId: 'agent_example', engine: 'claude-code', ownerMembershipId: 'member_example' };
const routes = JSON.stringify([route]);
const lane = {
  CHICKPEA_DEPLOY_TARGET: 'cobalt', CHICKPEA_DEPLOY_AUTH_DB_ID: registration.authDatabaseId,
  CHICKPEA_DEPLOY_SCHEMA_GENERATION: 'd1:0003_client_assertion_expiry;do:v12',
};
const enabled = { ...lane, CHICKPEA_DEPLOY_NATIVE_ENGINE: 'on', CHICKPEA_NATIVE_ENGINES: routes };
const binding = { name: 'ENGINE', class_name: 'NativeEngine', script_name: workerName + '-native-engine' };
const config = () => ({
  d1_databases: [{ binding: 'AUTH_DB', migrations_dir: 'migrations/better-auth' }],
  migrations: [{ tag: 'v12' }], durable_objects: { bindings: [] as object[] }, vars: {} as Record<string, string>,
});

test('enabling the companion changes only the external binding and route list on either main profile', () => {
  for (const profile of ['core', 'sandbox']) {
    const baseline = config();
    apply(baseline, { ...lane, CHICKPEA_DEPLOY_PROFILE: profile });
    assert.equal(baseline.vars.CHICKPEA_NATIVE_ENGINES, undefined);
    assert.ok(!baseline.durable_objects.bindings.some(b => 'name' in b && b.name === 'ENGINE'));
    const artifact = config();
    const selected = apply(artifact, { ...enabled, CHICKPEA_DEPLOY_PROFILE: profile }, { nativeEngineClaim });
    baseline.durable_objects.bindings.push(binding);
    baseline.vars.CHICKPEA_NATIVE_ENGINES = routes;
    assert.deepEqual(artifact, baseline);
    assert.equal(classify(artifact), profile);
    validateNativeEngineOverlay(artifact, selected, enabled, nativeEngineClaim);
  }
});

test('a selector typo, name override, missing claim or non-standalone target cannot activate the engine', () => {
  for (const override of [
    { CHICKPEA_DEPLOY_NATIVE_ENGINE: '' }, { CHICKPEA_DEPLOY_NATIVE_ENGINE: 'park' },
    { CHICKPEA_NATIVE_ENGINE_WORKER_NAME: binding.script_name }, { CHICKPEA_DEPLOY_NATIVE_ENGINE_NAME: 'other' },
    { CHICKPEA_DEPLOY_TARGET: 'production' }, { CHICKPEA_DEPLOY_TARGET: 'staging' }, { CHICKPEA_DEPLOY_TARGET: '' },
    { CHICKPEA_DEPLOY_AUTH_DB_ID: '' }, { CI: 'true' }, { WORKERS_CI: '1' }, { CHICKPEA_TENANCY: 'installation' },
    { CHICKPEA_INSTALLATION_LANE: 'cobalt' }, { CHICKPEA_UPGRADE_CONTEXT: 'install' },
    { CHICKPEA_NATIVE_ENGINES: '[]' }, { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route, route]) },
    { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route, { ...route, agentId: 'b', ownerMembershipId: 'other' }]) },
  ]) assert.throws(() => apply(config(), { ...enabled, ...override }, { nativeEngineClaim }));
  assert.throws(() => apply(config(), enabled), /claimed standalone/);
  assert.throws(() => apply(config(), { ...lane, CHICKPEA_NATIVE_ENGINES: routes }), /require/);
  assert.throws(() => apply({ ...config(), vars: { CHICKPEA_TENANCY: 'installation' } }, enabled, { nativeEngineClaim }));
});

test('a local class, migration, export, container or swapped external binding cannot land on main', () => {
  for (const overrides of [
    { durable_objects: { bindings: [{ name: 'OTHER', class_name: 'NativeEngine' }] } },
    { containers: [{ class_name: 'NativeEngine' }] }, { exports: { NativeEngine: {} } },
    { migrations: [{ tag: 'v12', new_sqlite_classes: ['NativeEngine'] }] },
    { durable_objects: { bindings: [binding] } },
  ]) assert.throws(() => apply({ ...config(), ...overrides }, enabled, { nativeEngineClaim }), /Unsafe/);
  for (const source of ['export class NativeEngine {}', 'export { x as NativeEngine };', 'export const NativeEngine = x;']) {
    assert.equal(exportsNativeEngine(source), true);
  }
  const artifact = config();
  const selected = apply(artifact, enabled, { nativeEngineClaim });
  for (const changed of [[], [binding, binding], [{ ...binding, script_name: 'wrong' }], [{ ...binding, environment: 'prod' }]]) {
    artifact.durable_objects.bindings = changed;
    assert.throws(() => validateNativeEngineOverlay(artifact, selected, enabled, nativeEngineClaim), /Unsafe/);
  }
});

function mainDeployment(t: TestContext) {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'cobalt', databaseId: registration.authDatabaseId });
  const env = {
    ...lane, CHICKPEA_DEPLOY_SCHEMA_GENERATION: 'd1:0002_mcp_oauth;do:v9', DEPLOY_TEST_REGISTERED_WORKER: workerName,
    DEPLOY_TEST_WORKER_EXISTS: '1',
    DEPLOY_TEST_SECRET_LIST: JSON.stringify(['CHICKPEA_AUTH_SECRET', 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID',
      'CHICKPEA_CREDENTIAL_KEY_KEY_V1'].map(name => ({ name }))),
    CHICKPEA_DEPLOY_NATIVE_ENGINE: 'on', CI: undefined, WORKERS_CI: undefined,
  };
  const args = ['--skip-build', '--var', 'CHICKPEA_NATIVE_ENGINES:' + routes];
  const file = join(harness.root, 'dist-cf/chickpea/wrangler.json');
  function enableOverlay() {
    const artifact = JSON.parse(readFileSync(file, 'utf8'));
    artifact.durable_objects.bindings.push(binding);
    artifact.vars.CHICKPEA_NATIVE_ENGINES = routes;
    writeFileSync(file, JSON.stringify(artifact));
  }
  return { harness, args, env, enableOverlay };
}

test('an enabled main Worker rejects the companion token in its operator secrets before upload', t => {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const file = join(harness.root, 'operator.json');
  writeFileSync(file, JSON.stringify({ NATIVE_ENGINE_CLAUDE_TOKEN: 'fake-plan-secret' }), { mode: 0o600 });
  const result = runHarness(harness, args, { ...env, CHICKPEA_DEPLOY_SECRETS_FILE: file });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /NATIVE_ENGINE_CLAUDE_TOKEN.*cannot be supplied/);
  assert.doesNotMatch(result.stderr + result.stdout, /fake-plan-secret/);
  assert.ok(!commands(harness.logPath).some(line => line.startsWith('wrangler:["deploy"')));
});

test('the lane --var cannot bypass artifact checks or override the reviewed routes during upload', t => {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  const first = runHarness(harness, args, env);
  assert.match(first.stderr, /Unsafe native engine/);
  enableOverlay();
  const second = runHarness(harness, args, env);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(commands(harness.logPath).some(line => line.startsWith('wrangler:["deploy"')));
  assert.doesNotMatch(readFileSync(harness.logPath, 'utf8'), /CHICKPEA_NATIVE_ENGINES/);
});
