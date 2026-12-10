import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { createLaneCoordinator, laneSchemaSql, smokeLedgerAppendSql } from '../scripts/lib/lane-lease.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { recordSmokeEntry } from '../scripts/verify-smoke.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { SMOKE_CASES } from '../scripts/lib/smoke-cases.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { openSmokeLedgerMirror, shareSmokeEntry, syncSmokeLedger } from '../scripts/lib/smoke-ledger-shared.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { appendSmokeLedger, defaultSmokeLedger, readSmokeLedger, SMOKE_LEDGER_SCHEMA, smokePassed } from '../scripts/lib/smoke-ledger.mjs';

type Row = Record<string, unknown>;

const sha = (letter: string) => letter.repeat(40);
const entry = (overrides: Row = {}) => ({
  schema: SMOKE_LEDGER_SCHEMA, coreSha: sha('a'), lane: 'amber', profile: 'core',
  workerVersion: '5504e066-9504-4924-9861-993392bf7a2f', result: 'pass',
  startedAt: '2026-10-27T05:00:00.000Z', finishedAt: '2026-10-27T05:09:00.000Z', durationMs: 540_000, deployMs: 60_000,
  cases: SMOKE_CASES.map((smokeCase: { id: string }) => ({ id: smokeCase.id, result: 'pass', category: null, durationMs: 20_000 })),
  evidence: '/private/run', ...overrides,
});
const line = (letter: string, overrides: Row = {}) => JSON.stringify(entry({ coreSha: sha(letter), ...overrides }));

/** Two machines, each with its own home and ledger file, that reach one table through the client's own Wrangler call. */
function world(context: { after: (fn: () => void) => void }) {
  const parent = mkdtempSync(path.join(tmpdir(), 'smoke-ledger-shared-'));
  context.after(() => rmSync(parent, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  for (const sql of laneSchemaSql()) db.exec(sql);
  const sent: string[] = [];
  let answered = 0;
  let down = false;
  const machine = (name: string) => {
    const home = path.join(parent, name);
    const directory = path.join(home, '.chickpea');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const paths = { config: path.join(directory, 'lane-coordinator.json'), lock: path.join(directory, 'lane-coordinator.lock'), statusCache: path.join(directory, 'cache.json') };
    writeFileSync(paths.config, JSON.stringify({
      schemaVersion: 'chickpea-lane-coordinator/v1', databaseId: 'database-fixture', accountId: 'account-fixture',
    }), { mode: 0o600 });
    const coordinator = createLaneCoordinator({
      paths,
      runWrangler: (args: string[]) => {
        if (down) return { status: 1, stdout: '', stderr: 'fetch failed' };
        const statements = String(args[args.indexOf('--command') + 1]).split(';\n');
        sent.push(...statements);
        const stdout = JSON.stringify(statements.map((sql) => ({ success: true, results: db.prepare(sql).all() })));
        answered += stdout.length;
        return { status: 0, stderr: '', stdout };
      },
    });
    const file = coordinator.smokeLedger as string;
    return {
      name, home, coordinator, file,
      write: (text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); },
      text: () => readFileSync(file, 'utf8'),
      sync: (importLocal = false) => syncSmokeLedger(coordinator, { importLocal, machine: name }),
      /** What a lane command does: one page of the ledger, read in the same call as the lanes. */
      mirror: (lockWaitMs?: number) => {
        const mirror = openSmokeLedgerMirror(coordinator, lockWaitMs);
        return mirror.apply(coordinator.execute([mirror.sql])[0]) as { mirrored: number; error?: string };
      },
      laneCommand: (): number => {
        const mirror = openSmokeLedgerMirror(coordinator);
        return mirror.apply(coordinator.execute([mirror.sql])[0]).mirrored;
      },
    };
  };
  const rows = () => db.prepare('SELECT id, at, core_sha, lane, result, machine, line FROM smoke_ledger ORDER BY id').all() as Row[];
  return { db, sent, rows, answered: () => answered, desk: machine('desk'), lap: machine('lap'), setDown: (value: boolean) => { down = value; } };
}

test('the shared ledger only takes new lines: a rerun adds no row and changes none, from either machine', (context) => {
  const w = world(context);
  const failed = line('b', { result: 'fail', cases: [{ id: 'dm-reply', result: 'fail', category: 'model', durationMs: 1 }] });
  w.desk.write(`${line('a')}\n${failed}\n`);
  assert.deepEqual(w.desk.sync(true), { ledger: w.desk.file, shared: 2, local: 2, mirrored: 0, uploaded: 2, refused: [], localOnly: 0 });
  const first = w.rows();
  assert.deepEqual(first.map((row) => [row.id, row.core_sha, row.lane, row.result, row.machine, row.line]), [
    [1, sha('a'), 'amber', 'pass', 'desk', line('a')],
    [2, sha('b'), 'amber', 'fail', 'desk', failed],
  ]);

  assert.equal(w.desk.sync(true).uploaded, 0, 'a rerun finds nothing to send');
  // The lap holds a copy of a line the desk already sent, and one of its own.
  w.lap.write(`${line('a')}\n${line('c')}\n`);
  assert.equal(w.lap.sync(true).uploaded, 1);
  assert.deepEqual(w.rows().slice(0, 2), first, 'the rows that were there keep their id, time and machine');
  assert.deepEqual(w.rows().slice(2).map((row) => [row.id, row.machine, row.line]), [[3, 'lap', line('c')]]);

  // The statement itself refuses a second copy, so two machines that send one line at once still leave one row.
  w.sent.length = 0;
  assert.deepEqual(w.lap.coordinator.execute([smokeLedgerAppendSql({ line: line('a'), machine: 'lap' })]), [[]]);
  assert.deepEqual(w.lap.coordinator.execute([smokeLedgerAppendSql({ line: line('d'), machine: 'lap' })]), [[{ id: 4 }]]);
  assert.equal(w.rows().length, 4);
  w.desk.sync(true);
  w.lap.sync(true);
  w.lap.laneCommand();
  assert.equal(w.sent.some((sql) => /^\s*(?:UPDATE|DELETE|REPLACE)\b/iu.test(sql) || /INSERT OR REPLACE|ON CONFLICT/iu.test(sql)), false,
    'no statement the ledger sends can change or remove a row');
  assert.equal(w.rows().length, 4);
});

test('the mirror appends the lines a file lacks in table order, and never rewrites or reorders what it holds', (context) => {
  const w = world(context);
  w.desk.write(['a', 'b', 'c', 'd'].map((letter) => line(letter)).join('\n').concat('\n'));
  w.desk.sync(true);

  // Out of table order, with a line that is not text at all, a line of its own, and no final newline.
  const before = Buffer.concat([Buffer.from(`${line('c')}\nnot json `), Buffer.from([0xff, 0xfe]), Buffer.from(`\n${line('f')}`)]);
  mkdirSync(path.dirname(w.lap.file), { recursive: true });
  writeFileSync(w.lap.file, before, { mode: 0o600 });
  const inode = statSync(w.lap.file).ino;
  assert.deepEqual(w.lap.sync(), { ledger: w.lap.file, shared: 4, local: 6, mirrored: 3, localOnly: 1 });
  const after = readFileSync(w.lap.file);
  assert.equal(after.subarray(0, before.length).equals(before), true, 'the bytes the file held are the bytes it starts with');
  assert.equal(after.subarray(before.length).toString(), `\n${line('a')}\n${line('b')}\n${line('d')}\n`);
  assert.equal(statSync(w.lap.file).ino, inode, 'the file was appended to, not replaced');
  assert.equal(statSync(w.lap.file).mode & 0o777, 0o600);
  assert.equal(w.rows().length, 4, 'without --import a line that only this machine has stays here');

  const settled = w.lap.text();
  assert.equal(w.lap.sync().mirrored, 0);
  assert.equal(w.lap.laneCommand(), 0);
  assert.equal(w.lap.text(), settled, 'a second pass leaves the file byte for byte');

  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('e'), machine: 'desk' })]);
  assert.equal(w.lap.laneCommand(), 1);
  assert.equal(w.lap.text(), `${settled}${line('e')}\n`);
});

test('smokePassed sees a pass from another machine once this machine reads the table', (context) => {
  const w = world(context);
  const passed = entry({ coreSha: sha('a') });
  const failed = entry({ coreSha: sha('b'), result: 'fail', cases: [{ id: 'dm-reply', result: 'fail', category: 'product', durationMs: 1 }] });
  for (const run of [passed, failed]) {
    appendSmokeLedger(run, w.desk.file);
    assert.deepEqual(shareSmokeEntry(run, w.desk.file, { openCoordinator: () => w.desk.coordinator, machine: 'desk' }),
      { shared: true, message: 'shared ledger: the line is in the shared table' });
  }
  assert.equal(smokePassed(readSmokeLedger(w.lap.file), sha('a')), false, 'the run happened on the desk, and the lap has not read the table');

  assert.equal(w.lap.laneCommand(), 2);
  const mirrored = readSmokeLedger(w.lap.file);
  assert.deepEqual(mirrored, [passed, failed]);
  assert.equal(smokePassed(mirrored, sha('a')), true);
  assert.equal(smokePassed(mirrored, sha('b')), false, 'a failed run on another machine passes nothing here');
  assert.equal(w.desk.text(), `${JSON.stringify(passed)}\n${JSON.stringify(failed)}\n`, 'the desk keeps one copy of its own lines');
  assert.equal(w.desk.laneCommand(), 0);
  assert.equal(w.desk.text(), `${JSON.stringify(passed)}\n${JSON.stringify(failed)}\n`);
});

test('a line travels as a hex literal: quotes, semicolons, comment marks and other scripts come back byte for byte', (context) => {
  const w = world(context);
  const hostile = entry({
    lane: "amber'); DROP TABLE smoke_ledger; --",
    evidence: '/tmp/it\'s; DELETE FROM smoke_ledger; -- "q" \\ X\'00\' /* */ ☃ 日本語',
  });
  appendSmokeLedger(hostile, w.desk.file);
  shareSmokeEntry(hostile, w.desk.file, { openCoordinator: () => w.desk.coordinator, machine: "desk'; --" });
  const insert = w.sent.find((sql) => sql.startsWith('INSERT INTO smoke_ledger'))!;
  assert.equal(/DROP|DELETE|☃|;/u.test(insert), false, 'nothing of the line or the machine name is statement text');
  assert.deepEqual(w.rows().map((row) => [row.lane, row.machine, row.line]), [[hostile.lane, "desk'; --", JSON.stringify(hostile)]]);

  w.lap.laneCommand();
  assert.equal(w.lap.text(), `${JSON.stringify(hostile)}\n`);
  assert.deepEqual(readSmokeLedger(w.lap.file), [hostile]);

  // The size limit counts bytes on both sides: a line the client may send is a line the mirror reads back.
  const wide = line('b', { evidence: `/${'é'.repeat(7_600)}` });
  assert.equal(Buffer.byteLength(wide) > 16_000 && Buffer.byteLength(wide) <= 16_384 && wide.length < 9_000, true);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: wide, machine: 'desk' })]);
  assert.equal(w.lap.laneCommand(), 1);
  assert.equal(w.lap.text(), `${JSON.stringify(hostile)}\n${wide}\n`);
});

test('a line that looks like it holds a secret never reaches a statement, and stays on its machine', (context) => {
  const w = world(context);
  const keyed = JSON.stringify({ ...entry({ coreSha: sha('b') }), slackToken: 'value' });
  const valued = line('c', { evidence: 'xoxb-1234567890-abcdefghij' });
  const embedded = line('d', { evidence: '/runs/ghp_abcdefghijklmnop/out' });
  for (const refusedLine of [keyed, valued, embedded]) {
    assert.throws(() => smokeLedgerAppendSql({ line: refusedLine, machine: 'desk' }), { code: 'SECRET_LIKE_FIELD' });
  }
  for (const malformed of [
    '{', `${line('e')}\n${line('f')}`, 'x'.repeat(20_000),
    // The columns alone are not a ledger line: only what the ledger's own reader accepts goes in.
    JSON.stringify({ coreSha: sha('a'), lane: 'amber', result: 'pass' }),
    line('a', { lane: '' }), line('a', { lane: 'a'.repeat(65) }), line('a', { lane: 'amber\u001b[2J' }),
  ]) {
    assert.throws(() => smokeLedgerAppendSql({ line: malformed, machine: 'desk' }), { code: 'INVALID_LANE_ARGUMENT' });
  }

  w.desk.write(`${line('a')}\n\n${valued}\n${embedded}\n`);
  assert.deepEqual(w.desk.sync(true), {
    ledger: w.desk.file, shared: 1, local: 3, mirrored: 0, uploaded: 1,
    refused: [{ line: 3, code: 'SECRET_LIKE_FIELD' }, { line: 4, code: 'SECRET_LIKE_FIELD' }], localOnly: 2,
  }, 'a refused line is named by its line number in the file');
  assert.equal(w.sent.some((sql) => sql.includes(Buffer.from('xoxb-', 'utf8').toString('hex')) || sql.includes('xoxb-')), false);
  const refusedRun = shareSmokeEntry(JSON.parse(valued), w.desk.file, { openCoordinator: () => w.desk.coordinator, machine: 'desk' });
  assert.equal(refusedRun.shared, false);
  assert.match(refusedRun.message, /^shared ledger: the line was refused \(SECRET_LIKE_FIELD\)/u);
  assert.equal(w.rows().length, 1);
});

test('a lane command carries a bounded page of the ledger, and the next commands catch up', (context) => {
  const w = world(context);
  const lines = Array.from({ length: 120 }, (_, index) => line('a', { durationMs: index }));
  w.desk.write(`${lines.join('\n')}\n`);
  assert.equal(w.desk.sync(true).uploaded, 120);
  assert.deepEqual(w.rows().map((row) => row.line), lines, 'a backfill keeps the file\'s order across its Wrangler calls');

  assert.deepEqual([w.lap.laneCommand(), w.lap.laneCommand(), w.lap.laneCommand(), w.lap.laneCommand()], [50, 50, 20, 0]);
  assert.equal(w.lap.text(), `${lines.join('\n')}\n`);
});

test('a cursor the table no longer matches starts the mirror over, and no line lands twice', (context) => {
  const w = world(context);
  w.desk.write(`${line('a')}\n${line('b')}\n${line('c')}\n`);
  w.desk.sync(true);
  assert.equal(w.lap.laneCommand(), 3);

  // The table comes back from a restore with other ids: one line the lap has, and one it lacks.
  w.db.exec('DELETE FROM smoke_ledger');
  w.db.exec("DELETE FROM sqlite_sequence WHERE name = 'smoke_ledger'");
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('d'), machine: 'desk' })]);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('b'), machine: 'desk' })]);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('e'), machine: 'desk' })]);
  assert.equal(w.lap.laneCommand(), 0, 'row 3 is no longer the line the cursor named');
  assert.equal(w.lap.laneCommand(), 2);
  assert.equal(w.lap.text(), ['a', 'b', 'c', 'd', 'e'].map((letter) => line(letter)).join('\n').concat('\n'));

  rmSync(`${w.lap.file}.mirror.json`);
  assert.equal(w.lap.laneCommand(), 0, 'a lost cursor rereads the table and appends nothing twice');
  writeFileSync(`${w.lap.file}.mirror.json`, 'not json');
  assert.equal(w.lap.laneCommand(), 0);
  assert.equal(w.lap.text().split('\n').filter(Boolean).length, 5);
});

test('two commands that read the same page before either appends still write each line once', (context) => {
  const w = world(context);
  w.desk.write(`${line('a')}\n${line('b')}\n`);
  w.desk.sync(true);
  const first = openSmokeLedgerMirror(w.lap.coordinator);
  const second = openSmokeLedgerMirror(w.lap.coordinator);
  const pages = [first, second].map((mirror) => w.lap.coordinator.execute([mirror.sql])[0]);
  assert.deepEqual(first.apply(pages[0]), { mirrored: 2 });
  assert.deepEqual(second.apply(pages[1]), { mirrored: 0 });
  assert.equal(w.lap.text(), `${line('a')}\n${line('b')}\n`);
});

test('one append at a time: a command that finds the ledger locked by a live process mirrors nothing and says why', (context) => {
  const w = world(context);
  w.desk.write(`${line('a')}\n`);
  w.desk.sync(true);
  mkdirSync(path.dirname(w.lap.file), { recursive: true });
  writeFileSync(`${w.lap.file}.lock`, `${process.pid}\n`);
  assert.deepEqual(w.lap.mirror(40), { mirrored: 0, error: 'SMOKE_LEDGER_BUSY' });
  assert.equal(readSmokeLedger(w.lap.file).length, 0, 'nothing is appended while another process holds the file');
  rmSync(`${w.lap.file}.lock`);
  assert.deepEqual(w.lap.mirror(40), { mirrored: 1 });

  // A lock whose owner is gone belongs to nobody.
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('b'), machine: 'desk' })]);
  writeFileSync(`${w.lap.file}.lock`, '2147483647\n');
  assert.deepEqual(w.lap.mirror(40), { mirrored: 1 });
  assert.equal(w.lap.text(), `${line('a')}\n${line('b')}\n`);
});

test('a ledger file that was replaced or restored is filled again, whatever the cursor says', (context) => {
  const w = world(context);
  w.desk.write(`${line('a')}\n${line('b')}\n${line('c')}\n`);
  w.desk.sync(true);
  assert.equal(w.lap.laneCommand(), 3);

  // Restored from a copy made after the first line: shorter than the cursor remembers.
  w.lap.write(`${line('a')}\n`);
  assert.equal(w.lap.laneCommand(), 2);
  assert.equal(w.lap.text(), `${line('a')}\n${line('b')}\n${line('c')}\n`);
  rmSync(w.lap.file);
  assert.equal(w.lap.laneCommand(), 3);
  assert.equal(w.lap.text(), `${line('a')}\n${line('b')}\n${line('c')}\n`);

  // A run of this machine's own makes the file longer, and that starts nothing over.
  appendFileSync(w.lap.file, `${line('d')}\n`);
  w.sent.length = 0;
  assert.equal(w.lap.laneCommand(), 0);
  assert.match(String(w.sent[0]), /WHERE id >= 3 /u, 'the next read starts at the cursor, not at the first row');
});

test('a row that is not a ledger line is never mirrored, and a mirror that cannot run never throws', (context) => {
  const w = world(context);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('a'), machine: 'desk' })]);
  // Written past the client: a pass that hides a failed case, and a row that would start a second line.
  const insert = w.db.prepare("INSERT INTO smoke_ledger (at, core_sha, lane, result, machine, line) VALUES (1, ?, 'amber', 'pass', 'other', ?)");
  insert.run(sha('b'), line('b', { cases: [{ id: 'dm-reply', result: 'fail', category: null, durationMs: 1 }] }));
  insert.run(sha('c'), `${line('c')}\n${line('d')}`);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('e'), machine: 'desk' })]);

  // Rows no client statement can make: a blob, an id below the first, and texts far past the size the client sends,
  // one of them behind a NUL, where SQLite stops counting characters.
  w.db.exec("INSERT INTO smoke_ledger (at, core_sha, lane, result, machine, line) VALUES (1, 'x', 'amber', 'pass', 'other', X'00FF')");
  w.db.exec(`INSERT INTO smoke_ledger (id, at, core_sha, lane, result, machine, line) VALUES (0, 1, 'x', 'amber', 'pass', 'other', '${line('c')}')`);
  insert.run(sha('d'), 'x'.repeat(200_000));
  insert.run(sha('d'), `a\u0000${'x'.repeat(200_000)}`);
  w.desk.coordinator.execute([smokeLedgerAppendSql({ line: line('f'), machine: 'desk' })]);

  const before = w.answered();
  assert.equal(w.lap.laneCommand(), 3);
  assert.equal(w.lap.text(), `${line('a')}\n${line('e')}\n${line('f')}\n`);
  assert.equal(smokePassed(readSmokeLedger(w.lap.file), sha('b')), false);
  assert.equal(w.lap.laneCommand(), 0, 'the cursor moved past the rows it skipped');
  assert.equal(w.desk.sync().mirrored, 3, 'the full pass reads past them too');
  assert.equal(w.answered() - before < 100_000, true, 'an oversized row never comes back whole');

  const mirror = openSmokeLedgerMirror(w.lap.coordinator);
  assert.deepEqual(mirror.apply(undefined), { mirrored: 0, error: 'INVALID_LANE_ROW' });
  assert.deepEqual(mirror.apply([{ id: 'x', line: 7 }]), { mirrored: 0, error: 'INVALID_LANE_ROW' });
  assert.equal(openSmokeLedgerMirror({ execute: () => [] }), null, 'a coordinator that names no ledger mirrors none');
});

test('a run is shared only into the ledger its machine mirrors, and a table that is down never changes the run', (context) => {
  const w = world(context);
  assert.equal(w.desk.file, defaultSmokeLedger(w.desk.home), 'the mirrored ledger is the file verify:smoke and the pin check use by default');
  const run = entry();
  const elsewhere = path.join(path.dirname(w.desk.file), 'trial.jsonl');
  appendSmokeLedger(run, elsewhere);
  assert.equal(shareSmokeEntry(run, elsewhere, { openCoordinator: () => w.desk.coordinator, machine: 'desk' }), null, 'a --ledger file of its own is not the shared ledger');
  assert.equal(shareSmokeEntry(run, w.desk.file, { openCoordinator: () => null, machine: 'desk' }), null, 'no coordinator file, no shared ledger');
  assert.deepEqual(w.sent, []);

  appendSmokeLedger(run, w.desk.file);
  w.setDown(true);
  assert.deepEqual(shareSmokeEntry(run, w.desk.file, { openCoordinator: () => w.desk.coordinator, machine: 'desk' }), {
    shared: false,
    message: 'shared ledger: the shared table did not take the line (LANE_COORDINATOR_UNAVAILABLE); npm run env -- lanes ledger-sync --import sends it later',
  });
  assert.match(shareSmokeEntry(run, w.desk.file, { openCoordinator: () => { throw Object.assign(new Error('x'), { code: 'INVALID_LANE_COORDINATOR' }); } }).message,
    /INVALID_LANE_COORDINATOR/u);
  w.setDown(false);
  assert.equal(w.rows().length, 0);
  assert.equal(w.desk.sync(true).uploaded, 1);
  assert.deepEqual(w.rows().map((row) => row.line), [JSON.stringify(run)]);
});

test('verify:smoke writes its line to the local ledger first, then to the table, and warns when the table did not take it', async (context) => {
  const w = world(context);
  const said: string[] = [];
  const warned: string[] = [];
  const record = (run: Row, subset = false) => recordSmokeEntry(run, w.desk.file, {
    say: (text: string) => said.push(text), warn: (text: string) => warned.push(text), subset,
    shareOptions: { openCoordinator: () => w.desk.coordinator, machine: 'desk' },
  });
  const first = entry();
  await record(first);
  assert.equal(w.desk.text(), `${JSON.stringify(first)}\n`);
  assert.deepEqual(w.rows().map((row) => [row.machine, row.line]), [['desk', JSON.stringify(first)]]);
  assert.deepEqual([said, warned], [[`ledger ${w.desk.file}`, 'shared ledger: the line is in the shared table'], []]);

  w.setDown(true);
  const second = entry({ coreSha: sha('b') });
  await record(second, true);
  assert.equal(w.desk.text(), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`, 'the local line exists whatever the table answers');
  assert.equal(w.rows().length, 1);
  assert.equal(said.at(-1), `ledger ${w.desk.file} (a chosen subset, not a batch pass)`);
  assert.deepEqual(warned, ['shared ledger: the shared table did not take the line (LANE_COORDINATOR_UNAVAILABLE); npm run env -- lanes ledger-sync --import sends it later']);
});
