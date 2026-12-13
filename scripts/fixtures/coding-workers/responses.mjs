import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const scenario = process.argv[2];
const commands = JSON.parse(readFileSync('/fixture/commands.json', 'utf8'));
let calls = 0;
const ledger = [];
const server = createServer(async (request, response) => {
  if (request.url !== '/v1/responses') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  const { model, input } = JSON.parse(body);
  assert.equal(model, 'gpt-5.4');
  const n = ++calls;
  writeFileSync('/tmp/count', String(n));
  const outputs = input.filter((item) => item.type === 'function_call_output');
  const step = outputs.length;
  assert.ok(n <= 4 && step <= 2);
  if (step >= 1) assert.match(JSON.stringify(outputs[0]), /ERR_ASSERTION/);
  if (step === 2) assert.match(JSON.stringify(outputs[1]), /addition passed/);
  if (n === 1) {
    assert.ok(JSON.stringify(input).includes('Fix addition.'));
    assert.ok(!body.includes('coordinator-only'));
    if (scenario === 'retry' || scenario === 'rejected') {
      const status = scenario === 'retry' ? 503 : 400;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Fixture failure' } }));
      return;
    }
    if (scenario === 'busy-stop') {
      commands[0] = `node -e "const fs = require('node:fs');
        fs.writeFileSync('/tmp/in-command', String(process.pid));
        const timer = setInterval(() => {
          if (fs.existsSync('/tmp/resume-command')) {
            fs.writeFileSync('late-write', 'too late');
            clearInterval(timer);
          }
        }, 25);"
      `;
    } else if (scenario !== 'normal') {
      while (!existsSync('/tmp/release')) await delay(20);
    }
  } else if (scenario === 'steer') {
    assert.ok(body.includes('Keep the export unchanged.'));
    writeFileSync('/tmp/guided', 'yes');
  }

  const id = 'resp_' + n;
  const item = step < 2
    ? { type: 'function_call', name: 'exec_command', id: 'fc_' + n, call_id: 'call_' + n,
        arguments: JSON.stringify({ cmd: commands[step] }) }
    : { type: 'message', id: 'answer', role: 'assistant', content: [{ type: 'output_text', text: 'Addition fixed.' }] };
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, fields) => response.write('data: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('response.created', { response: { id, status: 'in_progress' } });
  send('response.output_item.added', { item, output_index: 0 });
  send('response.output_item.done', { item, output_index: 0 });
  const usage = { input_tokens: 42, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5, total_tokens: 47 };
  ledger.push({ id, usage });
  writeFileSync('/tmp/ledger', JSON.stringify(ledger));
  send('response.completed', { response: { id, status: 'completed', output: [item], usage } });
  response.end();
});
server.listen(4317, '127.0.0.1', () => writeFileSync('/tmp/ready', 'ready'));
