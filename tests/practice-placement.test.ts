import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';

import { PracticeWorker, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { FakeTestRunInstances, startRequest, TEST_RUN_WORKSPACE } from './helpers/test-runs.ts';

const installationId = 'inst_placement';
const owner = { installationId, workspaceId: TEST_RUN_WORKSPACE, actorMembershipId: 'member_a' };
const engine = { harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture' };

function setup() {
  const installation = hostedInstallation(installationId);
  const { db, stores, env } = installation;
  const flue = new FakeTestRunInstances();
  flue.settleEvery = { kind: 'answered', reply: 'Cloud Pi', steps: [], read: [] };
  const tasks: Promise<void>[] = [];
  const credits: string[] = [];
  const events: string[] = [];
  const managed = new Map<string, PracticeWorker>();
  let now = Date.now();
  let authorize = async () => true;
  let alarm = async () => {};
  function worker(hostId: string, label: string) {
    return new PracticeWorker({ ...engine, hostId }, {
      async execute(_turn, permit) {
        events.push(label + ' launched');
        if (await permit()) events.push(label + ' first');
        if (await permit()) events.push(label + ' second');
        return label;
      },
      async stop() { events.push(label + ' stopped'); return true; },
      async erase() { events.push(label + ' erased'); },
    });
  }
  function open() {
    return new PracticePlacement(db, {
      stores: () => stores, armAlarm: () => alarm(), platformEnv: env, now: () => now,
    }, {
      flue, engine, authorize: () => authorize(), waitUntil: (work) => tasks.push(work),
      async creditBack(job) { credits.push(job.submissionId); },
      async managed({ job, command }) {
        if (command.kind === 'start') {
          assert.ok(!managed.has(job.hostId));
          managed.set(job.hostId, worker(job.hostId, 'Managed Codex'));
        }
        return managed.get(job.hostId)!.receive({ job, command });
      },
    });
  }
  const placement = open();
  function pair(label = 'Paired Codex', scope = owner) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const hostId = placement.hosts.pair(scope, publicKey, now + 60_000);
    const device = worker(hostId, label);
    const proof = async (challenge: string) => sign(null, Buffer.from(challenge), privateKey);
    const deliver = (message: LinkRequest) => device.receive(message);
    const connect = (coordinator = placement, exchange: (message: LinkRequest) => Promise<unknown> = deliver) =>
      coordinator.hosts.connect(hostId, proof, exchange);
    return { hostId, connect, deliver, proof };
  }
  function question(actorMembershipId = owner.actorMembershipId, practiceId?: string, fixtureModel = engine.model) {
    return startRequest(installation, { actorMembershipId, fixtureModel, ...(practiceId ? { practiceId } : {}) });
  }
  const row = (request: ReturnType<typeof question>) => stores.testRuns.get(request.run.testRunId)!;
  return {
    placement, open, question, pair, events, tasks, row, flue, credits, db,
    advance: (ms: number) => { now += ms; },
    onAuthorize: (check: typeof authorize) => { authorize = check; },
    onAlarm: (arm: typeof alarm) => { alarm = arm; },
  };
}

test('a cloud-only conversation switches harnesses and defaults back to Pi after restart', async () => {
  const { placement, open, question, events, tasks, row, flue } = setup();
  const first = question();
  await placement.start(first);
  await open().lifecycle.pass();
  assert.equal(row(first).result?.reply, 'Cloud Pi');
  const second = question(undefined, row(first).practiceId!);
  await placement.start(second, { kind: 'managed' });
  await Promise.all(tasks);
  await open().lifecycle.pass();
  assert.equal(row(second).result?.reply, 'Managed Codex');
  assert.equal((await open().start(second)).kind, 'replayed');
  const third = question(undefined, row(first).practiceId!);
  await open().start(third);
  await open().lifecycle.pass();
  assert.equal(row(third).turn, 3);
  assert.match(flue.dispatched[1]!.message, /Managed Codex/);
  assert.deepEqual(events, ['Managed Codex launched', 'Managed Codex first', 'Managed Codex second',
    'Managed Codex stopped', 'Managed Codex erased']);
  assert.ok(flue.calls.every(([, id]) => id !== row(second).instanceId));
});

test('a paired choice requires a connected matching owner, scope, model and unused host', async () => {
  const { placement, question, pair, row, flue, tasks, events, advance } = setup();
  for (const scope of [{ ...owner, workspaceId: 'other' }, { ...owner, installationId: 'other' }]) {
    const other = pair('Other', scope);
    await other.connect();
    await assert.rejects(placement.start(question(), { kind: 'paired', hostId: other.hostId }), /unavailable/);
  }
  const host = pair();
  const choice = { kind: 'paired' as const, hostId: host.hostId };
  const req = question();
  await assert.rejects(placement.start(req, choice), /unavailable/);
  assert.equal(row(req), undefined);
  await host.connect();
  await assert.rejects(placement.start(question('member_b'), choice), /unavailable/);
  const wrong = question(undefined, undefined, 'openai/other');
  await assert.rejects(placement.start(wrong, choice), /unavailable/);
  assert.equal(placement.hosts.revoke({ ...owner, actorMembershipId: 'member_b' }, host.hostId), false);
  await placement.start(req, choice);
  await assert.rejects(placement.start(question(), choice), /unavailable/);
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(req).result?.reply, 'Paired Codex');
  assert.equal((await placement.start(req, choice)).kind, 'replayed');
  await assert.rejects(placement.start(question(), choice), /unavailable/);
  await assert.rejects(host.connect(), /unavailable/);
  const next = pair();
  await next.connect();
  advance(60_000);
  await assert.rejects(placement.start(question(), { kind: 'paired', hostId: next.hostId }), /unavailable/);
  assert.equal(events.filter((event) => event.endsWith('launched')).length, 1);
  assert.deepEqual(flue.calls, []);
});

test('a proof belongs to one connection and a stale close cannot evict the replacement', async () => {
  const { placement, pair, question, tasks, row } = setup();
  const host = pair();
  let recorded: Buffer | undefined;
  const close = await placement.hosts.connect(host.hostId, async (challenge) => {
    recorded = await host.proof(challenge);
    return recorded;
  }, host.deliver);
  await assert.rejects(placement.hosts.connect(host.hostId, async () => recorded!, host.deliver), /unavailable/);
  const delayed = Promise.withResolvers<void>();
  const stale = placement.hosts.connect(host.hostId, async (challenge) => {
    await delayed.promise;
    return host.proof(challenge);
  }, host.deliver);
  await host.connect();
  delayed.resolve();
  await assert.rejects(stale, /unavailable/);
  close();
  const req = question();
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(req).result?.reply, 'Paired Codex');
});

test('losing the selected host between admission and reservation cannot dispatch elsewhere', async () => {
  const { placement, pair, question, row, events, flue, advance } = setup();
  const host = pair();
  await host.connect();
  const req = question();
  const pending = placement.start(req, { kind: 'paired', hostId: host.hostId });
  placement.hosts.revoke(owner, host.hostId);
  await pending;
  advance(610_000);
  await placement.lifecycle.pass();
  assert.equal(row(req).failure, 'not_dispatched');
  assert.ok(row(req).erasedAt);
  assert.deepEqual(events, []);
  assert.deepEqual(flue.calls, []);
});

test('offline revocation releases the conversation but only the original host can complete cleanup', async () => {
  const { placement, open, pair, question, row, tasks, credits, events, flue } = setup();
  const host = pair();
  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const disconnect = await host.connect(placement, async (message) => {
    const response = await host.deliver(message);
    if (message.command.kind === 'permit' && message.command.seq === 1) {
      parked.resolve();
      await release.promise;
    }
    return response;
  });
  const req = question();
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  await Promise.race([parked.promise, Promise.all(tasks).then(() => assert.fail('No permit'))]);
  disconnect();
  const replacement = open();
  const second = pair('Replacement');
  await second.connect(replacement);
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  assert.equal(row(req).failure, 'failed');
  assert.equal(row(req).result?.reply, undefined);
  assert.deepEqual(credits, [row(req).submissionId]);
  release.resolve();
  await Promise.all(tasks);
  const next = question(undefined, row(req).practiceId!);
  await replacement.start(next);
  await replacement.lifecycle.pass();
  assert.equal(row(next).result?.reply, 'Cloud Pi');
  assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first']);
  const later = question(undefined, row(req).practiceId!);
  await replacement.start(later, { kind: 'paired', hostId: second.hostId });
  await Promise.all(tasks);
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  assert.equal(row(later).result?.reply, 'Replacement');
  const commands: string[] = [];
  await host.connect(replacement, async (message) => {
    commands.push(message.command.kind);
    return host.deliver(message);
  });
  assert.equal((await replacement.lifecycle.pass()).erased, 1);
  assert.deepEqual(commands, ['stop', 'erase']);
  assert.ok(row(req).erasedAt);
  assert.deepEqual(credits, [row(req).submissionId]);
  assert.ok(flue.calls.every(([, id]) => id === row(next).instanceId));
});

test('revoking after exit withholds a sealed answer and refunds through its original route', async () => {
  const { placement, open, pair, question, row, tasks, credits, events, flue } = setup();
  const host = pair();
  await host.connect();
  const req = question();
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  await Promise.all(tasks);
  assert.equal(events.at(-1), 'Paired Codex stopped');
  assert.ok(placement.hosts.revoke(owner, host.hostId));
  const replacement = open();
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  assert.equal(row(req).result?.reply, undefined);
  await host.connect(replacement);
  assert.equal((await replacement.lifecycle.pass()).erased, 1);
  assert.deepEqual(credits, [row(req).submissionId]);
  assert.deepEqual(flue.calls, []);
});
