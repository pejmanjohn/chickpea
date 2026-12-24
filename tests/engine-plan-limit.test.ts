import { claudeSource, codexSource, transport } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { occurrenceId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall, EngineReport } from '../src/sandbox/native/engine-contract.ts';
import { occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { binding, defaultBody as body, endpoint, headers } from './fixtures/codex/request.ts';
import { setup, startCommand, turn } from './fixtures/engine-container.ts';

const messages = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const refused = {
  seq: 1, state: 'unknown', responseId: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  refusal: { v: 1, kind: 'plan_limit' },
} as const;
const command = { ...startCommand, turn: { ...startCommand.turn, reads: binding.tools } };

function occurrence(t: TestContext, engine: 'codex' | 'claude-code' = 'claude-code') {
  const f = setup(t);
  f.container.state.holdTools = true;
  const target = {
    occurrenceId: occurrenceId('run_test'), instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
    agentId: turn.agentId, runsAsMembershipId: 'member_owner', engine,
    model: engine === 'codex' ? 'openai/gpt-5.5' : 'anthropic/claude-sonnet-4-6',
    firstJobId: randomUUID(), expiresAt: f.clock.now + 600_000,
  };
  const sandbox = { engineLink: f.link };
  const onPlanLimit = t.mock.fn(async () => {});
  const host = occurrenceHost(undefined, target, { sandbox, onPlanLimit });
  host.authorizeSource(engine === 'codex' ? codexSource : claudeSource);
  const session = host.open();
  const start = async () => {
    await session.exchange({ job: session.job, command });
    await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
    return f.container.launches[0]!.placeholder;
  };
  return { ...f, start, target, host, session, sandbox, onPlanLimit };
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' stores only the plan limit enum before returning a fixed error, never on a transient or client refusal', async t => {
    const codex = engine === 'codex';
    const limits = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour' };
    const cases: [number, string, Record<string, string>, string, boolean][] = [
      [429, 'rate_limit_error', {}, 'quota exhausted', false],
      [429, 'rate_limit_error', { 'anthropic-ratelimit-unified-status': 'rejected' }, '', false],
      [429, 'rate_limit_error', { ...limits, 'anthropic-ratelimit-unified-status': 'allowed_warning',
        'anthropic-ratelimit-unified-overage-status': 'rejected' }, '', false],
      [429, 'rate_limit_error', limits, 'Third-party apps now draw from your extra usage', false],
      [429, 'rate_limit_error', limits, 'only authorized for use with Claude Code', false],
      [429, 'authentication_error', limits, '', false],
      [500, 'usage_limit_reached', {}, '', false],
      [429, 'usage_limit_reached', {}, 'private', codex],
      [429, 'rate_limit_error', limits, 'private', !codex],
    ];
    for (const [status, type, responseHeaders, message, limited] of cases) {
      const f = occurrence(t, engine);
      const placeholder = await f.start();
      const send = engineOutbound({ now: Date.now, async fetch() {
        if (limited) {
          const delayed = new ReadableStream({
            start(controller) {
              const timer = setTimeout(() => {
                if (controller.desiredSize === null || controller.desiredSize === 0) return;
                controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { type, message } })));
                controller.close();
              }, 1_100);
              t.after(() => clearTimeout(timer));
            },
          });
          return new Response(delayed, { status, headers: responseHeaders });
        }
        return Response.json({ error: { type, message } }, { status, headers: responseHeaders });
      } });
      const request = new Request(codex ? endpoint : 'https://api.anthropic.com' + messages.url, {
        method: 'POST', body: JSON.stringify(codex ? body : messages.body),
        headers: { ...codex ? headers : messages.headers, authorization: 'Bearer ' + placeholder },
      });
      const response = await send(request, {
        ENGINE: { idFromString: String, get: () => ({ engineEgress: f.rawEgress }) },
        ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
        NATIVE_ENGINE_CLAUDE_TOKEN: 'fixture', NATIVE_ENGINE_CODEX_AUTH: '{"accessToken":"fixture","accountId":"test"}',
      }, { containerId: 'a'.repeat(64), engine });
      assert.equal(response.status, status);
      assert.equal(f.storage.synced, true);
      assert.deepEqual(f.grant()?.report?.refusal, limited ? refused.refusal : undefined, type);
      if (limited) assert.deepEqual(f.grant()?.report, refused);
      assert.deepEqual(await response.json(), { type: 'error', error: { type: 'api_error', message: 'The model request failed.' } });
      await f.host.stop();
    }
  });
}

test('only the spent occurrence sequence can close future permits and replacements with a plan refusal', async t => {
  const f = occurrence(t);
  const placeholder = await f.start();
  const report = (value: EngineReport) => f.egress({ op: 'report', placeholder, report: value });
  assert.equal((await report(refused)).allow, false);
  assert.equal((await f.egress({ op: 'spend', model: turn.apiModel, placeholder })).allow, true);
  for (const invalid of [{ seq: 3 }, { refusal: { ...refused.refusal, text: 'private' } }, { state: 'final' }]) {
    assert.equal((await report({ ...refused, ...invalid } as EngineReport)).allow, false);
  }
  assert.equal((await report(refused)).allow, true);
  const { refusal, ...unknown } = refused;
  assert.equal((await report(unknown)).allow, false);
  assert.deepEqual(f.grant()?.report, refused);
  const { job } = f.session;
  await assert.rejects(f.session.exchange({ job, command: { kind: 'permit', seq: 3 } }));
  assert.equal((await f.egress({ op: 'spend', model: turn.apiModel, placeholder })).allow, false);
  for (const kind of ['stop', 'erase'] as const) await f.session.exchange({ job, command: { kind } });
  assert.deepEqual(f.host.takeReport(), refused);
  const next = f.host.open();
  await assert.rejects(next.exchange({ job: next.job, command }));
  assert.equal(f.container.launches.length, 1);
});

for (const outcome of ['lost CLI', 'confirmed cleanup']) {
  test('only the exact scheduled observer recovers usage after ' + outcome, async t => {
    const f = occurrence(t);
    const placeholder = await f.start();
    await f.egress({ op: 'spend', model: turn.apiModel, placeholder });
    await f.egress({ op: 'report', placeholder, report: refused });
    if (outcome === 'lost CLI') f.container.state.running = false;
    else for (const kind of ['stop', 'erase'] as const) await f.session.exchange({ job: f.session.job, command: { kind } });
    await f.host.release();
    assert.equal(f.onPlanLimit.mock.callCount(), 1);
    f.restart();
    await f.deps.store.rearm();
    const retry = occurrenceHost(undefined, f.target, { sandbox: f.sandbox });
    assert.equal(await retry.stop(), true);
    assert.deepEqual(retry.takeReport(), refused);
    const stale = occurrenceHost(undefined, { ...f.target, submissionId: randomUUID() }, { sandbox: f.sandbox });
    await stale.stop();
    assert.equal(stale.takeReport(), undefined);
    const wrong = occurrenceHost(undefined, { ...f.target, firstJobId: randomUUID() }, { sandbox: f.sandbox });
    assert.equal(await wrong.stop(), false);
    assert.equal(wrong.takeReport(), undefined);
    assert.equal((await f.link({ op: 'exchange', request: { job: f.session.job, command: { kind: 'erase' } } })).ok, outcome === 'confirmed cleanup');
  });
}

test('an occurrence needs a versioned claim in both directions before permit one', async t => {
  const f = occurrence(t);
  const call = { op: 'claim', turn: f.host.turn, request: { job: f.session.job, command } } as const;
  assert.equal((await f.link(call)).ok, false);
  assert.equal(f.container.launches.length, 0);
  const sent: EngineLinkCall[] = [];
  const peer = occurrenceHost(undefined, f.target, { sandbox: { async engineLink(call) {
    sent.push(call);
    return { ok: true, spent: 0, sourceVersion: 1, bindingDigest: claudeSource.bindingDigest };
  } } });
  peer.authorizeSource!(claudeSource);
  const old = peer.open();
  await assert.rejects(old.exchange({ job: old.job, command }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.op === 'claim' && sent[0].occurrenceReport === 1);
});

test('Slack accepts both the plan limit report and an older companion’s unknown usage', async t => {
  const { refusal, ...legacy } = refused;
  for (const report of [refused, legacy]) {
    const f = setup(t);
    const { placeholder } = await f.started();
    assert.deepEqual(await f.egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: true, seq: 1 });
    assert.equal((await f.egress({ op: 'report', placeholder, report })).allow, true);
    assert.deepEqual(f.grant()?.report, report);
  }
});
