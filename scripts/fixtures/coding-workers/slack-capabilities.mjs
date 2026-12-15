import assert from 'node:assert/strict';
import { AGENT_AUTHORING_GUIDE_VERSION } from '../../../src/management/agent-authoring/index.ts';
import { SLACK_ASK_USER_ACKNOWLEDGEMENT } from '../../../src/slack/ui/interactive-tools.ts';
import { finalAnswer } from '../../../tests/helpers/practice-responses.ts';
import { AGENT, MEMBER, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';
import { MCP_TOOLS } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';
import { slackFiles } from './slack-files.mjs';

const mention = '<!subteam^SSPROUT|@sprout> ';
const question = 'Which dock should we use?';

export async function capabilities({ lane, timestamp, routes, deliver, signed, orders }) {
  const history = (root) => lane.stores.config.listSlackPublicContext(TEAM, channel, root);
  const wire = (mark) => lane.slack.wireLog.slice(mark);
  function register(ts, answer, steps = []) {
    const route = { harness: 'codex', commands: [], events: [], requests: [], answer, workspaceOutputs: new Set() };
    routes.set('msg:' + channel + ':' + ts, route);
    route.respond = (body) => {
      const n = route.requests.length;
      route.requests.push(body);
      const step = steps[n];
      if (!step) return finalAnswer(typeof answer === 'function' ? answer(body) : answer);
      const tool = body.tools.find(({ name }) => step.name instanceof RegExp ? step.name.test(name) : name === step.name);
      assert.ok(tool, String(step.name));
      const args = typeof step.args === 'function' ? step.args(body) : step.args;
      return { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: tool.name, arguments: JSON.stringify(args) };
    };
    return route;
  }
  function check(route) {
    if (route.error) throw route.error;
    const names = route.requests[0].tools.map(({ name }) => name);
    assert.equal(names[0], 'message_user');
    assert.equal(new Set(names).size, names.length);
    assert.ok(!names.some((name) => name.includes('refund_order') || name.startsWith('mcp__')));
    assert.equal(names.length, route.mounted.length + 1);
    for (const { name } of route.mounted) if (!name.startsWith('mcp__')) assert.ok(names.includes(name), name);
    assert.deepEqual(route.events.slice(-2), ['exit', 'erase']);
  }
  function click(card, label, user, ts = timestamp()) {
    const block = card.body.blocks.find((b) => b.type === 'actions');
    const element = block.elements.find((item) => item.text.text === label);
    assert.ok(element, label);
    const payload = {
      type: 'block_actions', team: { id: TEAM }, api_app_id: 'A0WEBCHAT1', user: { id: user }, trigger_id: 'trigger.' + ts,
      container: { type: 'message', channel_id: channel, message_ts: card.responseTs, is_ephemeral: false },
      channel: { id: channel }, message: { ts: card.responseTs, thread_ts: card.body.thread_ts, blocks: card.body.blocks, text: card.body.text },
      actions: [{ ...element, block_id: block.block_id, action_ts: ts }],
    };
    return signed('interactions', new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), 'application/x-www-form-urlencoded');
  }
  for (const paged of [true, false]) await slackFiles({ lane, timestamp, register, deliver, check, mention }, paged);
  const root = timestamp();
  const mark = lane.slack.wireLog.length;
  const route = register(root, 'Choose a dock for delivery.', [
    { name: /__lookup_order$/, args: { order: '42' } },
    { name: 'ask_user', args: { question, options: [{ label: 'East' }, { label: 'West' }], answerFrom: 'requester' } },
  ]);
  await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts: root, text: mention + 'Check order 42 and let me choose a dock.' });
  check(route);
  assert.deepEqual(orders.calls, [MCP_TOOLS.read]);
  assert.equal(route.requests.length, 3);
  assert.equal(route.requests[1].input.at(-1).output, raw);
  const result = route.requests[2].input.at(-1);
  assert.equal(result.call_id, 'call_1');
  assert.ok(result.output.includes(SLACK_ASK_USER_ACKNOWLEDGEMENT));
  const cards = wire(mark).filter((entry) => entry.method === 'chat.postMessage' && entry.ok);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.body.username, 'Sprout');
  assert.equal(card.body.channel, channel);
  assert.equal(card.body.thread_ts, root);
  const initial = await history(root);
  const denied = lane.slack.wireLog.length;
  await click(card, 'West', MEMBER);
  assert.deepEqual(wire(denied).filter(({ method }) => method.startsWith('chat.')).map(({ method, body }) =>
    [method, body.user, body.thread_ts]), [['chat.postEphemeral', MEMBER, root]]);
  assert.deepEqual(await history(root), initial);
  const ts = timestamp();
  const follow = register(ts, 'I will use the east dock.');
  await click(card, 'East', OWNER, ts);
  check(follow);
  assert.equal(follow.instance, route.instance);
  assert.notEqual(follow.submission, route.submission);
  const prompt = JSON.stringify(follow.requests[0].input);
  assert.match(prompt, /Answered your question .*: East/);
  assert.ok(!prompt.includes(raw));
  const updated = wire(mark).filter(({ method, ok }) => method === 'chat.update' && ok);
  assert.deepEqual(updated.map(({ body }) => [body.ts, body.text]), [[card.responseTs, question + ' Answered: East.']]);
  const accepted = await history(root);
  assert.deepEqual(accepted.slice(initial.length).map((row) => [row.role, row.authorId]), [['human', OWNER], ['agent', undefined]]);
  assert.match(accepted.at(-2).text, /^Answered your question .*: East$/);
  assert.equal(accepted.at(-1).text, follow.answer);
  const replay = lane.slack.wireLog.length;
  await click(card, 'East', OWNER, ts);
  await click(card, 'West', OWNER);
  assert.deepEqual(await history(root), accepted);
  for (const { kind, method, body } of wire(replay)) {
    assert.notEqual(kind, 'provider');
    if (method === 'chat.update') assert.deepEqual(body, updated[0].body);
    else if (method.startsWith('chat.')) assert.equal(method, 'chat.postEphemeral');
  }
  assert.deepEqual(wire(mark).filter(({ method }) => method === 'chat.startStream')
    .map(({ body }) => [body.thread_ts, body.chunks[0].text]), [[root, route.answer], [root, follow.answer]]);
  assert.equal(JSON.stringify(wire(mark).filter(({ kind }) => kind === 'slack')).includes(raw), false);
  assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
  console.log('PASS requester-only card and follow-up');

  async function change(decision) {
    const ts = timestamp();
    const before = await lane.stores.config.getAgent(AGENT);
    const instructions = decision === 'Approve' ? 'Help the team plan shipments.' : 'Schedule dock pickups.';
    const mark = lane.slack.wireLog.length;
    let proposal;
    const edit = register(ts, (body) => {
      const result = JSON.parse(JSON.parse(body.input.at(-1).output));
      assert.equal(result.ok, true);
      proposal = result.result;
      return proposal.presentation.slack;
    }, [
      { name: 'activate_skill', args: { name: 'agent-authoring' } },
      { name: 'inspect_workspace', args: {} },
      { name: 'propose_workspace_changes', args: {
        idempotencyKey: 'describe-' + decision, guideVersion: AGENT_AUTHORING_GUIDE_VERSION, authoringReason: 'agent_edit',
        operations: [{ itemId: 'instructions', kind: 'update_agent', agentId: AGENT, expectedRevision: before.revision,
          patch: { instructions } }],
      } },
    ]);
    await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts,
      text: mention + 'Change your instructions to: ' + instructions });
    check(edit);
    assert.equal(edit.requests.length, 4);
    const [opening, resumed] = edit.requests;
    assert.ok(!opening.tools.some((t) => t.name === 'propose_workspace_changes'));
    assert.ok(resumed.tools.some((t) => t.name === 'propose_workspace_changes'));
    assert.deepEqual(resumed.input.filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output]),
      [['call_0', edit.guide]]);
    assert.deepEqual(edit.requests.slice(2).map((body) => body.input.at(-1).output), [...edit.workspaceOutputs]);
    assert.ok(proposal?.proposalId);
    const stored = () => lane.stores.management.getChangeSetProposal(proposal.proposalId);
    assert.equal((await stored()).status, 'pending');
    assert.deepEqual(await lane.stores.config.getAgent(AGENT), before);
    const buttons = wire(mark).find((e) => e.method === 'chat.postMessage' && e.body.blocks.some((b) => b.type === 'actions'));
    assert.equal(buttons.body.thread_ts, ts);
    await click(buttons, 'Approve', MEMBER);
    assert.equal((await stored()).status, 'pending');
    const pressed = timestamp();
    const cancel = decision === 'Cancel' ? register(pressed, 'I left the instructions alone.') : undefined;
    const start = lane.slack.wireLog.length;
    await click(buttons, decision, OWNER, pressed);
    if (cancel) check(cancel);
    else assert.deepEqual(wire(start).filter((e) => e.kind === 'provider'), []);
    const settled = await stored();
    assert.equal(settled.status, cancel ? 'stale' : 'completed');
    const after = await lane.stores.config.getAgent(AGENT);
    if (cancel) assert.deepEqual(after, before);
    else {
      assert.deepEqual(settled.result.outcomes.map((o) => [o.itemId, o.disposition]), [['instructions', 'applied']]);
      assert.equal(after.instructions, instructions);
      assert.equal(after.revision, before.revision + 1);
    }
    await click(buttons, decision, OWNER, pressed);
    await click(buttons, 'Approve', OWNER);
    assert.deepEqual(await stored(), settled);
    assert.deepEqual(await lane.stores.config.getAgent(AGENT), after);
    console.log('PASS workspace change', decision);
  }
  await change('Approve');
  await change('Cancel');
}
