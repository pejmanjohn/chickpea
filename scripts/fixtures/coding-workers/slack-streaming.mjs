import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT } from '../../../src/slack/presentation-intent.ts';
import { finalAnswer } from '../../../tests/helpers/practice-responses.ts';
import { MEMBER, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';
import { withClaudeWorker } from './private-claude.mjs';

const opening = 'On Monday, use the east dock for the first truck from Montréal. Allow thirty minutes for unloading.';
const prefix = opening + '\n\n';
const rest = 'Check the packing list before releasing the truck. On Tuesday the crew moves to the west dock.';
const answer = prefix + rest;

export async function codexResponse(seq, write, item, usage, hold) {
  const response = { id: 'resp_' + randomUUID(), model: 'gpt-5.4' };
  const send = (type, fields) => write({ seq, chunk: Buffer.from('data: ' + JSON.stringify({ type, ...fields }) + '\n\n').toString('base64') });
  write({ httpStatus: 200, seq });
  send('response.created', { response: { ...response, status: 'in_progress' } });
  send('response.output_item.added', { item: hold ? { ...item, content: [] } : item, output_index: 0 });
  if (hold) {
    const part = { item_id: item.id, output_index: 0, content_index: 0 };
    send('response.content_part.added', { ...part, part: { type: 'output_text', text: '' } });
    send('response.output_text.delta', { ...part, delta: prefix });
    if (!await hold()) return;
    send('response.output_text.delta', { ...part, delta: rest });
    send('response.output_text.done', { ...part, text: answer });
    send('response.content_part.done', { ...part, part: item.content[0] });
  }
  send('response.output_item.done', { item, output_index: 0 });
  send('response.completed', { response: { ...response, status: 'completed', output: [item], usage } });
  write({ seq, done: true });
  return { id: response.id, usage };
}

async function streamTurn({ lane, timestamp, routes, deliver }, binary, interrupt = false) {
  const ts = timestamp();
  const event = { type: 'message', channel, channel_type: 'channel', user: OWNER, ts,
    text: '<!subteam^SSPROUT|@sprout> Walk me through both days of the unloading plan.' };
  const route = { harness: binary ? 'claude-code' : 'codex', commands: [], events: [], requests: [], workspaceOutputs: new Set() };
  routes.set('msg:' + channel + ':' + ts, route);
  const mark = lane.slack.wireLog.length;
  const writes = () => lane.slack.wireLog.slice(mark).filter(({ method }) => method.startsWith('chat.'));
  let early = [];
  let pressing;
  async function hold() {
    const deadline = Date.now() + 5000;
    while (!writes().length && Date.now() < deadline) await pause(25);
    early = writes();
    if (interrupt && early.length) {
      const press = { type: 'agent_session_stopped', channel, thread_ts: ts,
        user: MEMBER, event_ts: timestamp(), streaming_message_ts: [] };
      pressing = deliver(press).then(() => deliver(press));
      return false;
    }
    return true;
  }
  route.respond = (body) => {
    route.requests.push(body);
    if (route.requests.length === 1) {
      assert.ok(body.tools.some((tool) => tool.name === 'stream_answer'));
      return { type: 'function_call', id: 'fc_stream', call_id: 'call_stream', name: 'stream_answer', arguments: '{}' };
    }
    route.hold = hold;
    return finalAnswer(answer);
  };
  if (binary) {
    const hostId = randomUUID();
    await withClaudeWorker(binary, hostId, {
      mounted: [{ name: 'stream_answer', args: {} }], answer, stream: { prefix, hold, interrupt },
      inspect: (text) => route.requests.push(JSON.parse(text)),
    }, async (exchange, reports) => {
      route.claude = { hostId, exchange, reports };
      await deliver(event);
    });
  } else await deliver(event);
  await pressing;
  if (route.error) throw route.error;
  await deliver(event);
  assert.equal(route.requests.length, 2);
  const returned = route.requests[1];
  const output = binary ? returned.messages.at(-1).content[0].content[0].text : returned.input.at(-1).output;
  assert.equal(output, JSON.stringify(SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT));
  assert.deepEqual(early.map((entry) => entry.method), ['chat.startStream'], 'Slack must receive the opening before the provider finishes');
  const [start] = early;
  assert.equal(start.ok, true);
  assert.equal(start.body.channel, channel);
  assert.equal(start.body.thread_ts, ts);
  assert.equal(start.body.username, 'Sprout');
  assert.match(start.body.icon_url, /\/agent_sprout\/avatar\/\d+$/);
  assert.equal(start.body.recipient_user_id, OWNER);
  assert.equal(start.body.chunks[0].text, opening);
  const posts = writes();
  const stop = posts.at(-1);
  assert.equal(stop.method, 'chat.stopStream');
  assert.equal(stop.body.ts, start.responseTs);
  assert.match(stop.body.blocks.at(-1).elements[0].text, /^Sprout \| local-stub\/web-chat-e2e \| /);
  assert.ok(posts.every((entry) => entry.ok && entry.body.channel === channel));
  assert.ok(posts.slice(1, -1).every((entry) => entry.method === 'chat.appendStream' && entry.body.ts === start.responseTs));
  const approved = interrupt ? 'Stopped by <@' + MEMBER + '>.' : answer;
  const expected = interrupt ? prefix + approved : answer;
  assert.deepEqual(lane.slack.finals().filter((entry) => entry.threadTs === ts).map((entry) => entry.text), [expected]);
  const history = await lane.stores.config.listSlackPublicContext(TEAM, channel, ts);
  // Slack retains the already displayed paragraph. The stopped turn approves only the stop note.
  assert.deepEqual(history.map((row) => row.text), [event.text, approved]);
  assert.deepEqual(route.commands, ['start', 'permit', 'result', 'permit', ...(interrupt ? ['stop'] : []), 'erase']);
  assert.equal(!!route.aborted, interrupt);
  assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
  console.log('PASS early Slack answer', route.harness, interrupt ? 'stopped' : 'complete');
}

export async function streaming(options) {
  await streamTurn(options);
  if (options.claude) await streamTurn(options, options.claude);
  await streamTurn(options, undefined, true);
  if (options.claude) await streamTurn(options, options.claude, true);
}
