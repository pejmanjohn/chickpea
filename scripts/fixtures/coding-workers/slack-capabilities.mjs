import assert from 'node:assert/strict';
import { SLACK_ASK_USER_ACKNOWLEDGEMENT } from '../../../src/slack/ui/interactive-tools.ts';
import { finalAnswer } from '../../../tests/helpers/practice-responses.ts';
import { MEMBER, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';
import { MCP_TOOLS } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';

const mention = '<!subteam^SSPROUT|@sprout> ';
const question = 'Which dock should we use?';

export async function capabilities({ lane, timestamp, routes, deliver, signed, orders }) {
  const history = (root) => lane.stores.config.listSlackPublicContext(TEAM, channel, root);
  const wire = (mark) => lane.slack.wireLog.slice(mark);
  function register(ts, answer, steps = []) {
    const route = { harness: 'codex', commands: [], events: [], requests: [], answer };
    routes.set('msg:' + channel + ':' + ts, route);
    route.respond = (body) => {
      const n = route.requests.length;
      route.requests.push(body);
      const step = steps[n];
      if (!step) return finalAnswer(answer);
      const tool = body.tools.find(({ name }) => step.name instanceof RegExp ? step.name.test(name) : name === step.name);
      assert.ok(tool, String(step.name));
      return { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: tool.name, arguments: JSON.stringify(step.args) };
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
}
