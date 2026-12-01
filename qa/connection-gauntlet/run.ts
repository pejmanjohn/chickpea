/**
 * The connection gauntlet: every scenario through every door, in process,
 * against the synthetic target. No LLM and no network.
 *
 *   npm run gauntlet                      print the scoreboard
 *   npm run gauntlet -- --only mcp-open   only these scenario ids (comma separated)
 *   npm run gauntlet -- --check           also fail when a verdict differs from the manifest's `today`,
 *                                         or a full run differs from baseline.md
 *   npm run gauntlet -- --write           also rewrite baseline.md
 *   npm run gauntlet -- --json            print JSON instead of the table
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runDoor, type Cell } from './doors.ts';
import { createDoorFixture, TARGET_IS_LIVE, TARGET_ORIGIN, withTargetNetwork } from './harness.ts';
import { DOORS, SCENARIOS, expectationAt, type Door, type Expectation, type Scenario, type Verdict } from './scenarios.ts';
import { createGauntletTarget, memoryTargetState } from './target/app.ts';
import { GAUNTLET } from './target/credentials.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(HERE, 'baseline.md');
const CELL_TIMEOUT_MS = 30_000;

interface Row extends Cell {
  scenario: string;
  door: Door;
  verdict: Verdict | 'error';
  was: Verdict;
}

export function verdictOf(expected: Expectation, cell: Cell): Verdict {
  if (expected.outcome === 'n/a' || cell.outcome === 'n/a') return 'n/a';
  if (cell.outcome === 'unsupported') return 'unsupported';
  if (expected.failIf?.includes(cell.code)) return 'fail';
  if (cell.outcome === expected.outcome) {
    const told = expected.says === undefined || expected.says.test(cell.sentence);
    return (expected.code === undefined || expected.code === cell.code) && told ? 'pass' : 'partial';
  }
  // Saved but unproven when a proven save was expected; or refused for another reason than expected.
  if (expected.outcome === 'connected' && (cell.outcome === 'saved_unverified' || cell.outcome === 'saved_pending')) return 'partial';
  // Kept unused where a refusal was expected: nothing reaches the service with it, as with a refusal for another reason.
  if (expected.outcome === 'refused' && cell.outcome === 'saved_pending') return 'partial';
  // Saved and in use without proof where it should wait unused.
  if (expected.outcome === 'saved_pending' && cell.outcome === 'saved_unverified') return 'partial';
  return 'fail';
}

async function runCell(scenario: Scenario, door: Door, index: number): Promise<Row> {
  const state = memoryTargetState();
  const target = createGauntletTarget(state);
  const f = await createDoorFixture(`${index}`);
  const was = scenario.today[door];
  try {
    const setDriftVersion = TARGET_IS_LIVE ? setLiveDriftVersion : (version: 1 | 2) => state.setDriftVersion(version);
    const setKeyRevoked = TARGET_IS_LIVE ? setLiveKeyRevoked : (revoked: boolean) => state.setKeyRevoked(revoked);
    const cell = await withTargetNetwork(target, () => withTimeout(
      runDoor(door, scenario, { f, setDriftVersion, setKeyRevoked }),
      CELL_TIMEOUT_MS,
    ));
    return { ...redacted(cell), scenario: scenario.id, door, verdict: verdictOf(expectationAt(scenario, door), cell), was };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { scenario: scenario.id, door, outcome: 'refused', code: 'runner_error', sentence: redact(message), verdict: 'error', was };
  } finally {
    target.closeStreams();
    f.close();
  }
}

async function setLiveDriftVersion(version: 1 | 2): Promise<void> {
  const response = await fetch(`${TARGET_ORIGIN}/control/drift`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gauntlet-control': GAUNTLET.controlToken },
    body: JSON.stringify({ version }),
  });
  if (!response.ok) throw new Error(`drift switch answered ${response.status}`);
}

async function setLiveKeyRevoked(revoked: boolean): Promise<void> {
  const response = await fetch(`${TARGET_ORIGIN}/control/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gauntlet-control': GAUNTLET.controlToken },
    body: JSON.stringify({ revoked }),
  });
  if (!response.ok) throw new Error(`revoke switch answered ${response.status}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`cell timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** The synthetic secrets, named, so a door that echoes one shows up in the output. */
const SECRETS = Object.entries(GAUNTLET).filter(([name]) => name !== 'controlToken') as Array<[string, string]>;
function redact(text: string): string {
  return SECRETS.reduce((current, [name, value]) => current.replaceAll(value, `[${name}]`), text);
}
function redacted(cell: Cell): Cell {
  return { ...cell, sentence: redact(cell.sentence) };
}

/** The scoreboard. It names no commit, so the same tree always writes the same baseline.md. */
function table(rows: Row[]): string {
  const escape = (text: string) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
  const lines = [
    `# Connection gauntlet scoreboard`,
    '',
    `Target ${TARGET_IS_LIVE ? 'deployed' : 'in process'}. Regenerate with \`npm run gauntlet -- --write\`; never hand-edit or hand-merge this file.`,
    '',
    summary(rows),
    '',
    '| Scenario | Door | Verdict | Outcome | Code | What the person sees |',
    '|---|---|---|---|---|---|',
    ...rows.map((row) => `| ${row.scenario} | ${row.door} | ${row.verdict} | ${row.outcome} | ${escape(row.code)} | ${escape(row.sentence) || ' '} |`),
  ];
  return lines.join('\n') + '\n';
}

function summary(rows: Row[]): string {
  const verdicts: Array<Verdict | 'error'> = ['pass', 'partial', 'fail', 'unsupported', 'error', 'n/a'];
  const count = (door: Door | undefined, verdict: Verdict | 'error') =>
    rows.filter((row) => (door === undefined || row.door === door) && row.verdict === verdict).length;
  return [
    `| Door | ${verdicts.join(' | ')} |`,
    `|---|${verdicts.map(() => '---').join('|')}|`,
    ...DOORS.map((door) => `| ${door} | ${verdicts.map((verdict) => count(door, verdict)).join(' | ')} |`),
    `| all | ${verdicts.map((verdict) => count(undefined, verdict)).join(' | ')} |`,
  ].join('\n');
}

async function main(argv: string[]): Promise<number> {
  const flag = (name: string) => argv.includes(name);
  const onlyIndex = argv.indexOf('--only');
  const only = onlyIndex >= 0 ? new Set((argv[onlyIndex + 1] ?? '').split(',').filter(Boolean)) : undefined;
  const scenarios = only ? SCENARIOS.filter((scenario) => only.has(scenario.id)) : SCENARIOS;
  if (only && scenarios.length !== only.size) {
    console.error(`Unknown scenario id: ${[...only].filter((id) => !SCENARIOS.some((scenario) => scenario.id === id)).join(', ')}`);
    return 2;
  }
  const started = Date.now();
  // Core logs warnings meant for operators; the scoreboard is the output here.
  const quiet = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of Object.keys(quiet) as Array<keyof typeof quiet>) console[name] = () => undefined;
  const rows: Row[] = [];
  try {
    let index = 0;
    for (const scenario of scenarios) {
      for (const door of DOORS) rows.push(await runCell(scenario, door, ++index));
    }
  } finally {
    Object.assign(console, quiet);
  }
  const commit = execFileSync('git', ['rev-parse', '--short=9', 'HEAD'], { cwd: HERE, encoding: 'utf8' }).trim();
  if (flag('--json')) {
    console.log(JSON.stringify({ commit, rows }, null, 2));
  } else {
    process.stdout.write(table(rows));
    console.log(`\n${rows.length} cells in ${((Date.now() - started) / 1000).toFixed(1)} s, Core ${commit}.`);
  }
  if (flag('--write')) {
    if (only || TARGET_IS_LIVE) {
      console.error('--write needs the full in-process run; drop --only and GAUNTLET_TARGET.');
      return 2;
    }
    writeFileSync(BASELINE, table(rows));
    console.log('Wrote baseline.md.');
  }
  const errors = rows.filter((row) => row.verdict === 'error');
  for (const row of errors) console.error(`error: ${row.scenario} at ${row.door}: ${row.sentence}`);
  const changed = rows.filter((row) => row.verdict !== row.was);
  if (flag('--check') && changed.length > 0) {
    console.error(`\n${changed.length} verdicts differ from the manifest's \`today\`:`);
    for (const row of changed) console.error(`  ${row.scenario} at ${row.door}: ${row.was} -> ${row.verdict}`);
    return 1;
  }
  if (flag('--check') && !only && !TARGET_IS_LIVE && readFileSync(BASELINE, 'utf8') !== table(rows)) {
    console.error('\nbaseline.md differs from this run. Regenerate it with `npm run gauntlet -- --write`.');
    return 1;
  }
  return errors.length > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
// An open stream or socket must not keep a finished run alive.
process.exit();
