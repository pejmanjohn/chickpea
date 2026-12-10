import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { runEnvironmentCli } from '../scripts/chickpea-environment.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { claimEnvironment, readEnvironmentRegistry, stableEnvironmentJson } from '../scripts/lib/environment-registry.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { createLaneCoordinator, leaseSql } from '../scripts/lib/lane-lease.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { readLanesStatus } from '../scripts/lib/lane-lease-commands.mjs';
import { baseline, fixture, git } from './environment-preflight.fixture.ts';

type Row = Record<string, unknown>;

const OTHER_NONCE = '99999999-9999-4999-8999-999999999999';
const OTHER_HOLDER = { machine: 'sha256:other-machine', hostname: 'lap', worktree: '/work/elsewhere', branch: 'main', head: 'def5678' };

/**
 * A lane registry, plus a coordinator whose Wrangler is SQLite: the real
 * runner builds the command, takes the lock and parses the answer.
 */
function world(context: { after: (fn: () => void) => void }) {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  const sent: string[] = [];
  const opened: object[] = [];
  const printedAtCall: boolean[] = [];
  let printed = () => false;
  let down = false;
  const paths = {
    config: join(f.parent, 'lane-coordinator.json'),
    lock: join(f.parent, 'lane-coordinator.lock'),
    shadowLog: join(f.parent, 'lane-lease-shadow.jsonl'),
  };
  writeFileSync(paths.config, JSON.stringify({
    schemaVersion: 'chickpea-lane-coordinator/v1', databaseName: 'lanes-fixture', databaseId: 'database-fixture', accountId: 'account-fixture',
  }), { mode: 0o600 });
  const runWrangler = (args: string[]) => {
    printedAtCall.push(printed());
    if (down) return { status: 1, stdout: '', stderr: 'fetch failed' };
    const statements = String(args[args.indexOf('--command') + 1]).split(';\n');
    sent.push(...statements);
    try {
      return { status: 0, stderr: '', stdout: JSON.stringify(statements.map((sql) => ({ success: true, results: db.prepare(sql).all() }))) };
    } catch (error) {
      return { status: 1, stderr: '', stdout: JSON.stringify({ error: { text: String((error as Error).message) } }) };
    }
  };
  // The fixture registry is not the home registry, so the root rule is left out here.
  const laneCoordinator = (options: { registryRoot?: string; budgetMs?: number } = {}) => {
    opened.push(options);
    return createLaneCoordinator({ budgetMs: options.budgetMs, paths, runWrangler });
  };
  const cli = async (args: string[], worktree = f.worktree, io: object = { laneCoordinator }) => {
    let stdout = '';
    let stderr = '';
    printed = () => stdout !== '';
    const code = await runEnvironmentCli([...args, '--root', f.root, '--worktree', worktree], {
      hostFingerprint: 'host-fixture', sourceAdvisory: false, ...io,
      stdout: (value: string) => { stdout += value; }, stderr: (value: string) => { stderr += value; },
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  const row = (lane: string) => db.prepare('SELECT * FROM lanes WHERE lane = ?').get(lane) as Row | undefined;
  const log = () => (db.prepare('SELECT lane, op, epoch FROM lease_log ORDER BY id').all() as Row[])
    .map((entry) => `${entry.lane}:${entry.op}@${entry.epoch}`);
  const shadowLog = () => existsSync(paths.shadowLog)
    ? readFileSync(paths.shadowLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Row)
    : [];
  const otherMachineAcquires = (lane: string) => db.prepare(leaseSql.acquire({ lane, nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
  return {
    ...f, db, sent, opened, printedAtCall, paths, runWrangler, laneCoordinator, cli, row, log, shadowLog, otherMachineAcquires,
    setDown: (value: boolean) => { down = value; },
  };
}

function secondWorktree(parent: string) {
  const directory = join(parent, 'second');
  git(parent, 'init', '-q', '-b', 'feature/second', directory);
  git(directory, 'config', 'user.email', 'fixture@example.test');
  git(directory, 'config', 'user.name', 'Fixture');
  writeFileSync(join(directory, '.gitignore'), '.chickpea-environment\n');
  git(directory, 'add', '.');
  git(directory, 'commit', '-q', '-m', 'fixture');
  return directory;
}

function writeReceipt(w: ReturnType<typeof world>) {
  const record = w.records[0]!;
  const laneBaseline = baseline();
  const digest = (value: unknown) => `sha256:${createHash('sha256').update(stableEnvironmentJson(value)).digest('hex')}`;
  const unsigned = {
    schemaVersion: 'chickpea-environment-deploy-receipt/v1', target: 'amber', sourceRevision: w.revision, sourceDirty: false,
    claimNonce: '33333333-3333-4333-8333-333333333333', registryRevision: 1, schemaGeneration: record.schemaGeneration,
    workerName: record.workerName, authDatabaseBinding: 'AUTH_DB', authDatabaseId: record.authDatabaseId,
    tagStateId: record.bindingIdentities.TAG_STATE, slackTeamId: record.workspaceId, slackAppId: record.slackAppId,
    slackBotUserId: record.botUserId, transport: record.transport, activeVersion: 'version-live',
    manifestDigest: laneBaseline.manifestDigest, setupContractDigest: laneBaseline.setupContractDigest,
    baselineDigest: digest(laneBaseline), issuedAt: '2026-09-01T12:00:00.000Z',
  };
  const receipt = { ...unsigned, receiptDigest: digest(unsigned) };
  writeFileSync(join(record.evidenceRoot, 'deploy-receipt.json'), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  return receipt;
}

async function initAndImport(w: ReturnType<typeof world>) {
  assert.equal((await w.cli(['lanes', 'init'])).code, 0);
  const imported = await w.cli(['lanes', 'import']);
  assert.equal(imported.code, 0, imported.stderr);
  return imported.json();
}

test('lanes init creates the tables and triggers, and running it again changes nothing', async (context) => {
  const w = world(context);
  const first = await w.cli(['lanes', 'init']);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.json().tables, ['lanes', 'lease_log', 'meta', 'readiness', 'smoke_ledger']);
  assert.deepEqual(first.json().triggers, ['lanes_log_insert', 'lanes_log_update']);
  assert.equal(first.json().meta.idle_ttl_s, 1800);
  await initAndImport(w);
  w.db.exec("UPDATE meta SET value = 900 WHERE key = 'idle_ttl_s'");
  const before = JSON.stringify(w.row('amber'));
  const again = await w.cli(['lanes', 'init']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json().meta.idle_ttl_s, 900, 'a tuned policy value survives');
  assert.equal(JSON.stringify(w.row('amber')), before);
  assert.deepEqual(w.log(), ['amber:import@0', 'cobalt:import@0']);
});

test('lanes import uploads each registration without its machine-local fields, with its baseline and latest receipt', async (context) => {
  const w = world(context);
  const receipt = writeReceipt(w);
  assert.deepEqual((await initAndImport(w)).lanes, [
    { lane: 'amber', imported: true, baseline: true, receipt: true },
    { lane: 'cobalt', imported: true, baseline: false, receipt: false },
  ]);
  const amber = w.row('amber')!;
  const { evidenceRoot, ...portable } = w.records[0]!;
  assert.deepEqual(JSON.parse(String(amber.registration)), portable);
  assert.equal(String(amber.registration).includes(evidenceRoot), false);
  assert.deepEqual(JSON.parse(String(amber.baseline)), baseline());
  assert.deepEqual(JSON.parse(String(amber.receipt)), receipt);
  assert.deepEqual([amber.epoch, amber.nonce, amber.holder, amber.phase], [0, null, null, 'idle']);
  assert.deepEqual(JSON.parse(String(amber.actor)).machine, 'host-fixture');
  assert.deepEqual([w.row('cobalt')!.baseline, w.row('cobalt')!.receipt], [null, null]);
});

test('lanes import drops the keys of the removed ownership feature that old registry revisions carry', async (context) => {
  const w = world(context);
  const files = [join(w.root, 'registry.json'), join(w.root, 'revisions', 'revision-0000000000000000.json')];
  const registry = JSON.parse(readFileSync(files[0]!, 'utf8'));
  Object.assign(registry.targets.amber, { ownership: 'host-fixture', authorityOrigin: 'legacy' });
  for (const file of files) writeFileSync(file, `${JSON.stringify(registry)}\n`);
  await initAndImport(w);
  const { evidenceRoot: _evidenceRoot, ...portable } = w.records[0]!;
  assert.deepEqual(JSON.parse(String(w.row('amber')!.registration)), portable);
});

test('lanes import checks every lane before it sends the first one', async (context) => {
  const w = world(context);
  await w.cli(['lanes', 'init']);
  writeFileSync(join(w.records[1]!.evidenceRoot, 'environment-baseline.json'), '{}\n', { mode: 0o600 });
  const refused = await w.cli(['lanes', 'import']);
  assert.equal(refused.code, 2);
  assert.deepEqual(JSON.parse(refused.stderr), { error: 'ENVIRONMENT_COMMAND_FAILED', message: 'INVALID_BASELINE' });
  assert.deepEqual(w.log(), [], 'amber is not uploaded when cobalt cannot be');
});

test('lanes import refuses while a local claim is held, and uploads nothing', async (context) => {
  const w = world(context);
  await w.cli(['lanes', 'init']);
  claimEnvironment('cobalt', { root: w.root, hostFingerprint: 'host-fixture', worktreePath: w.worktree });
  const refused = await w.cli(['lanes', 'import']);
  assert.equal(refused.code, 2);
  assert.deepEqual(JSON.parse(refused.stderr), { error: 'LANE_IMPORT_CLAIM_HELD', details: { targets: ['cobalt'] } });
  assert.deepEqual(w.log(), []);
});

test('lanes import never overwrites a row that has a holder', async (context) => {
  const w = world(context);
  await initAndImport(w);
  w.otherMachineAcquires('amber');
  const held = JSON.stringify(w.row('amber'));
  writeReceipt(w);
  const again = await w.cli(['lanes', 'import']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.json().lanes, [
    { lane: 'amber', imported: false, reason: 'IN_USE' },
    { lane: 'cobalt', imported: true, baseline: false, receipt: false },
  ]);
  assert.equal(JSON.stringify(w.row('amber')), held);
});

test('lanes status is a read-only view that names the holder without its fingerprint or nonce', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const claim = (await w.cli(['claim', 'amber'])).json();
  const logged = w.log();
  w.sent.length = 0;
  const status = await w.cli(['lanes', 'status']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(w.sent.every((sql) => sql.startsWith('SELECT ')), true);
  assert.deepEqual(w.log(), logged);
  const view = status.json();
  assert.equal(view.mode, 'shadow');
  assert.equal(view.meta.grace_s, 60);
  const [amber, cobalt] = view.lanes;
  assert.deepEqual(amber.holder, { hostname: amber.holder.hostname, worktree: w.worktree, branch: 'feature/preflight', head: w.revision.slice(0, 8) });
  assert.deepEqual([amber.state, amber.epoch, amber.phase, amber.lastOperation], ['held', 1, 'idle', 'acquire']);
  assert.deepEqual([amber.registered, amber.baseline, amber.receipt], [true, true, false]);
  assert.deepEqual([cobalt.state, cobalt.holder, cobalt.idleSeconds, cobalt.takeableInSeconds], ['free', null, null, 0]);
  assert.deepEqual(view.recent.map((entry: Row) => [entry.lane, entry.operation, entry.epoch, entry.hostname === amber.holder.hostname]),
    [['amber', 'acquire', 1, true], ['cobalt', 'import', 0, true], ['amber', 'import', 0, true]], 'newest first');
  for (const hidden of [claim.leaseNonce, claim.hostFingerprint, w.revision]) assert.equal(status.stdout.includes(hidden), false, hidden);
});

test('lanes status names each state from the database clock: held, expired, window, free', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const coordinator = w.laneCoordinator();
  const lease = { lane: 'amber', epoch: 1, nonce: OTHER_NONCE };
  const run = (sql: string) => w.db.prepare(sql).all();
  const amber = (at: number) => readLanesStatus(coordinator, String(at)).lanes[0];
  run(leaseSql.acquire({ ...lease, holder: OTHER_HOLDER }, '1000'));
  assert.deepEqual([amber(1300).state, amber(1300).idleSeconds, amber(1300).takeableInSeconds], ['held', 300, 1560]);
  assert.deepEqual([amber(2860).state, amber(2860).takeableInSeconds], ['held', 0], 'inside the grace');
  assert.deepEqual([amber(2861).state, amber(2861).takeableInSeconds], ['expired', 0]);
  run(leaseSql.checkpoint({ ...lease, step: 'activation', intent: { runId: 'r1' } }, '2500'));
  run(leaseSql.release(lease, '2600'));
  assert.deepEqual([amber(2700).state, amber(2700).phase, amber(2700).holder, amber(2700).takeableInSeconds], ['window', 'mutating', null, 700]);
  assert.deepEqual([amber(3400).state, amber(3400).takeableInSeconds], ['free', 0]);
  assert.equal(readLanesStatus(coordinator, '3400').generatedAt, new Date(3_400_000).toISOString());
});

test('claim and release shadow-write the shared lease under the local claim', async (context) => {
  const w = world(context);
  await initAndImport(w);
  w.opened.length = 0;
  w.printedAtCall.length = 0;
  const claimed = await w.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  const claim = claimed.json();
  assert.match(claimed.stderr, /lanes: shadow acquire on amber agreed \(epoch 1\)/u);
  const held = w.row('amber')!;
  assert.equal(held.nonce, claim.leaseNonce, 'the lease nonce is the claim nonce');
  assert.deepEqual(JSON.parse(String(held.holder)), {
    machine: 'host-fixture', hostname: JSON.parse(String(held.holder)).hostname, worktree: w.worktree,
    branch: 'feature/preflight', head: w.revision,
  });
  const released = await w.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.match(released.stderr, /lanes: shadow release on amber agreed \(epoch 1\)/u);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.holder, w.row('amber')!.epoch], [null, null, 1]);
  assert.deepEqual(w.log(), ['amber:import@0', 'cobalt:import@0', 'amber:acquire@1', 'amber:release@1']);
  assert.deepEqual(w.shadowLog(), [], 'agreement is not logged');
  assert.deepEqual(w.printedAtCall, [true, true, true], 'each shadow call runs after the command printed its result');
  assert.deepEqual(w.opened, [{ registryRoot: w.root, budgetMs: 10_000 }, { registryRoot: w.root, budgetMs: 10_000 }]);
});

test('a registry at another root never reaches the shared table through the home coordinator file', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const home = { laneCoordinator: (options: object) => createLaneCoordinator({ ...options, paths: w.paths, runWrangler: w.runWrangler }) };
  const claimed = await w.cli(['claim', 'amber'], w.worktree, home);
  const released = await w.cli(['release', 'amber'], w.worktree, home);
  assert.deepEqual([claimed.code, claimed.stderr, released.code, released.stderr], [0, '', 0, '']);
  assert.equal(w.row('amber')!.epoch, 0);
  const status = await w.cli(['lanes', 'status'], w.worktree, home);
  assert.deepEqual([status.code, JSON.parse(status.stderr)], [2, { error: 'LANE_COORDINATOR_NOT_CONFIGURED' }]);

  // The same rule when the variable names the registry and no --root is given.
  const previous = process.env.CHICKPEA_ENVIRONMENT_ROOT;
  process.env.CHICKPEA_ENVIRONMENT_ROOT = w.root;
  context.after(() => {
    if (previous === undefined) delete process.env.CHICKPEA_ENVIRONMENT_ROOT;
    else process.env.CHICKPEA_ENVIRONMENT_ROOT = previous;
  });
  w.sent.length = 0;
  let stderr = '';
  const code = await runEnvironmentCli(['claim', 'amber', '--worktree', w.worktree], {
    ...home, hostFingerprint: 'host-fixture', sourceAdvisory: false, stdout: () => {}, stderr: (value: string) => { stderr += value; },
  });
  assert.deepEqual([code, stderr, w.sent], [0, '', []]);
});

test('a disagreement is logged and never fails the local claim or release', async (context) => {
  const w = world(context);
  await initAndImport(w);
  w.otherMachineAcquires('amber');
  const shared = JSON.stringify(w.row('amber'));

  const claimed = await w.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.equal(readEnvironmentRegistry({ root: w.root, hostFingerprint: 'host-fixture' }).targets.amber.claim.leaseNonce, claimed.json().leaseNonce);
  assert.match(claimed.stderr, /shadow acquire on amber disagrees: claimed here, but the shared lease is held by lap \/work\/elsewhere \(epoch 1\)/u);

  const released = await w.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.deepEqual(released.json(), { target: 'amber', released: true, registryRevision: 2 });
  assert.match(released.stderr, /shadow release on amber disagrees: released here, but the shared lease is held by lap/u);
  assert.equal(JSON.stringify(w.row('amber')), shared, 'another holder\'s lease is never released');
  assert.deepEqual(w.shadowLog().map((entry) => [entry.lane, entry.operation, entry.outcome]),
    [['amber', 'acquire', 'disagreement'], ['amber', 'release', 'disagreement']]);
});

test('a release never gives back a lease that another worktree on this machine holds', async (context) => {
  const w = world(context);
  await initAndImport(w);
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: { ...OTHER_HOLDER, machine: 'host-fixture' } })).all();
  const shared = JSON.stringify(w.row('amber'));
  assert.equal((await w.cli(['claim', 'amber'])).code, 0);
  const released = await w.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.match(released.stderr, /shadow release on amber disagrees: released here, but the shared lease is held by lap \/work\/elsewhere/u);
  assert.equal(JSON.stringify(w.row('amber')), shared);
});

test('a lane the shared table does not know is a disagreement that names the fix', async (context) => {
  const w = world(context);
  await w.cli(['lanes', 'init']);
  const claimed = await w.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.match(claimed.stderr, /disagrees: claimed here, but the shared table has no row for the lane \(run `npm run env -- lanes import`\)/u);
});

test('an unreachable or misconfigured coordinator never fails the local claim or release', async (context) => {
  const w = world(context);
  await initAndImport(w);
  w.setDown(true);
  const claimed = await w.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.equal(typeof claimed.json().leaseNonce, 'string');
  assert.match(claimed.stderr, /lanes: shadow acquire on amber did not run \(LANE_COORDINATOR_UNAVAILABLE\)/u);
  const released = await w.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.match(released.stderr, /lanes: shadow release on amber did not run \(LANE_COORDINATOR_UNAVAILABLE\)/u);
  assert.deepEqual(w.shadowLog().map((entry) => [entry.operation, entry.outcome, entry.detail, entry.reason]), [
    ['acquire', 'failed', 'LANE_COORDINATOR_UNAVAILABLE', 'fetch failed'],
    ['release', 'failed', 'LANE_COORDINATOR_UNAVAILABLE', 'fetch failed'],
  ]);
  assert.equal(w.row('amber')!.nonce, null);

  w.setDown(false);
  chmodSync(w.paths.config, 0o644);
  const unsafe = await w.cli(['claim', 'amber']);
  assert.equal(unsafe.code, 0, unsafe.stderr);
  assert.match(unsafe.stderr, /lanes: shadow acquire on amber did not run \(INVALID_LANE_COORDINATOR\)/u);
  assert.equal(w.row('amber')!.nonce, null);
});

test('without a coordinator the commands run as before, and the lanes commands say what is missing', async (context) => {
  const w = world(context);
  await initAndImport(w);
  for (const io of [{}, { laneCoordinator: () => null }]) {
    const claimed = await w.cli(['claim', 'amber'], w.worktree, io);
    const released = await w.cli(['release', 'amber'], w.worktree, io);
    assert.deepEqual([claimed.code, claimed.stderr, released.code, released.stderr], [0, '', 0, '']);
    const status = await w.cli(['lanes', 'status'], w.worktree, io);
    assert.deepEqual([status.code, JSON.parse(status.stderr)], [2, { error: 'LANE_COORDINATOR_NOT_CONFIGURED' }]);
  }
  assert.equal(w.row('amber')!.epoch, 0);
  for (const args of [['lanes'], ['lanes', 'drop'], ['lanes', 'status', '--lease-ms', '1000']]) {
    const bad = await w.cli(args);
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(JSON.parse(bad.stderr).error, 'INVALID_ARGUMENT');
  }
});

test('wait-claim shadow-acquires a new claim once, and not again when it reuses its own claim', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const wait = ['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '1000'];
  w.printedAtCall.length = 0;
  const first = await w.cli(wait);
  assert.deepEqual(w.printedAtCall, [true], 'the shadow acquire runs after the result is printed');
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual([first.json().kind, first.json().target, first.json().reused], ['acquired', 'amber', false]);
  assert.equal(w.row('amber')!.nonce, first.json().claim.leaseNonce);
  const reused = await w.cli(wait);
  assert.deepEqual([reused.code, reused.json().reused], [0, true]);
  assert.equal(reused.stderr.includes('lanes:'), false);
  assert.deepEqual(w.log().filter((entry) => entry.startsWith('amber:acquire')), ['amber:acquire@1']);
  assert.equal((await w.cli(['release', 'amber'])).code, 0);
  assert.equal(w.row('amber')!.nonce, null);
});

test('release gives the shared lease back after a restamp rotated the local nonce', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const claim = (await w.cli(['claim', 'amber'])).json();
  writeFileSync(join(w.worktree, 'next.txt'), 'next\n');
  git(w.worktree, 'add', '.');
  git(w.worktree, 'commit', '-q', '-m', 'next');
  assert.equal((await w.cli(['restamp', 'amber'])).code, 0);
  assert.notEqual(readEnvironmentRegistry({ root: w.root, hostFingerprint: 'host-fixture' }).targets.amber.claim.leaseNonce, claim.leaseNonce);
  assert.equal(w.row('amber')!.nonce, claim.leaseNonce, 'a restamp is not shadowed in this step');
  const released = await w.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.match(released.stderr, /shadow release on amber agreed/u);
  assert.equal(w.row('amber')!.nonce, null);
});

test('a refused local release leaves the shared lease held', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const claim = (await w.cli(['claim', 'amber'])).json();
  const refused = await w.cli(['release', 'amber'], secondWorktree(w.parent));
  assert.equal(refused.code, 2);
  assert.equal(JSON.parse(refused.stderr).error, 'CLAIM_OWNER_MISMATCH');
  assert.equal(w.row('amber')!.nonce, claim.leaseNonce);
});

