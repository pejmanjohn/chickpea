/**
 * Lane choice for `wait-claim` by this machine's readiness (lane-readiness.mjs).
 *
 * `wait-claim any` takes only a lane this machine can use: `ready`, or
 * `verify-only` too when asked. A fresh cached verdict that says no is
 * believed without a probe. Before it takes a lane it asks again: the fast
 * checks when the verdict is fresh, every check when it is stale or missing,
 * so a session revoked since kickoff is caught before the claim. A lane named
 * on the command line is always taken, with a warning when this machine is
 * not ready for it.
 */
import { defaultEnvironmentRoot } from './environment-registry.mjs';
import { readReadiness, readinessFile, recordReadiness, trustedReadiness } from './lane-readiness.mjs';

/** One lane's verdict and reasons, in the kickoff doctor's layout. */
function describe({ target, verdict, reasons }) {
  const hint = verdict === 'verify-only' ? ' (--verify-only takes it for a run that deploys nothing)' : '';
  return `wait-claim: ${target} is ${verdict} on this machine${hint}:\n${reasons.map((reason) => `  ${reason.text}\n${reason.fix ? `      fix: ${reason.fix}\n` : ''}`).join('')}`;
}

/**
 * `chooseLane(free)` for `waitForEnvironmentClaim`: the free lane to claim, or
 * undefined to keep waiting. Every dependency is injected; `readinessChooser`
 * supplies this machine's.
 */
export function laneChooser({ selector, verifyOnly = false, readSession, readCache, record, grade, warn, now = Date.now }) {
  const accepts = (verdict) => verdict === 'ready' || (verifyOnly && verdict === 'verify-only');
  let session;
  let lastWarning;
  // A wait polls for a long time; each distinct message is said once in a row.
  const say = (text) => { if (text !== lastWarning) { lastWarning = text; warn(text); } };
  return async function chooseLane(free) {
    session ??= await readSession();
    const cache = readCache();
    const trusted = (lane) => trustedReadiness(cache[lane.target], { session, now: now() });
    if (selector !== 'any') {
      const [lane] = free;
      const entry = trusted(lane);
      if (!entry) say(`wait-claim: ${lane.target} has no fresh readiness verdict on this machine; npm run verify:live:kickoff grades it\n`);
      else if (!accepts(entry.verdict)) say(describe({ target: lane.target, ...entry }));
      return lane;
    }
    const declined = [];
    for (const lane of free) {
      let entry = trusted(lane);
      if (!entry || accepts(entry.verdict)) {
        entry = await grade(lane.target, entry, session);
        try { record({ [lane.target]: entry }, session, now()); } catch (error) { say(`wait-claim: could not write the readiness cache: ${error.message}\n`); }
      }
      if (accepts(entry.verdict)) return lane;
      declined.push({ target: lane.target, ...entry });
    }
    say(`${declined.map(describe).join('')}wait-claim: still waiting; after a fix, npm run verify:live:kickoff grades the lanes again and this wait picks up the result\n`);
    return undefined;
  };
}

/** The chooser the `env` executable injects: this machine's cache and probes. `overrides` replace any of them. */
export function readinessChooser({ selector, verifyOnly, registryOptions = {}, env = process.env, warn, ...overrides }) {
  const file = readinessFile(registryOptions.root ?? defaultEnvironmentRoot(env));
  const probes = () => import('./lane-readiness-probe.mjs');
  return laneChooser({
    selector, verifyOnly, warn,
    readSession: async () => (await probes()).sessionCapability({ env }),
    readCache: () => readReadiness({ file }),
    record: (lanes, session, at) => recordReadiness(lanes, { file, session, now: at }),
    grade: async (lane, cached, session) => (await probes()).gradeLane({ lane, cached, session, env, registryOptions }),
    ...overrides,
  });
}
