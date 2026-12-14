import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';

import { TEST_RUN_VISIBLE_MS } from '../src/management/test-runs.ts';
import { PracticeWorker, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import { displaySurfaceId, type UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { TEST_RUN_FORCED_ERASE_MS } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { body, context, event, finalAnswer, openingMessages, stream, tokens } from './helpers/practice-responses.ts';
import { FakeTestRunInstances, startRequest, testRunPlan, TEST_RUN_WORKSPACE } from './helpers/test-runs.ts';

const installationId = 'inst_placement';
const owner = { installationId, workspaceId: TEST_RUN_WORKSPACE, actorMembershipId: 'member_a' };
const engine = { harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture' };

function setup(parkStart?: () => Promise<void>) {
  const installation = hostedInstallation(installationId);
  const { db, stores, env } = installation;
  const flue = new FakeTestRunInstances();
  flue.settleEvery = { kind: 'answered', reply: 'Cloud Pi', steps: [], read: [] };
  const tasks: Promise<void>[] = [];
  const credits: string[] = [];
  const events: string[] = [];
  const managed = new Map<string, PracticeWorker>();
  let now = Date.now();
  let fundingAvailable = true;
  let managedOnline = true;
  const removed = new Set<string>();
  function worker(hostId: string, label: string, model?: { proxy: PracticeModelProxy; job: LinkRequest['job'] }) {
    return new PracticeWorker({ ...engine, hostId }, {
      async execute(turn, permit) {
        events.push(label + ' launched');
        const seq = await permit();
        events.push(label + ' first');
        if (model) {
          const response = await model.proxy.forward(model.job, seq, new Request('https://practice.invalid/model', {
            method: 'POST', body: JSON.stringify({ ...body, input: openingMessages(turn) }),
          }));
          assert.equal(await response.text(), event(tokens, 'resp_model', [finalAnswer(label)]));
        } else if (await permit()) events.push(label + ' second');
        return label;
      },
      async stop() { events.push(label + ' stopped'); return true; },
      async erase() { events.push(label + ' erased'); },
    });
  }
  function open(withModel = true, clock = () => now, armAlarm = async () => {}) {
    const managedModel = withModel ? new PracticeModelProxy(db, {
      installationId, testRuns: stores.testRuns, usage: stores.usage, authorize: async () => true,
      waitUntil: (work) => tasks.push(work), codexContextDigest: sha256HexNode(JSON.stringify(context)),
      provider: async () => stream(event(tokens, 'resp_model', [finalAnswer('Managed Codex')])),
    }) : undefined;
    return new PracticePlacement(db, {
      stores: () => stores, armAlarm, platformEnv: env, now: clock,
    }, {
      flue, engine, authorize: async () => true, waitUntil: (work) => tasks.push(work),
      ...(managedModel ? { managedModel } : {}),
      async removed(job) { return removed.has(job.submissionId); },
      async creditBack(job) {
        if (!fundingAvailable) throw new Error('Funding temporarily unavailable');
        credits.push(job.submissionId);
      },
      async managed({ job, command }) {
        if (!managedOnline) return undefined;
        if (command.kind === 'start') {
          assert.ok(!managed.has(job.hostId));
          assert.ok(managedModel);
          managed.set(job.hostId, worker(job.hostId, 'Managed Codex', { job, proxy: managedModel }));
        }
        const reply = await managed.get(job.hostId)!.receive({ job, command });
        if (command.kind === 'start') await parkStart?.();
        return reply;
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
  function question(actorMembershipId = owner.actorMembershipId, practiceId?: string, fixtureModel = engine.model, text?: string) {
    return startRequest(installation, {
      actorMembershipId, fixtureModel, ...(practiceId ? { practiceId } : {}), ...(text ? { question: text } : {}),
    });
  }
  const row = (request: ReturnType<typeof question>) => stores.testRuns.get(request.run.testRunId)!;
  return {
    placement, open, question, pair, events, tasks, row, flue, credits, db, usage: stores.usage, env,
    advance: (ms: number) => { now += ms; },
    funding: (available: boolean) => { fundingAvailable = available; },
    managedOnline: (online: boolean) => { managedOnline = online; },
    expireText: () => stores.testRuns.eraseExpired(now),
    removed,
  };
}

test('without a model verifier the coordinator refuses managed admission and still serves Pi', async () => {
  const { open, question, events, row, db } = setup();
  const placement = open(false);
  const request = question();
  await assert.rejects(placement.start(request, { kind: 'managed' }), /verification unavailable/);
  assert.equal(row(request), undefined);
  assert.equal(db.get('SELECT 1 FROM practice_routes'), undefined);
  assert.deepEqual(events, []);
  await placement.start(request);
  await placement.lifecycle.pass();
  assert.equal(row(request).result?.reply, 'Cloud Pi');
});

test('a native choice refuses unsupported context before using a turn, credit or pairing', async () => {
  const { placement, question, pair, row, usage, tasks, events, credits, db, flue, env } = setup();
  const device = pair();
  await device.connect();
  const paired = { kind: 'paired', hostId: device.hostId } as const;
  const slack = question();
  slack.initialData.slack = { userId: 'U_CALLER' };
  const routine = question();
  routine.initialData.routine = 'Check for late orders.';
  const web = question();
  web.initialData.runtimePlan = testRunPlan({ env }, web.run, engine.model, true);
  for (const request of [slack, routine, web]) {
    await assert.rejects(placement.start(request, paired), /Unsupported native practice plan/);
    assert.equal(row(request), undefined);
    assert.equal(usage.getOperation(request.run.usage.operationId), undefined);
  }
  assert.deepEqual(events, []);
  assert.deepEqual(credits, []);
  assert.equal(db.get('SELECT 1 FROM practice_routes'), undefined);
  assert.equal((await placement.start(slack)).kind, 'admitted');
  const same = question(undefined, undefined, engine.model, slack.run.question);
  same.initialData.slack = slack.initialData.slack;
  assert.equal((await placement.start(same, paired)).kind, 'running');
  await placement.lifecycle.pass();
  assert.deepEqual(flue.dispatched[0]!.initialData, slack.initialData);
  assert.equal((await placement.start(slack, paired)).kind, 'replayed');
  assert.equal((await placement.start(same, paired)).kind, 'repeat');
  assert.equal(row(same), undefined);
  const ended = question(undefined, 'pr_missing');
  ended.initialData.slack = slack.initialData.slack;
  assert.equal((await placement.start(ended, paired)).kind, 'ended');
  const allowed = question();
  allowed.initialData.captured = [{ untrusted: true }];
  await placement.start(allowed, paired);
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(allowed).result?.reply, 'Paired Codex');
  assert.deepEqual(credits, []);
});

test('a Pi card survives refused native follow-ups and can still be pressed on Pi', async () => {
  const { placement, open, question, flue, row, usage, events, credits } = setup();
  const first = question();
  const now = Date.now();
  const card: UiSurfaceRecord = {
    id: displaySurfaceId('practice:order', 0), namespace: 'ui', workspaceId: TEST_RUN_WORKSPACE,
    channelId: 'test_order', threadTs: '', conversationThreadTs: '', conversationKind: 'im',
    agentId: first.run.agentId, turnJobId: 'practice:order', requesterUserId: '', status: 'open',
    createdAt: now, updatedAt: now, expiresAt: now + 60_000,
    spec: { kind: 'cards', cards: { cards: [{ title: 'Order', subtitle: 'Ships Monday', actions: [{ label: 'Dismiss' }] }] } },
  };
  flue.settleEvery = { kind: 'answered', reply: 'Review the order.', read: [], steps: [], captured: [card] };
  await placement.start(first);
  await placement.lifecycle.pass();
  const follow = () => question(undefined, row(first).practiceId!);
  const next = open();
  const managed = { kind: 'managed' } as const;
  const invalid = follow();
  invalid.run.press = { card: '1', button: 'Missing', byUserId: 'U_CALLER' };
  assert.equal((await next.start(invalid, managed)).kind, 'press_refused');
  const press = follow();
  press.run.press = { ...invalid.run.press, button: 'Dismiss' };
  for (const request of [follow(), press]) {
    await assert.rejects(next.start(request, managed), /Unsupported native practice plan/);
    assert.equal(row(request), undefined);
    assert.equal(usage.getOperation(request.run.usage.operationId), undefined);
  }
  assert.deepEqual(events, []);
  assert.deepEqual(credits, []);
  flue.settleEvery = undefined;
  assert.equal((await next.start(press)).kind, 'admitted');
  assert.equal(row(press).turn, 2);
  const captured = row(press).result!.captured!;
  assert.equal(captured[0]?.status, 'resolved');
  assert.deepEqual(flue.dispatched[1]!.initialData, { ...press.initialData, captured, quotesEarlierTurns: true });
  assert.match(flue.dispatched[1]!.message, /Dismiss/);
  assert.deepEqual(row(first).result?.captured, [card]);
  assert.equal((await next.start(follow(), managed)).kind, 'in_progress');
  assert.equal((await next.start(press, managed)).kind, 'replayed');
  flue.settleEvery = { kind: 'answered', reply: 'Dismissed.', read: [], steps: [], captured };
  await next.lifecycle.pass();
  assert.equal((await open().start(press, managed)).kind, 'replayed');
  assert.equal(flue.dispatched.length, 2);
  assert.deepEqual(events, []);
});

test('a replay before dispatch cannot clear the original executor selection', async () => {
  const { open, question, events, tasks, row, flue } = setup();
  const gate = Promise.withResolvers<void>();
  let held = true;
  const placement = open(true, undefined, async () => {
    if (held) {
      held = false;
      await gate.promise;
    }
  });
  const request = question();
  const pending = placement.start(request, { kind: 'managed' });
  try {
    assert.equal((await placement.start(request)).kind, 'replayed');
    assert.deepEqual(events, []);
  } finally {
    gate.resolve();
  }
  assert.equal((await pending).kind, 'admitted');
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(request).result?.reply, 'Managed Codex');
  assert.deepEqual(flue.dispatched, []);
});

test('a replay just inside its hour never turns into an admission without placement', async () => {
  const { placement, open, question, flue, row, usage } = setup();
  const first = question();
  await placement.start(first);
  await placement.lifecycle.pass();
  const retry = question(undefined, undefined, engine.model, first.run.question);
  retry.run.idempotencyKey = first.run.idempotencyKey;
  retry.initialData.slack = { userId: 'U_CALLER' };
  let at = row(first).settledAt! + TEST_RUN_VISIBLE_MS - 1;
  const replacement = open(true, () => at++);
  assert.equal((await replacement.start(retry, { kind: 'managed' })).kind, 'replayed');
  assert.equal(row(retry), undefined);
  assert.equal(usage.getOperation(retry.run.usage.operationId), undefined);
  await assert.rejects(replacement.start(retry, { kind: 'managed' }), /Unsupported native practice plan/);
  assert.equal(row(retry), undefined);
  assert.equal(flue.dispatched.length, 1);
});

test('a replacement with no verifier or no final proof withdraws the ready answer', async () => {
  for (const missing of ['verifier', 'proof', 'legacy']) {
    const { placement, open, question, events, row, tasks, credits, db } = setup();
    const request = question();
    await placement.start(request, { kind: 'managed' });
    await Promise.all(tasks);
    assert.equal(db.get('SELECT state FROM native_practice_jobs')?.state, 'ready');
    if (missing === 'proof') db.run('UPDATE native_practice_jobs SET readHistory = NULL');
    if (missing === 'legacy') db.run('UPDATE native_practice_jobs SET readHistory = ?',
      JSON.stringify({ kind: 'returned', reads: 1, expected: 'a'.repeat(64) }));
    const next = open(missing !== 'verifier');
    await next.recover();
    await next.lifecycle.pass();
    assert.equal(row(request).status, 'failed');
    assert.equal(row(request).result?.reply, undefined);
    assert.deepEqual(credits, [row(request).submissionId]);
    assert.equal(events.filter((value) => value.endsWith('erased')).length, 1);
    assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  }
});

for (const change of ['reply', 'read summary', 'steps', 'truncation', 'unreadable result', 'proof', 'request ID',
  'request installation', 'request record']) {
  test(`a replacement withholds a ready managed answer after a change to its ${change}`, async () => {
    const { placement, open, question, row, tasks, credits, db } = setup();
    const request = question();
    await placement.start(request, { kind: 'managed' });
    await Promise.all(tasks);
    const saved = db.get("SELECT answer FROM native_practice_jobs WHERE state = 'ready'")!;
    const answer = JSON.parse(String(saved.answer));
    assert.equal(answer.reply, 'Managed Codex');
    if (change === 'reply') answer.reply += ' changed';
    if (change === 'read summary') answer.read.push('Orders');
    if (change === 'steps') answer.steps.push({ kind: 'tool', tool: 'lookup_order', outcome: 'ok' });
    if (change === 'truncation') answer.replyTruncated = true;
    db.run('UPDATE native_practice_jobs SET answer = ?', change === 'unreadable result' ? '{' : JSON.stringify(answer));
    if (change === 'proof') db.run("UPDATE native_practice_jobs SET readHistory = json_set(readHistory, '$.expected', ?)",
      'a'.repeat(64));
    if (change === 'request ID') db.run("UPDATE native_practice_attempts SET requestId = 'different'");
    if (change === 'request installation') db.run("UPDATE native_practice_attempts SET installationId = 'other'");
    if (change === 'request record') db.run('DELETE FROM native_practice_attempts');
    const next = open();
    await next.recover();
    await next.lifecycle.pass();
    assert.equal(row(request).status, 'failed');
    assert.equal(row(request).result?.reply, undefined);
    assert.deepEqual(credits, [row(request).submissionId]);
    assert.ok(row(request).erasedAt);
    assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  });
}

test('a replacement missing its verifier stops a running worker without another permit', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { placement, open, question, events, row, tasks, credits, db } = setup(async () => {
    entered.resolve();
    await release.promise;
  });
  const request = question();
  await placement.start(request, { kind: 'managed' });
  await entered.promise;
  const next = open(false);
  await next.recover();
  release.resolve();
  await Promise.all(tasks);
  await next.lifecycle.pass();
  assert.equal(row(request).status, 'failed');
  assert.deepEqual(events, ['Managed Codex launched', 'Managed Codex stopped', 'Managed Codex erased']);
  assert.deepEqual(credits, [row(request).submissionId]);
  assert.equal(db.get('SELECT 1 FROM native_practice_attempts'), undefined);
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
});

test('a fresh ask can proceed after the managed deadline while the old host still owes cleanup', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { placement, question, row, advance, managedOnline, tasks, credits, events } = setup(async () => {
    started.resolve();
    await release.promise;
  });
  const ask = () => question(undefined, undefined, engine.model, 'When does order 42 ship?');
  const first = ask();
  await placement.start(first, { kind: 'managed' });
  await started.promise;
  managedOnline(false);
  advance(89_999);
  assert.equal((await placement.start(ask())).kind, 'running');
  advance(1);
  assert.equal((await placement.lifecycle.pass()).unerased, 1);
  release.resolve();
  await Promise.all(tasks);
  assert.equal(row(first).failure, 'deadline');
  const retry = ask();
  assert.equal((await placement.start(retry)).kind, 'admitted');
  await placement.lifecycle.pass();
  assert.equal(row(retry).result?.reply, 'Cloud Pi');
  assert.equal(row(first).erasedAt, null);
  assert.deepEqual(events, ['Managed Codex launched']);
  managedOnline(true);
  assert.equal((await placement.lifecycle.pass()).erased, 1);
  assert.deepEqual(events, ['Managed Codex launched', 'Managed Codex stopped', 'Managed Codex erased']);
  assert.deepEqual(credits, [row(first).submissionId]);
});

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
  assert.deepEqual(events, ['Managed Codex launched', 'Managed Codex first',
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
  await assert.rejects(placement.start(wrong, choice), /Practice model unavailable/);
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
  let closed = 0;
  const close = await placement.hosts.connect(host.hostId, async (challenge) => {
    recorded = await host.proof(challenge);
    return recorded;
  }, host.deliver, () => { closed += 1; });
  await assert.rejects(placement.hosts.connect(host.hostId, async () => recorded!, host.deliver), /unavailable/);
  const delayed = Promise.withResolvers<void>();
  const stale = placement.hosts.connect(host.hostId, async (challenge) => {
    await delayed.promise;
    return host.proof(challenge);
  }, host.deliver);
  await host.connect();
  assert.equal(closed, 1);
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
  const { open, pair, question, row, tasks, credits, events, flue, host, disconnect, req, release } =
    await parkedTurn('permit');
  disconnect();
  const replacement = open();
  const second = pair('Replacement');
  await second.connect(replacement);
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  assert.equal(row(req).failure, 'failed');
  assert.equal(row(req).result?.reply, undefined);
  assert.deepEqual(credits, [row(req).submissionId]);
  release();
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

async function parkedTurn(at: 'start' | 'permit' = 'start') {
  const setupState = setup();
  const { placement, tasks, question, pair } = setupState;
  const host = pair();
  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let job: LinkRequest['job'] | undefined;
  const disconnect = await host.connect(placement, async (message) => {
    const reply = await host.deliver(message);
    if (message.command.kind === at && !job) {
      job = message.job;
      parked.resolve();
      await release.promise;
    }
    return reply;
  });
  const req = question();
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  await Promise.race([parked.promise, Promise.all(tasks).then(() => assert.fail('No launch'))]);
  async function confirmRemoval() {
    assert.ok(job);
    await host.deliver({ job, command: { kind: 'stop' } });
    const receipt = await host.deliver({ job, command: { kind: 'erase' } });
    assert.equal(receipt.progress.kind, 'erased');
    setupState.removed.add(job.submissionId);
  }
  return { ...setupState, host, disconnect, req, release: release.resolve, confirmRemoval };
}

for (const evidence of ['reconnect', 'removal']) {
  test(`forced cleanup can finish after late ${evidence} without a coordinator restart`, async () => {
    const { placement, host, disconnect, req, row, tasks, release, advance, confirmRemoval, db, credits, events } =
      await parkedTurn('permit');
    const { lifecycle } = placement;
    disconnect();
    release();
    await Promise.all(tasks);
    assert.equal((await lifecycle.pass()).unerased, 1);
    assert.equal(row(req).failure, 'failed');
    const submission = row(req).submissionId;
    advance(TEST_RUN_FORCED_ERASE_MS + 1);
    for (let i = 0; i < 2; i++) {
      assert.equal((await lifecycle.pass()).unerased, 1);
      assert.equal(row(req).erasedAt, null);
      assert.equal(db.get('SELECT state FROM native_practice_jobs')?.state, 'stopping');
      assert.deepEqual(credits, [submission]);
    }
    const commands: string[] = [];
    if (evidence === 'removal') await confirmRemoval();
    else await host.connect(placement, async (message) => {
      commands.push(message.command.kind);
      return host.deliver(message);
    });
    assert.equal((await lifecycle.pass()).erased, 1);
    assert.equal((await lifecycle.pass()).erased, 0);
    assert.ok(row(req).erasedAt);
    assert.equal(row(req).failure, 'failed');
    assert.deepEqual(commands, evidence === 'removal' ? [] : ['stop', 'erase']);
    assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first', 'Paired Codex stopped', 'Paired Codex erased']);
    assert.deepEqual(credits, [submission]);
    assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  });
}

test('a credit survives text expiry and a funding outage even if the paired worker stays offline', async () => {
  const { placement, disconnect, funding, req, credits, row, release, tasks, confirmRemoval, advance, expireText } =
    await parkedTurn();
  disconnect();
  release();
  await Promise.all(tasks);
  funding(false);
  assert.equal((await placement.lifecycle.pass()).unerased, 1);
  assert.ok(row(req).result?.creditedBack);
  assert.deepEqual(credits, []);
  advance(TEST_RUN_VISIBLE_MS);
  expireText();
  assert.equal(row(req).result, null);
  funding(true);
  assert.equal((await placement.lifecycle.pass()).unerased, 1);
  assert.deepEqual(credits, [row(req).submissionId]);
  await confirmRemoval();
  assert.equal((await placement.lifecycle.pass()).erased, 1);
  assert.deepEqual(credits, [row(req).submissionId]);
});

test('pairing expiry limits admission and leaves the accepted job on its own deadline', async () => {
  const { placement, pair, question, row, tasks, advance, credits } = setup();
  const host = pair();
  await host.connect();
  const req = question();
  advance(59_999);
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  advance(2);
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(req).result?.reply, 'Paired Codex');
  assert.deepEqual(credits, []);
});

test('an offline cancellation stays cancelled through forced cleanup without a credit', async () => {
  const { placement, disconnect, req, credits, row, release, tasks, host, advance, expireText } = await parkedTurn();
  disconnect();
  assert.equal((await placement.lifecycle.pass('cancel')).unerased, 1);
  release();
  await Promise.all(tasks);
  assert.equal(row(req).failure, 'cancelled');
  advance(TEST_RUN_FORCED_ERASE_MS + 1);
  expireText();
  assert.equal(row(req).result, null);
  assert.equal((await placement.lifecycle.pass()).unerased, 1);
  await host.connect();
  assert.equal((await placement.lifecycle.pass()).erased, 1);
  assert.equal(row(req).failure, 'cancelled');
  assert.deepEqual(credits, []);
});

test('a paired worker disappearing cannot affect a managed turn on the same model', async () => {
  const { placement, pair, question, row, tasks, credits } = setup();
  const host = pair();
  const disconnect = await host.connect();
  const req = question();
  await placement.start(req, { kind: 'managed' });
  disconnect();
  await Promise.all(tasks);
  await placement.lifecycle.pass();
  assert.equal(row(req).result?.reply, 'Managed Codex');
  assert.deepEqual(credits, []);
});

test('a restart reattaches to the same authenticated worker once and rejects the stale connection', async () => {
  const { host, open, disconnect, req, row, tasks, events, release, credits, flue } = await parkedTurn();
  const replacement = open();
  const commands: string[] = [];
  await host.connect(replacement, async (message) => {
    commands.push(message.command.kind);
    return host.deliver(message);
  });
  disconnect();
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  await replacement.recover();
  await replacement.recover();
  assert.equal(commands[0], 'attach');
  release();
  await Promise.all(tasks);
  assert.equal((await replacement.lifecycle.pass()).erased, 1);
  assert.equal(row(req).result?.reply, 'Paired Codex');
  assert.equal(commands.filter((kind) => kind === 'attach').length, 1);
  assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first', 'Paired Codex second',
    'Paired Codex stopped', 'Paired Codex erased']);
  assert.deepEqual(credits, []);
  assert.deepEqual(flue.calls, []);
});

test('a restart without the worker releases the conversation and waits for independent exit evidence', async () => {
  const { open, req, row, tasks, release, credits, confirmRemoval, question, flue } = await parkedTurn();
  const replacement = open();
  assert.equal((await replacement.recover()).unerased, 1);
  release();
  await Promise.all(tasks);
  assert.equal(row(req).failure, 'failed');
  assert.deepEqual(credits, [row(req).submissionId]);
  const next = question(undefined, row(req).practiceId!);
  await replacement.start(next);
  assert.equal((await replacement.lifecycle.pass()).unerased, 1);
  assert.equal(row(next).result?.reply, 'Cloud Pi');
  assert.ok(flue.calls.every(([, id]) => id === row(next).instanceId));
  await confirmRemoval();
  assert.equal((await replacement.lifecycle.pass()).erased, 1);
  assert.deepEqual(credits, [row(req).submissionId]);
});

test('a withdrawn turn settles while the original host rejects stop requests', async () => {
  const { open, host, req, row, disconnect, release, tasks, advance, credits, events, question, db } =
    await parkedTurn('permit');
  disconnect();
  const replacement = open();
  const commands: string[] = [];
  await host.connect(replacement, async ({ command }) => {
    commands.push(command.kind);
    throw new Error('Stop delivery unavailable');
  });
  advance(90_000);
  try {
    assert.equal((await replacement.recover()).unerased, 1);
    assert.equal(row(req).status, 'failed');
    assert.equal(row(req).failure, 'failed');
    assert.equal(row(req).planJson, null);
    assert.equal(row(req).result?.creditedBack, true);
    assert.equal(row(req).erasedAt, null);
    assert.equal(db.get('SELECT state FROM native_practice_jobs')?.state, 'stopping');
    assert.deepEqual(credits, [row(req).submissionId]);
    const next = question(undefined, row(req).practiceId!);
    assert.equal((await replacement.start(next)).kind, 'admitted');
    await replacement.lifecycle.pass();
    assert.equal(row(next).result?.reply, 'Cloud Pi');
    assert.ok(commands.length && commands.every((kind) => kind === 'stop'));
    assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first']);
  } finally {
    await host.connect(replacement);
    release();
    await Promise.all(tasks);
    await replacement.lifecycle.pass();
  }
  assert.ok(row(req).erasedAt);
  assert.deepEqual(credits, [row(req).submissionId]);
  assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first', 'Paired Codex stopped', 'Paired Codex erased']);
});

test('the owner can revoke a connected worker between model permits', async () => {
  const { placement, host, req, row, tasks, events, release, flue } = await parkedTurn('permit');
  assert.ok(placement.hosts.revoke(owner, host.hostId));
  release();
  await Promise.all(tasks);
  assert.equal((await placement.lifecycle.pass()).erased, 1);
  assert.equal(row(req).result?.reply, undefined);
  assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex first', 'Paired Codex stopped', 'Paired Codex erased']);
  assert.deepEqual(flue.calls, []);
});

test('a lost stop receipt before coordinator loss cannot keep the conversation locked', async () => {
  const { placement, open, question, pair, row, credits, tasks, events } = setup();
  const host = pair();
  await host.connect(placement, async (message) => {
    if (message.command.kind === 'permit') throw new Error('Execution failed');
    const response = await host.deliver(message);
    return message.command.kind === 'stop' ? undefined : response;
  });
  const req = question();
  await placement.start(req, { kind: 'paired', hostId: host.hostId });
  await Promise.all(tasks);
  assert.deepEqual(events, ['Paired Codex launched', 'Paired Codex stopped']);
  const replacement = open();
  assert.equal((await replacement.recover()).unerased, 1);
  assert.equal(row(req).failure, 'failed');
  assert.deepEqual(credits, [row(req).submissionId]);
  await host.connect(replacement);
  assert.equal((await replacement.lifecycle.pass()).erased, 1);
  assert.deepEqual(credits, [row(req).submissionId]);
});
