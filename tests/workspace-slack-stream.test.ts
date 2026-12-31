import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { slackSessionGenerationFromTimestamp } from '../src/slack/claim-store.ts';
import {
  SlackRunPresentationStoreLogic, type SlackPresentationMutation, type SlackRunPresentationV3,
} from '../src/slack/run-presentations.ts';
import {
  deliverPreparedWorkspaceSlackStream as deliverPrepared, deliverWorkspaceSlackStream as deliver, prepareWorkspaceSlackStream,
} from '../src/slack/workspace-slack-stream.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { NOW, turnJob } from './fixtures/state-db/maintenance.ts';

type Request = Parameters<typeof deliver>[0];
type Ports = Pick<Request, 'claim' | 'start' | 'stop' | 'confirm'>;
const runId = opaqueId('run', 'stream');
const operationId = 'terminal_' + sha256HexNode(runId + ':answer:1').slice(0, 24);
const publicUrl = 'https://workspace.example.test';
const installationId = 'install_stream';
const name = 'Lake & Shore';
const avatarUrl = publicUrl + '/assets/i/install_stream/agents/agent_default/avatar/3';
const text = '**Arrival** is at noon. ☀️';
const ts = '1800000001.000002';

function move(store: SlackRunPresentationStoreLogic, p: SlackRunPresentationV3, mutation: SlackPresentationMutation) {
  const result = store.transition({
    runId: p.runId, runFencingToken: p.runFencingToken, workBindingGeneration: p.workBindingGeneration,
    expectedProjectionVersion: p.projectionVersion, expectedStreamState: p.stream.state, mutation,
  });
  assert(result.outcome === 'applied' && result.presentation.schemaVersion === 3);
  return result.presentation;
}

function fixture(t: TestContext, own = false, dm = false) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const presentations = new SlackRunPresentationStoreLogic(db, () => NOW);
  const { turn, assignment } = turnJob('stream');
  const channelId = dm ? 'D23' : 'C23';
  const workspaceId = 'T23';
  const userId = 'U23';
  const threadTs = dm ? turn.messageTs : '1799999990.000001';
  const id = 'msg:' + channelId + ':' + turn.messageTs;
  const job: Request['job'] = { id, runId, msgKey: id, evtKey: 'evt:' + turn.eventId, turn, assignment };
  Object.assign(turn, {
    workspaceId, channelId, threadTs, userId, actorMembershipId: 'member_23',
    source: dm ? 'dm_message' : 'app_mention', channelType: dm ? 'im' : 'channel',
    contextMode: dm ? 'dm_history' : 'thread',
    speaker: own ? { kind: 'own_bot', botUserId: 'ULAKES' } : { kind: 'chickpea_as_agent' },
  });
  if (dm) turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
  if (own && dm) assignment.inAgentAppDm = true;
  Object.assign(assignment, {
    workspaceId, channelId, runtimeContract: 'chickpea-v1', model: antigravityModel,
    workspaceTurnKey: opaqueId('workspace_turn_v1', 'stream'), modelUnavailable: true,
  });
  // A live Agent app can also answer through Chickpea in another conversation.
  assignment.agent.name = name;
  assignment.agent.model = antigravityModel;
  assignment.agent.slackPresence = {
    kind: 'agent_app', requestedHandle: 'lakes', normalizedHandle: 'lakes', desiredState: 'active', health: 'healthy',
    avatar: { kind: 'generated', revision: 3 },
    app: {
      state: 'active', at: NOW, installedAt: NOW, installedBy: 'U24', botUserId: 'ULAKES',
      icon: 'agent_avatar', app: { appId: 'ALAKES', clientId: '2.client' },
    },
  };
  const sessionGeneration = slackSessionGenerationFromTimestamp(turn.messageTs);
  const initial = presentations.create({
    schemaVersion: 3, runId, turnJobId: id, bindingId: 'binding_stream', workBindingGeneration: 1, runFencingToken: 0,
    root: { workspaceId, channelId, threadTs, requesterUserId: userId }, sessionGeneration,
    owner: own ? { kind: 'agent_app', agentName: name } : {
      kind: 'selected_agent', persona: { name, avatarUrl, avatarRevision: 3 },
    },
    currentActivity: {
      kind: 'checking', action: 'Checking', object: 'the arrival', generation: sessionGeneration, sequence: 1,
      operation: { operationId: 'activity', certainty: 'pending' },
    },
  });
  assert(initial.schemaVersion === 3);
  let original = move(presentations, initial, { kind: 'set_agent_session_desired', operationId: 'session', desired: 'processing' });
  original = move(presentations, original, {
    kind: 'record_agent_session_receipt', operationId: 'session', certainty: 'acknowledged', acknowledged: 'processing',
  });
  original = move(presentations, original, { kind: 'select_activity_projection', surface: 'assistant_status' });
  original = move(presentations, original, { kind: 'record_activity_receipt', operationId: 'activity', certainty: 'acknowledged' });
  const read = () => {
    const p = presentations.get(runId);
    assert(p?.schemaVersion === 3);
    return p;
  };
  const ports: Ports = { claim: async () => true, start: async () => ts, stop: async () => true, confirm: async () => true };
  const calls: (keyof Ports)[] = [];
  const argumentsSeen: unknown[] = [];
  const states: string[] = [];
  function record(kind: keyof Ports, value: unknown) {
    calls.push(kind);
    argumentsSeen.push(structuredClone(value));
    states.push(read().stream.state);
  }
  const request: Request = {
    job, original, text, installationId, publicUrl, presentations, current: () => true,
    claim(intent) { record('claim', intent); return ports.claim(intent); },
    start(input) { record('start', input); return ports.start(input); },
    stop(input) { record('stop', input); return ports.stop(input); },
    confirm(intent, coordinate) { record('confirm', [intent, coordinate]); return ports.confirm(intent, coordinate); },
  };
  return { request, ports, calls, argumentsSeen, states, read };
}

for (const own of [false, true]) for (const dm of [false, true]) {
  test('workspace stream sends one answer via ' + (own ? 'the Agent app' : 'Chickpea') + (dm ? ' in a DM' : ' in a channel'), async t => {
    const { request, calls, argumentsSeen, states, read } = fixture(t, own, dm);
    const { root, projectionVersion, sessionGeneration, owner } = request.original;
    const start = {
      channel: root.channelId, thread_ts: root.threadTs, recipient_user_id: 'U23', recipient_team_id: 'T23',
      chunks: [{ type: 'markdown_text', text }], ...(!own && { username: name, icon_url: avatarUrl }),
    };
    const footer = 'Lake &amp; Shore | ' + antigravityModel + ' | <' + publicUrl + '/admin/agents/agent_default|Configure>';
    const stop = { blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: footer }] }] };
    const renderDigest = sha256HexNode(JSON.stringify({ method: 'slack_chat_stream', start, stop, terminalTaskStatus: 'complete' }));
    const intent = { runId, operationId, projectionVersion, sessionGeneration, renderDigest };
    assert.equal(await deliver(request), 'delivered');
    assert.deepEqual(calls, ['claim', 'start', 'stop', 'confirm']);
    assert.deepEqual(argumentsSeen, [intent, start, { channel: root.channelId, ts, ...stop }, [intent, ts]]);
    assert.deepEqual(states, ['starting', 'starting', 'finalizing', 'artifact_delivered']);
    const after = read();
    assert.deepEqual(after.owner, owner);
    assert.equal(after.stream.messageTs, ts);
    assert.equal(after.stream.terminalSuffixBytes, Buffer.byteLength(text));
    assert.deepEqual(after.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId, certainty: 'acknowledged' },
    });
    assert.equal(await deliver(request), 'held');
    assert.deepEqual(read(), after);
    assert.equal(calls.length, 4);
  });
}

test('a changed recipient, Agent, speaker or non-plain answer never reaches the owner', async t => {
  const { request, read, calls } = fixture(t);
  const refuse = async (edit: (input: Request) => void) => {
    const input = { ...request, job: structuredClone(request.job), original: structuredClone(request.original) };
    edit(input);
    assert.equal(await deliver(input), 'held');
    assert.deepEqual(calls, []);
    assert.deepEqual(read(), request.original);
  };
  await refuse(r => { r.job.turn.userId = 'UOTHER'; });
  await refuse(r => { r.job.assignment.agent.name = 'Different'; });
  await refuse(r => { r.job.turn.speaker = { kind: 'own_bot', botUserId: 'ULAKES' }; });
  await refuse(r => { r.installationId = 'different'; });
  await refuse(r => { r.job.assignment.workspaceTurnKey = 'missing'; });
  await refuse(r => { delete r.job.assignment.modelUnavailable; });
  await refuse(r => { r.job.turn.attachments = [{ fileId: 'F123' }]; });
  await refuse(r => { r.job.turn.interactionIntent = { disposition: 'ignore', reason: 'social_chatter' }; });
  await refuse(r => { r.text = '<!channel>'; });
  await refuse(r => { r.text = 'x'.repeat(16_385); });
  const app = fixture(t, true);
  app.request.job.turn.speaker = { kind: 'own_bot', botUserId: 'UOTHER' };
  assert.equal(await deliver(app.request), 'held');
  assert.deepEqual(app.calls, []);
});

test('only the exact current projection without a prior stream can claim', async t => {
  const { request, calls, read } = fixture(t);
  const { presentations, original } = request;
  const intent = move(presentations, original, { kind: 'record_terminal_delivery_intent', operationId, result: 'answer' });
  const started = move(presentations, intent, { kind: 'stream_start_intent' });
  assert.equal(await deliver(request), 'held');
  assert.equal(await deliver({ ...request, original: started }), 'held');
  assert.deepEqual(calls, []);
  assert.deepEqual(read(), started);
});

test('two attempts racing for the same presentation produce one stream', async t => {
  const { request, ports, calls } = fixture(t);
  const grant = Promise.withResolvers<boolean>();
  ports.claim = () => grant.promise;
  const first = deliver(request);
  const second = deliver({ ...request, original: structuredClone(request.original) });
  grant.resolve(true);
  assert.deepEqual((await Promise.all([first, second])).sort(), ['delivered', 'held']);
  assert.deepEqual(calls, ['claim', 'start', 'stop', 'confirm']);
});

test('a changed projection or a newer thread session during claim prevents the first send', async t => {
  for (const newer of [false, true]) {
    const { request, ports, calls, read } = fixture(t);
    const { presentations, original } = request;
    ports.claim = async () => {
      if (!newer) move(presentations, read(), { kind: 'record_title_intent', valueHash: 'a'.repeat(64) });
      else {
        const p = presentations.create({
          schemaVersion: 3, runId: 'next', turnJobId: 'next_job', bindingId: original.bindingId,
          workBindingGeneration: 1, runFencingToken: 0, root: original.root, owner: original.owner,
          sessionGeneration: original.sessionGeneration + 1,
        });
        assert(p.schemaVersion === 3);
        move(presentations, p, { kind: 'set_agent_session_desired', operationId: 'next_session', desired: 'processing' });
      }
      return true;
    };
    assert.equal(await deliver(request), 'held');
    assert.deepEqual(calls, ['claim']);
    if (newer) assert.equal(presentations.getLatestThreadSessionGeneration(original.root), original.sessionGeneration + 1);
    else assert.equal(read().title?.outcome, 'pending');
  }
});

test('Stop before dispatch prevents a start, including while the claim is outstanding', async t => {
  for (const stoppedAt of ['entry', 'before claim', 'after grant']) {
    const { request, ports, calls, read } = fixture(t);
    let stopped = stoppedAt === 'entry';
    request.current = () => !stopped && !(stoppedAt === 'before claim' && read().stream.state === 'starting');
    ports.claim = async () => { stopped = true; return true; };
    assert.equal(await deliver(request), 'held');
    assert.deepEqual(calls, stoppedAt === 'after grant' ? ['claim'] : []);
    if (stoppedAt === 'entry') assert.deepEqual(read(), request.original);
  }
});

test('Stop after dispatch can only finish the original stream and confirm its timestamp', async t => {
  for (const stage of ['start', 'stop', 'confirm'] as const) {
    const { request, calls, argumentsSeen } = fixture(t);
    request.current = () => !calls.includes(stage);
    assert.equal(await deliver(request), 'delivered');
    assert.deepEqual(calls, ['claim', 'start', 'stop', 'confirm']);
    assert.equal((argumentsSeen[2] as { ts: string }).ts, ts);
    assert.deepEqual(argumentsSeen[3], [argumentsSeen[0], ts]);
  }
});

test('missing confirmation port refuses before opening a stream', async t => {
  const { request, calls, read } = fixture(t);
  Reflect.deleteProperty(request, 'confirm');
  assert.equal(await deliver(request), 'held');
  assert.deepEqual(calls, []);
  assert.deepEqual(read(), request.original);
});

for (const stage of ['claim', 'start', 'stop', 'confirm'] as const) {
  for (const lost of [false, true]) {
    test('workspace stream holds on ' + (lost ? 'lost ' : 'refused ') + stage + ' without fallback or retry', async t => {
      const { request, ports, calls, read } = fixture(t);
      let ownerReceipt: string | undefined;
      function fail(): false {
        if (lost) throw new Error('Acknowledgement lost');
        return false;
      }
      if (stage === 'claim') ports.claim = async () => fail();
      if (stage === 'start') ports.start = async () => { fail(); return undefined; };
      if (stage === 'stop') ports.stop = async () => fail();
      if (stage === 'confirm') ports.confirm = async (_, coordinate) => {
        if (lost) ownerReceipt = coordinate;
        return fail();
      };
      assert.equal(await deliver(request), 'held');
      const order = ['claim', 'start', 'stop', 'confirm'];
      assert.deepEqual(calls, order.slice(0, order.indexOf(stage) + 1));
      const after = read();
      const confirmedStream = stage === 'confirm';
      assert.equal(ownerReceipt, confirmedStream && lost ? ts : undefined);
      assert.equal(after.stream.state, confirmedStream ? 'artifact_delivered' : stage === 'claim' ? 'starting' : 'unknown');
      assert.equal(after.stream.messageTs, confirmedStream || stage === 'stop' ? ts : undefined);
      assert.deepEqual(after.terminalDelivery, {
        state: 'intended', result: 'answer',
        operation: { operationId, certainty: confirmedStream ? 'acknowledged' : stage === 'claim' ? 'pending' : 'unknown' },
      });
      assert.equal(await deliver(request), 'held');
      assert.equal(calls.length, order.indexOf(stage) + 1);
      assert.deepEqual(read(), after);
    });
  }
}

test('unusable, older or equal timestamps cannot select a stream to close', async t => {
  for (const value of ['invalid', '1800000001.1234567', '1799999989.000001', '1800000000.000000', '1800000000.000001']) {
    const { request, ports, calls, read } = fixture(t);
    ports.start = async () => value;
    assert.equal(await deliver(request), 'held');
    assert.deepEqual(calls, ['claim', 'start']);
    assert.equal(read().stream.state, 'unknown');
    assert.equal(read().stream.messageTs, undefined);
  }
});

test('only a matching untouched checklist can accompany the single answer', async t => {
  const { request, calls, argumentsSeen, read } = fixture(t, true);
  const taskLabels = ['Read the booking', 'Check the arrival time'];
  request.original = move(request.presentations, read(), { kind: 'adopt_plan', taskLabels });
  const intent = { disposition: 'work', reason: 'substantive_request', checklist: taskLabels } as const;
  assert.equal(await deliver(request), 'held');
  request.job.turn.interactionIntent = { ...intent, checklist: [...taskLabels].reverse() };
  assert.equal(await deliver(request), 'held');
  assert.deepEqual(calls, []);
  request.job.turn.interactionIntent = intent;
  assert.equal(await deliver(request), 'delivered');
  assert.deepEqual(read().plan, request.original.plan);
  assert.deepEqual((argumentsSeen[1] as { chunks: unknown[] }).chunks, [{ type: 'markdown_text', text }]);
});

const title = { kind: 'record_title_intent', valueHash: sha256HexNode('Arrival time') } as const;

test('a settled thread title survives the first workspace stream', async t => {
  for (const outcome of ['set', 'failed'] as const) {
    const { request, read } = fixture(t);
    const pending = move(request.presentations, request.original, title);
    request.original = move(request.presentations, pending, { kind: 'record_title_outcome', outcome });
    assert.equal(await deliver(request), 'delivered');
    assert.deepEqual(read().title, { valueHash: title.valueHash, outcome });
  }
});

for (const stage of ['start', 'stop'] as const) {
  test('a concurrent title during stream ' + stage + ' preserves the receipt or its uncertainty', async t => {
    for (const lost of [false, true]) {
      const { request, ports, calls, argumentsSeen, read } = fixture(t);
      async function updateTitle() {
        await Promise.resolve();
        move(request.presentations, read(), title);
        if (lost) throw new Error('Acknowledgement lost');
      }
      if (stage === 'start') ports.start = async () => { await updateTitle(); return ts; };
      else ports.stop = async () => { await updateTitle(); return true; };
      assert.equal(await deliver(request), lost ? 'held' : 'delivered');
      const after = read();
      assert.deepEqual(after.title, { valueHash: title.valueHash, outcome: 'pending' });
      assert.equal(after.stream.state, lost ? 'unknown' : 'artifact_delivered');
      assert.equal(after.stream.messageTs, lost && stage === 'start' ? undefined : ts);
      assert.deepEqual(after.terminalDelivery, {
        state: 'intended', result: 'answer', operation: { operationId, certainty: lost ? 'unknown' : 'acknowledged' },
      });
      if (after.stream.messageTs) assert.equal((argumentsSeen[2] as { ts: string }).ts, ts);
      if (!lost) assert.deepEqual(argumentsSeen[3], [argumentsSeen[0], ts]);
      assert.equal(await deliver(request), 'held');
      assert.deepEqual(read(), after);
      assert.deepEqual(calls, lost ? (stage === 'start' ? ['claim', 'start'] : ['claim', 'start', 'stop'])
        : ['claim', 'start', 'stop', 'confirm']);
    }
  });
}

test('a replaced stream, fence or terminal during start cannot be closed by this attempt', async t => {
  for (const change of ['stream', 'fence', 'terminal']) {
    const { request, ports, calls, read } = fixture(t);
    const { presentations } = request;
    let replacement: SlackRunPresentationV3 | undefined;
    ports.start = async () => {
      await Promise.resolve();
      const p = read();
      if (change === 'stream') move(presentations, p, {
        kind: 'stream_started', messageTs: '1800000002.000003', flue: { instanceId: 'other', submissionId: 'other' },
      });
      else if (change === 'fence') assert(presentations.putSnapshot({
        ...p, projectionVersion: p.projectionVersion + 1, runFencingToken: p.runFencingToken + 1,
      }));
      else move(presentations, p, { kind: 'abandon_terminal_delivery', operationId });
      replacement = read();
      return ts;
    };
    assert.equal(await deliver(request), 'held');
    assert(replacement);
    assert.deepEqual(read(), replacement);
    assert.deepEqual(calls, ['claim', 'start']);
  }
});

function preparedFixture(t: TestContext, own = false, dm = false) {
  const control = fixture(t, own, dm);
  const { presentations, ...installation } = control.request;
  const { original } = installation;
  const owner = prepareWorkspaceSlackStream(installation);
  assert(owner);
  const runner = {
    ...owner, original: structuredClone(original), summary: structuredClone(owner.summary), presentations, current: () => true,
  };
  const { projectionVersion, sessionGeneration } = original;
  const intent = { runId, operationId, projectionVersion, sessionGeneration, renderDigest: runner.summary.renderDigest };
  return { ...control, owner, runner, intent };
}

for (const own of [false, true]) for (const dm of [false, true]) {
  test('prepared stream preserves Slack bytes and V3 for ' + (own ? 'Agent app' : 'Chickpea') + (dm ? ' DM' : ' channel'), async t => {
    const local = fixture(t, own, dm);
    const split = preparedFixture(t, own, dm);
    assert.equal(await deliver(local.request), 'delivered');
    const { renderDigest } = local.argumentsSeen[0] as Parameters<Ports['claim']>[0];
    const summary = {
      presentationDigest: sha256HexNode(JSON.stringify(local.request.original)),
      operationId, renderDigest, terminalSuffixBytes: Buffer.byteLength(text),
    };
    assert.deepEqual(split.owner.summary, summary);
    assert.deepEqual(JSON.parse(JSON.stringify(split.owner)), { summary });
    assert.equal(await deliverPrepared(split.runner), 'delivered');
    assert.deepEqual(split.calls, local.calls);
    assert.deepEqual(split.argumentsSeen, local.argumentsSeen);
    assert.equal(JSON.stringify(split.argumentsSeen.slice(1, 3)), JSON.stringify(local.argumentsSeen.slice(1, 3)));
    assert.deepEqual(split.states, local.states);
    assert.deepEqual(split.read(), local.read());
    assert.equal(await deliverPrepared(split.runner), 'held');
    assert.deepEqual(split.calls, local.calls);
    assert.deepEqual(split.read(), local.read());
  });
}

test('a changed presentation, operation, render or UTF-8 byte count cannot claim the prepared stream', async t => {
  for (const change of [
    { presentationDigest: sha256HexNode('different presentation') }, { operationId: 'terminal_' + 'a'.repeat(24) },
    { renderDigest: sha256HexNode('different render') }, { terminalSuffixBytes: text.length },
  ]) {
    const { runner, calls } = preparedFixture(t);
    assert.equal(await deliverPrepared({ ...runner, summary: { ...runner.summary, ...change } }), 'held');
    assert.deepEqual(calls, []);
  }
});

test('preparation alone, a different intent or a denied claim cannot authorize a start', async t => {
  const { owner, intent, calls } = preparedFixture(t);
  assert.equal(await owner.start(), undefined);
  assert.equal(await owner.stop(ts), false);
  assert.equal(await owner.confirm(intent, ts), false);
  assert.deepEqual(calls, []);
  const changed = preparedFixture(t);
  assert.equal(await changed.owner.claim({ ...changed.intent, projectionVersion: 0 }, changed.runner.summary), false);
  assert.equal(await changed.owner.start(), undefined);
  assert.deepEqual(changed.calls, []);
  const denied = preparedFixture(t);
  denied.ports.claim = async () => false;
  assert.equal(await deliverPrepared(denied.runner), 'held');
  assert.equal(await denied.owner.claim(denied.intent, denied.runner.summary), false);
  assert.equal(await denied.owner.start(), undefined);
  assert.deepEqual(denied.calls, ['claim']);
});

test('the installation grant must still be current before dispatch', async t => {
  const { request, ports, calls } = fixture(t);
  let current = true;
  const owner = prepareWorkspaceSlackStream({ ...request, current: () => current });
  assert(owner);
  ports.claim = async () => { current = false; return true; };
  const { original, presentations } = request;
  assert.equal(await deliverPrepared({ ...owner, original, presentations, current: () => true }), 'held');
  assert.deepEqual(calls, ['claim']);
});

test('the installation consumes each operation once, including concurrent calls', async t => {
  const { owner, intent, runner, calls } = preparedFixture(t);
  const claim = () => owner.claim(intent, runner.summary);
  assert.deepEqual(await Promise.all([claim(), claim()]), [true, false]);
  assert.deepEqual(await Promise.all([owner.start(), owner.start()]), [ts, undefined]);
  assert.deepEqual(await Promise.all([owner.stop(ts), owner.stop(ts)]), [true, false]);
  assert.deepEqual(await Promise.all([owner.confirm(intent, ts), owner.confirm(intent, ts)]), [true, false]);
  assert.deepEqual(calls, ['claim', 'start', 'stop', 'confirm']);
});

test('only the started coordinate and acknowledged stop can confirm the claimed intent', async t => {
  const other = '1800000002.000003';
  for (const stage of ['early', 'stop', 'confirm', 'intent']) {
    const { owner, intent, runner, calls } = preparedFixture(t);
    assert.equal(await owner.claim(intent, runner.summary), true);
    assert.equal(await owner.start(), ts);
    if (stage === 'early') assert.equal(await owner.confirm(intent, ts), false);
    else if (stage === 'stop') assert.equal(await owner.stop(other), false);
    else {
      assert.equal(await owner.stop(ts), true);
      if (stage === 'confirm') assert.equal(await owner.confirm(intent, other), false);
      else assert.equal(await owner.confirm({ ...intent, runId: 'other' }, ts), false);
    }
    assert.deepEqual(calls, stage === 'early' || stage === 'stop' ? ['claim', 'start'] : ['claim', 'start', 'stop']);
  }
});

for (const stage of ['start', 'stop'] as const) {
  test('an interrupted prepared ' + stage + ' leaves one unknown attempt and no retry', async t => {
    const { runner, owner, ports, intent, calls, read } = preparedFixture(t);
    ports[stage] = async () => { throw new Error('Acknowledgement lost'); };
    assert.equal(await deliverPrepared(runner), 'held');
    const after = read();
    assert.equal(after.stream.state, 'unknown');
    assert.equal(after.stream.messageTs, stage === 'start' ? undefined : ts);
    assert.deepEqual(after.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId, certainty: 'unknown' },
    });
    assert.equal(await deliverPrepared(runner), 'held');
    assert.equal(await owner.start(), undefined);
    assert.equal(await owner.stop(ts), false);
    assert.equal(await owner.confirm(intent, ts), false);
    assert.deepEqual(calls, stage === 'start' ? ['claim', 'start'] : ['claim', 'start', 'stop']);
    assert.deepEqual(read(), after);
  });
}

test('the installation checks the full summary even with a matching claim intent', async t => {
  for (const change of [
    { presentationDigest: sha256HexNode('replacement') }, { operationId: 'other' },
    { renderDigest: sha256HexNode('other') }, { terminalSuffixBytes: text.length },
  ]) {
    const { runner, owner, intent, calls } = preparedFixture(t);
    assert.equal(await owner.claim(intent, { ...runner.summary, ...change }), false);
    assert.equal(await owner.claim(intent, runner.summary), false);
    assert.equal(await owner.start(), undefined);
    assert.deepEqual(calls, []);
  }
});

test('an unconfirmed start across owners cannot dispatch twice or claim a completed stream', async t => {
  for (const loss of ['withdrawn', 'reply']) {
    const { request, calls, read } = fixture(t);
    let live = true;
    let coordinate: string | undefined;
    const owner = prepareWorkspaceSlackStream({ ...request, current: () => live });
    const { original, presentations } = request;
    const result = await deliverPrepared({
      ...owner, original, presentations, current: () => true,
      async start() {
        if (loss === 'withdrawn') live = false;
        coordinate = await owner.start();
        return undefined;
      },
    });
    assert.equal(result, 'held');
    assert.equal(coordinate, loss === 'withdrawn' ? undefined : ts);
    assert.equal(read().stream.state, 'unknown');
    assert.equal(await owner.start(), undefined);
    assert.deepEqual(calls, loss === 'withdrawn' ? ['claim'] : ['claim', 'start']);
  }
});
