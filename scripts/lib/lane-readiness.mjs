/**
 * Whether this machine can use a lane.
 *
 * A lane is `ready`, `verify-only` (the machine can grade what the lane serves
 * but not deploy to it) or `unusable`, with reasons and their fixes.
 * `laneReadiness` is pure: one lane's check states and the calling session's
 * capability in, a verdict and the kickoff doctor's lines out. Verdicts are
 * cached per lane in an owner-only file beside the environment registry
 * (`~/.chickpea/lane-readiness.json`), for an hour at most.
 *
 * A check is `{ state, detail? }`. `detail` is a bounded code or label, never
 * a credential.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { defaultEnvironmentRoot } from './environment-registry.mjs';
import { writeOwnerOnlyFile } from './lane-browser.mjs';

export const READINESS_SCHEMA = 'chickpea-lane-readiness/v1';
export const READINESS_TTL_MS = 60 * 60_000;
/** A verdict that rests on a probe which did not answer is asked again sooner. */
export const UNCONFIRMED_TTL_MS = 5 * 60_000;
export const THREAD_FIX = 'Run from a thread on that machine.';
/** A session with no keychain to lose, such as Linux. */
export const UNLIMITED_SESSION = Object.freeze({ keychain: 'not_applicable', ssh: false });

/**
 * A Chrome started without the login keychain empties the profile's cookies,
 * so only a session known to reach it may start a lane browser.
 */
export function canStartBrowsers(session) {
  return session.keychain === 'unlocked' || session.keychain === 'not_applicable';
}

const RANK = { ready: 0, 'verify-only': 1, unusable: 2 };
const LABEL = {
  wrangler: 'Wrangler', readback: 'The Slack readback token', authority: 'The live-authority credentials',
  daemon: 'The lane browser', admin: 'Admin sign-in', slack: 'Slack sign-in', docker: 'Docker',
};
const DOCKER_PROBLEMS = {
  not_installed: ['Docker is not installed or not on PATH', 'Install Docker and start it, or set WRANGLER_DOCKER_BIN when it lives outside PATH.'],
  daemon_down: ['The Docker daemon does not answer', 'Start Docker and wait until `docker info` succeeds.'],
  no_amd64: ['Docker buildx cannot target linux/amd64', 'Enable linux/amd64 emulation in the Docker engine, then check `docker buildx inspect`.'],
};

const fails = (level, text, fix, more = {}) => ({ level, effect: 'unusable', text, ...(fix ? { fix } : {}), ...more });
const signedOut = (label) => ({ lane, detail }) => fails('human', `${label} is signed out in chrome-${lane}${detail ? ` (${detail})` : ''}`,
  `Sign in to ${label} in that browser with the lane's test account.`);

/**
 * check → state → what the doctor prints and what it does to the verdict.
 * `null` passes without a line. A state with no rule was not confirmed, and an
 * unconfirmed check never counts as usable. Docker has one rule for every
 * state, because without it a lane can still be graded.
 */
const RULES = {
  wrangler: {
    ok: () => null,
    error: ({ detail }) => fails('block', `Wrangler could not read the live Worker: ${detail}`,
      'Run npx wrangler whoami; sign in, or pass --profile/--env as for other env commands.', { retry: true }),
  },
  readback: {
    ok: () => ({ level: 'ok', text: 'Slack readback token reads this lane\'s workspace' }),
    missing: () => fails('human', 'No Slack readback token for this lane on this machine', 'Set one up as hosts.md "Slack evidence on gateway lanes" describes.'),
    other_workspace: () => fails('human', 'The Slack readback token belongs to a different workspace', 'Replace it with a token from this lane\'s own readback app.'),
    error: ({ detail }) => fails('block', `Slack readback token did not work: ${detail}`, 'Reinstall the readback app and replace the token if it was revoked.', { retry: true }),
  },
  authority: {
    ok: () => ({ level: 'ok', text: 'Live-authority credentials answer' }),
    missing: ({ lane }) => fails('human', 'No live-authority credentials for this lane on this machine',
      `Add ~/.chickpea/lane-credentials/${lane}-live.json (origin, authorityReadToken), as environments.md describes.`),
    error: ({ detail }) => fails('block', `The live-authority read failed (${detail})`,
      'npm run env -- status <lane> shows the lane; a lane that is deploying answers again once it settles.', { retry: true }),
  },
  daemon: {
    running: () => null,
    stopped: ({ lane, session }) => fails('block', 'Lane browser is stopped and was not started',
      canStartBrowsers(session) ? `npm run lane:browser -- start ${lane}` : THREAD_FIX),
    held: ({ detail }) => fails('human', `Lane browser profile is held by another session's Chrome (PID ${detail ?? '?'})`,
      'Ask that session to quit its browser, then npm run lane:browser -- start <lane>.'),
    error: ({ detail }) => fails('block', `Lane browser could not be checked: ${detail}`, undefined, { retry: true }),
  },
  admin: {
    signed_in: ({ lane }) => ({ level: 'ok', text: `Admin signed in as the Owner through chrome-${lane}` }),
    signed_out: signedOut('Admin'),
    not_owner: ({ lane }) => fails('human', `Admin in chrome-${lane} is signed in, but not as the Owner`, 'Sign in to Admin in that browser with the lane\'s Owner test account.'),
  },
  slack: {
    signed_in: ({ lane }) => ({ level: 'ok', text: `Slack signed in through chrome-${lane}` }),
    signed_out: signedOut('Slack'),
    other_workspace: ({ lane }) => fails('human', `Slack in chrome-${lane} is on a different workspace`, 'Sign in to the lane workspace in that browser.'),
  },
  docker: ({ check, session }) => {
    const problem = dockerProblem(check, session);
    return problem && { ...problem, level: 'block', effect: 'verify-only', text: `${problem.text}, so it cannot deploy the sandbox profile` };
  },
};

/**
 * Why Docker cannot build and push the sandbox image from this session, or
 * null when it can. A locked keychain stops only a keychain credential helper.
 */
export function dockerProblem(docker, session = UNLIMITED_SESSION) {
  if (docker.state === 'ok') {
    return docker.credentials === 'keychain' && session.keychain === 'locked'
      ? { code: 'session_keychain_locked', text: 'Docker keeps its registry credentials in the login keychain, which this session cannot reach', fix: THREAD_FIX }
      : null;
  }
  const known = DOCKER_PROBLEMS[docker.state];
  return known
    ? { code: `docker_${docker.state}`, text: known[0], fix: known[1] }
    : { code: `docker_${docker.state}`, text: `Docker could not be checked (${docker.detail ?? docker.state})`, retry: true };
}

/** The live Worker read is the proof that Wrangler is signed in with access to this lane. */
export function wranglerCheck(readErrors = []) {
  return readErrors.length ? { state: 'error', detail: readErrors.join('; ') } : { state: 'ok' };
}

/**
 * One lane's verdict for this session. `findings` are the doctor's lines in
 * print order and `reasons` are the findings that lower the verdict. The
 * verdict is null when a required check was not made.
 */
export function laneReadiness({ lane, profile, checks, session = UNLIMITED_SESSION }) {
  const required = ['wrangler', 'readback', 'authority', 'daemon', 'admin', 'slack', ...(profile === 'sandbox' ? ['docker'] : [])];
  const findings = [];
  let graded = true;
  for (const name of required) {
    // The page probes need a running daemon, whose own finding already explains the lane.
    if ((name === 'admin' || name === 'slack') && checks.daemon && checks.daemon.state !== 'running') continue;
    const check = checks[name];
    if (!check) { graded = false; continue; }
    const rule = typeof RULES[name] === 'function' ? RULES[name] : RULES[name][check.state];
    const finding = rule
      ? rule({ lane, session, check, detail: check.detail })
      : fails('block', `${LABEL[name]} could not be confirmed (${check.detail ?? check.state})`, undefined, { retry: true });
    if (finding) findings.push({ check: name, code: `${name}_${check.state}`, ...finding });
  }
  const reasons = findings.filter((finding) => finding.effect)
    .map(({ check, code, effect, text, fix, retry }) => ({ check, code, effect, text, ...(fix ? { fix } : {}), ...(retry ? { retry: true } : {}) }));
  const verdict = graded ? reasons.reduce((worst, reason) => (RANK[reason.effect] > RANK[worst] ? reason.effect : worst), 'ready') : null;
  return { verdict, reasons, findings };
}

/** The cache sits beside the registry whose lanes it grades. */
export function readinessFile(root = defaultEnvironmentRoot()) {
  return path.join(path.dirname(path.resolve(root)), 'lane-readiness.json');
}

/** Every cached lane entry; a missing, unreadable or foreign file holds none. */
export function readReadiness({ file = readinessFile() } = {}) {
  try {
    const cache = JSON.parse(readFileSync(file, 'utf8'));
    return cache?.schemaVersion === READINESS_SCHEMA && cache.lanes && typeof cache.lanes === 'object' ? cache.lanes : {};
  } catch {
    return {};
  }
}

/**
 * The entry when it can still be trusted by this session, else null. A
 * session that cannot reach the keychain sees a different machine than one
 * that can (no browser start, sometimes no Docker), so neither trusts a
 * verdict the other wrote.
 */
export function trustedReadiness(entry, { session = UNLIMITED_SESSION, now = Date.now() } = {}) {
  if (!entry || !(RANK[entry.verdict] >= 0) || !Array.isArray(entry.reasons) || !entry.checks || entry.keychain !== session.keychain) return null;
  // An entry from the future means the clock moved back, so its hour cannot be measured.
  return now < Date.parse(entry.expiresAt) && now >= Date.parse(entry.checkedAt) ? entry : null;
}

/**
 * Writes these lanes' verdicts, keeping every other lane's entry. A verdict
 * that reused an older entry's slow checks carries `notAfter`, that entry's
 * expiry, so repeating the fast checks never extends the hour.
 */
export function recordReadiness(lanes, { file = readinessFile(), session = UNLIMITED_SESSION, now = Date.now() } = {}) {
  const entries = Object.fromEntries(Object.entries(lanes).map(([lane, { verdict, reasons, profile, checks, notAfter }]) => {
    const ttl = reasons.some((reason) => reason.retry) ? UNCONFIRMED_TTL_MS : READINESS_TTL_MS;
    return [lane, {
      verdict, reasons, profile, checks, keychain: session.keychain,
      checkedAt: new Date(now).toISOString(),
      expiresAt: new Date(Math.min(now + ttl, Date.parse(notAfter) || Infinity)).toISOString(),
    }];
  }));
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeOwnerOnlyFile(file, `${JSON.stringify({ schemaVersion: READINESS_SCHEMA, lanes: { ...readReadiness({ file }), ...entries } }, null, 2)}\n`);
  return entries;
}
