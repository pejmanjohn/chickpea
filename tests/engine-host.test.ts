import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineSandboxId } from '../src/agents/engine-route.ts';
import {
  ENGINE_TURN_MAX_MS, type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport,
} from '../src/sandbox/native/engine-legacy.ts';
import { engineHost, EngineLinkRefused } from '../src/sandbox/native/engine-host.ts';
import { MAX_ENGINE_RESULT_LENGTH, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';

const AGENT = 'agent_sprout';
const turn = {
  turnJobId: 'msg:C1:100.000001', instanceId: 'instance', flueSubmissionId: 'sub_1', agentId: AGENT,
  ownerMembershipId: 'member_owner', apiModel: 'claude-sonnet-4-6',
};
const startTurn = { instructions: 'Answer.', message: 'Order?', reads: [] };

function report(seq: number, state: EngineReport['state'] = 'final'): EngineReport {
  return { seq, responseId: `msg_${seq}_${state}`, state, usage: { input: 10 * seq, output: seq, cacheRead: 3, cacheWrite: 4 } };
}

function stand(answer: (call: EngineLinkCall) => EngineLinkResult | Promise<EngineLinkResult>) {
  const calls: EngineLinkCall[] = [];
  const sandbox = {
    async engineLink(call: EngineLinkCall) {
      calls.push(call);
      return answer(call);
    },
  };
  return { calls, host: engineHost(undefined, AGENT, { sandbox }) };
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
// or model), one that spends another member's token, or a link that outlives
// the grant the Sandbox gives it.
test('a link names the Agent\'s engine Sandbox, the owner whose token pays and the model the CLI must request', () => {
  const { host } = stand(() => ({ ok: true }));
  const before = Date.now();
  const { job } = host.open(turn);
  assert.deepEqual({ ...job, submissionId: 'x', expiresAt: 0 }, {
    hostId: engineSandboxId(AGENT), harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6',
    fundingId: 'member_owner', instanceId: 'instance', submissionId: 'x', generation: 1, expiresAt: 0,
  });
  assert.match(job.submissionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(job.expiresAt >= before + ENGINE_TURN_MAX_MS && job.expiresAt <= Date.now() + ENGINE_TURN_MAX_MS);
  assert.equal(host.open(turn, 1_234).job.expiresAt, 1_234, 'a replacement keeps the deadline it is given');
  assert.notEqual(host.open(turn).job.submissionId, job.submissionId);
});

// Defect caught: a start sent before the daemon is up, a second daemon start
// for one turn, or a start sent to a Sandbox that refused to become an engine.
test('the first command waits for the daemon, and a Sandbox that cannot host an engine gets no start', async () => {
  const ready = Promise.withResolvers<EngineLinkResult>();
  const up = stand((call) => call.op === 'prepare' ? ready.promise : { ok: true, spent: 0, reply: 'started' });
  up.host.prepare();
  const link = up.host.open(turn);
  const started = link.exchange({ job: link.job, command: { kind: 'start', turn: startTurn } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ops(up.calls), ['prepare'], 'the start is held while the daemon starts');
  ready.resolve({ ok: true });
  assert.equal(await started, 'started');
  assert.deepEqual(ops(up.calls), ['prepare', 'start']);
  const start = up.calls[1] as Extract<EngineLinkCall, { op: 'start' }>;
  assert.deepEqual(start.turn, turn);
  assert.deepEqual(start.request, { job: link.job, command: { kind: 'start', turn: startTurn } });

  const conflict = stand(() => ({ ok: false, reason: 'role_conflict' }));
  const refused = conflict.host.open(turn);
  const { warned } = await quiet(() => assert.rejects(
    refused.exchange({ job: refused.job, command: { kind: 'start', turn: startTurn } }),
    (error) => error instanceof EngineLinkRefused && error.reason === 'role_conflict',
  ));
  assert.deepEqual(ops(conflict.calls), ['prepare']);
  assert.deepEqual(warned, [[{ event: 'chickpea.native_engine.link_refused', command: 'start', reason: 'role_conflict' }]]);
});

// Defect caught: a refusal read as progress, or one the host retries or waits
// out, which would hold the turn until its deadline instead of failing it.
test('every refusal, and a Sandbox that cannot be reached, fails the command that met it once', async () => {
  const reasons: EngineLinkRefusal[] = ['busy', 'launch_limit', 'lost', 'expired', 'unavailable', 'no_grant', 'role_conflict'];
  for (const reason of reasons) {
    const { host, calls } = stand(() => ({ ok: false, reason }));
    const link = host.open(turn);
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
  const { host } = stand(() => { throw new Error('The Sandbox object was replaced.'); });
  const link = host.open(turn);
  await quiet(() => assert.rejects(
    link.exchange({ job: link.job, command: { kind: 'poll' } }),
    (error) => error instanceof EngineLinkRefused && error.reason === 'unavailable',
  ));
});

// Defect caught: the daemon's reply rewritten on the way, which readProgress
// would refuse, or a command sent under another link's job.
test('an accepted command carries the link\'s request to the Sandbox and returns the daemon\'s reply as it came', async () => {
  const reply = { job: { any: 'shape' }, progress: { kind: 'running' } };
  const { host, calls } = stand(() => ({ ok: true, spent: 0, reply }));
  const link = host.open(turn);
  assert.equal(await link.exchange({ job: link.job, command: { kind: 'poll' } }), reply);
  assert.deepEqual(calls, [{ op: 'exchange', request: { job: link.job, command: { kind: 'poll' } } }]);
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
  await send({ kind: 'permit', seq: 1 });
  attached = report(1, 'started');
  await send({ kind: 'poll' });
  attached = report(1);
  await send({ kind: 'poll' });
  assert.deepEqual(host.takeReport(), report(1));
  assert.equal(host.takeReport(), undefined, 'taken once');

  // The next step: the Sandbox still attaches the first request's report to every answer.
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

// Defect caught: a failed release rejecting out of the turn's cleanup, which
// would turn a delivered answer into a failure, a grant left open after the
// turn, or a call to the Sandbox for a turn that never launched.
test('release ends the grant of every link it opened, makes no call without one, and never throws', async () => {
  const idle = stand(() => ({ ok: true }));
  assert.equal(await idle.host.release(), true);
  assert.deepEqual(idle.calls, []);

  const failing = stand((call) => {
    if (call.op === 'release') throw new Error('The Sandbox object was replaced.');
    return { ok: true };
  });
  const first = failing.host.open(turn);
  const second = failing.host.open(turn, first.job.expiresAt);
  assert.equal(await failing.host.release(), false, 'a release the Sandbox did not take is not confirmed');
  assert.deepEqual(failing.calls, [
    { op: 'release', linkSubmissionId: first.job.submissionId },
    { op: 'release', linkSubmissionId: second.job.submissionId },
  ]);
  await failing.host.release();
  assert.equal(failing.calls.length, 2, 'a grant is released once');

  const answering = stand(() => ({ ok: true }));
  answering.host.open(turn);
  assert.equal(await answering.host.release(), true);
});

// Defect caught: a turn's end held open for as long as the Sandbox keeps a
// release call open, or a later link's release never sent because an earlier
// one did not return.
test('release waits no longer than the 6 s cleanup deadline for a Sandbox that never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = stand((call) => call.op === 'release' ? new Promise<EngineLinkResult>(() => {}) : { ok: true });
  silent.host.open(turn);
  silent.host.open(turn);
  let released: boolean | undefined;
  void silent.host.release().then((confirmed) => { released = confirmed; });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.deepEqual(ops(silent.calls), ['release', 'release'], 'each link\'s release is sent without waiting for the one before');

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
  const replacement = { op: 'start', turn, request: { job: second.job, command }, replaces: first.job.submissionId, restore, restoredFileCheck };
  assert.deepEqual(calls, [
    { op: 'prepare' }, { op: 'start', turn, request: { job: first.job, command } },
    replacement, replacement,
    { op: 'start', turn, request: { job: third.job, command }, replaces: second.job.submissionId, restore: [] },
  ]);
});

for (const nextRequest of [false, true]) {
  test(`a spend after its tool step closed fails the next step ${nextRequest ? 'with' : 'without'} its own request`, async () => {
    let spent = 0;
    let newest: EngineReport | undefined;
    const { host } = stand(() => ({ ok: true, reply: {}, spent, ...(newest ? { report: newest } : {}) }));
    const link = host.open(turn);
    const send = (command: LinkRequest['command']) => link.exchange({ job: link.job, command });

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
    assert.throws(() => host.takeReport(), /unreported model request/i);
  });
}

test('a link reply without the grant count cannot certify a step', async () => {
  const { host } = stand(() => ({ ok: true, reply: {} }));
  const link = host.open(turn);
  await assert.rejects(link.exchange({ job: link.job, command: { kind: 'poll' } }), EngineLinkRefused);
});
