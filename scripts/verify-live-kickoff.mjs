#!/usr/bin/env node
/**
 * Live verification kickoff doctor.
 *
 *   npm run verify:live:kickoff -- [--lane amber|cobalt|violet|all] [--no-browser] [--no-start] [--json] [--profile P] [--env E]
 *
 * One pass before claiming a lane, changing nothing but starting a stopped
 * lane browser: host Node and node_modules, the
 * host reservation, source freshness against remote main, and for each lane its
 * health, claim, deploy profile and command, schema generation against the
 * candidate, actors, telemetry receipt, and whether its browser daemon is
 * signed in to Admin and Slack. It prints what needs a person in one list,
 * and records whether this machine can use each lane for `wait-claim any`
 * (lib/lane-readiness.mjs).
 * Exit 0 when the host is usable and at least one requested lane is ready.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { gatherKickoffFacts, kickoffReport, renderKickoff } from './lib/kickoff-doctor.mjs';
import { recordReadiness } from './lib/lane-readiness.mjs';
import { QA_LANES as LANES } from './lib/qa-lanes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'Usage: npm run verify:live:kickoff -- [--lane amber|cobalt|violet|all] [--no-browser] [--no-start] [--json] [--profile P] [--env E]\n';

export function parseArguments(argv) {
  const options = { lanes: LANES, browser: true, start: true, json: false, providerContext: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value.`);
      index += 1;
      return next;
    };
    if (flag === '--lane') {
      const lane = value();
      if (lane !== 'all' && !LANES.includes(lane)) throw new Error(`Choose a lane: ${LANES.join(', ')} or all.`);
      options.lanes = lane === 'all' ? LANES : [lane];
    } else if (flag === '--no-browser') options.browser = false;
    else if (flag === '--no-start') options.start = false;
    else if (flag === '--json') options.json = true;
    else if (flag === '--profile' || flag === '--env') options.providerContext.push(flag, value());
    else throw new Error(`Unknown argument "${flag}".`);
  }
  return options;
}

/**
 * Lanes the run did not grade (`--no-browser`, or another `--lane`) keep the
 * entry they had. On a machine that shares its lanes the verdicts also go to
 * the lease table, where `env status` shows each lane's "ready on" machines.
 */
async function recordKickoffReadiness(report, { stderr } = {}) {
  const graded = Object.fromEntries(report.lanes.filter((lane) => lane.readiness).map((lane) => [lane.target, lane.readiness]));
  if (!Object.keys(graded).length) return;
  recordReadiness(graded, { session: report.session, now: Date.parse(report.generatedAt) });
  try {
    const { createLaneCoordinator } = await import('./lib/lane-lease.mjs');
    const { defaultEnvironmentRoot } = await import('./lib/environment-registry.mjs');
    const coordinator = createLaneCoordinator({ registryRoot: defaultEnvironmentRoot(), budgetMs: 10_000 });
    if (!coordinator) return;
    const { recordLaneReadiness } = await import('./lib/lane-lease-commands.mjs');
    recordLaneReadiness(coordinator, graded);
  } catch (error) {
    stderr?.write(`Could not share the lane readiness verdicts (${error?.code ?? 'UNKNOWN'}); env status will not show this machine.\n`);
  }
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, gather = gatherKickoffFacts, record = recordKickoffReadiness } = {}) {
  if (argv.includes('--help')) { stdout.write(USAGE); return 0; }
  let options;
  try { options = parseArguments(argv); } catch (error) { stderr.write(`${error.message}\n${USAGE}`); return 2; }
  try {
    const facts = await gather({
      root: ROOT, lanes: options.lanes, browser: options.browser, startBrowsers: options.start,
      ...(options.providerContext.length ? { providerContext: options.providerContext } : {}),
    });
    const report = kickoffReport(facts);
    try { await record(report, { stderr }); } catch (error) { stderr.write(`Could not write the lane readiness cache: ${error instanceof Error ? error.message : String(error)}\n`); }
    stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderKickoff(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    stderr.write(`Kickoff doctor failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
