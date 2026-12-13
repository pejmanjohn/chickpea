import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { PracticeJob } from '../src/state/native-practice-port.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { FakeTestRunInstances, startRequest } from './helpers/test-runs.ts';

const body = { model: 'gpt-5.4', stream: true, input: 'private order question' };
const tokens = { input_tokens: 20, output_tokens: 4, total_tokens: 24,
  input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 2 } };
const event = (usage: unknown = tokens, id = 'resp_test') => 'data: ' + JSON.stringify({
  type: 'response.completed', response: { id, model: body.model, status: 'completed', usage },
}) + '\n\n';
const stream = (text = event()) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

async function setup(t: TestContext) {
  const installation = hostedInstallation('inst_accounting', { USAGE_ESTIMATES: '1' });
  const { db, env, stores, installationId } = installation;
  const permits = Promise.withResolvers<PracticeJob>();
  const finish = Promise.withResolvers<void>();
  const tasks: Promise<void>[] = [];
  const hits: string[] = [];
  let allowed = true;
  let writable = true;
  let upstream = () => stream();
  const open = (scope = installationId) => new PracticeModelProxy(db, {
    usage: {
      getModelRequest: (id) => stores.usage.getModelRequest(id),
      recordModelRequest(record) {
        if (!writable) throw new Error('Store unavailable');
        return stores.usage.recordModelRequest(record);
      },
    },
    testRuns: stores.testRuns, installationId: scope, authorize: async () => allowed,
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
  return { db, job, proxy, open, report, hits, release, revoke() { allowed = false; }, failWrites() { writable = false; },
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

test('an unexpected provider model or failed usage write cannot discard an upstream answer', async (t) => {
  const { proxy, job, report, respondWith, failWrites, release } = await setup(t);
  const dated = event().replace('gpt-5.4', 'gpt-5.4-2026-03-05');
  respondWith(() => stream(dated));
  assert.equal(await (await proxy.forward(job, 1, body)).text(), dated);
  proxy.permit(job, 3);
  respondWith(() => stream());
  failWrites();
  assert.equal(await (await proxy.forward(job, 3, body)).text(), event());
  assert.deepEqual(report().map((row) => row.outcome), ['unresolved', 'unresolved']);
  assert.equal((await release()).totalTokens, null);
});

test('a refused retry and an incomplete stream cannot make partial usage look complete', async (t) => {
  const { proxy, job, report, release, respondWith } = await setup(t);
  await proxy.forward(job, 1, body);
  proxy.permit(job, 3);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 3, body);
  proxy.permit(job, 4);
  respondWith(() => stream('data: {"type":"response.created"}\n\n'));
  await proxy.forward(job, 4, body);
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
  ].entries()) {
    proxy.permit(job, index + 1);
    respondWith(() => stream(data));
    await proxy.forward(job, index + 1, body);
    assert.equal(report().at(-1)!.receipt, undefined);
  }
});
