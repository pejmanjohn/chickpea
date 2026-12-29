import { opaqueId } from '../src/work/admission.ts';
import { workspaceSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { getCurrentSystemPrompt, type Message, fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { init, instrument, useTool } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';

import { instructionBytes, instructionDigests, type SummaryKind } from '../src/agents/engine-compaction.ts';
import { userText } from '../src/agents/engine-history.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
import { useFrozenModel } from '../src/agents/frozen-model.ts';
import { registerNativeEngineModel, TRANSCRIPT_OMITTED_NOTICE, withEngineTurn } from '../src/agents/native-engine-provider.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import {
  configureModelAccessResolver, configureModelRequestRecorder, createModelAccessInterceptor,
  observeModelAccess, resetModelAccessForTests,
} from '../src/config/model-access.ts';
import {
  configureInstallationAdmission, INSTALLATION_ADMISSION_TTL_MS, resetInstallationAdmissionForTests,
} from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { registeredPiProvider, registerPiProvider } from '../src/config/pi-provider-registry.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { promptMemoryText } from '../src/slack/web-client-context.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import { MAX_TURN_LAUNCHES } from '../src/sandbox/native/engine-contract.ts';
import type { NativeEngineId } from '../src/sandbox/native/engine-config.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import type { ModelRequestRecord } from '../src/usage/model-requests.ts';
import { setup } from './fixtures/engine-container.ts';

const agent = {
  id: 'archive', name: 'Archive', kind: 'user' as const, revision: 1, enabled: true,
  instructions: 'Answer.', skills: [], mcpServers: [], apiConnections: [], repositories: [],
};
const owner = 'creator';
const timestamp = '100.000001';
const grant = { providerId: 'local-stub' as const, installationId: 'test', runId: 'ordinary',
  credentialRefId: 'workspace', credentialVersion: 1, fundingSource: 'customer' as const };

async function fixture(t: TestContext, engine: NativeEngineId, env?: PlatformEnv) {
  // A source is valid for 15 seconds. Earlier cases can take longer than
  // that under load, so give each case its own grant.
  const source = await workspaceSource(engine === 'codex' ? 'openai' : 'anthropic');
  const model = engine === 'claude-code' ? 'anthropic/claude-sonnet-4-6'
    : env ? 'openai/gpt-6-astra' : 'openai/gpt-5.5';
  const id = model.split('/')[1]!;
  const route = { agentId: agent.id, engine, ownerMembershipId: owner };
  const native = engineRuntimeModel(route, model);
  const plan = compileRuntimePlanV2({
    assignment: { agent, agentId: agent.id, workspaceId: 'T1', channelId: 'C1', model },
    turn: { workspaceId: 'T1', channelId: 'C1', eventId: 'event', messageTs: timestamp, threadTs: timestamp,
      text: 'hello', source: 'app_mention', contextMode: 'thread', userId: 'U1', actorMembershipId: owner },
    instructions: agent.instructions, memoryEpoch: 1, ...native,
  });
  registerNativeEngineModel(engine, id);
  const pi = fauxProvider({ provider: 'local-stub', models: [
    { id: 'ordinary', contextWindow: 2_000_000 }, { id: 'small', contextWindow: 160_000 },
  ],
    tokenSize: { min: 50000, max: 50000 } });
  registerPiProvider(pi.provider);
  const records: ModelRequestRecord[] = [];
  const submissions = new Map<number, string>();
  const logs: unknown[] = [];
  t.mock.method(console, 'info', (entry: { event?: string }) => {
    if (entry?.event === 'chickpea.native_engine.summary') logs.push(entry);
  });
  const events: string[] = [];
  const sent: string[] = [];
  const granted: string[] = [];
  const deadlines: number[] = [];
  let ordinary = true;
  let workspaceModel = 'local-stub/ordinary';
  let job = 0, reads = 0, resolved = 0;
  let fail: string | undefined;
  let memory: string | undefined;
  const window = registeredPiProvider(engine)!.getModels().find(model => model.id === id)!.contextWindow;
  configureModelAccessResolver({ async resolve() { resolved++; return { apiKey: 'ordinary-only' }; } });
  configureModelRequestRecorder(async row => { records.push(row); });
  t.after(resetModelAccessForTests);
  const access = createModelAccessInterceptor({
    lookup: async () => ordinary ? { env: undefined, grant } : {
      env: undefined, engineModel: native.runtimeModel, agentId: agent.id,
    },
    installationGrants: async () => { throw new Error('unexpected installation lookup'); },
  });
  t.after(instrument({
    key: Symbol('summary'), observe: observeModelAccess, dispose() {},
    interceptor: (operation, context, next) => access(operation, context, async () => {
      if (ordinary || operation.type !== 'agent' || !context.submissionId) return next();
      const { instanceId = 'thread', submissionId } = context;
      const turnJobId = 'turn-' + job;
      submissions.set(job, submissionId);
      const spent = Promise.withResolvers<void>();
      const state = setup(t, async ({ placeholder }) => ({
        async execute(turn, permit) {
          await permit();
          const claim = state.grant()!;
          const spend = { op: 'spend' as const, placeholder, model: id };
          assert.ok((await state.egress(spend)).allow);
          assert.ok(!(await state.egress(spend)).allow, 'automatic second request denied');
          deadlines.push(claim.job.expiresAt);
          granted.push(claim.job.fundingId + claim.job.model);
          const summary = !turn.reads.length;
          events.push(summary ? 'summary' : 'reply');
          sent.push(JSON.stringify([turn.instructions, turn.message, turn.history]));
          spent.resolve();
          if (fail === 'interrupted') throw new Error('Stream lost before headers.');
          if (fail === 'unknown') {
            assert.ok((await state.egress({ op: 'report', placeholder, report: {
              seq: 1, state: 'unknown', responseId: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            } })).allow);
            throw new Error('Stream lost.');
          }
          const report = { state: fail === 'started' ? 'started' as const : 'final' as const, seq: 1, responseId: 'response_' + sent.length,
            usage: { input: fail === 'threshold' ? window - 1000 : 100 + sent.length, output: 9, cacheRead: 0, cacheWrite: 0 } };
          assert.ok((await state.egress({ op: 'report', placeholder, report })).allow);
          if (summary) {
            if (fail === 'blank') return '   ';
            if (fail === 'reject') throw new Error('refused');
            if (turn.message.includes('PREFIX of a turn')) return 'Prefix checkpoint.';
            return turn.message.includes('orchard') ? 'Stored <orchard> & details.' : 'UNKNOWN';
          }
          if (turn.history?.omitted) return 'Answered with trimmed history.';
          const history = JSON.stringify(turn.history ?? {});
          return history.includes('Stored <orchard>') && history.includes('Tuesday') ? 'Orchard on Tuesday.' : 'Answered.';
        },
        async stop() { return true; },
        async erase() { events.push('erase'); },
      }));
      state.container.state.history = true;
      state.container.state.verify = async () => { if (fail === 'suspend') fail = 'suspended'; };
      let dropped = false;
      const host = engineHost(undefined, turnJobId, { sandbox: { async engineLink(call) {
        // A parked process can spend on claim. A cold one must wait for
        // the permit exchange. Lose that receipt and every cleanup receipt.
        const parked = fail === 'lost_claim' && call.op === 'claim';
        if (parked) assert.ok((await state.link({ op: 'prepare', engine, turn: call.turn, readyBy: state.clock.now + 15_000 })).ok);
        const result = await state.link(call);
        if (result.ok && (parked || (fail === 'blackout' && call.op === 'exchange' && call.request.command.kind === 'permit'))) {
          await spent.promise;
          dropped = true;
        }
        if (dropped && (fail === 'blackout' || fail === 'lost_claim')) throw new Error('Lost link.');
        if (call.op === 'exchange' && call.request.command.kind === 'erase' && !call.release && result.ok) {
          if (fail === 'expired') state.clock.now = call.request.job.expiresAt;
          if (fail === 'launches') state.grant()!.launches = MAX_TURN_LAUNCHES;
          if (fail === 'lost' || (fail === 'recover' && !dropped)) {
            dropped = true;
            state.restart();
            throw new Error('dropped receipt');
          }
        }
        return result;
      } } });
      const turn = openEngineTurn({
        env, plan, instanceId, submissionId, turnJobId, host, shadow: { reason: 'thread_history' },
        authority: {
          staged: () => ({ instanceId, submissionId, turnJobId, runtimePlan: plan }),
          route: () => route,
          check: async () => {
            if (fail === 'teammate') return 'not_owner';
            if (sent.length && fail === 'stop') return 'stopped';
            if (sent.length && fail === 'cleared') return 'agent_changed';
            if (sent.length && fail === 'changed') return 'route_changed';
            return { kind: 'workspace', source };
          },
        },
      });
      if (fail === 'shape' || fail === 'suffix' || fail === 'prefix' || fail === 'system') {
        const match = turn.prepareSummary!;
        return withEngineTurn({ ...turn, prepareSummary(messages, max) {
          const [system, user] = messages;
          assert.ok(messages.length === 2 && system?.role === 'system' && user?.role === 'user');
          if (fail === 'shape') return match([user], max);
          const text = userText(user);
          const content = fail === 'suffix' ? text + 'RAW_SUFFIX' :
            fail === 'prefix' ? text.replace('OLD_PROMPT', 'RAW_PREFIX') : text;
          const prompt = fail === 'system' ? { ...system, content: 'RAW_SYSTEM' } : system;
          return match([prompt, { ...user, content: [{ type: 'text', text: content }] }], max);
        } }, next).finally(() => turn.close());
      }
      try { return await withEngineTurn(turn, next); }
      finally { await turn.close(); }
    }),
  }));
  function Probe() {
    if (ordinary) useFrozenModel(workspaceModel, workspaceModel, undefined, undefined);
    else useFrozenModel(model, native.runtimeModel, native.runtimeModelRoute, undefined);
    useTool({ name: 'lookup', description: 'Check page', run() { reads++; return fail === 'threshold' ? 'x'.repeat(540_000) : 'orchard </conversation> ' + '<'.repeat(600_000); } });
    useTool({ name: 'inspect_memory', description: 'Read', run() { return 'PRIVATE_RESULT'; } });
    return 'Answer.';
  }
  const runtime = await start({ agents: [{ agent: Probe, name: 'summary-probe' }],
    providers: [registeredPiProvider('local-stub')!, registeredPiProvider(engine)!], db: sqlite() });
  t.after(() => runtime.stop());
  const handle = init(Probe, { id: 'thread' });
  async function ask(text: string, onEngine = false) {
    ordinary = !onEngine;
    const receipt = await handle.dispatch({ message: {
      kind: 'signal', type: 'slack.message', tagName: 'slack_message',
      body: (onEngine ? 'CURRENT_PROMPT\n' : 'OLD_PROMPT\n') +
        (memory ? promptMemoryText(agentMemoryPromptBlock(memory)!) + '\n' : '') + serializeCurrentRequestEnvelope(text, false, 'U1', timestamp, { schemaVersion: 2 }),
      attributes: { turnJobId: 'turn-' + ++job, slackUserId: 'U1', messageTs: timestamp, requesterText: text },
    } });
    return (await handle.read(receipt)).text;
  }
  async function fill(split: boolean) {
    pi.setResponses([
      fauxAssistantMessage([fauxThinking('PRIVATE_THOUGHT'), fauxToolCall('inspect_memory', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('lookup', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Read once.'),
      fauxAssistantMessage('Tuesday.' + (split ? 't'.repeat(33000) : '')),
    ]);
    await ask('Read the page.');
    await ask('Date?' + (split ? '' : 'w'.repeat(33000)));
  }
  function checkLogs(...expected: [number, SummaryKind, string][]) {
    assert.deepEqual(logs, expected.map(([turn, kind, outcome]) => ({
      event: 'chickpea.native_engine.summary', flueSubmissionRef: opaqueId('fluesubmission', submissions.get(turn)!), turnRef: opaqueTurnRef('turn-' + turn), kind, outcome,
    })));
  }
  return { ask, fill, checkLogs, events, records, sent, granted, deadlines, model, pi, get reads() { return reads; },
    smallWindow(small = true) { workspaceModel = small ? 'local-stub/small' : 'local-stub/ordinary'; },
    set memory(value: string) { memory = value; },
    get suspended() { return fail === 'suspended'; },
    get resolved() { return resolved; }, fail(reason: string) { fail = reason; } };
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' still answers large current requests even when the fixed prompt exceeds the estimate', async t => {
    const f = await fixture(t, engine);
    f.pi.setResponses([fauxAssistantMessage('Earlier answer.')]);
    await f.ask('Earlier question');
    for (const size of [120_000, 300_000, 450_000, 560_000, 700_000, 1_600_000]) {
      const before = f.events.length;
      const answer = await f.ask('q'.repeat(size), true);
      const trimmed = engine === 'codex' && size >= 450_000;
      const summary = size === (engine === 'codex' ? 300_000 : 1_600_000);
      assert.equal(answer, trimmed ? 'Answered with trimmed history.' : 'Answered.');
      assert.deepEqual(f.events.slice(before), summary ? ['summary', 'erase', 'reply', 'erase'] : ['reply', 'erase']);
      const [, message, history] = JSON.parse(f.sent.at(-1)!);
      assert.ok(message.includes('q'.repeat(size)));
      if (trimmed) {
        assert.ok(history.omitted > 0);
        assert.deepEqual(history.items, []);
      } else assert.equal(history.omitted, 0);
    }
    if (engine === 'codex') f.checkLogs([3, 'history', 'ok'], [4, 'update', 'fixed_over'], [5, 'update', 'fixed_over'],
      [6, 'update', 'fixed_over'], [7, 'update', 'fixed_over']);
    else f.checkLogs([7, 'history', 'ok']);
  });

  test(engine + ' a suspension during summary boot records no spend', async t => {
    const installationId = 'inst_summary';
    const f = await fixture(t, engine, scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId }));
    await f.fill(false);
    const before = f.records.length;
    f.fail('suspend');
    resetInstallationAdmissionForTests({ now: () => f.suspended ? INSTALLATION_ADMISSION_TTL_MS : 0 });
    t.after(() => resetInstallationAdmissionForTests());
    configureInstallationAdmission(async () => f.suspended ? 'refused' : 'admitted');
    await assert.rejects(f.ask('Current question', true));
    assert.ok(f.suspended);
    assert.deepEqual(f.events, []);
    assert.equal(f.records.length, before);
    f.checkLogs([3, 'history', 'refused']);
  });

  test(engine + ' checks installation admission again before the prefix summary launch', async t => {
    const installationId = 'inst_summary';
    const f = await fixture(t, engine, scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId }));
    await f.fill(true);
    const before = f.records.length;
    const reads: string[] = [];
    resetInstallationAdmissionForTests({ now: () => f.sent.length * INSTALLATION_ADMISSION_TTL_MS });
    t.after(() => resetInstallationAdmissionForTests());
    configureInstallationAdmission(async id => {
      reads.push(id);
      return f.sent.length ? 'refused' : 'admitted';
    });
    await assert.rejects(f.ask('Current question', true));
    assert.deepEqual(reads, [installationId, installationId]);
    assert.deepEqual(f.events, ['summary', 'erase']);
    assert.deepEqual(f.records.slice(before).map(row => row.purpose), ['compaction']);
    f.checkLogs([3, 'history', 'ok'], [3, 'prefix', 'refused']);
  });

  test(engine + ' uses only the creator for the cut and reply, and both routes read the summary', async t => {
    const f = await fixture(t, engine);
    const split = engine === 'codex';
    await f.fill(split);
    const before = f.records.length;
    assert.equal(await f.ask('Current question', true), 'Orchard on Tuesday.');
    const requests = split ? ['summary', 'summary', 'reply'] : ['summary', 'reply'];
    assert.deepEqual(f.events, requests.flatMap(kind => [kind, 'erase']));
    assert.equal(new Set(f.deadlines).size, 1);
    assert.deepEqual(f.granted, requests.map(() => f.model.split('/')[0] + '/' + f.model));
    assert.deepEqual(f.records.slice(before).map(r => [r.purpose, r.provider, r.providerResponseId, r.inputTokens]),
      requests.map((kind, i) => [kind === 'summary' ? 'compaction' : 'reply', engine, 'response_' + (i + 1), 101 + i]));
    assert.match(f.sent[0]!, /orchard/);
    assert.doesNotMatch(f.sent[0]!, /PRIVATE_|OLD_PROMPT|Current question/);
    assert.match(f.sent.at(-1)!, /Current question/);
    if (split) assert.match(f.sent.at(-1)!, /Prefix checkpoint/);
    assert.equal(await f.ask('Follow up', true), 'Orchard on Tuesday.');
    assert.deepEqual(f.events.slice(requests.length * 2), ['reply', 'erase']);
    if (split) f.checkLogs([3, 'history', 'ok'], [3, 'prefix', 'ok']);
    else f.checkLogs([3, 'history', 'ok']);
    assert.equal(f.resolved, 2);
    assert.equal(f.reads, 1);
    let ordinary = '';
    f.pi.setResponses([(context, options) => {
      ordinary = JSON.stringify([context.messages, options?.apiKey]);
      return fauxAssistantMessage('Back on workspace.');
    }]);
    assert.equal(await f.ask('Last question'), 'Back on workspace.');
    assert.match(ordinary, /context_summary.*Stored &lt;orchard&gt; &amp; details.*Tuesday.*Last question.*ordinary-only/);
    assert.doesNotMatch(ordinary, /PRIVATE_|Read once/);
  });
}

test('a second overflow updates the existing summary and keeps the new trigger', async t => {
  const f = await fixture(t, 'codex');
  await f.fill(false);
  await f.ask('First overflow', true);
  await f.fill(false);
  assert.equal(await f.ask('Second overflow', true), 'Orchard on Tuesday.');
  assert.match(f.sent[2]!, /previous-summary.*Stored .*orchard.*Update the existing/);
  assert.doesNotMatch(f.sent[2]!, /PRIVATE_|Second overflow/);
  assert.match(f.sent[3]!, /Second overflow/);
  f.checkLogs([3, 'history', 'ok'], [6, 'update', 'ok']);
  assert.equal(f.reads, 2);
});

for (const fault of ['reject', 'blank', 'started', 'stop', 'cleared', 'changed', 'expired', 'launches', 'lost']) {
  test('split summary stops after the first spend on ' + fault, async t => {
    const f = await fixture(t, fault === 'started' ? 'claude-code' : 'codex');
    await f.fill(true);
    const before = f.records.length;
    f.fail(fault);
    await assert.rejects(f.ask('Current question', true));
    assert.deepEqual(f.events, ['summary', 'erase']);
    if (fault === 'stop') f.checkLogs([3, 'history', 'stopped'], [3, 'prefix', 'stopped']);
    if (['reject', 'blank', 'started'].includes(fault)) f.checkLogs([3, 'history', 'failed'], [3, 'prefix', 'refused']);
    if (fault === 'expired' || fault === 'launches') f.checkLogs([3, 'history', 'ok'], [3, 'prefix', 'refused']);
    const completed = fault === 'expired' || fault === 'launches';
    assert.deepEqual(f.records.slice(before).map(row => [row.outcome, row.providerResponseId, row.inputTokens]),
      [[completed ? 'completed' : 'error', 'response_1', 101]]);
    if (fault === 'reject') {
      f.fail('none');
      assert.equal(await f.ask('Try again', true), 'Orchard on Tuesday.');
      return;
    }
    let next = '';
    f.pi.setResponses([context => {
      next = JSON.stringify(context.messages);
      return fauxAssistantMessage('Still here.');
    }]);
    await f.ask('Next request');
    assert.match(next, /Read once/);
    assert.doesNotMatch(next, /context_summary|Stored .*orchard/);
  });
}

for (const fault of ['blackout', 'lost_claim']) {
  test('a committed spend still leaves one error row after ' + fault, async t => {
    const f = await fixture(t, 'claude-code');
    await f.fill(false);
    const before = f.records.length;
    f.fail(fault);
    await assert.rejects(f.ask('Current question', true));
    assert.deepEqual(f.granted, [f.model.split('/')[0] + '/' + f.model]);
    assert.deepEqual(f.events.filter(event => event !== 'erase'), ['summary']);
    assert.deepEqual(f.records.slice(before).map(row => [
      row.purpose, row.outcome, row.providerResponseId, row.inputTokens, row.outputTokens.total,
    ]), [['compaction', 'error', null, 0, 0]]);
    f.checkLogs([3, 'history', 'failed']);
  });
}

test('a withdrawn memory line inside the cut is absent from the summary and reply', async t => {
  const f = await fixture(t, 'claude-code');
  f.memory = 'Withdrawn line.';
  f.pi.setResponses([fauxAssistantMessage('Found it. Withdrawn line.')]);
  await f.ask('Earlier question');
  await f.fill(false);
  f.memory = 'Replacement only.';
  assert.equal(await f.ask('Current question', true), 'Orchard on Tuesday.');
  assert.deepEqual(f.events, ['summary', 'erase', 'reply', 'erase']);
  assert.match(f.sent[0]!, /orchard/);
  assert.doesNotMatch(f.sent.join(''), /Withdrawn line|Earlier question/);
});

test('only the ordinary route runs threshold compaction after its answer', async t => {
  const f = await fixture(t, 'claude-code');
  f.fail('threshold');
  await f.fill(false);
  const before = f.records.length;
  assert.equal(await f.ask('At the threshold', true), 'Answered.');
  f.checkLogs();
  assert.deepEqual(f.events, ['reply', 'erase']);
  f.smallWindow();
  let cut = '';
  f.pi.setResponses([fauxAssistantMessage('Workspace answer.'), context => {
    cut = JSON.stringify(context.messages);
    return fauxAssistantMessage('Workspace checkpoint.');
  }]);
  assert.equal(await f.ask('Follow up'), 'Workspace answer.');
  assert.match(cut, /Read once/);
  assert.deepEqual(f.records.slice(before).map(r => [r.provider, r.purpose]),
    [['claude-code', 'reply'], ['local-stub', 'reply'], ['local-stub', 'compaction']]);
});

test('one lost erase receipt is read back without repeating the spend', async t => {
  const f = await fixture(t, 'claude-code');
  await f.fill(false);
  f.fail('recover');
  assert.equal(await f.ask('Current question', true), 'Orchard on Tuesday.');
  assert.deepEqual(f.events, ['summary', 'erase', 'reply', 'erase']);
});

async function trimmedReply(f: Awaited<ReturnType<typeof fixture>>, summaries: number, omitted: number) {
  const before = f.records.length;
  assert.equal(await f.ask('Current question', true), 'Answered with trimmed history.');
  const requests = [...Array<string>(summaries).fill('summary'), 'reply'];
  assert.deepEqual(f.events, requests.flatMap(kind => [kind, 'erase']));
  assert.deepEqual(f.records.slice(before).map(row => [row.purpose, row.inputTokens]),
    requests.map((kind, i) => [kind === 'reply' ? 'reply' : 'compaction', 101 + i]));
  const [, message, history] = JSON.parse(f.sent.at(-1)!);
  assert.match(message, /Current question/);
  assert.equal(history.omitted, omitted);
}

test('a single oversized exchange with no valid cut keeps the omission notice and answers', async t => {
  const f = await fixture(t, 'codex');
  f.pi.setResponses([fauxAssistantMessage('First answer.')]);
  await f.ask('<'.repeat(600_000));
  await trimmedReply(f, 0, 1);
  f.checkLogs([2, 'history', 'no_cut']);
});

test('the ordinary route after an engine turn still sends Flue’s original threshold request on the workspace key', async t => {
  const f = await fixture(t, 'codex');
  await f.fill(false);
  await f.ask('First overflow', true);
  await f.fill(false);
  f.smallWindow();
  const before = f.records.length;
  let request = '';
  f.pi.setResponses([fauxAssistantMessage('Workspace answer.'), (context, options) => {
    request = JSON.stringify([context.messages, options?.apiKey]);
    return fauxAssistantMessage('Workspace checkpoint.');
  }]);
  assert.equal(await f.ask('Ordinary question'), 'Workspace answer.');
  assert.deepEqual(f.records.slice(before).map(r => [r.provider, r.purpose]), [['local-stub', 'reply'], ['local-stub', 'compaction']]);
  for (const field of ['PRIVATE_THOUGHT', 'PRIVATE_RESULT', 'inspect_memory', 'OLD_PROMPT', 'ordinary-only', 'previous-summary']) {
    assert.ok(request.includes(field), field);
  }
  assert.deepEqual(f.events, ['summary', 'erase', 'reply', 'erase']);
});

for (const [engine, fault] of [['claude-code', 'interrupted'], ['codex', 'interrupted'], ['codex', 'unknown']] as const) {
  test(engine + ' records a spent summary like a spent reply when the stream is ' + fault, async t => {
    const f = await fixture(t, engine);
    f.fail(fault);
    await assert.rejects(f.ask('Short request', true));
    await f.fill(false);
    await assert.rejects(f.ask('Current question', true));
    assert.deepEqual(f.granted, [f.model.split('/')[0] + '/' + f.model, f.model.split('/')[0] + '/' + f.model]);
    assert.deepEqual(f.records.filter(row => row.provider === engine).map(row => [
      row.purpose, row.outcome, row.providerResponseId, row.inputTokens, row.outputTokens.total,
      row.cacheReadTokens, row.cacheWriteTokens.total, row.fundingSource,
    ]), ['reply', 'compaction'].map(purpose => [purpose, 'error', null, 0, 0, 0, 0, 'customer']));
  });
}

for (const change of ['shape', 'suffix', 'prefix', 'system']) {
  test('a changed Flue ' + change + ' stores the omission notice and only spends on the reply', async t => {
    const f = await fixture(t, 'codex');
    await f.fill(false);
    f.fail(change);
    const before = f.records.length;
    assert.equal(await f.ask('Current question', true), 'Answered.');
    assert.deepEqual(f.events, ['reply', 'erase']);
    assert.deepEqual(f.records.slice(before).map(row => row.purpose), ['reply']);
    f.checkLogs([3, 'history', 'unmatched']);
    assert.doesNotMatch(f.sent.join(''), /OLD_PROMPT|PRIVATE_|RAW_|orchard|Read once/);
    const [, message, history] = JSON.parse(f.sent[0]!);
    assert.match(message, /Current question/);
    assert.deepEqual(history.items[0], { role: 'summary', text: TRANSCRIPT_OMITTED_NOTICE });
    assert.match(f.sent[0]!, /Tuesday/);
    assert.equal(await f.ask('Next question', true), 'Answered.');
    assert.ok(f.sent[1]!.includes(TRANSCRIPT_OMITTED_NOTICE));
  });
}

test('a teammate cannot start even the summary on the creator grant', async t => {
  const f = await fixture(t, 'codex');
  await f.fill(false);
  f.fail('teammate');
  const before = f.records.length;
  await assert.rejects(f.ask('Current question', true));
  assert.deepEqual(f.events, []);
  assert.equal(f.records.length, before);
  f.checkLogs([3, 'history', 'refused']);
});

test('a cut whose cleaned text alone exceeds the model window never reaches the engine', async t => {
  const f = await fixture(t, 'codex');
  f.pi.setResponses([fauxAssistantMessage('x'.repeat(600_000)), fauxAssistantMessage('Recent.')]);
  await f.ask('Large answer.');
  await f.ask('w'.repeat(33_000));
  await trimmedReply(f, 0, 1);
  f.checkLogs([3, 'history', 'oversized']);
});

test('an oversized prefix prevents spending on either half of a split cut', async t => {
  const f = await fixture(t, 'codex');
  f.pi.setResponses([fauxAssistantMessage('Old answer.'), fauxAssistantMessage('Recent.' + 'x'.repeat(33_000))]);
  await f.ask('orchard');
  await f.ask('w'.repeat(600_000));
  await trimmedReply(f, 0, 2);
  f.checkLogs([3, 'prefix', 'oversized']);
});

test('a retained tail that still overflows after compaction answers without a second cut', async t => {
  const f = await fixture(t, 'codex');
  f.pi.setResponses([fauxAssistantMessage('Old answer.'), fauxAssistantMessage('Recent.')]);
  await f.ask('orchard');
  await f.ask('w'.repeat(600_000));
  await trimmedReply(f, 1, 2);
  f.checkLogs([3, 'history', 'ok'], [3, 'history', 'still_over']);
});

test('installed Flue summary instructions match src/agents/engine-compaction.ts', async t => {
  const f = await fixture(t, 'codex');
  const pin = 'Recheck the installed Flue prompts in src/agents/engine-compaction.ts';
  const seen: SummaryKind[] = [];
  function check(key: keyof typeof instructionDigests, text: string) {
    assert.equal(sha256HexNode(text), instructionDigests[key], pin + ' (' + key + ')');
    assert.equal(Buffer.byteLength(JSON.stringify(text)) - 2, instructionBytes[key], pin);
  }
  const capture = (kind: SummaryKind) => ({ messages }: { messages: Message[] }) => {
    const user = messages.at(-1)!;
    assert.ok(user.role === 'user', pin);
    check('system', getCurrentSystemPrompt(messages));
    const delimiter = kind === 'update' ? '</previous-summary>\n\n' : '</conversation>\n\n';
    const text = userText(user);
    assert.ok(text.includes(delimiter), pin);
    check(kind, text.slice(text.lastIndexOf(delimiter) + delimiter.length));
    seen.push(kind);
    return fauxAssistantMessage('Checkpoint.');
  };
  await f.fill(true);
  f.smallWindow();
  f.pi.setResponses([fauxAssistantMessage('First.'), capture('history'), capture('prefix')]);
  await f.ask('First cut');
  f.smallWindow(false);
  await f.fill(false);
  f.smallWindow();
  f.pi.setResponses([fauxAssistantMessage('Second.'), capture('update')]);
  await f.ask('Second cut');
  assert.deepEqual(seen, ['history', 'prefix', 'update'], pin);
});
