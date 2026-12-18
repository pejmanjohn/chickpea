import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AGENT_AUTHORING_GUIDE_VERSION } from '../../../src/management/agent-authoring/index.ts';
import { SLACK_ASK_USER_ACKNOWLEDGEMENT } from '../../../src/slack/ui/interactive-tools.ts';
import { finalAnswer } from '../../../tests/helpers/practice-responses.ts';
import { AGENT, MEMBER, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';
import { MCP_TOOLS } from '../../../tests/helpers/test-run-lane.ts';
import { withClaudeWorker } from './private-claude.mjs';
import { raw } from './private-orders.mjs';
import { slackFiles } from './slack-files.mjs';

const mention = '<!subteam^SSPROUT|@sprout> ';
const question = 'Which dock should we use?';

async function refreshedClaude(binary, route, steps, run) {
  const hostId = randomUUID();
  const next = randomUUID();
  const common = { inspect: (text) => route.requests.push(JSON.parse(text)), workspaceOutputs: route.workspaceOutputs };
  const draft = steps.findIndex((step) => step.draft);
  const initial = draft === -1 ? { mounted: steps.slice(0, 1), refresh: true }
    : { mounted: steps.slice(0, draft), answer: steps[draft].draft };
  const replacement = { ...common, mounted: steps.slice(draft === -1 ? 1 : draft + 1), answer: route.answer };
  route.harness = 'claude-code';
  await withClaudeWorker(binary, hostId, { ...common, ...initial }, async (exchange, reports) => {
    route.claude = { hostId, exchange, reports };
    await withClaudeWorker(binary, next, replacement, async (exchange, reports) => {
      route.replacement = {
        hostId: next, exchange, reports,
        restore(completed, fileCheck) { Object.assign(replacement, { completed, fileCheck }); },
      };
      await run();
      if (route.error) throw route.error;
    });
  });
  if (draft !== -1) {
    assert.deepEqual(replacement.completed.map(({ name }) => name), steps.slice(0, draft).map(({ name }) => name));
    assert.equal(replacement.fileCheck.previousAnswer, steps[draft].draft);
    assert.deepEqual(route.commands.slice(0, 8), ['start', 'permit', 'result', 'permit', 'result', 'permit', 'erase', 'start']);
    return;
  }
  assert.deepEqual(route.commands.slice(0, 5), ['start', 'permit', 'stop', 'erase', 'start']);
  assert.equal(replacement.completed.length, 1);
  const [call] = replacement.completed;
  assert.equal(call.name, steps[0].name);
  assert.deepEqual(call.args, steps[0].args);
  assert.equal(route.requests[1].messages[0].content, route.requests[0].messages[0].content[0].text);
}

const resultText = (body) => body.input ? body.input.at(-1).output : body.messages.at(-1).content[0].content[0].text;

export async function capabilities({ lane, timestamp, routes, deliver, signed, claude, orders }) {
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
      if (step.draft) return finalAnswer(step.draft);
      const tool = body.tools.find(({ name }) => step.name instanceof RegExp ? step.name.test(name) : name === step.name);
      assert.ok(tool, String(step.name));
      const args = typeof step.args === 'function' ? step.args(body) : step.args;
      return { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: tool.name, arguments: JSON.stringify(args) };
    };
    return route;
  }
  function check(route) {
    if (route.error) throw route.error;
    assert.equal(route.events.filter((event) => event === 'request').length, route.requests.length);
    assert.equal(route.events.filter((event) => event === 'launch').length, route.events.filter((event) => event === 'erase').length);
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
  const files = { lane, timestamp, register, deliver, check, mention, resultText };
  const refresh = (route, steps, run) => refreshedClaude(claude, route, steps, run);
  await slackFiles(files, { refused: true });
  await slackFiles(files, { repair: true });
  if (claude) await slackFiles(files, { repair: true, refresh });
  const note = 'Use the silver calendar for outbound deliveries & pickups.';
  const saveTs = timestamp();
  const save = register(saveTs, 'I will use the silver calendar for outbound deliveries.', [
    { name: 'inspect_memory', args: { agentId: AGENT } },
    { name: 'update_agent_memory', args: (body) => {
      const inspected = JSON.parse(JSON.parse(resultText(body)));
      assert.equal(inspected.ok, true);
      assert.equal(inspected.result.revision, 0);
      assert.equal(inspected.result.body, '');
      return { expectedRevision: inspected.result.revision, body: note };
    } },
  ]);
  const event = { type: 'message', channel, channel_type: 'channel', user: OWNER, ts: saveTs, text: mention + 'Remember: ' + note };
  await deliver(event);
  const savedMemory = await lane.stores.memory.getAgentMemory(AGENT);
  check(save);
  assert.equal(savedMemory.revision, 1);
  assert.equal(savedMemory.body, note);
  assert.equal(save.requests.length, 3);
  assert.equal((await history(saveTs)).at(-1).text, save.answer);
  await deliver(event);
  assert.deepEqual(await lane.stores.memory.getAgentMemory(AGENT), savedMemory);
  console.log('PASS memory save, confirmation and replay');
  const root = timestamp();
  const mark = lane.slack.wireLog.length;
  const route = register(root, 'Choose a dock for delivery.', [
    { name: /__lookup_order$/, args: { order: '42' } },
    { name: 'ask_user', args: { question, options: [{ label: 'East' }, { label: 'West' }], answerFrom: 'requester' } },
  ]);
  await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts: root, text: mention + 'Check order 42 and let me choose a dock.' });
  check(route);
  assert.ok(JSON.stringify(route.requests[0].input).includes('silver calendar'));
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

  const forgetTs = timestamp();
  const forget = register(forgetTs, 'I cleared my saved notes.', [
    { name: 'inspect_memory', args: { agentId: AGENT } },
    { name: 'update_agent_memory', args: { expectedRevision: 1, body: '' } },
  ]);
  const clear = { type: 'message', channel, channel_type: 'channel', user: OWNER, ts: forgetTs,
    text: mention + 'Forget all of your saved Agent memory.' };
  await deliver(clear);
  const cleared = await lane.stores.memory.getAgentMemory(AGENT);
  assert.deepEqual(cleared, { agentId: AGENT, revision: 2, body: '' });
  check(forget);
  assert.equal(forget.requests.length, 3);
  assert.ok(JSON.stringify(forget.requests[1]).includes('silver calendar'));
  assert.ok(!JSON.stringify(forget.requests[2]).includes('silver calendar'));
  const replayed = forget.requests[2].input.filter((item) => item.type === 'function_call_output');
  assert.deepEqual(replayed.map((item) => item.call_id), ['call_0', 'call_1']);
  assert.match(replayed[0].output, /completed earlier in this turn and must not be repeated/);
  const receipt = JSON.parse(replayed[1].output);
  assert.equal(receipt.revision, 2);
  assert.deepEqual(Object.keys(receipt).sort(), ['operationId', 'revision']);
  assert.ok(receipt.operationId);
  assert.deepEqual(forget.commands, ['start', 'permit', 'result', 'permit', 'stop', 'erase', 'start', 'permit', 'erase']);
  assert.equal((await history(forgetTs)).at(-1).text, forget.answer);
  await deliver(clear);
  assert.deepEqual(await lane.stores.memory.getAgentMemory(AGENT), cleared);
  console.log('PASS clear memory without repeating the old note');

  async function viaClaude(text, mounted, answer) {
    const hostId = randomUUID();
    const ts = timestamp();
    const turn = { harness: 'claude-code', answer, commands: [], events: [], requests: [], workspaceOutputs: new Set() };
    await withClaudeWorker(claude, hostId, { mounted: [mounted], answer, inspect: (wire) => turn.requests.push(JSON.parse(wire)) },
      async (exchange, reports) => {
        turn.claude = { hostId, exchange, reports };
        routes.set('msg:' + channel + ':' + ts, turn);
        await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts, thread_ts: root, text });
        if (turn.error) throw turn.error;
      });
    assert.equal(turn.instance, route.instance);
    assert.equal(turn.requests.length, 2);
    const [opening, returned] = turn.requests;
    assert.equal(opening.tools.length, turn.mounted.length);
    assert.ok(!opening.tools.some(({ name }) => name.includes('refund_order')));
    assert.match(opening.messages[0].content[0].text, /Answered your question .*: East/);
    assert.ok(!JSON.stringify(opening).includes('silver calendar'));
    return { opening, returned };
  }

  if (claude) {
    const mark = lane.slack.wireLog.length;
    const question = 'When should the truck arrive?';
    const { opening, returned } = await viaClaude('Let me choose a morning or afternoon arrival.', {
      name: 'ask_user', args: { question, options: [{ label: 'AM' }, { label: 'PM' }], answerFrom: 'requester' },
    }, 'Choose an arrival window.');
    assert.ok(returned.messages.at(-1).content[0].content[0].text.includes(SLACK_ASK_USER_ACKNOWLEDGEMENT));
    const cards = wire(mark).filter((entry) => entry.method === 'chat.postMessage' && entry.ok);
    assert.equal(cards.length, 1);
    const [card] = cards;
    assert.equal(card.body.thread_ts, root);
    assert.equal(card.body.username, 'Sprout');
    const selected = timestamp();
    const reply = register(selected, 'I will use the east dock in the afternoon.');
    await click(card, 'PM', OWNER, selected);
    check(reply);
    assert.equal(reply.instance, route.instance);
    const message = JSON.stringify(reply.requests[0].input);
    assert.match(message, /Answered your question .*: East/);
    assert.match(message, /Answered your question .*: PM/);
    assert.ok(!message.includes(raw));
    const saved = await history(root);
    assert.equal(saved.at(-1).text, reply.answer);
    assert.deepEqual(wire(mark).filter(({ method }) => method === 'chat.update').map(({ body }) => [body.ts, body.text]),
      [[card.responseTs, question + ' Answered: PM.']]);
    await click(card, 'PM', OWNER, selected);
    assert.deepEqual(await history(root), saved);
    assert.deepEqual(orders.calls, [MCP_TOOLS.read]);
    console.log('PASS Codex to Claude Code card to Codex', { tools: opening.tools.length });

    const before = lane.slack.wireLog.length;
    const rows = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day, i) => [day, 7 - i]);
    const caption = 'East dock afternoon arrivals';
    const answer = 'Monday has the most arrivals.';
    const table = await viaClaude('Show the afternoon arrivals as a sortable table. ' + JSON.stringify(rows), {
      name: 'present_table', args: { caption, presentation: 'explore', rows,
        columns: [{ header: 'Day' }, { header: 'Trucks', type: 'number' }] },
    }, answer);
    assert.ok(table.opening.messages[0].content[0].text.includes(reply.answer));
    const posts = wire(before).filter(({ method, ok }) => method.startsWith('chat.') && ok);
    assert.deepEqual(posts.map(({ method }) => method), ['chat.startStream', 'chat.stopStream']);
    const [start, stop] = posts;
    assert.equal(start.body.channel, channel);
    assert.equal(start.body.thread_ts, root);
    assert.equal(start.body.username, 'Sprout');
    assert.equal(start.body.chunks[0].text, answer);
    assert.equal(stop.body.ts, start.responseTs);
    assert.equal(stop.body.channel, channel);
    assert.deepEqual(stop.body.blocks.map(({ type }) => type), ['data_table', 'context']);
    const [block, footer] = stop.body.blocks;
    assert.equal(block.caption, caption);
    assert.deepEqual(block.rows[0].map((cell) => cell.text), ['Day', 'Trucks']);
    assert.deepEqual(block.rows.slice(1), rows.map(([day, count]) =>
      [{ type: 'raw_text', text: day }, { type: 'raw_number', value: count, text: String(count) }]));
    assert.match(footer.elements[0].text, /^Sprout \| local-stub\/web-chat-e2e \| /);
    console.log('PASS Claude Code sortable table with typed numbers');
  }

  async function change(decision, binary) {
    const ts = timestamp();
    const before = await lane.stores.config.getAgent(AGENT);
    const instructions = binary ? 'Coordinate the shipping team.' :
      decision === 'Approve' ? 'Help the team plan shipments.' : 'Schedule dock pickups.';
    const mark = lane.slack.wireLog.length;
    let proposal;
    const steps = [
      { name: 'activate_skill', args: { name: 'agent-authoring' } },
      { name: 'inspect_workspace', args: {} },
      { name: 'propose_workspace_changes', args: {
        idempotencyKey: 'edit-' + ts, guideVersion: AGENT_AUTHORING_GUIDE_VERSION, authoringReason: 'agent_edit',
        operations: [{ itemId: 'instructions', kind: 'update_agent', agentId: AGENT, expectedRevision: before.revision,
          patch: { instructions } }],
      } },
    ];
    const edit = register(ts, (body) => {
      const result = JSON.parse(JSON.parse(resultText(body)));
      assert.equal(result.ok, true);
      proposal = result.result;
      return proposal.presentation.slack;
    }, steps);
    const submit = () => deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts,
      text: mention + 'Change your instructions to: ' + instructions });
    if (binary) await refreshedClaude(binary, edit, steps, submit);
    else {
      await submit();
      check(edit);
    }
    assert.equal(edit.requests.length, 4);
    const [opening, resumed] = edit.requests;
    const proposalTool = binary ? 'mcp__practice__propose_workspace_changes' : 'propose_workspace_changes';
    assert.ok(!opening.tools.some((t) => t.name === proposalTool));
    assert.ok(resumed.tools.some((t) => t.name === proposalTool));
    if (binary) assert.equal(resumed.messages[2].content[0].content[0].text, edit.guide);
    else assert.deepEqual(resumed.input.filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output]),
      [['call_0', edit.guide]]);
    assert.deepEqual(edit.requests.slice(2).map(resultText), [...edit.workspaceOutputs]);
    assert.ok(proposal?.proposalId);
    const stored = () => lane.stores.management.getChangeSetProposal(proposal.proposalId);
    assert.equal((await stored()).status, 'pending');
    assert.deepEqual(await lane.stores.config.getAgent(AGENT), before);
    const buttons = wire(mark).find((e) => e.method === 'chat.postMessage' && e.body.blocks.some((b) => b.type === 'actions'));
    assert.equal(buttons.body.thread_ts, ts);
    const preview = wire(mark).find((e) => e.method === 'chat.startStream');
    assert.equal(preview.body.chunks.map((part) => part.text).join(''), proposal.presentation.slack);
    assert.ok(!preview.body.chunks.some((part) => part.text.includes(proposal.proposalId)));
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
    console.log('PASS workspace change', decision, edit.harness);
  }
  if (claude) {
    await change('Approve', claude);
    await slackFiles(files, { paged: true, refresh });
  }
  for (const paged of [true, false]) await slackFiles(files, { paged });
  await change('Approve');
  await change('Cancel');
}
