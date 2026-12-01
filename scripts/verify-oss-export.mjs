#!/usr/bin/env node
/**
 * Immutable source export gate: proves that an archive of HEAD is what users
 * install from. Runs the same hygiene checks as `verify:hygiene` on the exact
 * commit (manifest policy, leak scan, archive bytes, release manifest,
 * lockfile, package metadata, authentication contract, npm pack manifest),
 * then, inside the extracted archive with no `.git` and an empty npm cache:
 * a strict lockfile install, the build, the full root/CLI suite, the offline
 * turn/durability/provider checks, and a deployment dry run. The full suite
 * runs exactly once per release, here.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertNodeVersion } from './lib/node-version.mjs';
import { regressionEnvironment } from './verify-regression.mjs';
import { readBuildIdentity } from './lib/build-identity.mjs';
import { inspectSource } from './lib/source-export-policy.mjs';
import { formatHygieneReport } from './verify-hygiene.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function offlineVerificationEnvironment(env = process.env) {
  return {
    ...regressionEnvironment(env),
    // This verifier proves the exported package works without external traffic.
    // Exercise the same public opt-out contract users can select at runtime.
    DO_NOT_TRACK: '1',
  };
}

/**
 * The full suite's env. State is in memory, so there is no state file for
 * the Node credential keyring to sit beside; it goes in `keyringDirectory`.
 */
export function exportSuiteEnvironment(keyringDirectory, env = process.env) {
  return {
    ...offlineVerificationEnvironment(env),
    TAG_DB_PATH: ':memory:',
    SLACK_STATE_DB_PATH: ':memory:',
    CHICKPEA_AUTH_DB_PATH: ':memory:',
    CHICKPEA_CREDENTIAL_KEYRING_PATH: join(keyringDirectory, 'credential-keyring.json'),
  };
}

class ExportFailure extends Error {}

function fail(message) {
  throw new ExportFailure(message);
}

function run(command, args, options) {
  console.log(`$ ${[command, ...args].join(' ')}`);
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env,
    stdio: 'inherit',
  });
  console.log(`# ${[command, ...args].join(' ')}: ${Math.round((Date.now() - started) / 1000)} s`);
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed with exit ${result.status}`);
  }
  return result;
}

function main() {
  assertNodeVersion(process.version, { baseline: true });
  const env = offlineVerificationEnvironment();
  let scratch;
  let keyringDirectory;
  let passed = false;
  try {
    const inspection = inspectSource({ root: REPO_ROOT, revision: 'HEAD', keepScratch: true });
    console.log(formatHygieneReport(inspection, { revision: 'HEAD', workingTree: false }));
    if (!inspection.ok) fail('OSS export hygiene failed; fix the findings above (verify:hygiene reproduces them in seconds).');
    scratch = inspection.scratch;
    const { sourceCommit } = inspection;
    console.log(`SCRATCH=${scratch}`);
    if (readBuildIdentity(scratch).sourceCommit !== sourceCommit) {
      fail('Export must retain the exact verified source commit.');
    }

    run('npm', ['ci', '--strict-allow-scripts'], { cwd: scratch, env });
    // Artifact contracts must inspect a build of this archive, not skip because
    // dist-cf is absent in a fresh source checkout.
    run('npm', ['run', 'build'], { cwd: scratch, env });
    keyringDirectory = mkdtempSync(join(tmpdir(), 'chickpea-export-keyring-'));
    run('npm', ['run', 'test:ci'], { cwd: scratch, env: exportSuiteEnvironment(keyringDirectory) });
    run('node', ['scripts/verify-flue-offline-turn.mjs'], { cwd: scratch, env });
    run('npm', ['run', 'verify:durability'], { cwd: scratch, env });
    run('npm', ['run', 'verify:providers'], { cwd: scratch, env });
    // The default source export is the slim core profile, so its full build and
    // Wrangler dry run must succeed without a Docker-specific escape hatch.
    run('npm', ['run', 'deploy', '--', '--dry-run'], { cwd: scratch, env });

    console.log('OSS export verification passed');
    passed = true;
  } finally {
    if (keyringDirectory) rmSync(keyringDirectory, { recursive: true, force: true });
    if (!scratch) {
      // Hygiene failed before an archive was kept; nothing to preserve.
    } else if (passed && process.env.KEEP_EXPORT_SCRATCH !== '1') {
      rmSync(scratch, { recursive: true, force: true });
      console.log(`Cleaned SCRATCH=${scratch}`);
    } else {
      console.log(`Export scratch preserved at ${scratch}`);
    }
  }
}

// Node loads the entry by its real path. Compare real paths, or a run through a
// symlinked directory would skip every check and exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ExportFailure)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
