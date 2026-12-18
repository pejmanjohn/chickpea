import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { SandboxPolicyState, type SandboxPolicyStorage } from '../src/sandbox/cloudflare-policy.ts';
import { engineDaemon, type DaemonInput, type DaemonOutput } from '../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, type EngineLaunch } from '../src/sandbox/native/daemon-protocol.ts';
import {
  ENGINE_GRANT_MAX_MS, ENGINE_TURN_MAX_MS, EngineSandboxState,
  type EngineContainer, type EngineEgressCall, type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport,
} from '../src/sandbox/native/engine-grant.ts';
import { readProgress } from '../src/sandbox/native/practice-worker.ts';

const ENGINE_RECORD = 'chickpea.sandbox.engine.v1';
const TURN_ID = 'chickpea.sandbox.turn-id.v1';
const POLICY = 'chickpea.sandbox.egress-policy.v2';
const DAY = 86_400_000;

class MemoryStorage implements SandboxPolicyStorage {
  readonly values = new Map<string, unknown>();
  readonly reads: string[] = [];
  async get<T>(key: string): Promise<T | undefined> {
    this.reads.push(key);
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, structuredClone(value)); }
}

function jobFor(expiresAt = Date.now() + DAY) {
  return {
    hostId: 'engine_a', harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'owner',
    instanceId: 'instance', submissionId: randomUUID(), generation: 1, expiresAt,
  };
}
type Job = ReturnType<typeof jobFor>;

const turn = {
  turnJobId: 'turnjob_1', instanceId: 'instance', flueSubmissionId: 'flue_1', agentId: 'agent_a',
  ownerMembershipId: 'member_owner', apiModel: 'claude-sonnet-4-6',
};
const startCommand = {
  kind: 'start' as const,
  turn: { instructions: 'Read only.', message: 'Order?', reads: [{ name: 'lookup', description: 'Lookup', inputSchema: {} }] },
};
const usage = { input: 40, output: 1, cacheRead: 0, cacheWrite: 0 };

/** The SDK's container calls over the real daemon handler, so the state and the daemon speak their real protocol. */
function fakeContainer() {
  const calls = {
    started: [] as Array<{ command: string; options: { processId: string; env: Record<string, string> } }>,
    ready: [] as unknown[], killed: [] as string[], fetched: 0, posted: [] as Array<Record<string, unknown>>,
  };
  const launches: EngineLaunch[] = [];
  const daemons: Array<{ key: string; handle(input: DaemonInput): Promise<DaemonOutput> }> = [];
  const jobs = new Map<string, Job>();
  const state = { running: false, reachable: true, beforeFetch: undefined as ((body: string) => Promise<void>) | undefined };

  function boot(key: string) {
    const name = `boot-${daemons.length + 1}`;
    daemons.push({ key, handle: engineDaemon({
      boot: name, key,
      execution(launch) {
        launches.push(launch);
        return {
          async execute(running, permit) {
            await permit();
            const output = await running.reads[0]!.call({ order: '43' }, 'toolu_1');
            await permit();
            return 'Order 43: ' + output;
          },
          async stop() { return true; },
          async erase() {},
        };
      },
    }) });
    state.running = true;
    state.reachable = true;
  }

  const api: EngineContainer = {
    running: () => state.running,
    async fetch(request, port) {
      calls.fetched += 1;
      assert.equal(port, ENGINE_DAEMON_PORT);
      const daemon = daemons.at(-1);
      if (!state.running || !state.reachable || !daemon) throw new TypeError('connection refused');
      const body = await request.text();
      await state.beforeFetch?.(body);
      const message = JSON.parse(body) as { request?: { job: Job } };
      calls.posted.push(message as Record<string, unknown>);
      if (message.request) jobs.set(message.request.job.submissionId, message.request.job);
      const output = await daemon.handle({
        method: request.method, path: new URL(request.url).pathname,
        key: request.headers.get(ENGINE_KEY_HEADER) ?? undefined, body,
      });
      return output.body === undefined ? new Response(null, { status: output.status }) : Response.json(output.body, { status: output.status });
    },
    async startProcess(command, options) {
      calls.started.push({ command, options });
      boot(options.env.CHICKPEA_ENGINE_KEY!);
      return { async waitForPort(port, ready) { calls.ready.push({ port, ...ready }); } };
    },
    async killProcess(processId) {
      calls.killed.push(processId);
      state.reachable = false;
    },
  };

  /** Ends every session directly, as the worker's own deadline would, so no worker timer outlives the test. */
  async function stopSessions() {
    for (const daemon of daemons) {
      for (const job of jobs.values()) {
        const body = JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0, request: { job, command: { kind: 'stop' } } });
        await daemon.handle({ method: 'POST', path: '/link', key: daemon.key, body });
      }
    }
  }

  return { api, calls, launches, state, stopSessions, rebootWithSameKey: () => boot(daemons.at(-1)!.key) };
}

function setup(t: TestContext, options: { enabled?: boolean } = {}) {
  const storage = new MemoryStorage();
  const policy = new SandboxPolicyState(storage);
  const container = fakeContainer();
  const clock = { now: Date.now() };
  let draws = 0;
  const engine = new EngineSandboxState({
    enabled: () => options.enabled ?? true,
    storage,
    claimHost: () => policy.claimEngineHost(),
    container: container.api,
    now: () => clock.now,
    randomBytes: (length) => new Uint8Array(length).fill(++draws),
  });
  t.after(() => container.stopSessions());

  const link = (call: EngineLinkCall) => engine.link(call);
  const egress = (call: EngineEgressCall) => engine.egress(call);
  async function progress(job: Job, command: Record<string, unknown>) {
    const result = await link({ op: 'exchange', request: { job, command } } as EngineLinkCall);
    assert.equal(result.ok, true, JSON.stringify(result));
    return readProgress(job, (result as Extract<EngineLinkResult, { ok: true }>).reply);
  }
  /** A prepared host with one started turn. */
  async function started(job = jobFor()) {
    assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
    const result = await link({ op: 'start', turn, request: { job, command: startCommand } });
    assert.equal(result.ok, true, JSON.stringify(result));
    return { job, placeholder: container.launches.at(-1)!.placeholder };
  }
  /** The turn's next launch in place of `previous`, whose session ends first, as the harness ends it. */
  async function replaced(previous: Job, job = jobFor(previous.expiresAt)) {
    await progress(previous, { kind: 'stop' });
    await progress(previous, { kind: 'erase' });
    const result = await link({ op: 'start', turn, request: { job, command: startCommand }, replaces: previous.submissionId });
    assert.equal(result.ok, true, JSON.stringify(result));
    return { job, placeholder: container.launches.at(-1)!.placeholder, result };
  }
  const grant = () => (storage.values.get(ENGINE_RECORD) as { grant?: Record<string, unknown> }).grant;
  return { storage, policy, container, clock, engine, link, egress, progress, started, replaced, grant };
}

test('prepare starts the daemon once, without arguments, with its key only in the process environment', async (t) => {
  const { link, container } = setup(t);
  assert.deepEqual(await Promise.all([link({ op: 'prepare' }), link({ op: 'prepare' })]), [{ ok: true }, { ok: true }]);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });

  assert.equal(container.calls.started.length, 1, 'concurrent and repeated prepares share one daemon');
  const [{ command, options }] = container.calls.started as [typeof container.calls.started[number]];
  assert.equal(command, 'node /opt/chickpea/engine/daemon.mjs');
  assert.deepEqual(Object.keys(options), ['processId', 'env']);
  assert.equal(options.processId, 'chickpea-engine');
  assert.deepEqual(Object.keys(options.env), ['CHICKPEA_ENGINE_KEY']);
  assert.match(options.env.CHICKPEA_ENGINE_KEY!, /^[0-9a-f]{64}$/);
  assert.deepEqual(container.calls.ready, [{ port: 4319, mode: 'http', path: '/health', status: 200, timeout: 15_000, interval: 100 }]);
});

test('prepare treats a daemon speaking protocol 2 as absent even when its boot matches', async (t) => {
  const { link, container } = setup(t);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  const fetch = container.api.fetch;
  container.api.fetch = async (request, port) => {
    const response = await fetch(request, port);
    if (container.calls.started.length > 1) return response;
    return Response.json({ ...await response.json(), v: 2 });
  };
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  assert.deepEqual(container.calls.killed, ['chickpea-engine']);
  assert.equal(container.calls.started.length, 2);
});

test('an object that opened a workspace turn never becomes an engine host', async (t) => {
  const { link, policy, storage, container } = setup(t);
  await policy.prepareTurn('turn-a');
  assert.deepEqual(await link({ op: 'prepare' }), { ok: false, reason: 'role_conflict' });
  assert.equal(storage.values.has(ENGINE_RECORD), false);
  assert.equal(await policy.getTurnId(), 'turn-a');
  assert.deepEqual(container.calls.started, []);
});

test('an engine host opens no workspace turn and reports itself to the egress handlers', async (t) => {
  const { link, policy } = setup(t);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  await assert.rejects(policy.prepareTurn('turn-b'), /engine host/);
  await assert.rejects(policy.configureEgress({ mode: 'app', grants: [], packageRegistryHosts: ['registry.npmjs.org'] }, 'turn-b'), /engine host/);
  assert.deepEqual(await policy.egressContext(), { engine: true, policy: { grants: [], mode: null } });
});

test('refusing an engine host costs a workspace turn no storage read', async () => {
  const storage = new MemoryStorage();
  const policy = new SandboxPolicyState(storage);
  const reads = async (run: () => Promise<unknown>) => {
    storage.reads.length = 0;
    await run();
    return [...storage.reads];
  };
  // The counts measured on 26611f6e, before the guard existed.
  assert.deepEqual(await reads(() => policy.prepareTurn('turn-a')), [TURN_ID]);
  assert.deepEqual(await reads(() => policy.prepareTurn('turn-a')), [TURN_ID]);
  assert.deepEqual(await reads(() => policy.configureEgress({ mode: 'app', grants: [] }, 'turn-b')), [TURN_ID]);
  assert.deepEqual(await reads(() => policy.egressContext()), [TURN_ID, POLICY]);
});

test('one grant at a time: another submission is busy until the grant is released or has expired', async (t) => {
  const { link, egress, progress, started, container, clock } = setup(t);
  const first = await started();
  const second = jobFor();
  const startSecond = () => link({ op: 'start', turn, request: { job: second, command: startCommand } });

  assert.deepEqual(await startSecond(), { ok: false, reason: 'busy' });
  assert.equal(container.launches.length, 1, 'the busy start never reached the daemon');
  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: true, seq: 0 });

  assert.deepEqual(await progress(first.job, { kind: 'stop' }), { kind: 'stopped' });
  assert.deepEqual(await link({ op: 'release', linkSubmissionId: first.job.submissionId }), { ok: true });
  assert.equal((await startSecond()).ok, true);
  assert.equal(container.launches.length, 2);
  assert.notEqual(container.launches[1]!.placeholder, first.placeholder, 'each launch has its own placeholder');
  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: false });

  // A coordinator that died leaves a grant that stops blocking once it expires.
  clock.now += ENGINE_GRANT_MAX_MS;
  await container.stopSessions();
  const third = jobFor();
  assert.equal((await link({ op: 'start', turn, request: { job: third, command: startCommand } })).ok, true);
  assert.equal(container.launches.length, 3);
});

test('a grant lives ten minutes plus slack from its start whatever expiry the caller passes', async (t) => {
  const { link, egress, started, clock } = setup(t);
  assert.equal(ENGINE_TURN_MAX_MS, 600_000);
  assert.equal(ENGINE_GRANT_MAX_MS, 605_000);
  const { job, placeholder } = await started(jobFor(Date.now() + 365 * DAY));
  assert.equal((await link({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok, true);

  clock.now += ENGINE_GRANT_MAX_MS - 1;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 1 });

  clock.now += 1;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false }, 'an unspent permit ends with the grant');
  assert.deepEqual(await egress({ op: 'report', placeholder, report: { seq: 1, responseId: 'msg_1', state: 'started', usage } }), { allow: false });
  assert.deepEqual(await link({ op: 'exchange', request: { job, command: { kind: 'poll' } } }), { ok: false, reason: 'expired' });
  assert.deepEqual(await link({ op: 'start', turn, request: { job, command: startCommand } }), { ok: false, reason: 'expired' });
});

test('a caller expiry shorter than the clamp is kept', async (t) => {
  const { egress, started, clock } = setup(t);
  const { placeholder } = await started(jobFor(clock.now + 10_000));
  clock.now += 9_999;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 0 });
  clock.now += 1;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
});

test('a repeated start keeps the grant, its counts and its placeholder', async (t) => {
  const { link, egress, started, container } = setup(t);
  const { job, placeholder } = await started();
  assert.equal((await link({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok, true);
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq: 1 });

  const repeated = await link({ op: 'start', turn, request: { job, command: startCommand } });
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  const starts = container.calls.posted.filter(({ kind }) => kind === 'start') as Array<{ launch: EngineLaunch }>;
  assert.deepEqual(starts.map(({ launch }) => launch.placeholder), [placeholder, placeholder], 'the daemon is sent the stored placeholder again');
  assert.equal(container.launches.length, 1);
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 1 }, 'the running CLI keeps a bearer that matches');
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false }, 'the repeat did not reset the spend count');
});

test('a spend needs an unspent permit, the grant model and the placeholder, and a replayed permit adds none', async (t) => {
  const { egress, progress, started } = setup(t);
  const { job, placeholder } = await started();
  const spend = (overrides: { placeholder?: string; model?: string } = {}) =>
    egress({ op: 'spend', placeholder, model: turn.apiModel, ...overrides });

  assert.deepEqual(await spend(), { allow: false }, 'no permit yet');
  await progress(job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await progress(job, { kind: 'permit', seq: 1 }),
    { kind: 'read', seq: 2, name: 'lookup', args: { order: '43' }, callId: 'toolu_1' }, 'a replayed permit still reaches the daemon');

  assert.deepEqual(await spend({ model: 'claude-opus-4-7' }), { allow: false });
  assert.deepEqual(await spend({ model: 'anthropic/claude-sonnet-4-6' }), { allow: false });
  for (const wrong of [placeholder.slice(0, -1) + (placeholder.endsWith('0') ? '1' : '0'), placeholder + '0', placeholder.slice(0, -1), '']) {
    assert.deepEqual(await spend({ placeholder: wrong }), { allow: false }, `placeholder ${wrong.length} characters long`);
  }
  assert.deepEqual(await spend(), { allow: true, seq: 1 }, 'the refusals above spent nothing');
  assert.deepEqual(await spend(), { allow: false }, 'the permit sent twice counted once');

  await progress(job, { kind: 'result', seq: 2, output: 'shipped' });
  assert.deepEqual(await progress(job, { kind: 'poll' }), { kind: 'model', seq: 3 });
  await progress(job, { kind: 'permit', seq: 3 });
  await progress(job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await spend(), { allow: true, seq: 3 });
  assert.deepEqual(await spend(), { allow: false }, 'an older permit replayed after a newer one counted nothing');
});

test('a daemon with another boot, a daemon that is gone and a stopped container are lost, and none is replaced inside the turn', async (t) => {
  const { link, started, container } = setup(t);
  const { job } = await started();
  const poll = () => link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });

  container.rebootWithSameKey();
  assert.deepEqual(await poll(), { ok: false, reason: 'lost' }, 'a reply from another boot');
  assert.deepEqual(await link({ op: 'start', turn, request: { job, command: startCommand } }), { ok: false, reason: 'lost' },
    'another boot accepts a repeated start as a new session, which is not this turn');

  container.state.reachable = false;
  assert.deepEqual(await poll(), { ok: false, reason: 'lost' }, 'nothing answers');

  container.state.running = false;
  const fetched = container.calls.fetched;
  assert.deepEqual(await poll(), { ok: false, reason: 'lost' });
  assert.equal(container.calls.fetched, fetched, 'a stopped container is not fetched, which would start a new one');

  assert.deepEqual(await link({ op: 'prepare' }), { ok: false, reason: 'busy' });
  assert.equal(container.calls.started.length, 1, 'no daemon was started while the grant lives');

  assert.deepEqual(await link({ op: 'release', linkSubmissionId: job.submissionId }), { ok: true });
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  assert.equal(container.calls.started.length, 2);
  const [first, second] = container.calls.started.map(({ options }) => options.env.CHICKPEA_ENGINE_KEY);
  assert.notEqual(first, second, 'a new daemon gets a new key');
});

test('a turn that starts while prepare is still probing the daemon keeps its daemon and its grant', async (t) => {
  const { link, egress, container } = setup(t);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  const job = jobFor();
  container.state.beforeFetch = async (body) => {
    if (body !== '{}') return;
    container.state.beforeFetch = undefined;
    assert.equal((await link({ op: 'start', turn, request: { job, command: startCommand } })).ok, true);
    throw new Error('the probe timed out');
  };

  assert.deepEqual(await link({ op: 'prepare' }), { ok: false, reason: 'busy' });
  assert.equal(container.calls.started.length, 1);
  assert.deepEqual(container.calls.killed, []);
  assert.deepEqual(await egress({ op: 'check', placeholder: container.launches[0]!.placeholder }), { allow: true, seq: 0 });
});

test('a running daemon that does not accept the stored key is killed and replaced when no turn is live', async (t) => {
  const { link, storage, container } = setup(t);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  const record = storage.values.get(ENGINE_RECORD) as { daemon: { key: string } };
  record.daemon.key = 'f'.repeat(64);

  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  assert.deepEqual(container.calls.killed, ['chickpea-engine']);
  assert.equal(container.calls.started.length, 2);
});

test('release twice is safe, and only the holder releases', async (t) => {
  const { link, egress, started, storage } = setup(t);
  const { job, placeholder } = await started();

  assert.deepEqual(await link({ op: 'release', linkSubmissionId: randomUUID() }), { ok: true });
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 0 }, 'another submission released nothing');

  assert.deepEqual(await link({ op: 'release', linkSubmissionId: job.submissionId }), { ok: true });
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
  const released = structuredClone(storage.values.get(ENGINE_RECORD)) as { role: string; daemon?: unknown; grant?: unknown };
  assert.equal(released.grant, undefined);
  assert.ok(released.daemon, 'the daemon stays for the next turn');

  assert.deepEqual(await link({ op: 'release', linkSubmissionId: job.submissionId }), { ok: true });
  assert.deepEqual(storage.values.get(ENGINE_RECORD), released);
  assert.deepEqual(await link({ op: 'exchange', request: { job, command: { kind: 'poll' } } }), { ok: false, reason: 'no_grant' });
});

test('a usage report is stored for a spent permit and returned with the next exchange', async (t) => {
  const { link, egress, progress, started } = setup(t);
  const { job, placeholder } = await started();
  const report = (state: EngineReport['state'], overrides: Partial<EngineReport> = {}): EngineReport =>
    ({ seq: 1, responseId: 'msg_1', state, usage: { ...usage, output: state === 'final' ? 6 : 1 }, ...overrides });
  // Any exchange carries the newest report. An attach is not held by the daemon the way an unchanged poll is.
  const attached = async () => {
    const result = await link({ op: 'exchange', request: { job, command: { kind: 'attach' } } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.spent, 1, 'the count arrives even before the report');
    return result.report;
  };

  await progress(job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await egress({ op: 'report', placeholder, report: report('started') }), { allow: false }, 'nothing was spent yet');
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq: 1 });
  assert.equal(await attached(), undefined);

  assert.deepEqual(await egress({ op: 'report', placeholder: placeholder + '0', report: report('started') }), { allow: false });
  assert.deepEqual(await egress({ op: 'report', placeholder, report: report('started', { seq: 2 }) }), { allow: false }, 'a permit never given');
  assert.deepEqual(await egress({ op: 'report', placeholder, report: report('started') }), { allow: true, seq: 1 });
  assert.deepEqual(await attached(), report('started'));

  assert.deepEqual(await egress({ op: 'report', placeholder, report: report('final') }), { allow: true, seq: 1 });
  assert.deepEqual(await attached(), report('final'), 'the newest report is the one carried');
});

test('with native engines off nothing is read, written or started', async (t) => {
  const { link, egress, storage, container } = setup(t, { enabled: false });
  assert.deepEqual(await link({ op: 'prepare' }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(await egress({ op: 'check', placeholder: 'sk-ant-oat01-cpe-' + '01'.repeat(16) }), { allow: false });
  assert.deepEqual(storage.reads, []);
  assert.equal(storage.values.size, 0);
  assert.deepEqual(container.calls.started, []);
});

test('a start needs a prepared host, and a call of the wrong shape is refused before any state is read', async (t) => {
  const { link, egress, storage, container } = setup(t);
  const job = jobFor();
  assert.deepEqual(await link({ op: 'start', turn, request: { job, command: startCommand } }), { ok: false, reason: 'unavailable' });
  assert.equal(storage.values.has(ENGINE_RECORD), false, 'a start never makes an object an engine host');

  storage.reads.length = 0;
  const malformed: unknown[] = [
    { op: 'exchange', request: { job, command: startCommand } },
    { op: 'start', turn, request: { job, command: { kind: 'poll' } } },
    { op: 'start', turn: { ...turn, apiModel: '' }, request: { job, command: startCommand } },
    { op: 'start', turn, request: { job: { ...job, expiresAt: undefined }, command: startCommand } },
    { op: 'release', linkSubmissionId: 'not-a-uuid' },
    { op: 'start', turn, request: { job, command: startCommand }, replaces: 'not-a-uuid' },
    { op: 'start', turn, request: { job, command: startCommand }, replaces: randomUUID(),
      restoredFileCheck: { previousAnswer: 'a'.repeat(128_001), continuation: 'Check files.' },
      restore: [{ name: 'bash', callId: 'toolu_shell', args: {}, output: 'finished' }] },
    { op: 'start', turn, request: { job, command: startCommand }, restore: Array.from({ length: 65 }, (_, index) => (
      { name: 'lookup', callId: `toolu_${index}`, args: {}, output: 'shipped' })) },
  ];
  for (const call of malformed) {
    assert.deepEqual(await link(call as EngineLinkCall), { ok: false, reason: 'unavailable' }, JSON.stringify(call));
  }
  assert.deepEqual(await egress({ op: 'spend', placeholder: 'x' } as unknown as EngineEgressCall), { allow: false });
  assert.deepEqual(storage.reads, []);
  assert.deepEqual(container.calls.started, []);
});

test('a spend needs a permit newer than the last spend, so permits that were not spent never add up', async (t) => {
  const { egress, progress, started } = setup(t);
  const { job, placeholder } = await started();
  const spend = () => egress({ op: 'spend', placeholder, model: turn.apiModel });

  await progress(job, { kind: 'permit', seq: 1 });
  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await spend(), { allow: true, seq: 3 });
  assert.deepEqual(await spend(), { allow: false }, 'two permits with no request between them allow one request');

  await progress(job, { kind: 'permit', seq: 3 });
  await progress(job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await spend(), { allow: false }, 'a replayed permit does not reopen the latch');

  await progress(job, { kind: 'permit', seq: 5 });
  assert.deepEqual(await spend(), { allow: true, seq: 5 });
});

test('a replacement launch takes over its turn\'s grant with a new placeholder, the first expiry and the turn\'s counts', async (t) => {
  const { link, egress, progress, started, replaced, grant, container, clock } = setup(t);
  const opened = clock.now;
  const first = await started();
  await progress(first.job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await egress({ op: 'spend', placeholder: first.placeholder, model: turn.apiModel }), { allow: true, seq: 1 });
  const report: EngineReport = { seq: 1, responseId: 'msg_1', state: 'final', usage };
  assert.deepEqual(await egress({ op: 'report', placeholder: first.placeholder, report }), { allow: true, seq: 1 });

  clock.now += 60_000;
  const second = await replaced(first.job);
  assert.equal(second.result.ok && second.result.spent, 1, 'the turn count survives a replacement');
  assert.equal(second.result.ok && second.result.report, undefined, 'the replaced launch\'s report answers no permit of this one');
  assert.notEqual(second.placeholder, first.placeholder);
  assert.deepEqual(grant(), {
    turn, job: second.job, placeholder: second.placeholder, expiresAt: opened + ENGINE_GRANT_MAX_MS,
    launches: 2, permittedSeq: 0, spentSeq: 0, spent: 1,
  });
  assert.deepEqual(container.launches.map(({ restore }) => restore), [undefined, []]);
  assert.deepEqual(container.launches.map(({ maxModelRequests }) => maxModelRequests), [32, 31], 'a launch may ask for what the turn has left');

  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: false }, 'the replaced CLI\'s bearer matches nothing');
  assert.deepEqual(await link({ op: 'exchange', request: { job: first.job, command: { kind: 'permit', seq: 9 } } }), { ok: false, reason: 'no_grant' });
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 0 }, 'permit numbers start again');
  await progress(second.job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await egress({ op: 'report', placeholder: second.placeholder, report }), { allow: false }, 'this launch has spent nothing yet');

  const repeated = await link({ op: 'start', turn, request: { job: second.job, command: startCommand }, replaces: first.job.submissionId });
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 1 }, 'a repeated replacement start keeps its grant');
  assert.equal(grant()?.launches, 2);

  clock.now = opened + ENGINE_GRANT_MAX_MS - 1;
  assert.deepEqual(await egress({ op: 'spend', placeholder: second.placeholder, model: turn.apiModel }), { allow: true, seq: 1 });
  clock.now += 1;
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: false }, 'the replacement did not move the expiry');
});

test('a start that is not its turn\'s own replacement is refused and leaves the grant as it was', async (t) => {
  const { link, egress, started, grant, container, clock } = setup(t);
  const first = await started();
  const before = structuredClone(grant());
  const request = (expiresAt = first.job.expiresAt) => ({ job: jobFor(expiresAt), command: startCommand });
  const replaces = first.job.submissionId;
  const refused: Array<[string, EngineLinkCall, EngineLinkRefusal]> = [
    ['no replaces', { op: 'start', turn, request: request() }, 'busy'],
    ['a wrong replaces', { op: 'start', turn, request: request(), replaces: randomUUID() }, 'busy'],
    ['another turn', { op: 'start', turn: { ...turn, flueSubmissionId: 'flue_2' }, request: request(), replaces }, 'busy'],
    ['a later expiry', { op: 'start', turn, request: request(first.job.expiresAt + 1), replaces }, 'busy'],
  ];
  for (const [name, call, reason] of refused) {
    assert.deepEqual(await link(call), { ok: false, reason }, name);
    assert.deepEqual(grant(), before, name);
  }
  assert.equal(container.launches.length, 1, 'no refused start reached the daemon');
  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: true, seq: 0 });

  clock.now += ENGINE_GRANT_MAX_MS;
  assert.deepEqual(await link({ op: 'start', turn, request: request(), replaces }), { ok: false, reason: 'expired' },
    'a replacement never opens a new grant for a turn whose grant has ended');
  assert.deepEqual(await link({ op: 'start', turn, request: request(), replaces: randomUUID() }), { ok: false, reason: 'no_grant' });
  assert.deepEqual(grant(), before);

  assert.deepEqual(await link({ op: 'release', linkSubmissionId: replaces }), { ok: true });
  assert.deepEqual(await link({ op: 'start', turn, request: request(), replaces }), { ok: false, reason: 'no_grant' },
    'a released grant is not reopened by naming it');
  assert.equal(grant(), undefined);
});

test('a turn launches at most three times', async (t) => {
  const { link, egress, started, replaced, grant, container } = setup(t);
  const first = await started();
  const second = await replaced(first.job);
  const third = await replaced(second.job);
  assert.equal(grant()?.launches, 3);
  const before = structuredClone(grant());

  const fourth = { job: jobFor(third.job.expiresAt), command: startCommand };
  assert.deepEqual(await link({ op: 'start', turn, request: fourth, replaces: third.job.submissionId }), { ok: false, reason: 'launch_limit' });
  assert.deepEqual(grant(), before);
  assert.equal(container.launches.length, 3);
  assert.deepEqual(await egress({ op: 'check', placeholder: third.placeholder }), { allow: true, seq: 0 }, 'the third launch keeps its grant');
});

test('a turn spends at most 32 model requests over all its launches', async (t) => {
  const { egress, progress, started, replaced, grant, container } = setup(t);
  // Odd numbers, as a launch's permits are. An even one would answer the fixture's pending read.
  async function requests(job: Job, placeholder: string, count: number) {
    for (let seq = 1; seq < 2 * count; seq += 2) {
      await progress(job, { kind: 'permit', seq });
      assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq });
    }
  }
  const first = await started();
  await requests(first.job, first.placeholder, 20);
  const second = await replaced(first.job);
  await requests(second.job, second.placeholder, 12);
  assert.equal(grant()?.spent, 32);

  await progress(second.job, { kind: 'permit', seq: 25 });
  assert.deepEqual(await egress({ op: 'spend', placeholder: second.placeholder, model: turn.apiModel }), { allow: false }, 'the 33rd request');
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 25 });

  const third = await replaced(second.job);
  assert.equal(container.launches.at(-1)!.maxModelRequests, 1, 'the daemon takes no launch of zero requests');
  await progress(third.job, { kind: 'permit', seq: 1 });
  assert.deepEqual(await egress({ op: 'spend', placeholder: third.placeholder, model: turn.apiModel }), { allow: false },
    'another launch does not reopen the count');
  assert.equal(grant()?.spent, 32);
});

test('a stored grant of the earlier shape reads as no daemon and no grant, and the next prepare starts one daemon', async (t) => {
  const { link, egress, storage, container } = setup(t);
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  const { daemon } = storage.values.get(ENGINE_RECORD) as { daemon: { boot: string; key: string } };
  const job = jobFor();
  const placeholder = 'sk-ant-oat01-cpe-' + '0a'.repeat(16);
  storage.values.set(ENGINE_RECORD, {
    role: 'engine', daemon,
    grant: { turn, job, placeholder, expiresAt: Date.now() + ENGINE_GRANT_MAX_MS, permittedSeq: 1, permits: 1, spent: 0 },
  });

  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
  assert.deepEqual(await link({ op: 'exchange', request: { job, command: { kind: 'poll' } } }), { ok: false, reason: 'no_grant' });
  assert.deepEqual(await link({ op: 'start', turn, request: { job: jobFor(), command: startCommand } }), { ok: false, reason: 'unavailable' },
    'no daemon is on record');

  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  assert.deepEqual(await link({ op: 'prepare' }), { ok: true });
  assert.deepEqual(container.calls.killed, ['chickpea-engine']);
  assert.equal(container.calls.started.length, 2, 'the daemon is restarted once');
  assert.equal((await link({ op: 'start', turn, request: { job: jobFor(), command: startCommand } })).ok, true);
});

test('a replacement forwards its completed calls and previous answer without persisting them on the grant', async (t) => {
  const { link, started, progress, container, grant } = setup(t);
  const first = await started();
  await progress(first.job, { kind: 'stop' });
  await progress(first.job, { kind: 'erase' });
  const restore = [{ name: 'update_agent_memory', callId: 'toolu_1', args: { body: 'Note' }, output: '{"ok":true}' }];
  const request = { job: jobFor(first.job.expiresAt), command: startCommand };
  const restoredFileCheck = { previousAnswer: 'I saved the note.', continuation: 'Check files.' };
  assert.equal((await link({ op: 'start', turn, request, replaces: first.job.submissionId, restore, restoredFileCheck })).ok, true);
  assert.deepEqual(container.launches.map((launch) => launch.restore), [undefined, restore]);
  assert.deepEqual(container.launches.map((launch) => launch.fileCheck), [undefined, restoredFileCheck]);
  assert.doesNotMatch(JSON.stringify(grant()), /saved the note|Check files|toolu_1/);
});
