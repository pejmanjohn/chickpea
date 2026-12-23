import type { EngineLaunch } from '../src/sandbox/native/daemon-protocol.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { EngineLinkCall, EngineLinkRefusal, EngineReport } from '../src/sandbox/native/engine-contract.ts';
import { authorizeEgress, ENGINE_GRANT_MAX_MS, launchGrant } from '../src/sandbox/native/engine-grant.ts';
import { scopeOf } from './fixtures/workspace-source.ts';
import { setup, jobFor, scopedCall, turn, startCommand, type Job } from './fixtures/engine-container.ts';

const usage = { input: 40, output: 1, cacheRead: 0, cacheWrite: 0 };

function firstPermit() {
  const now = Date.now();
  const job = jobFor(now + 60_000);
  const claim = scopedCall({ op: 'claim', turn, request: { job, command: startCommand },
    attachBy: now + 10_000, consumer: randomUUID() }, now);
  assert.ok(claim.op === 'claim' && claim.source);
  const grant = launchGrant(claim, 'fixture', job.expiresAt);
  assert.ok(typeof grant !== 'string');
  grant.permittedSeq = 1;
  const spend = { op: 'spend' as const, placeholder: grant.placeholder, model: turn.apiModel,
    seq: 1, ...scopeOf(claim.source), seal: '0'.repeat(64) };
  return { grant, spend, now };
}

for (const missing of ['consumer', 'attachBy'] as const) test('a stale seal gives no hint without ' + missing, () => {
  const { grant, spend, now } = firstPermit();
  delete grant[missing];
  assert.deepEqual(authorizeEgress(grant, spend, now), { allow: false });
});

test('a stale seal gives no hint for an outstanding second permit', () => {
  const { grant, spend, now } = firstPermit();
  grant.spent = grant.spentSeq = 1;
  grant.permittedSeq = 2;
  assert.deepEqual(authorizeEgress(grant, { ...spend, seq: 2 }, now), { allow: false });
});

test('the source window ends at 15 seconds even when the grant outlives it', () => {
  const { grant, spend, now } = firstPermit();
  assert.ok(grant.expiresAt > now + 15_000);
  const before = structuredClone(grant);
  assert.deepEqual(authorizeEgress(grant, spend, now + 14_999),
    { allow: false, resealed: { v: 1, seal: grant.seal } });
  assert.deepEqual(authorizeEgress(grant, spend, now + 15_000), { allow: false });
  const current = { ...spend, seal: grant.seal };
  assert.deepEqual(authorizeEgress(grant, current, now + 15_000), { allow: false });
  assert.deepEqual(grant, before);
  assert.ok(authorizeEgress(grant, current, now + 14_999).allow);
});

test('a usage report must carry the seal that spent the permit', () => {
  const { grant, spend, now } = firstPermit();
  assert.ok(authorizeEgress(grant, { ...spend, seal: grant.seal }, now).allow);
  const report = { op: 'report' as const, placeholder: grant.placeholder, ...scopeOf(grant.source!),
    report: { seq: 1, responseId: 'msg', state: 'final' as const, usage } };
  assert.deepEqual(authorizeEgress(grant, { ...report, seal: spend.seal }, now), { allow: false });
  assert.equal(grant.report, undefined);
  assert.ok(authorizeEgress(grant, report, now).allow);
});

test('a caller expiry shorter than the clamp is kept', async (t) => {
  const { egress, started, clock } = setup(t);
  const { placeholder } = await started(jobFor(clock.now + 10_000));
  clock.now += 9_999;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 1 });
  clock.now += 1;
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
});

test('a repeated start keeps the grant, its counts and its placeholder', async (t) => {
  const { link, egress, started, container } = setup(t);
  const { job, placeholder } = await started();
  const sent = container.calls.posted.length;
  assert.equal((await link({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok, true);
  assert.equal(container.calls.posted.length, sent, 'a repeated first permit is status only');
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq: 1 });

  const repeated = await link({ op: 'claim', turn, request: { job, command: startCommand } });
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  const starts = container.calls.posted.filter(({ kind }) => kind === 'prepare') as Array<{ launch: EngineLaunch }>;
  assert.deepEqual(starts.map(({ launch }) => launch.placeholder), [placeholder], 'no second preparation or projection on retry');
  assert.equal(container.launches.length, 1);
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: true, seq: 1 }, 'the running CLI keeps a bearer that matches');
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false }, 'the repeat did not reset the spend count');
});

test('a spend needs an unspent permit, the grant model and the placeholder, and a replayed permit adds none', async (t) => {
  const { egress, progress, started } = setup(t);
  const { job, placeholder } = await started();
  const spend = (overrides: { placeholder?: string; model?: string } = {}) =>
    egress({ op: 'spend', placeholder, model: turn.apiModel, ...overrides });

  assert.deepEqual(await spend({ model: 'claude-opus-4-7' }), { allow: false });
  assert.deepEqual(await spend({ model: 'anthropic/claude-sonnet-4-6' }), { allow: false });
  for (const wrong of [placeholder.slice(0, -1) + (placeholder.endsWith('0') ? '1' : '0'), placeholder + '0', placeholder.slice(0, -1), '']) {
    assert.deepEqual(await spend({ placeholder: wrong }), { allow: false }, `placeholder ${wrong.length} characters long`);
  }
  assert.deepEqual(await spend(), { allow: true, seq: 1 }, 'the refusals above spent nothing');
  assert.deepEqual(await spend(), { allow: false }, 'the permit sent twice counted once');

  assert.ok((await egress({ op: 'report', placeholder, report: { seq: 1, state: 'final', responseId: 'msg', usage } })).allow);
  assert.deepEqual(await progress(job, { kind: 'poll' }),
    { kind: 'read', seq: 2, name: 'lookup', args: { order: '43' }, callId: 'toolu_1' });
  await progress(job, { kind: 'result', seq: 2, output: 'shipped' });
  assert.deepEqual(await progress(job, { kind: 'poll' }), { kind: 'model', seq: 3 });
  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await spend(), { allow: true, seq: 3 });
});

test('an unused permit cannot be spent after the final answer reaches the coordinator', async t => {
  const { started, progress, egress } = setup(t);
  const { job, placeholder } = await started();
  await progress(job, { kind: 'result', seq: 2, output: 'shipped' });
  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await progress(job, { kind: 'poll' }), { kind: 'answer', text: 'Order 43: shipped' });
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
});

test('a usage report is stored for a spent permit and returned with the next exchange', async (t) => {
  const { link, egress, started } = setup(t);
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

test('a spend needs a permit newer than the last spend, so permits that were not spent never add up', async (t) => {
  const { egress, progress, started, container } = setup(t);
  container.state.holdTools = true;
  const { job, placeholder } = await started();
  const spend = () => egress({ op: 'spend', placeholder, model: turn.apiModel });

  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await spend(), { allow: true, seq: 3 }, 'a replayed older permit did not displace the newer one');
  assert.deepEqual(await spend(), { allow: false }, 'two permits with no request between them allow one request');

  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await spend(), { allow: false }, 'a replayed permit does not reopen the latch');

  await progress(job, { kind: 'permit', seq: 5 });
  assert.deepEqual(await spend(), { allow: true, seq: 5 });
});

test('a replacement launch takes over its turn\'s grant with a new placeholder, the first expiry and the turn\'s counts', async (t) => {
  const { link, egress, started, replaced, grant, container, clock } = setup(t);
  // Leave the replacement within the workspace permit's 15 second freshness window.
  const first = await started(jobFor(clock.now + 70_000));
  assert.deepEqual(await egress({ op: 'spend', placeholder: first.placeholder, model: turn.apiModel }), { allow: true, seq: 1 });
  const report: EngineReport = { seq: 1, responseId: 'msg_1', state: 'final', usage };
  assert.deepEqual(await egress({ op: 'report', placeholder: first.placeholder, report }), { allow: true, seq: 1 });

  clock.now += 60_000;
  const second = await replaced(first.job);
  assert.equal(second.result.ok && second.result.spent, 1, 'the turn count survives a replacement');
  assert.equal(second.result.ok && second.result.report, undefined, 'the replaced launch\'s report answers no permit of this one');
  assert.notEqual(second.placeholder, first.placeholder);
  assert.equal(grant()?.expiresAt, first.job.expiresAt);
  assert.equal(grant()?.spentSeq, 0);
  assert.deepEqual(container.launches.map(({ restore }) => restore), [undefined, undefined]);
  assert.deepEqual(container.launches.map(({ maxModelRequests }) => maxModelRequests), [65_536, 65_535], 'a launch may ask for what the turn has left');

  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: false }, 'the replaced CLI\'s bearer matches nothing');
  assert.deepEqual(await link({ op: 'exchange', request: { job: first.job, command: { kind: 'permit', seq: 9 } } }), { ok: false, reason: 'no_grant' });
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 1 }, 'permit numbers start again');
  assert.deepEqual(await egress({ op: 'report', placeholder: second.placeholder, report }), { allow: false }, 'this launch has spent nothing yet');

  const repeated = await link({ op: 'claim', turn, request: { job: second.job, command: startCommand }, replaces: first.job.submissionId });
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 1 }, 'a repeated replacement start keeps its grant');
  assert.equal(grant()?.launches, 2);

  clock.now = first.job.expiresAt - 1;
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
    ['no replaces', { op: 'claim', turn, request: request() }, 'busy'],
    ['a wrong replaces', { op: 'claim', turn, request: request(), replaces: randomUUID() }, 'busy'],
    ['another turn', { op: 'claim', turn: { ...turn, flueSubmissionId: 'flue_2' }, request: request(), replaces }, 'busy'],
    ['a later expiry', { op: 'claim', turn, request: request(first.job.expiresAt + 1), replaces }, 'busy'],
  ];
  for (const [name, call, reason] of refused) {
    assert.deepEqual(await link(call), { ok: false, reason }, name);
    assert.deepEqual(grant(), before, name);
  }
  assert.equal(container.launches.length, 1, 'no refused start reached the daemon');
  assert.deepEqual(await egress({ op: 'check', placeholder: first.placeholder }), { allow: true, seq: 1 });

  clock.now += ENGINE_GRANT_MAX_MS;
  assert.deepEqual(await link({ op: 'claim', turn, request: request(), replaces }), { ok: false, reason: 'expired' });
  await link({ op: 'release', turn, first: first.job, opened: [replaces] });
  assert.equal(grant(), undefined);
});

test('a fourth launch works and the cumulative launch ceiling still binds', async (t) => {
  const { link, egress, started, replaced, grant, container } = setup(t);
  const first = await started();
  const second = await replaced(first.job);
  const third = await replaced(second.job);
  assert.equal(grant()?.launches, 3);
  const fourthLaunch = await replaced(third.job);
  assert.equal(grant()?.launches, 4);
  grant()!.launches = 65_537;
  const before = structuredClone(grant());

  const fifth = { job: jobFor(fourthLaunch.job.expiresAt), command: startCommand };
  assert.deepEqual(await link({ op: 'claim', turn, request: fifth, replaces: fourthLaunch.job.submissionId }), { ok: false, reason: 'launch_limit' });
  assert.deepEqual(grant(), before);
  assert.equal(container.launches.length, 4);
  assert.deepEqual(await egress({ op: 'check', placeholder: fourthLaunch.placeholder }), { allow: true, seq: 1 }, 'the fourth launch keeps its grant');
});

test('a turn spends at most 65,536 model requests over all its launches', async (t) => {
  const { egress, progress, started, replaced, grant, container } = setup(t);
  container.state.holdTools = true;
  async function requests(job: Job, placeholder: string, count: number) {
    for (let seq = 1; seq < 2 * count; seq += 2) {
      if (seq > 1) await progress(job, { kind: 'permit', seq });
      assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq });
    }
  }
  const first = await started();
  await requests(first.job, first.placeholder, 20);
  const second = await replaced(first.job);
  assert.equal(grant()?.spent, 20);
  grant()!.spent = 65_536 - 12;
  await requests(second.job, second.placeholder, 12);
  assert.equal(grant()?.spent, 65_536);

  await progress(second.job, { kind: 'permit', seq: 25 });
  assert.deepEqual(await egress({ op: 'spend', placeholder: second.placeholder, model: turn.apiModel }), { allow: false }, 'the first excess request');
  assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: true, seq: 25 });

  const third = await replaced(second.job);
  assert.equal(container.launches.at(-1)!.maxModelRequests, 1, 'the daemon takes no launch of zero requests');
  assert.deepEqual(await egress({ op: 'spend', placeholder: third.placeholder, model: turn.apiModel }), { allow: false },
    'another launch does not reopen the count');
  assert.equal(grant()?.spent, 65_536);
});

test('a replacement forwards its completed calls and previous answer without persisting them on the grant', async (t) => {
  const { link, started, progress, container, grant } = setup(t);
  const first = await started();
  await progress(first.job, { kind: 'stop' });
  await progress(first.job, { kind: 'erase' });
  const restore = [{ name: 'update_agent_memory', callId: 'toolu_1', args: { body: 'Note' }, output: '{"ok":true}' }];
  const request = { job: jobFor(first.job.expiresAt), command: startCommand };
  const restoredFileCheck = { previousAnswer: 'I saved the note.', continuation: 'Check files.' };
  assert.equal((await link({ op: 'claim', turn, request, replaces: first.job.submissionId, restore, restoredFileCheck })).ok, true);
  assert.deepEqual(container.launches.map((launch) => launch.restore), [undefined, restore]);
  assert.deepEqual(container.launches.map((launch) => launch.fileCheck), [undefined, restoredFileCheck]);
  assert.doesNotMatch(JSON.stringify(grant()), /saved the note|Check files|toolu_1/);
  // The restore is still parked. Claim it so stopSessions can reach its worker.
  await progress(request.job, { kind: 'permit', seq: 1 });
});

test('a changed retry cannot replace the prompt and a late report cannot overwrite a newer response', async t => {
  const { started, link, progress, egress, storage, container } = setup(t);
  container.state.holdTools = true;
  const { job, placeholder } = await started();
  const command = { ...startCommand, turn: { ...startCommand.turn, message: 'Conflicting' } };
  assert.equal((await link({ op: 'claim', turn, request: { job, command } })).ok, false);
  assert.doesNotMatch(JSON.stringify(storage.value), /Order\?|Conflicting/);
  const report = (seq: number, state: EngineReport['state']) => egress({
    op: 'report', placeholder, report: { responseId: 'msg', seq, state, usage },
  });
  for (const seq of [1, 3]) {
    if (seq > 1) await progress(job, { kind: 'permit', seq });
    await egress({ op: 'spend', placeholder, model: turn.apiModel });
    assert.ok((await report(seq, 'final')).allow);
    assert.ok(!(await report(seq, 'started')).allow);
  }
  assert.ok(!(await report(1, 'final')).allow);
});

test('the grant binds the prior transcript but retains only its digest', async t => {
  const { link, grant, clock, container } = setup(t);
  const job = jobFor(clock.now + 15_000);
  const claim = (text: string) => link({ op: 'claim', turn, request: { job, command: { ...startCommand, turn: {
    ...startCommand.turn, history: { omitted: 0, items: [{ role: 'assistant', text }] },
  } } } });
  assert.ok((await claim('private receipt')).ok, 'a history field is accepted on the start');
  assert.ok((await claim('private receipt')).ok);
  assert.equal((await claim('different receipt')).ok, false);
  assert.equal(container.launches.length, 1);
  assert.doesNotMatch(JSON.stringify([grant(), container.calls.posted.filter(call => call.kind === 'prepare')]), /private receipt/);
});

test('hosted Codex grants fence installations, the source window and access expiry at spend', async () => {
  const { hostedSource } = await import('./fixtures/hosted-claude.ts');
  const { engineSandboxId } = await import('../src/sandbox/native/engine-config.ts');
  const { sourceGeneration } = await import('../src/sandbox/native/engine-source-contract.ts');
  const source = await hostedSource('a', 'a', 'openai');
  const subject = { ...turn, engine: 'codex' as const, apiModel: 'gpt-6.1-terra',
    installation: 'a', connection: sourceGeneration(source) };
  const job = { ...jobFor(), hostId: engineSandboxId(turn.turnJobId, 'a'), harness: 'codex',
    fundingId: 'openai/', model: 'openai/' + subject.apiModel };
  const claim = { op: 'claim' as const, turn: subject, source, deploymentId: 'a', installationId: 'a',
    request: { job, command: startCommand } };
  const grant = launchGrant(claim, 'fixture', job.expiresAt);
  assert.ok(typeof grant !== 'string');
  grant.permittedSeq = 1;
  const spend = { op: 'spend' as const, installationId: 'a', placeholder: grant.placeholder,
    model: subject.apiModel, seq: 1, ...scopeOf(source) };
  assert.equal(authorizeEgress(grant, { ...spend, installationId: 'b' }).allow, false);
  assert.equal(authorizeEgress(grant, spend, source.authorizedAt + 15_000).allow, false);
  assert.ok(authorizeEgress(structuredClone(grant), spend, source.authorizedAt + 14_999).allow);
  const expiresAt = source.authorizedAt + 1000;
  const short = launchGrant({ ...claim, source: { ...source, expiresAt } }, 'fixture', job.expiresAt);
  assert.ok(typeof short !== 'string');
  short.permittedSeq = 1;
  const next = { ...spend, placeholder: short.placeholder, seal: short.seal };
  assert.equal(authorizeEgress(short, next, expiresAt).allow, false);
  assert.ok(authorizeEgress(short, next, expiresAt - 1).allow);
});
