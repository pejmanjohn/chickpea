/**
 * Shared lane leases (docs/design/lane-leases.md): one row per lane in a D1
 * database on the lanes' own Cloudflare account. Every transition is a single
 * conditional `UPDATE ... RETURNING` judged by the database clock, so two
 * machines can never both win one.
 *
 * Machines reach the database through `wrangler d1 execute --remote --json`,
 * which binds no parameters. Every value therefore enters a statement as a hex
 * literal, which cannot end the statement, or as a number validated here.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EnvironmentRegistryError,
  defaultEnvironmentRoot,
  environmentRegistryAuthority,
  rejectSecretLikeFields,
} from './environment-registry.mjs';
import { LANE_INSTALLATION_FIELDS } from './qa-lanes.mjs';
import { SMOKE_LEDGER_SCHEMA, parseSmokeEntry } from './smoke-ledger.mjs';

const LANE_COORDINATOR_SCHEMA = 'chickpea-lane-coordinator/v1';
export const DEFAULT_NOW_SQL = "unixepoch('subsec')";
export const LANE_TABLES = Object.freeze(['lanes', 'lease_log', 'meta', 'readiness', 'smoke_ledger']);
export const LANE_TRIGGERS = Object.freeze(['lanes_log_insert', 'lanes_log_update']);
export const LANE_STEPS = Object.freeze(['d1_migrations', 'egress', 'activation']);
/** Seconds. The `meta` table overrides each, so policy changes without a new checkout. */
const LANE_POLICY_DEFAULTS = Object.freeze({
  idle_ttl_s: 30 * 60,
  grace_s: 60,
  progress_cap_s: 4 * 60 * 60,
  hold_cap_s: 2 * 60 * 60,
  window_d1_migrations_s: 10 * 60,
  window_egress_s: 5 * 60,
  window_activation_s: 15 * 60,
});
const SCHEMA_VERSION = 1;
const CALL_TIMEOUT_MS = 15_000;
const LEDGER_LINE_BYTES = 16 * 1024;
const NOTES_BYTES = 16 * 1024;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 120_000;

const LANE = /^[a-z][a-z0-9-]{0,31}$/u;
const NONCE = /^[0-9a-f-]{36}$/u;
const REVISION = /^[0-9a-f]{7,64}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const NUMERIC_NOW = /^[0-9]{1,12}(?:\.[0-9]{1,6})?$/u;
const CREDENTIAL_CLASS = /^[a-z]{1,32}$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const CONTROL_EXCEPT_NEWLINE_AND_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;
// `sk-` also ends ordinary words, so it counts only where no lowercase letter precedes it. An address needs a lettered domain.
const SECRET_TEXT = /xox[a-z]-[A-Za-z0-9-]+|xoxe[.-][A-Za-z0-9.-]+|(?<![a-z])sk-[A-Za-z0-9_-]{8,}|gh[opusr]_[A-Za-z0-9]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/gu;
const PHASES = Object.freeze(['idle', 'mutating']);
const READINESS_GRADES = Object.freeze(['ready', 'verify-only', 'unusable']);

// COALESCE keeps every comparison free of NULL even when a policy row is missing.
const policy = (key) => `COALESCE((SELECT value FROM meta WHERE key = '${key}'), ${LANE_POLICY_DEFAULTS[key]})`;
const IDLE_TTL = policy('idle_ttl_s');
const GRACE = policy('grace_s');
const PROGRESS_CAP = policy('progress_cap_s');
const HOLD_CAP = policy('hold_cap_s');

const leaseColumns = (now) => 'lane, epoch, nonce, holder, renewed_at, progress_at, expires_at, phase, intent, hold_reason, '
  + `(expires_at + ${GRACE} > ${now}) AS live, ${now} AS now`;
const acquirable = (now) => `((nonce IS NULL AND phase = 'idle' AND ${now} >= expires_at) OR ${now} > expires_at + ${GRACE})`;
const renewedExpiry = (now, progressAt) => `max(expires_at, min(${now} + ${IDLE_TTL}, ${progressAt} + ${PROGRESS_CAP}))`;
const held = ({ lane, epoch, nonce }) => `lane = ${sqlText(laneName(lane))} `
  + (epoch === undefined ? '' : `AND epoch = ${sqlInteger(epoch, 'epoch')} `)
  + `AND nonce = ${sqlText(leaseNonce(nonce))}`;

/**
 * `actor` defaults to the row's holder: SQLite evaluates every SET expression
 * against the row as it was, so this still names the holder when the same
 * statement clears it.
 */
function transition(now, operation, assignments, condition, actor = 'holder', returning = '') {
  return `UPDATE lanes SET ${assignments}, op = '${operation}', actor = ${actor}, updated_at = ${now} `
    + `WHERE ${condition} RETURNING ${leaseColumns(now)}${returning}`;
}

/** The lease table of the design, one builder per operation. */
export const leaseSql = Object.freeze({
  acquire({ lane, nonce, holder }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    const who = sqlJson(laneHolder(holder));
    return transition(now, 'acquire',
      `epoch = epoch + 1, nonce = ${sqlText(leaseNonce(nonce))}, holder = ${who}, renewed_at = ${now}, `
      + `progress_at = ${now}, expires_at = ${now} + ${IDLE_TTL}, phase = 'idle', hold_reason = NULL`,
      `lane = ${sqlText(laneName(lane))} AND ${acquirable(now)}`, who);
  },
  renew(lease, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    return transition(now, 'renew',
      `renewed_at = ${now}, expires_at = ${renewedExpiry(now, 'progress_at')}`, held(lease));
  },
  restamp({ holder, ...lease }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    return transition(now, 'restamp',
      `renewed_at = ${now}, progress_at = ${now}, expires_at = ${renewedExpiry(now, now)}`
      + (holder === undefined ? '' : `, holder = ${sqlJson(laneHolder(holder))}`), held(lease));
  },
  hold({ seconds, reason, ...lease }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    if (!label(reason, 256)) throw invalid('reason');
    rejectSecretText(reason);
    return transition(now, 'hold',
      `renewed_at = ${now}, progress_at = ${now}, hold_reason = ${sqlText(reason)}, `
      + `expires_at = max(expires_at, ${now} + min(${sqlSeconds(seconds, 'seconds')}, ${HOLD_CAP}))`,
      held(lease));
  },
  checkpoint({ steps, intent, preserveIntent = false, ...lease }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    if (!Array.isArray(steps) || steps.length === 0 || new Set(steps).size !== steps.length
      || steps.some((step) => !LANE_STEPS.includes(step))) throw invalid('steps');
    if (!isRecord(intent)) throw invalid('intent');
    const window = steps.map((step) => policy(`window_${step}_s`)).join(' + ');
    return transition(now, 'checkpoint',
      `renewed_at = ${now}, progress_at = ${now}, phase = 'mutating', intent = ${preserveIntent ? 'intent' : sqlJson(intent)}, `
      + `expires_at = max(expires_at, ${now} + ${window})`,
      `${held(lease)} AND ${now} < expires_at + ${GRACE}`, 'holder', `, ${window} AS window_seconds`);
  },
  commit({ receipt, preserveIntent = false, ...lease }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    if (receipt !== null && !isRecord(receipt)) throw invalid('receipt');
    return transition(now, 'commit',
      `receipt = COALESCE(${sqlJson(receipt)}, receipt), intent = ${preserveIntent ? 'intent' : 'NULL'}, phase = 'idle', renewed_at = ${now}, `
      + `expires_at = ${renewedExpiry(now, 'progress_at')}`,
      held(lease));
  },
  abort(lease, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    return transition(now, 'abort',
      `phase = 'idle', renewed_at = ${now}, expires_at = ${renewedExpiry(now, 'progress_at')}`, held(lease));
  },
  // A holder may have re-recorded the lane's baseline. Its copy goes with the release, so the next machine gets it.
  release({ baseline = null, ...lease }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    return transition(now, 'release',
      `nonce = NULL, holder = NULL, hold_reason = NULL, baseline = COALESCE(${sqlBaseline(baseline)}, baseline), `
      + `expires_at = CASE WHEN phase = 'mutating' THEN expires_at ELSE ${now} END`,
      held(lease));
  },
  force({ lane, nonce, actor, evenIfMutating = false }, now = DEFAULT_NOW_SQL) {
    now = nowSql(now);
    return transition(now, 'force',
      `epoch = epoch + 1, nonce = NULL, holder = NULL, hold_reason = NULL, phase = 'idle', expires_at = ${now}`,
      `lane = ${sqlText(laneName(lane))}`
      + (nonce === undefined ? '' : ` AND nonce = ${sqlText(leaseNonce(nonce))}`)
      + (evenIfMutating === true ? '' : ` AND (phase <> 'mutating' OR ${now} > expires_at + ${GRACE})`),
      sqlJson(laneActor(actor)));
  },
});

/** One lane's lease, in the shape every operation returns. */
function readLeaseSql(lane, now = DEFAULT_NOW_SQL) {
  return `SELECT ${leaseColumns(nowSql(now))} FROM lanes WHERE lane = ${sqlText(laneName(lane))}`;
}

/**
 * Create the lane's row or refresh its shared record. Only a free row is
 * changed, as acquire defines free. A row that has a holder or an open step
 * window is left alone and comes back as zero rows.
 */
export function importLaneSql({ lane, registration, baseline = null, receipt = null, actor }, now = DEFAULT_NOW_SQL) {
  now = nowSql(now);
  if (!isRecord(registration)) throw invalid('registration');
  // A following registry omits its receipt. Only carry evidence forward for the same installation.
  const sameInstallation = LANE_INSTALLATION_FIELDS
    .map((key) => `json_extract(lanes.registration, '$.${key}') IS json_extract(excluded.registration, '$.${key}')`).join(' AND ');
  return 'INSERT INTO lanes (lane, registration, baseline, receipt, op, actor, updated_at) VALUES ('
    + `${sqlText(laneName(lane))}, ${sqlJson(registration)}, ${sqlBaseline(baseline)}, ${sqlJson(receipt)}, `
    + `'import', ${sqlJson(laneActor(actor))}, ${now}) `
    + 'ON CONFLICT (lane) DO UPDATE SET registration = excluded.registration, '
    + `baseline = COALESCE(excluded.baseline, CASE WHEN ${sameInstallation} THEN lanes.baseline END), `
    + `receipt = COALESCE(excluded.receipt, CASE WHEN ${sameInstallation} THEN lanes.receipt END), `
    + "op = 'import', actor = excluded.actor, updated_at = excluded.updated_at "
    + `WHERE lanes.nonce IS NULL AND ((lanes.phase = 'idle' AND ${now} >= lanes.expires_at) OR ${now} > lanes.expires_at + ${GRACE}) `
    + 'RETURNING lane, baseline IS NOT NULL AS has_baseline, receipt IS NOT NULL AS has_receipt';
}

export function laneStatusSql(now = DEFAULT_NOW_SQL) {
  now = nowSql(now);
  return [
    `SELECT ${leaseColumns(now)}, ${acquirable(now)} AS takeable, ${GRACE} AS grace, op, `
      + 'registration, baseline, receipt FROM lanes ORDER BY lane',
    'SELECT key, value FROM meta ORDER BY key',
    'SELECT at, lane, op, epoch, actor FROM lease_log ORDER BY id DESC LIMIT 10',
    `SELECT machine, hostname, lane, grade, reasons, ${now} - at AS age FROM readiness `
      + 'WHERE id IN (SELECT max(id) FROM readiness GROUP BY machine, lane) ORDER BY lane, hostname, machine',
  ];
}

export function readinessSql({ machine, hostname: host, lanes }, now = DEFAULT_NOW_SQL) {
  now = nowSql(now);
  const actor = laneActor({ machine, hostname: host });
  if (!Array.isArray(lanes) || lanes.length === 0 || lanes.length > 16) throw invalid('lanes');
  return 'INSERT INTO readiness (at, machine, hostname, lane, grade, reasons) VALUES ' + lanes.map(({ lane, grade, reasons }) => {
    if (!READINESS_GRADES.includes(grade)) throw invalid('grade');
    if (!Array.isArray(reasons) || reasons.length > 16 || reasons.some((reason) => !label(reason, 512))) throw invalid('reasons');
    // A doctor line can quote another process's command line, so what looks like a secret is cut, not sent.
    const shared = reasons.map((reason) => reason.replace(SECRET_TEXT, '<redacted>'));
    return `(${now}, ${sqlText(actor.machine)}, ${sqlText(actor.hostname)}, ${sqlText(laneName(lane))}, '${grade}', ${sqlJson(shared)})`;
  }).join(', ');
}

/**
 * One smoke ledger line, added unless the table already holds that exact line.
 * No statement updates or deletes a ledger row, so a rerun changes nothing.
 * `machine` names the machine that sent the line, which is where a new run's
 * evidence lives.
 */
export function smokeLedgerAppendSql({ line, machine }, now = DEFAULT_NOW_SQL) {
  now = nowSql(now);
  const entry = ledgerEntry(line);
  if (!label(machine, 255)) throw invalid('machine');
  return 'INSERT INTO smoke_ledger (at, core_sha, lane, result, machine, line) '
    + `SELECT ${now}, ${sqlText(entry.coreSha)}, ${sqlText(entry.lane)}, ${sqlText(entry.result)}, ${sqlText(machine)}, new.line `
    + `FROM (SELECT ${sqlText(line)} AS line) AS new `
    + 'WHERE NOT EXISTS (SELECT 1 FROM smoke_ledger WHERE smoke_ledger.line = new.line) RETURNING id';
}

/**
 * Ledger rows from id `from` on. A row this client could not have written, a
 * blob or an oversized text, reads as an empty line, so no reader stops at it
 * and no answer grows past what the client itself would send. The size is
 * taken of the bytes: `length` of a text stops at its first NUL.
 */
export function smokeLedgerReadSql({ from, limit }) {
  return `SELECT id, CASE WHEN typeof(line) = 'text' AND length(CAST(line AS BLOB)) <= ${LEDGER_LINE_BYTES} THEN line ELSE '' END AS line `
    + `FROM smoke_ledger WHERE id >= ${sqlInteger(from, 'from')} ORDER BY id LIMIT ${sqlInteger(limit, 'limit')}`;
}

export function parseLedgerRows(rows) {
  if (!Array.isArray(rows) || rows.some((row) => !Number.isSafeInteger(row?.id) || row.id < 1 || typeof row.line !== 'string')) {
    throw fail('INVALID_LANE_ROW');
  }
  return rows.map(({ id, line }) => ({ id, line }));
}

/**
 * A lane's hand-written notes, kept in the row's shared record. The holder
 * writes them by its nonce. Without a nonce the write is forced, from any
 * machine, and the log keeps who forced it and why. `notes: null` clears them.
 */
export function laneNotesSql({ lane, notes, nonce, actor }, now = DEFAULT_NOW_SQL) {
  now = nowSql(now);
  const forced = nonce === undefined;
  if (forced && !label(actor?.reason, 256)) throw invalid('reason');
  return `UPDATE lanes SET record = json_set(COALESCE(record, '{}'), '$.notes', ${sqlText(laneNotes(notes))}), `
    + `op = 'notes', actor = ${forced ? sqlJson(laneActor(actor)) : 'holder'}, updated_at = ${now} `
    + `WHERE lane = ${sqlText(laneName(lane))}${forced ? '' : ` AND nonce = ${sqlText(leaseNonce(nonce))}`} RETURNING lane`;
}

export function laneNotesReadSql() {
  return "SELECT lane, json_extract(record, '$.notes') AS notes FROM lanes ORDER BY lane";
}

export function parseLaneNotes(rows) {
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.lane !== 'string' || !LANE.test(row.lane))) throw fail('INVALID_LANE_ROW');
  return rows.map(({ lane, notes }) => ({ lane, notes: typeof notes === 'string' && notes.trim() !== '' ? notes : null }));
}

/**
 * The `record` column came after the first schema, and SQLite has no
 * `ADD COLUMN IF NOT EXISTS`. `lanes init` asks first, then adds it once.
 */
export const LANE_RECORD_COLUMN_SQL = Object.freeze({
  present: "SELECT count(*) AS present FROM pragma_table_info('lanes') WHERE name = 'record'",
  add: 'ALTER TABLE lanes ADD COLUMN record TEXT',
});

/** Idempotent, and safe to send as one batch: no statement holds a `;`. */
export function laneSchemaSql() {
  return [
    'CREATE TABLE IF NOT EXISTS meta ('
      + "key TEXT PRIMARY KEY, value REAL NOT NULL CHECK (typeof(value) = 'real' AND value >= 0))",
    'CREATE TABLE IF NOT EXISTS lanes ('
      + 'lane TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0), nonce TEXT, holder TEXT, '
      + 'renewed_at REAL, progress_at REAL NOT NULL DEFAULT 0, expires_at REAL NOT NULL DEFAULT 0, '
      + "phase TEXT NOT NULL DEFAULT 'idle' CHECK (phase IN ('idle', 'mutating')), intent TEXT, hold_reason TEXT, "
      + 'registration TEXT, baseline TEXT, receipt TEXT, op TEXT NOT NULL, actor TEXT, updated_at REAL NOT NULL, '
      + 'record TEXT, CHECK ((nonce IS NULL) = (holder IS NULL)))',
    'CREATE TABLE IF NOT EXISTS lease_log ('
      + 'id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, lane TEXT NOT NULL, op TEXT NOT NULL, '
      + 'epoch INTEGER NOT NULL, nonce TEXT, holder TEXT, actor TEXT, phase TEXT NOT NULL, expires_at REAL NOT NULL)',
    'CREATE TABLE IF NOT EXISTS smoke_ledger ('
      + 'id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, core_sha TEXT NOT NULL, lane TEXT NOT NULL, '
      + "result TEXT NOT NULL CHECK (result IN ('pass', 'fail')), machine TEXT NOT NULL, line TEXT NOT NULL)",
    'CREATE TABLE IF NOT EXISTS readiness ('
      + 'id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, machine TEXT NOT NULL, hostname TEXT, '
      + "lane TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('ready', 'verify-only', 'unusable')), "
      + 'reasons TEXT NOT NULL)',
    // OR IGNORE keeps a value the operator tuned when init runs again.
    `INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ${SCHEMA_VERSION}), `
      + Object.entries(LANE_POLICY_DEFAULTS).map(([key, value]) => `('${key}', ${value})`).join(', '),
  ];
}

/**
 * The log is written by the database, so every transition is recorded in the
 * statement that made it, whichever checkout sent it. Each trigger body holds
 * a `;`, so each is sent alone.
 */
export function laneTriggerSql() {
  return LANE_TRIGGERS.map((name) => `CREATE TRIGGER IF NOT EXISTS ${name} `
    + `AFTER ${name.endsWith('insert') ? 'INSERT' : 'UPDATE'} ON lanes BEGIN `
    + 'INSERT INTO lease_log (at, lane, op, epoch, nonce, holder, actor, phase, expires_at) VALUES ('
    + 'NEW.updated_at, NEW.lane, NEW.op, NEW.epoch, NEW.nonce, NEW.holder, NEW.actor, NEW.phase, NEW.expires_at); END');
}

/**
 * Every write statement, planned but not run, so a database that rejects one
 * fails at `lanes init` and not at the first claim.
 */
export function laneStatementProbeSql() {
  const lease = { lane: 'probe', epoch: 0, nonce: '00000000-0000-0000-0000-000000000000' };
  const actor = { machine: 'probe', hostname: 'probe' };
  const holder = { ...actor, worktree: '/probe', branch: 'probe', head: '0000000' };
  const samples = {
    acquire: { ...lease, holder },
    renew: lease,
    restamp: lease,
    hold: { ...lease, seconds: 1, reason: 'probe' },
    checkpoint: { ...lease, steps: LANE_STEPS, intent: {} },
    commit: { ...lease, receipt: {} },
    abort: lease,
    release: lease,
    force: { lane: lease.lane, actor },
  };
  return [
    ...Object.keys(leaseSql).map((operation) => leaseSql[operation](samples[operation])),
    importLaneSql({ lane: lease.lane, registration: {}, actor }),
    readinessSql({ ...actor, lanes: [{ lane: lease.lane, grade: 'ready', reasons: [] }] }),
    smokeLedgerAppendSql({
      line: JSON.stringify({
        schema: SMOKE_LEDGER_SCHEMA, coreSha: '0'.repeat(40), lane: lease.lane, profile: 'core', workerVersion: null, result: 'fail',
        startedAt: '1970-01-01T00:00:00.000Z', finishedAt: '1970-01-01T00:00:00.000Z', durationMs: 0, deployMs: null,
        cases: [{ id: 'probe', result: 'fail', category: null, durationMs: 0 }], evidence: '/probe',
      }),
      machine: actor.hostname,
    }),
    laneNotesSql({ ...lease, notes: 'probe' }),
    laneNotesSql({ lane: lease.lane, notes: null, actor: { ...actor, reason: 'probe' } }),
  ].map((sql) => `EXPLAIN QUERY PLAN ${sql}`);
}

/** The lease in the rows of one operation or read, or null when no row came back. */
export function parseLeaseRows(rows) {
  if (!Array.isArray(rows) || rows.length > 1) throw fail('INVALID_LANE_ROW');
  return rows.length === 0 ? null : parseLeaseRow(rows[0]);
}

function parseLeaseRow(row) {
  if (!isRecord(row)) throw fail('INVALID_LANE_ROW');
  const holder = row.holder === null ? null : parseHolder(row.holder);
  const intent = row.intent === null ? null : parseJson(row.intent);
  if (typeof row.lane !== 'string' || !LANE.test(row.lane)
    || !Number.isSafeInteger(row.epoch) || row.epoch < 0
    || !(row.nonce === null || (typeof row.nonce === 'string' && NONCE.test(row.nonce)))
    || (row.nonce === null) !== (holder === null)
    || !(row.renewed_at === null || Number.isFinite(row.renewed_at))
    || !Number.isFinite(row.progress_at) || !Number.isFinite(row.expires_at) || !Number.isFinite(row.now)
    || !PHASES.includes(row.phase)
    || !(intent === null || isRecord(intent))
    || !(row.hold_reason === null || typeof row.hold_reason === 'string')
    || (row.live !== 0 && row.live !== 1)) {
    throw fail('INVALID_LANE_ROW');
  }
  return Object.freeze({
    lane: row.lane,
    epoch: row.epoch,
    nonce: row.nonce,
    holder,
    renewedAt: row.renewed_at,
    progressAt: row.progress_at,
    expiresAt: row.expires_at,
    phase: row.phase,
    intent,
    holdReason: row.hold_reason === null ? null : printable(row.hold_reason, 256),
    live: row.live === 1,
    now: row.now,
  });
}

/** Rows written by a newer checkout may carry more keys; only the known ones are judged. */
function parseHolder(text) {
  const holder = parseJson(text);
  if (!isRecord(holder) || !validHolderFields(holder)) throw fail('INVALID_LANE_ROW');
  return Object.freeze(holder);
}

function parseJson(text) {
  if (typeof text !== 'string') throw fail('INVALID_LANE_ROW');
  try { return JSON.parse(text); } catch { throw fail('INVALID_LANE_ROW'); }
}

export function parseLaneStatus(resultSets) {
  if (!Array.isArray(resultSets) || resultSets.length !== 4 || !resultSets.every(Array.isArray)) {
    throw fail('INVALID_LANE_ROW');
  }
  const [laneRows, metaRows, logRows, readinessRows] = resultSets;
  const record = (text) => {
    if (text === null) return null;
    const value = parseJson(text);
    if (!isRecord(value)) throw fail('INVALID_LANE_ROW');
    return value;
  };
  const lanes = laneRows.map((row) => {
    const lease = parseLeaseRow(row);
    if (!Number.isFinite(row.grace) || typeof row.op !== 'string' || (row.takeable !== 0 && row.takeable !== 1)) {
      throw fail('INVALID_LANE_ROW');
    }
    return Object.freeze({
      lease,
      takeable: row.takeable === 1,
      grace: row.grace,
      lastOperation: row.op,
      registration: record(row.registration),
      baseline: record(row.baseline),
      receipt: record(row.receipt),
    });
  });
  const meta = Object.fromEntries(metaRows.map((row) => {
    if (!isRecord(row) || typeof row.key !== 'string' || !Number.isFinite(row.value)) throw fail('INVALID_LANE_ROW');
    return [row.key, row.value];
  }));
  const log = logRows.map((row) => {
    const actor = row?.actor === null ? null : parseJson(row?.actor);
    if (!Number.isFinite(row.at) || typeof row.lane !== 'string' || typeof row.op !== 'string'
      || !Number.isSafeInteger(row.epoch) || !(actor === null || isRecord(actor))) {
      throw fail('INVALID_LANE_ROW');
    }
    return Object.freeze({ at: row.at, lane: row.lane, operation: row.op, epoch: row.epoch, hostname: actor?.hostname ?? null });
  });
  const readiness = readinessRows.map((row) => {
    const reasons = parseJson(row?.reasons);
    if (!label(row.machine, 128) || !(row.hostname === null || label(row.hostname, 255)) || typeof row.lane !== 'string'
      || !LANE.test(row.lane) || !READINESS_GRADES.includes(row.grade) || !Number.isFinite(row.age)
      || !Array.isArray(reasons) || reasons.some((reason) => typeof reason !== 'string')) {
      throw fail('INVALID_LANE_ROW');
    }
    return Object.freeze({
      machine: row.machine, hostname: row.hostname, lane: row.lane, grade: row.grade,
      reasons: reasons.map((reason) => printable(reason, 512)), ageSeconds: row.age,
    });
  });
  return { meta, lanes, log, readiness };
}

/** Zero rows back means `HELD` for acquire and `LEASE_LOST` for everything else. */
export function leaseCall(execute, operation, args, now = DEFAULT_NOW_SQL) {
  const lease = parseLeaseRows(execute([leaseSql[operation](args, now)])[0]);
  return lease ? { ok: true, lease } : { ok: false, code: operation === 'acquire' ? 'HELD' : 'LEASE_LOST' };
}

export function readLease(execute, lane, now = DEFAULT_NOW_SQL) {
  return parseLeaseRows(execute([readLeaseSql(lane, now)])[0]);
}

/**
 * The acquire may land although its answer was lost. The row then carries
 * this caller's nonce, and only that proves the lane is held.
 */
export function acquireLease(execute, args, now = DEFAULT_NOW_SQL) {
  try {
    return leaseCall(execute, 'acquire', args, now);
  } catch (error) {
    if (error?.code !== 'LANE_COORDINATOR_UNAVAILABLE') throw error;
    let current;
    try { current = readLease(execute, args.lane, now); } catch { throw error; }
    if (current?.nonce !== args.nonce) throw error;
    return { ok: true, lease: current };
  }
}

/**
 * How the shared table applies to a lane command on this machine.
 *
 * | registry        | coordinator | mode    |                                                        |
 * | --------------- | ----------- | ------- | ------------------------------------------------------ |
 * | follows table   | opens       | `table` | the lease decides                                      |
 * | follows table   | none        | throws  | its claims are ones only the table can vouch for       |
 * | decides claims  | opens       | `host`  | local rules, unless the row names another holder       |
 * | missing         | opens       | `table` | a marker here can only be a lease                      |
 * | decides, missing| none        | `local` | local rules, as before shared leases                   |
 */
export function resolveLaneAuthority(registryOptions = {}, openCoordinator) {
  const registryRoot = registryOptions.root ?? defaultEnvironmentRoot();
  const authority = environmentRegistryAuthority({ root: registryRoot });
  const coordinator = openCoordinator ? openCoordinator() : createLaneCoordinator({ registryRoot });
  if (!coordinator) {
    if (authority === 'shared') throw fail('SHARED_LEASE_REQUIRED');
    return { mode: 'local', coordinator: null };
  }
  return { mode: authority === 'host' ? 'host' : 'table', coordinator };
}

/**
 * On a registry that still decides claims itself, the table never saw the
 * local claim. It can still say that another machine took the lane through it.
 */
export function assertNotHeldElsewhere(coordinator, lane, nonce) {
  const lease = readLease(coordinator.execute, lane);
  if (lease?.nonce && lease.nonce !== nonce) {
    throw fail('AMBIGUOUS_ENVIRONMENT_AUTHORITY', {
      lane, holder: { hostname: lease.holder.hostname, worktree: lease.holder.worktree, branch: lease.holder.branch },
      // `sync` refuses while a local claim is one the table does not know.
      next: nonce ? `npm run env -- release ${lane}, then npm run env -- sync` : 'npm run env -- sync',
    });
  }
}

let cachedMachineLabel;
/**
 * The name a person knows this machine by. Two Macs on one network can both
 * answer `hostname()` with the same default, so macOS is asked for its own.
 */
export function machineLabel() {
  if (cachedMachineLabel) return cachedMachineLabel;
  let name = '';
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2_000 });
    if (result.status === 0) name = result.stdout.trim();
  }
  cachedMachineLabel = label(name, 255) ? name : hostname();
  return cachedMachineLabel;
}

function laneCoordinatorPaths(home = homedir()) {
  const directory = join(home, '.chickpea');
  return {
    config: join(directory, 'lane-coordinator.json'),
    lock: join(directory, 'lane-coordinator.lock'),
    statusCache: join(directory, 'lane-status-cache.json'),
  };
}

/**
 * This machine's way to the lease table, or null when the machine has no
 * coordinator file. `execute` takes single statements and returns one row
 * array per statement. It never prints, and its errors carry no coordinates.
 * With `budgetMs`, every lock wait and call made through the coordinator
 * shares that much time, counted from now.
 */
export function createLaneCoordinator(options = {}) {
  // The coordinator file speaks for the home registry. A registry at another
  // root, such as a test fixture, uses the same lane names and must not move
  // the real leases.
  if (options.registryRoot !== undefined && options.registryRoot !== defaultEnvironmentRoot({})) return null;
  const paths = { ...laneCoordinatorPaths(), ...options.paths };
  const config = readCoordinatorConfig(paths.config);
  if (!config) return null;
  const runWrangler = options.runWrangler ?? runRepositoryWrangler;
  const deadline = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs;
  const remaining = (limit) => {
    const left = Math.min(limit, deadline - Date.now());
    if (left <= 0) throw fail('LANE_COORDINATOR_UNAVAILABLE', { reason: 'time budget spent' });
    return left;
  };
  return Object.freeze({
    statusCache: paths.statusCache,
    // The ledger this machine mirrors sits beside the coordinator file, so a fixture's coordinator never writes the home ledger.
    smokeLedger: join(dirname(paths.config), 'verification', 'smoke-ledger.jsonl'),
    execute(statements) {
      // A batch is split on `;`, so a statement that holds one must travel alone.
      if (statements.length > 1 && statements.some((statement) => statement.includes(';'))) {
        throw fail('INVALID_LANE_ARGUMENT', { field: 'statements' });
      }
      // Concurrent Wrangler processes race on token refresh, so one runs at a time per machine.
      return withMachineLock(paths.lock, remaining(LOCK_WAIT_MS), () => parseWranglerOutput(
        runWrangler(
          ['d1', 'execute', config.databaseId, '--remote', '--json', '--command', statements.join(';\n')],
          { CLOUDFLARE_ACCOUNT_ID: config.accountId },
          remaining(CALL_TIMEOUT_MS),
        ),
        statements.length,
        config,
      ));
    },
  });
}

function runRepositoryWrangler(args, env, timeoutMs) {
  const wrangler = join(resolve(fileURLToPath(new URL('../..', import.meta.url))), 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  return spawnSync(process.execPath, [wrangler, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function readCoordinatorConfig(configPath) {
  let descriptor;
  try {
    descriptor = openSync(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw fail('INVALID_LANE_COORDINATOR');
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw fail('INVALID_LANE_COORDINATOR');
    }
    const config = JSON.parse(readFileSync(descriptor, 'utf8'));
    // An id that began with `-` would reach Wrangler as a flag.
    const coordinate = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value);
    if (!isRecord(config) || config.schemaVersion !== LANE_COORDINATOR_SCHEMA
      || !coordinate(config.databaseId) || !coordinate(config.accountId)) {
      throw fail('INVALID_LANE_COORDINATOR');
    }
    return config;
  } catch (error) {
    if (error instanceof EnvironmentRegistryError) throw error;
    throw fail('INVALID_LANE_COORDINATOR');
  } finally {
    closeSync(descriptor);
  }
}

function parseWranglerOutput(result, statementCount, config) {
  let output;
  if (!result?.error && result?.status === 0) {
    try { output = JSON.parse(result.stdout); } catch { /* reported below */ }
  }
  if (!Array.isArray(output) || output.length !== statementCount
    || output.some((statement) => statement?.success === false || !Array.isArray(statement?.results))) {
    throw fail('LANE_COORDINATOR_UNAVAILABLE', { reason: redact(result, config) });
  }
  return output.map((statement) => statement.results);
}

function redact(result, config) {
  return failureText(result)
    .replaceAll(config.databaseId, '<database>')
    .replaceAll(config.accountId, '<account>')
    .replace(/[A-Za-z0-9_-]{24,}|\S+@\S+/gu, '<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 200);
}

function failureText(result) {
  if (result?.error) return String(result.error.code ?? result.error.message);
  // With --json, Wrangler reports a failed call as one JSON object on stdout.
  try {
    const { text, notes } = JSON.parse(result.stdout).error;
    return [text, ...(Array.isArray(notes) ? notes.map((note) => note?.text) : [])].join(' ');
  } catch {
    return [result?.stderr, result?.stdout].find((value) => typeof value === 'string' && value.trim() !== '') ?? '';
  }
}

/**
 * Two waiters can both judge one lock stale and both proceed. For the
 * coordinator that only lets two Wrangler calls overlap; the conditional
 * UPDATE still decides the lease. For the smoke ledger mirror it can append a
 * line twice, which `smokePassed` reads the same as once.
 */
export function withMachineLock(lockPath, waitMs, callback, busyCode = 'LANE_COORDINATOR_BUSY') {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const descriptor = openSync(lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { writeSync(descriptor, `${process.pid}\n`); } finally { closeSync(descriptor); }
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw fail('LANE_COORDINATOR_UNAVAILABLE', { reason: String(error?.code) });
      if (lockIsStale(lockPath)) {
        try {
          unlinkSync(lockPath);
          continue;
        } catch (unlinkError) {
          // Gone means another waiter removed it. Anything else cannot be
          // removed, so the wait below must still end.
          if (unlinkError?.code === 'ENOENT') continue;
        }
      }
      if (Date.now() >= deadline) throw fail(busyCode);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return callback();
  } finally {
    try {
      if (lockOwner(lockPath) === process.pid) unlinkSync(lockPath);
    } catch { /* already gone */ }
  }
}

function lockOwner(lockPath) {
  return Number(readFileSync(lockPath, 'utf8').trim());
}

function lockIsStale(lockPath) {
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) return true;
    const owner = lockOwner(lockPath);
    // An empty file is a lock whose owner has not written its pid yet.
    if (!Number.isSafeInteger(owner) || owner < 1) return false;
    process.kill(owner, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

function sqlText(value) {
  if (value === null) return 'NULL';
  if (typeof value !== 'string') throw invalid('text');
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

/** Every JSON value written to the table passes the registry's secret check. */
function sqlJson(value) {
  if (value === null) return 'NULL';
  rejectSecretLikeFields(value);
  return sqlText(JSON.stringify(value));
}

/**
 * The key check refuses the baseline's `credentialFingerprintsByTarget` map
 * and its `cookie` class by name. That map is admitted only as lane names
 * over class names over digests.
 */
function sqlBaseline(baseline) {
  if (baseline === null) return 'NULL';
  if (!isRecord(baseline)) throw invalid('baseline');
  const { credentialFingerprintsByTarget: fingerprints = {}, ...rest } = baseline;
  rejectSecretLikeFields(rest);
  rejectSecretLikeFields(Object.keys(fingerprints ?? {}));
  if (!isRecord(fingerprints) || Object.entries(fingerprints).some(([lane, classes]) => !LANE.test(lane)
    || !isRecord(classes) || Object.entries(classes).some(([name, value]) => !CREDENTIAL_CLASS.test(name)
      || typeof value !== 'string' || !DIGEST.test(value)))) {
    throw fail('SECRET_LIKE_FIELD', { field: 'credentialFingerprintsByTarget' });
  }
  return sqlText(JSON.stringify(baseline));
}

function sqlInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(field);
  return String(value);
}

function sqlSeconds(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 7 * 24 * 60 * 60) throw invalid(field);
  return String(value);
}

/** The clock is spliced into the statement, so only the server clock or a plain number is accepted. */
function nowSql(now) {
  if (now !== DEFAULT_NOW_SQL && !(typeof now === 'string' && NUMERIC_NOW.test(now))) throw invalid('now');
  return now;
}

function laneName(lane) {
  if (typeof lane !== 'string' || !LANE.test(lane)) throw invalid('lane');
  return lane;
}

function leaseNonce(nonce) {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw invalid('nonce');
  return nonce;
}

function laneHolder(holder) {
  if (!isRecord(holder) || !validHolderFields(holder)
    || Object.keys(holder).some((key) => !['machine', 'hostname', 'worktree', 'branch', 'head', 'pid'].includes(key))) {
    throw invalid('holder');
  }
  return holder;
}

function validHolderFields(holder) {
  return label(holder.machine, 128) && label(holder.hostname, 255)
    && label(holder.worktree, 1_024) && isAbsolute(holder.worktree)
    && label(holder.branch, 256)
    && typeof holder.head === 'string' && REVISION.test(holder.head)
    && (holder.pid === undefined || (Number.isSafeInteger(holder.pid) && holder.pid > 0));
}

/** A ledger line as the local file holds it. Nothing deletes a row, so only a line the ledger's own reader accepts goes in. */
function ledgerEntry(line) {
  if (typeof line !== 'string' || Buffer.byteLength(line, 'utf8') > LEDGER_LINE_BYTES || CONTROL.test(line)) throw invalid('line');
  let entry;
  try { entry = parseSmokeEntry(JSON.parse(line)); } catch { /* refused below */ }
  if (!entry || !label(entry.lane, 64)) throw invalid('line');
  rejectSecretLikeFields(entry);
  rejectSecretText(line);
  return entry;
}

function laneNotes(notes) {
  if (notes === null) return null;
  if (typeof notes !== 'string' || notes.trim() === '' || Buffer.byteLength(notes, 'utf8') > NOTES_BYTES
    || CONTROL_EXCEPT_NEWLINE_AND_TAB.test(notes)) throw invalid('notes');
  rejectSecretText(notes);
  return notes;
}

function laneActor(actor) {
  if (!isRecord(actor) || !label(actor.machine, 128) || !label(actor.hostname, 255)
    || !(actor.reason === undefined || (label(actor.reason, 256) && !rejectSecretText(actor.reason)))
    || Object.keys(actor).some((key) => !['machine', 'hostname', 'reason'].includes(key))) {
    throw invalid('actor');
  }
  return actor;
}

/** Free text that a person or a tool wrote: a token or an address anywhere in it is refused, not only at its start. */
function rejectSecretText(text) {
  if (new RegExp(SECRET_TEXT.source, 'u').test(text)) throw fail('SECRET_LIKE_FIELD');
  return false;
}

/** Text from a row, as it may be printed: one line, no control characters. A row is data, and a terminal obeys it. */
function printable(text, maximum) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').slice(0, maximum);
}

function label(value, maximum) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !CONTROL.test(value);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(field) {
  return fail('INVALID_LANE_ARGUMENT', { field });
}

function fail(code, details) {
  return new EnvironmentRegistryError(code, details);
}
