import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { commands, createHarness, runHarness, writeCutoverArtifact } from './deploy-with-epilogue.fixture.ts';

const isEgressDeploy = (entry: string) => entry.startsWith('wrangler:["deploy","--config"');
const isWorkerUpload = (entry: string) => entry.startsWith('wrangler:["deploy"') && !isEgressDeploy(entry);
const isMigration = (entry: string) => entry.includes('"migrations","apply"');
const isMutation = (entry: string) => isMigration(entry) || isEgressDeploy(entry) || isWorkerUpload(entry);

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
};

function lane(context: { after: (fn: () => void) => void }) {
  const harness = createHarness();
  context.after(() => rmSync(harness.root, { recursive: true, force: true }));
  writeCutoverArtifact(harness, { target: 'amber', databaseId: 'test-database-id', secretEgress: 'chickpea-amber-live-egress' });
  return harness;
}

test('a lane deploy without a live shared lease is refused before it builds or mutates anything', (context) => {
  const harness = lane(context);
  const result = runHarness(harness, [], { ...LANE_ENV, DEPLOY_TEST_LANE_LEASE: 'lost' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^LEASE_LOST: the shared lease on amber has a new holder or is no longer live\. Stop here, and clean up nothing on the lane\.$/mu);
  const invoked = commands(harness.logPath);
  assert.deepEqual(invoked.filter((entry) => !entry.startsWith('source-')), ['lane-lease-renew:amber'], invoked.join('\n'));
});

test('a lane deploy checkpoints once, after its last local check and before its first mutation, and commits to the row first', (context) => {
  const harness = lane(context);
  const result = runHarness(harness, ['--skip-build'], { ...LANE_ENV, DEPLOY_TEST_LANE_LEASE: 'held' });
  assert.equal(result.status, 0, result.stderr);
  const invoked = commands(harness.logPath);
  const at = (find: (entry: string) => boolean) => invoked.findIndex(find);
  const renew = invoked.indexOf('lane-lease-renew:amber');
  const begin = invoked.indexOf('environment-begin:amber');
  const open = at((entry) => entry.startsWith('lane-window-open:amber:'));
  const commit = at((entry) => entry.startsWith('lane-window-commit:'));
  assert.equal(renew, at((entry) => !entry.startsWith('source-')), 'the lease is checked before anything else');
  assert.ok(begin >= 0 && begin < open, invoked.join('\n'));
  assert.ok(open < at(isMutation), 'no mutation before the checkpoint');
  assert.ok(at(isMigration) < at(isEgressDeploy) && at(isEgressDeploy) < at(isWorkerUpload) && at(isWorkerUpload) < commit, invoked.join('\n'));
  assert.equal(invoked.filter((entry) => entry.startsWith('lane-window-open:')).length, 1, 'one window for the whole mutating phase');
  assert.equal(invoked[open], 'lane-window-open:amber:{"claimNonce":"nonce"}', 'the row gets the deploy\'s intent');
  assert.ok(commit < invoked.findIndex((entry) => entry.startsWith('telemetry:')), invoked.join('\n'));
  assert.equal(invoked.includes('lane-window-abort'), false, 'a committed deploy aborts nothing');
});

test('a holder whose lease was taken during the build stops at the checkpoint with nothing mutated', (context) => {
  const harness = lane(context);
  const result = runHarness(harness, ['--skip-build'], { ...LANE_ENV, DEPLOY_TEST_LANE_LEASE: 'lost-at-checkpoint' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^LEASE_LOST: /mu);
  const invoked = commands(harness.logPath);
  assert.ok(invoked.includes('environment-begin:amber'));
  assert.equal(invoked.some(isMutation), false, invoked.join('\n'));
});

for (const step of ['migration', 'egress', 'upload'] as const) {
  test(`a hung ${step} is killed when the window ends, and the deploy stops without a commit or an abort`, async (context) => {
    const harness = lane(context);
    const started = Date.now();
    const result = runHarness(harness, ['--skip-build'], {
      ...LANE_ENV, DEPLOY_TEST_LANE_LEASE: 'held', DEPLOY_TEST_LANE_WINDOW_MS: '2000', DEPLOY_TEST_STEP_HANGS: step,
    }, 30_000);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(Date.now() - started < 5_000, 'the hung step did not run its minute');
    assert.match(result.stderr, /The deploy window on amber ended, so the deploy and its steps were stopped\. Run npm run env -- reconciliation amber before deploying again\./u);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + 8_000 - Date.now())));
    const invoked = commands(harness.logPath);
    assert.equal(invoked.includes('step-outlived-window'), false, 'the step was killed, not left running');
    assert.equal(invoked.some((entry) => entry.startsWith('lane-window-commit:') || entry === 'lane-window-abort'), false,
      'the window stays open in the row, because a step may have run past it');
    if (step === 'migration') assert.equal(invoked.some((entry) => isEgressDeploy(entry) || isWorkerUpload(entry)), false, 'nothing ran after the window');
  });
}

test('a deploy that fails inside the window closes it once its steps have exited', (context) => {
  const harness = lane(context);
  const result = runHarness(harness, ['--skip-build'], { ...LANE_ENV, DEPLOY_TEST_LANE_LEASE: 'held', DEPLOY_TEST_EGRESS_FAIL: '1' });
  assert.equal(result.status, 1);
  const invoked = commands(harness.logPath);
  assert.equal(invoked.at(-1), 'lane-window-abort', invoked.join('\n'));
  assert.equal(invoked.some(isWorkerUpload), false);
});

test('a machine without the coordinator file deploys a lane as before, with no window', (context) => {
  const harness = lane(context);
  const result = runHarness(harness, ['--skip-build'], LANE_ENV);
  assert.equal(result.status, 0, result.stderr);
  const invoked = commands(harness.logPath);
  assert.equal(invoked.some((entry) => entry.startsWith('lane-')), false, invoked.join('\n'));
  assert.ok(invoked.some(isWorkerUpload));
});

test('an older checkout\'s wrapper runs inside this runner\'s lease and window; a current one is forwarded as before', (context) => {
  const harness = createHarness();
  const pinned = mkdtempSync(path.join(tmpdir(), 'chickpea-deploy-pinned-'));
  context.after(() => {
    rmSync(harness.root, { recursive: true, force: true });
    rmSync(pinned, { recursive: true, force: true });
  });
  mkdirSync(path.join(pinned, 'scripts', 'lib'), { recursive: true });
  const wrapper = (status: number) => writeFileSync(path.join(pinned, 'scripts', 'deploy-with-epilogue.mjs'),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.DEPLOY_TEST_LOG, 'pinned-wrapper\\n');\nprocess.exit(${status});\n`);
  const env = { CHICKPEA_DEPLOY_TARGET: 'amber', DEPLOY_TEST_LANE_LEASE: 'held' };

  wrapper(0);
  assert.equal(runHarness(harness, ['--worktree', pinned, '--skip-build'], env).status, 0);
  assert.deepEqual(commands(harness.logPath), ['lane-pinned-renew:amber', 'lane-pinned-window-open:amber', 'pinned-wrapper', 'lane-pinned-window-commit']);

  rmSync(harness.logPath);
  wrapper(7);
  assert.equal(runHarness(harness, ['--worktree', pinned, '--skip-build'], env).status, 7);
  assert.equal(commands(harness.logPath).at(-1), 'lane-pinned-window-abort');

  rmSync(harness.logPath);
  const refused = runHarness(harness, ['--worktree', pinned, '--skip-build'], { ...env, DEPLOY_TEST_LANE_LEASE: 'lost' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^LEASE_LOST: /mu);
  assert.deepEqual(commands(harness.logPath), ['lane-pinned-renew:amber'], 'the older wrapper never started');

  rmSync(harness.logPath);
  wrapper(0);
  writeFileSync(path.join(pinned, 'scripts', 'lib', 'lane-deploy-window.mjs'), '');
  assert.equal(runHarness(harness, ['--worktree', pinned, '--skip-build'], env).status, 0);
  assert.deepEqual(commands(harness.logPath), ['pinned-wrapper']);

  rmSync(harness.logPath);
  rmSync(path.join(pinned, 'scripts', 'lib', 'lane-deploy-window.mjs'));
  assert.equal(runHarness(harness, ['--worktree', pinned], { DEPLOY_TEST_LANE_LEASE: 'held', CHICKPEA_DEPLOY_TARGET: 'production' }).status, 0);
  assert.equal(runHarness(harness, ['--worktree', pinned, '--dry-run'], env).status, 0);
  assert.equal(runHarness(harness, ['--worktree', pinned, '--preflight-only'], env).status, 0);
  assert.deepEqual(commands(harness.logPath), ['pinned-wrapper', 'pinned-wrapper', 'pinned-wrapper'], 'no window opens for a run that mutates nothing');
});
