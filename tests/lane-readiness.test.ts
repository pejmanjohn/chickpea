import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { READINESS_TTL_MS, THREAD_FIX, UNCONFIRMED_TTL_MS, canStartBrowsers, laneReadiness, readReadiness, readinessFile, recordReadiness, trustedReadiness } from '../scripts/lib/lane-readiness.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { adminAccount, pageSlackAuthTest, slackAuthTest } from '../scripts/lib/lane-browser-probe.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the CLI.
import { checkAuthority, dockerCapability, gradeLane, probeLaneBrowser, probeLaneFast, sessionCapability } from '../scripts/lib/lane-readiness-probe.mjs';

const TEAM = 'T0LANE';
const CLIENT_TOKEN = 'xoxc-0000-fake-client-session-credential';
const GUI = { keychain: 'unlocked', ssh: false };
const SSH = { keychain: 'locked', ssh: true };

function checks(overrides: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = {
    wrangler: 'ok', readback: 'ok', authority: 'ok', daemon: 'running', admin: 'signed_in', slack: 'signed_in',
    docker: { state: 'ok', credentials: 'file' }, ...overrides,
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, typeof value === 'string' ? { state: value } : value]));
}

function grade(overrides: Record<string, unknown> = {}, { profile = 'core', session = GUI }: { profile?: string, session?: object } = {}) {
  return laneReadiness({ lane: 'amber', profile, session, checks: checks(overrides) });
}

test('a lane whose every check passes is ready, and each failed check names itself and its fix', () => {
  assert.deepEqual(grade().reasons, []);
  assert.equal(grade().verdict, 'ready');

  const revoked = grade({ slack: { state: 'signed_out', detail: 'token_revoked' } });
  assert.equal(revoked.verdict, 'unusable');
  assert.deepEqual(revoked.reasons.map((reason: any) => reason.code), ['slack_signed_out']);
  assert.match(revoked.reasons[0].text, /Slack is signed out in chrome-amber \(token_revoked\)/);
  assert.match(revoked.reasons[0].fix, /Sign in to Slack/);

  const admin = grade({ admin: 'signed_out' });
  assert.equal(admin.verdict, 'unusable');
  assert.equal(admin.reasons[0].code, 'admin_signed_out');
  assert.equal(grade({ admin: 'not_owner' }).reasons[0].code, 'admin_not_owner', 'a signed-in Member is not the Owner the cases need');

  for (const [name, state] of [['wrangler', 'error'], ['readback', 'missing'], ['readback', 'other_workspace'], ['authority', 'missing'], ['authority', 'error'], ['daemon', 'stopped'], ['daemon', 'held']]) {
    const graded = grade({ [name as string]: state });
    assert.equal(graded.verdict, 'unusable', `${name} ${state}`);
    assert.equal(graded.reasons[0].code, `${name}_${state}`);
  }
});

test('a check that did not answer is never counted as usable, and is asked again sooner', () => {
  const unconfirmed = grade({ slack: { state: 'unknown', detail: 'timeout' } });
  assert.equal(unconfirmed.verdict, 'unusable');
  assert.match(unconfirmed.reasons[0].text, /Slack sign-in could not be confirmed \(timeout\)/);
  assert.equal(unconfirmed.reasons[0].retry, true);
  assert.equal(grade({ admin: 'not_probed' }).verdict, 'unusable');
  assert.equal(grade({ slack: { state: 'signed_out' } }).reasons[0].retry, undefined, 'a signed-out session is an answer');
  assert.equal(grade({ authority: undefined }).verdict, null, 'a lane with a check missing is not graded at all');
  assert.equal(grade({ daemon: undefined, admin: undefined, slack: undefined }).verdict, null);
});

test('a stopped or held browser explains the lane alone: its pages were never probed', () => {
  const stopped = grade({ daemon: 'stopped', admin: undefined, slack: undefined });
  assert.equal(stopped.verdict, 'unusable');
  assert.deepEqual(stopped.reasons.map((reason: any) => reason.code), ['daemon_stopped']);
  assert.equal(stopped.reasons[0].fix, 'npm run lane:browser -- start amber');
});

test('a sandbox lane without Docker is verify-only, and a core lane does not need Docker', () => {
  for (const state of ['not_installed', 'daemon_down', 'no_amd64']) {
    const sandbox = grade({ docker: state }, { profile: 'sandbox' });
    assert.equal(sandbox.verdict, 'verify-only', state);
    assert.equal(sandbox.reasons[0].code, `docker_${state}`);
    assert.ok(sandbox.reasons[0].fix);
    assert.equal(grade({ docker: state }).verdict, 'ready', 'a core deploy builds no image');
  }
  assert.equal(grade({}, { profile: 'sandbox' }).verdict, 'ready');
  assert.equal(grade({ docker: 'error' }, { profile: 'sandbox' }).verdict, 'verify-only', 'a Docker that could not be checked cannot be relied on to deploy');
  assert.equal(grade({ docker: undefined }, { profile: 'sandbox' }).verdict, null, 'a sandbox lane is not graded without the Docker check');
  assert.equal(grade({ docker: 'not_installed', slack: 'signed_out' }, { profile: 'sandbox' }).verdict, 'unusable', 'the worst reason decides');
});

test('a session that cannot reach the keychain is limited only in what needs it', () => {
  assert.equal(grade({}, { session: SSH }).verdict, 'ready', 'a core lane whose daemon already runs is still usable');
  const stopped = grade({ daemon: 'stopped', admin: undefined, slack: undefined }, { session: SSH });
  assert.equal(stopped.reasons[0].fix, THREAD_FIX, 'this session must not start the browser, so the fix is another session');
  assert.equal(THREAD_FIX, 'Run from a thread on that machine.');
  const unsure = { keychain: 'unknown', ssh: false };
  assert.equal(grade({ daemon: 'stopped', admin: undefined, slack: undefined }, { session: unsure }).reasons[0].fix, THREAD_FIX, 'a session that may lack the keychain is not told to start a browser either');
  assert.deepEqual([GUI, { keychain: 'not_applicable', ssh: false }, SSH, unsure].map(canStartBrowsers), [true, true, false, false]);

  const keychainDocker = { state: 'ok', credentials: 'keychain' };
  const limited = grade({ docker: keychainDocker }, { profile: 'sandbox', session: SSH });
  assert.equal(limited.verdict, 'verify-only');
  assert.equal(limited.reasons[0].code, 'session_keychain_locked');
  assert.equal(limited.reasons[0].fix, THREAD_FIX);
  assert.equal(grade({ docker: keychainDocker }, { profile: 'sandbox', session: GUI }).verdict, 'ready');
  assert.equal(grade({}, { profile: 'sandbox', session: SSH }).verdict, 'ready', 'file credentials need no keychain');
});

/**
 * A lane browser tab whose page functions really run, as Chrome runs them:
 * serialised, in a world that holds only the page's own globals. `crossed` is
 * every value that came back over the DevTools socket.
 */
function tabOn(page: { url: string, text?: string, teams?: object | null, readyState?: string, fetch: (target: string, init: any) => Promise<any> }) {
  const crossed: string[] = [];
  let closed = 0;
  const world = {
    localStorage: { getItem: (key: string) => (key === 'localConfig_v2' && page.teams ? JSON.stringify({ teams: page.teams }) : null) },
    location: { href: page.url, origin: new URL(page.url).origin },
    document: { get readyState() { return page.readyState ?? 'complete'; }, body: { innerText: page.text ?? '' } },
    FormData: class { fields: Record<string, string> = {}; append(name: string, value: string) { this.fields[name] = value; } },
    fetch: page.fetch,
  };
  const evaluate = async (fn: Function, args: unknown[] = []) => {
    const text = JSON.stringify(await vm.runInNewContext(`(${fn.toString()})(...${JSON.stringify(args)})`, world));
    crossed.push(text);
    return JSON.parse(text);
  };
  return { crossed, closed: () => closed, open: async () => ({ evaluate, waitFor: evaluate, close: async () => { closed += 1; } }) };
}

function slackTab({ url = `https://app.slack.com/client/${TEAM}`, text = '', teams = { [TEAM]: { token: CLIENT_TOKEN } } as object | null, answer = { ok: true, team_id: TEAM } as unknown } = {}) {
  const requests: Array<{ target: string, token: string, credentials: string }> = [];
  const page: { url: string, text: string, teams: object | null, readyState?: string, fetch: (target: string, init: any) => Promise<any> } = { url, text, teams, fetch: async (target: string, init: any) => {
    requests.push({ target, token: init.body.fields.token, credentials: init.credentials });
    if (answer instanceof Error) throw answer;
    return { json: async () => answer };
  } };
  const tab = tabOn(page);
  // A page that never settles is read until the probe's own deadline, kept short here.
  const probe = (sleep: () => Promise<void> = async () => {}, timeoutMs = 60) => slackAuthTest({ port: 9331, teamId: TEAM, open: tab.open, sleep, timeoutMs });
  return { ...tab, page, requests, probe };
}

test('Slack is signed in only when auth.test, asked inside the tab, returns the lane\'s team', async () => {
  const signedIn = slackTab();
  assert.deepEqual(await signedIn.probe(), { state: 'signed_in' });
  assert.deepEqual(signedIn.requests, [{ target: 'https://app.slack.com/api/auth.test', token: CLIENT_TOKEN, credentials: 'include' }]);
  assert.equal(signedIn.closed(), 1, 'the probe closes the tab it opened');

  assert.deepEqual(await slackTab({ answer: { ok: true, team_id: 'T0OTHER' } }).probe(), { state: 'other_workspace' });
  assert.deepEqual(await slackTab({ answer: { ok: false, error: 'ratelimited' } }).probe(), { state: 'unknown', detail: 'ratelimited' });
  const offline = slackTab({ answer: new TypeError('Failed to fetch') });
  assert.deepEqual(await offline.probe(), { state: 'unknown', detail: 'request_failed' });
  assert.equal(offline.closed(), 1);
});

test('a Grid client address needs Slack to confirm the exact workspace, including for sibling workspaces', async () => {
  const url = 'https://app.slack.com/client/E0GRID/C0123';
  assert.deepEqual(await slackTab({ url }).probe(), { state: 'signed_in' });
  for (const team_id of ['T0SIBLING', 'E0GRID']) {
    assert.deepEqual(await slackTab({ url, answer: { ok: true, team_id } }).probe(), { state: 'other_workspace' });
  }
  const other = slackTab({ url, teams: { T0SIBLING: { token: CLIENT_TOKEN } } });
  assert.notEqual((await other.probe()).state, 'signed_in');
  assert.equal(other.requests.length, 0);
});

test('a session Slack revoked is signed out even though the page still holds its token', async () => {
  for (const error of ['token_revoked', 'invalid_auth']) {
    const revoked = slackTab({ answer: { ok: false, error } });
    assert.deepEqual(await revoked.probe(), { state: 'signed_out', detail: error });
    assert.equal(revoked.requests.length, 1, 'the page held a token, so only Slack\'s answer could tell');
    assert.equal(revoked.closed(), 1);
  }
});

test('a page without the workspace\'s client token is signed out, and Slack is never asked', async () => {
  for (const teams of [{}, null, { T0OTHER: { token: CLIENT_TOKEN } }, { [TEAM]: { url: 'https://lane.slack.com/' } }]) {
    const tokenless = slackTab({ teams });
    assert.deepEqual(await tokenless.probe(), { state: 'signed_out', detail: 'no_client_token' });
    assert.deepEqual(tokenless.requests, []);
    assert.equal(tokenless.closed(), 1);
  }
  // The page function refuses on its own too: a token that vanished between the two reads sends nothing.
  const vanished = slackTab({ teams: {} });
  assert.deepEqual(await (await vanished.open()).evaluate(pageSlackAuthTest, [TEAM]), { ok: false, team_id: null, error: 'no_client_token' });
  assert.deepEqual(vanished.requests, []);
  // A profile seeded from cookies holds no token until the client has booted: that is not signed out.
  const booting = slackTab({ teams: {} });
  let reads = 0;
  assert.deepEqual(await booting.probe(async () => { reads += 1; if (reads === 5) booting.page.teams = { [TEAM]: { token: CLIENT_TOKEN } }; }, 30_000), { state: 'signed_in' });
  const loading = slackTab({ teams: {} });
  loading.page.readyState = 'loading';
  assert.deepEqual(await loading.probe(), { state: 'unknown', detail: 'timeout' }, 'a client still loading at the deadline is not yet token-less');
  assert.deepEqual(await slackTab({ teams: {}, text: 'Ada: sign in to the staging console first' }).probe(), { state: 'signed_out', detail: 'no_client_token' }, 'a message with the sign-in phrase is not the sign-in page');
  assert.deepEqual(await slackTab({ url: 'https://example.test/offline', teams: null }).probe(), { state: 'unknown', detail: 'timeout' }, 'a tab that never reached Slack proves nothing');
  const redirected = slackTab({ url: 'https://slack.com/signin', text: 'Sign in to Slack', teams: null });
  assert.deepEqual(await redirected.probe(), { state: 'signed_out', detail: 'signin_page' });
  assert.deepEqual(await slackTab({ url: 'https://app.slack.com/client/T0OTHER/C01' }).probe(), { state: 'other_workspace' });
});

test('the Slack probe carries no token out of the page, whatever Slack answers', async () => {
  const hostile = { ok: false, error: CLIENT_TOKEN, team_id: CLIENT_TOKEN, token: CLIENT_TOKEN, user: CLIENT_TOKEN, url: `https://x/?t=${CLIENT_TOKEN}` };
  for (const answer of [{ ok: true, team_id: TEAM, token: CLIENT_TOKEN, user: 'U1', url: 'https://lane.slack.com/' }, { ok: false, error: 'token_revoked', token: CLIENT_TOKEN }, hostile, { ok: true, team_id: CLIENT_TOKEN }]) {
    const tab = slackTab({ answer });
    const result = await tab.probe();
    assert.equal(tab.requests[0]?.token, CLIENT_TOKEN, 'the token was used, inside the page');
    assert.ok(!tab.crossed.join('\n').includes(CLIENT_TOKEN), 'nothing that crossed the DevTools socket holds the token');
    assert.ok(!JSON.stringify(result).includes(CLIENT_TOKEN));
    for (const value of tab.crossed.filter((text) => text.includes('"ok"'))) {
      assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ['error', 'ok', 'team_id'], 'only ok, team_id and the error code come back');
    }
  }
  assert.deepEqual(await slackTab({ answer: hostile }).probe(), { state: 'unknown', detail: 'unreadable_answer' });

  const channelText = 'general: the launch moves to Friday';
  for (const tab of [slackTab({ text: channelText }), slackTab({ url: 'https://slack.com/signin', text: `Sign in to Slack. ${channelText}`, teams: null })]) {
    await tab.probe();
    assert.ok(!tab.crossed.join('\n').includes('launch'), 'the workspace\'s own text stays in the page');
  }
});

test('Admin is signed in only when its account API answers as the Owner', async () => {
  const origin = 'https://amber.example.workers.dev';
  const adminTab = (status: number, body: unknown) => {
    const paths: string[] = [];
    const tab = tabOn({ url: `${origin}/admin`, fetch: async (target) => { paths.push(target); return { status, json: async () => { if (body === undefined) throw new SyntaxError('not JSON'); return body; } }; } });
    return { ...tab, paths, probe: () => adminAccount({ port: 9331, origin, open: tab.open, timeoutMs: 1_000 }) };
  };
  const owner = adminTab(200, { account: { role: 'owner', email: 'owner@example.test', sessionId: 'private-session' } });
  assert.deepEqual(await owner.probe(), { state: 'signed_in' });
  assert.deepEqual(owner.paths, ['/admin/api/account']);
  assert.deepEqual(JSON.parse(owner.crossed.at(-1)!), { status: 200, role: 'owner' }, 'nothing else of the account leaves the page');
  assert.equal(owner.closed(), 1);
  assert.deepEqual(await adminTab(200, { account: { role: 'member' } }).probe(), { state: 'not_owner' });
  assert.deepEqual(await adminTab(401, { error: 'unauthorized' }).probe(), { state: 'signed_out' });
  assert.deepEqual(await adminTab(0, undefined).probe(), { state: 'signed_out' }, 'a redirect to sign in');
  assert.deepEqual(await adminTab(503, undefined).probe(), { state: 'unknown', detail: 'http_503' });
  assert.deepEqual(await adminTab(200, undefined).probe(), { state: 'unknown', detail: 'unreadable_answer' }, 'a 200 that names no role is not a Member');
  assert.deepEqual(await adminTab(200, {}).probe(), { state: 'unknown', detail: 'unreadable_answer' });
});

test('the login keychain decides the session\'s capability, on macOS only', () => {
  const security = (result: object) => {
    const commands: string[] = [];
    const session = sessionCapability({ platform: 'darwin', env: { SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' }, runCommand: (command: string, args: string[]) => { commands.push([command, ...args].join(' ')); return result; } });
    return { session, commands };
  };
  const locked = security({ status: 36, stderr: 'security: SecKeychainCopySettings <NULL>: User interaction is not allowed.\n' });
  assert.deepEqual(locked.session, { keychain: 'locked', ssh: true });
  assert.deepEqual(locked.commands, ['security show-keychain-info'], 'a read of the keychain\'s settings, never of a secret');
  assert.deepEqual(security({ status: 0, stderr: 'Keychain "<NULL>" no-timeout\n' }).session, { keychain: 'unlocked', ssh: true });
  assert.equal(security({ status: 1, stderr: 'something else' }).session.keychain, 'unknown');
  assert.equal(security({ error: new Error('spawn security ENOENT'), status: null }).session.keychain, 'unknown');
  const linux = sessionCapability({ platform: 'linux', env: {}, runCommand: () => { throw new Error('no keychain to ask'); } });
  assert.deepEqual(linux, { keychain: 'not_applicable', ssh: false });
});

test('Docker is usable when the daemon answers and buildx can target linux/amd64', (context) => {
  const home = mkdtempSync(join(tmpdir(), 'lane-readiness-docker-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const platforms = (list: string) => ({ status: 0, stdout: `Name: colima\nNodes:\nPlatforms:        ${list}\n` });
  const docker = (info: object, builder: object = platforms('linux/arm64, linux/amd64, linux/386'), env: object = { DOCKER_CONFIG: home }) =>
    dockerCapability({ env, home, runCommand: (_command: string, args: string[]) => (args[0] === 'info' ? info : builder) });
  assert.deepEqual(docker({ status: 0, stdout: '28.0\n' }), { state: 'ok', credentials: 'file' });
  assert.deepEqual(docker({ error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), status: null }), { state: 'not_installed' });
  assert.deepEqual(docker({ status: 1, stderr: 'Cannot connect to the Docker daemon' }), { state: 'daemon_down' });
  assert.deepEqual(docker({ status: 0 }, platforms('linux/arm64, linux/arm/v7')), { state: 'no_amd64' });
  assert.deepEqual(docker({ status: 0 }, { status: 1, stderr: 'docker: unknown command: docker buildx' }), { state: 'no_amd64' });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ credsStore: 'osxkeychain', auths: {} }));
  assert.deepEqual(docker({ status: 0 }), { state: 'ok', credentials: 'keychain' });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ auths: { 'registry.example': { auth: 'inline' } } }));
  assert.deepEqual(docker({ status: 0 }), { state: 'ok', credentials: 'file' });
});

test('the live-authority credentials answer, and the token goes only to the lane\'s own https origin', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'lane-readiness-authority-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const token = 'A'.repeat(43);
  const env = { CHICKPEA_LANE_CREDENTIALS_DIR: directory };
  const requests: Array<{ url: string, authorization: string }> = [];
  const answering = (status: number) => async (url: URL, init: any) => { requests.push({ url: String(url), authorization: init.headers.Authorization }); return new Response('{}', { status }); };
  assert.deepEqual(await checkAuthority({ lane: 'amber', env, fetchImpl: answering(200) }), { state: 'missing' }, 'no credential file on this machine');
  assert.deepEqual(requests, []);
  writeFileSync(join(directory, 'amber-live.json'), JSON.stringify({ origin: 'https://amber.example.workers.dev', authorityReadToken: token }));
  assert.deepEqual(await checkAuthority({ lane: 'amber', env, fetchImpl: answering(200) }), { state: 'ok' });
  assert.deepEqual(requests, [{ url: 'https://amber.example.workers.dev/internal/environment/authority', authorization: `Bearer ${token}` }]);
  const rejected = await checkAuthority({ lane: 'amber', env, fetchImpl: answering(404) });
  assert.deepEqual(rejected, { state: 'error', detail: 'http_404' });
  assert.ok(!JSON.stringify(rejected).includes(token));
  assert.deepEqual(await checkAuthority({ lane: 'amber', env, fetchImpl: async () => { throw new TypeError('fetch failed'); } }), { state: 'error', detail: 'unreachable' });
  writeFileSync(join(directory, 'cobalt-live.json'), JSON.stringify({ origin: 'http://cobalt.example.workers.dev', authorityReadToken: token }));
  requests.length = 0;
  assert.deepEqual(await checkAuthority({ lane: 'cobalt', env, fetchImpl: answering(200) }), { state: 'missing' }, 'a plain-http origin never receives the token');
  assert.deepEqual(requests, []);
});

function entry(overrides: Record<string, unknown> = {}): Record<string, any> {
  return { verdict: 'ready', reasons: [], profile: 'core', checks: checks(), ...overrides };
}

test('verdicts are cached owner-only, per lane, for an hour', (context) => {
  const home = mkdtempSync(join(tmpdir(), 'lane-readiness-cache-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const file = readinessFile(join(home, '.chickpea', 'environments'));
  assert.equal(file, join(home, '.chickpea', 'lane-readiness.json'), 'beside the registry it grades');
  assert.deepEqual(readReadiness({ file }), {}, 'no cache yet');
  const at = Date.parse('2026-12-10T10:00:00.000Z');
  recordReadiness({ amber: entry(), violet: entry({ verdict: 'unusable', reasons: [{ check: 'slack', code: 'slack_signed_out', effect: 'unusable', text: 'Slack is signed out' }] }) }, { file, session: GUI, now: at });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  recordReadiness({ cobalt: entry({ verdict: 'verify-only' }) }, { file, session: GUI, now: at + 60_000 });
  const lanes = readReadiness({ file });
  assert.deepEqual(Object.keys(lanes).sort(), ['amber', 'cobalt', 'violet'], 'grading one lane keeps the others');
  assert.equal(lanes.amber.checkedAt, '2026-12-10T10:00:00.000Z');
  assert.equal(lanes.amber.expiresAt, '2026-12-10T11:00:00.000Z');
  assert.equal(lanes.violet.reasons[0].code, 'slack_signed_out');

  assert.equal(trustedReadiness(lanes.amber, { session: GUI, now: at + READINESS_TTL_MS - 1 })?.verdict, 'ready');
  assert.equal(trustedReadiness(lanes.amber, { session: GUI, now: at + READINESS_TTL_MS }), null, 'stale after an hour');
  assert.equal(trustedReadiness(lanes.amber, { session: GUI, now: at - 1 }), null, 'a verdict from the future cannot be aged');
  assert.equal(trustedReadiness(lanes.amber, { session: SSH, now: at + 1 }), null, 'a session without the keychain does not trust what one with it saw');
  assert.equal(trustedReadiness(undefined, { session: GUI, now: at }), null);
  assert.equal(trustedReadiness({ ...lanes.violet, reasons: undefined }, { session: GUI, now: at + 1 }), null, 'an entry without its reasons cannot be read back');

  writeFileSync(file, '{ not json');
  assert.deepEqual(readReadiness({ file }), {}, 'a damaged cache holds no verdict');
  writeFileSync(file, JSON.stringify({ schemaVersion: 'another/v9', lanes: { amber: entry() } }));
  assert.deepEqual(readReadiness({ file }), {});
});

test('a verdict that rests on an unanswered probe expires in minutes, not an hour', (context) => {
  const home = mkdtempSync(join(tmpdir(), 'lane-readiness-retry-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'lane-readiness.json');
  const at = Date.parse('2026-12-10T10:00:00.000Z');
  const timedOut = laneReadiness({ lane: 'amber', profile: 'core', session: GUI, checks: checks({ slack: { state: 'unknown', detail: 'timeout' } }) });
  recordReadiness({ amber: entry({ verdict: timedOut.verdict, reasons: timedOut.reasons }) }, { file, session: GUI, now: at });
  const cached = readReadiness({ file }).amber;
  assert.equal(Date.parse(cached.expiresAt) - at, UNCONFIRMED_TTL_MS);
  assert.equal(trustedReadiness(cached, { session: GUI, now: at + UNCONFIRMED_TTL_MS }), null);
});

test('repeating the fast checks never extends the hour of the slow ones', (context) => {
  const home = mkdtempSync(join(tmpdir(), 'lane-readiness-hour-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'lane-readiness.json');
  const at = Date.parse('2026-12-10T10:00:00.000Z');
  recordReadiness({ amber: entry() }, { file, session: GUI, now: at });
  const first = readReadiness({ file }).amber;
  // 50 minutes on, a wait-claim reuses the entry's Worker read and Docker check.
  recordReadiness({ amber: entry({ notAfter: first.expiresAt }) }, { file, session: GUI, now: at + 50 * 60_000 });
  const again = readReadiness({ file }).amber;
  assert.equal(again.expiresAt, first.expiresAt, 'the slow checks are an hour old at 11:00, whatever was probed since');
  assert.equal(again.notAfter, undefined);
  assert.equal(trustedReadiness(again, { session: GUI, now: at + READINESS_TTL_MS }), null);
  recordReadiness({ amber: entry({ notAfter: '2026-12-11T00:00:00.000Z' }) }, { file, session: GUI, now: at });
  assert.equal(readReadiness({ file }).amber.expiresAt, '2026-12-10T11:00:00.000Z', 'and a later limit never lengthens it');
});

test('the fast checks only look: a stopped lane browser is reported, never started', async () => {
  const calls: string[] = [];
  const browserApi = {
    verifierRoot: () => '/lanes',
    daemonStatus: async () => { calls.push('status'); return { state: 'stopped', port: 9331 }; },
    ensureDaemon: async () => { calls.push('start'); return { state: 'running', port: 9331, started: true }; },
  };
  const pages = { adminAccount: async () => ({ state: 'signed_in' }), slackAuthTest: async () => ({ state: 'signed_in' }) };
  const registration = { workspaceId: TEAM };
  // A directory that does not exist keeps the test off this machine's own lane credentials.
  const env = { CHICKPEA_LANE_CREDENTIALS_DIR: '/nonexistent/lane-credentials' };
  assert.deepEqual(await probeLaneBrowser({ lane: 'amber', registration, env, browserApi, pages }), { checks: { daemon: { state: 'stopped' } }, started: false });
  assert.deepEqual(calls, ['status'], 'looking is the default');
  const started = await probeLaneBrowser({ lane: 'amber', registration, env, start: true, browserApi, pages });
  assert.equal(started.started, true, 'only a caller that asks, the kickoff doctor, starts one');
  assert.deepEqual(started.checks, { daemon: { state: 'running' }, admin: { state: 'not_probed' }, slack: { state: 'signed_in' } }, 'without the lane origin Admin is not probed');

  const asked: boolean[] = [];
  const fast = await probeLaneFast({
    // A named file that does not exist keeps the test off this machine's own secrets file.
    lane: 'amber', registration, env: { CHICKPEA_LANE_SECRETS_FILE: '/nonexistent/lane-secrets.env' },
    browser: async ({ start }: { start: boolean }) => { asked.push(start); return { checks: { daemon: { state: 'stopped' } }, started: false }; },
    readback: async () => ({ state: 'ok' }), authority: async () => ({ state: 'ok' }),
  });
  assert.deepEqual(asked, [false], 'wait-claim\'s probe never starts a browser');
  assert.deepEqual(fast, { daemon: { state: 'stopped' }, readback: { state: 'ok' }, authority: { state: 'ok' } });
});

test('grading a lane always reruns the fast checks and keeps a trusted entry\'s slow ones', async () => {
  const ran: string[] = [];
  const fast = async () => { ran.push('fast'); return checks({ wrangler: undefined, docker: undefined, slack: { state: 'signed_out', detail: 'token_revoked' } }); };
  const slow = async () => { ran.push('slow'); return { profile: 'sandbox', wrangler: { state: 'ok' }, docker: { state: 'not_installed' } }; };
  const readRegistration = () => ({ workspaceId: TEAM, workerName: 'chickpea-amber-live' });
  const cached = entry({ profile: 'core', checks: checks({ docker: undefined }), expiresAt: '2026-12-10T10:20:00.000Z' });

  const regraded = await gradeLane({ lane: 'amber', cached, session: GUI, readRegistration, fast, slow });
  assert.deepEqual(ran, ['fast'], 'the cached Worker read and Docker check stand; the sign-ins are asked again');
  assert.equal(regraded.verdict, 'unusable', 'a session revoked since the cache was written is caught');
  assert.equal(regraded.reasons[0].code, 'slack_signed_out');
  assert.equal(regraded.profile, 'core');
  assert.equal(regraded.notAfter, cached.expiresAt, 'the reused slow checks keep the hour they were made in');

  ran.length = 0;
  const fresh = await gradeLane({ lane: 'amber', cached: null, session: GUI, readRegistration, fast: async () => { ran.push('fast'); return checks({ wrangler: undefined, docker: undefined }); }, slow });
  assert.deepEqual(ran.sort(), ['fast', 'slow'], 'without a trusted entry every check runs');
  assert.equal(fresh.verdict, 'verify-only');
  assert.equal(fresh.notAfter, undefined, 'a full grade starts its own hour');
  assert.equal(fresh.profile, 'sandbox');
  assert.deepEqual(fresh.checks.docker, { state: 'not_installed' });
});
