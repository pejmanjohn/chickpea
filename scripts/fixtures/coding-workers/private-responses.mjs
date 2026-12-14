// The disposable provider shares only loopback with Codex. The test host answers each request over stdio.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const replies = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
let next = 0;
createServer(async (request, response) => {
  if (request.url !== '/v1/responses' || request.method !== 'POST') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  console.log(JSON.stringify({ request: JSON.parse(body) }));
  const { value, done } = await replies.next();
  const item = done || value === 'deny' ? { httpStatus: 403 } : JSON.parse(value);
  if (item.httpStatus) {
    response.writeHead(item.httpStatus, { 'Content-Type': 'text/event-stream' });
    if (!item.seq) return response.end();
    for (;;) {
      const line = await replies.next();
      if (line.done) return response.destroy();
      const frame = JSON.parse(line.value);
      if (frame.seq !== item.seq || frame.error) return response.destroy();
      if (frame.done) return response.end();
      response.write(Buffer.from(frame.chunk, 'base64'));
    }
  }
  const id = 'resp_' + ++next;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, fields) => response.write('data: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('response.created', { response: { id, status: 'in_progress' } });
  send('response.output_item.added', { item, output_index: 0 });
  send('response.output_item.done', { item, output_index: 0 });
  const usage = { input_tokens: 20, output_tokens: 4, total_tokens: 24 };
  send('response.completed', { response: { id, status: 'completed', output: [item], usage } });
  response.end();
}).listen(4317, '127.0.0.1', () => console.log('ready'));
