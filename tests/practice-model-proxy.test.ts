import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { PracticeJob } from '../src/state/native-practice-port.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { practiceResponseStream } from '../src/state/practice-response-stream.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { FakeTestRunInstances, startRequest } from './helpers/test-runs.ts';

const body = { model: 'gpt-5.4', stream: true, input: 'private order question' };
const tokens = { input_tokens: 20, output_tokens: 4, total_tokens: 24,
  input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 2 } };
const event = (usage: unknown = tokens, id = 'resp_test') => 'data: ' + JSON.stringify({
  type: 'response.completed', response: { id, model: body.model, status: 'completed', usage },
}) + '\n\n';
const stream = (text = event()) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

async function setup(t: TestContext, idleMs = 2000) {
  const installation = hostedInstallation('inst_accounting', { USAGE_ESTIMATES: '1' });
  const { db, env, stores, installationId } = installation;
  const permits = Promise.withResolvers<PracticeJob>();
  const finish = Promise.withResolvers<void>();
  const tasks: Promise<void>[] = [];
  const drains: Promise<void>[] = [];
  const hits: string[] = [];
  let allowed = true;
  let fail: 'before' | 'after' | undefined;
  let upstream = () => stream();
  const open = (scope = installationId) => new PracticeModelProxy(db, {
    usage: {
      getModelRequest: (id) => stores.usage.getModelRequest(id),
      recordModelRequest(record) {
        if (fail === 'before') throw new Error('Store unavailable');
        const saved = stores.usage.recordModelRequest(record);
        if (fail === 'after') throw new Error('Acknowledgement lost');
        return saved;
      },
    },
    testRuns: stores.testRuns, installationId: scope, authorize: async () => allowed,
    snapshots: new Map([['gpt-5.4-2026-03-05', body.model]]), idleMs,
    waitUntil: (work) => drains.push(work),
    async provider(id) {
      hits.push(id);
      return upstream();
    },
  });
  const proxy = open();
  const engine = { harness: 'codex', model: 'openai/' + body.model, fundingId: 'fixture' };
  const placement = new PracticePlacement(db, {
    stores: () => stores, armAlarm: async () => {}, platformEnv: env,
  }, {
    flue: new FakeTestRunInstances(), engine, authorize: async () => true, waitUntil: (work) => tasks.push(work),
    async creditBack() {},
    managedUsage: (id) => proxy.metadata(id),
    async managed({ job, command }) {
      if (command.kind === 'start') return { job, progress: { kind: 'model', seq: 1 } };
      if (command.kind === 'permit') {
        proxy.permit(job, command.seq);
        permits.resolve(job);
        await finish.promise;
        return { job, progress: { kind: 'answer', text: 'Tuesday' } };
      }
      return { job, progress: { kind: command.kind === 'erase' ? 'erased' : 'stopped' } };
    },
  });
  const question = startRequest(installation, { fixtureModel: engine.model });
  const release = async () => {
    finish.resolve();
    await Promise.all(tasks);
    await placement.lifecycle.pass();
    return stores.usage.getOperation(question.run.usage.operationId)!.measurements[0]!;
  };
  t.after(async () => { await release(); });
  await placement.start(question, { kind: 'managed' });
  const job = await permits.promise;
  const report = () => proxy.report(job.submissionId);
  return { db, job, proxy, open, report, hits, release, drains, revoke() { allowed = false; },
    failWrites(when?: 'before' | 'after') { fail = when; },
    respondWith(value: () => Response) { upstream = value; } };
}

test('a retry of one permit races a duplicate send but reaches the provider once', async (t) => {
  const { db, proxy, open, job, report, hits, release } = await setup(t);
  const id = report()[0]!.requestId;
  open().permit(job, 1);
  const first = proxy.forward(job, 1, body);
  await assert.rejects(open().forward(job, 1, body), /consumed/);
  assert.equal(await (await first).text(), event());
  open().permit(job, 1);
  await assert.rejects(proxy.forward(job, 1, body), /consumed/);
  assert.deepEqual(hits, [id]);
  const measurement = await release();
  assert.equal(measurement.totalTokens, 24);
  assert.equal(measurement.billingRunId, job.submissionId);
  assert.equal(measurement.inputTokens, 13);
  assert.equal(measurement.cacheReadTokens, 7);
  assert.equal(measurement.outputTokens, 4);
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  assert.equal(report()[0]!.receipt?.outputTokens.reasoning, 2);
  assert.ok(!JSON.stringify(db.all('SELECT * FROM native_practice_attempts')).includes(body.input));
  await assert.rejects(proxy.forward(job, 1, body), /Inactive/);
});

test('a lost provider reply stays unresolved through erase, then a late report counts once', async (t) => {
  const { proxy, job, open, hits, report, release, respondWith, db } = await setup(t);
  respondWith(() => { throw new Error('Disconnected'); });
  await assert.rejects(proxy.forward(job, 1, body), /Disconnected/);
  assert.equal(report()[0]!.endedAs, 'interrupted');
  assert.ok(report()[0]!.finishedAt);
  await assert.rejects(open().forward(job, 1, body), /consumed/);
  const measurement = await release();
  assert.equal(measurement.totalTokens, null);
  assert.equal(measurement.usageCompleteness, 'not_reported');
  const [id] = hits;
  assert.ok(id);
  assert.equal(report()[0]!.outcome, 'unresolved');
  await assert.rejects(open('inst_other').observe(id, stream()), /Unknown/);
  await assert.rejects(open().observe('foreign', stream()), /Unknown/);
  await open().observe(id, stream());
  const settled = report();
  await open().observe(id, stream());
  await assert.rejects(open().observe(id, stream(event({ ...tokens, input_tokens: 21, total_tokens: 25 }))), /Conflicting/);
  await assert.rejects(open().observe(id, new Response(null, { status: 503 })), /conflicting/);
  assert.deepEqual(report(), settled);
  assert.equal(db.all('SELECT * FROM usage_model_requests').length, 1);
  assert.equal(settled[0]!.receipt?.providerResponseId, 'resp_test');
  assert.equal(settled[0]!.receipt?.runId, job.submissionId);
  assert.equal(settled[0]!.receipt?.installationId, 'inst_accounting');
  assert.equal(settled[0]!.receipt?.agentId, 'agent_tested');
  assert.equal(hits.length, 1);
});

test('a replacement must obtain fresh authority for an unused permit', async (t) => {
  const { proxy, job, db, report, hits, open, revoke } = await setup(t);
  const id = report()[0]!.requestId;
  await assert.rejects(proxy.forward(job, 3, body), /Missing/);
  await assert.rejects(proxy.observe(id, stream()), /Unknown/);
  await assert.rejects(proxy.forward(job, 1, { ...body, model: 'other' }), /denied/);
  await assert.rejects(proxy.forward({ ...job, hostId: 'other' }, 1, body), /Inactive/);
  await assert.rejects(proxy.forward({ ...job, fundingId: 'other' }, 1, body), /Inactive/);
  await assert.rejects(open('inst_other').forward(job, 1, body), /route/);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const next = { ...job, generation: 2 };
  await assert.rejects(proxy.forward(job, 1, body), /Inactive/);
  await assert.rejects(proxy.forward(next, 1, body), /Missing/);
  open().permit(next, 1);
  assert.equal(report()[0]!.requestId, id);
  revoke();
  await assert.rejects(proxy.forward(next, 1, body), /denied/);
  assert.equal(report()[0]!.claimedAt, null);
  assert.deepEqual(hits, []);
});

test('a takeover cannot reopen a claimed request before its receipt arrives', async (t) => {
  const { proxy, job, db, report, hits, open, respondWith } = await setup(t);
  respondWith(() => { throw new Error('Lost connection'); });
  await assert.rejects(proxy.forward(job, 1, body), /Lost connection/);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const replacement = open();
  const next = { ...job, generation: 2 };
  replacement.permit(next, 1);
  await assert.rejects(replacement.forward(next, 1, body), /consumed/);
  assert.deepEqual(hits, [report()[0]!.requestId]);
  assert.equal(report()[0]!.outcome, 'unresolved');
  await replacement.observe(hits[0]!, stream());
  assert.equal(report()[0]!.outcome, 'recorded');
});

test('only a configured snapshot can stand for the exact requested provider model', async (t) => {
  const { proxy, job, report, respondWith, release } = await setup(t);
  const dated = event().replace('gpt-5.4', 'gpt-5.4-2026-03-05');
  respondWith(() => stream(dated));
  assert.equal(await (await proxy.forward(job, 1, body)).text(), dated);
  assert.equal(report()[0]!.reportedModel, 'gpt-5.4-2026-03-05');
  assert.equal(report()[0]!.receipt?.model, body.model);
  assert.equal(proxy.metadata(job.submissionId)?.returnedModel?.id, 'gpt-5.4-2026-03-05');
  for (const [i, name] of ['gpt-5.4-mini', 'gpt-5.4-2099-01-01', 'gpt-5.4-2026-03-05-extra'].entries()) {
    const wire = event().replace('gpt-5.4', name);
    proxy.permit(job, i + 2);
    respondWith(() => stream(wire));
    assert.equal(await (await proxy.forward(job, i + 2, body)).text(), wire);
    assert.equal(report()[i + 1]!.outcome, 'unresolved');
  }
  assert.equal((await release()).totalTokens, null);
});

test('a refused retry and an incomplete stream cannot make partial usage look complete', async (t) => {
  const { proxy, job, report, release, respondWith } = await setup(t);
  await (await proxy.forward(job, 1, body)).text();
  proxy.permit(job, 3);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 3, body);
  proxy.permit(job, 4);
  respondWith(() => stream('data: {"type":"response.created"}\n\n'));
  await (await proxy.forward(job, 4, body)).text();
  assert.deepEqual(report().map((row) => [row.status, row.receipt?.inputTokens]), [[200, 13], [503, undefined], [200, undefined]]);
  const measurement = await release();
  assert.equal(measurement.totalTokens, null);
  assert.equal(measurement.estimateCompleteness, 'unknown');
});

test('malformed totals, invalid token splits and multiple terminal events leave usage unknown', async (t) => {
  const { proxy, job, report, respondWith } = await setup(t);
  for (const [index, data] of [
    event(null), event({ ...tokens, total_tokens: 2 }), event({ ...tokens, input_tokens_details: { cached_tokens: 21 } }),
    event({ ...tokens, output_tokens_details: { reasoning_tokens: 5 } }), event() + event(),
    event({ ...tokens, input_tokens: -1, total_tokens: 3 }), 'data: broken\n\n' + event(),
    '\uFEFF' + event() + event(), event().trimEnd(),
  ].entries()) {
    proxy.permit(job, index + 1);
    respondWith(() => stream(data));
    await (await proxy.forward(job, index + 1, body)).text();
    assert.equal(report().at(-1)!.receipt, undefined);
  }
});

function source() {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const input = new ReadableStream<Uint8Array>({
    start(controller) { push = controller; },
    cancel() { cancelled = true; },
  });
  return {
    push,
    response: new Response(input, { headers: { 'content-type': 'text/event-stream', 'x-internal': 'private' } }),
    get cancelled() { return cancelled; },
  };
}

test('the worker receives a split UTF-8 delta before completion and cancellation leaves the receipt reader alive', async (t) => {
  const { proxy, job, report, respondWith, drains } = await setup(t);
  const upstream = source();
  respondWith(() => upstream.response);
  const prefix = 'data: {"type":"response.output_text.delta","delta":"日"}\r\n\r\n';
  const bytes = new TextEncoder().encode(prefix);
  const cut = bytes.indexOf(0xe6) + 1;
  for (const slice of [bytes.slice(0, cut), bytes.slice(cut, -1), bytes.slice(-1)]) upstream.push.enqueue(slice);
  const response = await proxy.forward(job, 1, body);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), prefix);
  assert.equal(response.headers.has('x-internal'), false);
  assert.equal(report()[0]!.receipt, undefined);
  await reader.cancel();
  assert.equal(upstream.cancelled, false);
  upstream.push.enqueue(new TextEncoder().encode(event()));
  upstream.push.close();
  await Promise.all(drains);
  assert.equal(report()[0]!.receipt?.providerResponseId, 'resp_test');
});

test('incomplete output can report usage without completing the run total', async (t) => {
  const { proxy, job, report, respondWith, release } = await setup(t);
  const wire = '\uFEFF' + event().replaceAll('completed', 'incomplete');
  respondWith(() => stream(wire));
  assert.deepEqual(await (await proxy.forward(job, 1, body)).bytes(), new TextEncoder().encode(wire));
  const attempt = report()[0]!;
  assert.equal(attempt.endedAs, 'incomplete');
  assert.equal(attempt.receipt?.outcome, 'stopped');
  assert.equal(attempt.receipt?.inputTokens, 13);
  assert.equal((await release()).usageCompleteness, 'not_reported');
});

test('a queued completion cannot outrun the total deadline', async () => {
  const upstream = source();
  upstream.push.enqueue(new TextEncoder().encode(event()));
  const done = Promise.withResolvers<void>();
  const stream = practiceResponseStream(upstream.response.body!, {
    deadline: Date.now() - 1, idleMs: 1000, waitUntil: (work) => done.resolve(work),
    finish: (end) => assert.equal(end, 'stalled'),
  });
  await assert.rejects(new Response(stream).text(), /stalled/);
  await done.promise;
  assert.ok(upstream.cancelled);
});

test('provider keepalives cannot extend the drain deadline after a worker disconnects', async (t) => {
  const { proxy, job, report, drains, respondWith } = await setup(t, 10_000);
  const upstream = source();
  respondWith(() => upstream.response);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const response = await proxy.forward(job, 1, body);
  await response.body!.cancel();
  t.mock.timers.tick(4000);
  upstream.push.enqueue(new TextEncoder().encode(': keepalive\n\n'));
  await Promise.resolve();
  assert.equal(upstream.cancelled, false);
  t.mock.timers.tick(1000);
  await Promise.all(drains);
  assert.equal(upstream.cancelled, true);
  assert.equal(report()[0]!.endedAs, 'stalled');
  assert.equal(report()[0]!.receipt, undefined);
});

test('confirmed removal starts draining without a downstream cancellation', async (t) => {
  const { proxy, job, report, drains, respondWith } = await setup(t, 10_000);
  const upstream = source();
  respondWith(() => upstream.response);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const response = await proxy.forward(job, 1, body);
  proxy.workerRemoved('unrelated');
  t.mock.timers.tick(5000);
  const delta = 'data: {"type":"response.output_text.delta","delta":"Tuesday"}\n\n';
  upstream.push.enqueue(new TextEncoder().encode(delta));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), delta);
  proxy.workerRemoved(job.submissionId);
  t.mock.timers.tick(4999);
  assert.ok(!upstream.cancelled);
  t.mock.timers.tick(1);
  assert.ok(upstream.cancelled);
  await Promise.all(drains);
  assert.deepEqual(await reader.read(), { done: true, value: undefined });
  assert.equal(report()[0]!.endedAs, 'stalled');
});

for (const usage of [tokens, null]) {
  const quality = usage ? 'valid' : 'malformed';
  test('a reset after completion with ' + quality + ' usage withholds the terminal event', async (t) => {
    const { proxy, job, report, respondWith, hits } = await setup(t);
    const upstream = source();
    respondWith(() => upstream.response);
    const delta = 'data: {"type":"response.output_text.delta","delta":"Tuesday"}\n\n';
    upstream.push.enqueue(new TextEncoder().encode(delta + event(usage)));
    const reader = (await proxy.forward(job, 1, body)).body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), delta);
    upstream.push.error(new Error('Disconnected'));
    await assert.rejects(reader.read(), /interrupted/);
    assert.equal(report()[0]!.endedAs, 'interrupted');
    assert.equal(report()[0]!.receipt, undefined);
    await assert.rejects(proxy.forward(job, 1, body), /consumed/);
    assert.equal(hits.length, 1);
  });
}

test('the response budget counts both accumulated bytes and small events', async (t) => {
  const { proxy, job, report, respondWith } = await setup(t);
  const encoder = new TextEncoder();
  const upstream = source();
  respondWith(() => upstream.response);
  const chunk = encoder.encode(':' + 'x'.repeat(524288) + '\n\n');
  upstream.push.enqueue(chunk);
  const reader = (await proxy.forward(job, 1, body)).body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, chunk.byteLength);
  upstream.push.enqueue(chunk);
  await assert.rejects(reader.read(), /oversize/);
  assert.ok(upstream.cancelled);
  proxy.permit(job, 2);
  respondWith(() => stream(': ping\n\n'.repeat(4096) + event()));
  await assert.rejects((await proxy.forward(job, 2, body)).text(), /oversize/);
  assert.deepEqual(report().map((row) => row.endedAs), ['oversize', 'oversize']);
  assert.ok(report().every((row) => !row.receipt));
});

for (const when of ['before', 'after'] as const) {
  test('a restart repairs a lost write ' + when + ' the usage store commits, without another provider call', async (t) => {
    const { proxy, job, report, respondWith, failWrites, hits, db, open, release } = await setup(t);
    const wire = event().replace('"status":', '"output":"private answer","status":');
    failWrites(when);
    respondWith(() => stream(wire));
    assert.equal(await (await proxy.forward(job, 1, body)).text(), wire);
    const saved = report()[0]!;
    assert.equal(saved.pending, true);
    assert.equal(!!saved.receipt, when === 'after');
    assert.ok(!JSON.stringify(db.all('SELECT * FROM native_practice_attempts')).includes('private answer'));
    await release();
    failWrites();
    open().recover();
    const repaired = report()[0]!;
    assert.equal(repaired.pending, false);
    assert.equal(repaired.receipt?.finishedAt, saved.finishedAt);
    assert.equal(repaired.receipt?.providerResponseId, 'resp_test');
    open().recover();
    assert.deepEqual(report(), [repaired]);
    assert.deepEqual(hits, [saved.requestId]);
    assert.equal(db.all('SELECT * FROM usage_model_requests').length, 1);
  });
}

test('an idle stream is cancelled and an oversized event never reaches the worker', async (t) => {
  const { proxy, job, report, respondWith } = await setup(t, 50);
  for (const [index, reason] of ['stalled', 'oversize'].entries()) {
    const upstream = source();
    respondWith(() => upstream.response);
    if (index) {
      proxy.permit(job, 2);
      upstream.push.enqueue(new Uint8Array(2_000_000));
    } else upstream.push.enqueue(Uint8Array.of(0xe6));
    const response = await proxy.forward(job, index + 1, body);
    await assert.rejects(response.text(), /Practice stream/);
    assert.equal(upstream.cancelled, true);
    assert.equal(report()[index]!.endedAs, reason);
    assert.equal(report()[index]!.receipt, undefined);
  }
});
