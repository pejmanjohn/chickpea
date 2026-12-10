/**
 * The smoke ledger across machines (docs/design/lane-leases.md, "Lane state").
 * The shared `smoke_ledger` table holds every machine's lines. Each machine's
 * smoke-ledger.jsonl stays the file that `readSmokeLedger` and Cloud's pin
 * check read. This module only ever appends to that file.
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { defaultEnvironmentRoot } from './environment-registry.mjs';
import {
  createLaneCoordinator,
  machineLabel,
  parseLedgerRows,
  smokeLedgerAppendSql,
  smokeLedgerReadSql,
  withMachineLock,
} from './lane-lease.mjs';
import { parseSmokeEntry } from './smoke-ledger.mjs';

const CURSOR_SCHEMA = 'chickpea-smoke-ledger-mirror/v1';
/** A lane command carries at most this many new lines, so a long ledger never fills one answer. */
const MIRROR_PAGE = 50;
const SYNC_PAGE = 200;
/** One Wrangler call takes its statements as one argument, which Linux caps at 128 KiB. */
const UPLOAD_CHARS = 48_000;
const LOCK_WAIT_MS = 10_000;
/** The lock is held for one local append, so a lane command that finds it busy for this long skips the mirror. */
const MIRROR_LOCK_WAIT_MS = 2_000;
const SHARE_BUDGET_MS = 30_000;

const digest = (line) => `sha256:${createHash('sha256').update(line).digest('hex')}`;

/**
 * What one lane sync asks the table for, and what it does with the answer.
 * Null when the coordinator mirrors no ledger. `apply` never throws: a ledger
 * problem must not stop a lane command, so it comes back as an error code.
 */
export function openSmokeLedgerMirror(coordinator, lockWaitMs = MIRROR_LOCK_WAIT_MS) {
  const file = coordinator.smokeLedger;
  if (!file) return null;
  const cursor = readCursor(file);
  return {
    sql: smokeLedgerReadSql({ from: Math.max(1, cursor.through), limit: MIRROR_PAGE + (cursor.through > 0 ? 1 : 0) }),
    apply(rows) {
      try {
        const page = parseLedgerRows(rows);
        if (cursor.through > 0) {
          // The row the cursor names must still be there, unchanged. If not, the table was restored or rebuilt, and the mirror starts over.
          const anchor = page.shift();
          if (anchor?.id !== cursor.through || digest(anchor.line) !== cursor.digest) {
            writeCursor(file, null);
            return { mirrored: 0 };
          }
        }
        return page.length === 0 ? { mirrored: 0 } : mirrorRows(file, page, lockWaitMs);
      } catch (error) {
        return { mirrored: 0, error: error?.code ?? 'SMOKE_LEDGER_UNWRITABLE' };
      }
    },
  };
}

/**
 * `npm run env -- lanes ledger-sync [--import]`: the full pass. It reads the
 * whole table, with `importLocal` first sends the local lines the table lacks,
 * then appends the table's lines that the local file lacks.
 */
export function syncSmokeLedger(coordinator, { importLocal = false, machine } = {}) {
  const file = coordinator.smokeLedger;
  const rows = readRowsAfter(coordinator, 0);
  let sent;
  if (importLocal) {
    sent = sendLines(coordinator, localOnlyLines(file, rows), machine ?? machineLabel());
    rows.push(...readRowsAfter(coordinator, rows.at(-1)?.id ?? 0));
  }
  const { mirrored } = mirrorRows(file, rows);
  return {
    ledger: file,
    shared: rows.length,
    local: readLines(file).length,
    mirrored,
    ...(sent ? { uploaded: sent.added, refused: sent.refused } : {}),
    localOnly: localOnlyLines(file, rows).length,
  };
}

/**
 * Sends one run's line after `verify:smoke` wrote it to `file`. It returns
 * whether the table has the line and the sentence to print, or null when this
 * machine shares no ledger or `file` is not the ledger it shares. A failure is
 * reported and never thrown: the run's result stands, and
 * `lanes ledger-sync --import` sends the line later.
 */
export function shareSmokeEntry(entry, file, {
  openCoordinator = () => createLaneCoordinator({ registryRoot: defaultEnvironmentRoot(), budgetMs: SHARE_BUDGET_MS }), machine,
} = {}) {
  try {
    const coordinator = openCoordinator();
    if (!coordinator?.smokeLedger || path.resolve(file) !== path.resolve(coordinator.smokeLedger)) return null;
    const { refused } = sendLines(coordinator, [{ line: JSON.stringify(entry), number: 1 }], machine ?? machineLabel());
    return refused.length === 0
      ? { shared: true, message: 'shared ledger: the line is in the shared table' }
      : { shared: false, message: `shared ledger: the line was refused (${refused[0].code}) and stays on this machine` };
  } catch (error) {
    return {
      shared: false,
      message: `shared ledger: the shared table did not take the line (${error?.code ?? 'ENVIRONMENT_COMMAND_FAILED'}); `
        + 'npm run env -- lanes ledger-sync --import sends it later',
    };
  }
}

function readRowsAfter(coordinator, id) {
  const rows = [];
  for (let after = id; ;) {
    const page = parseLedgerRows(coordinator.execute([smokeLedgerReadSql({ from: after + 1, limit: SYNC_PAGE })])[0]);
    rows.push(...page);
    if (page.length < SYNC_PAGE) return rows;
    after = page.at(-1).id;
  }
}

/** The well-formed local lines that `rows` lacks, each once, in file order, with its line number in the file. */
function localOnlyLines(file, rows) {
  const known = new Set(rows.map((row) => row.line));
  return readText(file).split('\n').flatMap((line, index) => {
    if (known.has(line) || !isLedgerLine(line)) return [];
    known.add(line);
    return [{ line, number: index + 1 }];
  });
}

function sendLines(coordinator, lines, machine) {
  const refused = [];
  const statements = lines.flatMap(({ line, number }) => {
    try {
      return [smokeLedgerAppendSql({ line, machine })];
    } catch (error) {
      if (!['SECRET_LIKE_FIELD', 'INVALID_LANE_ARGUMENT'].includes(error?.code)) throw error;
      refused.push({ line: number, code: error.code });
      return [];
    }
  });
  let added = 0;
  let batch = [];
  let size = 0;
  const send = () => {
    if (batch.length === 0) return;
    added += coordinator.execute(batch).reduce((count, inserted) => count + inserted.length, 0);
    batch = [];
    size = 0;
  };
  for (const statement of statements) {
    if (size + statement.length > UPLOAD_CHARS) send();
    batch.push(statement);
    size += statement.length;
  }
  send();
  return { added, refused };
}

/**
 * Appends the lines of `rows` that the file lacks, in row order, then moves
 * the cursor to the last row. The file is compared by content, so a pass that
 * died before it moved the cursor appends nothing twice.
 */
function mirrorRows(file, rows, lockWaitMs = LOCK_WAIT_MS) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withMachineLock(`${file}.lock`, lockWaitMs, () => {
    const text = readText(file);
    const present = new Set(text.split('\n'));
    const missing = rows.map((row) => row.line).filter((line) => {
      if (present.has(line) || !isLedgerLine(line)) return false;
      present.add(line);
      return true;
    });
    if (missing.length > 0) {
      // A file that ends inside a line gets its newline first, so the first mirrored line starts on its own.
      appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
    }
    if (rows.length > 0) writeCursor(file, rows.at(-1));
    return { mirrored: missing.length };
  }, 'SMOKE_LEDGER_BUSY');
}

function isLedgerLine(line) {
  try {
    return !/[\r\n]/u.test(line) && parseSmokeEntry(JSON.parse(line)) !== undefined;
  } catch {
    return false;
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function readLines(file) {
  return readText(file).split('\n').filter(Boolean);
}

const cursorPath = (file) => `${file}.mirror.json`;

function fileBytes(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * The cursor says that the file holds every ledger line through one table
 * row, and how long the file was then. The file only grows, so a shorter one
 * was replaced or restored, and the mirror starts over. So does a cursor that
 * is lost or unreadable.
 */
function readCursor(file) {
  try {
    const cursor = JSON.parse(readFileSync(cursorPath(file), 'utf8'));
    if (cursor?.schema === CURSOR_SCHEMA && Number.isSafeInteger(cursor.through) && cursor.through > 0
      && typeof cursor.digest === 'string' && Number.isSafeInteger(cursor.bytes) && fileBytes(file) >= cursor.bytes) {
      return { through: cursor.through, digest: cursor.digest };
    }
  } catch { /* read as the start */ }
  return { through: 0, digest: null };
}

function writeCursor(file, row) {
  const temporary = `${cursorPath(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({
    schema: CURSOR_SCHEMA, through: row?.id ?? 0, digest: row ? digest(row.line) : null, bytes: fileBytes(file),
  })}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, cursorPath(file));
}
