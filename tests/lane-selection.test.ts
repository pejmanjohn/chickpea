import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { laneChooser, readinessChooser } from '../scripts/lib/lane-selection.mjs';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const SESSION = { keychain: 'unlocked', ssh: false };
const FREE = [{ target: 'amber' }, { target: 'cobalt' }, { target: 'violet' }];

const READY = { verdict: 'ready', reasons: [] };
const SIGNED_OUT = { verdict: 'unusable', reasons: [{ check: 'slack', code: 'slack_signed_out', effect: 'unusable', text: 'Slack is signed out in chrome-violet', fix: 'Sign in to Slack in that browser with the lane\'s test account.' }] };
const NO_DOCKER = { verdict: 'verify-only', reasons: [{ check: 'docker', code: 'docker_not_installed', effect: 'verify-only', text: 'Docker is not installed or not on PATH, so it cannot deploy the sandbox profile', fix: 'Install Docker and start it.' }] };

/** A cache entry written `ageMinutes` ago by a session like this one. */
function cached(verdict: { verdict: string, reasons: object[] }, ageMinutes = 1, keychain = 'unlocked') {
  const checkedAt = NOW - ageMinutes * 60_000;
  return { ...verdict, profile: 'core', checks: { daemon: { state: 'running' } }, keychain, checkedAt: new Date(checkedAt).toISOString(), expiresAt: new Date(checkedAt + 60 * 60_000).toISOString() };
}

function machine({ cache = {} as Record<string, object>, graded = {} as Record<string, { verdict: string, reasons: object[] }>, selector = 'any', verifyOnly = false } = {}) {
  const asked: Array<{ lane: string, withCache: boolean }> = [];
  const recorded: Record<string, any> = {};
  const warnings: string[] = [];
  const chooseLane = laneChooser({
    selector, verifyOnly, now: () => NOW,
    readSession: async () => SESSION,
    readCache: () => ({ ...cache, ...Object.fromEntries(Object.entries(recorded).map(([lane, entry]) => [lane, cached(entry, 0)])) }),
    record: (lanes: Record<string, object>) => { Object.assign(recorded, lanes); },
    grade: async (lane: string, entry: object | null) => { asked.push({ lane, withCache: entry !== null }); return { ...(graded[lane] ?? READY), profile: 'core', checks: {} }; },
    warn: (text: string) => { warnings.push(text); },
  });
  return { chooseLane, asked, recorded, warnings };
}

test('any takes only a lane that is ready on this machine', async () => {
  const run = machine({ cache: { amber: cached(SIGNED_OUT), cobalt: cached(NO_DOCKER), violet: cached(READY) } });
  assert.deepEqual(await run.chooseLane(FREE), { target: 'violet' });
  assert.deepEqual(run.asked, [{ lane: 'violet', withCache: true }], 'a fresh verdict that says no is believed without a probe');
});

test('--verify-only also takes a lane this machine can grade but not deploy to', async () => {
  const lanes = { amber: cached(SIGNED_OUT), cobalt: cached(NO_DOCKER) };
  const deploying = machine({ cache: lanes, graded: { cobalt: NO_DOCKER } });
  assert.equal(await deploying.chooseLane(FREE.slice(0, 2)), undefined);
  assert.deepEqual(deploying.asked, [], 'neither fresh verdict is acceptable, so neither lane is probed');
  const grading = machine({ cache: lanes, graded: { cobalt: NO_DOCKER }, verifyOnly: true });
  assert.deepEqual(await grading.chooseLane(FREE.slice(0, 2)), { target: 'cobalt' });
  assert.deepEqual(grading.asked, [{ lane: 'cobalt', withCache: true }]);
});

test('the chosen lane is probed again just before the claim, and a lane that fails then is passed over', async () => {
  const run = machine({ cache: { amber: cached(READY), cobalt: cached(READY) }, graded: { amber: SIGNED_OUT } });
  assert.deepEqual(await run.chooseLane(FREE.slice(0, 2)), { target: 'cobalt' }, 'amber was ready an hour ago and is revoked now');
  assert.deepEqual(run.asked, [{ lane: 'amber', withCache: true }, { lane: 'cobalt', withCache: true }]);
  assert.equal(run.recorded.amber.verdict, 'unusable', 'what the probe found replaces the cached verdict');
  assert.equal(run.recorded.cobalt.verdict, 'ready');
  assert.deepEqual(run.warnings, [], 'a lane was taken, so nothing needs saying');
});

test('a stale, missing or other-session verdict is never trusted: the lane is graded in full', async () => {
  for (const cache of [{ amber: cached(READY, 61) }, {}, { amber: cached(READY, 1, 'locked') }]) {
    const run = machine({ cache });
    assert.deepEqual(await run.chooseLane(FREE.slice(0, 1)), { target: 'amber' });
    assert.deepEqual(run.asked, [{ lane: 'amber', withCache: false }]);
  }
  const staleReady = machine({ cache: { amber: cached(READY, 61) }, graded: { amber: SIGNED_OUT } });
  assert.equal(await staleReady.chooseLane(FREE.slice(0, 1)), undefined, 'an hour-old "ready" does not get a lane claimed');
  const staleUnusable = machine({ cache: { amber: cached(SIGNED_OUT, 61) } });
  assert.deepEqual(await staleUnusable.chooseLane(FREE.slice(0, 1)), { target: 'amber' }, 'an hour-old "unusable" does not keep a lane out either');
});

test('when no free lane is usable here, each lane\'s fix is named once and the wait goes on', async () => {
  const run = machine({ cache: { amber: cached(SIGNED_OUT), cobalt: cached(NO_DOCKER) } });
  assert.equal(await run.chooseLane(FREE.slice(0, 2)), undefined);
  assert.equal(await run.chooseLane(FREE.slice(0, 2)), undefined);
  assert.equal(run.warnings.length, 1, 'a long wait does not repeat itself on every poll');
  const text = run.warnings.join('');
  assert.match(text, /wait-claim: amber is unusable on this machine:\n  Slack is signed out in chrome-violet\n      fix: Sign in to Slack/);
  assert.match(text, /wait-claim: cobalt is verify-only on this machine \(--verify-only takes it for a run that deploys nothing\):\n  Docker is not installed[^\n]*\n      fix: Install Docker/);
  assert.match(text, /still waiting; after a fix, npm run verify:live:kickoff grades the lanes again/);
  assert.deepEqual(run.asked, []);
});

test('a lane named on the command line is always taken, with a warning when this machine is not ready for it', async () => {
  const named = (cache: Record<string, object>, verifyOnly = false) => machine({ cache, selector: 'violet', verifyOnly });
  const ready = named({ violet: cached(READY) });
  assert.deepEqual(await ready.chooseLane([{ target: 'violet' }]), { target: 'violet' });
  assert.deepEqual(ready.warnings, []);
  const signedOut = named({ violet: cached(SIGNED_OUT) });
  assert.deepEqual(await signedOut.chooseLane([{ target: 'violet' }]), { target: 'violet' }, 'the caller chose the lane');
  assert.match(signedOut.warnings.join(''), /wait-claim: violet is unusable on this machine:\n  Slack is signed out/);
  const ungraded = named({});
  assert.deepEqual(await ungraded.chooseLane([{ target: 'violet' }]), { target: 'violet' });
  assert.match(ungraded.warnings.join(''), /violet has no fresh readiness verdict on this machine; npm run verify:live:kickoff grades it/);
  assert.deepEqual([...ready.asked, ...signedOut.asked, ...ungraded.asked], [], 'a named lane is never probed: today\'s claim is unchanged');
  const grading = named({ violet: cached(NO_DOCKER) }, true);
  await grading.chooseLane([{ target: 'violet' }]);
  assert.deepEqual(grading.warnings, [], 'with --verify-only a verify-only lane is what was asked for');
});

test('a readiness cache that cannot be written is said once and never stops a claim', async () => {
  const warnings: string[] = [];
  const chooseLane = laneChooser({
    selector: 'any', now: () => NOW, readSession: async () => SESSION, readCache: () => ({}),
    record: () => { throw new Error('EACCES: permission denied'); },
    grade: async () => ({ ...READY, profile: 'core', checks: {} }),
    warn: (text: string) => { warnings.push(text); },
  });
  assert.deepEqual(await chooseLane(FREE.slice(0, 1)), { target: 'amber' });
  assert.match(warnings.join(''), /could not write the readiness cache: EACCES/);
});

test('the executable\'s chooser keeps its verdicts beside the registry and never extends a reused hour', async (context) => {
  const home = mkdtempSync(join(tmpdir(), 'lane-selection-cache-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'lane-readiness.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8')).lanes.amber;
  const seen: Array<object | null> = [];
  const chooser = (now: number) => readinessChooser({
    selector: 'any', registryOptions: { root: join(home, 'environments') }, warn: () => {}, now: () => now,
    readSession: async () => SESSION,
    // Only the probes are replaced: the cache is read and written as the executable does it.
    grade: async (_lane: string, entry: { expiresAt: string } | null) => {
      seen.push(entry);
      return { ...READY, profile: 'core', checks: { daemon: { state: 'running' } }, ...(entry ? { notAfter: entry.expiresAt } : {}) };
    },
  });
  assert.deepEqual(await chooser(NOW)([{ target: 'amber' }]), { target: 'amber' });
  assert.equal(seen[0], null, 'no cache yet, so the lane is graded in full');
  const first = read();
  assert.equal(first.keychain, 'unlocked');
  assert.deepEqual(await chooser(NOW + 50 * 60_000)([{ target: 'amber' }]), { target: 'amber' });
  assert.equal((seen[1] as { expiresAt: string }).expiresAt, first.expiresAt, 'the second claim reads the first one\'s entry');
  assert.equal(read().expiresAt, first.expiresAt, 'and its re-probe leaves the hour where the slow checks put it');
});
