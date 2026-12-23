// Offline macOS fixture. Only this invocation's synthetic Messages and MCP endpoints are reachable.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { PracticeWorker } from '../../../src/sandbox/native/practice-worker.ts';
import { assertNoPracticeKey } from '../../../tests/helpers/practice-account.ts';
import { NATIVE_READ } from '../../../tests/helpers/private-practice.ts';
import { MCP_SECRET_REF, MCP_URL } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';

const model = 'claude-sonnet-4-6';
export const claudeEngine = { harness: 'claude-code', model: 'anthropic/' + model, fundingId: 'fixture-paired' };
export const secondOrder = 'fixture-order-detail-' + randomUUID();
const toolName = (name) => 'mcp__practice__' + name;
const lookup = { name: NATIVE_READ, args: { order: '43' } };
const continuation = 'Continue the same Slack request using the completed tool results above.';
const profile = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "CLI")))
(allow file-read* file-map-executable (literal (param "CLI")) (subpath "/System/Library") (subpath "/usr/lib"))
(allow file-read* (subpath "/usr/share/icu") (subpath "/usr/share/zoneinfo") (subpath "/private/var/db/timezone")
  (literal "/private/etc/localtime") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* (subpath (param "HOME")) (literal "/dev/null"))
(allow sysctl-read)
(allow network-outbound (remote tcp (param "SERVER")))`;

// Streamed stdin starts a model request before the last tool result has arrived.
// Resume the host-confirmed calls and, on a file check, the answer they produced.
function historyFile(home, message, completed, previousAnswer) {
  const messages = [{ role: 'user', content: message }];
  for (const { name, callId, args, output, error } of completed) {
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: toolName(name), input: args }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, ...(error ? { is_error: true } : {}), content: [{ type: 'text', text: output }] }] },
    );
  }
  if (previousAnswer) messages.push({ role: 'assistant', content: [{ type: 'text', text: previousAnswer }] });
  const sessionId = randomUUID();
  const file = home + '/' + sessionId + '.jsonl';
  let parentUuid = null;
  const lines = messages.map((message) => {
    const uuid = randomUUID();
    const line = JSON.stringify({ sessionId, uuid, parentUuid, type: message.role, message,
      timestamp: new Date().toISOString(), cwd: home, isSidechain: false, version: '2.1.335' });
    parentUuid = uuid;
    return line;
  });
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  return { file, messages };
}

async function reply(res, call, answer, stream) {
  const id = 'msg_' + randomUUID();
  const usage = { input_tokens: 40, output_tokens: 6 };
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

async function serveTools(reads, call, body, res) {
  const { id, method, params } = body;
  if (method === 'server/discover') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' },
    }));
  }
  if (method === 'notifications/initialized') return res.writeHead(202).end();
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'practice', version: '1.0' } };
  } else if (method === 'tools/list') {
    result = { tools: reads.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  } else {
    assert.equal(method, 'tools/call');
    assert.equal(params.name, call.name);
    assert.deepEqual(params.arguments, call.args);
    const read = reads.find(({ name }) => name === params.name);
    assert.ok(read);
    result = { content: [{ type: 'text', text: await read.call(params.arguments) }] };
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

export async function withClaude(binary, placement, owner, options, run) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const hostId = placement.hosts.pair(owner, publicKey, Date.now() + 60_000);
  return withClaudeWorker(binary, hostId, options, async (exchange) => {
    await placement.hosts.connect(hostId, async (challenge) => sign(null, Buffer.from(challenge), privateKey), exchange);
    return run({ kind: 'paired', hostId });
  });
}

export async function withClaudeWorker(binary, hostId, options, run) {
  assert.equal(process.platform, 'darwin');
  const cli = realpathSync(binary);
  const path = '/' + randomUUID();
  const steps = options.mounted ?? [lookup];
  const stopAtTool = !!(options.beforeRead || options.refresh);
  const interrupted = stopAtTool || !!options.stream?.interrupt;
  const calls = [];
  const outputs = [];
  const permits = [];
  const reports = new Map();
  const commands = [];
  const errors = [];
  let arrivals = 0;
  let turn;
  let permit;
  let child;
  let closed;
  let erased = false;
  let killed = false;
  let history;
  let prompt;
  async function handle(req, res) {
    const route = req.url.split('?')[0];
    if (route === '/v1/messages') arrivals++;
    if (route === path && req.method === 'GET') return res.writeHead(405).end();
    assert.equal(req.method, 'POST');
    req.setEncoding('utf8');
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (route === path) return serveTools(turn.reads, calls.at(-1), body, res);
    assert.equal(route, '/v1/messages');
    const seq = await permit();
    permits.push(seq);
    assertNoPracticeKey(body);
    for (const value of [raw, MCP_SECRET_REF]) assert.ok(!text.includes(value));
    // Only a verbatim workspace tool result may include the synthetic server address.
    const workspaceResults = new Set(body.messages.flatMap(({ content }) => Array.isArray(content)
      ? content.filter((part) => part.type === 'tool_result' && options.workspaceOutputs?.has(part.content[0]?.text))
      : []));
    assert.ok(!JSON.stringify(body, (_, value) => workspaceResults.has(value) ? null : value).includes(MCP_URL));
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    assert.deepEqual(body.tools.map(({ name }) => name).sort(), turn.reads.map(({ name }) => toolName(name)).sort());
    for (const read of turn.reads) {
      const tool = body.tools.find(({ name }) => name === toolName(read.name));
      // The pinned CLI renders the ellipsis in the authoring schema's example URL as three dots.
      const schema = JSON.stringify(read.inputSchema, (key, value) =>
        key === 'description' && typeof value === 'string' ? value.replace('mcp.example.com/s/…/mcp', 'mcp.example.com/s/.../mcp') : value);
      assert.deepEqual(tool.input_schema, JSON.parse(schema), read.name);
    }
    assert.ok(body.system.some((part) => part.text === turn.instructions));
    options.inspect(text);
    if (history) {
      if (permits.length === 1) rmSync(history.file);
      assert.deepEqual(body.messages.slice(0, history.messages.length), history.messages);
      if (!options.fileCheck) {
        assert.deepEqual(body.messages[history.messages.length], { role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] });
      }
    }
    const messages = body.messages.slice(history ? history.messages.length + (options.fileCheck ? 0 : 1) : 0);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages.length, 1 + 2 * calls.length);
    if (!calls.length) {
      assert.equal(messages[0].content.length, 1);
      assert.equal(messages[0].content[0].text, prompt);
      assert.ok(!text.includes(secondOrder));
    } else {
      // The CLI replays the same user text as a string after the tool call.
      assert.equal(messages[0].content, prompt);
    }
    assert.equal(outputs.length, calls.length);
    for (const [i, call] of calls.entries()) {
      const use = messages[2 * i + 1].content[0];
      assert.equal(use.type, 'tool_use');
      assert.deepEqual(use.input, call.args);
      assert.equal(use.name, toolName(call.name));
      assert.equal(use.id, call.id);
      const result = messages[2 * i + 2].content[0];
      assert.equal(result.type, 'tool_result');
      assert.equal(result.tool_use_id, call.id);
      assert.ok(outputs[i]);
      if (!options.mounted) assert.equal(outputs[i], secondOrder);
      assert.deepEqual(result.content, [{ type: 'text', text: outputs[i] }]);
    }
    const step = steps[calls.length];
    if (step) {
      const call = { name: step.name, args: typeof step.args === 'function' ? step.args(body) : step.args, id: 'toolu_' + randomUUID() };
      assert.ok(turn.reads.some(({ name }) => name === call.name));
      calls.push(call);
      reports.set(seq, await reply(res, call));
    } else {
      const answer = typeof options.answer === 'function' ? options.answer(body) : options.answer;
      const report = await reply(res, undefined, answer, options.stream);
      if (report) reports.set(seq, report);
    }
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!turn?.signal.aborted) errors.push(error);
      res.writeHead(400).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port;
  const home = mkdtempSync('/private/tmp/chickpea-claude-');
  const args = ['-D', 'CLI=' + cli, '-D', 'HOME=' + home, '-D', 'SERVER=localhost:' + port, '-p', profile, cli];
  const isolated = {
    cwd: home, timeout: 15_000, killSignal: 'SIGKILL', encoding: 'utf8',
    env: { HOME: home, PATH: home, TMPDIR: home, CLAUDE_CODE_TMPDIR: home, CLAUDE_CONFIG_DIR: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
      ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'fixture-only', LANG: 'en_US.UTF-8' },
  };
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) killed = child.kill('SIGKILL');
    await closed;
    return true;
  }
  const worker = new PracticeWorker({ hostId, ...claudeEngine }, {
    async execute(input, requestPermit) {
      turn = input;
      permit = requestPermit;
      if (!options.mounted) assert.deepEqual(turn.reads.map(({ name }) => name), [NATIVE_READ]);
      if (options.completed) history = historyFile(home, turn.message, options.completed, options.fileCheck?.previousAnswer);
      const allowed = turn.reads.map(({ name }) => toolName(name));
      const config = { mcpServers: { practice: { type: 'http', url: url + path } } };
      const operation = promisify(execFile)('/usr/bin/sandbox-exec', [...args,
        '--bare', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', JSON.stringify(config),
        '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', ...allowed, '--model', model,
        ...(history ? ['--resume', history.file] : []),
        '--output-format', options.mounted ? 'stream-json' : 'json',
        ...(options.mounted ? ['--verbose', '--include-partial-messages'] : []),
        '--max-turns', String(steps.length + 1), '--system-prompt', turn.instructions, '--print',
      ], isolated);
      child = operation.child;
      closed = new Promise((resolve) => child.once('close', (code, signal) => resolve([code, signal])));
      let result;
      if (options.mounted) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          try {
            const message = JSON.parse(line);
            if (message.type === 'result') result = message;
            if (message.type !== 'stream_event' || message.parent_tool_use_id != null) return;
            const event = message.event;
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') turn.onAnswerDelta(event.delta.text);
          } catch (error) {
            errors.push(error);
          }
        });
      }
      prompt = history ? options.fileCheck?.continuation ?? continuation : turn.message;
      child.stdin.end(prompt);
      try {
        const { stdout } = await operation;
        if (!options.mounted) result = JSON.parse(stdout);
        assert.equal(result.is_error, false);
        return result.result;
      } catch (error) {
        if (!turn.signal.aborted) errors.push(error);
        throw error;
      }
    },
    stop,
    async erase() {
      assert.deepEqual(await closed, interrupted ? [null, 'SIGKILL'] : [0, null]);
      rmSync(home, { recursive: true, force: true });
      erased = true;
    },
  });
  try {
    assert.equal(execFileSync('/usr/bin/sandbox-exec', [...args, '--version'], isolated).trim(), '2.1.335 (Claude Code)');
    const row = await run(async (message) => {
      commands.push(message.command.kind);
      assertNoPracticeKey(message);
      if (message.command.kind === 'result') outputs.push(message.command.output);
      const response = await worker.receive(message);
      if (response.progress.kind === 'read') {
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        await options.beforeRead?.();
      }
      return response;
    }, reports).catch((error) => { throw errors[0] ?? error; });
    if (errors.length) throw errors[0];
    assert.deepEqual(permits, Array.from({ length: steps.length + (stopAtTool ? 0 : 1) }, (_, i) => 2 * i + 1));
    assert.equal(arrivals, permits.length);
    assert.equal(killed, interrupted);
    const actions = commands.filter((c) => c !== 'poll');
    if (stopAtTool) assert.match(actions.join(' '), /^start permit (stop )+erase$/);
    else assert.deepEqual(actions, ['start', ...steps.flatMap(() => ['permit', 'result']), 'permit', ...(interrupted ? ['stop'] : []), 'erase']);
    assert.ok(erased);
    assert.ok(!existsSync(home));
    return row;
  } finally {
    await stop();
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  }
}
