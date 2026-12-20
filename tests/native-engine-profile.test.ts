import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { commands, createHarness, runHarness, writeCutoverArtifact } from './deploy-with-epilogue.fixture.ts';
// @ts-expect-error Deployment tooling is JavaScript.
import { applyCloudflareDeploymentProfile as apply, classifyCloudflareDeploymentProfile as classify } from '../scripts/cloudflare-deployment-profile.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { companionName, validateNativeEngineOverlay } from '../scripts/lib/native-engine-profile.mjs';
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
    { durable_objects: { bindings: [{ name: 'OTHER', class_name: 'EngineOwner' }] } },
    { durable_objects: { bindings: [{ name: 'ENGINE_OWNER', class_name: 'Other' }] } },
    { containers: [{ class_name: 'EngineOwner' }] }, { exports: { EngineOwner: {} } },
    { migrations: [{ tag: 'v12', new_sqlite_classes: ['EngineOwner'] }] },
    { containers: [{ class_name: 'NativeEngine' }] }, { exports: { NativeEngine: {} } },
    { migrations: [{ tag: 'v12', new_sqlite_classes: ['NativeEngine'] }] },
    { durable_objects: { bindings: [binding] } },
    { services: [{ binding: 'OTHER', service: binding.script_name }] },
    { services: [{ binding: 'ENGINE', service: 'other' }] },
    { services: [{ binding: 'OUTBOUND', service: 'other', entrypoint: 'EngineOutbound' }] },
  ]) assert.throws(() => apply({ ...config(), ...overrides }, enabled, { nativeEngineClaim }), /Unsafe/);
  for (const source of ['export class NativeEngine {}', 'export { x as NativeEngine };', 'export const NativeEngine = x;', "export * from './chunk.js'"]) {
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

// Defect caught: violet and cobalt are registered under older Worker names, so
// a rule that demanded chickpea-<lane>-live refused every sandbox lane.
test('the companion takes the claimed lane\'s registered main Worker name, and nothing that is not a lane Worker', () => {
  const lanes: [string, string][] = [
    ['violet', 'chickpea-legacy-install-0000-abcd'], ['cobalt', 'chickpea-cobalt-grid'], ['amber', 'chickpea-amber-live'],
  ];
  for (const [target, registered] of lanes) {
    const env: Record<string, string> = { CHICKPEA_DEPLOY_TARGET: target };
    const authority = { registration: { ...registration, target, workerName: registered }, claim: { target, leaseNonce: 'nonce' } };
    assert.equal(companionName(env, authority), registered + '-native-engine');
    assert.ok((registered + '-native-engine').length <= 63);
    env.CHICKPEA_DEPLOY_WORKER_NAME = 'chickpea-' + target + '-live-2';
    assert.throws(() => companionName(env, authority), /claimed main Worker/);
    delete env.CHICKPEA_DEPLOY_WORKER_NAME;
    const another = target === 'amber' ? 'cobalt' : 'amber';
    for (const refused of ['alternate', '', 'chickpea-cloud-production-sandbox', 'chickpea-staging', 'chickpea-cloud',
      'Chickpea-Violet-Live', 'chickpea-' + 'a'.repeat(41), 'chickpea-' + another + '-live', 'chickpea-' + another + '-grid']) {
      authority.registration.workerName = refused;
      assert.throws(() => companionName(env, authority), /claimed main Worker/, refused);
    }
  }
});

test('the main overlay refuses a retained token even without an operator secrets file', t => {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const result = runHarness(harness, args, { ...env, DEPLOY_TEST_SECRET_LIST: JSON.stringify([
    ...JSON.parse(env.DEPLOY_TEST_SECRET_LIST), { name: 'NATIVE_ENGINE_CLAUDE_TOKEN' },
  ]) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /NATIVE_ENGINE_CLAUDE_TOKEN.*remove-main-secret/);
  assert.ok(!commands(harness.logPath).some(line => line.startsWith('wrangler:["deploy"')));
});

test('only the explicit native-engine deploy command dispatches through the guarded wrapper', t => {
  const { harness, env } = mainDeployment(t);
  writeFileSync(join(harness.root, 'scripts/native-engine-deploy.mjs'),
    'export function runCompanionCli(args) { console.log(JSON.stringify(args)); }');
  const result = runHarness(harness, ['native-engine', '--secrets-file', '/placeholder'], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '["deploy","--secrets-file","/placeholder"]');
});

test('bound main deploy forwards only validated Slack answer release settings alongside the overlay', t => {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const host = 'CHICKPEA_SLACK_ANSWER_RELEASE:host';
  const chars = 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS:';
  for (const flags of [
    ['--var', host, '--var', chars + '400'],
    ['--var=' + chars + '100', '--var=' + host],
    ['--var', host, '--var', chars + '4000'],
    ['--var', host],
    ['--var', 'CHICKPEA_SLACK_ANSWER_RELEASE:declared'],
    ['--var', chars + '400'],
    ['--var=' + chars + '120'],
  ]) {
    const result = runHarness(harness, [...args, ...flags], env);
    assert.equal(result.status, 0, result.stderr);
    const deploy = commands(harness.logPath).filter(line => line.startsWith('wrangler:["deploy"')).at(-1);
    assert.ok(deploy);
    assert.deepEqual(JSON.parse(deploy.slice('wrangler:'.length)), ['deploy', ...flags]);
  }
});

test('bound main deploy refuses invalid Slack settings, other vars and engine secrets before upload', t => {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const host = 'CHICKPEA_SLACK_ANSWER_RELEASE:host';
  const chars = 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS:';
  function refused(flags: string[], message: string) {
    const result = runHarness(harness, [...args, ...flags], env);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.trim(), message);
  }
  for (const value of ['', 'HOST', 'host:fake-secret', 'declared:fake-secret']) {
    refused(['--var', 'CHICKPEA_SLACK_ANSWER_RELEASE:' + value], 'CHICKPEA_SLACK_ANSWER_RELEASE must be host or declared.');
  }
  for (const value of ['', '99', '4001', '100.5', '1e3', '400:fake-secret']) {
    refused(['--var', host, '--var=' + chars + value], 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS must be an integer from 100 to 4000.');
  }
  const declared = 'CHICKPEA_SLACK_ANSWER_RELEASE:declared';
  for (const flags of [['--var', chars + '400', '--var', declared], ['--var=' + declared, '--var=' + chars + '120']]) {
    refused(flags, 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS cannot be used with CHICKPEA_SLACK_ANSWER_RELEASE:declared.');
  }
  refused(['--var', declared, '--var', host], 'Conflicting CHICKPEA_SLACK_ANSWER_RELEASE values.');
  refused(['--var', host, '--var', 'CHICKPEA_SLACK_ANSWER_RELEASE_OTHER:host'],
    'Only the route list and --profile are supported for native engine deployments.');
  for (const name of ['NATIVE_ENGINE_CLAUDE_TOKEN', 'NATIVE_ENGINE_CODEX_AUTH']) {
    refused(['--var', host, '--var', name + ':fake-secret'], 'Engine bindings cannot be supplied as Worker variables.');
  }
  assert.equal(existsSync(harness.logPath), false);
});

test('only a claimed overlay may select operator funding or an isolated member slot', t => {
  const { harness } = mainDeployment(t);
  const file = join(harness.root, 'operator.json');
  writeFileSync(file, JSON.stringify({ CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: Buffer.alloc(32, 7).toString('base64url') }), { mode: 0o600 });
  const member = { ...enabled, CHICKPEA_DEPLOY_SECRETS_FILE: file };
  const operator = { ...enabled, CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on' };
  for (const mode of [member, operator]) {
    assert.throws(() => apply(config(), mode));
    assert.throws(() => apply(config(), { ...mode, CHICKPEA_TENANCY: 'installation' }, { nativeEngineClaim }));
    const main = config();
    const selected = apply(main, mode, { nativeEngineClaim });
    validateNativeEngineOverlay(main, selected, mode, nativeEngineClaim);
    assert.equal(main.vars.CHICKPEA_ENGINE_MEMBER_KEY_ID, mode === member ? 'engine_fixture' : undefined);
    assert.equal(main.vars.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED, mode === operator ? 'on' : undefined);
    assert.ok(!Object.keys(main.vars).some(name => name.startsWith('CHICKPEA_CREDENTIAL_KEY_')));
    main.vars.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_other';
    assert.throws(() => validateNativeEngineOverlay(main, selected, mode, nativeEngineClaim));
  }
  assert.throws(() => apply(config(), { ...member, ...operator }, { nativeEngineClaim }));
  assert.throws(() => apply(config(), { ...enabled, CHICKPEA_ENGINE_MEMBER_KEY_ID: 'engine_other' }, { nativeEngineClaim }));
  assert.throws(() => apply(config(), { ...lane, CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on' }));
});

function memberUpload(t: TestContext) {
  const { harness, args, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const file = join(harness.root, 'operator.json');
  const slot = Buffer.alloc(32, 7).toString('base64url');
  writeFileSync(file, JSON.stringify({ CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: slot }), { mode: 0o600 });
  const artifact = join(harness.root, 'dist-cf/chickpea/wrangler.json');
  const config = JSON.parse(readFileSync(artifact, 'utf8'));
  config.vars.CHICKPEA_ENGINE_MEMBER_KEY_ID = 'engine_fixture';
  writeFileSync(artifact, JSON.stringify(config));
  return { harness, slot, run: (overrides: Record<string, string> = {}) => runHarness(harness, args, {
    ...env, CHICKPEA_DEPLOY_SECRETS_FILE: file, ...overrides,
  }), inventory: JSON.parse(env.DEPLOY_TEST_SECRET_LIST) };
}

test('guarded main upload adds the single member slot without replacing the ordinary selector', t => {
  const { harness, slot, run } = memberUpload(t);
  const result = run();
  assert.equal(result.status, 0);
  const { values } = JSON.parse(readFileSync(harness.secretCapturePath, 'utf8'));
  assert.ok(values.CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE === slot);
  assert.ok(!('CHICKPEA_CREDENTIAL_KEY_CURRENT_ID' in values));
  assert.ok(!('CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED' in values));
  assert.ok(!result.stdout.includes(slot) && !result.stderr.includes(slot));
  assert.doesNotMatch(result.stdout + result.stderr, /engine_fixture/i);
});

for (const existing of ['FIXTURE', 'EARLIER']) test('refuse an existing member slot before upload: ' + existing, t => {
  const { harness, run, inventory } = memberUpload(t);
  const result = run({ DEPLOY_TEST_SECRET_LIST: JSON.stringify([...inventory, { name: 'CHICKPEA_CREDENTIAL_KEY_ENGINE_' + existing }]) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /deploy unbound.*remove-member-slot.*fresh slot/i);
  assert.doesNotMatch(result.stderr + result.stdout, /engine_(fixture|earlier)/i);
  assert.ok(!existsSync(harness.secretCapturePath));
});

test('private main upload reports a fixed failing step and status without Wrangler output', t => {
  const { run } = memberUpload(t);
  const result = run({ DEPLOY_TEST_DEPLOY_R2_DISABLED: '1' });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /Uploaded 1 of 3 assets|10042|enable R2/i);
  assert.match(result.stderr, /Wrangler deploy failed with exit status 1.*upload could not be confirmed/i);
  const partial = run({ DEPLOY_TEST_DEPLOY_STATUS: '27' });
  assert.equal(partial.status, 27);
  assert.doesNotMatch(partial.stdout, /Current Version ID/);
  assert.match(partial.stderr, /Wrangler deploy failed with exit status 27.*upload observed/i);
});

const codexSwitch = 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED';
const codex = { ...enabled, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ ...route, engine: 'codex' }]) };
test('the main Codex route requires either its own explicit switch or a dedicated member slot', t => {
  for (const mode of [codex, { ...codex, CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on' }]) {
    assert.throws(() => apply(config(), mode, { nativeEngineClaim }), new RegExp(codexSwitch));
    const main = config();
    const paid = { ...mode, [codexSwitch]: 'on' };
    const selected = apply(main, paid, { nativeEngineClaim });
    assert.equal(main.vars[codexSwitch], 'on');
    validateNativeEngineOverlay(main, selected, paid, nativeEngineClaim);
    delete main.vars[codexSwitch];
    assert.throws(() => validateNativeEngineOverlay(main, selected, paid, nativeEngineClaim), /Unsafe/);
  }
  const { harness } = mainDeployment(t);
  const file = join(harness.root, 'member.json');
  writeFileSync(file, JSON.stringify({ CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: Buffer.alloc(32, 7).toString('base64url') }), { mode: 0o600 });
  const member = { ...codex, CHICKPEA_DEPLOY_SECRETS_FILE: file };
  const overlay = config();
  const selected = apply(overlay, member, { nativeEngineClaim });
  validateNativeEngineOverlay(overlay, selected, member, nativeEngineClaim);
  assert.equal(overlay.vars[codexSwitch], undefined);
  assert.throws(() => apply(config(), { ...member, [codexSwitch]: 'on' }, { nativeEngineClaim }), /mutually exclusive/);
});

test('unbound, invalid, preloaded and command-line Codex switches are refused', t => {
  const { harness, env, args } = mainDeployment(t);
  for (const flags of [['--var', codexSwitch + ':on'], ['--var=' + codexSwitch + '=on']]) {
    const result = runHarness(harness, [...args, ...flags], env);
    assert.match(result.stderr, /Engine bindings cannot be supplied/);
  }
  const result = runHarness(harness, ['--skip-build'], { ...env, CHICKPEA_DEPLOY_NATIVE_ENGINE: undefined, [codexSwitch]: 'on' });
  assert.match(result.stderr, /Operator funding requires/);
  assert.throws(() => apply(config(), { ...lane, [codexSwitch]: 'on' }));
  assert.throws(() => apply(config(), { ...codex, [codexSwitch]: 'yes' }, { nativeEngineClaim }));
  assert.throws(() => apply({ ...config(), vars: { [codexSwitch]: 'on' } }, enabled, { nativeEngineClaim }));
  assert.equal(existsSync(harness.logPath), false);
});

test('a retained dedicated slot cannot accompany a main Codex operator deploy', t => {
  const { harness, env, enableOverlay } = mainDeployment(t);
  enableOverlay();
  const file = join(harness.root, 'dist-cf/chickpea/wrangler.json');
  const artifact = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(artifact.vars, { [codexSwitch]: 'on', CHICKPEA_NATIVE_ENGINES: codex.CHICKPEA_NATIVE_ENGINES });
  writeFileSync(file, JSON.stringify(artifact));
  const result = runHarness(harness, ['--skip-build'], { ...env, [codexSwitch]: 'on', CHICKPEA_NATIVE_ENGINES: codex.CHICKPEA_NATIVE_ENGINES,
    DEPLOY_TEST_SECRET_LIST: JSON.stringify([...JSON.parse(env.DEPLOY_TEST_SECRET_LIST), { name: 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE' }]) });
  assert.match(result.stderr, /remove-member-slot/);
  assert.doesNotMatch(result.stderr + result.stdout, /engine_fixture/i);
  assert.ok(!existsSync(harness.secretCapturePath));
});
