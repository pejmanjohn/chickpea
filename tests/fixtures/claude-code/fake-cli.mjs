// Stand-in for the pinned Claude Code CLI 2.1.345 in --print stream-json mode.
// argv: <mode> <report file> [tool name] <CLI arguments...>. The report records what the CLI received.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const [mode, reportFile, ...argv] = process.argv.slice(2);
const requested = argv[0]?.startsWith('--') ? undefined : argv.shift();
const report = { pid: process.pid, argv, env: { ...process.env }, cwd: process.cwd(), mcp: [], calls: [] };
const save = () => {
  writeFileSync(reportFile + '.tmp', JSON.stringify(report));
  renameSync(reportFile + '.tmp', reportFile);
};
const print = (line) => process.stdout.write(JSON.stringify(line) + '\n');

const flags = new Map();
const allowed = [];
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i];
  if (['--no-session-persistence', '--strict-mcp-config', '--verbose', '--include-partial-messages', '--print'].includes(flag)) {
    flags.set(flag, true);
  } else if (flag === '--allowedTools') {
    allowed.push(argv[++i]);
  } else if (['--resume', '--mcp-config', '--permission-mode', '--tools', '--model', '--output-format', '--max-turns', '--system-prompt-file'].includes(flag)) {
    flags.set(flag, argv[++i]);
  } else {
    process.stderr.write('error: unknown option ' + flag + '\n');
    process.exit(2);
  }
}
for (const required of ['--no-session-persistence', '--strict-mcp-config', '--verbose', '--print', '--mcp-config', '--model', '--system-prompt-file']) {
  if (!flags.has(required)) process.exit(2);
}
if (flags.get('--output-format') !== 'stream-json' || flags.get('--permission-mode') !== 'dontAsk' || flags.get('--tools') !== '') process.exit(2);
report.systemPrompt = readFileSync(flags.get('--system-prompt-file'), 'utf8');
report.allowed = allowed;
if (flags.has('--resume')) {
  const path = flags.get('--resume');
  report.resume = { path, mode: statSync(path).mode & 0o777, lines: readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse) };
}
if (mode === 'startup') save();
report.stdin = readFileSync(0, 'utf8');
save();
// A CLI can quote its input in a warning. The driver must not pass that on.
process.stderr.write('warning: prompt was ' + report.stdin + '\n');

const url = JSON.parse(flags.get('--mcp-config')).mcpServers.chickpea.url;
let rpcId = 0;
async function rpc(method, params, notify = false) {
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++rpcId }) };
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body),
  });
  let reply;
  if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
    const lines = createInterface({ input: Readable.fromWeb(response.body) });
    for await (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6));
      if (event.method === 'notifications/tools/list_changed') {
        const { result } = await rpc('tools/list');
        report.refreshed = result.tools.map(({ name }) => name);
      } else if (event.id === body.id) {
        reply = event;
        break;
      }
    }
  } else {
    const text = await response.text();
    if (text) reply = JSON.parse(text);
  }
  report.mcp.push({ method, status: response.status, body: reply });
  save();
  return reply;
}

const session = 'fake-session';
const delta = (text, parent = null) => print({ type: 'stream_event', parent_tool_use_id: parent, session_id: session,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

await rpc('server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.345' } });
await rpc('notifications/initialized', undefined, true);
report.get = (await fetch(url, { headers: { accept: 'text/event-stream' } })).status;
const { result: { tools } } = await rpc('tools/list');
report.listed = tools.map(({ name }) => name);
save();
print({ type: 'system', subtype: 'init', session_id: session, tools: tools.map(({ name }) => 'mcp__chickpea__' + name) });
print({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' }, session_id: session });
process.stdout.write('not json at all\n');

if (mode === 'exit-nonzero') {
  delta('partial');
  process.exit(1);
}
if (mode === 'is-error') {
  print({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 401', session_id: session });
  process.exit(0);
}

async function modelRequest(stream = false) {
  if (!process.env.ANTHROPIC_BASE_URL) return;
  const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST', body: JSON.stringify({ placeholder: process.env.CLAUDE_CODE_OAUTH_TOKEN, model: flags.get('--model') }),
  });
  if (!response.ok) process.exit(2);
  if (!stream) return response.text();
  let text = '';
  for await (const line of createInterface({ input: Readable.fromWeb(response.body) })) {
    const part = JSON.parse(line);
    delta(part);
    text += part;
  }
  return text;
}

function use(name, input, id = 'toolu_fake_1') {
  return { type: 'tool_use', id, name: 'mcp__chickpea__' + name, input };
}

async function call({ id, name, input }) {
  const reply = await rpc('tools/call', {
    name: name.slice('mcp__chickpea__'.length), arguments: input, _meta: { 'claudecode/toolUseId': id },
  });
  report.calls.push(reply);
  save();
  print({ type: 'user', message: { content: [{
    type: 'tool_result', tool_use_id: id, ...(reply.result.isError ? { is_error: true } : {}), content: reply.result.content,
  }] } });
  return reply.result.content[0].text;
}

async function singleCall(request) {
  print({ type: 'assistant', message: { content: [request] } });
  return call(request);
}

function startHelper() {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  helper.unref();
  process.on('exit', () => helper.kill());
  report.helper = helper.pid;
  save();
}

function answer(text) {
  print({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  print({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: session });
}

await modelRequest();
if (mode === 'file-check') {
  if (report.stdin.includes('<slack_file_delivery_check ')) {
    if (report.listed.includes('bash')) {
      await singleCall(use('bash', { command: 'printf repeated' }, 'toolu_repeat'));
      await modelRequest();
    }
    await singleCall(use('complete_file_delivery', { files: [] }, 'toolu_finish'));
    await modelRequest();
    answer('The shell printed finished.');
  } else {
    await singleCall(use('bash', { command: 'printf finished' }));
    await modelRequest();
    answer('It printed finished.');
  }
} else if (mode === 'memory') {
  if (report.resume) {
    delta('I saved the new hours.');
    answer('I saved the new hours.');
  } else {
    const inspect = use('inspect_memory', { agentId: 'agent_sprout' });
    const { result: { revision } } = JSON.parse(JSON.parse(await singleCall(inspect)));
    await modelRequest();
    const save = use('update_agent_memory', { expectedRevision: revision, body: 'The warehouse opens at nine.' }, 'toolu_save');
    await singleCall(save);
  }
} else if (mode === 'stream' || mode === 'stop-stream') {
  if (mode === 'stop-stream') startHelper();
  await singleCall(use('stream_answer', {}));
  answer(await modelRequest(true));
} else if (mode === 'large-result') {
  const page = await singleCall(use(requested, { order: '43' }));
  await modelRequest();
  answer(page.trimEnd().split('\n').at(-1));
} else if (mode === 'activate') {
  await singleCall(use('activate_skill', { name: 'agent-authoring' }));
  await modelRequest();
  answer('I can propose workspace changes.');
} else {
  delta('Let me ');
  delta('check.');
  delta('sub-agent text', 'toolu_parent');
  const tool = requested === undefined ? tools[0] : tools.find(({ name }) => name === requested);
  if (!tool) process.exit(2);
  const calls = [use(tool.name, { order: '43' })];
  if (mode === 'two-calls' || mode === 'late-spend') calls.push(use(tool.name, { order: '44' }, 'toolu_fake_2'));
  print({ type: 'assistant', message: { content: calls } });
  if (mode === 'stop-mid-read') startHelper();
  let output;
  for (const request of calls) output = await call(request);
  await modelRequest();
  if (mode === 'stop-mid-read') await new Promise(() => setInterval(() => {}, 1000));
  const prefix = 'Order ' + calls.at(-1).input.order + ': ';
  delta(prefix);
  delta(output);
  answer(prefix + output);
}
