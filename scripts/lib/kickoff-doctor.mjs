/**
 * The live verification kickoff doctor: one pass over everything a run needs
 * before it claims a lane, so a run does not stall mid-journey on a stale
 * install, a signed-out browser, a held lane or a schema it cannot serve. It
 * claims, deploys and changes nothing; unless told not to, it starts a
 * stopped lane browser so nobody has to. It also grades whether this machine
 * can use each lane (lane-readiness.mjs), which `wait-claim any` goes by.
 *
 * `kickoffReport` is pure (facts in, verdicts out). `gatherKickoffFacts` does
 * the reads and takes injectable readers for tests.
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { CLAIM_SILENT_WARN_MS, claimHeartbeatAt, claimSilentMs } from './environment-claim-heartbeat.mjs';
import { UNLIMITED_SESSION, THREAD_FIX, canStartBrowsers, dockerProblem, laneReadiness, wranglerCheck } from './lane-readiness.mjs';
import { checkAuthority, checkReadback, dockerCapability, probeBrowserSafely, probeLaneBrowser, sessionCapability } from './lane-readiness-probe.mjs';
import { QA_LANES } from './qa-lanes.mjs';
import { HOST_CHECKS_HOLD_WARN_MS, hostChecksHeldMs, readHostChecksOwners } from './verification-host.mjs';

export const KICKOFF_SCHEMA = 'chickpea-kickoff-doctor/v1';

const check = (level, text, fix) => ({ level, text, ...(fix ? { fix } : {}) });

/** The npm script that deploys a lane of this profile, or null for an unknown or split profile. */
export function deployScript(profile) {
  if (profile !== 'core' && profile !== 'sandbox') return null;
  return profile === 'sandbox' ? 'deploy:sandbox' : 'deploy';
}

export function deployCommand(lane, profile) {
  const script = deployScript(profile);
  return script ? `CHICKPEA_DEPLOY_TARGET=${lane} npm run verify:host -- --wait-ms 300000 npm run ${script}` : null;
}

/** Facts in, verdicts out. Levels: ok, info, warn, human (needs a person), block. */
export function kickoffReport(facts) {
  const host = [];
  const { node } = facts;
  if (node.version === `v${node.baseline}`) host.push(check('ok', `Node ${node.version} matches .nvmrc`));
  else if (node.supported) host.push(check('warn', `Node ${node.version} is supported but not the ${node.baseline} pin; release checkpoints need the pin`, 'Open a new shell (the profile puts the pinned Node first) or run nvm use.'));
  else host.push(check('block', `Node ${node.version} is outside the supported range (pin ${node.baseline})`, 'Open a new shell or run nvm use, then rerun.'));

  if (facts.dependencies.error) host.push(check('warn', `Could not compare node_modules with package-lock.json: ${facts.dependencies.error}`));
  else if (facts.dependencies.drift.length) {
    const sample = facts.dependencies.drift.slice(0, 3).map((d) => `${d.name} ${d.installed} (locked ${d.locked})`).join(', ');
    host.push(check('block', `node_modules differs from package-lock.json for ${facts.dependencies.drift.length} package(s): ${sample}`, 'npm ci --strict-allow-scripts'));
  } else host.push(check('ok', 'node_modules matches package-lock.json'));

  if (!facts.hostReservations.length) host.push(check('ok', 'Host reservation is free'));
  for (const owner of facts.hostReservations) {
    const slot = path.basename(owner.file);
    const heldMs = hostChecksHeldMs(owner, Date.parse(facts.generatedAt));
    // A long hold warns and never blocks: the owner may be a legitimately long build.
    if (owner.liveness === 'live' && heldMs !== null && heldMs >= HOST_CHECKS_HOLD_WARN_MS) host.push(check('warn', `Host checks have been reserved in ${slot} by PID ${owner.pid} in ${owner.cwd} for ${minutes(heldMs)} min (since ${owner.startedAt}), over the ${minutes(HOST_CHECKS_HOLD_WARN_MS)}-minute warning; a guarded deploy waits for a free slot with --wait-ms`, 'Ask its owner whether a check is hung. Never steal, stop or remove the reservation (host-checks.md).'));
    else if (owner.liveness === 'live') host.push(check('info', `Host checks are reserved in ${slot} by PID ${owner.pid} in ${owner.cwd} since ${owner.startedAt}; a guarded deploy waits for a free slot with --wait-ms`));
    else if (owner.liveness === 'unknown') host.push(check('human', `Host reservation ${slot} names PID ${owner.pid} in ${owner.cwd}, which this user cannot inspect; verify:host skips that slot and refuses when no other is free`, 'Ask the maintainer who owns that process.'));
    else host.push(check('human', `Host reservation ${slot} names PID ${owner.pid} in ${owner.cwd}, which is no longer running; verify:host skips that slot and refuses when no other is free`, `Ask the maintainer before removing the stale ${slot}; never remove another task's lock on your own.`));
  }

  const { source } = facts;
  if (source.status === 'current') host.push(check('ok', `Source contains remote main ${source.approvedTip.slice(0, 8)}`));
  else if (source.status === 'behind') host.push(check('block', 'Source is behind remote main, so a guarded deploy would refuse it', 'Rebase or merge origin/main, rerun the affected offline checks, then npm run env -- restamp <lane> if you hold one.'));
  else host.push(check('warn', `Source admission not confirmed (${source.code ?? 'unknown'}); the guarded deploy checks again`));
  if (facts.lanesError) host.push(check('block', `Could not read the lane registry or capabilities: ${facts.lanesError}`, 'npm run env -- status shows the registry problem.'));

  const session = facts.session ?? UNLIMITED_SESSION;
  // A limit of this session, not a fault of the host: only the lanes that need what it lacks are lowered.
  if (session.keychain === 'locked') host.push(check('warn', `This ${session.ssh ? 'SSH ' : ''}session cannot reach the login keychain, so it cannot start a lane browser or use a Docker keychain credential helper; a daemon that already runs is still probed`, THREAD_FIX));
  else if (session.keychain === 'unknown') host.push(check('warn', 'Could not tell whether this session can reach the login keychain, so it starts no lane browser', THREAD_FIX));
  if (facts.docker) {
    const problem = dockerProblem(facts.docker, session);
    host.push(problem
      ? check('warn', `${problem.text}, so a sandbox-profile lane is verify-only here`, problem.fix)
      : check('ok', 'Docker answers and buildx can target linux/amd64'));
  }

  const lanes = facts.lanes.map((lane) => laneVerdict(lane, facts, session));
  const needs = [
    ...host.filter((c) => c.level === 'human').map((c) => c.text),
    ...lanes.flatMap((lane) => lane.checks.filter((c) => c.level === 'human').map((c) => `${lane.target}: ${c.text}`)),
  ];
  // A person-only host problem (a stale slot) needs a person as surely as a blocker.
  const hostBlocked = host.some((c) => c.level === 'block' || c.level === 'human');
  const ready = lanes.filter((lane) => lane.ready).map((lane) => lane.target);
  const verifyOnly = lanes.filter((lane) => lane.verifyOnly).map((lane) => lane.target);
  return {
    schemaVersion: KICKOFF_SCHEMA, generatedAt: facts.generatedAt, worktree: facts.worktree, localSchema: facts.localSchema,
    startsBrowsers: facts.startsBrowsers === true, session,
    host, lanes, needs, ready, verifyOnly, ok: !hostBlocked && ready.length > 0,
  };
}

function laneVerdict(lane, facts, session) {
  const checks = [];
  const machineChecks = { ...lane.checks, wrangler: wranglerCheck(lane.readErrors), ...(facts.docker ? { docker: facts.docker } : {}) };
  const readiness = laneReadiness({ lane: lane.target, profile: lane.profile, session, checks: machineChecks });
  const found = (keep) => readiness.findings.filter(keep)
    .map(({ level, text, fix, effect }) => ({ ...check(level, text, fix), ...(effect === 'verify-only' ? { effect } : {}) }));
  if (lane.health !== 'ready') checks.push(check('block', `Lane health is ${lane.health}`, 'npm run env -- status <lane> shows why; repair it or choose another lane.'));
  // Without a live read the deploy would fail at Wrangler after the claim.
  checks.push(...found((finding) => finding.check === 'wrangler'));
  const version = lane.liveVersion ?? lane.servingVersion;
  const command = deployCommand(lane.target, lane.profile);
  if (command) checks.push(check('info', `${lane.profile} profile, serving ${version ? version.slice(0, 8) : 'unknown'}; deploy with: ${command}`));
  else if (lane.profile === 'mixed') checks.push(check('warn', `Mixed profile, serving ${version ? version.slice(0, 8) : 'unknown'}: a split deployment is in progress, so no deploy command applies`, 'npm run env -- status <lane>, then wait or reconcile.'));
  else if (!lane.readErrors?.length) checks.push(check('warn', 'Deploy profile unknown'));

  if (lane.lease) checks.push(leaseCheck(lane));
  else if (!lane.claim) checks.push(check('ok', 'Free'));
  else if (lane.claim.ownWorktree) checks.push(check('ok', `Claimed by this worktree (${lane.claim.branch ?? 'branch unknown'}) until ${lane.claim.expiresAt}`));
  else {
    checks.push(check('block', `Held by another worktree${lane.claim.branch ? ` on ${lane.claim.branch}` : ''} until ${lane.claim.expiresAt}`, 'Use npm run env -- wait-claim <lane> or choose another lane; never take it.'));
    // A holder on an older checkout never heartbeats, so it is never called silent.
    const silentMs = claimSilentMs(lane.claim.heartbeatAt, Date.parse(facts.generatedAt));
    if (silentMs === null) checks.push(check('info', `No heartbeat (older checkout): shows claim time only, claimed ${lane.claim.claimedAt ?? 'at an unknown time'}`));
    else if (silentMs >= CLAIM_SILENT_WARN_MS) checks.push(check('warn', `Its holder has been silent for ${minutes(silentMs)} min (no claim, restamp, deploy or wait-claim since ${lane.claim.heartbeatAt}); it may have stopped`, 'Lane claims are never taken automatically. Choose another lane; if this one is needed, ask the maintainer once whether to release or adopt it (environments.md).'));
  }

  if (!facts.localSchema || !lane.schemaGeneration) checks.push(check('warn', `Schema generation unknown (lane ${lane.schemaGeneration ?? '?'}, candidate ${facts.localSchema ?? '?'})`));
  else if (lane.schemaGeneration === facts.localSchema) checks.push(check('ok', `Schema ${lane.schemaGeneration} matches the candidate`));
  // The maintainer approved advancing without asking, but only one recorded step
  // forward can be advanced; a newer or unreachable lane is refused by the deploy.
  else if (lane.schemaStep === 'one_step') checks.push(check('warn', `Lane serves schema ${lane.schemaGeneration}; the candidate needs ${facts.localSchema}`, 'Prefer a lane at the candidate\'s generation; otherwise run npm run env -- schema-advance <lane> after claiming it. The advance is permanent.'));
  else if (lane.schemaStep === 'ahead') checks.push(check('block', `Lane serves schema ${lane.schemaGeneration}, newer than the candidate's ${facts.localSchema}; the guarded deploy refuses it`, 'Choose a lane at the candidate\'s generation, or rebase onto the branch that carries the newer migration.'));
  else checks.push(check('block', `Lane serves schema ${lane.schemaGeneration}, which the candidate (${facts.localSchema}) cannot reach in one recorded step`, 'Choose a lane at the candidate\'s generation; a lane on a migration that changed or never merged needs rebuilding.'));

  if (lane.versionMatchesRegistry === false) checks.push(check('warn', `The live version differs from the registry's ${lane.servingVersion?.slice(0, 8) ?? 'record'}; someone deployed outside the guarded wrapper or a deploy is unreconciled`));
  if (lane.modelRoles) checks.push(check('info', `Models: ${lane.modelRoles}`));
  if (lane.providerKeys) checks.push(check('info', `Worker secrets present: ${lane.providerKeys.join(', ') || 'none'}`));
  if (lane.missingActorAliases?.length) checks.push(check('warn', `No registered actor for ${lane.missingActorAliases.join(', ')}; Member-view and denial cases need a second person`));
  if (lane.setupFlowUnprovenSince) checks.push(check('warn', `Setup flow unproven since ${lane.setupFlowUnprovenSince.slice(0, 8)}; report it in the run`));
  if (lane.telemetryReceipt === 'passed') checks.push(check('ok', 'A passed telemetry isolation receipt covers the serving version'));
  else if (lane.telemetryReceipt === 'failed') checks.push(check('block', 'The latest telemetry receipt for the serving version failed; no synthetic Slack traffic until it passes', 'Redeploy through the guarded wrapper, or fix the telemetry setting and run npm run verify:telemetry -- --target <lane>.'));
  else checks.push(check('info', 'No telemetry receipt covers the serving version yet; the guarded deploy writes one, or run npm run verify:telemetry -- --target <lane>'));

  if (!lane.checks.daemon) checks.push(check('info', 'Browser not checked (--no-browser)'));
  else if (lane.started) checks.push(check('info', `Started chrome-${lane.target}, which was stopped`));
  checks.push(...found((finding) => finding.check !== 'wrangler'));
  if (readiness.verdict) checks.push(check('info', `On this machine: ${readiness.verdict}`));

  const blocking = checks.filter((c) => c.level === 'block' || c.level === 'human');
  const ready = blocking.length === 0;
  return {
    target: lane.target, ready,
    // Only the deploy is out of reach: a run that grades what the lane serves can still take it.
    verifyOnly: !ready && blocking.every((c) => c.effect === 'verify-only'),
    readiness: readiness.verdict ? { verdict: readiness.verdict, reasons: readiness.reasons, profile: lane.profile, checks: machineChecks } : null,
    checks,
  };
}

function minutes(ms) { return Math.floor(ms / 60_000); }

/** Who holds the lane, by the shared lease table. An expired lease is no obstacle: `wait-claim` takes it. */
function leaseCheck({ lease, claim }) {
  if (lease.error) {
    return check('warn', `The shared lease table did not answer (${lease.error}), so who holds this lane is unknown`,
      'npm run env -- status shows the last view this machine read; a claim needs the table.');
  }
  if (claim?.ownWorktree) return check('ok', `Held by this worktree under the shared lease, renewed ${minutes(lease.idleSeconds * 1_000)} min ago`);
  if (lease.state === 'free') return check('ok', 'Free');
  if (lease.state === 'window') {
    return check('block', `Free, but a deploy step window stays open for ${Math.ceil(lease.takeableInSeconds / 60)} min`,
      'npm run env -- wait-claim <lane> takes the lane when the window ends.');
  }
  const holder = `${lease.holder.hostname} ${path.basename(lease.holder.worktree)} (${lease.holder.branch})`;
  return lease.state === 'expired'
    ? check('ok', `Held by ${holder}, idle ${minutes(lease.idleSeconds * 1_000)} min: its lease expired, so wait-claim takes the lane`)
    : check('block', `Held by ${holder}, idle ${minutes(lease.idleSeconds * 1_000)} min; takeable in ${Math.ceil(lease.takeableInSeconds / 60)} min unless it renews`,
      'Use npm run env -- wait-claim <lane>, which takes the lane when its lease expires, or choose another lane.');
}

/**
 * Each lane's lease on a machine whose registry follows the shared table,
 * else null. A table that does not answer is reported per lane.
 */
async function readSharedLeases(env) {
  const registry = await import('./environment-registry.mjs');
  const root = registry.defaultEnvironmentRoot(env);
  try {
    if (registry.environmentRegistryAuthority({ root }) !== 'shared') return null;
    const coordinator = (await import('./lane-lease.mjs')).createLaneCoordinator({ registryRoot: root, budgetMs: 10_000 });
    if (!coordinator) return null;
    const { lanes } = (await import('./lane-lease-commands.mjs')).readLanesStatus(coordinator);
    return (lane) => lanes.find((entry) => entry.lane === lane) ?? { error: 'no row' };
  } catch (error) {
    return () => ({ error: error?.code ?? 'UNKNOWN' });
  }
}

const MARK = { ok: '✔', info: '·', warn: '!', human: '?', block: '✖' };
export function renderKickoff(report) {
  const lines = [`Kickoff doctor: it claims, deploys and changes nothing${report.startsBrowsers ? ', and starts any stopped lane browser' : ''}.`, '', 'Host and source'];
  const line = (c) => `  ${MARK[c.level]} ${c.text}${c.fix ? `\n      fix: ${c.fix}` : ''}`;
  lines.push(...report.host.map(line), '', 'Lanes');
  for (const lane of report.lanes) {
    lines.push(`  ${lane.target}: ${lane.ready ? 'ready' : lane.verifyOnly ? 'verify-only' : 'not ready'}`);
    lines.push(...lane.checks.map((c) => `  ${line(c)}`));
  }
  lines.push('');
  if (report.needs.length) lines.push('Needs a person (ask once, in one message):', ...report.needs.map((n) => `  - ${n}`), '');
  lines.push(report.ready.length
    ? `Ready: ${report.ready.join(', ')}. Next: npm run env -- wait-claim ${report.ready[0]} --timeout-ms 0 --poll-ms 1000 --worktree ${report.worktree}`
    : 'No lane is ready. Fix the blockers above, or record the run as blocked.');
  if (report.verifyOnly.length) lines.push(`Verify-only on this machine: ${report.verifyOnly.join(', ')}. A run that only grades what a lane serves can take one: npm run env -- wait-claim any --verify-only --timeout-ms 0 --poll-ms 1000 --worktree ${report.worktree}`);
  return `${lines.join('\n')}\n`;
}

/** Read every fact. Each reader is injectable; failures become facts, never crashes. */
export async function gatherKickoffFacts({
  root, lanes = QA_LANES, env = process.env, providerContext, browser = true, startBrowsers = true, now = Date.now,
  readers = {},
} = {}) {
  // `in`, not `??`: a test may inject a null fact without reading the host.
  const load = async (name, fallback) => (name in readers ? readers[name] : fallback());
  const nodeVersion = await import('./node-version.mjs');
  const session = await load('session', async () => sessionCapability({ env }));
  const start = startBrowsers && canStartBrowsers(session);
  const facts = {
    generatedAt: new Date(now()).toISOString(),
    worktree: realpathSync(root),
    startsBrowsers: browser && start,
    session,
    node: { version: readers.nodeVersion ?? process.version, baseline: nodeVersion.NODE_BASELINE,
      supported: nodeVersion.isSupportedNodeVersion(readers.nodeVersion ?? process.version) },
  };
  try {
    const drift = readers.lockfileDrift ? readers.lockfileDrift(root) : (await import('./installed-dependencies.mjs')).lockfileDrift(root);
    facts.dependencies = { drift };
  } catch (error) { facts.dependencies = { drift: [], error: error.message }; }

  facts.hostReservations = await load('hostReservations', async () => {
    try { return readHostChecksOwners(); } catch { return []; }
  });

  facts.docker = await load('docker', async () => dockerCapability({ env }));

  facts.source = await load('source', async () => {
    try {
      const { admitQaCandidate } = await import('./qa-candidate.mjs');
      const admission = admitQaCandidate(root);
      return { status: 'current', approvedTip: admission.approvedTip };
    } catch (error) {
      return { status: error?.code === 'QA_SOURCE_BEHIND_MAIN' ? 'behind' : 'unknown', code: error?.code ?? 'UNKNOWN' };
    }
  });

  const contract = await load('localContract', async () => {
    try { return (await import('./environment-preflight.mjs')).readLocalEnvironmentContract({ projectRoot: root }); }
    catch { return null; }
  });
  facts.localSchema = 'localSchema' in readers ? readers.localSchema : contract?.schemaGeneration ?? null;
  const { schemaStep } = await import('./environment-preflight.mjs');

  facts.lanes = [];
  let secretEntries;
  try {
    secretEntries = 'secretEntries' in readers ? readers.secretEntries : (await import('./lane-secrets.mjs')).readLaneSecretEntries({ env });
  } catch { secretEntries = undefined; }
  let rows, registry;
  try {
    rows = await load('capabilities', async () => {
      const { readEnvironmentCapabilities } = await import('./environment-capabilities.mjs');
      const report = await readEnvironmentCapabilities(lanes.length === 1 ? lanes[0] : 'all', { env, ...(providerContext ? { providerContext } : {}) });
      return report.lanes.filter((row) => lanes.includes(row.target));
    });
    registry = await load('registry', async () => (await import('./environment-registry.mjs')).readEnvironmentRegistry());
  } catch (error) {
    facts.lanesError = error?.code ?? error?.message ?? String(error);
    return facts;
  }
  const leaseOf = await load('leases', () => readSharedLeases(env));
  for (const row of rows) {
    const registration = registry.targets?.[row.target] ?? {};
    const claim = registration.claim;
    let ownWorktree = false;
    try { ownWorktree = Boolean(claim?.canonicalWorktreePath) && realpathSync(claim.canonicalWorktreePath) === facts.worktree; } catch { ownWorktree = false; }
    const servingVersion = row.liveVersion ?? row.servingVersion ?? null;
    const probed = browser ? await probeBrowserSafely(readers.browser ?? probeLaneBrowser, { lane: row.target, registration, env, start }) : null;
    facts.lanes.push({
      target: row.target, health: row.health, profile: row.profile, liveVersion: row.liveVersion,
      servingVersion: row.servingVersion ?? null, schemaGeneration: row.schemaGeneration ?? registration.schemaGeneration ?? null,
      schemaStep: (() => {
        const laneSchema = row.schemaGeneration ?? registration.schemaGeneration;
        if (!laneSchema || !facts.localSchema) return null;
        if (laneSchema === facts.localSchema) return 'same';
        return contract?.schemaHistory ? schemaStep(laneSchema, facts.localSchema, contract.schemaHistory) : 'unreachable';
      })(),
      readErrors: row.errors ?? [], modelRoles: row.defaultChatModel || row.imageRole || row.codingRole ? row.modelRoles : null,
      providerKeys: row.secrets ? Object.entries(row.secrets).filter(([, present]) => present).map(([name]) => name) : null,
      versionMatchesRegistry: row.versionMatchesRegistry ?? null,
      missingActorAliases: row.missingActorAliases ?? [], setupFlowUnprovenSince: row.setupFlowUnprovenSince ?? null,
      claim: claim ? { ownWorktree, branch: claim.branch, claimedAt: claim.claimedAt ?? null, expiresAt: claim.expiresAt, heartbeatAt: claimHeartbeatAt(claim, registration.evidenceRoot) } : null,
      ...(leaseOf ? { lease: leaseOf(row.target) } : {}),
      telemetryReceipt: servingVersion ? telemetryReceiptFor(registration.evidenceRoot, servingVersion) : null,
      started: probed?.started === true,
      checks: {
        ...probed?.checks,
        readback: await (readers.readback ?? checkReadback)({ lane: row.target, registration, entries: secretEntries }),
        authority: await (readers.authority ?? checkAuthority)({ lane: row.target, env }),
      },
    });
  }
  return facts;
}

/**
 * The newest receipt that covers this serving version decides: `passed`,
 * `failed`, or null when none does. Receipts are read, not trusted by name,
 * because the deploy keeps failed receipts and `verify:telemetry --target`
 * names its receipts by time only.
 */
export function telemetryReceiptFor(evidenceRoot, version) {
  let names;
  try { names = readdirSync(evidenceRoot).filter((name) => /^telemetry-.*\.json$/u.test(name)); } catch { return null; }
  const covering = [];
  for (const name of names) {
    try {
      const receipt = JSON.parse(readFileSync(path.join(evidenceRoot, name), 'utf8'));
      if (Array.isArray(receipt.versions) && receipt.versions.some((entry) => entry?.version === version)) {
        covering.push({ at: Date.parse(receipt.observedAt) || 0, status: receipt.status });
      }
    } catch { /* an unreadable receipt covers nothing */ }
  }
  if (!covering.length) return null;
  return covering.sort((a, b) => b.at - a.at)[0].status === 'passed' ? 'passed' : 'failed';
}
