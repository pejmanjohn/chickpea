import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function reply(res, call, answer, stream, model, toolName, inputTokens = 40) {
  const id = 'msg_' + randomUUID();
  const usage = { input_tokens: inputTokens, output_tokens: 6 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('message_start', { message: {
    id, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 },
  } });
  send('content_block_start', { index: 0, content_block: answer
    ? { type: 'text', text: '' } : { type: 'tool_use', id: call.id, name: toolName(call.name), input: {} } });
  send('content_block_delta', { index: 0, delta: answer
    ? { type: 'text_delta', text: stream?.prefix ?? answer } : { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } });
  if (stream) {
    assert.ok(answer.startsWith(stream.prefix));
    if (!await stream.hold()) return;
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer.slice(stream.prefix.length) } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: answer ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: usage.output_tokens },
  });
  send('message_stop', {});
  res.end();
  return { id, usage };
}
