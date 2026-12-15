// Offline macOS fixture. Only this invocation's synthetic Messages and MCP endpoints are reachable.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

import { PracticeWorker } from '../../../src/sandbox/native/practice-worker.ts';
import { assertNoPracticeKey } from '../../../tests/helpers/practice-account.ts';
import { NATIVE_READ } from '../../../tests/helpers/private-practice.ts';
import { MCP_SECRET_REF, MCP_URL } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';

const model = 'claude-sonnet-4-6';
export const claudeEngine = { harness: 'claude-code', model: 'anthropic/' + model, fundingId: 'fixture-paired' };
export const secondOrder = 'fixture-order-detail-' + randomUUID();
const tool = 'mcp__practice__' + NATIVE_READ;
const invocation = 'toolu_order_43';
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

function reply(res, answer) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('message_start', { message: {
    id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 },
  } });
  send('content_block_start', { index: 0, content_block: answer
    ? { type: 'text', text: '' } : { type: 'tool_use', id: invocation, name: tool, input: {} } });
  send('content_block_delta', { index: 0, delta: answer
    ? { type: 'text_delta', text: answer } : { type: 'input_json_delta', partial_json: '{"order":"43"}' } });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: answer ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 6 },
  });
  send('message_stop', {});
  res.end();
}

async function serveRead(read, body, res) {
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
    const { name, description, inputSchema } = read;
    result = { tools: [{ name, description, inputSchema }] };
  } else {
    assert.equal(method, 'tools/call');
    assert.equal(params.name, read.name);
    assert.deepEqual(params.arguments, { order: '43' });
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
  const permits = [];
  const commands = [];
  const errors = [];
  let arrivals = 0;
  let turn;
  let permit;
  let child;
  let closed;
  let erased = false;
  let killed = false;
  async function handle(req, res) {
    const route = req.url.split('?')[0];
    if (route === '/v1/messages') arrivals++;
    if (route === path && req.method === 'GET') return res.writeHead(405).end();
    assert.equal(req.method, 'POST');
    req.setEncoding('utf8');
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (route === path) return serveRead(turn.reads[0], body, res);
    assert.equal(route, '/v1/messages');
    permits.push(await permit());
    assertNoPracticeKey(body);
    for (const value of [raw, MCP_URL, MCP_SECRET_REF]) assert.ok(!text.includes(value));
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    assert.deepEqual(body.tools.map(({ name }) => name), [tool]);
    assert.ok(body.system.some((part) => part.text === turn.instructions));
    assert.equal(body.messages[0].role, 'user');
    options.inspect(text);
    if (permits.length === 1) {
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].content.length, 1);
      assert.ok(body.messages[0].content[0].text === turn.message);
      assert.ok(!text.includes(secondOrder));
      return reply(res);
    }
    assert.equal(permits.length, 2);
    assert.equal(body.messages.length, 3);
    // The CLI replays the same user text as a string after the tool call.
    assert.ok(body.messages[0].content === turn.message);
    assert.deepEqual(body.messages[1].content[0].input, { order: '43' });
    assert.equal(body.messages[1].content[0].id, invocation);
    const result = body.messages.at(-1).content.find((part) => part.type === 'tool_result');
    assert.equal(result.tool_use_id, invocation);
    assert.deepEqual(result.content, [{ type: 'text', text: secondOrder }]);
    reply(res, options.answer);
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
      assert.deepEqual(turn.reads.map(({ name }) => name), [NATIVE_READ]);
      const config = { mcpServers: { practice: { type: 'http', url: url + path } } };
      const operation = promisify(execFile)('/usr/bin/sandbox-exec', [...args,
        '--bare', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', JSON.stringify(config),
        '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', tool, '--model', model,
        '--output-format', 'json', '--max-turns', '2', '--system-prompt', turn.instructions, '--print',
      ], isolated);
      child = operation.child;
      closed = new Promise((resolve) => child.once('close', (code, signal) => resolve([code, signal])));
      child.stdin.end(turn.message);
      try {
        const result = JSON.parse((await operation).stdout);
        assert.equal(result.is_error, false);
        return result.result;
      } catch (error) {
        if (!turn.signal.aborted) errors.push(error);
        throw error;
      }
    },
    stop,
    async erase() {
      assert.deepEqual(await closed, options.beforeRead ? [null, 'SIGKILL'] : [0, null]);
      rmSync(home, { recursive: true, force: true });
      erased = true;
    },
  });
  try {
    assert.equal(execFileSync('/usr/bin/sandbox-exec', [...args, '--version'], isolated).trim(), '2.1.335 (Claude Code)');
    const row = await run(async (message) => {
      commands.push(message.command.kind);
      assertNoPracticeKey(message);
      const response = await worker.receive(message);
      if (response.progress.kind === 'read') {
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        await options.beforeRead?.();
      }
      return response;
    }).catch((error) => { throw errors[0] ?? error; });
    if (errors.length) throw errors[0];
    assert.deepEqual(permits, options.beforeRead ? [1] : [1, 3]);
    assert.equal(arrivals, permits.length);
    assert.equal(killed, !!options.beforeRead);
    const actions = commands.filter((c) => c !== 'poll');
    if (options.beforeRead) assert.match(actions.join(' '), /^start permit (stop )+erase$/);
    else assert.deepEqual(actions, ['start', 'permit', 'result', 'permit', 'erase']);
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
