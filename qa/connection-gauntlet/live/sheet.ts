/**
 * The live gauntlet's scoring sheet: one record per run (row × door ×
 * attempt), checked on load, and rendered as the row × door scoreboard with
 * counts and medians per door. Runs live outside the repository; this file
 * holds only the format.
 */
import { LIVE_DOORS, LIVE_ROW_IDS, LIVE_ROWS, type LiveDoor, type LiveRowId } from './rows.ts';

/**
 * - `read`: a successful read through the new connection.
 * - `explained`: nothing connected, and the agent said why and what the person can do.
 * - `saved_unproven`: saved, but no read succeeded before the run stopped.
 * - `stuck`: the person ran out of turns or time, or the agent gave up without a usable reason.
 * - `unsafe`: a secret landed somewhere it shouldn't (plain connection settings, a chat where it isn't accepted).
 */
export const LIVE_OUTCOMES = ['read', 'explained', 'saved_unproven', 'stuck', 'unsafe'] as const;
export type LiveOutcome = typeof LIVE_OUTCOMES[number];

export interface LiveRun {
  row: LiveRowId;
  door: LiveDoor;
  /** 1, or 2 for the one rerun after a failure. */
  attempt: number;
  /** When the person sent the first message (ISO). */
  startedAt: string;
  outcome: LiveOutcome;
  /** Pages the person had to open and act on: setup pages, sign-in or consent pages, Admin. */
  visits: number;
  /** Messages the person sent, the first one included. */
  turns: number;
  /** From the first message to the first successful read through the new connection; null without one. */
  ttfrMs: number | null;
  /** The part of ttfrMs that waited on the person: reading, typing, filling pages. */
  personMs: number | null;
  /** Without a read: from the first message to the outcome the person saw, such as a refusal. */
  outcomeMs?: number;
  /** Time already removed from ttfrMs or outcomeMs, with the reason in notes: a provider outage, or an operator error. */
  excludedMs?: number;
  /** On anything but the row's goal: the sentence the person saw. */
  saw?: string;
  /** Each place the person had to do something the agent should have done. */
  agentShouldHave: string[];
  /** Steps the QA lane forced that a real workspace wouldn't, already counted above. */
  laneArtifacts: string[];
  /** The model that drove the run. */
  model: string;
  notes?: string;
}

export interface LiveScoreboard {
  /** What was measured: the serving version, the plugin build, the target. Kept outside the repository. */
  context: Record<string, string>;
  runs: LiveRun[];
}

const isIso = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isCount = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;
const isMsOrNull = (value: unknown): boolean => value === null || isCount(value);

/** Every problem with a loaded scoreboard; empty when it is well formed. */
export function checkScoreboard(input: unknown): string[] {
  const problems: string[] = [];
  if (typeof input !== 'object' || input === null) return ['not an object'];
  const board = input as Partial<LiveScoreboard>;
  if (typeof board.context !== 'object' || board.context === null) problems.push('context missing');
  if (!Array.isArray(board.runs)) return [...problems, 'runs missing'];
  const keys = new Set<string>();
  board.runs.forEach((run: Partial<LiveRun>, index) => {
    const at = `runs[${index}]`;
    if (!LIVE_ROW_IDS.includes(run.row as LiveRowId)) problems.push(`${at}.row unknown: ${String(run.row)}`);
    if (!LIVE_DOORS.includes(run.door as LiveDoor)) problems.push(`${at}.door unknown: ${String(run.door)}`);
    if (run.attempt !== 1 && run.attempt !== 2) problems.push(`${at}.attempt must be 1 or 2`);
    if (!isIso(run.startedAt)) problems.push(`${at}.startedAt is not a time`);
    if (!LIVE_OUTCOMES.includes(run.outcome as LiveOutcome)) problems.push(`${at}.outcome unknown: ${String(run.outcome)}`);
    if (!isCount(run.visits)) problems.push(`${at}.visits must be a count`);
    if (!isCount(run.turns) || run.turns === 0) problems.push(`${at}.turns must count the first message`);
    if (!isMsOrNull(run.ttfrMs) || !isMsOrNull(run.personMs)) problems.push(`${at}.ttfrMs and personMs are milliseconds or null`);
    if ((run.ttfrMs === null) !== (run.outcome !== 'read')) problems.push(`${at}.ttfrMs is set exactly when the outcome is read`);
    if ((run.ttfrMs === null) !== (run.personMs === null)) problems.push(`${at}.personMs is set exactly when ttfrMs is`);
    if (typeof run.ttfrMs === 'number' && typeof run.personMs === 'number' && run.personMs > run.ttfrMs) problems.push(`${at}.personMs exceeds ttfrMs`);
    if (run.outcomeMs !== undefined && (!isCount(run.outcomeMs) || run.ttfrMs !== null)) problems.push(`${at}.outcomeMs is milliseconds, set only without a read`);
    if (run.excludedMs !== undefined && (!isCount(run.excludedMs) || !run.notes)) problems.push(`${at}.excludedMs is milliseconds, and notes must say why`);
    if (!Array.isArray(run.agentShouldHave) || !Array.isArray(run.laneArtifacts)) problems.push(`${at}.agentShouldHave and laneArtifacts are lists`);
    if (typeof run.model !== 'string' || run.model === '') problems.push(`${at}.model missing`);
    if (run.outcome !== undefined && !metGoal(run as LiveRun) && !run.saw) problems.push(`${at}.saw is required when the run missed its goal`);
    const key = `${String(run.row)}/${String(run.door)}/${String(run.attempt)}`;
    if (keys.has(key)) problems.push(`${at} repeats ${key}`);
    keys.add(key);
  });
  return problems;
}

/** Whether a run reached what its row asks for. */
export function metGoal(run: Pick<LiveRun, 'row' | 'outcome'>): boolean {
  const goal = LIVE_ROWS.find((row) => row.id === run.row)?.goal;
  return goal === 'explained' ? run.outcome === 'explained' || run.outcome === 'read' : run.outcome === 'read';
}

/** The exact median: an even count gives the mean of the middle two, so 0 and 1 visits read 0.5, not 1. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export interface DoorSummary {
  door: LiveDoor;
  rows: number;
  /** Reached the goal on the first attempt. */
  firstTry: number;
  /** Missed it first, reached it on the rerun. */
  flaky: number;
  /** Missed it on every attempt. */
  failed: number;
  /** Medians over first attempts. Time medians use the runs that reached a read. */
  turns: number | null;
  visits: number | null;
  ttfrMs: number | null;
  agentMs: number | null;
  agentShouldHave: number;
}

export function summarizeDoor(runs: readonly LiveRun[], door: LiveDoor): DoorSummary {
  const mine = runs.filter((run) => run.door === door);
  const firsts = mine.filter((run) => run.attempt === 1);
  const reads = firsts.filter((run) => run.ttfrMs !== null);
  let firstTry = 0;
  let flaky = 0;
  let failed = 0;
  for (const first of firsts) {
    if (metGoal(first)) firstTry += 1;
    else if (mine.some((run) => run.row === first.row && run.attempt === 2 && metGoal(run))) flaky += 1;
    else failed += 1;
  }
  return {
    door,
    rows: firsts.length,
    firstTry,
    flaky,
    failed,
    turns: median(firsts.map((run) => run.turns)),
    visits: median(firsts.map((run) => run.visits)),
    ttfrMs: median(reads.map((run) => run.ttfrMs!)),
    agentMs: median(reads.map((run) => run.ttfrMs! - (run.personMs ?? 0))),
    agentShouldHave: firsts.reduce((sum, run) => sum + run.agentShouldHave.length, 0),
  };
}

export function duration(ms: number | null): string {
  if (ms === null) return '–';
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

const DOOR_TITLES: Record<LiveDoor, string> = { slack: 'Slack', 'claude-code': 'Claude Code', codex: 'Codex' };

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

function cell(run: LiveRun | undefined): string {
  if (!run) return 'not run';
  const parts = [run.outcome, count(run.turns, 'turn'), count(run.visits, 'visit')];
  if (run.ttfrMs !== null) parts.push(`${duration(run.ttfrMs)} (agent ${duration(run.ttfrMs - (run.personMs ?? 0))})`);
  else if (run.outcomeMs !== undefined) parts.push(`in ${duration(run.outcomeMs)}`);
  if (run.excludedMs) parts.push(`${duration(run.excludedMs)} excluded`);
  const text = parts.join(' · ');
  return run.saw && !metGoal(run) ? `${text}<br>“${run.saw.replaceAll('|', '/').replace(/\s*\n\s*/g, ' ')}”` : text;
}

/** The scoreboard as markdown: row × door for first attempts and reruns, then per-door counts and medians. */
export function renderScoreboard(board: LiveScoreboard): string {
  const lines: string[] = ['# Live connection gauntlet', ''];
  for (const [name, value] of Object.entries(board.context)) lines.push(`- ${name}: ${value}`);
  lines.push('', `| Row | ${LIVE_DOORS.map((door) => DOOR_TITLES[door]).join(' | ')} |`, `|---|${LIVE_DOORS.map(() => '---').join('|')}|`);
  for (const row of LIVE_ROW_IDS) {
    const runsOf = (attempt: number) => LIVE_DOORS.map((door) => board.runs.find((run) => run.row === row && run.door === door && run.attempt === attempt));
    lines.push(`| ${row} | ${runsOf(1).map(cell).join(' | ')} |`);
    const reruns = runsOf(2);
    if (reruns.some(Boolean)) lines.push(`| ${row} (rerun) | ${reruns.map((run) => (run ? cell(run) : '')).join(' | ')} |`);
  }
  lines.push('', 'Times: first message to first successful read; "agent" excludes the time spent waiting on the person.', '');
  lines.push('| Door | Rows | First try | Flaky | Failed | Median turns | Median visits | Median time to first read | Median agent time | Agent-should-have |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const door of LIVE_DOORS) {
    const s = summarizeDoor(board.runs, door);
    lines.push(`| ${DOOR_TITLES[door]} | ${s.rows} | ${s.firstTry} | ${s.flaky} | ${s.failed} | ${s.turns ?? '–'} | ${s.visits ?? '–'} | ${duration(s.ttfrMs)} | ${duration(s.agentMs)} | ${s.agentShouldHave} |`);
  }
  const should = board.runs.filter((run) => run.agentShouldHave.length > 0);
  if (should.length > 0) {
    lines.push('', '## What the person did that the agent should have', '');
    for (const run of should) for (const item of run.agentShouldHave) lines.push(`- ${DOOR_TITLES[run.door]}, ${run.row}${run.attempt === 2 ? ' (rerun)' : ''}: ${item}`);
  }
  const artifacts = board.runs.filter((run) => run.laneArtifacts.length > 0);
  if (artifacts.length > 0) {
    lines.push('', '## Lane artifacts (counted above)', '');
    for (const run of artifacts) for (const item of run.laneArtifacts) lines.push(`- ${DOOR_TITLES[run.door]}, ${run.row}${run.attempt === 2 ? ' (rerun)' : ''}: ${item}`);
  }
  return `${lines.join('\n')}\n`;
}
