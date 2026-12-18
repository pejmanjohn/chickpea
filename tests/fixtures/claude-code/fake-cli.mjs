// Stand-in for the pinned Claude Code CLI 2.1.345 in --print stream-json mode.
// argv: <mode> <report file> [tool name] <CLI arguments...>. The report records what the CLI received.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

const [mode, reportFile, ...argv] = process.argv.slice(2);
const requested = argv[0]?.startsWith('--') ? undefined : argv.shift();
const report = { argv, env: { ...process.env }, cwd: process.cwd(), mcp: [], calls: [] };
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
  const text = await response.text();
  report.mcp.push({ method, status: response.status, body: text ? JSON.parse(text) : undefined });
  save();
  return text ? JSON.parse(text) : undefined;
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

delta('Let me ');
delta('check.');
delta('sub-agent text', 'toolu_parent');
const tool = requested === undefined ? tools[0] : tools.find(({ name }) => name === requested);
if (!tool) process.exit(2);
const toolUseId = 'toolu_fake_1';
const call = () => rpc('tools/call', { name: tool.name, arguments: { order: '43' }, _meta: { 'claudecode/toolUseId': toolUseId } });
print({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'mcp__chickpea__' + tool.name, input: { order: '43' } }] } });
if (mode === 'stop-mid-read') {
  report.helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid;
  save();
  await call().catch(() => {});
  await new Promise(() => setInterval(() => {}, 1000));
}
report.calls = [await call()];
save();
const output = report.calls[0].result.content[0].text;
print({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: output }] }] } });
delta('Order 43: ');
delta(output);
print({ type: 'assistant', message: { content: [{ type: 'text', text: 'Order 43: ' + output }] } });
print({ type: 'result', subtype: 'success', is_error: false, result: 'Order 43: ' + output, session_id: session });
