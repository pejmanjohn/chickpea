/**
 * D3-3: Amber and Cobalt bind their own secret egress script, as Chickpea
 * Cloud will, so the batch smoke runs the path production runs. The guarded
 * deploy puts the egress up first, inside the lane's lease.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { commands, createHarness, runHarness, writeCutoverArtifact } from './deploy-with-epilogue.fixture.ts';

const isEgressDeploy = (entry: string) => entry.startsWith('wrangler:["deploy","--config"');
const isWorkerUpload = (entry: string) => entry.startsWith('wrangler:["deploy"') && !isEgressDeploy(entry);

const LANE_ENV = {
  CHICKPEA_DEPLOY_TARGET: 'amber',
  CHICKPEA_DEPLOY_AUTH_DB_ID: 'test-database-id',
  CHICKPEA_DEPLOY_SCHEMA_GENERATION: 'd1:0002_mcp_oauth;do:v9',
  DEPLOY_TEST_WORKER_EXISTS: '1',
  DEPLOY_TEST_SECRET_LIST: JSON.stringify([
    { name: 'CHICKPEA_AUTH_SECRET' },
    { name: 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID' },
    { name: 'CHICKPEA_CREDENTIAL_KEY_KEY_V1' },
  ]),
  DEPLOY_TEST_LOG_MUTATION_LEASE: '1',
};

// Defect caught: a Worker version that binds a missing egress (Cloudflare refuses it), an egress deployed outside the lease, or one with telemetry on.
test('a lane deploys its own egress script, telemetry off, inside the lease and before the Worker', (context) => {
  const harness = createHarness();
  context.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id', secretEgress: 'chickpea-amber-live-egress' });
  const result = runHarness(harness, ['--skip-build', '--profile', 'lane-account', '--env', 'amber'], {
    ...LANE_ENV, WRANGLER_CI_OVERRIDE_NAME: 'chickpea-amber-live',
  });
  assert.equal(result.status, 0, result.stderr);
  const invoked = commands(harness.logPath);
  assert.ok(invoked.includes('egress-override-name:unset'), 'the egress keeps its own name, never the main Worker\'s');
  const begin = invoked.indexOf('environment-begin:amber');
  const d1 = invoked.findIndex((entry) => entry.includes('"migrations","apply"'));
  const egress = invoked.findIndex(isEgressDeploy);
  const upload = invoked.findIndex(isWorkerUpload);
  const complete = invoked.indexOf('environment-complete-lease:true');
  assert.ok(begin >= 0 && begin < d1 && d1 < egress && egress < upload && upload < complete, invoked.join('\n'));
  const lastRecheck = invoked.findLastIndex((entry) => entry.startsWith('environment-preflight:'));
  assert.ok(lastRecheck >= 0 && lastRecheck < egress, 'the egress deploys only after the lane\'s last recheck');
  assert.equal(invoked.filter(isEgressDeploy).length, 1);

  const args = JSON.parse(invoked[egress]!.slice('wrangler:'.length)) as string[];
  assert.deepEqual(args.slice(3), ['--profile', 'lane-account'], 'the account carries over; the main config\'s environment does not');
  const config = JSON.parse(invoked.find((entry) => entry.startsWith('egress-config:'))!.slice('egress-config:'.length));
  const root = realpathSync(harness.root);
  assert.equal(args[2], path.join(root, 'dist-cf', 'secret-egress', 'wrangler.json'));
  assert.deepEqual(config, {
    name: 'chickpea-amber-live-egress',
    main: path.join(root, 'src', 'secret-egress', 'worker.ts'),
    compatibility_date: '2026-06-01',
    compatibility_flags: ['global_fetch_strictly_public'],
    workers_dev: false,
    preview_urls: false,
    observability: { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } },
    logpush: false,
    tail_consumers: [],
    streaming_tail_consumers: [],
    upload_source_maps: false,
  });
  assert.match(result.stdout, /Deploying the secret egress script chickpea-amber-live-egress before the Worker/);
});

// Defect caught: the Worker uploaded with a binding to an egress that failed to deploy.
test('an egress that fails to deploy stops the lane deploy before the Worker changes', (context) => {
  const harness = createHarness();
  context.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id', secretEgress: 'chickpea-amber-live-egress' });
  const result = runHarness(harness, ['--skip-build'], { ...LANE_ENV, DEPLOY_TEST_EGRESS_FAIL: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /chickpea-amber-live-egress did not deploy, so the Worker was not changed\. Rerun the deploy to resume\./);
  const invoked = commands(harness.logPath);
  assert.ok(invoked.some(isEgressDeploy));
  assert.ok(!invoked.some(isWorkerUpload), 'no Worker upload');
  assert.ok(!invoked.some((entry) => entry.startsWith('environment-complete')), 'the lease stays open for the rerun');
});

// Defect caught: a lane bound to another lane's egress, which the deploy would put up and the Worker would call.
test('an artifact bound to another Worker\'s egress is refused before any lane mutation', (context) => {
  const harness = createHarness();
  context.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id', secretEgress: 'chickpea-cobalt-live-egress' });
  const result = runHarness(harness, ['--skip-build'], LANE_ENV);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /one SECRET_EGRESS, to chickpea-amber-live-egress/);
  const invoked = commands(harness.logPath);
  assert.ok(!invoked.some((entry) => entry.startsWith('environment-begin')));
  assert.ok(!invoked.some((entry) => entry.includes('"migrations","apply"') || entry.startsWith('wrangler:["deploy"')));
});

// Defect caught: an Amber artifact the profile never touched, which would run the direct path while the smoke passes.
test('an Amber artifact without the binding is refused before any lane mutation', (context) => {
  const harness = createHarness();
  context.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id', secretEgress: false });
  const result = runHarness(harness, ['--skip-build'], LANE_ENV);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /one SECRET_EGRESS, to chickpea-amber-live-egress/);
  const invoked = commands(harness.logPath);
  assert.ok(!invoked.some((entry) => entry.startsWith('environment-begin') || entry.startsWith('wrangler:["deploy"')));
});

// Defect caught: the temporary Worker secrets file left on disk when the deploy is interrupted while the egress deploys.
test('an interrupt while the egress deploys leaves no secrets file behind', (context) => {
  const harness = createHarness();
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'egress-interrupt-')));
  context.after(() => { rmSync(harness.root, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true }); });
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id' });
  const operatorFile = path.join(temp, 'operator-secrets.json');
  writeFileSync(operatorFile, JSON.stringify({ LANE_PROVIDER_KEY: 'synthetic-value' }), { mode: 0o600 });
  const result = runHarness(harness, ['--skip-build'], {
    ...LANE_ENV, DEPLOY_TEST_EGRESS_INTERRUPT: '1', TMPDIR: temp, CHICKPEA_DEPLOY_SECRETS_FILE: operatorFile,
  });
  assert.notEqual(result.status, 0);
  const invoked = commands(harness.logPath);
  assert.ok(invoked.some(isEgressDeploy), 'the egress deploy began');
  assert.ok(!invoked.some(isWorkerUpload), 'no Worker upload');
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith('chickpea-deploy-secrets-')), []);
});
