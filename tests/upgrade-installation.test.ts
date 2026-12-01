import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error Release tooling JavaScript helper.
import { createDeploymentInspector } from '../scripts/lib/inspect-deployment.mjs';
// @ts-expect-error Release tooling JavaScript helper.
import { validateTarget, validateInstallation, assertCompatibleRelease, assertSameInstallation, inventoryDigest, normalizeStoredInstallation, overlayInstallation } from '../scripts/lib/upgrade-installation.mjs';
import { TOOL_RESULT_CLEARING_SETTING_VARIABLES, TOOL_RESULT_CLEARING_VARIABLE } from '../src/config/tool-result-clearing.ts';
import { PROVIDER_BASE_URL_ENV_VARS } from '../src/config/provider-keys.ts';
import { TAG_STATE_LOCATION_HINT_VARIABLE } from '../src/config/state-rpc.ts';
import { FROZEN_MCP_SURFACE, MCP_SURFACE_VARIABLE } from '../src/management/mcp-v5/surface.ts';

function fixture() {
  return {
    exists: true, fingerprint: 'old:100', versions: [{ version_id: 'old', percentage: 100 }],
    secretNames: ['CHICKPEA_AUTH_SECRET', 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID', 'CHICKPEA_CREDENTIAL_KEY_V1', 'OPENAI_API_KEY'],
    bindings: [
      ...['CHICKPEA_AUTH_SECRET', 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID', 'CHICKPEA_CREDENTIAL_KEY_V1', 'OPENAI_API_KEY'].map((name) => ({ name, type: 'secret_text' })),
      { name: 'AUTH_DB', type: 'd1', id: 'db-1' },
      { name: 'TAG_STATE', type: 'durable_object_namespace', namespace_id: 'ns-1', class_name: 'TagStateStore' },
      { name: 'AI', type: 'ai' }, { name: 'ASSETS', type: 'assets' }, { name: 'CF_VERSION_METADATA', type: 'version_metadata' },
      ...Object.entries({ CHICKPEA_APP_VERSION: '0.1.0', CHICKPEA_SOURCE_COMMIT: 'a'.repeat(40), CHICKPEA_SETUP_CAPABILITY_DIGEST: 'a'.repeat(43), CHICKPEA_SETUP_CAPABILITY_ISSUED_AT: '1780000000000', DO_NOT_TRACK: '1' }).map(([name, text]) => ({ name, text, type: 'plain_text' })),
    ],
  };
}
test('guided upgrades reject Sandbox profiles and malformed readiness origins', () => {
  const target = { account: 'a'.repeat(32), worker: 'customer', profile: 'core', url: 'https://customer.example/' };
  assert.equal(validateTarget(target).url, 'https://customer.example');
  assert.throws(() => validateTarget({ ...target, profile: 'sandbox' }), /Sandbox container images/);
  for (const url of ['http://customer.example', 'https://user:password@customer.example', 'https://customer.example/admin', 'https://customer.example/?token=x']) {
    assert.throws(() => validateTarget({ ...target, url }), /existing public HTTPS/);
  }
});
test('a live coding sandbox gets the sandbox update route instead of a binding mismatch', () => {
  const remote = fixture();
  remote.bindings.push({ name: 'SANDBOX', type: 'durable_object_namespace', namespace_id: 'ns-2', class_name: 'Sandbox' });
  assert.throws(() => validateInstallation(remote), /serves the coding sandbox.*npm run deploy:sandbox/s);
  // Sandbox installs also carry the checkpoint bucket; it must not mask the route.
  (remote.bindings as Array<Record<string, string>>).push({ name: 'BACKUP_BUCKET', type: 'r2_bucket', bucket_name: 'customer-backup-bucket' });
  assert.throws(() => validateInstallation(remote), /serves the coding sandbox.*npm run deploy:sandbox/s);
});
test('inspection performs only reads and returns the serving inventory', () => {
  const calls: string[][] = [];
  const inspector = createDeploymentInspector((args: string[]) => {
    calls.push(args);
    if (args[0] === 'secret') return { status: 0, stdout: JSON.stringify([{ name: 'CHICKPEA_AUTH_SECRET' }]) };
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: 'old', percentage: 100 }] }) };
    return { status: 0, stdout: JSON.stringify({ resources: { bindings: fixture().bindings } }) };
  });
  assert.equal(inspector.inspect().fingerprint, 'old:100');
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['secret', 'list'], ['deployments', 'status'], ['versions', 'view']]);
});
test('serving secret authority survives a transient empty script-wide list after upload', () => {
  const inspector = createDeploymentInspector((args: string[]) => {
    if (args[0] === 'secret') return { status: 0, stdout: '[]' };
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: fixture().versions }) };
    return { status: 0, stdout: JSON.stringify({ resources: { bindings: fixture().bindings } }) };
  });
  const installed = validateInstallation(inspector.inspect());
  assert.deepEqual(installed.secretNames, fixture().secretNames.sort());
  assert.equal(installed.workerVersion, 'old');
});
test('script-wide secret names cannot substitute for missing serving-version authority', () => {
  const inspector = createDeploymentInspector((args: string[]) => {
    if (args[0] === 'secret') return { status: 0, stdout: JSON.stringify(fixture().secretNames.map((name) => ({ name }))) };
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: fixture().versions }) };
    return { status: 0, stdout: JSON.stringify({ resources: { bindings: fixture().bindings.filter((binding) => binding.type !== 'secret_text') } }) };
  });
  assert.throws(() => validateInstallation(inspector.inspect()), /Permanent auth or credential-encryption secrets are missing/);
});
test('installation preserves supported vars and resources without copying secrets', () => {
  const installation = validateInstallation(fixture());
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  const overlaid = overlayInstallation(config, installation, { worker: 'custom', profile: 'core' });
  assert.equal(overlaid.d1_databases[0].database_id, 'db-1');
  assert.equal(overlaid.vars.DO_NOT_TRACK, '1');
  assert.equal(overlaid.vars.CHICKPEA_APP_VERSION, '0.1.1');
  assert.equal(JSON.stringify(overlaid).includes('OPENAI_API_KEY'), false);
  for (const name of ['NEW_RELEASE_SETTING', 'SLACK_TAG_MODEL']) {
    assert.throws(() => overlayInstallation({ ...config, vars: { ...config.vars, [name]: 'new' } }, installation, { worker: 'custom', profile: 'core' }), /new Worker variable/);
  }
  assert.throws(() => overlayInstallation({ ...config, kv_namespaces: [{ binding: 'NEW_CACHE', id: 'new' }] }, installation, { worker: 'custom', profile: 'core' }), /unsupported resource/);
});
// Defect caught: an upgrade that refuses, or drops, an installation's residency hold windows.
test('an upgrade keeps the residency hold windows an installation set', () => {
  const remote: any = fixture();
  remote.bindings.push({ name: 'CHICKPEA_RESIDENCY_HOLD_MS', type: 'plain_text', text: '600000' });
  remote.bindings.push({ name: 'CHICKPEA_STORE_RESIDENCY_HOLD_MS', type: 'plain_text', text: '3600000' });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  const { vars } = overlayInstallation(config, installation, { worker: 'custom', profile: 'core' });
  assert.equal(vars.CHICKPEA_RESIDENCY_HOLD_MS, '600000');
  assert.equal(vars.CHICKPEA_STORE_RESIDENCY_HOLD_MS, '3600000');
});
// Defect caught: an upgrade that refuses, or drops, an installation's Slack admission path.
test('an upgrade keeps the Slack admission path an installation set', () => {
  const remote: any = fixture();
  remote.bindings.push({ name: 'CHICKPEA_SLACK_ADMISSION', type: 'plain_text', text: 'store' });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  assert.equal(overlayInstallation(config, installation, { worker: 'custom', profile: 'core' }).vars.CHICKPEA_SLACK_ADMISSION, 'store');
});
// Defect caught: an upgrade that refuses, or drops, an installation's host answer release.
test('an upgrade keeps the host answer release and its hold an installation set', () => {
  const remote: any = fixture();
  remote.bindings.push({ name: 'CHICKPEA_SLACK_ANSWER_RELEASE', type: 'plain_text', text: 'host' });
  remote.bindings.push({ name: 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS', type: 'plain_text', text: '600' });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  const { vars } = overlayInstallation(config, installation, { worker: 'custom', profile: 'core' });
  assert.deepEqual([vars.CHICKPEA_SLACK_ANSWER_RELEASE, vars.CHICKPEA_SLACK_ANSWER_RELEASE_CHARS], ['host', '600']);
});
// Defect caught: an upgrade that refuses, or drops, an installation's connection health actions.
test('an upgrade keeps the connection health actions an installation set', () => {
  const remote: any = fixture();
  remote.bindings.push({ name: 'CHICKPEA_CONNECTION_HEALTH_ACTIONS', type: 'plain_text', text: 'act' });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  assert.equal(overlayInstallation(config, installation, { worker: 'custom', profile: 'core' }).vars.CHICKPEA_CONNECTION_HEALTH_ACTIONS, 'act');
});
// Defect caught: an upgrade that refuses, or drops, an installation's Anthropic tool result clearing or one of its settings.
test('an upgrade keeps the Anthropic tool result clearing and its settings an installation set', () => {
  const remote: any = fixture();
  const set: Record<string, string> = {
    [TOOL_RESULT_CLEARING_VARIABLE]: 'on',
    [TOOL_RESULT_CLEARING_SETTING_VARIABLES.triggerTokens]: '40000',
    [TOOL_RESULT_CLEARING_SETTING_VARIABLES.keepToolUses]: '4',
    [TOOL_RESULT_CLEARING_SETTING_VARIABLES.clearAtLeastTokens]: '10000',
  };
  for (const [name, text] of Object.entries(set)) remote.bindings.push({ name, type: 'plain_text', text });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  const { vars } = overlayInstallation(config, installation, { worker: 'custom', profile: 'core' });
  for (const [name, text] of Object.entries(set)) assert.equal(vars[name], text, name);
});
// Defect caught: an upgrade that refuses, or drops, an installation's frozen MCP surface, state store location hint, or a provider's base URL.
test('an upgrade keeps the MCP surface, the state location hint and every provider base URL an installation set', () => {
  const remote: any = fixture();
  const set: Record<string, string> = {
    [MCP_SURFACE_VARIABLE]: FROZEN_MCP_SURFACE,
    [TAG_STATE_LOCATION_HINT_VARIABLE]: 'weur',
    ...Object.fromEntries(Object.values(PROVIDER_BASE_URL_ENV_VARS).map((name) => [name, 'https://models.example.test/v1'])),
  };
  for (const [name, text] of Object.entries(set)) remote.bindings.push({ name, type: 'plain_text', text });
  const installation = validateInstallation(remote);
  const config = { name: 'custom', vars: { CHICKPEA_APP_VERSION: '0.1.1', CHICKPEA_SOURCE_COMMIT: 'b'.repeat(40) }, d1_databases: [{ binding: 'AUTH_DB', database_name: 'auth', database_id: '' }], durable_objects: { bindings: [{ name: 'TAG_STATE', class_name: 'TagStateStore' }] }, ai: { binding: 'AI' }, assets: { binding: 'ASSETS' }, version_metadata: { binding: 'CF_VERSION_METADATA' } };
  const { vars } = overlayInstallation(config, installation, { worker: 'custom', profile: 'core' });
  for (const [name, text] of Object.entries(set)) assert.equal(vars[name], text, name);
});
test('a retired variable does not block an upgrade and is not carried forward', () => {
  const value: any = fixture();
  value.bindings.push({ name: 'SLACK_TAG_UNASSIGNED_HINT', type: 'plain_text', text: 'false' });
  const installation = validateInstallation(value);
  assert.equal(Object.hasOwn(installation.variables, 'SLACK_TAG_UNASSIGNED_HINT'), false);
  assert.equal(installation.resourceDigest, validateInstallation(fixture()).resourceDigest);
});
test('a receipt written while the variable was preserved continues against the current inspection', () => {
  const current = validateInstallation(fixture());
  // The earlier upgrader carried the variable in the stored inventory and its digest.
  const variables = { ...current.variables, SLACK_TAG_UNASSIGNED_HINT: 'false' };
  const legacy = JSON.parse(JSON.stringify({ ...current, variables,
    resourceDigest: inventoryDigest({ resources: current.resources, variables, secretNames: current.secretNames }) }));
  assert.throws(() => assertSameInstallation(legacy, current), /changed after inspection/);
  assert.deepEqual(normalizeStoredInstallation(legacy), current);
  assert.deepEqual(normalizeStoredInstallation(JSON.parse(JSON.stringify(current))), current);
});
test('ambiguous identity, unknown configuration and missing authority are refused', () => {
  for (const change of [
    (value: any) => { value.versions.push({ version_id: 'other', percentage: 10 }); },
    (value: any) => { value.secretNames = []; },
    (value: any) => { value.bindings.push({ name: 'UNKNOWN', type: 'plain_text', text: 'private' }); },
    (value: any) => { value.bindings.push({ name: 'OPENAI_API_KEY', type: 'plain_text', text: 'private' }); },
    (value: any) => { value.bindings.push({ name: 'CACHE', type: 'kv_namespace', namespace_id: 'new' }); },
    (value: any) => { value.bindings = value.bindings.filter((binding: any) => binding.name !== 'AUTH_DB'); },
  ]) {
    const value = fixture(); change(value); assert.throws(() => validateInstallation(value));
  }
});
test('equal migration digests alone do not authorize a transition', () => {
  const migrations = Object.fromEntries(['d1', 'workerConfiguration', 'identity', 'configuration', 'work'].map((key, index) => [key, String(index + 1).repeat(64)]));
  const before = { formatVersion: 1, version: '0.1.0', storageGeneration: 1, supportedOrigins: [], migrations };
  const after = { ...before, version: '0.1.1', supportedOrigins: [] };
  assert.throws(() => assertCompatibleRelease(before, after), /supported/);
  after.supportedOrigins = ['0.1.0'] as never[];
  assert.doesNotThrow(() => assertCompatibleRelease(before, after));
  assert.throws(() => assertCompatibleRelease(before, { ...after, migrations: { ...migrations, d1: 'f'.repeat(64) } }), /migration/);
});
