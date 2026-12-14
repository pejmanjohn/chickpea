import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { Response } from 'miniflare';

import { scopedObjectName } from '../src/config/installation-scope.ts';
import { ADVISORY_MEMORY_FINAL_CHECK } from '../src/slack/web-client-context.ts';
import { NATIVE_READ } from '../tests/helpers/private-practice.ts';
import { MCP_TOOLS, MCP_URL } from '../tests/helpers/test-run-lane.ts';
import { docker, prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { providerCheck } from './fixtures/coding-workers/managed-provider.mjs';
import { replacementObserver } from './fixtures/coding-workers/managed-removal.mjs';
import { managedRuntime } from './fixtures/coding-workers/managed-runtime.mjs';
import { engine, shipping } from './fixtures/coding-workers/outbound-practice.mjs';
import { containers } from './fixtures/coding-workers/private-codex.mjs';
import { raw } from './fixtures/coding-workers/private-orders.mjs';

const prefix = 'Order 42 ships';
const comparison = process.argv[2] === '--provider-check' ? providerCheck(process.argv.slice(3)) : undefined;
const unattended = process.argv[2] === '--alarm-restart';
const cleanup = process.argv[2] === '--cleanup-restart';
const withHandoff = process.argv[2] === '--handoff-restart'
  ? (await import('./fixtures/coding-workers/managed-handoff.mjs')).withHandoff : undefined;
const isolation = process.argv[2] === '--isolation-restart';
const cold = unattended || cleanup || isolation || !!withHandoff || process.argv[2] === '--cold-restart';
const cleanupCases = ['observer-receipt', 'observer-restart', 'host-removed', 'host-cancelled', 'host-expired'];
const socketClosed = (error) => error.name === 'TypeError' && error.cause?.code === 'UND_ERR_SOCKET';
const lostReply = { attempts: 3, permits: [1, 3, 4], statuses: [200, 200], restart: true, tokens: 69 };
const deliveryCases = {
  'before-eof': { ...lostReply, delivery: 'interrupted', blocked: 'outcome' },
  'buffer-delivered': { attempts: 2, permits: [1, 3], statuses: [200, 200], restart: true, delivery: 'deliver', answered: true },
  'buffer-discarded': { ...lostReply, delivery: 'discard', blocked: 'history' },
};
const coldCases = [
  ...Object.keys(deliveryCases),
  'stream-reset', 'answer-restart', 'answer-changed-restart',
  'lost-read', 'lost-result', 'read-write-fail', 'write-fail', 'stopped-write-fail',
  'ready-restart', 'ready-write-fail', 'ready-changed', 'ready-memory', 'ready-revoked', 'ready-cancel',
  'uncertain-retry', 'permit-replay', 'retry-reset', 'snapshot-restart', 'changed-reasoning',
];
const snapshot = 'gpt-5.4-2026-03-05';
const history = [
  { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'c3ludGhldGlj' },
  { type: 'message', id: 'msg_1', role: 'assistant', phase: 'commentary', status: 'completed',
    content: [{ type: 'output_text', text: 'Checking the order.', annotations: [] }] },
];
const snapshotReasoning = { ...history[0], content: [] };
const snapshotRestart = { restart: true, gate: 2, snapshot: true };
const gated = { attempts: 2, permits: [1, 3], statuses: [200, 200], stream: true };
const invalidHistory = { attempts: 2, permits: [1, 3], statuses: [200], blocked: 'history' };
const exactText = '  ' + raw + ' {"label":"cafe\u0301"}\r\n語🎈\t\\  ';
const singleRead = { attempts: 2, permits: [1, 3], statuses: [200, 200], answered: true };
const withheldAnswer = { ...singleRead, answered: false, tokens: 69 };
const answerParts = ['  Café 🎈\r\n', 'Cafe\u0301  '];
const invalidOpening = { attempts: 1, permits: [1], statuses: [], reads: 0, tokens: 0, blocked: 'opening' };
const openingRetry = { attempts: 2, permits: [1, 2], reads: 0, restart: true, gate: 2 };
const padded = exactText.padEnd(32_000, 'x');
const dense = Array.from({ length: 500 }, (_, i) => createHash('sha256').update(String(i)).digest('hex')).join('');
const wide = [raw.padEnd(32_000, '語'), '注'.repeat(32_000), '文'.repeat(32_000)];
const lines = exactText.padEnd(31_998, 'check\t"item"\\  \r\n') + '\r\n';
const astral = raw.padEnd(11_999, 'x') + '🎈'.repeat(9_999) + 'e\u0301 ';
let priorResult;
const cases = {
  'ready-restart': { ...singleRead, multipart: true },
  'ready-write-fail': { ...singleRead, loseWrite: 3 },
  'ready-changed': withheldAnswer,
  'ready-memory': withheldAnswer,
  'ready-revoked': withheldAnswer,
  'ready-cancel': withheldAnswer,
  'answer-exact': { ...singleRead, multipart: true },
  'answer-changed': withheldAnswer,
  'answer-early': { attempts: 1, permits: [1], statuses: [200], reads: 0 },
  'answer-missing': withheldAnswer,
  'answer-duplicate': withheldAnswer,
  'answer-conflict': withheldAnswer,
  'answer-no-usage': { ...singleRead, tokens: 24 },
  'answer-restart': { ...singleRead, restart: true, afterAnswer: true, multipart: true },
  'answer-changed-restart': { ...withheldAnswer, restart: true, afterAnswer: true, multipart: true },
  'opening-restart': { ...singleRead, restart: true, gate: 1 },
  'opening-question': invalidOpening,
  'opening-instructions': invalidOpening,
  'opening-memory': { ...invalidOpening, restart: true, gate: 1 },
  'opening-missing-memory': invalidOpening,
  'opening-extra': invalidOpening,
  'opening-order': invalidOpening,
  'opening-permissions': invalidOpening,
  'opening-date': invalidOpening,
  'opening-retry': { ...openingRetry, statuses: [503, 200], tokens: 45, answered: true },
  'opening-changed-retry': { ...openingRetry, statuses: [503], tokens: 0, blocked: 'opening' },
  history: singleRead,
  'snapshot-restart': { ...singleRead, ...snapshotRestart },
  'changed-reasoning': { ...invalidHistory, ...snapshotRestart },
  'exact-result': singleRead,
  'full-result': { ...singleRead, results: [padded] },
  'escaped-result': { ...singleRead, results: [raw.padEnd(32_000, '\u0001')] },
  'long-reads': { attempts: 4, permits: [1, 3, 5, 7], statuses: [200, 200, 200, 200], reads: 3,
    results: [raw + dense.slice(raw.length), lines, astral], tokens: 222, answered: true },
  'long-restart': { attempts: 3, permits: [1, 3, 5], statuses: [200, 200, 200], reads: 2,
    results: wide.slice(0, 2), tokens: 135, restart: true, gate: 3, answered: true },
  'lost-result': { attempts: 1, permits: [1], statuses: [200], results: [padded], restart: true, pendingRead: 'returned' },
  'long-rate-limit': { attempts: 2, permits: [1, 3], statuses: [200, 429], results: [astral] },
  'long-retry': { attempts: 3, permits: [1, 3, 4], statuses: [200, 503, 200],
    results: [astral], tokens: 90, restart: true, gate: 3, answered: true },
  'history-overflow': { attempts: 4, permits: [1, 3, 5, 7], statuses: [200, 200, 200], reads: 3,
    results: wide, tokens: 135, blocked: 'bytes' },
  'foreign-result': invalidHistory,
  'changed-result': invalidHistory,
  'changed-after-restart': { ...invalidHistory, restart: true, gate: 2 },
  'missing-result': invalidHistory,
  'duplicate-result': invalidHistory,
  'renamed-call': invalidHistory,
  'shortened-result': { ...invalidHistory, results: [padded] },
  'reordered-reads': { attempts: 3, permits: [1, 3, 5], statuses: [200, 200], reads: 2,
    blocked: 'history', tokens: 69 },
  'wrong-read': { attempts: 1, permits: [1], statuses: [200], reads: 0 },
  'changed-tool': { attempts: 2, permits: [1, 3], statuses: [200], blocked: 'settings' },
  'turn-limit': { attempts: 5, permits: [1, 3, 5, 7], statuses: [200, 200, 200, 200], tokens: 222,
    restart: true, gate: 5, reads: 4, refusedPermit: 9 },
  'output-limit': { attempts: 2, permits: [1, 3], statuses: [200, 200], tokens: 96, stop: { seq: 3, limit: 32, reasoning: 2 } },
  'stopped-write-fail': { attempts: 1, permits: [1], statuses: [200], tokens: 36, reads: 0,
    snapshot: true, stop: { seq: 1, limit: 16, reasoning: 16 }, loseWrite: 1 },
  oversized: { attempts: 2, permits: [1, 3], statuses: [200], blocked: 'bytes' },
  settings: { attempts: 2, permits: [1, 3], statuses: [200], blocked: 'settings' },
  'changed-retry': { attempts: 3, permits: [1, 3, 4], statuses: [200, 503], blocked: 'changed_retry' },
  'retry-reset': { attempts: 3, permits: [1, 3, 4], statuses: [200, 503, 200], tokens: 90,
    restart: true, gate: 3, answered: true },
  'retry-limit': { attempts: 4, permits: [1, 3, 4, 5], statuses: [200, 503, 503], restart: true, gate: 4,
    blocked: 'retry_limit' },
  'uncertain-retry': { ...lostReply, lostClaim: true, blocked: 'outcome' },
  stream: { ...gated, answered: true },
  'stream-loss': { ...gated, kill: true },
  drain: { ...gated, kill: true, end: 'stalled' },
  stall: { ...gated, end: 'stalled' },
  'stream-reset': { ...gated, restart: true, end: 'interrupted' },
  'write-fail': { ...gated, answered: true, loseWrite: 3 },
  'read-write-fail': { attempts: 2, permits: [1, 3], statuses: [200, 200], answered: true, loseWrite: 1 },
  'lost-claim': { attempts: 2, permits: [1, 3], statuses: [200, 200], restart: true, kill: true, lostClaim: true },
  'lost-read': { attempts: 1, permits: [1], statuses: [200], restart: true, pendingRead: 'requested' },
  restart: { attempts: 2, permits: [1, 3], statuses: [200, 200], restart: true, gate: 2, answered: true },
  baseline: singleRead,
  retry: { attempts: 3, permits: [1, 3, 4], statuses: [200, 503, 200], tokens: 90, answered: true },
  refused: { attempts: 2, permits: [1, 3], statuses: [200, 403] },
  revoked: { attempts: 3, permits: [1, 3], statuses: [200, 503], gate: 3 },
  'permit-replay': { attempts: 2, permits: [1, 3], statuses: [200, 200], restart: true, answered: true },
  loss: { attempts: 2, permits: [1, 3], statuses: [200, 200], kill: true },
  late: { attempts: 2, permits: [1, 3], statuses: [200, 200], kill: true },
  recorded: { attempts: 2, permits: [1, 3], statuses: [200, 200], kill: true, holdAnswer: true },
};

async function until(check, description, timeout = 35_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await pause(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

function watchContainers(submissionId) {
  const created = [];
  const destroyed = [];
  const events = spawn('docker', ['events', '--since', '5s', '--filter', 'type=container',
    '--filter', 'label=chickpea.private-turn=' + submissionId, '--format', '{{.Action}} {{.Actor.ID}}']);
  const closed = once(events, 'close');
  createInterface({ input: events.stdout }).on('line', (line) => {
    const [action, id] = line.split(' ');
    if (action === 'create') created.push(id);
    if (action === 'destroy') destroyed.push(id);
  });
  return {
    created,
    async loseWatcher() {
      assert.ok(events.kill('SIGKILL'));
      assert.deepEqual(await closed, [null, 'SIGKILL']);
    },
    assertState(expected) {
      assert.equal(created.length, 2);
      for (const id of created) assert.equal(docker('inspect', '-f', '{{.State.Status}}', id), expected);
    },
    async confirmRemoval() {
      await until(() => destroyed.length === 2, 'two Docker destroy events');
      assert.equal(created.length, 2);
      assert.deepEqual(destroyed.toSorted(), created.toSorted());
      for (const id of created) {
        const result = spawnSync('docker', ['container', 'inspect', id], { encoding: 'utf8', timeout: 5000 });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /No such (object|container)/i);
      }
      assert.deepEqual(containers(submissionId), []);
    },
    async close() {
      if (!events.killed) events.kill();
      await closed;
      const left = containers(submissionId);
      if (left.length) docker('rm', '-fv', ...left);
    },
  };
}

function service(mount, scenario, name, { handoff, site } = {}) {
  const expected = site
    ? { ...snapshotRestart, ...(site.crossed ? invalidHistory : singleRead), tokens: site.tokens }
    : cases[scenario];
  if (expected.results) {
    assert.equal(expected.results.length, expected.reads ?? 1);
    for (const text of expected.results) assert.equal(text.length, 32_000);
  }
  function readText(n) {
    if (site) return site.result;
    if (comparison) return comparison.result;
    if (expected.results) return expected.results[n - 1];
    if (scenario === 'exact-result') return exactText;
    if (scenario === 'foreign-result') return raw + '-new';
    if (scenario === 'reordered-reads') return raw + '-' + n;
    return raw;
  }
  function checkResults(body, count) {
    const results = body.input.filter((item) => item.type === 'function_call_output');
    assert.equal(results.length, count);
    for (const [i, result] of results.entries()) {
      assert.equal(result.call_id, 'call_read' + (i + 1));
      assert.ok(result.output === readText(i + 1), 'Changed read result ' + (i + 1));
    }
  }
  const args = comparison ? [mount, '--provider-check'] : [mount];
  const child = fork(new URL('./fixtures/coding-workers/managed-practice.mjs', import.meta.url), args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: '1' },
  });
  const exited = once(child, 'exit');
  const pending = new Map();
  const commands = [];
  const events = [];
  const debits = [];
  const credits = [];
  const rpc = [];
  const checks = [];
  const hits = [];
  const lookups = [];
  const forwards = [];
  const errors = [];
  const capture = (handler) => async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      errors.push(error);
      return new Response(null, { status: 500 });
    }
  };
  let parked = false;
  const resume = Promise.withResolvers();
  const eof = Promise.withResolvers();
  let job;
  let ledger;
  const replacement = scenario.startsWith('observer-') ? replacementObserver(root, scenario) : undefined;
  let removed = false;
  let buffered = false;
  const cancelled = [];
  const endings = [];
  let firstInput;
  function checkOpening(input) {
    const { instructions, message } = commands[0].turn;
    handoff?.checkOpening(input);
    assert.deepEqual(input.map(({ role }) => role), ['developer', 'developer', 'user', 'user']);
    assert.deepEqual(input[0].content, [{ type: 'input_text', text: instructions }]);
    assert.deepEqual(input[3].content, [{ type: 'input_text', text: message }]);
    assert.ok(input[1].content[0].text.includes('/tmp/home/.codex/skills/.system'));
    assert.ok(input[1].content[1].text.includes('read-only'));
    assert.ok(input[2].content[0].text.includes('<timezone>Etc/UTC</timezone>'));
    firstInput ??= structuredClone(input);
    assert.deepEqual(input, firstInput);
  }
  async function holdDelivery(result) {
    assert.equal(result.status, 200);
    const hit = hits[1];
    let received = Buffer.alloc(0);
    async function read() {
      for await (const chunk of result.body) {
        const waiting = received.length < hit.prefix.length;
        received = Buffer.concat([received, chunk]);
        if (waiting && received.length >= hit.prefix.length) {
          assert.ok(received.equals(hit.prefix), 'Completion escaped before EOF');
          events.push({ event: 'prefixBytes', value: received.length });
        }
      }
    }
    if (expected.delivery === 'interrupted') {
      await assert.rejects(read(), socketClosed);
      assert.ok(received.equals(hit.prefix), 'Unexpected bytes before the socket closed');
    } else {
      await read();
      assert.equal(createHash('sha256').update(received).digest('hex'), hit.digest);
      buffered = true;
      parked = true;
    }
    await resume.promise;
    return expected.delivery === 'deliver' ? new Response(received) : new Response(null, { status: 503 });
  }
  const relay = async ({ seq, body }) => {
    assert.equal(body.max_output_tokens, undefined);
    assert.ok(body.prompt_cache_key && body.client_metadata);
    if (seq <= 2) {
      checkOpening(body.input);
      const [instructions, policy, date, question] = body.input;
      const text = instructions.content[0];
      if (scenario === 'opening-question') question.content[0].text = question.content[0].text.trimEnd();
      if (scenario === 'opening-instructions') text.text = 'Changed. ' + text.text;
      if (scenario === 'opening-memory') text.text = text.text.replace('cut-off 137', 'cut-off 138');
      if (scenario === 'opening-missing-memory') text.text = text.text.replace(/<agent_memory>.*?<\/agent_memory>/s, '');
      if (scenario === 'opening-extra') body.input.push({ ...question, id: 'msg_' + crypto.randomUUID() });
      if (scenario === 'opening-order') body.input.splice(2, 2, question, date);
      if (scenario === 'opening-permissions') policy.content[1].text += ' ';
      if (scenario === 'opening-date') date.content[0].text = date.content[0].text.replace('Etc/UTC', 'Europe/London');
      if (scenario === 'opening-changed-retry' && seq === 2) question.content[0].text += ' ';
      if (expected.blocked === 'opening' && seq === expected.permits.at(-1)) assert.notDeepEqual(body.input, firstInput);
    }
    if (comparison) comparison.relay(body);
    else if (seq > 1) checkResults(body, commands.filter(({ kind }) => kind === 'result').length);
    if (seq === 3) {
      const call = body.input.at(-2);
      const result = body.input.at(-1);
      assert.equal(call.type, 'function_call');
      assert.equal(result.type, 'function_call_output');
      assert.equal(result.call_id, call.call_id);
      if (site) await site.followUp(result);
      if (expected.snapshot) {
        assert.deepEqual(body.input[4], history[0]);
        if (scenario === 'changed-reasoning') body.input[4].encrypted_content = 'b3RoZXI=';
      }
      if (scenario === 'shortened-result') {
        result.output = result.output.slice(0, 12_018);
        events.push({ event: 'injectedLength', value: result.output.length });
      }
      if (scenario === 'history') priorResult = { submission: job.submissionId, item: structuredClone(result) };
      if (scenario === 'foreign-result') {
        assert.notEqual(priorResult.submission, job.submissionId);
        assert.equal(priorResult.item.call_id, result.call_id);
        assert.notEqual(priorResult.item.output, result.output);
        body.input[body.input.length - 1] = priorResult.item;
      }
      if (scenario === 'changed-result' || scenario === 'changed-after-restart') result.output += ' ';
      if (scenario === 'missing-result') body.input.pop();
      if (scenario === 'duplicate-result') body.input.push(result);
      if (scenario === 'renamed-call') call.call_id = result.call_id = 'call_other';
    }
    if (scenario === 'reordered-reads' && seq === 5) {
      assert.deepEqual(body.input.slice(-4).map((item) => item.call_id), ['call_read1', 'call_read1', 'call_read2', 'call_read2']);
      body.input.push(...body.input.splice(-4, 2));
    }
    if (seq === 3 && scenario === 'oversized') body.input[0].content[0].text = '日'.repeat(90_000);
    if (seq === 3 && scenario === 'settings') body.tools.push({ type: 'web_search' });
    if (seq === 3 && scenario === 'changed-tool') {
      body.tools.find((tool) => tool.name === NATIVE_READ).parameters.required = [];
    }
    if (expected.stop?.seq === seq) body.max_output_tokens = expected.stop.limit;
    if (seq === 4 && scenario === 'changed-retry') body.max_output_tokens = 2048;
    const wire = JSON.stringify(body);
    if (expected.delivery && seq >= 3) {
      events.push({ event: 'followUpInput', value: createHash('sha256').update(JSON.stringify(body.input)).digest('hex') });
    }
    events.push({ event: 'requestBytes', value: Buffer.byteLength(wire) });
    const forwarded = runtime.fetch(name, 'https://practice.invalid/model', {
      method: 'POST', body: wire,
      headers: { 'x-practice-job': JSON.stringify(job), 'x-practice-seq': String(seq) },
    });
    let result;
    if (expected.lostClaim && seq === 3) {
      await assert.rejects(forwarded, cold ? socketClosed : /Restart managed coordinator/);
      if (expected.kill) return;
      await resume.promise;
      result = new Response(null, { status: 503 });
    } else result = await forwarded;
    if (expected.blocked && seq === expected.permits.at(-1)) {
      assert.equal(result.status, expected.blocked === 'bytes' ? 413 : 403);
      if (expected.blocked === 'bytes') assert.ok(Buffer.byteLength(wire) > 256 * 1024);
    }
    if (seq === 3 && expected.delivery) result = await holdDelivery(result);
    if (seq === 3 && expected.holdAnswer) {
      await result.arrayBuffer();
      buffered = true;
      await resume.promise;
      return;
    }
    const reader = result.body?.getReader();
    const cancel = () => {
      cancelled.push(seq);
      void reader?.cancel().catch((error) => errors.push(error));
    };
    const send = (frame) => new Promise((resolve, reject) => {
      child.send({ response: { seq, ...frame } }, (error) => error ? reject(error) : resolve());
    });
    if (!child.connected) return cancel();
    child.once('disconnect', cancel);
    const received = createHash('sha256');
    const end = (kind) => {
      endings.push({ seq, kind, digest: received.digest('hex') });
      return send(kind === 'error' ? { error: true } : { done: true });
    };
    try {
      if (expected.delivery) events.push({ event: 'relay', value: [job.generation, seq, result.status] });
      await send({ httpStatus: result.status });
      while (reader && child.connected) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (seq !== 3 || !expected.end || !child.connected) throw error;
          await end('error');
          return;
        }
        const { done, value } = chunk;
        if (done) break;
        received.update(value);
        await send({ chunk: Buffer.from(value).toString('base64') });
      }
      if (child.connected) await end('eof');
    } finally {
      child.off('disconnect', cancel);
    }
  };
  child.on('message', ({ id, reply, event, value, model }) => {
    if (model) return forwards.push(relay(model).catch((error) => errors.push(error)));
    if (event) events.push({ event, value });
    else pending.get(id)?.(reply);
  });
  child.on('exit', () => {
    for (const finish of pending.values()) finish(undefined);
  });
  const worker = async (request) => {
    const message = await request.json();
    const { command } = message;
    if (!job) {
      assert.equal(command.kind, 'start');
      job = message.job;
      ledger = watchContainers(job.submissionId);
    }
    if (cleanup && job.generation === 2) {
      assert.equal(child.connected, false);
      assert.ok(command.kind === 'attach' || command.kind === 'stop');
    } else if (command.kind === 'attach') {
      assert.ok(expected.restart);
      assert.deepEqual(message.job, { ...job, generation: 2 });
      // The host can outlive Codex after a completed answer or a broken response stream.
      if (cold && !expected.stream) ledger.assertState(expected.afterAnswer ? 'exited' : 'running');
      job = message.job;
    }
    assert.deepEqual(message.job, job);
    if (command.kind === 'permit' && command.seq === 1) debits.push(job.submissionId);
    const id = commands.push(command);
    if (scenario === 'lost-result' && command.kind === 'result') {
      assert.equal(message.job.generation, 1);
      assert.ok(command.output === padded);
      parked = true;
      await resume.promise;
      return new Response(null, { status: 503 });
    }
    if (scenario === 'permit-replay' && command.kind === 'permit' && command.seq === 3 && !parked) {
      parked = true;
      await resume.promise;
      return new Response(null, { status: 503 });
    }
    const reply = child.connected ? await new Promise((resolve) => {
      const timer = setTimeout(() => finish(undefined), 6000);
      function finish(value) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      }
      pending.set(id, finish);
      child.send({ id, message }, (error) => { if (error) finish(undefined); });
    }) : undefined;
    const gate = expected.gate;
    if (reply?.progress.kind === 'attached') events.push({ event: 'attached', value: message.job.generation });
    if (scenario === 'ready-cancel' && command.kind === 'erase' && !seen('lostErase').length) {
      assert.equal(reply?.progress.kind, 'erased');
      events.push({ event: 'lostErase', value: message.job.submissionId });
      return new Response(null, { status: 503 });
    }
    if (scenario === 'answer-early' && reply?.progress.kind === 'read') {
      events.push({ event: 'earlyAnswer', value: reply.progress.seq });
      reply.progress = { kind: 'answer', text: shipping };
    } else if ((scenario.startsWith('answer-') || scenario.startsWith('ready-')) && reply?.progress.kind === 'answer') {
      assert.equal(reply.progress.text, expected.multipart ? answerParts.join('') : shipping);
      events.push({ event: 'answer', value: message.job.generation });
      if (expected.afterAnswer && message.job.generation === 1) {
        parked = true;
        await resume.promise;
        return new Response(null, { status: 503 });
      }
      if (scenario === 'answer-changed') reply.progress.text = 'Wednesday.';
      if (scenario === 'answer-changed-restart') reply.progress.text = reply.progress.text.trimEnd();
      if (scenario === 'answer-missing') reply.progress = { kind: 'stopped' };
    }
    if (expected.pendingRead && reply?.progress.kind === 'read') {
      events.push({ event: 'pendingRead', value: [message.job.generation, reply.progress.seq] });
    }
    if (scenario === 'wrong-read' && reply?.progress.kind === 'read') {
      assert.equal(reply.progress.callId, 'call_read1');
      reply.progress.args.order = '43';
      events.push({ event: 'changedRead' });
    }
    if (!parked && gate && reply?.progress.kind === 'model' && seen('attempt').length === gate) {
      parked = true;
      await resume.promise;
    }
    return reply ? Response.json(reply) : new Response(null, { status: 503 });
  };
  const provider = async (request) => {
    const id = request.headers.get('x-request-id');
    if (!comparison && request.url === 'https://provider.invalid/receipt') {
      assert.equal(request.method, 'GET');
      const hit = hits.find((item) => item.id === id);
      assert.ok(hit);
      lookups.push(id);
      return hit.receipt ? new Response(hit.receipt, { headers: { 'content-type': 'text/event-stream' } })
        : new Response(null, { status: 404 });
    }
    assert.equal(request.url, 'https://provider.invalid/v1/responses');
    assert.equal(request.method, 'POST');
    assert.ok(id && !hits.some((hit) => hit.id === id));
    const bytes = await request.arrayBuffer();
    assert.ok(bytes.byteLength <= 256 * 1024);
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (site) site.checkProvider(body);
    const n = hits.length + 1;
    assert.equal(body.model, 'gpt-5.4');
    const stopped = expected.stop && expected.stop.seq === expected.permits[n - 1];
    assert.equal(body.max_output_tokens, comparison?.limit ?? (stopped ? expected.stop.limit : 4096));
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.tool_choice, 'auto');
    assert.deepEqual(body.reasoning, { effort: 'medium', summary: 'auto' });
    assert.deepEqual(body.tools.map((tool) => [tool.type, tool.name]), [['function', NATIVE_READ]]);
    assert.ok(!('prompt_cache_key' in body) && !('client_metadata' in body));
    if (comparison) return comparison.provider(id, bytes);
    const isOpening = n === 1 || expected.permits[n - 1] === 2;
    if (isOpening) {
      checkOpening(body.input);
      events.push({ event: 'opening', value: createHash('sha256').update(new Uint8Array(bytes)).digest('hex') });
    } else {
      assert.deepEqual(body.input.slice(0, 4), firstInput);
      checkResults(body, Math.min(n - 1, expected.reads ?? 1));
      if (expected.snapshot) assert.deepEqual(body.input[4], history[0]);
      if (scenario === 'history') {
        assert.equal(body.input.find((item) => item.type === 'function_call')?.status, 'completed');
        assert.equal(body.input.find((item) => item.type === 'reasoning')?.encrypted_content, history[0].encrypted_content);
        assert.deepEqual(body.input.find((item) => item.role === 'assistant'), history[1]);
      }
      events.push({ event: 'followUp', value: createHash('sha256').update(new Uint8Array(bytes)).digest('hex') });
    }
    const status = expected.statuses[n - 1];
    assert.ok(status, 'Unexpected provider request');
    const hit = { id, status, bytes: bytes.byteLength, limit: body.max_output_tokens };
    hits.push(hit);
    if (status !== 200) return new Response(null, { status });
    if (n === 2 && ['loss', 'late'].includes(scenario)) await resume.promise;
    const item = n === 1 || n <= (expected.reads ?? 1)
      ? { type: 'function_call', name: NATIVE_READ, id: 'fc_read' + n, call_id: 'call_read' + n,
        arguments: JSON.stringify({ order: String(41 + n) }) }
      : { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
        content: (expected.multipart ? answerParts : [site?.reply ?? shipping]).map((text) => ({ type: 'output_text', text })) };
    const streaming = n === 2 && expected.stream;
    const response = { id: 'resp_' + n, model: streaming || expected.snapshot ? snapshot : body.model };
    const earlier = [];
    if (n === 1 && scenario === 'history') earlier.push(...history);
    if (n === 1 && expected.snapshot) earlier.push(snapshotReasoning);
    if (earlier.length) item.status = 'completed';
    if (expected.snapshot && item.type === 'message') {
      item.status = 'completed';
      item.content[0].annotations = [];
      item.content[0].logprobs = [];
    }
    const data = (type, fields) => 'data: ' + JSON.stringify({ type, ...fields }) + '\n\n';
    let wire = data('response.created', { response: { ...response, status: 'in_progress' } });
    if (scenario !== 'loss' || n === 1) {
      const input = n * (site?.inputTokens ?? 20);
      const usage = { input_tokens: input, output_tokens: n + 3, total_tokens: input + n + 3,
        input_tokens_details: { cached_tokens: n * 2 }, output_tokens_details: { reasoning_tokens: n } };
      if (stopped) {
        usage.output_tokens = body.max_output_tokens;
        usage.output_tokens_details.reasoning_tokens = expected.stop.reasoning;
        usage.total_tokens = usage.input_tokens + usage.output_tokens;
        hit.tokens = usage.total_tokens;
        wire += data('response.incomplete', { response: { ...response, output: earlier, status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' }, usage } });
        return new Response(wire, { headers: { 'content-type': 'text/event-stream' } });
      }
      const complete = () => {
        const reported = scenario === 'answer-no-usage' && n === 2 ? undefined : usage;
        hit.tokens = reported?.total_tokens;
        hit.receipt = data('response.completed', { response: { ...response, status: 'completed', usage } });
        const output = [...earlier, item];
        if (scenario === 'answer-duplicate' && n === 2) output.push({ ...item, id: 'msg_again' });
        if (scenario === 'answer-conflict' && n === 2) {
          output[0] = { ...item, content: [{ type: 'output_text', text: 'Wednesday.' }] };
        }
        const done = data('response.output_item.done', { item, output_index: earlier.length });
        if (expected.delivery && n === 2) hit.prefix = Buffer.from(wire + done);
        return done + data('response.completed', { response: { ...response, status: 'completed', output, usage: reported } });
      };
      if (streaming) {
        const part = { item_id: item.id, output_index: 0, content_index: 0 };
        const delta = (text) => data('response.output_text.delta', { ...part, delta: text });
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const early = encoder.encode(wire +
              data('response.output_item.added', { item: { ...item, content: [] }, output_index: 0 }) +
              data('response.content_part.added', { ...part, part: { type: 'output_text', text: '' } }) +
              delta(prefix));
            hit.early = createHash('sha256').update(early).digest('hex');
            controller.enqueue(early);
            parked = true;
            resume.promise.then(() => {
              if (expected.end || hit.cancelled) return;
              controller.enqueue(encoder.encode(delta(shipping.slice(prefix.length)) +
                data('response.output_text.done', { ...part, text: shipping }) +
                data('response.content_part.done', { ...part, part: item.content[0] }) + complete()));
              controller.close();
            }).catch((error) => errors.push(error));
          },
          cancel() { hit.cancelled = true; },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      for (const [output_index, entry] of earlier.entries()) {
        wire += data('response.output_item.added', { item: entry, output_index });
        wire += data('response.output_item.done', { item: entry, output_index });
      }
      wire += data('response.output_item.added', { item, output_index: earlier.length });
      wire += complete();
    }
    if (expected.lostClaim && n === 2) {
      parked = true;
      await resume.promise;
    }
    const headers = { 'content-type': 'text/event-stream' };
    if (expected.delivery && n === 2) {
      headers['x-fixture-delay-eof'] = '1';
      hit.responseBytes = Buffer.byteLength(wire);
      hit.digest = createHash('sha256').update(wire).digest('hex');
    }
    return new Response(wire, { headers });
  };
  const observer = async (request) => {
    const { pathname } = new URL(request.url);
    const body = await request.json();
    if (pathname === '/eof') {
      assert.deepEqual(body, { requestId: hits[1].id, bytes: hits[1].responseBytes });
      events.push({ event: 'eof', value: body.requestId });
      if (expected.delivery === 'interrupted') parked = true;
      await eof.promise;
      return Response.json(true);
    }
    if (pathname === '/alarm') {
      assert.equal(body.installationId, 'inst_' + scenario);
      events.push({ event: 'alarm', value: body.pending });
      return Response.json(true);
    }
    if (pathname === '/credit') {
      assert.deepEqual(debits, [body.submissionId]);
      credits.push(body);
      return Response.json(true);
    }
    assert.equal(pathname, '/removed');
    assert.deepEqual(body, job);
    const confirmed = replacement ? replacement.removed(body) : removed;
    checks.push(confirmed);
    if (confirmed === undefined) return new Response(null, { status: 503 });
    return Response.json(confirmed);
  };
  const orders = async (request) => {
    assert.equal(request.url, site?.url ?? MCP_URL);
    assert.equal(request.method, 'POST');
    const { id, method, params } = await request.json();
    rpc.push(method);
    const reply = (result) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'orders', version: '1' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return reply({ tools: Object.values(MCP_TOOLS).map((name) => ({
      name, inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    })) });
    assert.equal(method, 'tools/call');
    assert.equal(params.name, MCP_TOOLS.read);
    const read = rpc.filter((method) => method === 'tools/call').length;
    assert.deepEqual(params.arguments, { order: String(41 + read) });
    if (scenario === 'lost-read') {
      parked = true;
      await resume.promise;
    }
    return reply({ content: [{ type: 'text', text: readText(read) }] });
  };
  const seen = (kind) => events.filter(({ event }) => event === kind).map(({ value }) => value);
  return {
    expected, handoff, site, replacement,
    worker: capture(worker), observer: capture(observer), orders: capture(orders), provider: capture(provider),
    flue: handoff && capture(handoff.receive),
    commands, debits, credits, rpc, checks, seen, hits, lookups, cancelled, endings,
    get buffered() { return buffered; },
    finishResponse: eof.resolve,
    async release() {
      resume.resolve();
      await Promise.all(forwards);
      this.assertHealthy();
    },
    assertHealthy() { if (errors.length) throw errors[0]; },
    async whileParked(action) {
      await until(() => {
        this.assertHealthy();
        return parked;
      }, 'a pending read, model permit or response');
      await action();
      resume.resolve();
    },
    get job() { return job; },
    expectReplacement() { job = { ...job, generation: 2 }; },
    get ledger() { return ledger; },
    async loseWorker() {
      child.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      const previous = checks.length;
      docker('kill', ...ledger.created);
      await until(() => checks.slice(previous).includes(false), 'the coordinator to check for removal');
    },
    async remove() {
      docker('rm', '-v', ...ledger.created);
      await ledger.confirmRemoval();
      removed = true;
    },
    async close() {
      eof.resolve();
      resume.resolve();
      if (child.connected) child.kill();
      await exited;
      await ledger?.close();
    },
  };
}

const result = await build({
  entryPoints: ['tests/fixtures/test-run/managed-worker.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2024',
  conditions: ['workerd', 'worker', 'browser'], external: ['cloudflare:*', 'node:*'],
  alias: Object.fromEntries(builtinModules.filter((name) => !name.startsWith('node:')).map((name) => [name, 'node:' + name])),
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("/worker.mjs");' },
});
let current;
const root = mkdtempSync('/tmp/chickpea-managed-');
const runtime = managedRuntime({
  name: 'managed-practice', cf: false,
  modules: true, script: result.outputFiles[0].text,
  compatibilityDate: readFileSync('wrangler.jsonc', 'utf8').match(/"compatibility_date"\s*:\s*"([^"]+)"/)[1],
  compatibilityFlags: ['nodejs_compat'],
  bindings: { CHICKPEA_TENANCY: 'installation', USAGE_ESTIMATES: '0' },
  durableObjects: {
    STATE: { className: 'ManagedPractice', useSQLite: true },
    TAG_STATE: { className: 'AccountsWithoutAlarms', useSQLite: true },
  },
  serviceBindings: {
    WORKER: (request) => current.worker(request), OBSERVER: (request) => current.observer(request),
    PROVIDER: (request) => current.provider(request),
    ...(withHandoff ? { FLUE: (request) => current.flue(request) } : {}),
    ...(unattended || cleanup ? { ALARM: (request) => current.observer(request) } : {}),
  },
  outboundService: (request) => current.orders(request),
}, cold ? root + '/state' : undefined);

async function observeWake(name, scenario, service, call) {
  const { seen, commands } = service;
  const disarmed = scenario === 'answer-no-alarm';
  const overdue = scenario === 'answer-overdue';
  const due = await call('alarm');
  assert.ok(due > Date.now() && due < service.job.expiresAt);
  if (disarmed) assert.equal(await call('disarm'), null);
  const alarms = seen('alarm').length;
  const requests = runtime.requests;
  await runtime.replace(name, async () => {
    await service.release();
    assert.ok(Date.now() < due);
    if (overdue) {
      await pause(due - Date.now() + 1000);
      assert.ok(Date.now() >= due);
    }
  });
  const restartedLate = Date.now() >= due;
  assert.equal(restartedLate, overdue);
  if (disarmed) {
    await pause(due - Date.now() + 2000);
    service.assertHealthy();
    assert.equal(seen('alarm').length, alarms);
  } else {
    // The constructor can reattach before the alarm handler starts. Wait for committed cleanup.
    await until(() => {
      service.assertHealthy();
      return seen('alarm').slice(alarms).includes(false);
    }, 'an alarm pass with no pending cleanup');
    await service.ledger.confirmRemoval();
  }
  const observed = {
    restartedLate, alarmPasses: seen('alarm').length - alarms, requests: runtime.requests - requests,
    attaches: commands.filter((command) => command.kind === 'attach').length, erases: seen('erase').length,
  };
  assert.equal(observed.requests, 0);
  assert.equal(observed.attaches, disarmed ? 0 : 1);
  assert.equal(observed.erases, disarmed ? 0 : 1);
  assert.deepEqual(seen('answer'), disarmed ? [1] : [1, 2]);
  return observed;
}

async function restartWithoutHost(name, scenario, service, call, held) {
  const { checks, commands, credits, ledger, seen, job } = service;
  const expired = scenario === 'host-expired';
  const cancelled = scenario === 'host-cancelled';
  ledger.assertState('exited');
  const missing = checks.length;
  const afterLoss = commands.length;
  await runtime.replace(name, async () => {
    // A past-due alarm can contact the supervisor before the replacement has finished booting.
    service.expectReplacement();
    if (expired) await pause(Math.max(0, job.expiresAt - Date.now() + 100));
  });
  assert.equal(Date.now() >= job.expiresAt, expired);
  await call('status');
  const retries = () => commands.slice(afterLoss).filter(({ kind }) => kind === 'attach').length;
  await until(() => {
    service.assertHealthy();
    return expired ? commands.slice(afterLoss).some(({ kind }) => kind === 'stop')
      : retries() >= 2 && checks.length >= missing + 2;
  }, 'the replacement to contact the unavailable worker');
  if (!expired) assert.deepEqual(await call('pass'), held);
  if (!expired && !cancelled) {
    const alarms = seen('alarm').length;
    await until(() => seen('alarm').length > alarms, 'a scheduled pass during host loss');
    assert.equal(seen('alarm').at(-1), true);
    assert.deepEqual(await call('status'), held);
    assert.deepEqual(credits, []);
  } else {
    const pending = await call(cancelled ? 'cancel' : 'pass');
    assert.equal(pending.failure, cancelled ? 'cancelled' : 'deadline');
    assert.equal(pending.erasedAt, null);
    assert.deepEqual(pending.jobs, [{ ...held.jobs[0], state: 'stopping' }]);
    for (const key of ['routes', 'links', 'reads', 'attempts']) assert.deepEqual(pending[key], held[key]);
    assert.deepEqual(credits, cancelled ? [] : [{ submissionId: job.submissionId, reason: 'timeout' }]);
    const before = commands.length;
    await runtime.replace(name);
    assert.deepEqual(await call('status'), pending);
    assert.ok(commands.length > before && commands.slice(before).every(({ kind }) => kind === 'stop'));
  }
  service.assertHealthy();
  ledger.assertState('exited');
  assert.ok(checks.length > missing && checks.slice(missing).every((removed) => !removed));
  assert.deepEqual(seen('attached'), []);
  return { failedAttaches: retries(), removalChecks: checks.length - missing, expired, cancelled };
}

async function exercise(name, scenario, service) {
  const { expected, handoff, site } = service;
  const installationId = 'inst_' + scenario;
  const initialBoots = runtime.boots;
  let question;
  const call = async (path, { seq = '', turn = question } = {}) => {
    const url = 'https://practice.invalid/' + path + '?id=' + (turn?.run.testRunId ?? '') + '&seq=' + seq;
    const response = await runtime.fetch(name, url,
      path === 'start' || path === 'pi' ? { method: 'POST', body: JSON.stringify(turn) } : {});
    if (handoff) service.assertHealthy();
    const body = await response.text();
    assert.ok(response.ok, body);
    return JSON.parse(body);
  };
  const restart = async (settled) => {
    if (site) await site.restart(settled);
    else if (cold) await runtime.replace(name);
    else await assert.rejects(call('restart'), /Restart managed coordinator/);
    return call('status');
  };
  const setup = site?.setup ?? await call('setup');
  assert.equal(setup.runtime, 'Cloudflare-Workers');
  assert.equal(setup.installationId, installationId);
  question = setup.question;
  if (handoff) await handoff.first(setup, call, (whileStopped) => runtime.replace(name, whileStopped));
  if (expected.loseWrite) await call('lose-write', { seq: expected.loseWrite });
  const admitted = await call('start');
  assert.equal(admitted.kind, 'admitted');
  if (site || handoff?.independent) {
    assert.equal(admitted.run.practiceId, question.run.newPracticeId);
    assert.equal(admitted.run.turn, 1);
  } else if (handoff) {
    assert.equal(admitted.run.turn, 2);
    assert.equal(admitted.run.practiceId, question.run.practiceId);
  }
  const reads = expected.reads ?? 1;
  const { seen, commands, credits, rpc, hits } = service;
  const sent = (kind) => commands.filter((command) => command.kind === kind);
  const ready = scenario.startsWith('ready-');
  const cancelled = scenario === 'ready-cancel' || scenario === 'host-cancelled';
  const expired = scenario === 'host-expired';
  const beforeEof = expected.delivery === 'interrupted';
  const savedDelivery = expected.delivery && !beforeEof;
  let unusedRequestId;
  let beforeStatus;
  let beforeRemoval;
  let recoveredAttempts;
  if (ready) {
    const saved = await until(async () => {
      service.assertHealthy();
      const state = await call('status');
      return state.jobs[0]?.state === 'ready' && state;
    }, 'a rendered answer before settlement');
    assert.equal(saved.status, 'running');
    assert.equal(saved.jobs[0].proof, 'ready');
    assert.equal(saved.result?.reply, undefined);
    assert.deepEqual(seen('answer'), [1]);
    assert.deepEqual(saved.attempts.map((a) => a.outcome), ['recorded', expected.loseWrite ? 'unresolved' : 'recorded']);
    assert.deepEqual(credits, []);
    if (handoff) assert.equal((await call('pi', { turn: setup.last })).kind, 'in_progress');
    const before = commands.length;
    if (scenario === 'ready-changed') assert.equal(await call('change-answer'), 1);
    if (scenario === 'ready-memory') assert.equal(await call('change-memory'), true);
    if (scenario === 'ready-revoked') assert.equal(await call('disable'), false);
    if (cancelled) {
      const stopped = await call('cancel');
      assert.equal(stopped.failure, 'cancelled');
      assert.equal(stopped.erasedAt, null);
      assert.equal(stopped.jobs[0].state, 'stopped');
      assert.deepEqual(seen('lostErase'), [saved.submissionId]);
    }
    const recovered = await restart();
    assert.ok(recovered.erasedAt);
    if (expected.loseWrite) {
      const pending = saved.attempts[1];
      const repaired = recovered.attempts[1];
      assert.equal(pending.pending, true);
      assert.equal(repaired.pending, false);
      assert.equal(repaired.receipt.requestId, pending.requestId);
      assert.equal(repaired.receipt.finishedAt, pending.finishedAt);
      assert.deepEqual(recovered.attempts[0], saved.attempts[0]);
    } else assert.deepEqual(recovered.attempts, saved.attempts);
    assert.deepEqual(commands.slice(before).map((command) => command.kind), cancelled ? ['erase', 'erase'] : ['erase']);
  }
  if (expected.stream) {
    await until(() => {
      service.assertHealthy();
      assert.ok(!service.endings.some(({ seq }) => seq === 3), 'Stream ended before Codex reported a text delta');
      return seen('delta').join('') === prefix;
    }, 'partial text from the Codex app-server');
    assert.equal(hits[1].tokens, undefined);
    const partial = await call('status');
    assert.equal(partial.status, 'running');
    assert.equal(partial.attempts[1].status, 200);
    assert.equal(partial.attempts[1].endedAs, null);
    assert.equal(partial.attempts[1].receipt, undefined);
    if (expected.answered) await service.release();
  }
  if (scenario === 'revoked') {
    await service.whileParked(async () => assert.equal(await call('disable'), false));
  }
  if (expected.delivery) {
    await until(() => {
      service.assertHealthy();
      return seen('eof').length && seen('prefixBytes').length;
    }, 'the proxy reading past response.completed');
    const pending = await call('status');
    const attempt = pending.attempts[1];
    assert.deepEqual(seen('eof'), [attempt.requestId]);
    assert.equal(hits[1].tokens, 45);
    assert.equal(attempt.status, 200);
    assert.equal(attempt.endedAs, null);
    assert.equal(attempt.pending, false);
    assert.equal(attempt.receipt, undefined);
    assert.equal(pending.jobs[0].proof, 'returned');
    if (!beforeEof) service.finishResponse();
  }
  if (expected.restart) {
    await service.whileParked(async () => {
      const before = await call('status');
      assert.equal(before.reads.length, expected.gate === 1 ? 0 : reads);
      if (expected.afterAnswer || savedDelivery) {
        assert.equal(before.jobs[0].proof, 'answer');
        assert.equal(before.jobs[0].state, 'running');
        assert.deepEqual(before.attempts.map((row) => row.outcome), ['recorded', 'recorded']);
        assert.ok(!JSON.stringify(before).includes('Café'));
      } else if (scenario.startsWith('opening-')) {
        assert.equal(before.jobs[0].proof, 'opening');
        assert.deepEqual(before.attempts.map((a) => a.status), expected.gate === 1 ? [] : [503]);
      } else if (expected.pendingRead) {
        assert.equal(before.jobs[0].proof, expected.pendingRead);
        assert.deepEqual(before.reads, [{ seq: 2 }]);
        assert.deepEqual(seen('pendingRead'), [[1, 2]]);
        assert.equal(rpc.filter((method) => method === 'tools/call').length, 1);
      } else if (cold || comparison || expected.snapshot || expected.results || ['restart', 'changed-after-restart'].includes(scenario)) {
        assert.equal(before.jobs[0].proof, 'returned');
      }
      if (comparison) assert.deepEqual(before.attempts.map((a) => a.outcome), ['recorded']);
      if (expected.lostClaim) {
        assert.equal(before.attempts[1].outcome, 'unresolved');
        assert.equal(before.attempts[1].requestId, hits[1].id);
        assert.ok(before.attempts[1].claimedAt);
        assert.equal(before.attempts[1].status, null);
        assert.equal(before.attempts[1].endedAs, null);
        assert.equal(hits[1].tokens, 45);
      }
      if (scenario === 'retry-limit') {
        assert.deepEqual(before.attempts.map((a) => a.status), [200, 503, 503]);
        assert.equal(before.attempts[2].retryOf, 3);
      }
      if (scenario === 'permit-replay') {
        assert.equal(before.attempts[1].outcome, 'permitted');
        assert.equal(before.attempts[1].claimedAt, null);
        assert.equal(hits.length, 1);
        unusedRequestId = before.attempts[1].requestId;
      }
      if (cold) {
        const prior = before.attempts;
        if (expected.delivery) {
          assert.equal(service.buffered, !!savedDelivery);
          assert.deepEqual(seen('relay'), [[1, 1, 200]]);
          assert.equal(seen('usage').at(-1)?.totalTokens, 24);
          assert.equal(before.result?.reply, undefined);
          assert.equal(prior[1].receipt?.requestId, savedDelivery ? hits[1].id : undefined);
        }
        if (expected.afterAnswer) {
          assert.equal(seen('exit').length, 1);
          assert.equal(sent('erase').length, 0);
        }
        if (expected.stream) service.ledger.assertState('running');
        assert.equal(prior[0].outcome, 'recorded');
        if (scenario === 'retry-reset') {
          assert.equal(prior[1].status, 503);
          assert.equal(prior[1].endedAs, 'refused');
        }
        assert.deepEqual(sent('permit').map((c) => c.seq), expected.snapshot || expected.pendingRead ? [1] : [1, 3]);
        assert.equal(sent('result').length, expected.pendingRead === 'requested' ? 0 : 1);
        assert.deepEqual(prior.filter((a) => a.claimedAt).map((a) => a.requestId), hits.map((hit) => hit.id));
      }
      if (handoff?.independent) await handoff.overlap(setup, call, before);
      if (unattended) beforeStatus = await observeWake(name, scenario, service, call);
      const resumed = unattended ? await call('status') : await restart();
      if (beforeEof) service.finishResponse();
      if (beforeStatus?.erases) assert.ok(resumed.erasedAt);
      if (cold) {
        assert.deepEqual(resumed.attempts[0], before.attempts[0]);
        if (scenario === 'retry-reset' || expected.afterAnswer || savedDelivery) {
          assert.deepEqual(resumed.attempts[1], before.attempts[1]);
        }
        if (expected.lostClaim || expected.stream || beforeEof) {
          const unresolved = resumed.attempts[1];
          assert.equal(unresolved.requestId, before.attempts[1].requestId);
          assert.equal(unresolved.claimedAt, before.attempts[1].claimedAt);
          assert.equal(unresolved.status, expected.lostClaim ? null : 200);
          assert.equal(unresolved.endedAs, 'interrupted');
          assert.equal(unresolved.receipt, undefined);
        }
      }
      await until(() => {
        service.assertHealthy();
        return seen('attached').length;
      }, 'a replacement coordinator');
      if (expected.delivery) {
        assert.deepEqual(seen('attached'), [2]);
        assert.deepEqual(seen('relay'), [[1, 1, 200]]);
        assert.equal(resumed.jobs[0].proof, before.jobs[0].proof);
        recoveredAttempts = resumed.attempts;
      }
    });
  }
  if (comparison) return comparison.check({ service, call, admitted, until });
  if (expected.kill) {
    await until(() => seen('followUp').length && service.ledger.created.length === 2 &&
      (!expected.holdAnswer || service.buffered), 'read output at the provider');
    const { job, ledger } = service;
    const live = await call('status');
    assert.equal(live.status, 'running');
    assert.deepEqual(live.routes, [{ kind: 'managed', ...engine, hostId: job.hostId }]);
    assert.deepEqual(live.jobs, [{
      state: 'running', submissionId: job.submissionId, expiresAt: job.expiresAt,
      proof: expected.holdAnswer ? 'answer' : 'returned',
    }]);
    assert.equal(live.reads.length, 1);
    assert.equal(sent('result').length, 1);
    assert.equal(sent('permit').length, 2);
    assert.equal(live.attempts[1].requestId, hits[1].id);
    assert.ok(live.attempts[1].claimedAt);
    assert.equal(live.attempts[1].receipt?.providerResponseId, expected.holdAnswer ? 'resp_2' : undefined);
    ledger.assertState('running');
    if (service.replacement) {
      service.replacement.record(job, ledger.created);
      await ledger.loseWatcher();
    }
    await service.loseWorker();
    service.assertHealthy();
    if (expected.stream) assert.deepEqual(service.cancelled, [3]);
    const held = await call('pass');
    assert.equal(held.status, 'running');
    assert.equal(held.erasedAt, null);
    assert.deepEqual(held.jobs, live.jobs);
    assert.deepEqual(credits, []);
    const afterReceipt = scenario === 'observer-receipt' ? async () => {
      await runtime.replace(name, async () => service.expectReplacement());
      assert.deepEqual(await call('status'), held);
    } : undefined;
    if (cleanup && !afterReceipt) beforeRemoval = await restartWithoutHost(name, scenario, service, call, held);
    if (service.replacement) await service.replacement.remove(service, held, call, until, afterReceipt);
    else await service.remove();
  }
  if (handoff?.independent) {
    await until(async () => {
      service.assertHealthy();
      return (await call('status')).jobs[0]?.state === 'ready';
    }, 'the independent Codex answer before polling both turns');
  }
  const erased = await until(async () => {
    service.assertHealthy();
    const snapshot = await call(scenario === 'baseline' ? 'status' : 'pass');
    return snapshot.erasedAt && snapshot;
  }, 'managed settlement');
  if (expected.kill) {
    assert.equal(erased.attempts[1].receipt?.providerResponseId, expected.holdAnswer ? 'resp_2' : undefined);
    assert.notEqual(erased.measurements[0].estimateCompleteness, 'complete');
  }
  await service.release();
  if (scenario === 'drain') {
    await until(async () => (await call('status')).attempts[1].endedAs, 'the detached reader to time out');
  }
  if (scenario === 'late' || scenario === 'stream-loss') {
    await until(async () => (await call('status')).attempts[1].receipt, 'the remaining usage after worker loss');
  }
  if (handoff?.independent) await handoff.afterCodex(setup, call, erased);
  const repairAfterErase = !!expected.loseWrite && !ready;
  const finished = repairAfterErase ? await restart() : await call('status');
  if (repairAfterErase) {
    const pending = erased.attempts.find((item) => item.seq === expected.loseWrite);
    assert.ok(pending.pending);
    assert.equal(pending.endedAs, expected.stop?.seq === pending.seq ? 'incomplete' : 'completed');
    assert.equal(pending.receipt, undefined);
    const saved = finished.attempts.find((item) => item.seq === expected.loseWrite);
    assert.equal(saved.receipt.requestId, pending.requestId);
    assert.equal(saved.receipt.finishedAt, pending.finishedAt);
    assert.deepEqual(finished, {
      ...erased,
      attempts: erased.attempts.map((item) => item === pending
        ? { ...item, pending: false, outcome: 'recorded', receipt: saved.receipt } : item),
    });
  }
  assert.deepEqual(finished.measurements, erased.measurements);
  assert.equal(finished.erasedAt, erased.erasedAt);
  const reopened = cold || repairAfterErase ? await restart(finished) : finished;
  // The fixture's authority observer is in memory. Check its original verdict separately below.
  if (cold || repairAfterErase) assert.deepEqual(reopened, { ...finished, denied: false });
  const replay = await call('start');
  assert.equal(replay.kind, 'replayed');
  assert.equal(replay.run.runToken, admitted.run.runToken);
  assert.equal(replay.run.practiceId, admitted.run.practiceId);
  assert.deepEqual(replay.run.result, finished.result);
  assert.deepEqual(await call('pass'), reopened);
  const { job } = service;
  const { answered = false } = expected;
  const conversation = await handoff?.last(setup, call, answered);
  assert.equal(finished.instanceId, job.instanceId);
  assert.equal(finished.submissionId, job.submissionId);
  assert.equal(finished.erasedAt >= job.expiresAt, expired);
  assert.equal(finished.status, answered ? 'answered' : 'failed');
  assert.equal(finished.failure, answered ? null : cancelled ? 'cancelled' : expired ? 'deadline' : 'failed');
  const reply = expected.multipart ? 'Café 🎈\nCafe\u0301' : site?.reply ?? shipping;
  assert.equal(finished.result?.reply, answered ? reply : undefined);
  if (scenario === 'answer-early') assert.deepEqual(seen('earlyAnswer'), [2]);
  else if (scenario.startsWith('answer-')) assert.deepEqual(seen('answer'), expected.afterAnswer ? [1, 2] : [1]);
  if (scenario === 'answer-no-usage') assert.equal(finished.attempts[1].outcome, 'unresolved');
  if (answered) {
    assert.deepEqual(finished.result.read, reads ? ['Orders MCP'] : []);
    assert.deepEqual(finished.result.steps, Array(reads).fill({
      kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok',
    }));
  }
  assert.equal(finished.denied, ['revoked', 'ready-revoked', 'ready-memory'].includes(scenario));
  assert.equal(finished.refusedPermit, expected.refusedPermit);
  const settled = JSON.stringify(finished);
  assert.ok(!settled.includes('Order cut-off 137.'));
  assert.ok(!settled.includes('When will order 42 ship?'));
  assert.ok(!settled.includes(raw));
  assert.ok(!settled.includes(history[0].encrypted_content));
  for (const text of expected.results ?? []) assert.ok(!settled.includes(text.slice(0, 16)));
  assert.deepEqual(service.debits, [job.submissionId]);
  assert.deepEqual(credits, answered || cancelled ? [] : [{ submissionId: job.submissionId, reason: expired ? 'timeout' : 'evicted' }]);
  assert.equal(finished.result?.creditedBack ?? false, !answered && !cancelled);
  for (const key of ['routes', 'jobs', 'links', 'reads', 'paired']) assert.deepEqual(finished[key], []);
  const discovery = ['initialize', 'notifications/initialized', 'tools/list'];
  const calls = Array(reads).fill('tools/call');
  assert.deepEqual(rpc, expected.gate === 1 ? [...discovery, ...discovery, ...calls]
    : [...discovery, ...calls, ...(expected.restart ? discovery : [])]);
  if (cleanup) {
    if (expired) assert.equal(sent('attach').length, 0);
    assert.deepEqual(seen('attached'), []);
    assert.equal(sent('erase').length, 0);
  } else assert.equal(sent('attach').length, expected.restart ? 1 : 0);
  assert.equal(sent('start').length, 1);
  const { turn } = sent('start')[0];
  if (!handoff) assert.equal(turn.message, question.run.question);
  assert.ok(turn.instructions.includes(question.initialData.runtimePlan.instructions));
  if (scenario.startsWith('opening-')) {
    assert.ok(question.initialData.memoryBlock.includes('Order cut-off 137.'));
    assert.ok(turn.instructions.includes(question.initialData.memoryBlock + '\n\n' + ADVISORY_MEMORY_FINAL_CHECK));
  }
  assert.equal(seen('changedRead').length, scenario === 'wrong-read' ? 1 : 0);
  if (expected.pendingRead) assert.deepEqual(seen('pendingRead'), [[1, 2], [2, 2]]);
  assert.equal(sent('result').length, scenario === 'lost-read' ? 0 : reads);
  assert.equal(seen('launch').length, 1);
  const statuses = hits.map(({ status }) => status);
  const permits = sent('permit').map(({ seq }) => seq);
  const attempts = seen('attempt');
  const tokens = hits.reduce((sum, hit) => sum + (hit.tokens ?? 0), 0);
  const codex = seen('usage').at(-1)?.totalTokens;
  assert.deepEqual(attempts, Array.from({ length: expected.attempts }, (_, index) => index + 1));
  assert.deepEqual(permits, scenario === 'permit-replay' ? [1, 3, 3] : expected.permits);
  if (scenario === 'permit-replay') assert.equal(hits[1].id, unusedRequestId);
  assert.equal(seen('request').length, hits.length + Number(!!expected.blocked));
  assert.deepEqual(statuses, expected.statuses);
  const openings = expected.permits.slice(0, hits.length).filter((seq) => seq <= 2).length;
  assert.equal(seen('opening').length, openings);
  assert.equal(new Set(seen('opening')).size, Math.min(1, openings));
  assert.equal(seen('followUp').length, hits.length - openings);
  assert.equal(new Set(seen('followUp')).size, Math.min(reads, hits.length - openings));
  assert.equal(tokens, expected.tokens ?? (answered || (expected.kill && !expected.end && scenario !== 'loss') ? 69 : 24));
  if (!tokens || ['lost-read', 'lost-result', 'wrong-read', 'answer-early'].includes(scenario)) assert.deepEqual(seen('usage'), []);
  else assert.equal(codex, expected.kill || expected.lostClaim || (expected.delivery && !answered) ? 24 : tokens);
  if (expected.delivery) {
    assert.deepEqual(finished.attempts.slice(0, 2), recoveredAttempts);
    assert.deepEqual(seen('relay'), answered ? [[1, 1, 200], [2, 3, 200]] : [[1, 1, 200], [2, 3, 503], [2, 4, 403]]);
    assert.equal(seen('followUpInput').length, answered ? 1 : 2);
    assert.equal(new Set(seen('followUpInput')).size, 1);
    if (answered) assert.equal(service.endings[1].digest, hits[1].digest);
  }
  assert.deepEqual(finished.attempts.map((a) => a.seq), expected.permits);
  const claimed = finished.attempts.filter((a) => a.claimedAt !== null);
  assert.deepEqual(claimed.map((a) => a.requestId), hits.map((hit) => hit.id));
  assert.deepEqual(claimed.map((a) => a.status), expected.lostClaim ? [200, null] : statuses);
  assert.deepEqual(finished.attempts.filter((a) => a.denial).map((a) => a.denial), expected.blocked ? [expected.blocked] : []);
  if (expected.stream) {
    assert.equal(finished.attempts[1].endedAs, expected.end ?? 'completed');
    if (expected.end) {
      assert.equal(seen('delta').join(''), prefix);
      assert.equal(hits[1].tokens, undefined);
      if (expected.kill) assert.equal(service.endings.length, 1);
      else assert.deepEqual(service.endings[1], { seq: 3, kind: cold ? 'error' : 'eof', digest: hits[1].early });
      if (expected.end === 'stalled') {
        const { claimedAt, finishedAt } = finished.attempts[1];
        const limit = expected.kill ? 5000 : 2500;
        assert.ok(finishedAt - claimedAt >= limit && finishedAt - claimedAt < 10_000);
      }
    } else {
      assert.ok(service.endings.every(({ kind }) => kind === 'eof'));
      assert.equal(finished.attempts[1].reportedModel, snapshot);
      assert.equal(finished.attempts[1].receipt.model, 'gpt-5.4');
    }
  }
  for (const [index, attempt] of finished.attempts.entries()) {
    assert.equal(attempt.installationId, installationId);
    assert.equal(attempt.submissionId, job.submissionId);
    const firstReplacement = expected.gate ?? (expected.lostClaim || expected.afterAnswer || expected.delivery ? 3 : 2);
    assert.equal(attempt.generation, expected.restart && !expected.stream && index + 1 >= firstReplacement ? 2 : 1);
    assert.equal(attempt.readCount, Math.min(index, reads));
    if (attempt.denial) {
      assert.equal(attempt.outcome, 'denied');
      assert.equal(attempt.status, null);
      assert.equal(attempt.claimedAt, null);
      assert.equal(attempt.receipt, undefined);
      assert.equal(attempt.requestBytes, null);
      assert.equal(index, hits.length);
      continue;
    }
    assert.ok(attempt.claimedAt);
    assert.equal(attempt.requestBytes, hits[index].bytes);
    assert.equal(attempt.outputLimit, hits[index].limit);
    assert.equal(attempt.retryOf, index > reads ? expected.permits[reads] : null);
    const { receipt } = attempt;
    if (!hits[index].tokens || ((expected.lostClaim || beforeEof) && index === 1)) {
      assert.equal(attempt.outcome, hits[index].status >= 400 ? 'refused' : 'unresolved');
      if (expected.lostClaim || beforeEof) assert.equal(attempt.endedAs, 'interrupted');
      assert.equal(receipt, undefined);
      continue;
    }
    assert.equal(attempt.outcome, 'recorded');
    const stopped = expected.stop?.seq === attempt.seq;
    if (expected.snapshot) assert.equal(attempt.reportedModel, snapshot);
    assert.equal(receipt.outcome, stopped ? 'stopped' : 'completed');
    assert.equal(receipt.runId, job.submissionId);
    assert.equal(receipt.requestId, hits[index].id);
    assert.equal(receipt.installationId, installationId);
    assert.equal(receipt.agentId, question.run.agentId);
    assert.equal(receipt.providerResponseId, 'resp_' + (index + 1));
    assert.equal(receipt.cacheReadTokens, 2 * (index + 1));
    if (stopped) assert.equal(receipt.outputTokens.total, expected.stop.limit);
    assert.equal(receipt.outputTokens.reasoning, stopped ? expected.stop.reasoning : index + 1);
    assert.equal(receipt.inputTokens + receipt.outputTokens.total + receipt.cacheReadTokens, hits[index].tokens);
    assert.equal(receipt.listPriceUsdMicros, null);
  }
  assert.equal(finished.measurements.length, 1);
  const [usage] = finished.measurements;
  assert.equal(usage.billingRunId, job.submissionId);
  assert.equal(usage.operationStatus, answered ? 'completed' : cancelled || expired ? 'interrupted' : 'failed');
  const missingUsage = erased.attempts.filter((a) => !a.receipt).length;
  assert.equal(usage.estimateCompleteness, 'not_priced');
  assert.equal(usage.usageCompleteness, answered && !missingUsage ? 'complete' : 'not_reported');
  assert.equal(usage.totalTokens, answered && !missingUsage ? tokens : null);
  if (scenario === 'lost-claim' || scenario === 'loss') {
    const reconciled = await call('reconcile', { seq: 3 });
    assert.equal(reconciled.attempts[1].outcome, scenario === 'loss' ? 'unresolved' : 'recorded');
    if (scenario === 'lost-claim') {
      const { receipt } = reconciled.attempts[1];
      assert.equal(receipt.requestId, hits[1].id);
      assert.equal(receipt.runId, job.submissionId);
      assert.equal(receipt.inputTokens + receipt.outputTokens.total + receipt.cacheReadTokens, 45);
    }
    assert.deepEqual(await call('reconcile', { seq: 3 }), reconciled);
    assert.deepEqual(service.lookups, [hits[1].id, hits[1].id]);
    assert.deepEqual(hits.map((hit) => hit.status), statuses);
    assert.deepEqual(reconciled.measurements, finished.measurements);
    assert.deepEqual(reconciled.result, finished.result);
    assert.equal(credits.length, 1);
  } else assert.deepEqual(service.lookups, []);
  if (expected.kill) assert.ok(service.checks.includes(true));
  else await service.ledger.confirmRemoval();
  service.assertHealthy();
  const replacements = runtime.boots - initialBoots;
  assert.equal(replacements, handoff && !handoff.independent ? 4 : cleanup && (expired || cancelled) ? 3 : cold ? 2 : 0);
  const summary = {
    workerdReplacements: replacements || undefined,
    conversation,
    beforeStatus,
    beforeRemoval,
    observer: service.replacement?.outcomes(),
    delivery: expected.delivery && {
      responseBytes: hits[1].responseBytes, beforeEofBytes: seen('prefixBytes')[0],
      buffered: service.buffered, relayReplies: seen('relay'),
    },
    launches: seen('launch').length, reads: rpc.filter((method) => method === 'tools/call').length, attempts: attempts.length,
    openings, memory: !!question.initialData.memoryBlock, generations: finished.attempts.map((a) => a.generation),
    answerGenerations: seen('answer'), earlyAnswer: seen('earlyAnswer')[0],
    readyBeforeRestart: ready || undefined, failure: finished.failure ?? undefined, erases: sent('erase').length,
    earlyDelta: expected.stream, ends: finished.attempts.map((a) => a.endedAs),
    relayEnds: service.endings.map(({ kind }) => kind), relayCancelled: service.cancelled,
    permits: permits.length, statuses, tokens, codex: codex ?? null, outcomes: finished.attempts.map((a) => a.outcome),
    denial: finished.attempts.at(-1).denial, refusedPermit: finished.refusedPermit, limits: claimed.map((item) => item.outputLimit),
    injectedLength: seen('injectedLength')[0],
    pendingRead: expected.pendingRead ? seen('pendingRead') : undefined,
    repairedAfterErase: repairAfterErase ? expected.loseWrite : undefined,
    resultUnits: expected.results && sent('result').map(({ output }) => output.length),
    resultBytes: expected.results && sent('result').map(({ output }) => Buffer.byteLength(output)),
    requestBytes: seen('requestBytes'), providerBytes: hits.map(({ bytes }) => bytes),
    reconciled: service.lookups.length ? (await call('status')).attempts[1].outcome : undefined,
    ledger: usage.usageCompleteness,
    debits: service.debits.length, credits: credits.length,
    status: finished.status, containersRemoved: service.ledger.created.length,
  };
  if (site) return summary;
  console.log('PASS', scenario, JSON.stringify(summary));
}

try {
  await runtime.start();
  const mount = prepareCodex(root, comparison ? undefined : process.argv[cold ? 3 : 2]);
  if (comparison) cases['provider-check'] = comparison.restart ? cases.restart : singleRead;
  if (cold) Object.assign(cases, deliveryCases);
  if (withHandoff) {
    cases['ready-confirmed'] = singleRead;
    cases['ready-pi-restart'] = singleRead;
    cases['ready-pi-interrupted'] = singleRead;
    cases['ready-pi-cancel'] = singleRead;
    cases.independent = cases['snapshot-restart'];
  }
  if (cleanup) for (const scenario of cleanupCases) cases[scenario] = cases.recorded;
  if (unattended) {
    cases['answer-overdue'] = cases['answer-restart'];
    cases['answer-no-alarm'] = cases['answer-restart'];
  }
  if (isolation) {
    const { isolatedPair } = await import('./fixtures/coding-workers/managed-isolation.mjs');
    for (const crossed of [false, true]) {
      const pair = isolatedPair(runtime, until, crossed);
      current = pair;
      await pair.run((site) => service(mount, site.scenario, site.name, { site }), exercise);
    }
  }
  const scenarios = isolation ? [] : withHandoff ? [
    'ready-pi-cancel', 'ready-pi-interrupted', 'ready-pi-restart', 'independent', 'ready-confirmed', 'ready-changed', 'ready-cancel',
  ]
    : unattended ? ['answer-overdue', 'answer-restart', 'answer-changed-restart', 'answer-no-alarm']
    : cleanup ? cleanupCases : cold ? coldCases : comparison ? ['provider-check'] : Object.keys(cases);
  for (const scenario of scenarios) {
    const name = scopedObjectName({ installationId: 'inst_' + scenario }, 'managed');
    const run = async (handoff) => {
      current = service(mount, scenario, name, { handoff });
      try { await exercise(name, scenario, current); } finally { await current.close(); }
    };
    if (withHandoff) await withHandoff(root, scenario, run);
    else await run();
  }
} finally {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
}
