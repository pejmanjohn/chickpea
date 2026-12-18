import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { adoptEnvironmentLease, projectEnvironmentLeases, readEnvironmentRegistry, stableEnvironmentJson } from '../scripts/lib/environment-registry.mjs';
import {
  WINDOW_MARGIN_MS,
  createStepWindow,
  deployIntentSummary,
  describeLeaseFailure,
  laneHoldUntil,
  openLaneDeployWindow,
  requireLaneLease,
  runPinnedDeployInWindow,
  // @ts-expect-error Executable JavaScript modules intentionally have no declarations.
} from '../scripts/lib/lane-deploy-window.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { importLaneSql, laneSchemaSql, laneTriggerSql, leaseCall, leaseSql } from '../scripts/lib/lane-lease.mjs';
import { baseline, fixture } from './environment-preflight.fixture.ts';

type Row = Record<string, unknown>;

const NONCE = '11111111-1111-4111-8111-111111111111';
const OTHER_NONCE = '22222222-2222-4222-8222-222222222222';
const HOLDER = { machine: 'host-fixture', hostname: 'desk', worktree: '/work/a', branch: 'fix/routing', head: 'abc1234' };
const OTHER = { machine: 'host-lap', hostname: 'lap', worktree: '/work/b', branch: 'main', head: 'def5678' };
const lostLease = (error: { code?: string }) => error.code === 'LEASE_LOST';

function clocks() {
  const at = { wall: 1_000_000, monotonic: 5_000 };
  return { at, wallNow: () => at.wall, monotonicNow: () => at.monotonic, sentAt: { ...at } };
}

function sleeper() {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
}

function exited(child: ReturnType<typeof spawn>) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('the window kills its children when it ends, on whichever clock ran further, and ends once', async () => {
  for (const moved of ['wall', 'monotonic'] as const) {
    const c = clocks();
    let ends = 0;
    const window = createStepWindow({ grantedMs: 60_000, ...c, tickMs: 10, onEnd: () => { ends += 1; } });
    const child = window.watch(sleeper());
    const gone = exited(child);
    assert.equal(window.remainingMs(), 60_000 - WINDOW_MARGIN_MS);
    c.at[moved] += 44_999;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual([window.ended(), window.living(), ends], [false, 1, 0], `${moved}: one millisecond before the margin`);
    c.at[moved] += 1;
    assert.deepEqual(await gone, { code: null, signal: 'SIGKILL' }, moved);
    assert.deepEqual([window.ended(), window.living(), ends], [true, 0, 1], moved);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(ends, 1, 'the window ends once');
    const late = await window.spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    assert.deepEqual([late.status, late.error instanceof Error], [null, true], 'nothing starts after the window');
    const stray = sleeper();
    const strayGone = exited(stray);
    window.watch(stray);
    assert.deepEqual(await strayGone, { code: null, signal: 'SIGKILL' }, 'a child handed over late is killed at once');
  }
});

test('the window kills the whole process tree: a wrapper, the launcher it started, and the process that does the work', async (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-window-tree-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const pids = join(directory, 'pids');
  // wrapper -> launcher -> worker, as an older checkout's wrapper starts Wrangler's bin, which starts the CLI.
  const worker = `require('node:fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`;
  const launcher = `require('node:fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const wrapper = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(launcher)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const c = clocks();
  const window = createStepWindow({ grantedMs: 60_000, ...c, tickMs: 10 });
  const child = window.watch(spawn(process.execPath, ['-e', wrapper], { stdio: 'ignore' }));
  const gone = exited(child);
  const started = Date.now();
  let tree: number[] = [];
  while (tree.length < 2 && Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try { tree = readFileSync(pids, 'utf8').trim().split('\n').map(Number); } catch { /* not written yet */ }
  }
  assert.equal(tree.length, 2, 'the launcher and the worker are running');
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.deepEqual(tree.map(alive), [true, true]);
  c.at.wall += 60_000;
  assert.deepEqual(await gone, { code: null, signal: 'SIGKILL' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(tree.map(alive), [false, false], 'no descendant outlives the window to finish an upload');
});

test('a child inside the window runs to its own end, and a closed window kills nothing', async () => {
  const c = clocks();
  let ends = 0;
  const window = createStepWindow({ grantedMs: 60_000, ...c, tickMs: 10, onEnd: () => { ends += 1; } });
  assert.deepEqual(await window.spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: 'ignore' }), { status: 3, signal: null });
  assert.equal((await window.spawn('/nonexistent/binary', [], { stdio: 'ignore' })).error instanceof Error, true);
  const child = window.watch(sleeper());
  window.close();
  c.at.wall += 120_000;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual([window.ended(), window.living(), ends], [false, 1, 0], 'a window closed by a commit never ends');
  child.kill('SIGKILL');
  await exited(child);
});

function leased(context: { after: (fn: () => void) => void }) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-window-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  const coordinator = { execute: (statements: string[]) => statements.map((sql) => db.prepare(sql).all().map((row) => ({ ...row }))) };
  coordinator.execute([...laneSchemaSql(), ...laneTriggerSql()]);
  coordinator.execute([importLaneSql({ lane: 'amber', registration: { target: 'amber' }, actor: { machine: 'host-fixture', hostname: 'desk' } })]);
  assert.equal(leaseCall(coordinator.execute, 'acquire', { lane: 'amber', nonce: NONCE, holder: HOLDER }).ok, true);
  writeFileSync(join(directory, '.chickpea-environment'), JSON.stringify({ target: 'amber', leaseNonce: NONCE }));
  // Two registries, by what the gate asks of them: one that follows the table, and one that still decides claims itself.
  const registryRoot = join(directory, 'registry');
  const hostRoot = join(directory, 'host-registry');
  for (const root of [registryRoot, hostRoot]) {
    mkdirSync(root);
    writeFileSync(join(root, 'registry.json'), '{}\n');
  }
  writeFileSync(join(registryRoot, 'lease-projection.json'), '{}\n');
  const row = () => db.prepare("SELECT * FROM lanes WHERE lane = 'amber'").get() as Row;
  const takeOver = () => {
    db.exec("UPDATE lanes SET expires_at = unixepoch() - 3600 WHERE lane = 'amber'");
    assert.equal(leaseCall(coordinator.execute, 'acquire', { lane: 'amber', nonce: OTHER_NONCE, holder: OTHER }).ok, true);
  };
  const input = { target: 'amber', worktreePath: directory, openCoordinator: () => coordinator, registryRoot };
  return { directory, db, coordinator, row, takeOver, input, hostRoot };
}

test('the guarded deploy refuses without a live shared lease, and runs as before on a machine without the coordinator file', (context) => {
  const w = leased(context);
  assert.equal(requireLaneLease({ ...w.input, registryRoot: w.hostRoot }), false, 'a registry that still decides claims itself: the local claim decides');
  assert.equal(w.row().op, 'acquire', 'and the table is only read');
  assert.equal(requireLaneLease({ ...w.input, registryRoot: join(w.directory, 'no-registry'), openCoordinator: () => null }), false, 'no coordinator file and no registry: as before shared leases');
  assert.throws(() => requireLaneLease({ ...w.input, openCoordinator: () => null }), (error: { code?: string }) => error.code === 'SHARED_LEASE_REQUIRED',
    'a registry that follows the table never falls back to the local claim');
  assert.equal(requireLaneLease(w.input), true);
  assert.equal(w.row().op, 'renew', 'the deploy renews before it builds');
  const unclaimed = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-window-unclaimed-')));
  context.after(() => rmSync(unclaimed, { recursive: true, force: true }));
  assert.throws(() => requireLaneLease({ ...w.input, worktreePath: unclaimed }), (error: { code?: string }) => error.code === 'LANE_LEASE_REQUIRED');
  assert.throws(() => requireLaneLease({ ...w.input, target: 'cobalt' }), (error: { code?: string }) => error.code === 'LANE_LEASE_REQUIRED',
    'a claim on another lane is no lease on this one');
  w.db.exec("UPDATE lanes SET progress_at = unixepoch() - 5 * 3600, expires_at = unixepoch() - 3600 WHERE lane = 'amber'");
  assert.throws(() => requireLaneLease(w.input), (error: { code?: string; details?: Row }) => error.code === 'LEASE_LOST' && error.details?.reason === 'expired');
  w.takeOver();
  assert.throws(() => requireLaneLease(w.input), (error: { code?: string; details?: Row }) => error.code === 'LEASE_LOST' && error.details?.reason === 'taken');
  assert.equal(w.row().nonce, OTHER_NONCE);
  assert.match(describeLeaseFailure({ code: 'LEASE_LOST', details: { lane: 'amber', reason: 'taken' } }), /^LEASE_LOST: .*amber.*clean up nothing/u);
  assert.match(describeLeaseFailure({ code: 'LEASE_LOST', details: { lane: 'amber', reason: 'expired' } }), /restamp amber makes it live again/u);
  assert.match(describeLeaseFailure({ code: 'SHARED_LEASE_REQUIRED' }), /lane-coordinator\.json is missing/u);
  assert.match(describeLeaseFailure({ code: 'LANE_LEASE_REQUIRED', details: { lane: 'amber' } }), /wait-claim amber/u);
  assert.match(describeLeaseFailure({
    code: 'AMBIGUOUS_ENVIRONMENT_AUTHORITY',
    details: { lane: 'amber', holder: { hostname: 'elsewhere', worktree: '/work/elsewhere' }, next: 'npm run env -- release amber, then npm run env -- sync' },
  }), /elsewhere \/work\/elsewhere holds amber\. .*Then run npm run env -- release amber, then npm run env -- sync\. .*release --force/u);
});

test('companion windows cannot replace or settle a pending main intent or shorten a longer hold', context => {
  const w = leased(context);
  w.db.exec(`UPDATE lanes SET expires_at = unixepoch() + 7200, intent = '{"main":true}'`);
  const end = Number(w.row().expires_at) * 1000;
  assert.equal(laneHoldUntil(w.input), end);
  assert.equal(w.row().op, 'acquire');
  for (const action of ['abort', 'commit']) {
    const window = openLaneDeployWindow({ ...w.input, intent: {}, preserveIntent: true });
    assert.equal(w.row().intent, '{"main":true}');
    window[action](null);
    assert.deepEqual([w.row().intent, w.row().phase, laneHoldUntil(w.input)], ['{"main":true}', 'idle', end]);
  }
  w.takeOver();
  assert.throws(() => laneHoldUntil(w.input), lostLease);
});

test('one checkpoint before the first mutation opens a window over the whole mutating phase', (context) => {
  const w = leased(context);
  const c = clocks();
  const { wallNow, monotonicNow } = c;
  const window = openLaneDeployWindow({ ...w.input, wallNow, monotonicNow, tickMs: 10, intent: { claimNonce: NONCE, priorServingVersion: 'version-one' } });
  context.after(() => window.close());
  const row = w.row();
  assert.deepEqual([row.phase, row.op, JSON.parse(String(row.intent))], ['mutating', 'checkpoint', { claimNonce: NONCE, priorServingVersion: 'version-one' }]);
  const granted = Number(row.expires_at) - Number(row.updated_at);
  assert.equal(Math.round(granted), 600 + 300 + 900, 'D1 migrations, egress and activation');
  assert.equal(Math.round(window.remainingMs() / 1_000), 1800 - 15, 'what the server granted, less the margin');
  c.at.monotonic += 1_000_000;
  assert.equal(Math.round(window.remainingMs() / 1_000), 1800 - 15 - 1000, 'counted from when the checkpoint was sent');
  w.db.exec("UPDATE meta SET value = 60 WHERE key = 'window_activation_s'");
  const second = leased(context);
  second.db.exec("UPDATE meta SET value = 60 WHERE key = 'window_activation_s'");
  // The checkpoint request itself takes 7 seconds here, and they count against the window.
  const slow = clocks();
  const shorter = openLaneDeployWindow({
    ...second.input, wallNow: slow.wallNow, monotonicNow: slow.monotonicNow, intent: {},
    openCoordinator: () => ({
      execute: (statements: string[]) => {
        if (statements[0]!.includes("op = 'checkpoint'")) slow.at.wall += 7_000;
        return second.coordinator.execute(statements);
      },
    }),
  });
  context.after(() => shorter.close());
  assert.equal(Math.round(shorter.remainingMs() / 1_000), 600 + 300 + 60 - 15 - 7, 'the window, though the lease itself runs for 30 minutes');
});

test('a holder that lost its lease gets LEASE_LOST at the checkpoint, before anything is mutated', (context) => {
  const w = leased(context);
  w.takeOver();
  const before = JSON.stringify(w.row());
  assert.throws(() => openLaneDeployWindow({ ...w.input, intent: {} }), lostLease);
  assert.equal(JSON.stringify(w.row()), before, 'the new holder\'s row is untouched');
  const host = leased(context);
  assert.equal(openLaneDeployWindow({ ...host.input, registryRoot: host.hostRoot, intent: {} }), null, 'a registry that decides claims itself has no window');
  // That registry still stops when the table shows another machine took the lane through it.
  host.takeOver();
  const ambiguous = (error: { code?: string; details?: Row }) => error.code === 'AMBIGUOUS_ENVIRONMENT_AUTHORITY' && (error.details?.holder as Row).hostname === 'lap';
  assert.throws(() => requireLaneLease({ ...host.input, registryRoot: host.hostRoot }), ambiguous);
  assert.throws(() => openLaneDeployWindow({ ...host.input, registryRoot: host.hostRoot, intent: {} }), ambiguous);
  // With no registry beside the coordinator file, a marker can only be a lease, so the table is asked.
  assert.throws(() => requireLaneLease({ ...host.input, registryRoot: join(host.directory, 'no-registry') }), lostLease);
});

test('a lease taken between the renewal and the checkpoint stops the deploy with LEASE_LOST', (context) => {
  const w = leased(context);
  const taken = {
    execute: (statements: string[]) => {
      const rows = w.coordinator.execute(statements);
      if (statements[0]!.includes("op = 'renew'")) {
        w.db.prepare(leaseSql.force({ lane: 'amber', actor: { machine: 'host-lap', hostname: 'lap' } })).all();
      }
      return rows;
    },
  };
  assert.throws(() => openLaneDeployWindow({ ...w.input, openCoordinator: () => taken, intent: {} }), lostLease);
  assert.deepEqual([w.row().phase, w.row().nonce], ['idle', null]);
});

test('a lease that expired during a long build and that nobody took is renewed, then checkpointed', (context) => {
  const w = leased(context);
  w.db.exec("UPDATE lanes SET expires_at = unixepoch() - 600 WHERE lane = 'amber'");
  const window = openLaneDeployWindow({ ...w.input, intent: {} });
  context.after(() => window.close());
  assert.deepEqual([w.row().phase, w.row().epoch], ['mutating', 1]);
});

test('commit stores the receipt in the row and returns the lane to idle; after the window it refuses', (context) => {
  const w = leased(context);
  const c = clocks();
  const window = openLaneDeployWindow({ ...w.input, wallNow: c.wallNow, monotonicNow: c.monotonicNow, tickMs: 10, intent: { claimNonce: NONCE } });
  window.commit({ activeVersion: 'version-two' });
  assert.deepEqual([w.row().phase, w.row().intent, w.row().receipt, w.row().op], ['idle', null, JSON.stringify({ activeVersion: 'version-two' }), 'commit']);
  assert.equal(window.abort(), false, 'a committed window has nothing to abort');

  const late = leased(context);
  const lateClocks = clocks();
  const ended = openLaneDeployWindow({ ...late.input, wallNow: lateClocks.wallNow, monotonicNow: lateClocks.monotonicNow, tickMs: 10, intent: { claimNonce: NONCE } });
  lateClocks.at.wall += 1_800_000;
  assert.throws(() => ended.commit({ activeVersion: 'version-two' }), lostLease, 'a deploy that outran its window commits nothing');
  assert.deepEqual([late.row().phase, late.row().receipt], ['mutating', null]);

  const taken = leased(context);
  const lost = openLaneDeployWindow({ ...taken.input, intent: { claimNonce: NONCE } });
  context.after(() => lost.close());
  taken.db.prepare(leaseSql.force({ lane: 'amber', actor: { machine: 'host-lap', hostname: 'lap' }, evenIfMutating: true })).all();
  assert.throws(() => lost.commit({ activeVersion: 'version-two' }), lostLease);
});

test('abort closes the window once every step has exited, and leaves it open while one may still run', async (context) => {
  const w = leased(context);
  const window = openLaneDeployWindow({ ...w.input, tickMs: 10, intent: { claimNonce: NONCE } });
  const child = window.watch(sleeper());
  assert.equal(window.abort(), false);
  assert.equal(w.row().phase, 'mutating', 'a step may still be running, so the window still blocks a takeover');
  child.kill('SIGKILL');
  await exited(child);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.abort(), true);
  assert.deepEqual([w.row().phase, w.row().op, JSON.parse(String(w.row().intent))], ['idle', 'abort', { claimNonce: NONCE }]);
  assert.equal(window.abort(), false, 'once');
});

test('the intent summary carries what the next holder needs to rebuild a receipt, and nothing secret-like', () => {
  const preflight = {
    deploymentMetadata: { claimNonce: NONCE, sourceRevision: 'abc1234', schemaGeneration: 'd1:0003_reviewed;do:v9' },
    registration: { servingVersion: 'version-one', schemaGeneration: 'd1:0002_mcp_oauth;do:v9' },
    localContract: { installContractDigest: `sha256:${'a'.repeat(64)}`, setupFlowDigest: `sha256:${'c'.repeat(64)}` },
    setupFlow: { proven: false },
  };
  assert.deepEqual(deployIntentSummary(preflight), {
    claimNonce: NONCE, sourceRevision: 'abc1234', schemaGeneration: 'd1:0003_reviewed;do:v9',
    priorServingVersion: 'version-one', priorSchemaGeneration: 'd1:0002_mcp_oauth;do:v9', setupFlowUnprovenSince: 'abc1234',
    installContractDigest: `sha256:${'a'.repeat(64)}`, setupFlowDigest: `sha256:${'c'.repeat(64)}`,
  });
  assert.equal(deployIntentSummary({ ...preflight, setupFlow: { proven: true }, localContract: {} }).setupFlowUnprovenSince, null);
  assert.doesNotThrow(() => leaseSql.checkpoint({ lane: 'amber', nonce: NONCE, steps: ['activation'], intent: deployIntentSummary(preflight) }));
});

function pinned(context: { after: (fn: () => void) => void }) {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  const coordinator = { execute: (statements: string[]) => statements.map((sql) => db.prepare(sql).all().map((row) => ({ ...row }))) };
  coordinator.execute([...laneSchemaSql(), ...laneTriggerSql()]);
  const portable = (record: (typeof f.records)[number]) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'evidenceRoot'));
  for (const record of f.records) {
    coordinator.execute([importLaneSql({ lane: record.target, registration: portable(record), actor: { machine: 'host-fixture', hostname: 'desk' } })]);
  }
  const options = { root: f.root, hostFingerprint: 'host-fixture', worktreePath: f.worktree };
  projectEnvironmentLeases(f.records.map((record) => ({ target: record.target, registration: portable(record), heldNonce: null })), { ...options, convert: true });
  const holder = { machine: 'host-fixture', hostname: 'desk', worktree: f.worktree, branch: 'feature/preflight', head: f.revision };
  assert.equal(leaseCall(coordinator.execute, 'acquire', { lane: 'amber', nonce: NONCE, holder }).ok, true);
  adoptEnvironmentLease('amber', { leaseNonce: NONCE, registration: portable(f.records[0]!) }, options);
  const record = f.records[0]!;
  const laneBaseline = baseline();
  const digest = (value: unknown) => `sha256:${createHash('sha256').update(stableEnvironmentJson(value)).digest('hex')}`;
  const unsigned = {
    schemaVersion: 'chickpea-environment-deploy-receipt/v1', target: 'amber', sourceRevision: f.revision, sourceDirty: false,
    claimNonce: NONCE, registryRevision: 1, schemaGeneration: record.schemaGeneration, workerName: record.workerName,
    authDatabaseBinding: 'AUTH_DB', authDatabaseId: record.authDatabaseId, tagStateId: record.bindingIdentities.TAG_STATE,
    slackTeamId: record.workspaceId, slackAppId: record.slackAppId, slackBotUserId: record.botUserId, transport: record.transport,
    activeVersion: 'version-pinned', manifestDigest: laneBaseline.manifestDigest, setupContractDigest: laneBaseline.setupContractDigest,
    baselineDigest: digest(laneBaseline), issuedAt: '2026-09-01T12:00:00.000Z',
  };
  const sign = (overrides: object = {}) => {
    const signed = { ...unsigned, ...overrides };
    return { ...signed, receiptDigest: digest(signed) };
  };
  const receipt = sign();
  const row = () => db.prepare("SELECT * FROM lanes WHERE lane = 'amber'").get() as Row;
  const claim = () => readEnvironmentRegistry(options).targets.amber.claim;
  const wrapper = (body: string) => ['-e', `
    const fs = require('node:fs');
    const claim = JSON.parse(fs.readFileSync(${JSON.stringify(join(f.worktree, '.chickpea-environment'))}, 'utf8'));
    fs.writeFileSync(${JSON.stringify(join(f.parent, 'seen.json'))}, JSON.stringify({ expiresAt: claim.expiresAt, nonce: claim.leaseNonce }));
    ${body}`];
  const run = (body: string, extra: object = {}) => runPinnedDeployInWindow({
    target: 'amber', worktreePath: f.worktree, command: process.execPath, args: wrapper(body),
    registry: { root: f.root, hostFingerprint: 'host-fixture' }, openCoordinator: () => coordinator, tickMs: 10, ...extra,
  });
  const seen = () => JSON.parse(readFileSync(join(f.parent, 'seen.json'), 'utf8'));
  return { ...f, db, coordinator, options, receipt, sign, row, claim, run, seen, receiptFile: join(record.evidenceRoot, 'deploy-receipt.json') };
}

test('an older checkout\'s deploy runs inside the runner\'s lease and window: one window around it, and its receipt committed', async (context) => {
  const w = pinned(context);
  const started = Date.now();
  const status = await w.run(`fs.writeFileSync(${JSON.stringify(w.receiptFile)}, ${JSON.stringify(JSON.stringify(w.receipt))}, { mode: 0o600 });`);
  assert.equal(status, 0);
  const expiresIn = Date.parse(w.seen().expiresAt) - started;
  assert.equal(w.seen().nonce, NONCE, 'the older wrapper runs under the lease nonce');
  assert.equal(expiresIn > 1_700_000 && expiresIn <= 1_800_000, true, 'its local claim expires when the window ends');
  assert.deepEqual([w.row().phase, w.row().intent, w.row().op], ['idle', null, 'commit']);
  assert.deepEqual(JSON.parse(String(w.row().receipt)), w.receipt);
  assert.equal(Date.parse(w.claim().expiresAt) - Date.now() > 3_600_000, true, 'the local claim gets its usual expiry back');
  assert.equal(w.claim().leaseNonce, NONCE);
});

test('an older checkout\'s deploy that fails closes the window, and one that outruns it is killed', async (context) => {
  const failed = pinned(context);
  assert.equal(await failed.run('process.exit(7);'), 7);
  assert.deepEqual([failed.row().phase, failed.row().op, failed.row().receipt], ['idle', 'abort', null]);
  assert.equal(JSON.parse(String(failed.row().intent)).claimNonce, NONCE, 'the intent stays for the next hydrate');

  const stuck = pinned(context);
  const c = clocks();
  let ends = 0;
  const running = stuck.run('setTimeout(() => {}, 60_000);', { wallNow: c.wallNow, monotonicNow: c.monotonicNow, onEnd: () => { ends += 1; } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  c.at.wall += 1_800_000;
  assert.equal(await running, 1);
  assert.equal(ends, 1);
  assert.equal(stuck.row().phase, 'mutating', 'the window stays open until it ends on the server clock');

  const foreign = pinned(context);
  const other = foreign.sign({ claimNonce: OTHER_NONCE });
  await assert.rejects(foreign.run(`fs.writeFileSync(${JSON.stringify(foreign.receiptFile)}, ${JSON.stringify(JSON.stringify(other))}, { mode: 0o600 });`),
    (error: { code?: string }) => error.code === 'DEPLOY_RECEIPT_CLAIM_MISMATCH');
  assert.equal(foreign.row().receipt, null, 'a receipt that another claim wrote is not this deploy\'s');

  const lost = pinned(context);
  lost.db.exec("UPDATE lanes SET expires_at = unixepoch() - 3600 WHERE lane = 'amber'");
  leaseCall(lost.coordinator.execute, 'acquire', { lane: 'amber', nonce: OTHER_NONCE, holder: OTHER });
  await assert.rejects(lost.run('process.exit(0);'), lostLease);
  // No coordinator file. On a registry that never followed the table the runner forwards as before.
  // On one that follows it, the local claim proves nothing, so the deploy is refused.
  const unshared = fixture();
  context.after(() => rmSync(unshared.parent, { recursive: true, force: true }));
  assert.equal(await runPinnedDeployInWindow({
    target: 'amber', worktreePath: unshared.worktree, command: process.execPath, args: [], openCoordinator: () => null, registry: { root: unshared.root },
  }), null);
  // Beside the coordinator file, a registry that decides claims itself forwards too, unless the table gave the lane to someone.
  const forwarded = { worktreePath: unshared.worktree, command: process.execPath, args: [], openCoordinator: () => lost.coordinator, registry: { root: unshared.root } };
  assert.equal(await runPinnedDeployInWindow({ ...forwarded, target: 'cobalt' }), null);
  await assert.rejects(runPinnedDeployInWindow({ ...forwarded, target: 'amber' }), (error: { code?: string }) => error.code === 'AMBIGUOUS_ENVIRONMENT_AUTHORITY');
  const closed = { worktreePath: lost.worktree, openCoordinator: () => null };
  await assert.rejects(runPinnedDeployInWindow({ ...closed, target: 'amber', command: process.execPath, args: [], registry: { root: lost.root, hostFingerprint: 'host-fixture' } }),
    (error: { code?: string }) => error.code === 'SHARED_LEASE_REQUIRED');
  assert.throws(() => requireLaneLease({ ...closed, target: 'amber', registryRoot: lost.root }), (error: { code?: string }) => error.code === 'SHARED_LEASE_REQUIRED');
  assert.throws(() => openLaneDeployWindow({ ...closed, target: 'amber', registryRoot: lost.root, intent: {} }), (error: { code?: string }) => error.code === 'SHARED_LEASE_REQUIRED');
});
