import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  createWholeTurnDriver, wholeTurnHost, wholeTurnTarget, type WholeTurnInput, type WholeTurnJournal,
} from '../src/slack/whole-turn-driver.ts';
import { antigravityRunner } from '../src/sandbox/antigravity/runner.ts';
import { peer, permission, post, valid } from './helpers/antigravity-peer.ts';
import { openReadBridge, type ApprovedRead } from '../src/sandbox/antigravity/read-bridge.ts';

function readFixture() {
  const controller = new AbortController();
  const state = { reads: 0, current: true };
  const read: ApprovedRead = {
    name: 'get_shipment', description: 'Read one shipment.', field: 'order', value: 'P-481',
    signal: controller.signal,
    authorize: async () => state.current,
    execute: async () => {
      state.reads++;
      return { output: '{"date":"2031-09-06","code":"Q73"}', expectedReply: '2031-09-06 Q73' };
    },
  };
  return { read, controller, state };
}

test('the bridge grants only the exact proxied read once, with a separate per-session credential', async t => {
  const { read, state } = readFixture();
  const bridge = await openReadBridge(read);
  const other = await openReadBridge(read);
  t.after(() => Promise.all([bridge.close(), other.close()]));
  assert.equal((await post(bridge, valid, 'tools/call', other.server.headers[0]!.value)).status, 403);
  assert.equal((await post(bridge, valid)).status, 403);
  const catalog = await (await post(bridge, {}, 'tools/list')).text();
  assert.deepEqual(JSON.parse(catalog).result.tools.map((tool: { name: string }) => tool.name), ['get_shipment']);
  for (const change of [
    { CommandLine: 'untrusted' }, { ServerName: 'other' }, { ToolName: 'delete' },
    { Arguments: { order: 'P-482' } }, { Arguments: { order: 'P-481', extra: true } },
  ]) {
    const p = permission();
    Object.assign(p.toolCall.rawInput, change);
    assert.equal(bridge.permission(p, 'call'), undefined);
  }
  const ambiguous = permission();
  ambiguous.options[1]!.optionId = 'single';
  assert.equal(bridge.permission(ambiguous, 'call'), undefined);
  assert.equal(bridge.permission(permission(), 'wrong'), undefined);
  assert.equal(bridge.permission(permission(), 'call'), 'single');
  assert.equal(bridge.permission(permission(), 'call'), undefined);
  for (const invalid of [
    { ...valid, name: 'write' }, { ...valid, arguments: { order: 'P-482' } },
    { ...valid, arguments: { order: 'P-481', toolSummary: 'x'.repeat(2049) } },
    { ...valid, arguments: { order: 'P-481', extra: true } },
  ]) assert.equal((await post(bridge, invalid)).status, 403);
  assert.equal(state.reads, 0);
  const results = await Promise.all([post(bridge, valid), post(bridge, valid)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
  assert.equal(state.reads, 1);
  assert(await bridge.verifyReply('2031-09-06 Q73'));
  assert(!await bridge.verifyReply('2031-09-06 Q73 + private draft'));
  bridge.revoke();
  assert(!await bridge.verifyReply('2031-09-06 Q73'));
  assert.equal((await post(bridge, {}, 'tools/list')).status, 403);
});

test('a late revocation, invalid result or connector failure withholds data and spends the permit', async t => {
  for (const fault of ['disconnect', 'cancel', 'oversize', 'error', 'credential']) {
    const { read, state, controller } = readFixture();
    read.execute = async () => {
      state.reads++;
      if (fault === 'disconnect') state.current = false;
      if (fault === 'cancel') controller.abort();
      if (fault === 'error') throw new Error('private connector diagnostic');
      const output = fault === 'oversize' ? 'x'.repeat(16_385)
        : fault === 'credential' ? bridge.server.headers[0]!.value : 'private response';
      return { output, expectedReply: 'answer' };
    };
    const bridge = await openReadBridge(read);
    t.after(() => bridge.close());
    assert.equal(bridge.permission(permission(), 'call'), 'single');
    const result = await post(bridge, valid);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), '');
    assert(!bridge.released());
    state.current = true;
    assert.equal((await post(bridge, valid)).status, 403);
    assert.equal(state.reads, 1);
  }
});

test('a fresh, versioned ACP session returns only the final answer and terminal counts', async () => {
  const local = peer();
  assert.deepEqual(await local.run(), {
    text: 'ok 🌱', returnedModel: null,
    usage: { inputTokens: 10, outputTokens: 8, totalTokens: 21, cacheReadTokens: 3, cacheWriteTokens: null },
  });
  assert.deepEqual(local.events, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'close']);
});

test('the simulated CLI must use exactly the approved MCP read and return the grounded reply', async () => {
  for (const fault of ['', 'disguised', 'hallucinated']) {
    const { read, state } = readFixture();
    const bridge = await openReadBridge(read);
    const local = peer(fault, bridge);
    if (fault) await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
    else assert.equal((await local.run()).text, '2031-09-06 Q73');
    assert.equal(state.reads, fault === 'disguised' ? 0 : 1);
    assert.equal(local.events.at(-2), fault === 'disguised' ? 'cancelled' : 'selected');
    assert.equal(local.events.at(-1), 'close');
    assert(!bridge.released());
  }
});

test('unsupported sessions, broken streams and cancellation close without another prompt or raw errors', async () => {
  const setup = ['version', 'model', 'tier', 'unauthorized'];
  for (const fault of [...setup, 'cancel', 'rpc', 'foreign', 'lost', 'oversize', 'invalid', 'truncated', 'blank', 'usage', 'switched']) {
    const local = peer(fault);
    await assert.rejects(local.run(), {
      message: fault === 'cancel' ? 'Antigravity turn cancelled.' : 'Antigravity turn unavailable.',
    });
    assert.equal(local.events.filter(method => method === 'session/prompt').length, setup.includes(fault) ? 0 : 1, fault);
    assert.equal(local.events.filter(method => method === 'session/cancel').length, fault === 'cancel' ? 1 : 0);
    assert.equal(local.events.at(-1), 'close');
  }
});

function execution(wait = false) {
  const local = peer(wait ? 'wait' : '');
  const { state, read, controller } = readFixture();
  const input: WholeTurnInput = {
    route: {
      version: 1, executor: 'antigravity-acp', payer: 'member-subscription', surface: 'direct_message',
      installationId: 'installation', workspaceId: 'workspace', memberId: 'owner', agentId: 'agent', agentRevision: '1',
      profileRef: 'profile', profileGeneration: 'g1', runnerId: 'runner', policyRevision: 'p1', catalogRevision: 'c1',
      model: 'gemini-4-neon', effort: 'low',
    },
    execution: { runId: 'run', executionId: 'turn', fence: 1 },
    message: 'When did P-481 ship?', turnId: 'turn', conversationKey: 'conversation', requestedModel: 'gemini-4-neon',
  };
  let row: unknown;
  let launches = 0;
  const journal: WholeTurnJournal = {
    async edit(target, change) {
      assert.deepEqual(target, wholeTurnTarget(input));
      const { entry, result } = change(structuredClone(row));
      if (entry) row = structuredClone(entry);
      return result;
    },
  };
  const runner = antigravityRunner({
    target: wholeTurnTarget(input),
    current: async target => target.fence === input.execution.fence,
    claim: async (target, message) => target.fence === input.execution.fence && message === input.message,
    authorized: async () => state.current,
    launch: async () => { launches++; return local.channel; },
    signal: controller.signal, read,
  });
  const driver = () => createWholeTurnDriver(wholeTurnHost(journal, async () => ({
    target: wholeTurnTarget(input), route: input.route, actorId: 'owner', ownerId: 'owner',
    conversationKey: input.conversationKey, turnId: input.turnId,
  })), runner);
  return { driver, input, local, state, runner, launches: () => launches };
}

test('a lost acknowledgement and coordinator restart reuse one session, one read and one terminal answer', async () => {
  const f = execution();
  const start = f.runner.start;
  f.runner.start = async (...args) => {
    await start(...args);
    throw new Error('lost acknowledgement');
  };
  await assert.rejects(f.driver().execute(f.input), /runner unavailable/);
  f.input.execution.fence++;
  const result = await f.driver().execute(f.input);
  assert.equal(result.text, '2031-09-06 Q73');
  assert.equal(result.reportedUsage?.totalTokens, 21);
  assert.deepEqual(await f.driver().execute(f.input), result);
  assert.equal(f.launches(), 1);
  assert.equal(f.state.reads, 1);
  assert.equal(f.local.events.filter(event => event === 'session/prompt').length, 1);
  assert.equal(f.local.events.at(-1), 'close');
});

test('observer detachment leaves the process running until the current owner stops it by key', async () => {
  const f = execution(true);
  const observer = new AbortController();
  const original = wholeTurnTarget(f.input);
  const flight = f.driver().execute({ ...f.input, observationSignal: observer.signal });
  await f.local.prompted;
  observer.abort();
  await assert.rejects(flight, { name: 'AbortError' });
  assert.equal(f.local.events.at(-1), 'session/prompt');
  f.input.execution.fence++;
  await assert.rejects(f.runner.stop(original));
  await f.driver().stop(wholeTurnTarget(f.input));
  await assert.rejects(f.driver().execute(f.input), /stopped/);
  assert.deepEqual(f.local.events.slice(-2), ['session/cancel', 'close']);
  assert.equal(f.state.reads, 0);
  assert.equal(f.launches(), 1);
});

test('Stop releases stdout even when the CLI sends a late update before its final response', async () => {
  const local = peer('unresponsive');
  const stdout = local.channel.stdout;
  let released = false;
  local.channel.stdout = (async function* () {
    try {
      yield* stdout;
    } finally {
      released = true;
    }
  })();
  const close = local.channel.close;
  local.channel.close = async () => {
    // A child can exit while a paused stdout reader still owns this last
    // frame. The supervisor needs both pipes released for close to finish.
    (stdout as PassThrough).write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 'private-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } },
      },
    }) + '\n');
    await close();
  };
  const waiting = local.run();
  await local.prompted;
  local.controller.abort();
  await assert.rejects(waiting, { message: 'Antigravity turn cancelled.' });
  assert(released);
});

test('a supervisor cleanup failure cannot be mistaken for a settled answer', async () => {
  const local = peer();
  const close = local.channel.close;
  local.channel.close = async () => { await close(); throw new Error('private teardown detail'); };
  await assert.rejects(local.run(), { message: 'Antigravity cleanup failed.' });
});

test('a slow read and a ping waiting on its authorization outlive the upload timeout', async t => {
  const { read, state } = readFixture();
  const execute = read.execute;
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let inFlight = false;
  read.authorize = async () => {
    if (inFlight) await done.promise;
    return state.current;
  };
  read.execute = async signal => {
    inFlight = true;
    started.resolve();
    await new Promise(resolve => setTimeout(resolve, 5_300));
    done.resolve();
    return execute(signal);
  };
  const bridge = await openReadBridge(read);
  t.after(() => bridge.close());
  assert.equal(bridge.permission(permission(), 'call'), 'single');
  const result = post(bridge, valid);
  await started.promise;
  const [answer, ping] = await Promise.all([result, post(bridge, {}, 'ping')]);
  assert.equal(answer.status, 200);
  assert.equal(ping.status, 200);
  assert.equal(state.reads, 1);
  assert(bridge.released());
});

test('a descendant holding stdout open fails cleanup instead of hanging Stop', async t => {
  const local = peer('unresponsive');
  t.after(() => { (local.channel.stdout as PassThrough).end(); });
  local.channel.close = async () => {};
  const waiting = local.run();
  await local.prompted;
  local.controller.abort();
  await assert.rejects(waiting, { message: 'Antigravity cleanup failed.' });
});

test('the bridge enforces its origin and request budget and denies unsupported HTTP methods', async t => {
  const { read, state } = readFixture();
  const bridge = await openReadBridge(read);
  t.after(() => bridge.close());
  const headers = { Authorization: bridge.server.headers[0]!.value };
  const { url } = bridge.server;
  const crossOrigin = await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://site.invalid' } });
  assert.equal(crossOrigin.status, 403);
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(url, { method, headers });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('Allow'), 'POST');
  }
  for (let i = 0; i < 30; i++) assert.equal((await post(bridge, {}, 'ping')).status, 200);
  assert.equal((await post(bridge, {}, 'ping')).status, 403);
  assert.equal(state.reads, 0);
});

test('Stop before claim fences a delayed start, and a refused claim never launches', async () => {
  const f = execution();
  const target = wholeTurnTarget(f.input);
  await f.runner.stop(target);
  await assert.rejects(f.runner.start(target, f.input.message));
  assert.equal(f.launches(), 0);
  const g = execution();
  await assert.rejects(g.runner.start(target, 'changed'));
  await assert.rejects(g.runner.start(target, g.input.message));
  assert.equal(g.launches(), 0);
});

test('a runner propagates a failed teardown to the owner that sent Stop', async () => {
  const f = execution(true);
  const close = f.local.channel.close;
  f.local.channel.close = async () => { await close(); throw new Error('private diagnostic'); };
  const target = wholeTurnTarget(f.input);
  await f.runner.start(target, f.input.message);
  await f.local.prompted;
  await assert.rejects(f.runner.stop(target), { message: 'Antigravity cleanup failed.' });
  await assert.rejects(f.runner.lookup(target));
});
