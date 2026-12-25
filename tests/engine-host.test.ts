import { opaqueId } from '../src/work/admission.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';
import { claudeSource, codexSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import {
  type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport,
} from '../src/sandbox/native/engine-contract.ts';
import { ENGINE_TURN_MAX_MS } from '../src/sandbox/native/daemon-protocol.ts';
import { engineHost, EngineLinkRefused } from '../src/sandbox/native/engine-host.ts';
import { MAX_ENGINE_RESULT_LENGTH, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';

const AGENT = 'agent_sprout';
const turn = {
  turnJobId: 'msg:C1:100.000001', instanceId: 'instance', flueSubmissionId: 'sub_1', agentId: AGENT,
  apiModel: 'claude-sonnet-4-6',
};
const claimed = { ...turn, installation: claudeSource.installationId, connection: sourceGeneration(claudeSource) };
const startTurn = { instructions: 'Answer.', message: 'Order?', reads: [] };

function report(seq: number, state: EngineReport['state'] = 'final'): EngineReport {
  return { seq, responseId: `msg_${seq}_${state}`, state, usage: { input: 10 * seq, output: seq, cacheRead: 3, cacheWrite: 4 } };
}

function stand(answer: (call: EngineLinkCall) => EngineLinkResult | Promise<EngineLinkResult>, source = claudeSource) {
  const calls: EngineLinkCall[] = [];
  const sandbox = {
    async engineLink(call: EngineLinkCall) {
      calls.push(call);
      const result = await answer(call);
      return result.ok && 'source' in call && call.source ? { ...result, sourceVersion: 1 as const,
        sourceRevision: call.source.revision, bindingDigest: call.source.bindingDigest } : result;
    },
  };
  const host = engineHost(undefined, turn.turnJobId, { sandbox });
  host.authorizeSource!(source);
  return { calls, host };
}

const ops = (calls: EngineLinkCall[]) => calls.map((call) => call.op === 'exchange' ? call.request.command.kind : call.op);

async function quiet<T>(run: () => Promise<T>): Promise<{ result: T; warned: unknown[][] }> {
  const warned: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args); };
  try {
    return { result: await run(), warned };
  } finally {
    console.warn = original;
  }
}

// Defect caught: a job the daemon or the grant refuses (another harness, host
// or model), one that spends another workspace subscription, or a link that outlives
// the grant the companion gives it.
test('a link names the turn\'s engine object, the workspace provider and the model the CLI must request', () => {
  const { host } = stand(() => ({ ok: true }));
  const before = Date.now();
  const { job } = host.open(turn);
  assert.deepEqual({ ...job, submissionId: 'x', expiresAt: 0 }, {
    hostId: engineSandboxId(turn.turnJobId), harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6',
    fundingId: 'anthropic/', instanceId: 'instance', submissionId: 'x', generation: 1, expiresAt: 0,
  });
  assert.match(job.submissionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(job.expiresAt >= before + ENGINE_TURN_MAX_MS && job.expiresAt <= Date.now() + ENGINE_TURN_MAX_MS);
  assert.equal(host.open(turn, 1_234).job.expiresAt, 1_234, 'a replacement keeps the deadline it is given');
  assert.notEqual(host.open(turn).job.submissionId, job.submissionId);
});

test('opening a link does not wake the engine, and a disconnect replays the same start on a fresh external stub', async () => {
  const calls: EngineLinkCall[] = [];
  const names: string[] = [];
  const host = engineHost({
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    ENGINE: {
      idFromName(name: string) { names.push(name); return name; },
      get() {
        const disconnected = !calls.length;
        return { async engineLink(call: EngineLinkCall) {
          calls.push(call);
          if (disconnected) throw Object.assign(new Error(), { retryable: true });
          return { ok: true, sourceVersion: 1, bindingDigest: claudeSource.bindingDigest, sourceRevision: claudeSource.revision, spent: 0, reply: 'started' };
        } };
      },
    },
    get SANDBOX() { throw new Error('Unexpected workspace'); },
  }, turn.turnJobId);
  host.authorizeSource!(claudeSource);
  const link = host.open(turn);
  assert.deepEqual(names, []);
  const request = { job: link.job, command: { kind: 'start' as const, turn: startTurn } };
  assert.equal(await link.exchange(request), 'started');
  assert.deepEqual(names, [engineSandboxId(turn.turnJobId), engineSandboxId(turn.turnJobId)]);
  assert.deepEqual(calls, Array(2).fill({ op: 'claim', turn: claimed, request, source: claudeSource, deploymentId: claudeSource.installationId }));
});

// Defect caught: a refusal read as progress, or one the host retries or waits
// out, which would hold the turn until its deadline instead of failing it.
test('every refusal, and a companion that cannot be reached, fails the command that met it once', async () => {
  const reasons: EngineLinkRefusal[] = ['capacity', 'busy', 'launch_limit', 'lost', 'expired', 'unavailable', 'no_grant'];
  for (const reason of reasons) {
    const { host, calls } = stand(call => call.op === 'claim' ? { ok: true, spent: 0 } : { ok: false, reason });
    const link = host.open(turn);
    await link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
    for (const command of [{ kind: 'poll' }, { kind: 'permit', seq: 1 }, { kind: 'stop' }] satisfies LinkRequest['command'][]) {
      const before = calls.length;
      await quiet(() => assert.rejects(
        link.exchange({ job: link.job, command }),
        (error) => error instanceof EngineLinkRefused && error.reason === reason,
        `${reason} on ${command.kind}`,
      ));
      assert.equal(calls.length, before + 1, `${reason} on ${command.kind} is sent once`);
    }
  }
  const { host } = stand(() => { throw new Error('The companion object was replaced.'); });
  const link = host.open(turn);
  await quiet(() => assert.rejects(
    link.exchange({ job: link.job, command: { kind: 'poll' } }),
    (error) => error instanceof EngineLinkRefused && error.reason === 'unavailable',
  ));
});

// Defect caught: the daemon's reply rewritten on the way, which readProgress
// would refuse, or a command sent under another link's job.
test('an accepted command carries the link\'s request to the companion and returns the daemon\'s reply as it came', async () => {
  const reply = { job: { any: 'shape' }, progress: { kind: 'running' } };
  const { host, calls } = stand(() => ({ ok: true, spent: 0, reply }));
  const link = host.open(turn);
  assert.equal(await link.exchange({ job: link.job, command: { kind: 'poll' } }), reply);
  assert.deepEqual(calls, [{ op: 'exchange', deploymentId: claudeSource.installationId, request: { job: link.job, command: { kind: 'poll' } } }]);
});

// Defect caught: a step that fails before its own model request recording the
// previous request's response id and tokens a second time, or a step keeping
// the report from before the message finished.
test('a step takes the report of the request it permitted, as last stored, and only once', async () => {
  let attached: EngineReport | undefined;
  const { host } = stand(() => ({
    ok: true, reply: {}, spent: attached ? (attached.seq === 1 ? 1 : 2) : 0, ...(attached ? { report: attached } : {}),
  }));
  const link = host.open(turn);
  const send = (command: LinkRequest['command']) => link.exchange({ job: link.job, command });

  await send({ kind: 'start', turn: startTurn });
  attached = report(1, 'started');
  await send({ kind: 'poll' });
  attached = report(1);
  await send({ kind: 'poll' });
  assert.deepEqual(host.takeReport(), report(1));
  assert.equal(host.takeReport(), undefined, 'taken once');

  // The next step: the companion still attaches the first request's report to every answer.
  await send({ kind: 'result', seq: 2, output: 'shipped' });
  assert.equal(host.takeReport(), undefined, 'a step that has permitted no request has no report');
  await send({ kind: 'result', seq: 2, output: 'shipped' });
  await send({ kind: 'permit', seq: 3 });
  await send({ kind: 'poll' });
  assert.equal(host.takeReport(), undefined, 'the earlier request is not this step\'s');
  await send({ kind: 'permit', seq: 3 });
  attached = report(3, 'started');
  await send({ kind: 'poll' });
  assert.deepEqual(host.takeReport(), report(3, 'started'), 'a stopped request keeps what was read before the stop');
});

test('the existing main Worker report reader accepts either companion during an update', async () => {
  for (const extra of [{}, { ending: { stop: 'max_tokens' as const, blocks: ['thinking' as const] } }]) {
    const attached = { ...report(1), ...extra };
    const { host } = stand(() => ({ ok: true, reply: {}, spent: 1, report: structuredClone(attached) }));
    const link = host.open(turn);
    await link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
    const taken = host.takeReport()!;
    const { responseId, seq, state, usage } = taken;
    assert.deepEqual({ responseId, seq, state, usage }, report(1));
    assert.deepEqual(taken, attached);
    assert.equal(host.takeReport(), undefined);
  }
});

// Defect caught: a failed release rejecting out of the turn's cleanup, which
// would turn a delivered answer into a failure, a grant left open after the
// turn, or a call to the companion for a turn that never launched.
test('release ends the grant of every link it opened, makes no call without one, and never throws', async () => {
  const idle = stand(() => ({ ok: true }));
  assert.equal(await idle.host.release(), true);
  assert.deepEqual(idle.calls, []);

  const failing = stand((call) => {
    if (call.op === 'release') throw new Error('The companion object was replaced.');
    return { ok: true };
  });
  const first = failing.host.open(turn);
  const second = failing.host.open(turn, first.job.expiresAt);
  assert.equal(await failing.host.release(), false, 'a release the companion did not take is not confirmed');
  assert.deepEqual(failing.calls, [
    ...Array(2).fill({ op: 'release', deploymentId: claudeSource.installationId, turn, first: first.job, opened: [first.job.submissionId, second.job.submissionId] }),
  ]);
  await failing.host.release();
  assert.equal(failing.calls.length, 2, 'callers share the bounded confirmation attempt');

  const answering = stand(() => ({ ok: true }));
  answering.host.open(turn);
  assert.equal(await answering.host.release(), true);
});

test('release waits no longer than the 6 s cleanup deadline for a companion that never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = stand((call) => call.op === 'release' ? new Promise<EngineLinkResult>(() => {}) : { ok: true });
  silent.host.open(turn);
  silent.host.open(turn);
  let released: boolean | undefined;
  void silent.host.release().then((confirmed) => { released = confirmed; });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.deepEqual(ops(silent.calls), ['release']);

  t.mock.timers.tick(5_999);
  await settle();
  assert.equal(released, undefined);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(released, false, 'the release returned at the deadline, unconfirmed');
});

test('a replacement start names the previous link and restores only its own calls, including on replay', async () => {
  const { host, calls } = stand(() => ({ ok: true, spent: 0 }));
  const first = host.open(turn);
  assert.equal(first.retool, true);
  assert.equal(first.maxResultLength, MAX_ENGINE_RESULT_LENGTH);
  const command = { kind: 'start', turn: startTurn } as const;
  await first.exchange({ job: first.job, command });
  const second = host.open(turn, first.job.expiresAt);
  const restore = [{ name: 'save', callId: 'note', args: { body: 'Blue.' }, output: 'Denied.', error: true as const }];
  const restoredFileCheck = { previousAnswer: 'Denied.', continuation: 'Check files.' };
  second.restore!(restore, restoredFileCheck);
  await second.exchange({ job: second.job, command });
  await second.exchange({ job: second.job, command });
  const third = host.open(turn, second.job.expiresAt);
  await third.exchange({ job: third.job, command });
  const replacement = { op: 'claim', deploymentId: claudeSource.installationId, source: claudeSource, turn: claimed, request: { job: second.job, command }, replaces: first.job.submissionId, restore, restoredFileCheck };
  assert.deepEqual(calls, [
    { op: 'claim', deploymentId: claudeSource.installationId, source: claudeSource, turn: claimed, request: { job: first.job, command } },
    replacement, replacement,
    { op: 'claim', deploymentId: claudeSource.installationId, source: claudeSource, turn: claimed, request: { job: third.job, command }, replaces: second.job.submissionId, restore: [] },
  ]);
});

for (const nextRequest of [false, true]) {
  test(`a spend after its tool step closed fails the next step ${nextRequest ? 'with' : 'without'} its own request`, async () => {
    let spent = 0;
    let newest: EngineReport | undefined;
    const { host } = stand(() => ({ ok: true, reply: {}, spent, ...(newest ? { report: newest } : {}) }));
    const link = host.open(turn);
    const send = (command: LinkRequest['command']) => link.exchange({ job: link.job, command });

    await send({ kind: 'start', turn: startTurn });
    await send({ kind: 'permit', seq: 3 });
    await send({ kind: 'poll' });
    assert.equal(host.takeReport(), undefined, 'another call from the same response needs no request');

    spent++;
    newest = report(3);
    await send({ kind: 'result', seq: 4, output: 'shipped' });
    await send({ kind: 'permit', seq: 5 });
    if (nextRequest) {
      spent++;
      newest = report(5);
    }
    await send({ kind: 'poll' });
    assert.throws(() => host.takeReport(), { reason: 'engine_usage_unreported' });
  });
}

test('a link reply without the grant count cannot certify a step', async () => {
  const { host } = stand(() => ({ ok: true, reply: {} }));
  const link = host.open(turn);
  await assert.rejects(link.exchange({ job: link.job, command: { kind: 'poll' } }), EngineLinkRefused);
});

test('only explicit confirmation on a terminal erase can replace the release RPC', async () => {
  for (const terminal of [true, false]) for (const confirmed of [true, false, 'false']) {
    const { host, calls } = stand(() => ({ ok: true, spent: 0, ...(confirmed ? { released: confirmed as true } : {}) }));
    const first = host.open(turn);
    const last = host.open(turn, first.job.expiresAt);
    await last.exchange({ job: last.job, command: { kind: 'erase' } }, terminal);
    const call = calls[0]!;
    assert.ok(call.op === 'exchange');
    assert.deepEqual(call.release, terminal ? {
      first: first.job, turn, opened: [first.job.submissionId, last.job.submissionId],
    } : undefined);
    assert.ok(await host.release());
    assert.deepEqual(ops(calls), terminal && confirmed === true ? ['erase'] : ['erase', 'release']);
  }
});

test('a link requires a fresh engine media capability before transmitting any bytes', async () => {
  const images = [{ mediaType: 'image/png' as const, bytes: 'iVBORw0KGgo=' }];
  const command = { kind: 'result' as const, seq: 2, output: 'receipt', images };
  for (const peer of ['old', 'new', 'codex']) {
    const { host, calls } = stand(call => ({
      ok: true, spent: 0, ...(peer !== 'old' && call.op === 'claim' && !call.replaces ? { media: true } : {}),
    }), peer === 'codex' ? codexSource : claudeSource);
    const ref = peer === 'codex' ? { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' } : turn;
    const link = host.open(ref);
    const send = () => link.exchange({ job: link.job, command });
    await assert.rejects(send(), EngineLinkRefused);
    assert.equal(calls.length, 0);
    await link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
    assert.equal(link.media, peer !== 'old');
    assert.equal(link.maxImageBytes, peer !== 'old' ? 1024 * 1024 : 0);
    if (peer !== 'old') {
      await assert.rejects(link.exchange({ job: link.job, command: { ...command, error: true } }), EngineLinkRefused);
      await send();
      assert.deepEqual(ops(calls), ['claim', 'result']);
      const replacement = host.open(ref, link.job.expiresAt);
      await replacement.exchange({ job: replacement.job, command: { kind: 'start', turn: startTurn } });
      await assert.rejects(replacement.exchange({ job: replacement.job, command }), EngineLinkRefused);
      assert.deepEqual(ops(calls), ['claim', 'result', 'claim']);
    } else {
      await assert.rejects(send(), EngineLinkRefused);
      assert.deepEqual(ops(calls), ['claim']);
      assert.equal(JSON.stringify(calls).includes(images[0]!.bytes), false);
    }
  }
});

test('a silent release can still be confirmed within the original six seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sent = false;
  const { host, calls } = stand(() => {
    if (sent) return { ok: true };
    sent = true;
    return new Promise(() => {});
  });
  host.open(turn);
  const confirmation = host.release();
  t.mock.timers.tick(3000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3000);
  assert.equal(await confirmation, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('a replacement after early attach recovers only its own interrupted spend', async () => {
  const { host, calls } = stand(call => {
    if (call.op === 'release' && !call.consumer) return { ok: true, spent: 2, report: report(1) };
    if (call.op === 'claim' && !call.replaces) return { ok: true, spent: 1, report: report(1) };
    return { ok: true, spent: 1 };
  });
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const expiresAt = Date.now() + 60_000;
  const first = host.open(turn, expiresAt, undefined, {
    executionId: crypto.randomUUID(), expiresAt, attachBy: Date.now() + 1000, permit: 1, lastInputAt: Date.now(),
    digests: submissionDigests({ instructions: startTurn.instructions, user: startTurn.message, tools: [],
      signals: { harness: 'claude-code', model: 'anthropic/' + turn.apiModel, effort: null } }),
  });
  const command = { kind: 'start' as const, turn: startTurn };
  await first.exchange({ job: first.job, command });
  assert.deepEqual(host.takeReport(), report(1));
  const second = host.open(turn, expiresAt);
  await second.exchange({ job: second.job, command });
  assert.equal(await host.release(), true);
  assert.deepEqual(host.takeReport(), report(1));
  assert.equal(host.takeReport(), undefined);
  assert.deepEqual(ops(calls), ['claim', 'claim', 'release']);
});

for (const prior of ['replacement', 'prediction']) {
  test('a monthly refusal still cleans up a ' + prior, async () => {
    const { host, calls } = stand(call => call.op === 'claim' && (prior === 'prediction' || !!call.replaces)
      ? { ok: false, reason: 'capacity', monthlyHours: 150 } : { ok: true, spent: 0 });
    const command = { kind: 'start', turn: startTurn } as const;
    if (prior === 'prediction') assert.ok((await host.prepare(turn)).ok);
    else {
      const first = host.open(turn);
      await first.exchange({ job: first.job, command });
    }
    const link = host.open(turn);
    await quiet(() => assert.rejects(link.exchange({ job: link.job, command }),
      error => error instanceof EngineLinkRefused && error.monthlyHours === 150));
    assert.equal(link.unclaimed, false);
    assert.ok(await host.release());
    assert.deepEqual(ops(calls), [prior === 'prediction' ? 'prepare' : 'claim', 'claim', 'release']);
  });
}

for (const relaunch of [false, true]) {
  test('a scheduled run ' + (relaunch ? 'refused its relaunch' : 'refused at its first launch') + ' at the monthly limit is ' +
      (relaunch ? 'never ' : '') + 'reported unspent', async t => {
    const { occurrenceHost } = await import('../src/sandbox/native/engine-host.ts');
    const reported = t.mock.fn(async (_unspent?: boolean) => {});
    let claims = 0;
    const host = occurrenceHost(undefined, {
      occurrenceId: 'occ_1' as never, instanceId: turn.instanceId, submissionId: crypto.randomUUID(), firstJobId: crypto.randomUUID(),
      agentId: turn.agentId, runsAsMembershipId: 'mem_1', engine: 'claude-code', model: 'anthropic/' + turn.apiModel,
      expiresAt: Date.now() + 60_000,
    }, { onPlanLimit: reported, sandbox: { engineLink: async call => call.op === 'claim' && ++claims > (relaunch ? 1 : 0)
      ? { ok: false, reason: 'capacity', monthlyHours: 150 } : { ok: true, spent: 1, occurrenceReport: 1, sourceVersion: 1,
        sourceRevision: claudeSource.revision, bindingDigest: claudeSource.bindingDigest } } });
    const start = async () => {
      assert.ok(host.authorizeSource(claudeSource));
      const link = host.open();
      await link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
    };
    if (relaunch) await start();
    await quiet(() => assert.rejects(start(), error => error instanceof EngineLinkRefused && error.monthlyHours === 150));
    assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[!relaunch]]);
  });
}

test('a monthly refusal on reconnect cannot prove the first attempt went unspent', async () => {
  const calls: EngineLinkCall[] = [];
  const host = engineHost({
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    ENGINE: { idFromName: String, get: () => ({ async engineLink(call: EngineLinkCall) {
      calls.push(call);
      if (calls.length === 1) throw Object.assign(new Error(), { retryable: true });
      return call.op === 'claim' ? { ok: false, reason: 'capacity', monthlyHours: 150 } : { ok: true };
    } }) },
  }, turn.turnJobId);
  host.authorizeSource!(claudeSource);
  const link = host.open(turn);
  await quiet(() => assert.rejects(link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } }),
    error => error instanceof EngineLinkRefused && error.reason === 'capacity' && error.monthlyHours === undefined));
  assert.equal(link.unclaimed, false);
  host.takeReport(() => assert.fail('unknown spend'));
  assert.ok(await host.release());
  assert.deepEqual(ops(calls), ['claim', 'claim', 'release']);
});

test('a malformed companion refusal cannot supply a main Worker log label', async () => {
  const { host } = stand(() => ({ ok: false, reason: 'private_tool' as never }));
  const link = host.open(turn);
  const { warned } = await quiet(() => assert.rejects(link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } })));
  assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', turn.flueSubmissionId), event: 'chickpea.native_engine.link_refused', command: 'start', reason: 'unavailable' }]]);
});

test('a malformed command kind cannot supply a log label', async () => {
  const { host } = stand(() => ({ ok: false, reason: 'busy' }));
  const link = host.open(turn);
  const { warned } = await quiet(() => assert.rejects(link.exchange({ job: link.job, command: { kind: 'private_tool' } as never })));
  assert.deepEqual(warned, [[{ flueSubmissionRef: opaqueId('fluesubmission', turn.flueSubmissionId), event: 'chickpea.native_engine.link_refused', command: 'unknown', reason: 'busy' }]]);
});

test('only known driver failures refine a stopped reply and the report still accounts once', async () => {
  for (const failure of ['claude_result', 'private', 'engine_cli_exit', 'engine_plan_limit', undefined]) {
    const { host } = stand(call => ({
      ok: true, spent: 1, report: report(1), failure,
      reply: { job: 'request' in call && call.request.job, progress: { kind: 'stopped' } },
    } as EngineLinkResult));
    const link = host.open(turn);
    const reply = await link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
    assert.deepEqual(reply, { job: link.job, progress: { kind: 'stopped' } });
    assert.equal(link.failure, failure === 'claude_result' ? failure : undefined);
    assert.deepEqual(host.takeReport(), report(1));
    assert.equal(host.takeReport(), undefined);
  }
});
