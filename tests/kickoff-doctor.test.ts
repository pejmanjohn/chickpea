import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { deployCommand, gatherKickoffFacts, kickoffReport, renderKickoff, telemetryReceiptFor } from '../scripts/lib/kickoff-doctor.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { slackSession } from '../scripts/lib/lane-browser-probe.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { main, parseArguments } from '../scripts/verify-live-kickoff.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { schemaStep } from '../scripts/lib/environment-preflight.mjs';

const SCHEMA = 'd1:0002_mcp_oauth;do:v11';

function lane(overrides: object = {}) {
  return {
    target: 'amber', health: 'ready', profile: 'core', liveVersion: 'b56bcee6-1', servingVersion: 'b56bcee6-1',
    schemaGeneration: SCHEMA, schemaStep: 'same', readErrors: [], modelRoles: null, providerKeys: null, versionMatchesRegistry: true,
    missingActorAliases: [], setupFlowUnprovenSince: null, claim: null, telemetryReceipt: 'passed',
    checks: checks(), ...overrides,
  };
}

/** One lane's check states as the probes report them; a bare string is a state. */
function checks(overrides: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = { daemon: 'running', admin: 'signed_in', slack: 'signed_in', readback: 'ok', authority: 'ok', ...overrides };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, typeof value === 'string' ? { state: value } : value]));
}

function facts(overrides: object = {}) {
  return {
    generatedAt: '2026-10-01T00:00:00.000Z', worktree: '/work/tree',
    node: { version: 'v24.22.1', baseline: '24.22.1', supported: true },
    dependencies: { drift: [] }, hostReservations: [],
    source: { status: 'current', approvedTip: 'a'.repeat(40) }, localSchema: SCHEMA,
    lanes: [lane()], ...overrides,
  };
}

test('a clean host and a signed-in free lane are ready, with the right deploy command', () => {
  const report = kickoffReport(facts({ lanes: [lane(), lane({ target: 'cobalt', profile: 'sandbox' })] }));
  assert.equal(report.ok, true);
  assert.deepEqual(report.ready, ['amber', 'cobalt']);
  assert.deepEqual(report.needs, []);
  assert.equal(deployCommand('cobalt', 'sandbox'), 'CHICKPEA_DEPLOY_TARGET=cobalt npm run verify:host -- --wait-ms 300000 npm run deploy:sandbox');
  const text = renderKickoff(report);
  assert.match(text, /amber: ready/);
  assert.match(text, /deploy with: CHICKPEA_DEPLOY_TARGET=amber npm run verify:host -- --wait-ms 300000 npm run deploy\n/);
  assert.match(text, /Ready: amber, cobalt\. Next: npm run env -- wait-claim amber --timeout-ms 0 --poll-ms 1000 --worktree \/work\/tree/);
});

test('host problems block the run and say how to fix them', () => {
  const report = kickoffReport(facts({
    node: { version: 'v26.7.0', baseline: '24.22.1', supported: false },
    dependencies: { drift: [{ name: 'fast-uri', installed: '3.1.7', locked: '3.1.8' }] },
    source: { status: 'behind', code: 'QA_SOURCE_BEHIND_MAIN' },
    hostReservations: [{ file: '/host/owner.json', pid: 42, cwd: '/other', startedAt: 'then', liveness: 'stopped' }],
  }));
  assert.equal(report.ok, false);
  const levels = report.host.map((c: any) => c.level);
  assert.deepEqual(levels, ['block', 'block', 'human', 'block']);
  assert.match(report.host[1].fix, /npm ci --strict-allow-scripts/);
  assert.match(report.host[3].fix, /env -- restamp/);
  assert.match(report.needs[0], /owner\.json names PID 42 .*no longer running; verify:host skips that slot and refuses when no other is free/);
  const slot = (file: string, pid: number, liveness: string) => ({ file: `/host/${file}`, pid, cwd: '/other', startedAt: 'then', liveness });
  const alive = kickoffReport(facts({ hostReservations: [slot('owner.json', 42, 'live')] }));
  assert.equal(alive.host[2].level, 'info', 'a running reservation only means a deploy waits');
  assert.match(alive.host[2].text, /reserved in owner\.json by PID 42/);
  assert.ok(!alive.host.some((c: any) => c.text === 'Host reservation is free'), 'free only when no slot is held');
  assert.equal(alive.ok, true);
  const stale = kickoffReport(facts({ hostReservations: [slot('owner.json', 42, 'stopped')] }));
  assert.equal(stale.ok, false, 'a stale slot needs a person, so the run is not ready');
  assert.equal(kickoffReport(facts({ hostReservations: [slot('owner.json', 1, 'unknown')] })).host[2].level, 'human');
  const both = kickoffReport(facts({ hostReservations: [slot('owner.json', 42, 'live'), slot('owner-2.json', 43, 'stopped')] }));
  assert.deepEqual(both.host.slice(2, 4).map((c: any) => c.level), ['info', 'human'], 'one check per held slot');
  assert.match(both.needs[0], /owner-2\.json names PID 43 .*no longer running/);
  assert.match(both.host[3].fix, /before removing the stale owner-2\.json/);
  const unreadable = kickoffReport(facts({ lanes: [], lanesError: 'TARGET_NOT_REGISTERED' }));
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.host.at(-1).text, /Could not read the lane registry or capabilities: TARGET_NOT_REGISTERED/);
});

test('lane problems are sorted into blockers and things only a person can do', () => {
  const report = kickoffReport(facts({ lanes: [
    lane({ target: 'amber', claim: { ownWorktree: false, branch: 'other-task', expiresAt: 'later' } }),
    lane({ target: 'cobalt', schemaGeneration: 'd1:0002_mcp_oauth;do:v10', schemaStep: 'one_step', checks: checks({ daemon: { state: 'held', detail: '63707' }, admin: undefined, slack: undefined }) }),
    lane({ target: 'violet', checks: checks({ admin: 'signed_out', slack: 'other_workspace' }), versionMatchesRegistry: false }),
  ] }));
  assert.equal(report.ok, false);
  assert.deepEqual(report.ready, []);
  const amber = report.lanes[0].checks.find((c: any) => c.level === 'block');
  assert.match(amber.text, /Held by another worktree on other-task/);
  assert.match(amber.fix, /never take it/);
  assert.equal(report.needs.length, 3, 'a schema advance needs no person');
  assert.ok(report.lanes[1].checks.some((c: any) => c.level === 'warn' && /Lane serves schema .*do:v10; the candidate needs .*do:v11/.test(c.text) && /schema-advance/.test(c.fix)));
  assert.match(report.needs.join('\n'), /cobalt: Lane browser profile is held by another session's Chrome \(PID 63707\)/);
  assert.match(report.needs.join('\n'), /violet: Admin is signed out/);
  assert.match(report.needs.join('\n'), /violet: Slack in chrome-violet is on a different workspace/);
  assert.match(renderKickoff(report), /No lane is ready/);
  assert.ok(report.lanes[2].checks.some((c: any) => c.level === 'warn' && /live version differs/.test(c.text)));
  const own = kickoffReport(facts({ lanes: [lane({ claim: { ownWorktree: true, branch: 'mine', expiresAt: 'later' } })] }));
  assert.equal(own.ok, true);
  const behind = kickoffReport(facts({ lanes: [lane({ schemaGeneration: 'd1:0002_mcp_oauth;do:v10', schemaStep: 'one_step' })] }));
  assert.equal(behind.ok, true, 'a lane one schema step behind is still ready; the verifier advances it');
  const ahead = kickoffReport(facts({ lanes: [lane({ schemaGeneration: 'd1:0002_mcp_oauth;do:v12', schemaStep: 'ahead' })] }));
  assert.equal(ahead.ok, false, 'the deploy refuses a lane on a newer schema');
  assert.match(ahead.lanes[0].checks.find((c: any) => c.level === 'block').text, /newer than the candidate's/);
  const far = kickoffReport(facts({ lanes: [lane({ schemaGeneration: 'd1:0002_mcp_oauth;do:v8', schemaStep: 'unreachable' })] }));
  assert.equal(far.ok, false, 'schema-advance records only one step');
  const stopped = kickoffReport(facts({ lanes: [lane({ checks: checks({ daemon: 'stopped', admin: undefined, slack: undefined }) })] }));
  assert.match(stopped.lanes[0].checks.find((c: any) => c.level === 'block').fix, /npm run lane:browser -- start amber/);
  const unprobed = kickoffReport(facts({ lanes: [lane({ checks: checks({ daemon: undefined, admin: undefined, slack: undefined }) })] }));
  assert.equal(unprobed.ok, true, '--no-browser leaves the lane ready');
  assert.equal(unprobed.lanes[0].readiness, null, 'and grades nothing for this machine');
  const readbackLevel = (readback: object) => kickoffReport(facts({ lanes: [lane({ checks: checks({ readback }) })] })).lanes[0].checks.find((c: any) => /readback/i.test(c.text));
  assert.equal(readbackLevel({ state: 'ok' }).level, 'ok');
  assert.equal(readbackLevel({ state: 'missing' }).level, 'human', 'a machine without the lane\'s token cannot read Slack exactly');
  assert.equal(readbackLevel({ state: 'other_workspace' }).level, 'human');
  assert.match(readbackLevel({ state: 'error', detail: 'token_revoked' }).text, /did not work: token_revoked/);
  const unread = kickoffReport(facts({ lanes: [lane({ readErrors: ['WORKER_DEPLOYMENT_UNAVAILABLE'], profile: 'unknown', liveVersion: null })] }));
  assert.equal(unread.ok, false, 'a lane Wrangler cannot read would fail its deploy after the claim');
  assert.match(unread.lanes[0].checks.find((c: any) => c.level === 'block').fix, /wrangler whoami/);
  const failed = kickoffReport(facts({ lanes: [lane({ telemetryReceipt: 'failed' })] }));
  assert.equal(failed.ok, false);
  assert.equal(kickoffReport(facts({ lanes: [lane({ telemetryReceipt: null })] })).ok, true, 'a missing receipt is written by the deploy');
  const mixed = kickoffReport(facts({ lanes: [lane({ profile: 'mixed' })] }));
  assert.equal(deployCommand('amber', 'mixed'), null);
  assert.ok(mixed.lanes[0].checks.some((c: any) => c.level === 'warn' && /no deploy command applies/.test(c.text)));
  assert.ok(kickoffReport(facts({ lanes: [lane({ checks: checks({ daemon: { state: 'error', detail: 'LaneBrowserError: no root' }, admin: undefined, slack: undefined }) })] })).lanes[0].checks
    .some((c: any) => c.level === 'block' && /could not be checked: LaneBrowserError/.test(c.text)), 'a daemon that did not answer is not a usable lane');
});

test('each lane is graded for this machine: ready, verify-only or unusable, and a session limit is reported once', () => {
  const report = kickoffReport(facts({
    session: { keychain: 'locked', ssh: true }, docker: { state: 'not_installed' },
    lanes: [
      lane(),
      lane({ target: 'cobalt', profile: 'sandbox' }),
      lane({ target: 'violet', checks: checks({ slack: { state: 'signed_out', detail: 'token_revoked' } }) }),
    ],
  }));
  assert.deepEqual(report.lanes.map((entry: any) => entry.readiness.verdict), ['ready', 'verify-only', 'unusable']);
  assert.deepEqual(report.ready, ['amber'], 'a lane this machine cannot deploy to is not offered to a deploying run');
  assert.deepEqual(report.verifyOnly, ['cobalt']);
  assert.equal(report.ok, true);
  assert.deepEqual(report.lanes[1].readiness.reasons.map((reason: any) => reason.code), ['docker_not_installed']);
  assert.deepEqual(report.lanes[2].readiness.reasons.map((reason: any) => reason.code), ['slack_signed_out']);
  assert.deepEqual(report.lanes[0].readiness.checks.wrangler, { state: 'ok' }, 'the entry carries the check states the cache keeps');

  const session = report.host.find((c: any) => /login keychain/.test(c.text));
  assert.equal(session.level, 'warn', 'a limit of the session, not a blocker of the host');
  assert.match(session.text, /This SSH session cannot reach the login keychain, so it cannot start a lane browser or use a Docker keychain credential helper/);
  assert.equal(session.fix, 'Run from a thread on that machine.');
  assert.ok(report.host.some((c: any) => c.level === 'warn' && /Docker is not installed or not on PATH, so a sandbox-profile lane is verify-only here/.test(c.text)));

  const text = renderKickoff(report);
  assert.match(text, /\n  amber: ready\n/);
  assert.match(text, /\n  cobalt: verify-only\n/);
  assert.match(text, /\n  violet: not ready\n/);
  assert.match(text, /✖ Docker is not installed or not on PATH, so it cannot deploy the sandbox profile\n      fix: /);
  assert.match(text, /\? Slack is signed out in chrome-violet \(token_revoked\)/);
  assert.match(text, /· On this machine: verify-only\n/);
  assert.match(text, /· On this machine: unusable\n/);
  assert.match(text, /Verify-only on this machine: cobalt\. A run that only grades what a lane serves can take one: npm run env -- wait-claim any --verify-only /);
  assert.match(report.needs.join('\n'), /violet: Slack is signed out/);

  const held = kickoffReport(facts({ lanes: [lane({ profile: 'sandbox', claim: { ownWorktree: false, branch: 'other', expiresAt: 'later' } })], docker: { state: 'daemon_down' } }));
  assert.equal(held.lanes[0].readiness.verdict, 'verify-only', 'the machine verdict does not depend on who holds the lane');
  assert.deepEqual(held.verifyOnly, [], 'but a held lane is offered to nobody');
  const working = kickoffReport(facts({ docker: { state: 'ok', credentials: 'file' }, session: { keychain: 'unlocked', ssh: false }, lanes: [lane({ profile: 'sandbox' })] }));
  assert.ok(working.host.some((c: any) => c.level === 'ok' && /Docker answers and buildx can target linux\/amd64/.test(c.text)));
  assert.ok(!working.host.some((c: any) => /keychain/.test(c.text)), 'a session with the keychain needs no line');
  assert.deepEqual(working.ready, ['amber']);
});

test('a long host hold and a silent lane holder warn, block nothing new, and are never taken', () => {
  const at = (minutesBefore: number) => new Date(Date.parse('2026-10-01T00:00:00.000Z') - minutesBefore * 60_000).toISOString();
  const held = (minutes: number) => kickoffReport(facts({ hostReservations: [{ file: '/host/owner-2.json', pid: 42, cwd: '/other', startedAt: at(minutes), liveness: 'live' }] }));
  assert.equal(held(14).host[2].level, 'info', 'under fifteen minutes a hold is ordinary');
  const long = held(16);
  assert.equal(long.host[2].level, 'warn');
  assert.match(long.host[2].text, /reserved in owner-2\.json by PID 42 .*for 16 min .*over the 15-minute warning/);
  assert.match(long.host[2].fix, /Never steal, stop or remove the reservation/);
  assert.equal(long.ok, true, 'a long hold only warns; a guarded deploy still waits for it');
  assert.deepEqual(long.needs, []);

  const claimed = (minutes: number) => kickoffReport(facts({ lanes: [
    lane({ claim: { ownWorktree: false, branch: 'other-task', expiresAt: 'later', heartbeatAt: at(minutes) } }),
    lane({ target: 'cobalt' }),
  ] }));
  const silentLine = (report: any) => report.lanes[0].checks.find((c: any) => /silent/.test(c.text));
  assert.equal(silentLine(claimed(29)), undefined, 'under thirty minutes a holder is not reported silent');
  const silent = claimed(45);
  assert.equal(silentLine(silent).level, 'warn');
  assert.match(silentLine(silent).text, /silent for 45 min/);
  assert.match(silentLine(silent).fix, /never taken automatically.*ask the maintainer once/);
  assert.deepEqual(silent.ready, ['cobalt'], 'the silent lane stays held; another lane is chosen');
  assert.deepEqual(silent.needs, [], 'silence is advisory, not a person-only blocker');
  const own = kickoffReport(facts({ lanes: [lane({ claim: { ownWorktree: true, branch: 'mine', expiresAt: 'later', heartbeatAt: at(300) } })] }));
  assert.equal(own.lanes[0].checks.some((c: any) => /silent/.test(c.text)), false, 'only another holder is reported');

  // An older checkout, such as a pinned hosted Core, never heartbeats: its
  // claim shows its claim time only and is never called silent, however old.
  const older = kickoffReport(facts({ lanes: [lane({ claim: { ownWorktree: false, branch: 'pinned', claimedAt: at(300), expiresAt: 'later', heartbeatAt: null } })] }));
  const checks = older.lanes[0].checks;
  assert.equal(checks.some((c: any) => /silent|may have stopped/.test(c.text)), false);
  const none = checks.find((c: any) => /No heartbeat/.test(c.text));
  assert.equal(none.level, 'info');
  assert.equal(none.text, `No heartbeat (older checkout): shows claim time only, claimed ${at(300)}`);
  assert.ok(checks.some((c: any) => c.level === 'block' && /Held by another worktree on pinned/.test(c.text)), 'the claim still holds the lane');
  assert.equal(kickoffReport(facts({ lanes: [lane({ claim: { ownWorktree: false, branch: 'x', claimedAt: at(1), expiresAt: 'later', heartbeatAt: at(1) } })] }))
    .lanes[0].checks.some((c: any) => /No heartbeat/.test(c.text)), false, 'a heartbeating holder is not reported as an older checkout');
});

test('a telemetry receipt counts only when it covers the serving version, and the newest decides', (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'kickoff-receipts-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, status: string, version: string, observedAt: string) =>
    writeFileSync(join(dir, name), JSON.stringify({ status, observedAt, versions: [{ version, traffic: 100 }] }));
  assert.equal(telemetryReceiptFor(dir, 'v1'), null);
  write('telemetry-v1-old.json', 'failed', 'v1', '2026-10-01T00:00:00Z');
  assert.equal(telemetryReceiptFor(dir, 'v1'), 'failed');
  // verify:telemetry --target names receipts by time only; the contents decide.
  write('telemetry-2026-10-01T01-00-00-000Z.json', 'passed', 'v1', '2026-10-01T01:00:00Z');
  assert.equal(telemetryReceiptFor(dir, 'v1'), 'passed');
  write('telemetry-v2-new.json', 'passed', 'v2', '2026-10-01T02:00:00Z');
  assert.equal(telemetryReceiptFor(dir, 'v3'), null);
  writeFileSync(join(dir, 'telemetry-broken.json'), '{');
  assert.equal(telemetryReceiptFor(dir, 'v1'), 'passed');
  assert.equal(telemetryReceiptFor(join(dir, 'missing'), 'v1'), null);
});

test('schema steps are judged the way the deploy and schema-advance judge them', () => {
  const history = { d1: ['0001', '0002'], durableObject: ['v1', 'v2', 'v3'] };
  assert.equal(schemaStep('d1:0002;do:v2', 'd1:0002;do:v2', history), 'same');
  assert.equal(schemaStep('d1:0002;do:v1', 'd1:0002;do:v2', history), 'one_step');
  assert.equal(schemaStep('d1:0001;do:v2', 'd1:0002;do:v3', history), 'one_step');
  assert.equal(schemaStep('d1:0002;do:v1', 'd1:0002;do:v3', history), 'unreachable');
  assert.equal(schemaStep('d1:0002;do:v3', 'd1:0002;do:v2', history), 'ahead');
  assert.equal(schemaStep('d1:0002;do:v9', 'd1:0002;do:v3', history), 'unreachable', 'a lane on a migration the candidate never had');
});

test('the Slack page classifier reads only the address, the visible text and which workspaces hold a token', () => {
  assert.equal(slackSession({ url: 'https://app.slack.com/client/T0B123/C01', text: '', extra: ['T0B123'] }, 'T0B123'), 'signed_in');
  assert.equal(slackSession({ url: 'https://app.slack.com/client/T999/C01', text: '' }, 'T0B123'), 'other_workspace');
  assert.equal(slackSession({ url: 'https://slack.com/signin', text: 'Sign in to Slack' }, 'T0B123'), 'signed_out');
  assert.equal(slackSession({ url: 'https://app.slack.com/workspace-signin', text: 'Sign in to your workspace' }, 'T0B123'), 'signed_out');
  assert.equal(slackSession({ url: 'https://app.slack.com/', text: '' }, 'T0B123'), 'unknown');
  assert.equal(slackSession({ url: 'https://app.slack.com/client/T0B123/C01', text: 'sign in to', extra: [] }, 'T0B123'), 'unknown', 'on the client the phrase can be a message; only the token speaks there');
});

test('a revoked Slack session that still shows the client address is not signed in', () => {
  const loading = { url: 'https://app.slack.com/client/T0B123', text: '' };
  assert.equal(slackSession({ ...loading, extra: [] }, 'T0B123'), 'unknown', 'the client address appears before Slack redirects a revoked session');
  assert.equal(slackSession({ ...loading, extra: null }, 'T0B123'), 'unknown');
  assert.equal(slackSession({ ...loading, extra: ['T0OTHER'] }, 'T0B123'), 'unknown', 'a token for another workspace proves nothing here');
  assert.equal(slackSession({ ...loading, extra: ['T0OTHER', 'T0B123'] }, 'T0B123'), 'signed_in');
});

test('facts come from injectable readers, and a claim is ours only for this checkout', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'kickoff-root-'));
  const evidence = join(root, 'evidence');
  mkdirSync(evidence);
  writeFileSync(join(evidence, 'telemetry-v1-2026-10-01T00-00-00-000Z.json'), JSON.stringify({ status: 'passed', observedAt: '2026-10-01T00:00:00Z', versions: [{ version: 'v1' }] }));
  writeFileSync(join(evidence, 'claim-heartbeat.json'), JSON.stringify({ schemaVersion: 'chickpea-environment-claim-heartbeat/v1', target: 'amber', leaseNonce: 'lease-amber', heartbeatAt: '2026-09-30T23:30:00.000Z' }));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const probed: string[] = [];
  const gathered = await gatherKickoffFacts({
    root, lanes: ['amber', 'cobalt'],
    readers: {
      nodeVersion: 'v24.22.1', lockfileDrift: () => [], hostReservations: [], secretEntries: new Map(),
      source: { status: 'current', approvedTip: 'b'.repeat(40) }, localSchema: SCHEMA,
      capabilities: [
        { target: 'amber', health: 'ready', profile: 'core', liveVersion: 'v1', servingVersion: 'v1', schemaGeneration: SCHEMA, errors: [], secrets: { OPENAI_API_KEY: true, BROWSERBASE_API_KEY: false }, defaultChatModel: 'm', modelRoles: 'm / image unset / coding unset', versionMatchesRegistry: true, missingActorAliases: [] },
        { target: 'cobalt', health: 'ready', profile: 'sandbox', liveVersion: 'v2', servingVersion: 'v2', schemaGeneration: SCHEMA, errors: ['WRANGLER_UNAVAILABLE'], secrets: null, missingActorAliases: [] },
      ],
      registry: { targets: {
        amber: { servingVersion: 'v1', evidenceRoot: evidence, claim: { target: 'amber', leaseNonce: 'lease-amber', canonicalWorktreePath: root, branch: 'mine', claimedAt: '2026-09-30T23:00:00.000Z', expiresAt: 'later' } },
        cobalt: { servingVersion: 'v2', evidenceRoot: evidence, claim: { target: 'cobalt', leaseNonce: 'lease-amber', canonicalWorktreePath: '/elsewhere', branch: 'theirs', claimedAt: '2026-09-30T22:00:00.000Z', expiresAt: 'later' } },
      } },
      session: { keychain: 'unlocked', ssh: false }, docker: { state: 'ok', credentials: 'file' },
      readback: async () => ({ state: 'ok' }), authority: async () => ({ state: 'ok' }),
      browser: async ({ lane: name, start }: { lane: string, start: boolean }) => {
        probed.push(`${name}:${start}`);
        return { started: false, checks: { daemon: { state: 'running' }, admin: { state: 'signed_in' }, slack: { state: 'signed_in' } } };
      },
    },
  });
  assert.deepEqual(probed, ['amber:true', 'cobalt:true'], 'a session that can reach the keychain starts a stopped browser');
  assert.deepEqual(gathered.lanes[0].checks, { daemon: { state: 'running' }, admin: { state: 'signed_in' }, slack: { state: 'signed_in' }, readback: { state: 'ok' }, authority: { state: 'ok' } });
  assert.equal(gathered.lanes[0].claim.ownWorktree, true);
  assert.equal(gathered.lanes[1].claim.ownWorktree, false);
  assert.equal(gathered.lanes[0].telemetryReceipt, 'passed');
  assert.equal(gathered.lanes[1].telemetryReceipt, null);
  assert.deepEqual(gathered.lanes[0].providerKeys, ['OPENAI_API_KEY']);
  assert.equal(gathered.lanes[0].claim.heartbeatAt, '2026-09-30T23:30:00.000Z', 'the heartbeat written for this lease');
  assert.equal(gathered.lanes[1].claim.heartbeatAt, null, 'a heartbeat for another lane never vouches for this claim');
  assert.equal(gathered.lanes[1].claim.claimedAt, '2026-09-30T22:00:00.000Z');
  const report = kickoffReport(gathered);
  assert.deepEqual(report.ready, ['amber']);
  assert.ok(report.lanes[1].checks.some((c: any) => c.level === 'block' && /WRANGLER_UNAVAILABLE/.test(c.text)));
  // A browser probe that throws becomes a fact, and a registry that cannot be read ends gathering, not the report.
  const machine = { session: { keychain: 'locked', ssh: true }, docker: { state: 'ok', credentials: 'file' }, readback: async () => ({ state: 'ok' }), authority: async () => ({ state: 'ok' }) };
  const starts: boolean[] = [];
  const thrown = await gatherKickoffFacts({ root, lanes: ['amber'], readers: {
    nodeVersion: 'v24.22.1', lockfileDrift: () => [], hostReservations: [], secretEntries: new Map(), source: { status: 'current', approvedTip: 'b'.repeat(40) }, localSchema: SCHEMA,
    capabilities: [{ target: 'amber', health: 'ready', profile: 'core', liveVersion: 'v1', servingVersion: 'v1', schemaGeneration: SCHEMA, errors: [], missingActorAliases: [] }],
    registry: { targets: { amber: { evidenceRoot: evidence } } }, ...machine,
    browser: async ({ start }: { start: boolean }) => { starts.push(start); throw new Error('no daemon root'); },
  } });
  assert.deepEqual(thrown.lanes[0].checks.daemon, { state: 'error', detail: 'no daemon root' });
  assert.deepEqual(starts, [false], 'a session that cannot reach the keychain never starts a browser: Chrome would empty the profile\'s cookies');
  assert.equal(thrown.startsBrowsers, false);
  const unsure = await gatherKickoffFacts({ root, lanes: ['amber'], readers: {
    nodeVersion: 'v24.22.1', lockfileDrift: () => [], hostReservations: [], secretEntries: new Map(), source: { status: 'current', approvedTip: 'b'.repeat(40) }, localSchema: SCHEMA,
    capabilities: [{ target: 'amber', health: 'ready', profile: 'core', liveVersion: 'v1', servingVersion: 'v1', schemaGeneration: SCHEMA, errors: [], missingActorAliases: [] }],
    registry: { targets: { amber: { evidenceRoot: evidence } } }, ...machine, session: { keychain: 'unknown', ssh: false },
    browser: async ({ start }: { start: boolean }) => { starts.push(start); return { started: false, checks: { daemon: { state: 'stopped' } } }; },
  } });
  assert.deepEqual(starts, [false, false], 'nor does a session whose keychain could not be asked');
  const unsureHost = kickoffReport(unsure).host.find((c: any) => /login keychain/.test(c.text));
  assert.match(unsureHost.text, /Could not tell whether this session can reach the login keychain, so it starts no lane browser/);
  assert.equal(unsureHost.fix, 'Run from a thread on that machine.');
  const broken = await gatherKickoffFacts({ root, lanes: ['amber'], readers: {
    nodeVersion: 'v24.22.1', lockfileDrift: () => [], hostReservations: [], secretEntries: new Map(), source: { status: 'current', approvedTip: 'b'.repeat(40) }, localSchema: SCHEMA, ...machine,
    get capabilities() { throw Object.assign(new Error('missing'), { code: 'TARGET_NOT_REGISTERED' }); },
  } });
  assert.equal(broken.lanesError, 'TARGET_NOT_REGISTERED');
  assert.equal(kickoffReport(broken).ok, false);
});

test('the CLI validates arguments, prints JSON on request and exits 1 when nothing is ready', async () => {
  assert.deepEqual(parseArguments(['--lane', 'violet', '--no-browser']).lanes, ['violet']);
  assert.throws(() => parseArguments(['--lane', 'teal']), /Choose a lane/);
  assert.throws(() => parseArguments(['--bogus']), /Unknown argument/);
  let out = '', err = '';
  const recorded: any[] = [];
  const io = (value: object, record = (report: any) => { recorded.push(report); }) => ({ stdout: { write: (v: string) => { out += v; } }, stderr: { write: (v: string) => { err += v; } }, gather: async () => value, record });
  assert.equal(await main(['--lane', 'teal'], io(facts())), 2);
  assert.match(err, /Usage: npm run verify:live:kickoff/);
  out = '';
  assert.equal(await main(['--json'], io(facts())), 0);
  assert.equal(JSON.parse(out).ready[0], 'amber');
  assert.equal(recorded[0].lanes[0].readiness.verdict, 'ready', 'the run hands its verdicts to the readiness cache');
  assert.equal(await main([], io(facts({ lanes: [lane({ health: 'unreachable' })] }))), 1);
  err = '';
  assert.equal(await main([], io(facts(), () => { throw new Error('read-only home'); })), 0, 'a cache that cannot be written never fails the doctor');
  assert.match(err, /Could not write the lane readiness cache: read-only home/);
});

test('a stopped lane browser is started for the verifier; a held one is never taken', async () => {
  // @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
  const { ensureDaemon } = await import('../scripts/lib/lane-browser.mjs');
  const run = async (states: string[], { startResult = 'started', startThrows = false, env = {} }: { startResult?: string, startThrows?: boolean, env?: object } = {}) => {
    const started: string[] = [];
    let index = 0;
    const result = await ensureDaemon({ lane: 'cobalt', root: '/tmp/lanes', env, sleep: async () => {}, settleMs: 1000, pollMs: 250,
      status: async () => ({ state: states[Math.min(index++, states.length - 1)] }),
      start: async ({ lane }: { lane: string }) => { started.push(lane); if (startThrows) throw new Error('per-session browser'); return { status: startResult }; } });
    return { result, started };
  };
  const stopped = await run(['stopped', 'running']);
  assert.deepEqual(stopped.started, ['cobalt']);
  assert.equal(stopped.result.started, true);
  const held = await run(['held']);
  assert.deepEqual(held.started, [], 'another browser\'s profile is left alone');
  assert.equal(held.result.state, 'held');
  const running = await run(['running']);
  assert.deepEqual(running.started, []);
  assert.equal(running.result.started, false);
  const starting = await run(['held', 'held', 'running']);
  assert.deepEqual(starting.started, [], 'a daemon another session is starting is waited for, not started twice');
  assert.equal(starting.result.state, 'running');
  const lostRace = await run(['stopped', 'running'], { startThrows: true });
  assert.equal(lostRace.result.state, 'running', 'losing a concurrent start still ends with a running daemon');
  assert.equal(lostRace.result.started, false);
  const alreadyUp = await run(['stopped', 'running'], { startResult: 'running' });
  assert.equal(alreadyUp.result.started, false, 'only a start this call made reports "Started"');
  const cloud = await run(['stopped'], { env: { CHICKPEA_LANE_COOKIES_COBALT: 'payload' } });
  assert.deepEqual(cloud.started, [], 'a cloud profile is left for serve to seed');

  const report = kickoffReport(facts({ startsBrowsers: true, lanes: [lane({ started: true })] }));
  assert.match(renderKickoff(report), /^Kickoff doctor: it claims, deploys and changes nothing, and starts any stopped lane browser\./);
  assert.match(renderKickoff(kickoffReport(facts())), /^Kickoff doctor: it claims, deploys and changes nothing\.\n/);
  assert.ok(report.lanes[0].checks.some((c: any) => c.level === 'info' && /Started chrome-amber, which was stopped/.test(c.text)));
  assert.equal(report.ok, true);
  assert.equal(parseArguments(['--no-start']).start, false);
  assert.equal(parseArguments([]).start, true);
});

test('the verifier root matches the lane browser CLI: the root variable wins, then the conventional folder', async (context) => {
  // @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
  const { verifierRoot } = await import('../scripts/lib/lane-browser.mjs');
  const home = mkdtempSync(join(tmpdir(), 'kickoff-home-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.chickpea', 'browsers'), { recursive: true });
  const explicit = join(home, 'elsewhere');
  assert.equal(verifierRoot({ env: {}, home, create: false }), join(home, '.chickpea', 'browsers'));
  assert.equal(verifierRoot({ env: { CHICKPEA_LANE_CHROME_ROOT: explicit }, home, create: false }), explicit);
});

test('on a machine that shares its lanes the doctor reads who holds each one from the lease table', () => {
  const holder = { hostname: 'laptop', worktree: '/work/chickpea-2', branch: 'fix/routing', head: 'abc12345' };
  const lease = (overrides: object) => ({ state: 'held', holder, idleSeconds: 240, takeableInSeconds: 1620, ...overrides });
  const line = (overrides: object, claim: object | null = null) =>
    kickoffReport(facts({ lanes: [lane({ claim, lease: lease(overrides) })] })).lanes[0].checks.find((c: any) => /Held|Free|lease table/.test(c.text));
  const held = line({});
  assert.deepEqual([held.level, held.text], ['block', 'Held by laptop chickpea-2 (fix/routing), idle 4 min; takeable in 27 min unless it renews']);
  assert.match(held.fix, /wait-claim <lane>, which takes the lane when its lease expires/);
  const expired = line({ state: 'expired', idleSeconds: 2460, takeableInSeconds: 0 });
  assert.deepEqual([expired.level, expired.text], ['ok', 'Held by laptop chickpea-2 (fix/routing), idle 41 min: its lease expired, so wait-claim takes the lane']);
  assert.deepEqual([line({ state: 'free', holder: null }).level, line({ state: 'free', holder: null }).text], ['ok', 'Free']);
  assert.equal(line({ state: 'window', holder: null, takeableInSeconds: 600 }).level, 'block');
  const own = line({}, { ownWorktree: true, branch: 'mine', expiresAt: 'later' });
  assert.deepEqual([own.level, own.text], ['ok', 'Held by this worktree under the shared lease, renewed 4 min ago']);
  // The placeholder claim a shared registry carries says nothing about the holder.
  const placeholder = line({ state: 'free', holder: null }, { ownWorktree: false, branch: 'shared-lane-lease', expiresAt: '9999-12-31T23:59:59.999Z' });
  assert.deepEqual([placeholder.level, placeholder.text], ['ok', 'Free']);
  const unknown = line({ error: 'LANE_COORDINATOR_UNAVAILABLE' });
  assert.deepEqual([unknown.level, /who holds this lane is unknown/.test(unknown.text)], ['warn', true]);
  assert.equal(kickoffReport(facts({ lanes: [lane({ lease: lease({ state: 'expired' }) })] })).ok, true, 'an expired holder does not block a run');
});
