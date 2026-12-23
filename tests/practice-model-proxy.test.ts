import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { sha256HexNode } from '../src/security/digest.ts';
import { practiceToolsDigest } from '../src/state/linked-practice-driver.ts';
import type { PracticeJob } from '../src/state/native-practice-port.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { practiceResponseStream } from '../src/state/practice-response-stream.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { body, context, environment, event, finalAnswer, message, openingMessages, stream, tokens } from './helpers/practice-responses.ts';
import { FakeTestRunInstances, startRequest } from './helpers/test-runs.ts';

async function setup(t: TestContext, idleMs = 2000, prompt = 'private order question') {
  const installation = hostedInstallation('inst_accounting', { USAGE_ESTIMATES: '1' });
  const { db, env, stores, installationId } = installation;
  const permits = Promise.withResolvers<PracticeJob>();
  const finish = Promise.withResolvers<void>();
  const tasks: Promise<void>[] = [];
  const drains: Promise<void>[] = [];
  const hits: string[] = [];
  const requests: string[] = [];
  let launched: { instructions: string; message: string; exactReadHistory?: true } | undefined;
  let allowed = true;
  let fail: 'before' | 'after' | undefined;
  let upstream: () => Response | Promise<Response> = () => stream();
  const open = (scope = installationId, policy = context) => new PracticeModelProxy(db, {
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
    codexContextDigest: sha256HexNode(JSON.stringify(policy)),
    snapshots: new Map([['gpt-5.4-2026-03-05', body.model]]), idleMs,
    waitUntil: (work) => drains.push(work),
    async provider(id, wire) {
      hits.push(id);
      requests.push(wire);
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
    managedModel: proxy,
    async managed({ job, command }) {
      if (command.kind === 'start') {
        launched = command.turn;
        return { job, progress: { kind: 'model', seq: 1 } };
      }
      if (command.kind === 'permit') {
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
  await placement.start({ ...question, message: prompt }, { kind: 'managed' });
  const job = await permits.promise;
  assert.ok(launched);
  const opening = openingMessages(launched);
  const post = (overrides: Record<string, unknown> = {}) => new Request('https://practice.invalid/model', {
    method: 'POST', body: JSON.stringify({ ...body, input: opening, ...overrides }),
  });
  const report = () => proxy.report(job.submissionId);
  return { db, job, proxy, open, report, hits, requests, release, drains, launched, opening, post,
    revoke() { allowed = false; },
    restore() { allowed = true; },
    failWrites(when?: 'before' | 'after') { fail = when; },
    respondWith(value: typeof upstream) { upstream = value; } };
}

test('the coordinator requests an output limit and sends only approved settings', async (t) => {
  const { proxy, job, requests, report, launched, opening, post } = await setup(t);
  assert.equal(launched.exactReadHistory, true);
  const request = post({ prompt_cache_key: 'client', client_metadata: { thread_id: 'worker' },
    tools: [{ type: 'namespace', name: 'message_user', tools: [] }], parallel_tool_calls: true });
  await (await proxy.forward(job, 1, request)).text();
  assert.deepEqual(JSON.parse(requests[0]!), {
    ...body, input: opening, max_output_tokens: 4096, tools: [], tool_choice: 'auto', parallel_tool_calls: false,
  });
  assert.equal(report()[0]!.requestBytes, Buffer.byteLength(requests[0]!));
  assert.equal(report()[0]!.outputLimit, 4096);
});

test('only the approved four opening messages can consume a provider call', async (t) => {
  for (const change of ['instructions', 'question', 'extra', 'role', 'order', 'omit', 'empty part', 'extra part',
    'skills', 'permissions', 'date', 'timezone', 'id', 'duplicate id', 'string', 'missing proof', 'bad proof']) {
    const { db, opening, proxy, job, post, hits, report } = await setup(t);
    const [rules, policy, clock, question] = opening;
    switch (change) {
      case 'instructions': rules!.content[0]!.text += ' '; break;
      case 'question': question!.content[0]!.text += ' '; break;
      case 'extra': opening.push(message('user', 'other')); break;
      case 'role': rules!.role = 'user'; break;
      case 'order': opening.splice(2, 2, question!, clock!); break;
      case 'omit': opening.splice(1, 1); break;
      case 'empty part': rules!.content = []; break;
      case 'extra part': question!.content.push({ type: 'input_text', text: '' }); break;
      case 'skills': policy!.content[0]!.text += ' '; break;
      case 'permissions': policy!.content.reverse(); break;
      case 'date': clock!.content[0]!.text = environment('1999-02-01'); break;
      case 'timezone': clock!.content[0]!.text = clock!.content[0]!.text.replace('Etc/UTC', 'UTC'); break;
      case 'id': policy!.id = 'msg_other'; break;
      case 'duplicate id': question!.id = clock!.id; break;
      case 'missing proof': db.run('UPDATE native_practice_jobs SET readHistory = NULL'); break;
      case 'bad proof': db.run("UPDATE native_practice_jobs SET readHistory = '{'"); break;
    }
    const request = change === 'string' ? post({ input: 'private order question' }) : post();
    assert.equal((await proxy.forward(job, 1, request)).status, 403, change);
    assert.equal(report()[0]!.denial, change === 'string' ? 'settings' : 'opening', change);
    assert.equal(report()[0]!.claimedAt, null);
    await assert.rejects(proxy.forward(job, 1, post()), /consumed/);
    assert.deepEqual(hits, []);
  }
});

test('a UTC midnight during launch can produce either day but cannot change the retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-15T23:59:59Z') });
  const earlier = await setup(t);
  const later = await setup(t);
  t.mock.timers.tick(2000);
  earlier.respondWith(() => new Response(null, { status: 503 }));
  assert.equal((await earlier.proxy.forward(earlier.job, 1, earlier.post())).status, 503);
  later.opening[2]!.content[0]!.text = environment('2027-01-16');
  assert.equal(await (await later.proxy.forward(later.job, 1, later.post())).text(), event());
  earlier.opening[2]!.content[0]!.text = environment('2027-01-16');
  earlier.proxy.permit(earlier.job, 2);
  assert.equal((await earlier.proxy.forward(earlier.job, 2, earlier.post())).status, 403);
  assert.equal(earlier.report()[1]!.denial, 'changed_retry');
  assert.equal(earlier.hits.length, 1);
});

test('an opening proof belongs to one live submission and leaves no new text in the journal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { db, proxy, job, launched, release, report } = await setup(t);
  const row = db.get('SELECT * FROM native_practice_jobs')!;
  const proof = JSON.parse(String(row.readHistory));
  assert.equal(proof.kind, 'opening');
  assert.match(proof.expected, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(proof).sort(), ['expected', 'kind', 'openedAt']);
  assert.throws(() => proxy.bindOpening(job, { ...launched, message: 'changed' }), /already bound/);
  const journal = JSON.stringify([row, db.all('SELECT * FROM native_practice_links'), report()]);
  assert.ok(!journal.includes(launched.message));
  assert.ok(!journal.includes(launched.instructions.slice(0, 30)));
  const other = await setup(t);
  assert.equal(other.launched.instructions, launched.instructions);
  assert.equal(other.launched.message, launched.message);
  other.db.run('UPDATE native_practice_jobs SET readHistory = ?', String(row.readHistory));
  assert.equal((await other.proxy.forward(other.job, 1, other.post())).status, 403);
  assert.equal(other.report()[0]!.denial, 'opening');
  assert.deepEqual(other.hits, []);
  await release();
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  assert.equal(db.get('SELECT 1 FROM native_practice_links'), undefined);
  assert.ok(!JSON.stringify(report()).includes(proof.expected));
});

test('a replacement cannot substitute a different Codex policy even when the worker matches it', async (t) => {
  const { db, open, job, opening, post, hits, report } = await setup(t);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const next = { ...job, generation: 2 };
  const policy = ['Different skills', 'Different permissions'];
  const replacement = open(undefined, policy);
  replacement.recover();
  replacement.permit(next, 1);
  opening[1] = message('developer', ...policy);
  assert.equal((await replacement.forward(next, 1, post())).status, 403);
  assert.equal(report()[0]!.denial, 'opening');
  assert.deepEqual(hits, []);
});

const lookup = { name: 'lookup', description: 'Find an order', inputSchema: { type: 'object' } };
const tools = [{ type: 'function', name: lookup.name, description: lookup.description,
  parameters: lookup.inputSchema, strict: false }];

test('a verified answer binds the raw text, submission and final request across takeover', async (t) => {
  const { proxy, db, job, respondWith, post, open, report } = await setup(t);
  const text = '  Cafe\u0301 🎈\r\nTuesday  ';
  const output = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'fixture', summary: [] },
    { ...finalAnswer('Working'), phase: 'commentary' },
    { ...finalAnswer('  Cafe\u0301 🎈', '\r\nTuesday  '), status: 'completed' },
  ];
  assert.throws(() => proxy.verifyAnswer(job, text), /Unverified/);
  respondWith(() => stream(event(tokens, 'resp_test', output)));
  await (await proxy.forward(job, 1, post())).text();
  proxy.verifyAnswer(job, text);
  for (const changed of [text.trim(), text.normalize(), text.replace('\r', ''), 'Working', 'Wednesday']) {
    assert.throws(() => proxy.verifyAnswer(job, changed), /Unverified/);
  }
  const proof = String(db.get('SELECT readHistory FROM native_practice_jobs')!.readHistory);
  assert.deepEqual(Object.keys(JSON.parse(proof)).sort(), ['expected', 'kind']);
  assert.doesNotMatch(proof + JSON.stringify(report()), /Tuesday|Working|Cafe/);
  const other = await setup(t);
  await (await other.proxy.forward(other.job, 1, other.post())).text();
  other.db.run('UPDATE native_practice_jobs SET readHistory = ?', proof);
  assert.throws(() => other.proxy.verifyAnswer(other.job, text), /Unverified/);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const next = { ...job, generation: 2 };
  const replacement = open();
  replacement.recover();
  assert.throws(() => proxy.verifyAnswer(job, text), /Inactive/);
  replacement.verifyAnswer(next, text);
  replacement.permit(next, 2);
  assert.throws(() => replacement.verifyAnswer(next, text), /Unverified/);
});

test('saving a rendered result requires the same verified job, final request and raw proof', async (t) => {
  const { proxy, job, post, db } = await setup(t);
  await (await proxy.forward(job, 1, post())).text();
  const answer = JSON.stringify({ reply: 'Tuesday', read: [], steps: [] });
  assert.throws(() => proxy.sealAnswer(job, answer), /verification/);
  proxy.verifyAnswer(job, 'Tuesday');
  const proof = proxy.sealAnswer(job, answer);
  assert.deepEqual(Object.keys(JSON.parse(proof)).sort(), ['expected', 'kind']);
  assert.equal(JSON.parse(proof).kind, 'ready');
  assert.ok(!proof.includes('Tuesday'));
  assert.throws(() => proxy.sealAnswer({ ...job }, answer), /verification/);
  const saved = String(db.get('SELECT readHistory FROM native_practice_jobs')!.readHistory);
  db.run("UPDATE native_practice_jobs SET readHistory = json_set(readHistory, '$.expected', ?)", 'a'.repeat(64));
  assert.throws(() => proxy.sealAnswer(job, answer), /verification/);
  db.run('UPDATE native_practice_jobs SET readHistory = ?', saved);
  proxy.permit(job, 2);
  assert.throws(() => proxy.sealAnswer(job, answer), /verification/);
});

test('an unused lower sequence cannot reopen a completed retry', async (t) => {
  const { proxy, job, respondWith, post, hits } = await setup(t);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 1, post());
  proxy.permit(job, 4);
  respondWith(() => stream());
  await (await proxy.forward(job, 4, post())).text();
  proxy.permit(job, 1);
  proxy.verifyAnswer(job, 'Tuesday');
  assert.throws(() => proxy.permit(job, 3), /sequence/i);
  assert.equal(hits.length, 2);
});

test('a ready retry belongs to one installation and still requires the earlier request', async (t) => {
  const { proxy, db, job, respondWith, post, open } = await setup(t);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 1, post());
  proxy.permit(job, 2);
  respondWith(() => stream());
  await (await proxy.forward(job, 2, post())).text();
  proxy.verifyAnswer(job, 'Tuesday');
  const answer = JSON.stringify({ reply: 'Tuesday', read: [], steps: [] });
  const proof = proxy.sealAnswer(job, answer);
  db.run("UPDATE native_practice_jobs SET state = 'ready', answer = ?, readHistory = ?", answer, proof);
  assert.equal(open().matchesReadyAnswer(job, answer), true);
  assert.equal(open('other').matchesReadyAnswer(job, answer), false);
  db.run('DELETE FROM native_practice_attempts WHERE seq = 1');
  assert.equal(open().matchesReadyAnswer(job, answer), false);
});

test('a skipped pending or denied permit prevents an answer on a later sequence', async (t) => {
  const { proxy, job, post } = await setup(t);
  proxy.permit(job, 2);
  await (await proxy.forward(job, 2, post())).text();
  assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
  assert.equal((await proxy.forward(job, 1, post())).status, 403);
  assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
});

test('an empty provider logprobs list preserves the exact answer', async (t) => {
  const { proxy, job, post, respondWith } = await setup(t);
  const answer = finalAnswer('Tuesday');
  const content = [{ ...answer.content[0], annotations: [], logprobs: [] }];
  respondWith(() => stream(event(tokens, 'resp_test', [{ ...answer, status: 'completed', content }])));
  await (await proxy.forward(job, 1, post())).text();
  proxy.verifyAnswer(job, 'Tuesday');
  assert.throws(() => proxy.verifyAnswer(job, 'Wednesday'), /Unverified/);
});

test('only an unambiguous terminal final message can verify an answer', async (t) => {
  const answer = finalAnswer('Tuesday');
  const call = { type: 'function_call', id: 'fc', name: lookup.name, arguments: '{}', call_id: 'call' };
  for (const output of [
    [], [call, answer], [answer, call], [answer, answer], [finalAnswer('  ')], [{ ...answer, phase: 'commentary' }],
    [{ ...answer, role: 'user' }], [{ ...answer, status: 'incomplete' }],
    [{ ...answer, content: [{ ...answer.content[0], logprobs: [{ token: 'Tuesday' }] }] }],
    [{ ...answer, content: [{ type: 'refusal', text: 'Tuesday' }] }],
  ]) {
    const { proxy, job, post, respondWith, report } = await setup(t);
    respondWith(() => stream(event(tokens, 'resp_test', output)));
    await (await proxy.forward(job, 1, post())).text();
    assert.equal(report()[0]!.outcome, 'recorded');
    assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
  }
});

test('missing usage permits an exact answer but an invalid stream or a foreign model does not', async (t) => {
  for (const wire of [event(null), event({ ...tokens, total_tokens: 2 })]) {
    const { proxy, job, post, respondWith, release, report } = await setup(t);
    respondWith(() => stream(wire));
    await (await proxy.forward(job, 1, post())).text();
    proxy.verifyAnswer(job, 'Tuesday');
    assert.equal(report()[0]!.outcome, 'unresolved');
    const usage = await release();
    assert.equal(usage.operationStatus, 'completed');
    assert.equal(usage.usageCompleteness, 'not_reported');
  }
  for (const wire of [event() + event(), 'data: broken\n\n' + event(), event() + 'data: unfinished',
    'data: [DONE]\n\n' + event(), event() + 'data: {"type":"response.output_text.delta"}\n\n',
    event() + 'data: {"type":"error"}\n\n', event().replaceAll('completed', 'incomplete'),
    event().replace('gpt-5.4', 'gpt-5.4-mini'), event().replace('resp_test', 'invalid')]) {
    const { proxy, job, post, respondWith } = await setup(t);
    respondWith(() => stream(wire));
    await (await proxy.forward(job, 1, post())).text();
    assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
  }
});

test('an interrupted stream and a late usage report cannot release an answer', async (t) => {
  const { proxy, job, post, respondWith, hits } = await setup(t);
  const upstream = source();
  respondWith(() => upstream.response);
  const response = await proxy.forward(job, 1, post());
  upstream.push.enqueue(new TextEncoder().encode(event()));
  await Promise.resolve();
  assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
  upstream.push.error(new Error('Reset'));
  await assert.rejects(response.text(), /interrupted/);
  await proxy.observe(hits[0]!, stream());
  assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
});

async function conversation(t: TestContext) {
  const state = await setup(t);
  const { db, job, proxy, respondWith } = state;
  db.run('UPDATE native_practice_links SET tools = ? WHERE submissionId = ?',
    practiceToolsDigest([lookup]), job.submissionId);
  const input: Record<string, unknown>[] = [...state.opening];
  const request = (changes: Record<string, unknown> = {}) => state.post({ input, tools, ...changes });
  const call = (seq: number) => ({ type: 'function_call', id: 'fc' + seq, name: lookup.name,
    arguments: '{"order": "42"}', call_id: 'call_' + seq });
  const read = (seq: number) => ({ kind: 'read' as const, name: lookup.name, args: { order: '42' },
    callId: call(seq).call_id, seq: seq + 1 });
  async function model(seq: number, output: Record<string, unknown>[] = [call(seq)]) {
    const wire = event(tokens, 'resp_' + seq, output);
    respondWith(() => stream(wire));
    proxy.permit(job, seq);
    assert.equal(await (await proxy.forward(job, seq, request())).text(), wire);
    input.push(...output);
  }
  function deliver(seq: number, output = 'Tuesday') {
    const record = proxy.bindRead(job, read(seq));
    db.run('INSERT INTO native_practice_reads VALUES (?, ?, ?)', job.submissionId, seq + 1, lookup.name);
    record(output);
    input.push({ type: 'function_call_output', id: 'out' + seq, call_id: call(seq).call_id, output });
  }
  return { ...state, input, request, call, read, model, deliver };
}

test('the exact Codex replay binds empty reasoning, encrypted content and summaries to the read', async (t) => {
  const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'fixture',
    summary: [{ type: 'summary_text', text: 'Checking.' }] };
  for (const empty of [true, false]) {
    for (const change of ['none', 'content', 'encrypted', 'summary', 'parts']) {
      const { job, proxy, input, requests, report, request, model, call, deliver } = await conversation(t);
      await model(1, [empty ? { ...reasoning, content: [] } : reasoning, call(1)]);
      deliver(1);
      const replay: Record<string, unknown> = { ...reasoning };
      if (!empty) replay.content = null;
      if (change === 'content') {
        if (empty) replay.content = null;
        else delete replay.content;
      }
      if (change === 'encrypted') replay.encrypted_content = 'different';
      if (change === 'summary') replay.summary = [];
      if (change === 'parts') replay.content = [{ type: 'reasoning_text', text: 'Added' }];
      input[4] = replay;
      proxy.permit(job, 3);
      const response = await proxy.forward(job, 3, request());
      if (change === 'none') {
        assert.equal(response.status, 200);
        await response.text();
        assert.deepEqual(JSON.parse(requests[1]!).input, input);
      } else {
        assert.equal(response.status, 403);
        assert.equal(report()[1]!.denial, change === 'parts' ? 'settings' : 'history');
        assert.equal(requests.length, 1);
      }
    }
  }
  const { model, proxy, job, call, read } = await conversation(t);
  await model(1, [{ ...reasoning, content: [{ type: 'reasoning_text', text: 'Extra' }] }, call(1)]);
  assert.throws(() => proxy.bindRead(job, read(1)), /Missing/);
});

test('a follow-up after takeover must repeat the exact call, result and preceding input', async (t) => {
  for (const change of ['none', 'tool', 'name', 'arguments', 'id', 'pair', 'result', 'whitespace', 'unicode',
    'omit', 'duplicate', 'prefix', 'message', 'order']) {
    const { job, db, open, requests, report, input, request, model, deliver } = await conversation(t);
    await model(1);
    deliver(1, 'old');
    await model(3);
    deliver(3, 'caf\u00e9\r\n');
    const replay = structuredClone(input);
    const [question, , first, call, result] = replay.slice(-5);
    if (change === 'name') call!.name = 'other';
    if (change === 'arguments') call!.arguments = '{"order":"42"}';
    if (change === 'id') call!.id = 'other';
    if (change === 'pair') call!.call_id = result!.call_id = 'other';
    if (change === 'result') first!.output = 'changed';
    if (change === 'whitespace') result!.output = String(result!.output) + ' ';
    if (change === 'unicode') result!.output = 'cafe\u0301\r\n';
    if (change === 'omit') replay.pop();
    if (change === 'duplicate') replay.push(result!);
    if (change === 'prefix') question!.role = 'developer';
    if (change === 'message') replay.splice(-2, 0, question!);
    if (change === 'order') replay.push(...replay.splice(-4, 2));
    db.run('UPDATE native_practice_jobs SET generation = 2');
    const proxy = open();
    proxy.recover();
    const next = { ...job, generation: 2 };
    proxy.permit(next, 5);
    const response = await proxy.forward(next, 5, request({ input: replay,
      tools: change === 'tool' ? [{ ...tools[0], description: 'Changed' }] : tools }));
    if (change === 'none') {
      assert.equal(response.status, 200);
      await response.text();
      assert.deepEqual(JSON.parse(requests[2]!).input, input);
    } else {
      assert.equal(response.status, 403, change);
      assert.equal(report()[2]!.denial, ['name', 'tool'].includes(change) ? 'settings' : 'history', change);
      assert.equal(requests.length, 2);
    }
  }
});

test('only the requested call can bind one result and no read text survives erasure', async (t) => {
  const { db, proxy, job, read, report, model, deliver, release } = await conversation(t);
  const expected = read(1);
  assert.throws(() => proxy.bindRead(job, expected), /Missing/);
  await model(1);
  for (const wrong of [{ name: 'other' }, { callId: 'other' }, { args: {} }, { seq: 1 }]) {
    assert.throws(() => proxy.bindRead(job, { ...expected, ...wrong }), /Unexpected/);
  }
  const saved = () => String(db.get('SELECT readHistory FROM native_practice_jobs')!.readHistory);
  assert.doesNotMatch(saved(), /call_1|order/);
  deliver(1, 'private result');
  assert.throws(() => proxy.bindRead(job, expected), /Unexpected/);
  assert.doesNotMatch(saved(), /call_1|order|private result/);
  const digest = JSON.parse(saved()).expected;
  assert.equal(digest.length, 64);
  await release();
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  assert.ok(!JSON.stringify(report()).includes(digest));
});

test('a stale read cannot complete after takeover, and an unfinished result cannot be sent', async (t) => {
  const { job, db, proxy, open, model, read, request, report, hits } = await conversation(t);
  await model(1);
  const record = proxy.bindRead(job, read(1));
  db.run('INSERT INTO native_practice_reads VALUES (?, 2, ?)', job.submissionId, lookup.name);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  assert.throws(() => record('Tuesday'), /Displaced/);
  const replacement = open();
  replacement.recover();
  const next = { ...job, generation: 2 };
  replacement.permit(next, 3);
  assert.equal((await replacement.forward(next, 3, request())).status, 403);
  assert.equal(report()[1]!.denial, 'history');
  assert.equal(hits.length, 1);
});

test('multiple provider calls and unsolicited history cannot grant read access', async (t) => {
  const { proxy, job, call, read, model, input, request, report } = await conversation(t);
  await model(1, [call(1), call(2)]);
  assert.throws(() => proxy.bindRead(job, read(1)), /Missing/);
  input.push({ type: 'function_call_output', id: 'out', call_id: 'call_1', output: 'invented' });
  proxy.permit(job, 2);
  assert.equal((await proxy.forward(job, 2, request())).status, 403);
  assert.equal(report()[1]!.denial, 'opening');
});

test('a settings rejection consumes the permit and records no provider call after restart', async (t) => {
  const { proxy, job, open, hits, report, post } = await setup(t);
  const result = await proxy.forward(job, 1, post({ store: true }));
  assert.equal(result.status, 403);
  assert.equal(report()[0]!.outcome, 'denied');
  assert.equal(report()[0]!.claimedAt, null);
  const replacement = open();
  replacement.recover();
  replacement.permit(job, 1);
  await assert.rejects(replacement.forward(job, 1, post()), /consumed/);
  assert.deepEqual(hits, []);
});

test('rejects changed models, provider state, extra tools and unsuitable output budgets before forwarding', async (t) => {
  for (const change of [
    { model: 'gpt-5.4-mini' }, { reasoning: { effort: 'high', summary: 'auto' } }, { stream: false },
    { service_tier: 'priority' }, { previous_response_id: 'resp_test' }, { background: true }, { conversation: 'other' },
    { include: ['file_search_call.results'] }, { tool_choice: 'required' }, { prompt: { id: 'pmpt_other' } },
    { input: [{ type: 'message', role: 'user', id: 'x', content: [{ type: 'input_image', image_url: 'https://example.com' }] }] },
    { tools: [{ type: 'web_search' }] }, { tools: [{ type: 'mcp', server_url: 'https://example.com' }] },
    { tools: [{ type: 'function', name: 'read_1_other', description: 'other', parameters: {}, strict: false }] },
    ...[0, -1, 1.5, '512', 4097].map((max_output_tokens) => ({ max_output_tokens })),
  ]) {
    const { proxy, job, report, hits, post } = await setup(t);
    assert.equal((await proxy.forward(job, 1, post(change))).status, 403, JSON.stringify(change));
    assert.equal(report()[0]!.denial, 'settings');
    assert.deepEqual(hits, []);
  }
});

test('the byte limit applies to the stream and to the exact UTF-8 body after adding the output limit', async (t) => {
  const limit = 256 * 1024;
  const big = await setup(t);
  const large = big.post({ input: '日'.repeat(90_000) });
  large.headers.set('content-length', '1');
  assert.equal((await big.proxy.forward(big.job, 1, large)).status, 413);
  assert.equal(big.report()[0]!.denial, 'bytes');
  assert.deepEqual(big.hits, []);
  const tiny = await setup(t, 2000, 'x');
  await (await tiny.proxy.forward(tiny.job, 1, tiny.post())).text();
  const room = limit - Buffer.byteLength(tiny.requests[0]!) + 1;
  for (const extra of [0, 1]) {
    const { job, proxy, requests, post } = await setup(t, 2000, 'x'.repeat(room + extra));
    const request = post();
    assert.ok((await request.clone().arrayBuffer()).byteLength < limit);
    const response = await proxy.forward(job, 1, request);
    assert.equal(response.status, extra ? 413 : 200);
    await response.text();
    assert.deepEqual(requests.map((value) => Buffer.byteLength(value)), extra ? [] : [limit]);
  }
});

test('a retry needs the same outgoing bytes even when both requests fit the budget', async (t) => {
  const { proxy, job, report, respondWith, requests, post } = await setup(t);
  respondWith(() => new Response(null, { status: 429 }));
  await proxy.forward(job, 1, post({ max_output_tokens: 512 }));
  assert.equal(JSON.parse(requests[0]!).max_output_tokens, 512);
  proxy.permit(job, 2);
  assert.equal((await proxy.forward(job, 2, post({ max_output_tokens: 513 }))).status, 403);
  assert.equal(report()[1]!.denial, 'changed_retry');
  assert.equal(requests.length, 1);
});

test('the retry allowance covers the whole turn, including a new read and coordinator', async (t) => {
  const { proxy, job, db, report, open, respondWith, hits, request, model, deliver } = await conversation(t);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 1, request({ client_metadata: { thread_id: 'different' } }));
  await model(2);
  deliver(2);
  proxy.permit(job, 4);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 4, request());
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const replacement = open();
  const next = { ...job, generation: 2 };
  replacement.recover();
  replacement.permit(next, 5);
  assert.equal((await replacement.forward(next, 5, request())).status, 403);
  assert.deepEqual(report().map((row) => [row.readCount, row.retryOf, row.denial]),
    [[0, null, null], [0, 1, null], [1, null, null], [1, null, 'retry_limit']]);
  assert.equal(hits.length, 3);
});

test('four permits survive replay, but a fifth request cannot use another read to extend the turn', async (t) => {
  const { job, hits, open, report, model, deliver } = await conversation(t);
  for (const seq of [1, 3, 5, 7]) {
    await model(seq);
    deliver(seq);
  }
  const replacement = open();
  replacement.recover();
  replacement.permit(job, 7);
  assert.throws(() => replacement.permit(job, 9), /limit reached/);
  assert.equal(report().length, 4);
  assert.equal(hits.length, 4);
});

test('two concurrent retries of a refusal spend one allowance and reach the provider once', async (t) => {
  const { proxy, job, hits, respondWith, report, post } = await setup(t);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 1, post());
  proxy.permit(job, 2);
  proxy.permit(job, 3);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  respondWith(() => {
    assert.equal(hits.length, 2);
    started.resolve();
    return reply.promise;
  });
  const first = proxy.forward(job, 2, post());
  await started.promise;
  const second = await proxy.forward(job, 3, post());
  reply.resolve(new Response(null, { status: 503 }));
  assert.equal((await first).status, 503);
  assert.equal(second.status, 403);
  assert.equal(hits.length, 2);
  assert.deepEqual(report().filter((row) => row.retryOf !== null).map((row) => row.retryOf), [1]);
  const denied = report().find((row) => row.denial)!;
  assert.equal(denied.denial, 'outcome');
  assert.equal(denied.claimedAt, null);
  assert.ok(!hits.includes(denied.requestId));
});

test('bad JSON or UTF-8 consumes a permit without reporting a settings change', async (t) => {
  for (const data of ['{', Uint8Array.of(0xff)]) {
    const { proxy, job, report, hits } = await setup(t);
    const request = new Request('https://practice.invalid/model', { method: 'POST', body: data });
    assert.equal((await proxy.forward(job, 1, request)).status, 403);
    assert.equal(report()[0]!.denial, 'body');
    assert.deepEqual(hits, []);
  }
});

test('permit redelivery cannot move a request to a later read step', async (t) => {
  const { job, db, report, open, hits, post } = await setup(t);
  db.run('INSERT INTO native_practice_reads VALUES (?, 2, ?)', job.submissionId, 'lookup');
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const replacement = open();
  const next = { ...job, generation: 2 };
  replacement.permit(next, 1);
  assert.equal((await replacement.forward(next, 1, post())).status, 403);
  assert.equal(report()[0]!.readCount, 0);
  assert.equal(report()[0]!.denial, 'step');
  assert.deepEqual(hits, []);
});

test('a bad reply, ambiguous gateway failure or interrupted refusal does not permit a retry', async (t) => {
  for (const status of [200, 403, 500, 502, 504, 503]) {
    const { job, proxy, db, report, open, respondWith, hits, post } = await setup(t);
    respondWith(() => new Response(null, { status }));
    await proxy.forward(job, 1, post());
    if (status === 503) {
      db.run('UPDATE native_practice_attempts SET endedAs = NULL, finishedAt = NULL');
    }
    const next = open();
    next.recover();
    next.permit(job, 2);
    assert.equal((await next.forward(job, 2, post())).status, 403);
    assert.equal(report()[1]!.denial, 'outcome');
    assert.equal(hits.length, 1);
  }
});

test('a retry of one permit races a duplicate send but reaches the provider once', async (t) => {
  const { db, proxy, open, job, report, hits, release, post } = await setup(t);
  const id = report()[0]!.requestId;
  open().permit(job, 1);
  const first = proxy.forward(job, 1, post());
  await assert.rejects(open().forward(job, 1, post()), /consumed/);
  assert.equal(await (await first).text(), event());
  open().permit(job, 1);
  await assert.rejects(proxy.forward(job, 1, post()), /consumed/);
  assert.deepEqual(hits, [id]);
  const measurement = await release();
  assert.equal(measurement.totalTokens, 24);
  assert.equal(measurement.billingRunId, job.submissionId);
  assert.equal(measurement.inputTokens, 13);
  assert.equal(measurement.cacheReadTokens, 7);
  assert.equal(measurement.outputTokens, 4);
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  assert.equal(report()[0]!.receipt?.outputTokens.reasoning, 2);
  assert.ok(!JSON.stringify(db.all('SELECT * FROM native_practice_attempts')).includes('private order question'));
  await assert.rejects(proxy.forward(job, 1, post()), /Inactive/);
});

test('a lost provider reply stays unresolved through erase, then a late report counts once', async (t) => {
  const { proxy, job, open, hits, report, release, respondWith, db, post } = await setup(t);
  respondWith(() => { throw new Error('Disconnected'); });
  await assert.rejects(proxy.forward(job, 1, post()), /Disconnected/);
  assert.equal(report()[0]!.endedAs, 'interrupted');
  assert.ok(report()[0]!.finishedAt);
  await assert.rejects(open().forward(job, 1, post()), /consumed/);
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

test('a replacement checks authority and a later restoration cannot reopen a denied permit', async (t) => {
  const { proxy, job, db, report, hits, open, revoke, restore, post } = await setup(t);
  const id = report()[0]!.requestId;
  await assert.rejects(proxy.forward(job, 3, post()), /Missing/);
  await assert.rejects(proxy.observe(id, stream()), /Unknown/);
  await assert.rejects(proxy.forward({ ...job, hostId: 'other' }, 1, post()), /Inactive/);
  await assert.rejects(proxy.forward({ ...job, fundingId: 'other' }, 1, post()), /Inactive/);
  await assert.rejects(open('inst_other').forward(job, 1, post()), /route/);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const next = { ...job, generation: 2 };
  await assert.rejects(proxy.forward(job, 1, post()), /Inactive/);
  await assert.rejects(proxy.forward(next, 1, post()), /Missing/);
  open().permit(next, 1);
  assert.equal(report()[0]!.requestId, id);
  revoke();
  assert.equal((await proxy.forward(next, 1, post())).status, 403);
  assert.equal(report()[0]!.denial, 'authority');
  assert.equal(report()[0]!.claimedAt, null);
  restore();
  open().permit(next, 1);
  await assert.rejects(open().forward(next, 1, post()), /consumed/);
  assert.deepEqual(hits, []);
});

test('a takeover cannot reopen a claimed request before its receipt arrives', async (t) => {
  const { proxy, job, db, report, hits, open, respondWith, post } = await setup(t);
  respondWith(() => { throw new Error('Lost connection'); });
  await assert.rejects(proxy.forward(job, 1, post()), /Lost connection/);
  db.run('UPDATE native_practice_jobs SET generation = 2');
  const replacement = open();
  const next = { ...job, generation: 2 };
  replacement.permit(next, 1);
  await assert.rejects(replacement.forward(next, 1, post()), /consumed/);
  assert.deepEqual(hits, [report()[0]!.requestId]);
  assert.equal(report()[0]!.outcome, 'unresolved');
  await replacement.observe(hits[0]!, stream());
  assert.equal(report()[0]!.outcome, 'recorded');
});

test('only a configured snapshot can stand for the exact requested provider model', async (t) => {
  const { proxy, job, report, respondWith, release, post } = await setup(t);
  const dated = event().replace('gpt-5.4', 'gpt-5.4-2026-03-05');
  respondWith(() => stream(dated));
  assert.equal(await (await proxy.forward(job, 1, post())).text(), dated);
  assert.equal(report()[0]!.reportedModel, 'gpt-5.4-2026-03-05');
  assert.equal(report()[0]!.receipt?.model, body.model);
  assert.equal(proxy.metadata(job.submissionId)?.returnedModel?.id, 'gpt-5.4-2026-03-05');
  assert.equal((await release()).totalTokens, 24);
  for (const name of ['gpt-5.4-mini', 'gpt-5.4-2099-01-01', 'gpt-5.4-2026-03-05-extra']) {
    const other = await setup(t);
    const wire = event().replace('gpt-5.4', name);
    other.respondWith(() => stream(wire));
    assert.equal(await (await other.proxy.forward(other.job, 1, other.post())).text(), wire);
    assert.equal(other.report()[0]!.endedAs, 'model_mismatch');
    assert.equal((await other.release()).totalTokens, null);
  }
});

test('a refused retry and an incomplete stream cannot make partial usage look complete', async (t) => {
  const { proxy, job, report, release, respondWith, model, deliver, request } = await conversation(t);
  await model(1);
  deliver(1);
  proxy.permit(job, 3);
  respondWith(() => new Response(null, { status: 503 }));
  await proxy.forward(job, 3, request());
  proxy.permit(job, 4);
  respondWith(() => stream('data: {"type":"response.created"}\n\n'));
  await (await proxy.forward(job, 4, request())).text();
  assert.deepEqual(report().map((row) => [row.status, row.receipt?.inputTokens]), [[200, 13], [503, undefined], [200, undefined]]);
  const measurement = await release();
  assert.equal(measurement.totalTokens, null);
  assert.equal(measurement.estimateCompleteness, 'unknown');
});

test('malformed totals, invalid token splits and multiple terminal events leave usage unknown', async (t) => {
  for (const data of [
    event(null), event({ ...tokens, total_tokens: 2 }), event({ ...tokens, input_tokens_details: { cached_tokens: 21 } }),
    event({ ...tokens, output_tokens_details: { reasoning_tokens: 5 } }), event() + event(),
    event({ ...tokens, input_tokens: -1, total_tokens: 3 }), 'data: broken\n\n' + event(),
    '\uFEFF' + event() + event(), event().trimEnd(),
  ]) {
    const { proxy, job, report, respondWith, post } = await setup(t);
    respondWith(() => stream(data));
    assert.equal(await (await proxy.forward(job, 1, post())).text(), data.replace(/^\uFEFF/, ''));
    assert.equal(report()[0]!.receipt, undefined);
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

test('a function call stays behind the streaming text until its proof is ready', async (t) => {
  for (const complete of [true, false]) {
    const { proxy, job, request, call, read, respondWith } = await conversation(t);
    const upstream = source();
    respondWith(() => upstream.response);
    const item = call(1);
    const prefix = 'data: {"type":"response.output_text.delta","delta":"Checking"}\n\n';
    const tool = 'data: ' + JSON.stringify({ type: 'response.output_item.done', item }) + '\n\n';
    const terminal = event(tokens, 'resp_first', [item]);
    upstream.push.enqueue(new TextEncoder().encode(prefix + tool + terminal));
    const reader = (await proxy.forward(job, 1, request())).body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), prefix);
    assert.throws(() => proxy.bindRead(job, read(1)), /Missing/);
    if (complete) {
      upstream.push.close();
      assert.equal(new TextDecoder().decode((await reader.read()).value), tool + terminal);
      assert.equal(typeof proxy.bindRead(job, read(1)), 'function');
    } else {
      upstream.push.error(new Error('Reset'));
      await assert.rejects(reader.read(), /interrupted/);
      assert.throws(() => proxy.bindRead(job, read(1)), /Missing/);
    }
  }
});

test('a function frame with no terminal response grants no read and stays out of the relay', async (t) => {
  const { proxy, job, request, call, read, report, respondWith } = await conversation(t);
  const tool = 'data: ' + JSON.stringify({ type: 'response.output_item.done', item: call(1) }) + '\n\n';
  respondWith(() => stream(tool));
  assert.equal(await (await proxy.forward(job, 1, request())).text(), '');
  assert.equal(report()[0]!.endedAs, 'truncated');
  assert.throws(() => proxy.bindRead(job, read(1)), /Missing/);
});

test('a pending usage write does not block the authorized read or its follow-up', async (t) => {
  const { job, proxy, model, deliver, request, report, failWrites, respondWith, open, hits } = await conversation(t);
  failWrites('before');
  await model(1);
  assert.equal(report()[0]!.pending, true);
  deliver(1);
  failWrites();
  respondWith(() => stream());
  proxy.permit(job, 3);
  assert.equal(await (await proxy.forward(job, 3, request())).text(), event());
  open().recover();
  assert.deepEqual(report().map((item) => item.receipt?.requestId), hits);
  assert.equal(hits.length, 2);
});

test('a first model request cannot import an earlier call or its result', async (t) => {
  const { proxy, job, request, call, input, hits, report } = await conversation(t);
  input.push(call(1), { type: 'function_call_output', id: 'id', call_id: 'call_1', output: 'copied' });
  assert.equal((await proxy.forward(job, 1, request())).status, 403);
  assert.equal(report()[0]!.denial, 'opening');
  assert.deepEqual(hits, []);
});

test('the worker receives a split UTF-8 delta before completion and cancellation leaves the receipt reader alive', async (t) => {
  const { proxy, job, report, respondWith, drains, post } = await setup(t);
  const upstream = source();
  respondWith(() => upstream.response);
  const prefix = 'data: {"type":"response.output_text.delta","delta":"日"}\r\n\r\n';
  const bytes = new TextEncoder().encode(prefix);
  const cut = bytes.indexOf(0xe6) + 1;
  for (const slice of [bytes.slice(0, cut), bytes.slice(cut, -1), bytes.slice(-1)]) upstream.push.enqueue(slice);
  const response = await proxy.forward(job, 1, post());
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
  const { proxy, job, report, respondWith, release, post } = await setup(t);
  const wire = '\uFEFF' + event().replaceAll('completed', 'incomplete');
  respondWith(() => stream(wire));
  assert.deepEqual(await (await proxy.forward(job, 1, post())).bytes(), new TextEncoder().encode(wire));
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
  const { proxy, job, report, drains, respondWith, post } = await setup(t, 10_000);
  const upstream = source();
  respondWith(() => upstream.response);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const response = await proxy.forward(job, 1, post());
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
  const { proxy, job, report, drains, respondWith, post } = await setup(t, 10_000);
  const upstream = source();
  respondWith(() => upstream.response);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const response = await proxy.forward(job, 1, post());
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
    const { proxy, job, report, respondWith, hits, post } = await setup(t);
    const upstream = source();
    respondWith(() => upstream.response);
    const delta = 'data: {"type":"response.output_text.delta","delta":"Tuesday"}\n\n';
    upstream.push.enqueue(new TextEncoder().encode(delta + event(usage)));
    const reader = (await proxy.forward(job, 1, post())).body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), delta);
    upstream.push.error(new Error('Disconnected'));
    await assert.rejects(reader.read(), /interrupted/);
    assert.equal(report()[0]!.endedAs, 'interrupted');
    assert.equal(report()[0]!.receipt, undefined);
    await assert.rejects(proxy.forward(job, 1, post()), /consumed/);
    assert.equal(hits.length, 1);
  });
}

test('the response budget counts both accumulated bytes and small events', async (t) => {
  const { proxy, job, report, respondWith, post } = await setup(t);
  const encoder = new TextEncoder();
  const upstream = source();
  respondWith(() => upstream.response);
  const chunk = encoder.encode(':' + 'x'.repeat(524288) + '\n\n');
  upstream.push.enqueue(chunk);
  const reader = (await proxy.forward(job, 1, post())).body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, chunk.byteLength);
  upstream.push.enqueue(chunk);
  await assert.rejects(reader.read(), /oversize/);
  assert.ok(upstream.cancelled);
  assert.equal(report()[0]!.endedAs, 'oversize');
  const other = await setup(t);
  other.respondWith(() => stream(': ping\n\n'.repeat(4096) + event()));
  await assert.rejects((await other.proxy.forward(other.job, 1, other.post())).text(), /oversize/);
  assert.equal(other.report()[0]!.endedAs, 'oversize');
  assert.ok(!report()[0]!.receipt && !other.report()[0]!.receipt);
});

for (const when of ['before', 'after'] as const) {
  test('a stopped receipt survives a write failure ' + when + ' commit without reopening the run', async (t) => {
    const { proxy, job, report, respondWith, failWrites, hits, db, open, release, post } = await setup(t);
    const reasoning = { type: 'reasoning', id: 'rs_1', content: [], summary: [], encrypted_content: 'opaque-fixture' };
    const usage = { ...tokens, output_tokens_details: { reasoning_tokens: tokens.output_tokens } };
    const wire = event(usage, 'resp_stop', [reasoning]).replaceAll('completed', 'incomplete');
    failWrites(when);
    respondWith(() => stream(wire));
    assert.equal(await (await proxy.forward(job, 1, post())).text(), wire);
    const saved = report()[0]!;
    assert.equal(saved.pending, true);
    assert.equal(saved.endedAs, 'incomplete');
    assert.equal(!!saved.receipt, when === 'after');
    assert.ok(!JSON.stringify(db.all('SELECT * FROM native_practice_attempts')).includes(reasoning.encrypted_content));
    assert.throws(() => proxy.verifyAnswer(job, 'Tuesday'), /Unverified/);
    assert.equal((await release()).totalTokens, null);
    failWrites();
    open().recover();
    const repaired = report()[0]!;
    assert.equal(repaired.pending, false);
    assert.equal(repaired.receipt?.requestId, saved.requestId);
    assert.equal(repaired.receipt?.finishedAt, saved.finishedAt);
    assert.equal(repaired.receipt?.outcome, 'stopped');
    assert.equal(repaired.receipt?.outputTokens.total, tokens.output_tokens);
    assert.equal(repaired.receipt?.outputTokens.reasoning, tokens.output_tokens);
    assert.equal(proxy.metadata(job.submissionId), undefined);
    open().recover();
    assert.deepEqual(report(), [repaired]);
    assert.deepEqual(hits, [saved.requestId]);
    assert.equal(db.all('SELECT * FROM usage_model_requests').length, 1);
  });

  test('a restart repairs a lost write ' + when + ' the usage store commits, without another provider call', async (t) => {
    const { proxy, job, report, respondWith, failWrites, hits, db, open, release, post } = await setup(t);
    const wire = event(tokens, 'resp_test', [finalAnswer('private answer')]);
    failWrites(when);
    respondWith(() => stream(wire));
    assert.equal(await (await proxy.forward(job, 1, post())).text(), wire);
    const saved = report()[0]!;
    assert.equal(saved.pending, true);
    assert.equal(!!saved.receipt, when === 'after');
    proxy.verifyAnswer(job, 'private answer');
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
  for (const reason of ['stalled', 'oversize']) {
    const { proxy, job, report, respondWith, post } = await setup(t, 50);
    const upstream = source();
    respondWith(() => upstream.response);
    if (reason === 'oversize') {
      upstream.push.enqueue(new Uint8Array(2_000_000));
    } else upstream.push.enqueue(Uint8Array.of(0xe6));
    const response = await proxy.forward(job, 1, post());
    await assert.rejects(response.text(), /Practice stream/);
    assert.equal(upstream.cancelled, true);
    assert.equal(report()[0]!.endedAs, reason);
    assert.equal(report()[0]!.receipt, undefined);
  }
});
