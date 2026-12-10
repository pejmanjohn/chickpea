import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import * as environmentRegistryModule from '../scripts/lib/environment-registry.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { EnvironmentWaitError, waitForEnvironmentClaim } from '../scripts/lib/environment-wait.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { readinessChooser } from '../scripts/lib/lane-selection.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { EXECUTABLE_IO, runEnvironmentCli } from '../scripts/chickpea-environment.mjs';

const {
  createEnvironmentRegistry,
  claimEnvironment,
  heartbeatEnvironmentClaim,
  readEnvironmentRegistry,
  reclaimEnvironment,
  readEnvironmentStatus,
  releaseEnvironment,
} = environmentRegistryModule;

function rejectsWaitCode(code: string) {
  return (error: unknown) => error instanceof EnvironmentWaitError
    && (error as { code?: unknown }).code === code;
}

function git(directory: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function worktree(parent: string, name: string) {
  const directory = realpathSync(mkdtempSync(join(parent, `${name}-`)));
  git(directory, 'init', '-b', `feature/${name}`);
  git(directory, 'config', 'user.email', 'fixture@example.test');
  git(directory, 'config', 'user.name', 'Fixture');
  writeFileSync(join(directory, '.gitignore'), '.chickpea-environment\n');
  writeFileSync(join(directory, 'fixture.txt'), `${name}\n`);
  git(directory, 'add', '.');
  git(directory, 'commit', '-m', 'fixture');
  return directory;
}

function target(target: 'amber' | 'cobalt', revision: string, parent: string) {
  const evidenceRoot = join(parent, target, 'evidence');
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  return {
    target,
    role: 'branch',
    transport: 'events',
    workerName: `chickpea-${target}-live`,
    authDatabaseBinding: 'AUTH_DB',
    authDatabaseName: `chickpea-auth-db-${target}-live`,
    authDatabaseId: `d1-${target}`,
    workspaceId: `T_${target.toUpperCase()}`,
    workspaceLabel: `${target} workspace`,
    slackAppId: `A_${target.toUpperCase()}`,
    slackAppLabel: `${target} app`,
    botUserId: `U_${target.toUpperCase()}_BOT`,
    providerProjectId: `provider-${target}`,
    providerAuthConfigId: `provider-${target}-auth`,
    timezone: 'America/Los_Angeles',
    evidenceRoot,
    bindingIdentities: { AUTH_DB: `d1-${target}`, TAG_STATE: `tag-${target}` },
    schemaGeneration: 'd1:0002;do:v9',
    servingVersion: `version-${target}`,
    sourceRevision: revision,
    sourceDirty: false,
    reachable: true,
    identityMatches: true,
    computerUseSurfaces: {
      bridgeAvailable: true,
      windowCaptureAvailable: true,
      slackVisible: true,
      adminVisible: true,
    },
    missingActorAliases: [],
  };
}

function fixture(mutate?: (targets: any[]) => void) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-wait-test-')));
  const first = worktree(parent, 'first');
  const second = worktree(parent, 'second');
  const third = worktree(parent, 'third');
  const root = join(parent, 'registry');
  const targets = [target('amber', git(first, 'rev-parse', 'HEAD'), parent),
    target('cobalt', git(first, 'rev-parse', 'HEAD'), parent)];
  mutate?.(targets);
  createEnvironmentRegistry({
    root,
    hostFingerprint: 'wait-test-host',
    targets,
    sandbox: null,
  });
  return { parent, root, first, second, third };
}

function options(root: string, worktreePath: string) {
  return { root, worktreePath, hostFingerprint: 'wait-test-host' };
}

test('wait-claim acquires a healthy free lane and reuses only its exact matching claim', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const acquired = await waitForEnvironmentClaim('any', {
    ...options(f.root, f.first), timeoutMs: 100, pollMs: 250,
  });
  assert.equal(acquired.kind, 'acquired');
  assert.equal(acquired.target, 'amber');
  assert.equal(acquired.reused, false);
  const reused = await waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 0, pollMs: 250,
  });
  assert.equal(reused.kind, 'acquired');
  assert.equal(reused.reused, true);
  await assert.rejects(waitForEnvironmentClaim('cobalt', {
    ...options(f.root, f.first), timeoutMs: 0, pollMs: 250,
  }), rejectsWaitCode('WAIT_WORKTREE_ALREADY_CLAIMED'));
});

/** The executable's own lane chooser with its machine reads replaced: no cache, no probe, a verdict per lane. */
function readiness(verdicts: Record<string, string>) {
  const graded: string[] = [];
  const reason = (verdict: string) => ({ check: 'slack', code: 'slack_signed_out', effect: verdict, text: 'Slack is signed out', fix: 'Sign in to Slack.' });
  return {
    graded,
    laneChooser: (choice: object) => readinessChooser({
      ...choice,
      readSession: async () => ({ keychain: 'unlocked', ssh: false }),
      readCache: () => ({}),
      record: () => {},
      grade: async (lane: string) => {
        graded.push(lane);
        const verdict = verdicts[lane] ?? 'ready';
        return { verdict, reasons: verdict === 'ready' ? [] : [reason(verdict)], profile: 'core', checks: {} };
      },
    }),
  };
}

test('wait-claim any claims the first free lane this machine is ready for, and --verify-only widens it', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const cli = async (args: string[], machine: ReturnType<typeof readiness>) => {
    let stdout = '';
    let stderr = '';
    const code = await runEnvironmentCli(['wait-claim', ...args, '--root', f.root, '--timeout-ms', '0', '--poll-ms', '250'], {
      hostFingerprint: 'wait-test-host', sourceAdvisory: false, laneChooser: machine.laneChooser,
      stdout: (value: string) => { stdout += value; }, stderr: (value: string) => { stderr += value; },
    });
    return { code, stdout, stderr };
  };

  const deploying = await cli(['any', '--worktree', f.first], readiness({ amber: 'unusable' }));
  assert.equal(deploying.code, 0);
  assert.equal(JSON.parse(deploying.stdout).target, 'cobalt', 'amber is free but unusable here, so the next free lane is taken');

  const noneUsable = readiness({ amber: 'verify-only' });
  const waiting = await cli(['any', '--worktree', f.second], noneUsable);
  assert.equal(waiting.code, 3, 'a free lane this machine cannot use is waited on, not an error');
  assert.equal(JSON.parse(waiting.stdout).kind, 'timeout');
  assert.match(waiting.stderr, /wait-claim: amber is verify-only on this machine[^\n]*:\n  Slack is signed out\n      fix: Sign in to Slack\./);
  assert.equal(readEnvironmentRegistry({ root: f.root, hostFingerprint: 'wait-test-host' }).targets.amber.claim, null, 'and it is not claimed');

  const grading = await cli(['any', '--verify-only', '--worktree', f.second], noneUsable);
  assert.equal(grading.code, 0);
  assert.equal(JSON.parse(grading.stdout).target, 'amber');

  let stderr = '';
  assert.equal(await runEnvironmentCli(['claim', 'amber', '--verify-only', '--root', f.root, '--worktree', f.third], { stderr: (value: string) => { stderr += value; } }), 2);
  assert.match(stderr, /INVALID_ARGUMENT/);
});

test('wait-claim on a named lane claims it as before and warns when this machine is not ready for it', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const machine = readiness({});
  let stdout = '';
  let stderr = '';
  const code = await runEnvironmentCli(['wait-claim', 'amber', '--root', f.root, '--worktree', f.first, '--timeout-ms', '0', '--poll-ms', '250'], {
    hostFingerprint: 'wait-test-host', sourceAdvisory: false, laneChooser: machine.laneChooser,
    stdout: (value: string) => { stdout += value; }, stderr: (value: string) => { stderr += value; },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).target, 'amber');
  assert.match(stderr, /wait-claim: amber has no fresh readiness verdict on this machine/);
  assert.deepEqual(machine.graded, [], 'a named lane is not probed');
});

test('a caller of the CLI that injects no chooser probes nothing and takes the first free lane', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  let stdout = '';
  let stderr = '';
  const code = await runEnvironmentCli(['wait-claim', 'any', '--root', f.root, '--worktree', f.first, '--timeout-ms', '0', '--poll-ms', '250'], {
    hostFingerprint: 'wait-test-host', sourceAdvisory: false,
    stdout: (value: string) => { stdout += value; }, stderr: (value: string) => { stderr += value; },
  });
  assert.equal(code, 0, 'only the executable reads this machine: a fixture lane is never graded against real browsers and credentials');
  assert.equal(JSON.parse(stdout).target, 'amber');
  assert.doesNotMatch(stderr, /on this machine/);
  assert.equal(EXECUTABLE_IO.laneChooser, readinessChooser, 'and the executable does: npm run env -- wait-claim chooses by readiness');
});

test('the claim is guarded again after the chooser: a moved HEAD or a cancel during its probes claims nothing', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const options = { root: f.root, hostFingerprint: 'wait-test-host', worktreePath: f.first, timeoutMs: 0, pollMs: 250 };
  const unclaimed = () => readEnvironmentRegistry({ root: f.root, hostFingerprint: 'wait-test-host' }).targets.amber.claim === null;

  const before = readFileSync(join(f.root, 'registry.json'), 'utf8');
  const controller = new AbortController();
  await assert.rejects(waitForEnvironmentClaim('any', {
    ...options, signal: controller.signal,
    chooseLane: async (free: Array<{ target: string }>) => { controller.abort(); return free[0]; },
  }), rejectsWaitCode('WAIT_CANCELLED'));
  assert.equal(readFileSync(join(f.root, 'registry.json'), 'utf8'), before, 'the lane was never claimed, not claimed and released');

  await assert.rejects(waitForEnvironmentClaim('any', {
    ...options,
    chooseLane: async (free: Array<{ target: string }>) => {
      writeFileSync(join(f.first, 'fixture.txt'), 'changed while the lane was probed\n');
      git(f.first, 'commit', '-am', 'moved');
      return free[0];
    },
  }), rejectsWaitCode('WAIT_SOURCE_HEAD_CHANGED'));
  assert.ok(unclaimed(), 'the lane is not claimed at a revision the wait did not start from');
});

test('a chooser that declines every free lane keeps the wait going, and the lane it returns is the one claimed', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const offered: string[][] = [];
  const declined = await waitForEnvironmentClaim('any', {
    root: f.root, hostFingerprint: 'wait-test-host', worktreePath: f.first, timeoutMs: 0, pollMs: 250,
    chooseLane: async (free: Array<{ target: string }>) => { offered.push(free.map((lane) => lane.target)); return undefined; },
  });
  assert.equal(declined.kind, 'timeout');
  assert.deepEqual(offered, [['amber', 'cobalt']], 'only free lanes are offered');
  const chosen = await waitForEnvironmentClaim('any', {
    root: f.root, hostFingerprint: 'wait-test-host', worktreePath: f.first, timeoutMs: 0, pollMs: 250,
    chooseLane: async (free: Array<{ target: string }>) => free.find((lane) => lane.target === 'cobalt'),
  });
  assert.equal(chosen.target, 'cobalt');
});

test('wait-claim observes contention changes and acquires after the holder releases', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', options(f.root, f.first));
  const changes: unknown[] = [];
  setTimeout(() => releaseEnvironment('amber', options(f.root, f.first)), 15);
  // Each poll spawns git and reads the registry, which takes well over 500 ms on a loaded host.
  const result = await waitForEnvironmentClaim('amber', {
    ...options(f.root, f.second), timeoutMs: 10_000, pollMs: 250,
    onStatusChange: (status: unknown) => changes.push(status),
  });
  assert.equal(result.kind, 'acquired');
  assert.equal(result.target, 'amber');
  assert.ok(result.waitedMs >= 0);
  assert.ok(changes.length >= 2);
});

test('wait-claim timeout has its own CLI exit and never changes held claims', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const amber = claimEnvironment('amber', options(f.root, f.first));
  claimEnvironment('cobalt', options(f.root, f.second));
  const before = readFileSync(join(f.root, 'registry.json'), 'utf8');
  let stdout = '';
  let stderr = '';
  const code = await runEnvironmentCli([
    'wait-claim', 'any', '--root', f.root, '--worktree', f.third,
    '--timeout-ms', '10', '--poll-ms', '250',
  ], {
    hostFingerprint: 'wait-test-host',
    stdout: (value: string) => { stdout += value; },
    stderr: (value: string) => { stderr += value; },
  });
  assert.equal(code, 3, stderr);
  assert.equal(JSON.parse(stdout).kind, 'timeout');
  assert.match(stderr, /amber=claimed cobalt=claimed/u);
  assert.equal(readFileSync(join(f.root, 'registry.json'), 'utf8'), before);
  assert.equal(readEnvironmentRegistry(options(f.root, f.third)).targets.amber.claim.leaseNonce,
    amber.leaseNonce);
});

test('wait-claim treats a live verifier lock as contention without claiming the lane', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  writeFileSync(join(f.parent, 'amber', 'evidence', 'target.lock'), `${JSON.stringify({
    runId: 'fixture-run',
    pid: 1234,
    host: 'fixture-host',
    startedAt: '2026-09-13T12:00:00.000Z',
  })}\n`, { mode: 0o600 });
  const result = await waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 10, pollMs: 250,
    lockHost: 'fixture-host',
    isPidActive: () => true,
  });
  assert.equal(result.kind, 'timeout');
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim, null);
});

test('wait-claim stops on cancellation and source drift without leaking a claim', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', options(f.root, f.first));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.second), timeoutMs: 500, pollMs: 250, signal: controller.signal,
  }), rejectsWaitCode('WAIT_CANCELLED'));
  assert.equal(readEnvironmentRegistry(options(f.root, f.second)).targets.amber.claim
    .canonicalWorktreePath, f.first);

  let reads = 0;
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.second), timeoutMs: 500, pollMs: 250,
    readHead: () => (++reads < 3 ? 'a'.repeat(40) : 'b'.repeat(40)),
  }), rejectsWaitCode('WAIT_SOURCE_HEAD_CHANGED'));
  assert.equal(readEnvironmentRegistry(options(f.root, f.second)).targets.amber.claim
    .canonicalWorktreePath, f.first);
});

test('wait-claim releases a claim when cancellation lands during its atomic acquisition', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const controller = new AbortController();
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 100, pollMs: 250,
    signal: controller.signal,
    beforeRegistryCurrentWrite: () => controller.abort(),
  }), rejectsWaitCode('WAIT_CANCELLED'));
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim, null);
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.cobalt.claim, null);
});

test('wait-claim does not acquire on a later poll after its deadline', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', options(f.root, f.first));
  let monotonicMs = 0;
  const result = await waitForEnvironmentClaim('amber', {
    ...options(f.root, f.second), timeoutMs: 10, pollMs: 250,
    monotonicNow: () => monotonicMs,
    sleep: async () => {
      releaseEnvironment('amber', options(f.root, f.first));
      monotonicMs = 11;
    },
  });
  assert.equal(result.kind, 'timeout');
  assert.equal(result.waitedMs, 11);
  assert.equal(readEnvironmentRegistry(options(f.root, f.second)).targets.amber.claim, null);
});

test('wait-claim does not retry an unhealthy free lane', async (t) => {
  const f = fixture((targets) => { targets[0].reachable = false; });
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 100, pollMs: 250,
  }), rejectsWaitCode('WAIT_ENVIRONMENT_NOT_RETRYABLE'));
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim, null);
});

test('wait-claim leaves orphan marker evidence for explicit reconciliation', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const marker = join(f.first, '.chickpea-environment');
  writeFileSync(marker, '{"orphaned":true}\n', { mode: 0o600 });
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 100, pollMs: 250,
  }), rejectsWaitCode('WAIT_ORPHAN_MARKER_REQUIRES_RECONCILIATION'));
  assert.equal(readFileSync(marker, 'utf8'), '{"orphaned":true}\n');
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim, null);
});

test('wait-claim enforces production timeout and polling bounds', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 100, pollMs: 249,
  }), rejectsWaitCode('INVALID_WAIT_POLL'));
  await assert.rejects(waitForEnvironmentClaim('amber', {
    ...options(f.root, f.first), timeoutMs: 7_200_001, pollMs: 250,
  }), rejectsWaitCode('INVALID_WAIT_TIMEOUT'));
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim, null);
});

test('two waiters cannot both acquire the same free lane', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const results = await Promise.all([
    waitForEnvironmentClaim('amber', {
      ...options(f.root, f.first), timeoutMs: 40, pollMs: 250,
    }),
    waitForEnvironmentClaim('amber', {
      ...options(f.root, f.second), timeoutMs: 40, pollMs: 250,
    }),
  ]);
  assert.deepEqual(results.map(({ kind }: { kind: string }) => kind).sort(), ['acquired', 'timeout']);
  const registry = readEnvironmentRegistry(options(f.root, f.third));
  assert.ok([f.first, f.second].includes(registry.targets.amber.claim.canonicalWorktreePath));
});

test('a claim heartbeats on claim and reuse, reports silence, and is never taken for it', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const start = Date.parse('2026-10-04T00:00:00.000Z');
  let clock = start;
  const at = (worktreePath: string) => ({ ...options(f.root, worktreePath), now: () => clock });
  const claim = claimEnvironment('amber', at(f.first));
  const seen = () => readEnvironmentStatus({ ...at(f.second), target: 'amber' }).targets[0].claim;
  assert.equal(seen().heartbeatAt, claim.claimedAt, 'claiming is the first heartbeat');
  clock = start + 45 * 60_000;
  assert.equal(seen().silentMs, 45 * 60_000);

  // Silence is advisory: another worktree neither takes nor heartbeats the claim.
  const waited = await waitForEnvironmentClaim('amber', { ...at(f.second), timeoutMs: 0, pollMs: 250 });
  assert.equal(waited.kind, 'timeout');
  assert.throws(() => heartbeatEnvironmentClaim('amber', at(f.second)),
    (error: any) => error.code === 'CLAIM_OWNER_MISMATCH');
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.claim.leaseNonce, claim.leaseNonce);

  // The holder's reused wait-claim is its heartbeat and writes no registry revision.
  const revision = readEnvironmentRegistry(options(f.root, f.first)).revision;
  const reused = await waitForEnvironmentClaim('amber', { ...at(f.first), timeoutMs: 0, pollMs: 250 });
  assert.equal(reused.reused, true);
  assert.equal(reused.heartbeatAt, new Date(clock).toISOString());
  assert.equal(seen().silentMs, 0);
  assert.equal(readEnvironmentRegistry(options(f.root, f.first)).revision, revision);

  // Restamping its own claim is a heartbeat too.
  clock += 5 * 60_000;
  reclaimEnvironment('amber', { ...at(f.first), requireSameWorktree: true });
  assert.deepEqual([seen().heartbeatAt, seen().silentMs], [new Date(clock).toISOString(), 0]);

  // Release removes the heartbeat with the claim.
  const beatFile = join(readEnvironmentRegistry(options(f.root, f.first)).targets.amber.evidenceRoot, 'claim-heartbeat.json');
  const earlierBeat = readFileSync(beatFile, 'utf8');
  releaseEnvironment('amber', { ...at(f.first), ownerHeadMayMove: true });
  assert.equal(existsSync(beatFile), false, 'release leaves no heartbeat behind');
  clock = start + 50 * 60_000;
  const next = claimEnvironment('amber', at(f.third));
  assert.equal(seen().heartbeatAt, next.claimedAt);

  // A claim with no heartbeat for its lease, as from an older checkout that
  // never writes one, shows its claim time only and is never called silent.
  // A heartbeat left by an earlier lease never vouches for it.
  unlinkSync(beatFile);
  clock = start + 200 * 60_000;
  const older = seen();
  assert.equal(older.heartbeatAt, null);
  assert.equal(older.silentMs, null);
  assert.equal(older.leaseAgeMs, 150 * 60_000);
  writeFileSync(beatFile, earlierBeat, { mode: 0o600 });
  assert.equal(seen().heartbeatAt, null, 'an earlier lease\'s heartbeat does not vouch for it');
});
