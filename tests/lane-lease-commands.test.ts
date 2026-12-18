import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { runEnvironmentCli } from '../scripts/chickpea-environment.mjs';
import {
  adoptEnvironmentLease,
  claimEnvironment,
  environmentLeaseSentinelPath,
  environmentRegistryAuthority,
  readEnvironmentRegistry,
  readEnvironmentStatus,
  reclaimEnvironment,
  releaseEnvironment,
  stableEnvironmentJson,
  // @ts-expect-error Executable JavaScript modules intentionally have no declarations.
} from '../scripts/lib/environment-registry.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { CAPABILITY_SECTION_END, NOTES_SECTION_BEGIN, NOTES_SECTION_END, readRegisteredLanes } from '../scripts/lib/environment-capabilities.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { createLaneCoordinator, laneSchemaSql, laneTriggerSql, leaseSql } from '../scripts/lib/lane-lease.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { holdLane, readLanesStatus, recordLaneReadiness, releaseLane, renderLaneStatus, restampLane } from '../scripts/lib/lane-lease-commands.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { BACKGROUND_RENEWAL_INTERVAL_MS, renewLaneLease } from '../scripts/lib/lane-renewal.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { SMOKE_CASES } from '../scripts/lib/smoke-cases.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { readSmokeLedger, SMOKE_LEDGER_SCHEMA, smokePassed } from '../scripts/lib/smoke-ledger.mjs';
import { baseline, fixture, git } from './environment-preflight.fixture.ts';

type Row = Record<string, unknown>;
type Live = { activeVersion: string; schemaGeneration: string; stampedMetadata: Row | null; textBindings?: Row };

const OTHER_NONCE = '99999999-9999-4999-8999-999999999999';
const OTHER_HOLDER = { machine: 'sha256:other-machine', hostname: 'elsewhere', worktree: '/work/elsewhere', branch: 'main', head: 'def5678' };
const SCHEMA = 'd1:0002_mcp_oauth;do:v9';
const digest = (value: unknown) => `sha256:${createHash('sha256').update(stableEnvironmentJson(value)).digest('hex')}`;

function rejectsCode(code: string) {
  return (error: unknown) => (error as { code?: unknown }).code === code;
}

function world(context: { after: (fn: () => void) => void }) {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  const sent: string[] = [];
  let down = false;
  const live: Record<string, Live> = Object.fromEntries(f.records.map((record) => [
    record.target, { activeVersion: record.servingVersion, schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: record.target } },
  ]));
  const machine = (name: string, root: string, worktree: string, hostFingerprint: string) => {
    const home = join(f.parent, `${name}-home`);
    mkdirSync(home, { mode: 0o700 });
    const paths = { config: join(home, 'lane-coordinator.json'), lock: join(home, 'lane-coordinator.lock'), statusCache: join(home, 'lane-status-cache.json') };
    writeFileSync(paths.config, JSON.stringify({
      schemaVersion: 'chickpea-lane-coordinator/v1', databaseName: 'lanes-fixture', databaseId: 'database-fixture', accountId: 'account-fixture',
    }), { mode: 0o600 });
    const runWrangler = (args: string[]) => {
      if (down) return { status: 1, stdout: '', stderr: 'fetch failed' };
      const statements = String(args[args.indexOf('--command') + 1]).split(';\n');
      sent.push(...statements);
      try {
        return { status: 0, stderr: '', stdout: JSON.stringify(statements.map((sql) => ({ success: true, results: db.prepare(sql).all() }))) };
      } catch (error) {
        return { status: 1, stderr: '', stdout: JSON.stringify({ error: { text: String((error as Error).message) } }) };
      }
    };
    const laneCoordinator = () => createLaneCoordinator({ paths, runWrangler });
    const renewals: string[][] = [];
    const io = {
      hostFingerprint, sourceAdvisory: false, laneCoordinator, machineLabel: name,
      observeLaneWorker: async ({ target }: { target: string }) => live[target],
      spawnRenewal: (args: string[]) => { renewals.push(args); },
      renewalStamps: join(home, 'lane-renewals'),
    };
    const cli = async (args: string[], from = worktree, extra: object = {}) => {
      let stdout = '';
      let stderr = '';
      const code = await runEnvironmentCli([...args, '--root', root, '--worktree', from], {
        ...io, ...extra, stdout: (value: string) => { stdout += value; }, stderr: (value: string) => { stderr += value; },
      });
      return { code, stdout, stderr, json: () => JSON.parse(stdout), error: () => JSON.parse(stderr.trim().split('\n').at(-1)!) };
    };
    const options = { root, hostFingerprint, worktreePath: worktree };
    return { name, root, worktree, hostFingerprint, home, paths, laneCoordinator, cli, options, renewals, io };
  };
  const desk = machine('desk', f.root, f.worktree, 'host-fixture');
  const lap = machine('lap', join(f.parent, 'lap-registry'), secondWorktree(f.parent, 'lap-worktree'), 'host-lap');
  const row = (lane: string) => db.prepare('SELECT * FROM lanes WHERE lane = ?').get(lane) as Row | undefined;
  const log = () => (db.prepare('SELECT lane, op, epoch FROM lease_log ORDER BY id').all() as Row[])
    .map((entry) => `${entry.lane}:${entry.op}@${entry.epoch}`);
  const expire = (lane: string) => db.prepare('UPDATE lanes SET expires_at = unixepoch() - 3600, renewed_at = unixepoch() - 5400 WHERE lane = ?').run(lane);
  return { ...f, db, sent, live, desk, lap, row, log, expire, setDown: (value: boolean) => { down = value; } };
}

type World = ReturnType<typeof world>;
type Machine = World['desk'];

function secondWorktree(parent: string, name: string) {
  const directory = join(parent, name);
  git(parent, 'init', '-q', '-b', `feature/${name}`, directory);
  git(directory, 'config', 'user.email', 'fixture@example.test');
  git(directory, 'config', 'user.name', 'Fixture');
  writeFileSync(join(directory, '.gitignore'), '.chickpea-environment\n');
  git(directory, 'add', '.');
  git(directory, 'commit', '-q', '-m', 'fixture');
  return directory;
}

function deployment(record: World['records'][number], revision: string, input: { claimNonce?: string; activeVersion?: string; schemaGeneration?: string } = {}) {
  const laneBaseline = baseline(record.target);
  const stamp = {
    target: record.target, sourceRevision: revision, sourceDirty: false,
    claimNonce: input.claimNonce ?? '33333333-3333-4333-8333-333333333333', registryRevision: 1,
    schemaGeneration: input.schemaGeneration ?? SCHEMA, workerName: record.workerName, authDatabaseId: record.authDatabaseId,
    tagStateId: record.bindingIdentities.TAG_STATE, slackTeamId: record.workspaceId, slackAppId: record.slackAppId,
    slackBotUserId: record.botUserId, manifestDigest: laneBaseline.manifestDigest,
    setupContractDigest: laneBaseline.setupContractDigest, baselineDigest: digest(laneBaseline),
  };
  const unsigned = {
    schemaVersion: 'chickpea-environment-deploy-receipt/v1', ...stamp, authDatabaseBinding: 'AUTH_DB', transport: record.transport,
    activeVersion: input.activeVersion ?? 'version-live', issuedAt: '2026-09-01T12:00:00.000Z',
  };
  return { stamp, receipt: { ...unsigned, receiptDigest: digest(unsigned) } };
}

async function initAndImport(w: World) {
  assert.equal((await w.desk.cli(['lanes', 'init'])).code, 0);
  const imported = await w.desk.cli(['lanes', 'import']);
  assert.equal(imported.code, 0, imported.stderr);
  return imported.json();
}

async function shared(context: { after: (fn: () => void) => void }) {
  const w = world(context);
  await initAndImport(w);
  const converted = await w.desk.cli(['sync']);
  assert.equal(converted.code, 0, converted.stderr);
  const built = await w.lap.cli(['sync']);
  assert.equal(built.code, 0, built.stderr);
  return w;
}

const claimOf = (machine: Machine, lane: string) => readEnvironmentRegistry(machine.options).targets[lane].claim;
const marker = (worktree: string) => JSON.parse(readFileSync(join(worktree, '.chickpea-environment'), 'utf8'));
const revisions = (machine: Machine) => readdirSync(join(machine.root, 'revisions')).length;

test('lanes init creates the tables and triggers, and running it again changes nothing', async (context) => {
  const w = world(context);
  const first = await w.desk.cli(['lanes', 'init']);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.json().tables, ['lanes', 'lease_log', 'meta', 'readiness', 'smoke_ledger']);
  assert.deepEqual(first.json().triggers, ['lanes_log_insert', 'lanes_log_update']);
  assert.equal(first.json().meta.idle_ttl_s, 1800);
  await initAndImport(w);
  w.db.exec("UPDATE meta SET value = 900 WHERE key = 'idle_ttl_s'");
  const before = JSON.stringify(w.row('amber'));
  const again = await w.desk.cli(['lanes', 'init']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json().meta.idle_ttl_s, 900, 'a tuned policy value survives');
  assert.equal(JSON.stringify(w.row('amber')), before);
  assert.deepEqual(w.log(), ['amber:import@0', 'cobalt:import@0']);
});

test('lanes import uploads each registration without its machine-local fields, with its baseline and latest receipt', async (context) => {
  const w = world(context);
  const { receipt } = deployment(w.records[0]!, w.revision);
  writeFileSync(join(w.records[0]!.evidenceRoot, 'deploy-receipt.json'), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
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
  assert.deepEqual(JSON.parse(String(amber.actor)), { machine: 'host-fixture', hostname: 'desk' });
});

test('lanes import checks every lane before it sends the first one, and refuses while a claim is held here', async (context) => {
  const w = world(context);
  await w.desk.cli(['lanes', 'init']);
  writeFileSync(join(w.records[1]!.evidenceRoot, 'environment-baseline.json'), '{}\n', { mode: 0o600 });
  const refused = await w.desk.cli(['lanes', 'import']);
  assert.deepEqual([refused.code, refused.error()], [2, { error: 'ENVIRONMENT_COMMAND_FAILED', message: 'INVALID_BASELINE' }]);
  assert.deepEqual(w.log(), [], 'amber is not uploaded when cobalt cannot be');
  rmSync(join(w.records[1]!.evidenceRoot, 'environment-baseline.json'));
  claimEnvironment('cobalt', w.desk.options);
  assert.deepEqual((await w.desk.cli(['lanes', 'import'])).error(), { error: 'LANE_IMPORT_CLAIM_HELD', details: { targets: ['cobalt'] } });
  assert.deepEqual(w.log(), []);
});

test('lanes import from a registry that follows the table sends no receipt, and its sentinel claims do not block it', async (context) => {
  const w = await shared(context);
  const { receipt } = deployment(w.records[0]!, w.revision);
  w.db.prepare("UPDATE lanes SET receipt = ? WHERE lane = 'amber'").run(JSON.stringify(receipt));
  writeFileSync(join(w.records[0]!.evidenceRoot, 'deploy-receipt.json'), `${JSON.stringify(deployment(w.records[0]!, w.revision, { activeVersion: 'version-older' }).receipt)}\n`, { mode: 0o600 });
  const again = await w.desk.cli(['lanes', 'import']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(JSON.parse(String(w.row('amber')!.receipt)), receipt, 'an older local copy never replaces the row\'s receipt');
});

test('a replacement workspace starts with its own evidence on both machines and keeps the original receipts', async (context) => {
  const w = await shared(context);
  const { receipt } = deployment(w.records[1]!, w.revision);
  const machines = [w.desk, w.lap];
  const before = machines.map(({ options }) => readEnvironmentRegistry(options).targets);
  for (const targets of before) {
    writeFileSync(join(targets.cobalt.evidenceRoot, 'deploy-receipt.json'), JSON.stringify(receipt), { mode: 0o600 });
  }
  const replacement = { ...JSON.parse(String(w.row('cobalt')!.registration)), workspaceId: 'T_NEW_COBALT' };
  w.db.prepare("UPDATE lanes SET registration = ?, baseline = ?, receipt = NULL WHERE lane = 'cobalt'")
    .run(JSON.stringify(replacement), JSON.stringify(baseline('cobalt')));
  for (const [index, machine] of machines.entries()) {
    const sync = await machine.cli(['sync']);
    assert.equal(sync.code, 0, sync.stderr);
    const { amber, cobalt } = readEnvironmentRegistry(machine.options).targets;
    assert.equal(cobalt.workspaceId, 'T_NEW_COBALT');
    assert.equal(existsSync(join(cobalt.evidenceRoot, 'deploy-receipt.json')), false, 'found a receipt from the previous workspace');
    assert.deepEqual(JSON.parse(readFileSync(join(before[index].cobalt.evidenceRoot, 'deploy-receipt.json'), 'utf8')), receipt);
    assert.deepEqual(JSON.parse(readFileSync(join(cobalt.evidenceRoot, 'environment-baseline.json'), 'utf8')), baseline('cobalt'));
    assert.equal(amber.evidenceRoot, before[index].amber.evidenceRoot);
    assert.equal((await machine.cli(['sync'])).code, 0);
    assert.equal(readEnvironmentRegistry(machine.options).targets.cobalt.evidenceRoot, cobalt.evidenceRoot);
  }
});

test('a workspace replacement cannot hide an unfinished deploy or schema change', async (context) => {
  const w = await shared(context);
  const old = readEnvironmentRegistry(w.lap.options).targets.cobalt;
  const replacement = { ...JSON.parse(String(w.row('cobalt')!.registration)), workspaceId: 'T_NEW_COBALT' };
  w.db.prepare("UPDATE lanes SET registration = ? WHERE lane = 'cobalt'").run(JSON.stringify(replacement));
  for (const name of ['deploy-intent.json', 'schema-advancement-intent.json']) {
    const intent = join(old.evidenceRoot, name);
    writeFileSync(intent, JSON.stringify({ target: 'cobalt', runId: 'pending' }), { mode: 0o600 });
    const sync = await w.lap.cli(['sync']);
    assert.equal(sync.error().error, 'TARGET_MUTATION_LOCKED');
    assert.deepEqual(readEnvironmentRegistry(w.lap.options).targets.cobalt, old);
    rmSync(intent);
  }
});

test('lanes status names each state from the database clock: held, expired, window, free', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const coordinator = w.desk.laneCoordinator();
  const lease = { lane: 'amber', epoch: 1, nonce: OTHER_NONCE };
  const run = (sql: string) => w.db.prepare(sql).all();
  const amber = (at: number) => readLanesStatus(coordinator, String(at)).lanes[0];
  run(leaseSql.acquire({ ...lease, holder: OTHER_HOLDER }, '1000'));
  assert.deepEqual([amber(1300).state, amber(1300).idleSeconds, amber(1300).takeableInSeconds], ['held', 300, 1560]);
  assert.deepEqual([amber(2860).state, amber(2860).takeableInSeconds], ['held', 0], 'inside the grace');
  assert.deepEqual([amber(2861).state, amber(2861).takeableInSeconds], ['expired', 0]);
  run(leaseSql.checkpoint({ ...lease, steps: ['activation'], intent: { runId: 'r1' } }, '2500'));
  run(leaseSql.release(lease, '2600'));
  assert.deepEqual([amber(2700).state, amber(2700).phase, amber(2700).holder, amber(2700).takeableInSeconds], ['window', 'mutating', null, 760],
    'a released window blocks until its end plus grace');
  assert.deepEqual([amber(3461).state, amber(3461).takeableInSeconds], ['free', 0]);
  assert.equal(readLanesStatus(coordinator, '3461').mode, 'enforced');
});

test('a registry that still decides claims, beside a coordinator file, refuses claims until env sync converts it', async (context) => {
  const w = world(context);
  await initAndImport(w);
  assert.equal(environmentRegistryAuthority(w.desk.options), 'host');
  const notes = join(w.parent, 'notes.md');
  writeFileSync(notes, 'Chrome: signed in.');
  mkdirSync(dirname(ledgerOf(w.lap)), { recursive: true });
  writeFileSync(ledgerOf(w.lap), `${smokeLine('a')}\n`, { mode: 0o600 });
  assert.equal((await w.lap.cli(['lanes', 'ledger-sync', '--import'])).json().uploaded, 1);
  for (const command of [['claim', 'amber'], ['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250'], ['restamp', 'amber'], ['reclaim', 'amber'],
    ['hold', 'amber', '--for', '10m', '--reason', 'wait'], ['notes', 'amber', '--file', notes]]) {
    const refused = await w.desk.cli(command);
    assert.deepEqual([refused.code, refused.error()], [2, { error: 'AMBIGUOUS_ENVIRONMENT_AUTHORITY', details: { next: 'npm run env -- sync' } }], command.join(' '));
    // The sync that the refusal follows mirrored the ledger, and a command that refuses has still said so.
    assert.equal(refused.stderr.includes("the shared smoke ledger added 1 line to this machine's ledger"), command[0] === 'claim', command.join(' '));
  }
  assert.deepEqual((await w.desk.cli(['notes', 'amber', '--file', notes, '--force', '--reason', 'before this machine syncs'])).json(),
    { target: 'amber', notes: 'set', forced: true }, 'a forced notes write names no lease, so it needs no synced registry');
  assert.equal(w.row('amber')!.nonce, null, 'nothing was acquired');
  assert.equal(claimOf(w.desk, 'amber'), null, 'and nothing was claimed locally');
  const converted = await w.desk.cli(['sync']);
  assert.equal(converted.code, 0, converted.stderr);
  assert.deepEqual([converted.json().authority, converted.json().created, converted.json().lanes], ['shared', false, ['amber', 'cobalt']]);
  assert.equal(environmentRegistryAuthority(w.desk.options), 'shared');
  assert.equal((await w.desk.cli(['claim', 'amber'])).code, 0);
});

test('env sync refuses to convert while a local claim is unknown to the table, and converts a claim the table knows', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const claim = claimEnvironment('amber', w.desk.options);
  const refused = await w.desk.cli(['sync']);
  assert.deepEqual([refused.code, refused.error()], [2, { error: 'LANE_SYNC_CLAIM_HELD', details: { targets: ['amber'] } }]);
  assert.equal(environmentRegistryAuthority(w.desk.options), 'host');
  w.db.prepare(leaseSql.acquire({
    lane: 'amber', nonce: claim.leaseNonce,
    holder: { machine: 'host-fixture', hostname: 'desk', worktree: w.desk.worktree, branch: claim.branch, head: claim.claimedRevision },
  })).all();
  const converted = await w.desk.cli(['sync']);
  assert.equal(converted.code, 0, converted.stderr);
  assert.deepEqual(claimOf(w.desk, 'amber'), claim, 'the holder keeps its claim');
  assert.equal(claimOf(w.desk, 'cobalt').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'cobalt'));
});

test('every env command builds the registry from the rows on a machine that has none, so REGISTRY_MISSING cannot happen', async (context) => {
  const w = world(context);
  await initAndImport(w);
  assert.equal(existsSync(w.lap.root), false);
  const status = await w.lap.cli(['status']);
  assert.equal(status.code, 0, status.stderr);
  const registry = readEnvironmentRegistry(w.lap.options);
  assert.deepEqual(Object.keys(registry.targets), ['amber', 'cobalt']);
  assert.equal(registry.hostFingerprint, 'host-lap');
  const { evidenceRoot: _deskRoot, ...portable } = w.records[0]!;
  const { evidenceRoot, claim, lastAttestation, ...built } = registry.targets.amber;
  assert.deepEqual(built, portable);
  assert.equal(evidenceRoot, join(w.lap.root, 'amber', 'evidence'));
  assert.equal(statSync(evidenceRoot).mode & 0o777, 0o700);
  assert.equal(lastAttestation, null);
  assert.equal(claim.canonicalWorktreePath, environmentLeaseSentinelPath(w.lap.root, 'amber'));
  assert.deepEqual(JSON.parse(readFileSync(join(evidenceRoot, 'environment-baseline.json'), 'utf8')), baseline());
  const before = revisions(w.lap);
  assert.equal((await w.lap.cli(['status'])).code, 0);
  assert.equal(revisions(w.lap), before, 'a sync that finds nothing new writes no revision');
});

test('a lane this machine does not hold carries a sentinel claim that the v2 reader accepts and no checkout can take', async (context) => {
  const w = await shared(context);
  const registry = readEnvironmentRegistry(w.lap.options);
  assert.equal(registry.schemaVersion, 'chickpea-environment-registry/v2');
  for (const lane of ['amber', 'cobalt']) {
    const sentinel = registry.targets[lane].claim;
    assert.deepEqual(Object.keys(sentinel).sort(), [
      'branch', 'canonicalWorktreePath', 'claimedAt', 'claimedRevision', 'expiresAt', 'hostFingerprint', 'leaseNonce',
      'registryRevision', 'schemaVersion', 'target',
    ], 'only the v2 claim keys');
    assert.equal(sentinel.canonicalWorktreePath, join(w.lap.root, 'lease-sentinels', lane), 'one directory per lane, under the registry root');
    assert.equal(sentinel.expiresAt, '9999-12-31T23:59:59.999Z', 'an expired claim would be reclaimable');
    assert.deepEqual(marker(sentinel.canonicalWorktreePath), sentinel);
  }
  assert.deepEqual(registry.audit.map((event: Row) => event.event).filter((event: string) => !['claim_created', 'claim_released', 'target_registered'].includes(event)), [],
    'only audit events an older reader allows');
  const status = readEnvironmentStatus(w.lap.options);
  assert.deepEqual(status.targets.map((target: Row) => [target.target, target.health, target.claim !== null]),
    [['amber', 'ready', true], ['cobalt', 'ready', true]], 'held, not stale and not expired');
  assert.throws(() => claimEnvironment('amber', w.lap.options), rejectsCode('TARGET_CLAIMED'));
  assert.throws(() => claimEnvironment(undefined, w.lap.options), rejectsCode('NO_TARGET_AVAILABLE'));
  assert.throws(() => reclaimEnvironment('amber', { ...w.lap.options, adoptOrphan: true, now: () => Date.parse('2040-01-01T00:00:00.000Z') }),
    rejectsCode('SHARED_LEASE_REQUIRED'));
  assert.throws(() => releaseEnvironment('amber', w.lap.options), rejectsCode('CLAIM_OWNER_MISMATCH'));
  assert.equal(w.row('amber')!.nonce, null);
});

test('claim goes through the table: the lease nonce becomes the claim nonce, and the other machine sees the holder', async (context) => {
  const w = await shared(context);
  const claimed = await w.desk.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  const claim = claimed.json();
  const row = w.row('amber')!;
  assert.equal(claim.leaseNonce, row.nonce, 'the Worker stamp of the next deploy names the lease');
  assert.match(claim.leaseNonce, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.deepEqual(JSON.parse(String(row.holder)), {
    machine: 'host-fixture', hostname: 'desk', worktree: w.desk.worktree, branch: 'feature/preflight', head: w.revision,
  });
  assert.deepEqual(claimOf(w.desk, 'amber'), claim);
  assert.deepEqual(marker(w.desk.worktree), claim);
  assert.match(claimed.stderr, /lanes: amber is held by this worktree under the shared lease \(registered\)/u);

  const refused = await w.lap.cli(['claim', 'amber']);
  assert.equal(refused.code, 2);
  assert.equal(refused.error().error, 'TARGET_CLAIMED');
  assert.deepEqual(refused.error().details.holder, { hostname: 'desk', worktree: w.desk.worktree, branch: 'feature/preflight' });
  assert.equal(existsSync(join(w.lap.worktree, '.chickpea-environment')), false);
  assert.equal(claimOf(w.lap, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.lap.root, 'amber'));

  const any = await w.lap.cli(['claim']);
  assert.equal(any.code, 0, any.stderr);
  assert.equal(any.json().target, 'cobalt', 'an unnamed claim takes a lane the table says is free');
  assert.equal((await w.desk.cli(['claim', 'cobalt'], secondWorktree(w.parent, 'desk-second'))).error().error, 'TARGET_CLAIMED');
});

test('a worktree holds one lane at a time, and two worktrees on one machine go through the table like two machines', async (context) => {
  const w = await shared(context);
  assert.equal((await w.desk.cli(['claim', 'amber'])).code, 0);
  const second = await w.desk.cli(['claim', 'cobalt']);
  assert.deepEqual(second.error(), { error: 'WORKTREE_ALREADY_CLAIMED', details: { target: 'amber' } });
  assert.equal(w.row('cobalt')!.nonce, null, 'refused before the table was asked');
  const other = secondWorktree(w.parent, 'desk-second');
  assert.equal((await w.desk.cli(['claim', 'amber'], other)).error().error, 'TARGET_CLAIMED');
  assert.equal((await w.desk.cli(['claim', 'cobalt'], other)).code, 0);
});

test('release frees the lane in the table and leaves the sentinel here, in one revision', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const before = revisions(w.desk);
  const released = await w.desk.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.holder, w.row('amber')!.op], [null, null, 'release']);
  assert.equal(revisions(w.desk), before + 1);
  assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'amber'));
  assert.equal(existsSync(join(w.desk.worktree, '.chickpea-environment')), false);
  assert.equal((await w.lap.cli(['claim', 'amber'])).code, 0, 'the other machine takes it at once');
});

test('expiry takeover: a silent holder loses the lane with no human step, and its next command gets LEASE_LOST', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  assert.equal((await w.lap.cli(['claim', 'amber'])).error().error, 'TARGET_CLAIMED', 'a live lease is not takeable');
  w.expire('amber');
  const taken = await w.lap.cli(['claim', 'amber']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.deepEqual([w.row('amber')!.epoch, w.row('amber')!.nonce], [2, taken.json().leaseNonce]);
  assert.notEqual(taken.json().leaseNonce, held.leaseNonce);
  assert.match(taken.stderr, new RegExp(`lanes: taken over from desk ${w.desk.worktree}; treat fixtures this run did not create as foreign`, 'u'));

  assert.deepEqual(marker(w.desk.worktree), held);
  const attest = await w.desk.cli(['attest', 'amber']);
  assert.deepEqual([attest.code, attest.error()], [2, { error: 'LEASE_LOST', details: { lane: 'amber', reason: 'taken' } }]);
  assert.equal(existsSync(join(w.desk.worktree, '.chickpea-environment')), false, 'the local claim follows the table');
  assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'amber'));
  assert.equal(w.row('amber')!.nonce, taken.json().leaseNonce, 'the new holder is untouched');
  for (const command of [['restamp', 'amber'], ['release', 'amber'], ['hold', 'amber', '--for', '10m', '--reason', 'wait']]) {
    assert.equal((await w.desk.cli(command)).code, 2, command.join(' '));
  }
  assert.equal(w.row('amber')!.nonce, taken.json().leaseNonce);
});

test('a holder that learns of the takeover from restamp, hold or release stops with LEASE_LOST and holds nothing here', async (context) => {
  for (const command of [['restamp', 'amber'], ['hold', 'amber', '--for', '10m', '--reason', 'wait'], ['release', 'amber']]) {
    const w = await shared(context);
    await w.desk.cli(['claim', 'amber']);
    w.expire('amber');
    w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
    const lost = await w.desk.cli(command);
    assert.deepEqual([lost.code, lost.error().error], [2, 'LEASE_LOST'], command.join(' '));
    assert.equal(w.row('amber')!.nonce, OTHER_NONCE, command.join(' '));
    assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'amber'), command.join(' '));
    assert.equal(existsSync(join(w.desk.worktree, '.chickpea-environment')), false, command.join(' '));
  }
});

test('lazy expiry: an expired lease nobody took still belongs to its holder, whose next command renews it', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  w.expire('amber');
  assert.equal(readLanesStatus(w.desk.laneCoordinator()).lanes[0].state, 'expired');
  const again = await w.desk.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual([again.json().reused, again.json().claim.leaseNonce], [true, held.leaseNonce]);
  assert.deepEqual([w.row('amber')!.epoch, w.row('amber')!.op], [1, 'renew']);
  assert.equal(readLanesStatus(w.desk.laneCoordinator()).lanes[0].state, 'held');
});

test('restamp keeps the lease nonce, counts as progress and moves the row to the new HEAD', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  writeFileSync(join(w.desk.worktree, 'source.txt'), 'changed\n');
  git(w.desk.worktree, 'commit', '-q', '-am', 'change');
  const head = git(w.desk.worktree, 'rev-parse', 'HEAD');
  const before = Number(w.row('amber')!.progress_at);
  const restamped = await w.desk.cli(['restamp', 'amber']);
  assert.equal(restamped.code, 0, restamped.stderr);
  assert.deepEqual([restamped.json().previousRevision, restamped.json().claimedRevision], [w.revision, head]);
  const claim = claimOf(w.desk, 'amber');
  assert.deepEqual([claim.leaseNonce, claim.claimedRevision], [held.leaseNonce, head]);
  assert.deepEqual(marker(w.desk.worktree), claim);
  const row = w.row('amber')!;
  assert.deepEqual([row.nonce, row.op, JSON.parse(String(row.holder)).head], [held.leaseNonce, 'restamp', head]);
  assert.equal(Number(row.progress_at) >= before, true);
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0, 'a release after a restamp still matches the lease');
  assert.equal(w.row('amber')!.nonce, null);
});

test('hold keeps the lease through a declared quiet wait, capped by meta, with its reason', async (context) => {
  const w = await shared(context);
  assert.deepEqual((await w.desk.cli(['hold', 'amber', '--for', '90m', '--reason', 'due-time case'])).error(), { error: 'CLAIM_REQUIRED' });
  await w.desk.cli(['claim', 'amber']);
  const held = await w.desk.cli(['hold', 'amber', '--for', '90m', '--reason', 'due-time case']);
  assert.equal(held.code, 0, held.stderr);
  assert.deepEqual(held.json(), { target: 'amber', held: true, reason: 'due-time case', requestedSeconds: 5400, heldForSeconds: 5400, capped: false });
  assert.deepEqual([w.row('amber')!.op, w.row('amber')!.hold_reason], ['hold', 'due-time case']);
  const capped = (await w.desk.cli(['hold', 'amber', '--for', '5h', '--reason', 'long wait'])).json();
  assert.deepEqual([capped.requestedSeconds, capped.heldForSeconds, capped.capped], [18_000, 7200, true]);
  w.db.exec("UPDATE meta SET value = 600 WHERE key = 'hold_cap_s'");
  assert.equal(readLanesStatus(w.desk.laneCoordinator()).lanes[0].holdReason, 'long wait');
  for (const bad of [['hold', 'amber', '--for', 'soon', '--reason', 'x'], ['hold', 'amber', '--for', '10m'], ['hold', 'amber', '--reason', 'x'],
    ['claim', 'cobalt', '--for', '10m'], ['hold', 'amber', '--for', '0m', '--reason', 'x']]) {
    assert.equal((await w.desk.cli(bad)).error().error, 'INVALID_ARGUMENT', bad.join(' '));
  }
});

test('release --force evicts a holder from any machine, needs a reason, and refuses while a step window is open unless --now', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  assert.equal((await w.lap.cli(['release', 'amber', '--force'])).error().error, 'INVALID_ARGUMENT', 'a reason is required');
  assert.equal((await w.lap.cli(['release', 'amber', '--now'])).error().error, 'INVALID_ARGUMENT', '--now only with --force');
  assert.equal((await w.lap.cli(['release', 'amber', '--reason', 'x'])).error().error, 'INVALID_ARGUMENT', 'a reason only with --force');
  assert.equal(w.row('amber')!.nonce, held.leaseNonce);

  w.db.prepare(leaseSql.checkpoint({ lane: 'amber', nonce: held.leaseNonce, steps: ['activation'], intent: { claimNonce: held.leaseNonce, priorServingVersion: 'version-amber' } })).all();
  const refused = await w.lap.cli(['release', 'amber', '--force', '--reason', 'stuck thread']);
  assert.deepEqual([refused.code, refused.error().error], [2, 'LANE_STEP_WINDOW_OPEN']);
  assert.deepEqual(refused.error().details.holder, { hostname: 'desk', worktree: w.desk.worktree, branch: 'feature/preflight' });
  assert.equal(w.row('amber')!.nonce, held.leaseNonce, 'the holder keeps the lane');

  const forced = await w.lap.cli(['release', 'amber', '--force', '--now', '--reason', 'machine lost']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.deepEqual([forced.json().forced, forced.json().epoch], [true, 2]);
  assert.match(forced.stderr, /A deploy step of the evicted holder may still be running/u);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.phase, w.row('amber')!.epoch], [null, 'idle', 2]);
  assert.deepEqual(JSON.parse(String(w.db.prepare("SELECT actor FROM lease_log WHERE op = 'force'").get()!.actor)),
    { machine: 'host-lap', hostname: 'lap', reason: 'machine lost' });
  assert.equal((await w.desk.cli(['attest', 'amber'])).error().error, 'LEASE_LOST', 'the epoch bump fences the evicted holder');

  const next = (await w.lap.cli(['claim', 'amber'])).json();
  const plain = await w.desk.cli(['release', 'amber', '--force', '--reason', 'maintenance']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.json().warning, undefined);
  assert.notEqual(w.row('amber')!.nonce, next.leaseNonce);
});

test('wait-claim: two machines contend and exactly one wins; the loser waits and gets the lane when the winner releases', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'cobalt'], secondWorktree(w.parent, 'desk-second'));
  const wait = (machine: Machine, timeoutMs: number) => machine.cli(['wait-claim', 'amber', '--timeout-ms', String(timeoutMs), '--poll-ms', '250']);
  const [desk, lap] = await Promise.all([wait(w.desk, 0), wait(w.lap, 0)]);
  assert.deepEqual([desk.json().kind, lap.json().kind].sort(), ['acquired', 'timeout']);
  assert.equal(w.row('amber')!.epoch, 1, 'one acquire landed');
  const [winner, loser] = desk.json().kind === 'acquired' ? [w.desk, w.lap] : [w.lap, w.desk];
  assert.equal(JSON.parse(String(w.row('amber')!.holder)).hostname, winner.name);

  const waiting = wait(loser, 20_000);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(JSON.parse(String(w.row('amber')!.holder)).hostname, winner.name, 'the loser waits while the lease is live');
  assert.equal((await winner.cli(['release', 'amber'])).code, 0);
  const got = await waiting;
  assert.equal(got.code, 0, got.stderr);
  assert.deepEqual([got.json().kind, got.json().reused, got.json().target], ['acquired', false, 'amber']);
  assert.equal(JSON.parse(String(w.row('amber')!.holder)).hostname, loser.name);
  assert.equal(got.json().claim.leaseNonce, w.row('amber')!.nonce);
  assert.match(got.stderr, /lanes: amber is held by this worktree under the shared lease \(registered\)/u);
  assert.doesNotMatch(got.stderr, /taken over/u, 'a released lane is not a takeover');
});

test('wait-claim any takes a free lane before an expired one', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  w.expire('amber');
  const taken = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.equal(taken.json().target, 'cobalt', 'a quiet verifier keeps its lane while another is free');
  assert.equal(JSON.parse(String(w.row('amber')!.holder)).hostname, 'desk');
  const next = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250'], secondWorktree(w.parent, 'lap-second'));
  assert.equal(next.json().target, 'amber', 'with no free lane left, the expired one is taken');
  assert.match(next.stderr, /lanes: taken over from desk .*; treat fixtures this run did not create as foreign/u);
});

test('a wait-claim that reuses its own claim renews the lease, and stops with LEASE_LOST past the progress cap', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  w.db.exec("UPDATE lanes SET renewed_at = renewed_at - 600 WHERE lane = 'amber'");
  const reused = await w.desk.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(reused.json().reused, true);
  assert.equal(w.row('amber')!.op, 'renew');
  assert.equal(readLanesStatus(w.desk.laneCoordinator()).lanes[0].idleSeconds < 5, true);
  w.db.exec("UPDATE lanes SET progress_at = unixepoch() - 5 * 3600, expires_at = unixepoch() - 3600 WHERE lane = 'amber'");
  const capped = await w.desk.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([capped.code, capped.error().error, capped.error().details.reason], [2, 'LEASE_LOST', 'expired']);
  assert.equal((await w.desk.cli(['restamp', 'amber'])).code, 0, 'a restamp that lands before anyone acquires makes it live again');
  assert.equal((await w.desk.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250'])).code, 0);
});

test('hydrate on acquire adopts what the live Worker serves, writes the receipt, and needs no deploy', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  const { stamp, receipt } = deployment(w.records[0]!, w.revision, { claimNonce: held.leaseNonce, activeVersion: 'version-deployed' });
  w.db.prepare(leaseSql.commit({ lane: 'amber', nonce: held.leaseNonce, receipt })).all();
  w.live.amber = { activeVersion: 'version-deployed', schemaGeneration: SCHEMA, stampedMetadata: stamp };
  await w.desk.cli(['release', 'amber']);

  assert.equal((await w.lap.cli(['status'])).code, 0);
  const before = revisions(w.lap);
  const taken = await w.lap.cli(['claim', 'amber']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stderr, /under the shared lease \(receipt\)/u);
  const record = readEnvironmentRegistry(w.lap.options).targets.amber;
  assert.deepEqual([record.servingVersion, record.sourceRevision, record.schemaGeneration, record.reachable, record.identityMatches],
    ['version-deployed', w.revision, SCHEMA, true, true]);
  assert.deepEqual(JSON.parse(readFileSync(join(record.evidenceRoot, 'deploy-receipt.json'), 'utf8')), receipt,
    'the receipt the other machine committed, so attest here checks the live Worker against it');
  assert.equal(revisions(w.lap), before + 1, 'one local revision for the lane state and the claim');
  assert.deepEqual(marker(w.lap.worktree), record.claim);

  rmSync(join(w.lap.worktree, '.chickpea-environment'));
  w.db.exec("UPDATE lanes SET intent = NULL WHERE lane = 'amber'");
  const registry = readEnvironmentRegistry(w.lap.options);
  const again = await w.lap.cli(['status']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readEnvironmentRegistry(w.lap.options).revision, registry.revision);
});

test('a crash between the acquire and the local record: the next claim finds its own lease in the row and finishes', async (context) => {
  const w = await shared(context);
  w.db.prepare(leaseSql.acquire({
    lane: 'amber', nonce: OTHER_NONCE,
    holder: { machine: 'host-lap', hostname: 'lap', worktree: w.lap.worktree, branch: 'feature/lap-worktree', head: git(w.lap.worktree, 'rev-parse', 'HEAD') },
  })).all();
  assert.equal(claimOf(w.lap, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.lap.root, 'amber'));
  const resumed = await w.lap.cli(['claim', 'amber']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.json().leaseNonce, OTHER_NONCE);
  assert.deepEqual([w.row('amber')!.epoch, w.row('amber')!.nonce], [1, OTHER_NONCE], 'no second acquire');
  assert.equal((await w.lap.cli(['claim'])).error().error, 'WORKTREE_ALREADY_CLAIMED');
});

test('a lane whose live Worker does not match its record is not taken: the lease is given back and the reason is named', async (context) => {
  const w = await shared(context);
  w.live.amber = { activeVersion: 'version-unknown', schemaGeneration: SCHEMA, stampedMetadata: null };
  const refused = await w.lap.cli(['claim', 'amber']);
  assert.deepEqual([refused.code, refused.error().error, refused.error().details.lane], [2, 'LANE_IDENTITY_MISMATCH', 'amber']);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.op], [null, 'release'], 'another machine may be able to use it');
  assert.equal(existsSync(join(w.lap.worktree, '.chickpea-environment')), false);
  const any = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(any.code, 0, any.stderr);
  assert.equal(any.json().target, 'cobalt', 'wait-claim any moves on to a lane it can use');
  assert.match(any.stderr, /wait-claim: amber could not be taken over from this machine \(LANE_IDENTITY_MISMATCH/u);
});

test('status shows each lane\'s holder, idle time, when it becomes takeable, and the machines it is ready on', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  w.db.exec("UPDATE lanes SET renewed_at = renewed_at - 240 WHERE lane = 'amber'");
  recordLaneReadiness(w.desk.laneCoordinator(), {
    amber: { verdict: 'ready', reasons: [] }, cobalt: { verdict: 'ready', reasons: [] },
  }, { hostFingerprint: 'host-fixture', machineLabel: 'desk' });
  recordLaneReadiness(w.lap.laneCoordinator(), {
    amber: { verdict: 'ready', reasons: [] },
    cobalt: { verdict: 'verify-only', reasons: [{ text: 'Docker is not installed or not on PATH, so it cannot deploy the sandbox profile', fix: 'Install Docker.' }] },
  }, { hostFingerprint: 'host-lap', machineLabel: 'lap' });
  const status = await w.lap.cli(['status']);
  assert.equal(status.code, 0, status.stderr);
  const view = status.json();
  assert.deepEqual(view.targets.map((target: Row) => target.target), ['amber', 'cobalt'], 'the local view is still there');
  const [amber, cobalt] = view.leases.lanes;
  assert.deepEqual(amber.holder, { hostname: 'desk', worktree: w.desk.worktree, branch: 'feature/preflight', head: w.revision.slice(0, 8) });
  assert.equal(amber.idleSeconds >= 240 && amber.idleSeconds < 250, true);
  assert.equal(amber.takeableInSeconds > 1850 && amber.takeableInSeconds <= 1860, true, 'idle expiry plus grace');
  assert.deepEqual(amber.readyOn, [{ hostname: 'desk', grade: 'ready', reasons: [] }, { hostname: 'lap', grade: 'ready', reasons: [] }]);
  assert.deepEqual([cobalt.state, cobalt.holder], ['free', null]);
  // Each lane's claim follows its lease, not the sentinel that never expires: Cloud's tenant lanes read it.
  const claimOn = (lane: string) => view.targets.find((target: Row) => target.target === lane).claim;
  assert.equal(claimOn('cobalt'), null, 'a free lane shows no claim');
  assert.equal(Date.parse(claimOn('amber').expiresAt) - Date.parse(view.leases.generatedAt), amber.takeableInSeconds * 1_000,
    'a lane held elsewhere shows when it can be taken');
  assert.deepEqual(cobalt.readyOn.map((entry: Row) => [entry.hostname, entry.grade]), [['desk', 'ready'], ['lap', 'verify-only']]);
  const lines = status.stderr.split('\n');
  assert.match(lines[0]!, /^lane +holder +idle +takeable +ready on$/u);
  assert.match(lines[1]!, /^amber +desk +worktree \(feature\/preflight\) +4m +in 31m +desk, lap$/u);
  assert.match(lines[2]!, /^cobalt +free +desk +\(lap: verify-only, Docker is not installed/u);
  for (const hidden of [String(w.row('amber')!.nonce), 'host-fixture']) assert.equal(status.stdout.includes(hidden), false, hidden);
  // A verdict older than an hour is marked, and the table leaves it out.
  w.db.exec("UPDATE readiness SET at = at - 3700 WHERE hostname = 'lap' AND lane = 'amber'");
  const later = await w.lap.cli(['status']);
  assert.deepEqual(later.json().leases.lanes[0].readyOn, [{ hostname: 'desk', grade: 'ready', reasons: [] }, { hostname: 'lap', grade: 'ready', reasons: [], stale: true }]);
  assert.match(later.stderr.split('\n')[1]!, / +desk$/u);
  assert.equal(renderLaneStatus({ lanes: [{ ...cobalt, readyOn: [{ hostname: 'desk', grade: 'ready', reasons: [], stale: true }] }] }).includes('desk'), false);

  w.setDown(true);
  const cached = await w.lap.cli(['status']);
  assert.equal(cached.code, 0, cached.stderr);
  assert.equal(cached.json().leases.lanes[0].holder.hostname, 'desk');
  assert.equal(typeof cached.json().leases.cachedAgeSeconds, 'number');
  assert.match(cached.stderr, /the shared table did not answer; this view is \d+ s old/u);
  assert.equal((await w.lap.cli(['claim', 'cobalt'])).error().error, 'LANE_COORDINATOR_UNAVAILABLE', 'acquire fails closed');
});

test('env sync --rebuild moves a registry that cannot be read out of the way and builds a new one, keeping evidence', async (context) => {
  const w = await shared(context);
  writeFileSync(join(w.lap.root, 'registry.json'), '{ not json\n', { mode: 0o600 });
  const broken = await w.lap.cli(['status']);
  assert.deepEqual([broken.code, broken.error().error], [2, 'INVALID_REGISTRY']);
  assert.equal((await w.lap.cli(['sync'])).error().error, 'INVALID_REGISTRY', 'a plain sync does not discard a registry');
  const evidence = join(w.lap.root, 'amber', 'evidence', 'environment-baseline.json');
  const rebuilt = await w.lap.cli(['sync', '--rebuild']);
  assert.equal(rebuilt.code, 0, rebuilt.stderr);
  assert.deepEqual([rebuilt.json().created, rebuilt.json().authority], [true, 'shared']);
  assert.equal(readFileSync(join(rebuilt.json().setAside, 'registry.json'), 'utf8'), '{ not json\n');
  assert.equal(existsSync(join(rebuilt.json().setAside, 'revisions')), true);
  assert.equal(existsSync(evidence), true, 'evidence stays where it was observed');
  assert.deepEqual(Object.keys(readEnvironmentRegistry(w.lap.options).targets), ['amber', 'cobalt']);
  // The directory still holds the evidence of the registry it replaced, so it is no longer one that sync alone built.
  assert.equal((await w.lap.cli(['sync', '--leave', '--set-aside'])).error().error, 'REGISTRY_PREDATES_SYNC');
  assert.equal(existsSync(evidence), true);
  assert.equal((await w.lap.cli(['claim', 'amber'])).code, 0);
});

test('without a coordinator file the commands keep today\'s local-only behavior', async (context) => {
  const w = world(context);
  const local = { laneCoordinator: undefined };
  const claimed = await w.desk.cli(['claim', 'amber'], undefined, local);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.equal(claimOf(w.desk, 'amber').leaseNonce, claimed.json().leaseNonce);
  assert.equal((await w.desk.cli(['restamp', 'amber'], undefined, local)).code, 0);
  assert.equal((await w.desk.cli(['release', 'amber'], undefined, local)).code, 0);
  assert.equal(claimOf(w.desk, 'amber'), null, 'a released lane is unclaimed, with no sentinel');
  assert.equal(environmentRegistryAuthority(w.desk.options), 'host');
  const notes = join(w.parent, 'notes.md');
  writeFileSync(notes, 'notes');
  for (const command of [
    ['lanes', 'status'], ['sync'], ['hold', 'amber', '--for', '10m', '--reason', 'wait'], ['release', 'amber', '--force', '--reason', 'x'],
    ['lanes', 'ledger-sync'], ['lanes', 'ledger-sync', '--import'], ['notes', 'amber', '--file', notes], ['notes', 'amber', '--file', notes, '--force', '--reason', 'x'],
  ]) {
    assert.deepEqual((await w.desk.cli(command, undefined, local)).error(), { error: 'LANE_COORDINATOR_NOT_CONFIGURED' }, command.join(' '));
  }
  assert.deepEqual(w.sent, []);
});

test('a read-only command renews from a detached child, at most once per two minutes per lane; a command that acts renews at once', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const stamp = join(w.desk.home, 'lane-renewals', `amber-${w.row('amber')!.nonce}`);
  const renewedAt = () => Number(w.row('amber')!.renewed_at);
  const before = renewedAt();
  w.sent.length = 0;
  assert.equal((await w.desk.cli(['status'])).code, 0);
  assert.equal((await w.desk.cli(['target', 'amber'])).code, 0);
  assert.equal(w.desk.renewals.length, 1, 'two read-only commands inside two minutes spawn one renewal');
  assert.deepEqual(w.desk.renewals[0]!.slice(1), ['amber', w.desk.worktree, w.desk.root]);
  assert.equal(w.sent.some((sql) => sql.includes("op = 'renew'")), false, 'the command itself never waits on a renewal');
  assert.equal(renewedAt(), before);

  const old = new Date(Date.now() - BACKGROUND_RENEWAL_INTERVAL_MS - 1_000);
  utimesSync(stamp, old, old);
  assert.equal((await w.desk.cli(['status'])).code, 0);
  assert.equal(w.desk.renewals.length, 2, 'after two minutes the next read-only command renews again');
  assert.equal((await w.lap.cli(['status'])).code, 0);
  assert.equal(w.lap.renewals.length, 0, 'a worktree that holds no lane renews nothing');

  const progress = Number(w.row('amber')!.progress_at);
  const result = await renewLaneLease({ lane: 'amber', worktreePath: w.desk.worktree, root: w.desk.root, registryOptions: w.desk.options, openCoordinator: w.desk.laneCoordinator });
  assert.equal(result.renewed, true);
  assert.deepEqual([w.row('amber')!.op, Number(w.row('amber')!.progress_at)], ['renew', progress]);
  assert.deepEqual(await renewLaneLease({ lane: 'cobalt', worktreePath: w.desk.worktree, openCoordinator: w.desk.laneCoordinator }), { renewed: false, reason: 'no_claim' });

  // The same renewal after a takeover: it stops the caller, and the local registry follows the table.
  w.expire('amber');
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
  await assert.rejects(renewLaneLease({ lane: 'amber', worktreePath: w.desk.worktree, root: w.desk.root, registryOptions: w.desk.options, openCoordinator: w.desk.laneCoordinator }),
    (error: { code?: string; details?: Row }) => error.code === 'LEASE_LOST' && error.details?.reason === 'taken');
  assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'amber'));
  assert.equal(w.row('amber')!.nonce, OTHER_NONCE);
});

test('env sync --leave undoes the conversion: the registry decides claims again, its history is intact, and a second run changes nothing', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const refused = await w.desk.cli(['sync', '--leave']);
  assert.deepEqual([refused.code, refused.error()], [2, { error: 'LANE_SYNC_CLAIM_HELD', details: { targets: ['amber'] } }], 'a lane held here is released first');
  await w.desk.cli(['release', 'amber']);

  const before = revisions(w.desk);
  w.setDown(true);
  const left = await w.desk.cli(['sync', '--leave']);
  assert.equal(left.code, 0, left.stderr);
  assert.deepEqual([left.json().authority, left.json().changed], ['host', true], 'it needs no table');
  w.setDown(false);
  assert.equal(environmentRegistryAuthority(w.desk.options), 'host');
  assert.deepEqual([claimOf(w.desk, 'amber'), claimOf(w.desk, 'cobalt')], [null, null]);
  assert.equal(revisions(w.desk), before + 1, 'one new revision, and every earlier one is still there');
  assert.equal(existsSync(join(w.desk.root, 'lease-sentinels')), false);
  assert.equal(existsSync(join(w.desk.root, 'lease-projection.json')), false);
  assert.equal(existsSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json')), true, 'evidence stays');
  const status = readEnvironmentStatus(w.desk.options);
  assert.deepEqual(status.targets.map((target: Row) => [target.target, target.health, target.claim]), [['amber', 'ready', null], ['cobalt', 'ready', null]]);
  const claim = claimEnvironment('amber', w.desk.options);
  releaseEnvironment('amber', w.desk.options);
  assert.equal(claim.target, 'amber');

  const again = await w.desk.cli(['sync', '--leave']);
  assert.deepEqual([again.code, again.json().changed, revisions(w.desk)], [0, false, before + 3]);
  assert.equal((await w.desk.cli(['claim', 'amber'])).error().error, 'AMBIGUOUS_ENVIRONMENT_AUTHORITY', 'with the coordinator file it waits for env sync again');
  assert.equal((await w.desk.cli(['sync'])).code, 0, 'and the conversion can be repeated');
  assert.equal((await w.desk.cli(['claim', 'amber'])).code, 0);
});

test('env sync --leave --set-aside returns a machine that had no registry to having none', async (context) => {
  const w = await shared(context);
  assert.equal((await w.lap.cli(['sync', '--set-aside'])).error().error, 'INVALID_ARGUMENT');
  assert.equal((await w.lap.cli(['sync', '--leave', '--rebuild'])).error().error, 'INVALID_ARGUMENT');
  const left = await w.lap.cli(['sync', '--leave', '--set-aside']);
  assert.equal(left.code, 0, left.stderr);
  assert.equal(left.json().authority, 'missing');
  assert.equal(existsSync(w.lap.root), false);
  assert.match(left.json().setAside, /lap-registry\.left-\d{4}-/u);
  assert.equal(existsSync(join(left.json().setAside, 'revisions')), true, 'moved, not deleted');
  assert.equal(statSync(left.json().setAside).mode & 0o777, 0o700);
  const again = await w.lap.cli(['sync', '--leave', '--set-aside']);
  assert.deepEqual([again.code, again.json()], [0, { authority: 'missing', changed: false }]);
});

test('env sync on the old registry host uploads its latest records first, so the first takeover finds the live receipt', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const { stamp, receipt } = deployment(w.records[0]!, w.revision, { activeVersion: 'version-later' });
  writeFileSync(join(w.records[0]!.evidenceRoot, 'deploy-receipt.json'), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  w.live.amber = { activeVersion: 'version-later', schemaGeneration: SCHEMA, stampedMetadata: stamp };
  assert.equal(w.row('amber')!.receipt, null);
  assert.equal((await w.desk.cli(['sync'])).code, 0);
  assert.deepEqual(JSON.parse(String(w.row('amber')!.receipt)), receipt);
  const taken = await w.lap.cli(['claim', 'amber']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stderr, /under the shared lease \(receipt\)/u);
  assert.doesNotMatch(taken.stderr, /no receipt recorded/u);
  w.sent.length = 0;
  assert.equal((await w.desk.cli(['sync'])).code, 0);
  assert.equal(w.sent.some((sql) => sql.startsWith('INSERT INTO lanes')), false);
});

test('a row that lies about its lane is refused, and a malformed receipt in a row is ignored', async (context) => {
  const w = await shared(context);
  const cobalt = JSON.parse(String(w.row('cobalt')!.registration));
  w.db.prepare("UPDATE lanes SET registration = ? WHERE lane = 'amber'").run(JSON.stringify(cobalt));
  const before = readEnvironmentRegistry(w.lap.options).revision;
  const forged = await w.lap.cli(['claim', 'cobalt']);
  assert.deepEqual([forged.code, forged.error()], [2, { error: 'INVALID_LANE_ROW', details: { lane: 'amber' } }]);
  assert.equal(readEnvironmentRegistry(w.lap.options).revision, before, 'nothing is projected from a table that holds a forged row');
  assert.equal(w.row('cobalt')!.nonce, null);

  const amber = { ...w.records[0]!, evidenceRoot: undefined, workerName: 'chickpea-production' };
  w.db.prepare("UPDATE lanes SET registration = ? WHERE lane = 'amber'").run(JSON.stringify(amber));
  assert.equal((await w.lap.cli(['status'])).error().error, 'INVALID_TARGET_RECORD', 'a lane record must name the lane\'s own Worker');

  const { evidenceRoot: _evidenceRoot, ...portable } = w.records[0]!;
  w.db.prepare("UPDATE lanes SET registration = ?, receipt = ? WHERE lane = 'amber'")
    .run(JSON.stringify(portable), JSON.stringify({ activeVersion: 'version-forged', sourceRevision: 'f'.repeat(40) }));
  assert.equal((await w.lap.cli(['status'])).code, 0);
  assert.equal(readEnvironmentRegistry(w.lap.options).targets.amber.servingVersion, 'version-amber', 'a receipt that does not validate decides nothing');
  // A well-formed receipt for another lane decides nothing either.
  w.db.prepare("UPDATE lanes SET receipt = ? WHERE lane = 'amber'").run(JSON.stringify(deployment(w.records[1]!, w.revision).receipt));
  assert.equal((await w.lap.cli(['status'])).code, 0);
  assert.equal(readEnvironmentRegistry(w.lap.options).targets.amber.servingVersion, 'version-amber');

  // A row cannot place this machine's evidence, or leave an install reservation here.
  const reservation = {
    runId: 'install-forged', startedAt: '2026-09-01T12:00:00.000Z', installerPath: '/tmp/forged/installer', baselineDigest: `sha256:${'1'.repeat(64)}`,
    standingVersion: 'version-amber', beforeEvidence: '/tmp/forged/before', beforeDigest: `sha256:${'2'.repeat(64)}`, runtime: 'node', statePath: '/tmp/forged/state',
  };
  w.db.prepare("UPDATE lanes SET registration = ? WHERE lane = 'amber'")
    .run(JSON.stringify({ ...portable, evidenceRoot: '/tmp/forged/evidence', installation: reservation, sourceDirty: true }));
  assert.equal((await w.lap.cli(['status'])).code, 0);
  const record = readEnvironmentRegistry(w.lap.options).targets.amber;
  assert.deepEqual([record.evidenceRoot, record.installation, record.sourceDirty], [join(w.lap.root, 'amber', 'evidence'), undefined, true]);

  const taken = await w.lap.cli(['claim', 'amber']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stderr, /\(registered\)/u, 'hydrate judges the lane by its live Worker');
});

test('a command that acts on the lane renews the lease before it does anything', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  w.db.exec("UPDATE lanes SET renewed_at = renewed_at - 600 WHERE lane = 'amber'");
  w.sent.length = 0;
  for (const command of [['attest', 'amber'], ['schema-advance', 'amber'], ['reconciliation', 'amber'], ['install-reconcile', 'amber']]) {
    w.sent.length = 0;
    await w.desk.cli(command);
    assert.equal(w.sent.filter((sql) => sql.includes("op = 'renew'")).length, 1, command.join(' '));
  }
  assert.equal(w.row('amber')!.op, 'renew');
  assert.equal(readLanesStatus(w.desk.laneCoordinator()).lanes[0].idleSeconds < 5, true);
  w.db.exec("UPDATE lanes SET progress_at = unixepoch() - 5 * 3600, expires_at = unixepoch() - 3600 WHERE lane = 'amber'");
  const stopped = await w.desk.cli(['attest', 'amber']);
  assert.deepEqual([stopped.code, stopped.error().error, stopped.error().details.reason], [2, 'LEASE_LOST', 'expired']);
});

test('a lease is never adopted into a registry that still decides claims itself', async (context) => {
  const w = world(context);
  const { evidenceRoot: _evidenceRoot, ...portable } = w.records[0]!;
  assert.throws(() => adoptEnvironmentLease('amber', { leaseNonce: OTHER_NONCE, registration: portable }, w.desk.options),
    rejectsCode('AMBIGUOUS_ENVIRONMENT_AUTHORITY'));
  assert.equal(claimOf(w.desk, 'amber'), null);
});

test('a shared baseline change reaches this machine on its next lane command, and the command says so', async (context) => {
  const w = await shared(context);
  const changed = { ...baseline(), requiredScopes: ['chat:write', 'lists:read'] };
  w.db.prepare("UPDATE lanes SET baseline = ? WHERE lane = 'amber'").run(JSON.stringify(changed));
  const status = await w.lap.cli(['target', 'cobalt']);
  assert.match(status.stderr, /lanes: the shared baseline of amber changed, and this machine now has it/u);
  assert.deepEqual(JSON.parse(readFileSync(join(w.lap.root, 'amber', 'evidence', 'environment-baseline.json'), 'utf8')), changed);
  assert.doesNotMatch((await w.lap.cli(['target', 'cobalt'])).stderr, /baseline/u, 'said once');
  await w.desk.cli(['claim', 'amber']);
  w.db.prepare("UPDATE lanes SET baseline = ? WHERE lane = 'amber'").run(JSON.stringify(baseline()));
  await w.desk.cli(['target', 'amber']);
  assert.deepEqual(JSON.parse(readFileSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json'), 'utf8')), changed);
});

test('the capability matrix shows a lane held elsewhere as not held here, never as a claim', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const lap = readRegisteredLanes(undefined, w.lap.options);
  assert.deepEqual(lap.map((lane: Row) => [lane.target, lane.claim, lane.sharedLease]), [['amber', null, true], ['cobalt', null, true]]);
  const desk = readRegisteredLanes(undefined, w.desk.options);
  assert.deepEqual(desk.map((lane: Row) => [lane.target, (lane.claim as Row | null)?.branch ?? null, lane.sharedLease]),
    [['amber', 'feature/preflight', false], ['cobalt', null, true]]);
});

test('a lane that serves a deploy no receipt recorded is adopted from its Worker stamp, and the claim says so', async (context) => {
  const w = await shared(context);
  const { stamp } = deployment(w.records[0]!, w.revision, { activeVersion: 'version-unrecorded' });
  w.live.amber = { activeVersion: 'version-unrecorded', schemaGeneration: SCHEMA, stampedMetadata: stamp };
  const taken = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stderr, /lanes: amber is held by this worktree under the shared lease \(unrecorded\)/u);
  assert.match(taken.stderr, /lanes: the lane serves a deploy that no receipt recorded; its receipt was rebuilt from the Worker stamp/u);
  const rebuilt = JSON.parse(String(w.row('amber')!.receipt));
  assert.deepEqual([rebuilt.activeVersion, rebuilt.claimNonce, rebuilt.setupFlowUnprovenSince], ['version-unrecorded', stamp.claimNonce, w.revision]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.lap.root, 'amber', 'evidence', 'deploy-receipt.json'), 'utf8')), rebuilt);
});

test('a table that does not hold the fleet yet builds no registry and leaves no directory behind', async (context) => {
  const w = world(context);
  await w.desk.cli(['lanes', 'init']);
  const empty = await w.lap.cli(['status']);
  assert.deepEqual([empty.code, empty.error().error], [2, 'REGISTRY_MISSING']);
  assert.equal(existsSync(w.lap.root), false);
  recordLaneReadiness(w.lap.laneCoordinator(), { amber: { verdict: 'unusable', reasons: [{ text: 'Wrangler could not read the live Worker:\n fetch failed' }] } },
    { hostFingerprint: 'host-lap', machineLabel: 'lap' });
  assert.deepEqual(JSON.parse(String(w.db.prepare('SELECT reasons FROM readiness').get()!.reasons)), ['Wrangler could not read the live Worker: fetch failed'],
    'a reason is one line in the table');
});

test('an unnamed claim takes a free lane before an expired one, and an expired one when nothing is free', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  w.expire('amber');
  const first = await w.lap.cli(['claim']);
  assert.deepEqual([first.code, first.json().target], [0, 'cobalt'], first.stderr);
  const second = await w.lap.cli(['claim'], secondWorktree(w.parent, 'lap-second'));
  assert.deepEqual([second.code, second.json().target], [0, 'amber'], second.stderr);
  assert.equal((await w.lap.cli(['claim'], secondWorktree(w.parent, 'lap-third'))).error().error, 'NO_TARGET_AVAILABLE');
});

test('a lease taken between a command\'s first read and its own table call still stops the command with LEASE_LOST', async (context) => {
  for (const [name, run] of [
    ['restamp', (w: World) => restampLane(w.desk.laneCoordinator(), 'amber', w.desk.options)],
    ['hold', (w: World) => holdLane(w.desk.laneCoordinator(), 'amber', { seconds: 600, reason: 'wait' }, w.desk.options)],
    ['release', (w: World) => releaseLane(w.desk.laneCoordinator(), 'amber', w.desk.options)],
  ] as const) {
    const w = await shared(context);
    await w.desk.cli(['claim', 'amber']);
    w.expire('amber');
    w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
    assert.throws(() => run(w), rejectsCode('LEASE_LOST'), name);
    assert.equal(w.row('amber')!.nonce, OTHER_NONCE, name);
    assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.desk.root, 'amber'), `${name}: the local claim follows the table`);
  }
});

test('the takeover of a holder whose worktree is gone evicts only the holding it judged', async (context) => {
  const w = await shared(context);
  const gone = secondWorktree(w.parent, 'desk-gone');
  await w.desk.cli(['claim', 'amber'], gone);
  rmSync(gone, { recursive: true, force: true });
  // Provable on this machine: nothing can release that lease, so the next claim here takes the lane at once.
  const taken = await w.desk.cli(['claim', 'amber']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.deepEqual(w.log().slice(-3), ['amber:acquire@1', 'amber:force@2', 'amber:acquire@3']);
  assert.match(taken.stderr, new RegExp(`lanes: taken over from desk ${gone}`, 'u'));
  assert.deepEqual(JSON.parse(String(w.db.prepare("SELECT actor FROM lease_log WHERE op = 'force'").get()!.actor)).reason, 'the holding worktree no longer exists');
  // Another machine cannot use the rule: the worktree it cannot see may be alive.
  await w.desk.cli(['release', 'amber']);
  const kept = secondWorktree(w.parent, 'desk-kept');
  await w.desk.cli(['claim', 'amber'], kept);
  assert.equal((await w.lap.cli(['claim', 'amber'])).error().error, 'TARGET_CLAIMED');
  // Nor can a machine that shares another's identity file under its own name: the worktree it cannot see may be alive there.
  await w.desk.cli(['release', 'amber'], kept);
  const twinHolder = { machine: 'host-lap', hostname: 'lap-twin', worktree: '/work/lap-twin-gone', branch: 'main', head: 'def5678' };
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: twinHolder })).all();
  assert.equal((await w.lap.cli(['claim', 'amber'])).error().error, 'TARGET_CLAIMED');
  assert.equal(w.row('amber')!.nonce, OTHER_NONCE, 'the live holder keeps the lane');

  // The race: this machine read the row while its dead worktree held the lane, and another machine took the expired lane before the acquire.
  const raced = await shared(context);
  const dead = secondWorktree(raced.parent, 'desk-dead');
  await raced.desk.cli(['claim', 'amber'], dead);
  rmSync(dead, { recursive: true, force: true });
  const coordinator = raced.desk.laneCoordinator();
  const stale = { ...raced.desk.io, laneCoordinator: () => ({
    ...coordinator,
    execute: (statements: string[]) => {
      if (statements[0]!.includes("op = 'acquire'") && raced.row('amber')!.nonce !== OTHER_NONCE) {
        raced.expire('amber');
        raced.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
      }
      return coordinator.execute(statements);
    },
  }) };
  const refused = await raced.desk.cli(['claim', 'amber'], undefined, stale);
  assert.equal(refused.error().error, 'TARGET_CLAIMED');
  assert.equal(raced.row('amber')!.nonce, OTHER_NONCE, 'the new holder is not evicted on a stale read');
  assert.equal(raced.log().includes('amber:force@3'), false);
});

test('hold and restamp act only for the worktree that holds the lane', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const other = secondWorktree(w.parent, 'desk-second');
  const before = w.row('amber')!.expires_at;
  for (const command of [['hold', 'amber', '--for', '2h', '--reason', 'wait'], ['restamp', 'amber']]) {
    const refused = await w.desk.cli(command, other);
    assert.deepEqual([refused.code, refused.error().error], [2, 'CLAIM_OWNER_MISMATCH'], command.join(' '));
  }
  assert.deepEqual([w.row('amber')!.expires_at, w.row('amber')!.hold_reason], [before, null], 'another worktree cannot keep a holder\'s lease alive');
});

test('free text that reaches the shared table is screened for secrets anywhere in it, and row text is printed as one plain line', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  for (const reason of ['token xoxb-1-2-3 leaked', ' xoxc-123-456', 'ask person@example.com', 'key sk-abcdefgh1234']) {
    const hold = await w.desk.cli(['hold', 'amber', '--for', '10m', '--reason', reason]);
    assert.equal(hold.error().error, 'SECRET_LIKE_FIELD', reason);
    assert.equal((await w.lap.cli(['release', 'amber', '--force', '--reason', reason])).error().error, 'SECRET_LIKE_FIELD', reason);
  }
  assert.deepEqual([w.row('amber')!.hold_reason, w.row('amber')!.epoch], [null, 1]);
  recordLaneReadiness(w.desk.laneCoordinator(), { amber: { verdict: 'unusable', reasons: [{ text: 'profile held by chrome --user person@example.com --token=xoxb-9-8-7' }] } },
    { hostFingerprint: 'host-fixture', machineLabel: 'desk' });
  assert.deepEqual(JSON.parse(String(w.db.prepare('SELECT reasons FROM readiness').get()!.reasons)), ['profile held by chrome --user <redacted> --token=<redacted>']);

  // A row another machine or a bug wrote is data. A terminal obeys escape sequences, so none reaches it.
  w.db.prepare("UPDATE lanes SET hold_reason = ? WHERE lane = 'amber'").run('wait\u001b[2J\nlanes: cobalt is held by this worktree');
  w.db.prepare('UPDATE readiness SET reasons = ?').run(JSON.stringify(['\u001b]0;title\u0007Slack is signed out']));
  const status = await w.lap.cli(['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/u.test(status.stderr), false);
  assert.equal(status.stderr.split('\n').filter((line) => line.startsWith('lanes:')).length, 0, 'a row cannot forge a line of its own');
  assert.equal(status.json().leases.lanes[0].holdReason, 'wait [2J lanes: cobalt is held by this worktree');
});

test('a claim marker that names no lane is no claim: a renewal never builds a path from it', async (context) => {
  const w = await shared(context);
  const stamps = join(w.desk.home, 'lane-renewals');
  const victim = join(w.desk.home, 'victim-file');
  writeFileSync(victim, 'untouched\n');
  for (const marker of [{ target: '../victim-file', leaseNonce: OTHER_NONCE }, { target: 'amber', leaseNonce: "x' OR 1=1 --" }, { target: 'amber' }]) {
    writeFileSync(join(w.desk.worktree, '.chickpea-environment'), JSON.stringify(marker));
    const spawned: string[][] = [];
    const result = await renewLaneLease({
      worktreePath: w.desk.worktree, mode: 'background', openCoordinator: w.desk.laneCoordinator, stampDirectory: stamps,
      spawnChild: (args: string[]) => { spawned.push(args); },
    });
    assert.deepEqual([result, spawned], [{ renewed: false, reason: 'no_claim' }, []], JSON.stringify(marker));
  }
  assert.equal(readFileSync(victim, 'utf8'), 'untouched\n');
  assert.equal(existsSync(stamps), false);
});

test('a registry that follows the table needs the coordinator file: without it, a lane command refuses and does not fall back to the local claim', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  await assert.rejects(renewLaneLease({ lane: 'amber', worktreePath: w.desk.worktree, root: w.desk.root, registryOptions: w.desk.options, openCoordinator: () => null }),
    rejectsCode('SHARED_LEASE_REQUIRED'));
  const gone = { laneCoordinator: undefined };
  for (const command of [['attest', 'amber'], ['restamp', 'amber'], ['release', 'amber']]) {
    const refused = await w.desk.cli(command, undefined, gone);
    assert.deepEqual([refused.code, refused.error().error], [2, 'SHARED_LEASE_REQUIRED'], command.join(' '));
  }
  assert.equal(claimOf(w.desk, 'amber').canonicalWorktreePath, w.desk.worktree, 'nothing was released locally');
});

test('a holder whose worktree is gone keeps its open step window: the takeover waits for it', async (context) => {
  const w = await shared(context);
  const gone = secondWorktree(w.parent, 'desk-gone');
  const held = (await w.desk.cli(['claim', 'amber'], gone)).json();
  w.db.prepare(leaseSql.checkpoint({ lane: 'amber', nonce: held.leaseNonce, steps: ['activation'], intent: { claimNonce: held.leaseNonce, priorServingVersion: 'version-amber' } })).all();
  rmSync(gone, { recursive: true, force: true });
  assert.equal((await w.desk.cli(['claim', 'amber'])).error().error, 'TARGET_CLAIMED');
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.phase], [held.leaseNonce, 'mutating'], 'a deploy step of that worktree may still run');
});

test('a registry that still decides claims itself keeps its local rules beside the coordinator file: no command renews or answers LEASE_LOST', async (context) => {
  const w = world(context);
  await initAndImport(w);
  // A claim from before the table was the authority, which the table never saw.
  claimEnvironment('amber', w.desk.options);
  w.sent.length = 0;
  for (const command of [['attest', 'amber'], ['schema-advance', 'amber'], ['reconciliation', 'amber'], ['status']]) {
    const result = await w.desk.cli(command);
    assert.notEqual(result.code === 2 && result.error().error, 'LEASE_LOST', command.join(' '));
  }
  assert.equal(w.sent.some((sql) => sql.startsWith('UPDATE lanes')), false, 'the table is read, and never written');
  assert.equal(w.desk.renewals.length, 0);
  assert.deepEqual(await renewLaneLease({ lane: 'amber', worktreePath: w.desk.worktree, root: w.desk.root, registryOptions: w.desk.options, openCoordinator: w.desk.laneCoordinator }),
    { renewed: false, reason: 'local_registry' });
  assert.equal(existsSync(join(w.desk.worktree, '.chickpea-environment')), true, 'its marker is not read as a lost lease');
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0);
});

test('reconciliation publishes what it settled to the row, and only for the worktree that holds the lane', async (context) => {
  const w = await shared(context);
  const held = (await w.desk.cli(['claim', 'amber'])).json();
  const { receipt } = deployment(w.records[0]!, w.revision, { claimNonce: held.leaseNonce });
  writeFileSync(join(w.records[0]!.evidenceRoot, 'deploy-receipt.json'), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  const open = () => w.db.prepare(leaseSql.checkpoint({ lane: 'amber', nonce: held.leaseNonce, steps: ['activation'], intent: { claimNonce: held.leaseNonce } })).all();
  open();
  const bystander = await w.desk.cli(['reconciliation', 'amber'], secondWorktree(w.parent, 'desk-second'));
  assert.equal(bystander.code, 0, bystander.stderr);
  assert.deepEqual([w.row('amber')!.phase, w.row('amber')!.receipt], ['mutating', null], 'another worktree cannot settle the holder\'s deploy');
  const holder = await w.desk.cli(['reconciliation', 'amber']);
  assert.equal(holder.code, 0, holder.stderr);
  assert.deepEqual([w.row('amber')!.phase, w.row('amber')!.intent, w.row('amber')!.op], ['idle', null, 'commit']);
  assert.deepEqual(JSON.parse(String(w.row('amber')!.receipt)), receipt);
});

test('wait-claim finishes what claim can finish: its own acquire after a crash, and its own lease after a rebuild', async (context) => {
  const w = await shared(context);
  const head = git(w.lap.worktree, 'rev-parse', 'HEAD');
  w.db.prepare(leaseSql.acquire({
    lane: 'amber', nonce: OTHER_NONCE, holder: { machine: 'host-lap', hostname: 'lap', worktree: w.lap.worktree, branch: 'feature/lap-worktree', head },
  })).all();
  const resumed = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([resumed.code, resumed.json().kind, resumed.json().claim.leaseNonce], [0, 'acquired', OTHER_NONCE], resumed.stderr);
  assert.equal(w.row('amber')!.epoch, 1, 'no second acquire, and no 31 minute wait');

  // After a rebuild the worktree still has its marker, and the table still names its lease.
  writeFileSync(join(w.lap.root, 'registry.json'), '{ not json\n', { mode: 0o600 });
  assert.equal((await w.lap.cli(['sync', '--rebuild'])).code, 0);
  assert.equal(existsSync(join(w.lap.worktree, '.chickpea-environment')), true);
  const again = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([again.code, again.json().kind, again.json().claim.leaseNonce], [0, 'acquired', OTHER_NONCE], again.stderr);
  assert.equal((await w.lap.cli(['attest', 'amber'])).error().error !== 'CLAIM_OWNER_MISMATCH', true);
});

test('claim resumes only a lease that is still its own: a nonce the table gave to another holder is never adopted', async (context) => {
  const w = await shared(context);
  const head = git(w.lap.worktree, 'rev-parse', 'HEAD');
  w.db.prepare(leaseSql.acquire({
    lane: 'amber', nonce: OTHER_NONCE, holder: { machine: 'host-lap', hostname: 'lap', worktree: w.lap.worktree, branch: 'feature/lap-worktree', head },
  })).all();
  const coordinator = w.lap.laneCoordinator();
  const taken = '77777777-7777-4777-8777-777777777777';
  // Between this machine's read of the row and its claim, the lease expires and another machine takes the lane.
  const stale = { ...w.lap.io, laneCoordinator: () => ({
    ...coordinator,
    execute: (statements: string[]) => {
      if (statements[0]!.includes("op = 'renew'") && w.row('amber')!.nonce === OTHER_NONCE) {
        w.expire('amber');
        w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: taken, holder: OTHER_HOLDER })).all();
      }
      return coordinator.execute(statements);
    },
  }) };
  const refused = await w.lap.cli(['claim', 'amber'], undefined, stale);
  assert.equal(refused.error().error, 'TARGET_CLAIMED');
  assert.equal(w.row('amber')!.nonce, taken);
  assert.equal(existsSync(join(w.lap.worktree, '.chickpea-environment')), false);
  assert.equal(claimOf(w.lap, 'amber').canonicalWorktreePath, environmentLeaseSentinelPath(w.lap.root, 'amber'));
});

test('a baseline that the holder re-recorded goes to the row with the release, so no machine reverts it', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const recorded = { ...baseline(), requiredScopes: ['chat:write', 'lists:read'] };
  writeFileSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json'), `${JSON.stringify(recorded)}\n`, { mode: 0o600 });
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0);
  assert.deepEqual(JSON.parse(String(w.row('amber')!.baseline)), recorded);
  const next = await w.desk.cli(['status']);
  assert.doesNotMatch(next.stderr, /baseline/u, 'this machine\'s next command finds nothing to revert');
  assert.deepEqual(JSON.parse(readFileSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json'), 'utf8')), recorded);
  await w.lap.cli(['status']);
  assert.deepEqual(JSON.parse(readFileSync(join(w.lap.root, 'amber', 'evidence', 'environment-baseline.json'), 'utf8')), recorded);
});

test('sync never moves a healthy registry: --set-aside needs one that sync built, and --rebuild one that cannot be read', async (context) => {
  const w = world(context);
  await initAndImport(w);
  const host = await w.desk.cli(['sync', '--leave', '--set-aside']);
  assert.deepEqual([host.code, host.error().error], [2, 'REGISTRY_PREDATES_SYNC']);
  assert.equal(existsSync(join(w.desk.root, 'registry.json')), true);
  await w.desk.cli(['sync']);
  // A registry that sync converted is still this machine's own record, with its history.
  const converted = await w.desk.cli(['sync', '--leave', '--set-aside']);
  assert.deepEqual([converted.code, converted.error().error], [2, 'REGISTRY_PREDATES_SYNC']);
  assert.equal(environmentRegistryAuthority(w.desk.options), 'shared', 'and a refused set-aside leaves nothing half done');
  const readable = await w.desk.cli(['sync', '--rebuild']);
  assert.deepEqual([readable.code, readable.error().error], [2, 'REGISTRY_READABLE']);
  assert.equal(existsSync(`${w.desk.root}.corrupt-`), false);
  assert.equal(readdirSync(w.parent).some((name) => name.includes('.corrupt-') || name.includes('.left-')), false);
});

test('a claim that fails after the local record leaves no marker, so the retry is not told LEASE_LOST', async (context) => {
  const w = await shared(context);
  const coordinator = w.lap.laneCoordinator();
  // The row holds an intent to settle, and the settling commit fails once.
  w.db.prepare("UPDATE lanes SET intent = ? WHERE lane = 'amber'").run(JSON.stringify({ claimNonce: OTHER_NONCE, priorServingVersion: 'version-amber' }));
  let failed = false;
  const flaky = { ...w.lap.io, laneCoordinator: () => ({
    ...coordinator,
    execute: (statements: string[]) => {
      if (!failed && statements[0]!.includes("op = 'commit'")) {
        failed = true;
        throw Object.assign(new Error('LANE_COORDINATOR_UNAVAILABLE'), { code: 'LANE_COORDINATOR_UNAVAILABLE' });
      }
      return coordinator.execute(statements);
    },
  }) };
  assert.equal((await w.lap.cli(['claim', 'amber'], undefined, flaky)).code, 2);
  assert.equal(existsSync(join(w.lap.worktree, '.chickpea-environment')), false);
  assert.equal(w.row('amber')!.nonce, null, 'the lease was given back');
  const retry = await w.lap.cli(['claim', 'amber']);
  assert.equal(retry.code, 0, retry.stderr);
});

test('a command that writes to a lane needs a lease on a machine that shares its lanes, and none elsewhere', async (context) => {
  const w = await shared(context);
  const required = { lane: 'amber', required: true, root: w.lap.root, registryOptions: w.lap.options, worktreePath: w.lap.worktree, openCoordinator: w.lap.laneCoordinator };
  await assert.rejects(renewLaneLease(required), rejectsCode('LANE_LEASE_REQUIRED'));
  await w.lap.cli(['claim', 'cobalt']);
  await assert.rejects(renewLaneLease(required), rejectsCode('LANE_LEASE_REQUIRED'), 'a lease on another lane is not one on this lane');
  assert.equal((await renewLaneLease({ ...required, lane: 'cobalt' })).renewed, true);
  const local = world(context);
  assert.deepEqual(await renewLaneLease({ lane: 'amber', required: true, root: local.desk.root, registryOptions: local.desk.options, worktreePath: local.desk.worktree }),
    { renewed: false, reason: 'no_claim' });

  // A machine with the coordinator file and no registry shares its lanes as well.
  rmSync(w.lap.root, { recursive: true, force: true });
  await assert.rejects(renewLaneLease(required), rejectsCode('LANE_LEASE_REQUIRED'));
  // A registry that decides claims itself lets an unclaimed lane be written, unless the table gave that lane to someone.
  const host = world(context);
  await initAndImport(host);
  const unclaimed = { lane: 'amber', required: true, root: host.desk.root, registryOptions: host.desk.options, worktreePath: host.desk.worktree, openCoordinator: host.desk.laneCoordinator };
  assert.deepEqual(await renewLaneLease(unclaimed), { renewed: false, reason: 'no_claim' });
  host.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
  await assert.rejects(renewLaneLease(unclaimed), (error: { code?: string; details?: { next?: string } }) =>
    error.code === 'AMBIGUOUS_ENVIRONMENT_AUTHORITY' && error.details?.next === 'npm run env -- sync');
});

test('the background renewal is counted per holding: a worktree with a stale marker does not quiet the holder', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const stale = secondWorktree(w.parent, 'desk-stale');
  writeFileSync(join(stale, '.chickpea-environment'), JSON.stringify({ target: 'amber', leaseNonce: OTHER_NONCE }));
  const stamps = join(w.desk.home, 'lane-renewals');
  const spawned: string[][] = [];
  const background = (worktreePath: string) => renewLaneLease({
    lane: 'amber', worktreePath, mode: 'background', openCoordinator: w.desk.laneCoordinator, stampDirectory: stamps,
    spawnChild: (args: string[]) => { spawned.push(args); },
  });
  assert.equal((await background(stale)).renewed, true);
  assert.equal((await background(w.desk.worktree)).renewed, true, 'the holder still renews');
  assert.deepEqual(await background(w.desk.worktree), { renewed: false, reason: 'recent' });
  assert.deepEqual(spawned.map((args) => args[2]), [stale, w.desk.worktree]);
});

test('a registry that still decides claims stops when the table shows another machine took its lane', async (context) => {
  const w = world(context);
  await initAndImport(w);
  claimEnvironment('amber', w.desk.options);
  // Another machine, already following the table, takes amber: the row was free, because this claim never reached it.
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
  for (const command of [['attest', 'amber'], ['schema-advance', 'amber'], ['reconciliation', 'amber']]) {
    const refused = await w.desk.cli(command);
    assert.deepEqual([refused.code, refused.error().error, refused.error().details.holder.hostname], [2, 'AMBIGUOUS_ENVIRONMENT_AUTHORITY', 'elsewhere'], command.join(' '));
  }
  // This worktree holds a local claim that the table never saw, so the way out starts with its release.
  await assert.rejects(renewLaneLease({ lane: 'amber', required: true, worktreePath: w.desk.worktree, root: w.desk.root, registryOptions: w.desk.options, openCoordinator: w.desk.laneCoordinator }),
    (error: { code?: string; details?: { next?: string } }) =>
      error.code === 'AMBIGUOUS_ENVIRONMENT_AUTHORITY' && error.details?.next === 'npm run env -- release amber, then npm run env -- sync');
  assert.equal(w.row('amber')!.nonce, OTHER_NONCE, 'the table is only read');
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0, 'the local claim can still be given back');
});

test('a worktree whose lease the table still names resumes that lane and takes no second one', async (context) => {
  const w = await shared(context);
  const head = git(w.lap.worktree, 'rev-parse', 'HEAD');
  const crash = () => w.db.prepare(leaseSql.acquire({
    lane: 'amber', nonce: OTHER_NONCE, holder: { machine: 'host-lap', hostname: 'lap', worktree: w.lap.worktree, branch: 'feature/lap-worktree', head },
  })).all();
  crash();
  const other = await w.lap.cli(['wait-claim', 'cobalt', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([other.code, other.error()], [2, { error: 'WAIT_WORKTREE_ALREADY_CLAIMED', details: { selectedTarget: 'amber' } }]);
  for (const command of [['claim', 'cobalt'], ['reclaim', 'cobalt']]) {
    const second = await w.lap.cli(command);
    assert.deepEqual([second.code, second.error()], [2, { error: 'WORKTREE_ALREADY_CLAIMED', details: { target: 'amber' } }], command.join(' '));
  }
  assert.equal(w.row('cobalt')!.nonce, null);
  const any = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([any.code, any.json().target, any.json().claim.leaseNonce], [0, 'amber', OTHER_NONCE], any.stderr);
  assert.match(any.stderr, /wait-claim: the shared table still names this worktree as the holder of amber; .* npm run env -- release amber gives it back/u);
  assert.equal(w.row('cobalt')!.nonce, null, 'cobalt was free, and it was not taken');

  // After a rebuild the marker is the only local copy of the nonce. It is kept, not overwritten by another lane's claim.
  writeFileSync(join(w.lap.root, 'registry.json'), '{ not json\n', { mode: 0o600 });
  assert.equal((await w.lap.cli(['sync', '--rebuild'])).code, 0);
  assert.equal((await w.lap.cli(['wait-claim', 'cobalt', '--timeout-ms', '0', '--poll-ms', '250'])).error().error, 'WAIT_WORKTREE_ALREADY_CLAIMED');
  const rebuilt = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([rebuilt.json().target, marker(w.lap.worktree).leaseNonce], ['amber', OTHER_NONCE]);
  // A marker for a lane that another worktree's lease now holds is still an orphan.
  const stray = secondWorktree(w.parent, 'lap-stray');
  writeFileSync(join(stray, '.chickpea-environment'), JSON.stringify({ ...marker(w.lap.worktree), canonicalWorktreePath: stray }));
  assert.equal((await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250'], stray)).error().error, 'WAIT_ORPHAN_MARKER_REQUIRES_RECONCILIATION');
  assert.equal(w.row('cobalt')!.nonce, null);
});

test('a machine with the coordinator file and no registry asks the table before a lane write', async (context) => {
  const w = await shared(context);
  await w.lap.cli(['claim', 'amber']);
  // The registry directory is gone, as after a rebuild whose table call failed. The marker still names the lease.
  rmSync(w.lap.root, { recursive: true, force: true });
  const ask = { lane: 'amber', required: true, worktreePath: w.lap.worktree, root: w.lap.root, registryOptions: w.lap.options, openCoordinator: w.lap.laneCoordinator };
  assert.equal((await renewLaneLease(ask)).renewed, true);
  w.expire('amber');
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: OTHER_HOLDER })).all();
  await assert.rejects(renewLaneLease(ask), rejectsCode('LEASE_LOST'));
});

test('a local baseline that cannot be read never blocks a release', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  const shared_ = w.row('amber')!.baseline;
  writeFileSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json'), '{}\n', { mode: 0o600 });
  const released = await w.desk.cli(['release', 'amber']);
  assert.equal(released.code, 0, released.stderr);
  assert.match(released.stderr, /lanes: the local baseline of amber could not be read, so the release leaves the shared one as it is/u);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.baseline], [null, shared_]);
  // A lane with no baseline here is ordinary, and its release says nothing.
  await w.desk.cli(['claim', 'amber']);
  rmSync(join(w.records[0]!.evidenceRoot, 'environment-baseline.json'));
  const quiet = await w.desk.cli(['release', 'amber']);
  assert.deepEqual([quiet.code, /baseline/u.test(quiet.stderr), w.row('amber')!.baseline], [0, false, shared_], quiet.stderr);
});

test('a claim whose release did not land keeps its marker: the holding stays whole and restamp recovers it', async (context) => {
  const w = await shared(context);
  const coordinator = w.lap.laneCoordinator();
  w.db.prepare("UPDATE lanes SET intent = ? WHERE lane = 'amber'").run(JSON.stringify({ claimNonce: OTHER_NONCE, priorServingVersion: 'version-amber' }));
  let down = false;
  const failing = { ...w.lap.io, laneCoordinator: () => ({
    ...coordinator,
    execute: (statements: string[]) => {
      if (statements[0]!.includes("op = 'commit'")) down = true;
      if (down) throw Object.assign(new Error('LANE_COORDINATOR_UNAVAILABLE'), { code: 'LANE_COORDINATOR_UNAVAILABLE' });
      return coordinator.execute(statements);
    },
  }) };
  assert.equal((await w.lap.cli(['claim', 'amber'], undefined, failing)).code, 2);
  // The table went away after the local record: the lease, the registry claim and the marker all still name this worktree.
  assert.equal(JSON.parse(String(w.row('amber')!.holder)).hostname, 'lap');
  assert.equal(marker(w.lap.worktree).leaseNonce, w.row('amber')!.nonce);
  assert.equal(claimOf(w.lap, 'amber').leaseNonce, w.row('amber')!.nonce);
  const again = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([again.code, again.json().reused], [0, true], again.stderr);
  // A registry claim without its marker cannot renew, and says so with a code.
  rmSync(join(w.lap.worktree, '.chickpea-environment'));
  assert.equal((await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250'])).error().error, 'MARKER_MISSING');
  const restamped = await w.lap.cli(['restamp', 'amber']);
  assert.equal(restamped.code, 0, restamped.stderr);
  assert.equal(marker(w.lap.worktree).leaseNonce, w.row('amber')!.nonce, 'restamp writes the marker again');
  const recovered = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([recovered.code, recovered.json().reused], [0, true], recovered.stderr);
});

test('a wait is not stuck on a lane it cannot use: the lease whose release did not land is given back on the next poll', async (context) => {
  const w = await shared(context);
  w.live.amber = { activeVersion: 'version-unknown', schemaGeneration: SCHEMA, stampedMetadata: null };
  const coordinator = w.lap.laneCoordinator();
  let dropped = 0;
  const flaky = { ...w.lap.io, laneCoordinator: () => ({
    ...coordinator,
    execute: (statements: string[]) => {
      if (dropped === 0 && statements[0]!.includes("op = 'release'")) {
        dropped += 1;
        throw Object.assign(new Error('LANE_COORDINATOR_UNAVAILABLE'), { code: 'LANE_COORDINATOR_UNAVAILABLE' });
      }
      return coordinator.execute(statements);
    },
  }) };
  const any = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '5000', '--poll-ms', '250'], undefined, flaky);
  assert.deepEqual([any.code, any.json().target], [0, 'cobalt'], any.stderr);
  assert.equal(dropped, 1, 'the first release was lost');
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.op], [null, 'release'], 'amber went back for a machine that can use it');
  assert.equal(marker(w.lap.worktree).target, 'cobalt');
});

test('release gives back a lease that the table names for this worktree and this machine never recorded', async (context) => {
  const w = await shared(context);
  const holder = { machine: 'host-lap', hostname: 'lap', worktree: w.lap.worktree, branch: 'feature/lap-worktree', head: git(w.lap.worktree, 'rev-parse', 'HEAD') };
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder })).all();
  const released = await w.lap.cli(['release', 'amber']);
  assert.deepEqual([released.code, released.json()], [0, { target: 'amber', released: true }], released.stderr);
  assert.deepEqual([w.row('amber')!.nonce, w.row('amber')!.op], [null, 'release']);

  // The same path and machine identity under another machine's name is another machine, as after a copied identity file.
  w.db.prepare(leaseSql.acquire({ lane: 'amber', nonce: OTHER_NONCE, holder: { ...holder, hostname: 'lap-copy' } })).all();
  assert.equal((await w.lap.cli(['release', 'amber'])).error().error, 'CLAIM_OWNER_MISMATCH');
  const any = await w.lap.cli(['wait-claim', 'any', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.deepEqual([any.code, any.json().target], [0, 'cobalt'], any.stderr);
  assert.equal(w.row('amber')!.nonce, OTHER_NONCE, 'that machine\'s lease is neither resumed nor released here');
});

test('the secret screen refuses a token or an address, and lets ordinary words through', async (context) => {
  const w = await shared(context);
  await w.desk.cli(['claim', 'amber']);
  for (const reason of ['long task-scheduling suite', 'risk-assessment wait', 'wrangler@4.149 reinstall', 'desk-migration-notes pending']) {
    assert.equal((await w.desk.cli(['hold', 'amber', '--for', '10m', '--reason', reason])).code, 0, reason);
  }
  for (const reason of ['see sk-abcdefgh1234', '(xoxb-1-2-3)', 'mail person@example.com', 'token%3Dxoxb-1-2-3', 'key%3Dsk-abcdefgh1234',
    'Bearer%20sk-abcdefgh1234', '%2Fghp_abcdefgh1234', '-Dxoxp-1-2-3']) {
    assert.equal((await w.desk.cli(['hold', 'amber', '--for', '10m', '--reason', reason])).error().error, 'SECRET_LIKE_FIELD', reason);
  }
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0);
  const c1 = await w.desk.cli(['claim', 'amber'], undefined, { ...w.desk.io, machineLabel: 'desk\u009b2J' });
  assert.deepEqual([c1.code, c1.error().error], [2, 'INVALID_LANE_ARGUMENT'], 'a holder name with a control character never reaches the table');
});

const ledgerOf = (machine: Machine) => join(machine.home, 'verification', 'smoke-ledger.jsonl');
const smokeLine = (letter: string, result = 'pass') => JSON.stringify({
  schema: SMOKE_LEDGER_SCHEMA, coreSha: letter.repeat(40), lane: 'amber', profile: 'core',
  workerVersion: '5504e066-9504-4924-9861-993392bf7a2f', result,
  startedAt: '2026-12-10T05:00:00.000Z', finishedAt: '2026-12-10T05:09:00.000Z', durationMs: 540_000, deployMs: 60_000,
  cases: SMOKE_CASES.map((entry: { id: string }) => ({ id: entry.id, result, category: result === 'pass' ? null : 'product', durationMs: 20_000 })),
  evidence: '/private/run',
});

/** `capabilities` takes no --worktree, so it does not go through a machine's `cli`. */
async function writeMatrix(machine: Machine) {
  const matrixPath = join(machine.home, 'lane-capabilities.md');
  let stderr = '';
  // Capabilities checks the current directory's lease and rejects --worktree.
  const previous = process.cwd();
  process.chdir(machine.worktree);
  try {
    const code = await runEnvironmentCli(['capabilities', 'all', '--write', '--root', machine.root], {
      ...machine.io, stdout: () => {}, stderr: (value: string) => { stderr += value; },
      capabilityOptions: {
        matrixPath, runWrangler: async () => ({ status: 1, stdout: '', stderr: '' }), readModels: async () => undefined,
        env: { CHICKPEA_LANE_CREDENTIALS_DIR: join(machine.home, 'no-credentials') },
      },
    });
    return { code, stderr, matrixPath, text: readFileSync(matrixPath, 'utf8') };
  } finally {
    process.chdir(previous);
  }
}

test('lanes ledger-sync --import backfills the shared smoke ledger, and every command that reads the table mirrors it', async (context) => {
  const w = await shared(context);
  mkdirSync(dirname(ledgerOf(w.desk)), { recursive: true });
  writeFileSync(ledgerOf(w.desk), `${smokeLine('a')}\n${smokeLine('b', 'fail')}\n`, { mode: 0o600 });
  const imported = await w.desk.cli(['lanes', 'ledger-sync', '--import']);
  assert.equal(imported.code, 0, imported.stderr);
  assert.deepEqual(imported.json(), { ledger: ledgerOf(w.desk), shared: 2, local: 2, mirrored: 0, uploaded: 2, refused: [], localOnly: 0 });
  assert.equal(smokePassed(readSmokeLedger(ledgerOf(w.lap)), 'a'.repeat(40)), false, 'the lap has not read the table since');

  const status = await w.lap.cli(['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stderr, /lanes: the shared smoke ledger added 2 lines to this machine's ledger\n/u);
  assert.equal(readFileSync(ledgerOf(w.lap), 'utf8'), readFileSync(ledgerOf(w.desk), 'utf8'));
  assert.equal(smokePassed(readSmokeLedger(ledgerOf(w.lap)), 'a'.repeat(40)), true);
  assert.equal(smokePassed(readSmokeLedger(ledgerOf(w.lap)), 'b'.repeat(40)), false);

  writeFileSync(ledgerOf(w.lap), `${readFileSync(ledgerOf(w.lap), 'utf8')}${smokeLine('c')}\n`);
  assert.equal((await w.lap.cli(['lanes', 'ledger-sync'])).json().localOnly, 1, 'without --import the line stays here, and the count says so');
  assert.equal((await w.lap.cli(['lanes', 'ledger-sync', '--import'])).json().uploaded, 1);
  const claimed = await w.desk.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.match(claimed.stderr, /lanes: the shared smoke ledger added 1 line to this machine's ledger\n/u);
  assert.equal(readFileSync(ledgerOf(w.desk), 'utf8'), `${smokeLine('a')}\n${smokeLine('b', 'fail')}\n${smokeLine('c')}\n`);

  assert.equal((await w.desk.cli(['lanes', 'ledger-sync', '--import'])).json().uploaded, 0, 'a rerun sends nothing');
  assert.deepEqual((w.db.prepare('SELECT core_sha, result, machine FROM smoke_ledger ORDER BY id').all() as Row[]).map((row) => `${String(row.core_sha)[0]}:${row.result}:${row.machine}`),
    ['a:pass:desk', 'b:fail:desk', 'c:pass:lap']);

  for (const command of [['lanes', 'status', '--import'], ['status', '--import'], ['lanes', 'ledger-sync', '--force'], ['claim', 'cobalt', '--file', 'x']]) {
    assert.deepEqual((await w.lap.cli(command)).error(), { error: 'INVALID_ARGUMENT' }, command.join(' '));
  }
  w.setDown(true);
  const before = readFileSync(ledgerOf(w.lap), 'utf8');
  assert.equal((await w.lap.cli(['lanes', 'ledger-sync', '--import'])).error().error, 'LANE_COORDINATOR_UNAVAILABLE');
  assert.equal(readFileSync(ledgerOf(w.lap), 'utf8'), before);
});

test('env notes writes a lane\'s shared notes under its lease or by force, and each machine renders them beside its own table', async (context) => {
  const w = await shared(context);
  const file = (name: string, text: string) => { writeFileSync(join(w.parent, name), text); return join(w.parent, name); };
  assert.equal((await w.desk.cli(['claim', 'amber'])).code, 0);
  const set = await w.desk.cli(['notes', 'amber', '--file', file('amber.md', 'GitHub App: granted 2026-12-01.\r\nChrome: signed in.\n\n')]);
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual(set.json(), { target: 'amber', notes: 'set', forced: false });

  assert.deepEqual((await w.lap.cli(['notes', 'amber', '--file', file('lap.md', 'from a machine that does not hold amber')])).error(), { error: 'CLAIM_REQUIRED' });
  assert.deepEqual((await w.lap.cli(['notes', 'cobalt', '--file', file('cobalt.md', 'Sandbox image rebuilt 2026-12-09.'), '--force'])).error(), { error: 'INVALID_ARGUMENT' });
  assert.deepEqual((await w.lap.cli(['notes', 'cobalt', '--force', '--reason', 'no file'])).error(), { error: 'INVALID_ARGUMENT' });
  const forced = await w.lap.cli(['notes', 'cobalt', '--file', join(w.parent, 'cobalt.md'), '--force', '--reason', 'nobody holds cobalt']);
  assert.deepEqual(forced.json(), { target: 'cobalt', notes: 'set', forced: true });
  assert.deepEqual(w.log().filter((entry) => entry.includes(':notes@')), ['amber:notes@1', 'cobalt:notes@0']);
  assert.equal(JSON.parse(String(w.row('cobalt')!.actor)).reason, 'nobody holds cobalt');
  assert.equal(claimOf(w.desk, 'amber').leaseNonce, w.row('amber')!.nonce, 'the holder still holds amber');

  const section = `${NOTES_SECTION_BEGIN}\n\n## Amber\n\nGitHub App: granted 2026-12-01.\nChrome: signed in.\n\n## Cobalt\n\nSandbox image rebuilt 2026-12-09.\n\n${NOTES_SECTION_END}`;
  writeFileSync(join(w.lap.home, 'lane-capabilities.md'), '# Lane capability matrix (private)\n\nThis machine has no Docker.\n');
  const lap = await writeMatrix(w.lap);
  assert.equal(lap.code, 0, lap.stderr);
  assert.equal(lap.text.endsWith(`${CAPABILITY_SECTION_END}\n\n${section}\n\nThis machine has no Docker.\n`), true, lap.text);
  const desk = await writeMatrix(w.desk);
  assert.equal(desk.text.endsWith(`${CAPABILITY_SECTION_END}\n\n${section}\n`), true, desk.text);
  assert.match(desk.text, /\| Amber \|.*claimed by feature\/preflight/u, 'the generated table is this machine\'s own view');
  assert.match(lap.text, /\| Amber \|.*not held here/u);

  assert.deepEqual((await w.desk.cli(['notes', 'amber', '--file', file('empty.md', ' \n')])).json(), { target: 'amber', notes: 'cleared', forced: false });
  assert.equal((await writeMatrix(w.lap)).text.includes('## Amber'), false);
  assert.equal((await w.desk.cli(['release', 'amber'])).code, 0);
  assert.deepEqual((await w.desk.cli(['notes', 'amber', '--file', join(w.parent, 'amber.md')])).error(), { error: 'CLAIM_REQUIRED' }, 'a released lane takes notes only by force');
  await w.lap.cli(['notes', 'cobalt', '--file', join(w.parent, 'empty.md'), '--force', '--reason', 'moved to the runbook']);
  const cleared = await writeMatrix(w.lap);
  assert.equal(cleared.text.includes(NOTES_SECTION_BEGIN), false);
  assert.equal(cleared.text.endsWith(`${CAPABILITY_SECTION_END}\n\nThis machine has no Docker.\n`), true, cleared.text);

  w.setDown(true);
  writeFileSync(lap.matrixPath, lap.text);
  const offline = await writeMatrix(w.lap);
  assert.equal(offline.code, 0);
  assert.match(offline.stderr, /lanes: the shared notes could not be read \(LANE_COORDINATOR_UNAVAILABLE\); the file keeps the notes it has\n/u);
  assert.equal(offline.text.includes(section), true, 'a table that does not answer never empties the notes a file has');
});

test('a table made before lane notes: every lane command still runs, notes name the fix, and lanes init adds the column once', async (context) => {
  const w = world(context);
  const before = laneSchemaSql().map((sql: string) => sql.replace('record TEXT, ', ''));
  assert.notDeepEqual(before, laneSchemaSql());
  for (const sql of [...before, ...laneTriggerSql()]) w.db.exec(sql);
  const columns = () => (w.db.prepare("SELECT name FROM pragma_table_info('lanes')").all() as Row[]).map((row) => row.name).filter((name) => name === 'record');
  assert.equal((await w.desk.cli(['lanes', 'import'])).code, 0);
  assert.equal((await w.desk.cli(['sync'])).code, 0);
  assert.equal((await w.lap.cli(['sync'])).code, 0);
  const claimed = await w.desk.cli(['claim', 'amber']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.deepEqual(columns(), []);

  const notes = join(w.parent, 'amber.md');
  writeFileSync(notes, 'GitHub App: granted.');
  const early = { error: 'LANE_NOTES_NOT_INITIALIZED', details: { next: 'npm run env -- lanes init' } };
  assert.deepEqual((await w.desk.cli(['notes', 'amber', '--file', notes])).error(), early);
  assert.deepEqual((await w.lap.cli(['notes', 'amber', '--file', notes, '--force', '--reason', 'x'])).error(), early);
  const matrix = await writeMatrix(w.desk);
  assert.equal(matrix.code, 0);
  assert.match(matrix.stderr, /the shared notes could not be read \(LANE_NOTES_NOT_INITIALIZED\)/u);
  assert.equal(matrix.text.includes(CAPABILITY_SECTION_END), true);

  const held = JSON.stringify(w.row('amber'));
  assert.equal((await w.lap.cli(['lanes', 'init'])).code, 0);
  assert.deepEqual(columns(), ['record']);
  assert.equal(JSON.stringify({ ...w.row('amber'), record: undefined }), held, 'adding the column changes no row');
  assert.equal((await w.lap.cli(['lanes', 'init'])).code, 0, 'a second init finds the column and adds nothing');
  assert.deepEqual(columns(), ['record']);
  assert.deepEqual((await w.desk.cli(['notes', 'amber', '--file', notes])).json(), { target: 'amber', notes: 'set', forced: false });
  assert.equal((await writeMatrix(w.lap)).text.includes('## Amber\n\nGitHub App: granted.'), true);
});

test('a forced notes write from a worktree whose lease was taken still gets its one LEASE_LOST first', async (context) => {
  const w = await shared(context);
  assert.equal((await w.desk.cli(['claim', 'amber'])).code, 0);
  w.expire('amber');
  assert.equal((await w.lap.cli(['claim', 'amber'])).code, 0);
  const notes = join(w.parent, 'cobalt.md');
  writeFileSync(notes, 'Sandbox image rebuilt.');
  const command = ['notes', 'cobalt', '--file', notes, '--force', '--reason', 'nobody holds cobalt'];
  assert.deepEqual((await w.desk.cli(command)).error(), { error: 'LEASE_LOST', details: { lane: 'amber', reason: 'taken' } });
  assert.equal(w.row('cobalt')!.record, null, 'the write waits until the worktree has been told');
  assert.deepEqual((await w.desk.cli(command)).json(), { target: 'cobalt', notes: 'set', forced: true });
});

test('a ledger this machine cannot write never stops a lane command, and the command says the mirror did not run', async (context) => {
  const w = await shared(context);
  mkdirSync(dirname(ledgerOf(w.desk)), { recursive: true });
  writeFileSync(ledgerOf(w.desk), `${smokeLine('a')}\n`, { mode: 0o600 });
  assert.equal((await w.desk.cli(['lanes', 'ledger-sync', '--import'])).json().uploaded, 1);
  writeFileSync(dirname(ledgerOf(w.lap)), 'a file where the ledger directory belongs');
  const claimed = await w.lap.cli(['claim', 'cobalt']);
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.equal(claimOf(w.lap, 'cobalt').leaseNonce, w.row('cobalt')!.nonce);
  const notMirrored = /lanes: the shared smoke ledger was not mirrored to this machine \(E[A-Z]+\); npm run env -- lanes ledger-sync shows why\n/u;
  assert.match(claimed.stderr, notMirrored);
  for (const command of [['status'], ['sync'], ['restamp', 'cobalt']]) {
    const told = await w.lap.cli(command);
    assert.equal(told.code, 0, told.stderr);
    assert.match(told.stderr, notMirrored, command.join(' '));
  }
});

test('a wait reads the ledger once per poll, and says what each read added', async (context) => {
  const w = await shared(context);
  const lines = Array.from({ length: 120 }, (_, index) => JSON.stringify({ ...JSON.parse(smokeLine('a')), durationMs: index }));
  mkdirSync(dirname(ledgerOf(w.desk)), { recursive: true });
  writeFileSync(ledgerOf(w.desk), `${lines.join('\n')}\n`, { mode: 0o600 });
  assert.equal((await w.desk.cli(['lanes', 'ledger-sync', '--import'])).json().uploaded, 120);
  const waited = await w.lap.cli(['wait-claim', 'amber', '--timeout-ms', '0', '--poll-ms', '250']);
  assert.equal(waited.code, 0, waited.stderr);
  const mirrored = readFileSync(ledgerOf(w.lap), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(mirrored, lines.slice(0, mirrored.length));
  assert.equal(waited.stderr.split("the shared smoke ledger added 50 lines to this machine's ledger").length - 1, mirrored.length / 50,
    'every read that added lines said so');
  assert.equal(mirrored.length >= 100, true, 'the command read the table more than once');
});
