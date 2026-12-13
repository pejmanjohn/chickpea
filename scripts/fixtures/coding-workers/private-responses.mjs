// The disposable provider shares only loopback with Codex. The test host answers each request over stdio.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const replies = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
let next = 0;
createServer(async (request, response) => {
  if (request.url !== '/v1/responses' || request.method !== 'POST') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  console.log(JSON.stringify(JSON.parse(body)));
  const { value, done } = await replies.next();
  if (done || value === 'deny') return response.writeHead(403).end();
  const item = JSON.parse(value);
  const id = 'resp_' + ++next;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, fields) => response.write('data: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('response.created', { response: { id, status: 'in_progress' } });
  send('response.output_item.added', { item, output_index: 0 });
  send('response.output_item.done', { item, output_index: 0 });
  send('response.completed', { response: { id, status: 'completed', output: [item],
    usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } } });
  response.end();
}).listen(4317, '127.0.0.1', () => console.log('ready'));
