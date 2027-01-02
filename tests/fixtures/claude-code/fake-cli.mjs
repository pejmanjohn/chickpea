import pins from '../../../src/sandbox/native/cli-pins.json' with { type: 'json' };
// Stand-in for the pinned Claude Code CLI in SDK stream-json mode.
// argv: <mode> <report file> [tool name] <CLI arguments...>. The report records what the CLI received.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const [mode, reportFile, ...argv] = process.argv.slice(2);
if (mode === 'exit-silent') {
  process.stderr.write('private-exit-canary\n');
  process.exit(8);
}
const requested = argv[0]?.startsWith('--') ? undefined : argv.shift();
const report = { pid: process.pid, argv, env: { ...process.env }, cwd: process.cwd(), mcp: [], calls: [] };
const save = () => {
  writeFileSync(reportFile + '.tmp', JSON.stringify(report));
  renameSync(reportFile + '.tmp', reportFile);
};
const print = (line) => process.stdout.write(JSON.stringify(line) + '\n');

const flags = new Map(argv.map(arg => {
  const split = arg.indexOf('=');
  return split < 0 ? [arg, true] : [arg.slice(0, split), arg.slice(split + 1)];
}));
for (const required of ['--no-session-persistence', '--strict-mcp-config', '--verbose', '--include-partial-messages']) {
  if (!flags.has(required)) process.exit(2);
}
if (flags.get('--tools') !== '' || (flags.has('--resume') && !flags.has('--await-initialize'))) process.exit(2);
report.allowed = [flags.get('--allowedTools')];
report.control = [];
let url;
let tools;
if (mode === 'startup' || mode === 'observe') save();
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
  if (mode !== 'preview' && !mode.startsWith('picture') || method !== 'tools/call') report.mcp.push({ method, status: response.status, body: reply });
  save();
  return reply;
}

const session = 'fake-session';
const delta = (text, parent = null) => print({ type: 'stream_event', parent_tool_use_id: parent, session_id: session,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

async function watch(response, source) {
  for await (const line of createInterface({ input: Readable.fromWeb(response.body) })) {
    if (!line.startsWith('data: ') || source !== url || mode === 'no-refresh') continue;
    if (JSON.parse(line.slice(6)).method !== 'notifications/tools/list_changed') continue;
    const { result } = await rpc('tools/list');
    if (source !== url) return;
    tools = result.tools;
    report.listed = tools.map(({ name }) => name);
    report.notifications = (report.notifications ?? 0) + 1;
    save();
  }
}

async function attach(servers) {
  url = servers.chickpea.url;
  report.serverTimeout = servers.chickpea.timeout;
  await rpc('server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: pins['claude-code'].version } });
  await rpc('notifications/initialized', undefined, true);
  const stream = await fetch(url, { headers: { accept: 'text/event-stream' } });
  report.get = stream.status;
  if (stream.ok) void watch(stream, url).catch(() => {});
  tools = (await rpc('tools/list')).result.tools;
  report.listed = tools.map(({ name }) => name);
  save();
}

const init = { commands: [], models: [], agents: [], claude_code_version: pins['claude-code'].version, session_state: 'idle' };
let batchHook, compactHook, batchDone;
let agents, received, receipt = 'pinned';
const consumed = [];
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const { type, request_id, request, message } = JSON.parse(line);
  if (type === 'user' && report.stdin) {
    const { uuid, client_composed, session_id } = JSON.parse(line);
    if (!uuid || client_composed !== true || session_id !== session) process.exit(2);
    (report.followUps ??= []).push(message.content);
    save();
    if (mode === 'hang-steer') continue;
    print({ type: 'command_lifecycle', command_uuid: uuid, state: 'queued', session_id: session });
    if (mode !== 'refuse-steer') {
      received = [uuid];
      consumed.push(uuid);
    }
    continue;
  }
  if (type === 'user') {
    report.stdin = message.content;
    save();
    // A CLI can quote its input in a warning. The driver must not pass that on.
    process.stderr.write('warning: prompt was ' + report.stdin + '\n');
    void respond().catch(() => {
      if (mode === 'crash-on-interrupt' || mode.startsWith('stop-result-')) return;
      if (mode === 'ignore-interrupt') return setInterval(() => {}, 1000);
      process.exit(2);
    });
    continue;
  }
  if (type === 'control_response' && batchDone) {
    batchDone();
    batchDone = undefined;
    continue;
  }
  if (type !== 'control_request') process.exit(2);
  report.control.push(request.subtype);
  if (mode.startsWith('hang-') || ['observe', 'early-post', 'wrong-tools', 'refused'].includes(mode)) save();
  if (mode === 'hang-' + request.subtype) continue;
  if (mode === 'early-post' && ['initialize', 'claim_session'].includes(request.subtype)) {
    const attempt = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST', body: JSON.stringify({ phase: request.subtype }),
    });
    if (attempt.status !== 403) process.exit(2);
  }
  let response = {};
  switch (request.subtype) {
    case 'initialize':
      batchHook = request.hooks?.PostToolBatch?.[0]?.hookCallbackIds[0];
      compactHook = request.hooks?.PostCompact?.[0]?.hookCallbackIds[0];
      if (flags.has('--resume')) {
        const path = flags.get('--resume');
        report.resume = { path, mode: statSync(path).mode & 0o777, lines: readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse) };
        report.systemPrompt = request.systemPrompt.join('\n');
        await attach(request.mcpServers);
      } else {
        if (!flags.has('--await-claim') || request.systemPrompt.join('')) process.exit(2);
        if (request.mcpServers && mode !== 'hang-mcp_set_servers') {
          await attach(request.mcpServers);
          report.parked = report.listed;
          if (mode === 'early-call') report.early = await rpc('tools/call', { name: 'lookup' });
          save();
        }
      }
      response = { ...init, mcp_servers_applied: !!request.mcpServers };
      break;
    case 'claim_session':
      if (request.permission_mode !== 'dontAsk') process.exit(2);
      process.chdir(request.cwd);
      report.cwd = process.cwd();
      agents = request.agents;
      if (mode === 'hang-claim') continue;
      response = { status: 'ok', cwd: request.cwd, session_id: session, parked_ms: 1, sdk_mcp_settled: true, initialize: init };
      break;
    case 'set_model':
      if (mode === 'refused') {
        print({ type: 'control_response', response: { subtype: 'error', request_id, error: 'unsupported model private text' } });
        continue;
      }
      flags.set('--model', request.model);
      report.model = request.model;
      response = { model: request.model };
      break;
    case 'set_max_thinking_tokens':
      report.maxThinkingTokens = request.max_thinking_tokens;
      break;
    case 'apply_flag_settings':
      if (request.settings.effortLevel) report.effort = request.settings.effortLevel;
      if (request.settings.agent) report.systemPrompt = agents[request.settings.agent].prompt;
      break;
    case 'mcp_set_servers':
      await attach(request.servers);
      response = { added: ['chickpea'], removed: [], errors: {} };
      break;
    case 'mcp_status':
      if (mode === 'exit-status') process.exit(1);
      const pending = flags.has('--resume') && report.control.filter(x => x === 'mcp_status').length === 1;
      response = { mcpServers: [{ name: 'chickpea', status: pending ? 'pending' : 'connected', config: { type: 'http', url },
        tools: mode === 'stale-tools' ? [] : mode === 'wrong-tools' ? [{ name: 'foreign' }] : tools.map(({ name }) => ({ name })) }] };
      break;
    case 'interrupt':
      save();
      if (mode === 'crash-on-interrupt') process.exit(1);
      if (mode.startsWith('stop-result-')) {
        const ack = () => print({ type: 'control_response', response: { subtype: 'success', request_id, response: { still_queued: [] } } });
        if (mode !== 'stop-result-early') ack();
        if (mode !== 'stop-result-missing') {
          if (mode === 'stop-result-tools') print({ type: 'user', session_id: session,
            message: { role: 'user', content: [{ type: 'tool_result', is_error: true, tool_use_id: 'toolu_fake' }] } });
          print({ type: 'user', session_id: session, message: { role: 'user', content: [{ type: 'text', text: 'Interrupted' }] } });
          print({
            type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, stop_reason: 'tool_use',
            terminal_reason: mode === 'stop-result-failure' ? 'api_error' : mode === 'stop-result-tools' ? 'aborted_tools' : 'aborted_streaming',
            queued_turn_count: 0,
          });
        }
        if (mode === 'stop-result-early') ack();
        process.exitCode = mode === 'stop-result-wrong-code' ? 2 : 1;
        continue;
      }
      if (mode === 'stop-mid-read' || mode === 'ignore-interrupt') continue;
      response = { still_queued: [] };
      break;
    default: process.exit(2);
  }
  print({ type: 'control_response', response: { subtype: 'success', request_id, response } });
}

async function respond() {
  print({ type: 'system', subtype: 'init', session_id: session, tools: tools.map(({ name }) => 'mcp__chickpea__' + name) });
  print({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' }, session_id: session });
  process.stdout.write('not json at all\n');

  if (mode === 'interrupt' || mode === 'hang-result') {
    delta('waiting');
    return;
  }
  if (mode === 'exit-nonzero') {
    delta('partial');
    process.exit(1);
  }
  if (mode === 'duplicate-result') {
    answer('private-exit-canary');
    return answer('private-exit-canary');
  }
  if (mode.startsWith('api-')) {
    const error = mode.slice(4);
    print({ type: 'assistant', parent_tool_use_id: null, error, message: { content: [] }, session_id: session });
    print({ type: 'result', subtype: 'success', is_error: true, result: 'private-exit-canary', session_id: session,
      terminal_reason: error === 'invalid_request' ? 'prompt_too_long' : 'api_error',
      api_error_status: { authentication_failed: 401, rate_limit: 429, server_error: 503 }[error] });
    process.exit(0);
  }
  if (mode === 'is-error') {
    print({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 401 private-exit-canary', session_id: session });
    process.exit(0);
  }

  let viewed;
  async function modelRequest(stream = false, tries = 1) {
    if (!process.env.ANTHROPIC_BASE_URL) return;
    if (receipt === 'pinned' && consumed.length) {
      print({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: consumed });
    }
    const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST', body: JSON.stringify({ viewed, placeholder: process.env.CLAUDE_CODE_OAUTH_TOKEN, model: flags.get('--model') }),
    });
    if (!response.ok && tries > 1) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 250));
      return modelRequest(stream, tries - 1);
    }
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
    if (mode === 'preview') {
      const [text, picture] = reply.result.content;
      report.previewReceived = text.type === 'text' && picture?.type === 'image' && picture.mimeType === 'image/png' &&
        Buffer.from(picture.data, 'base64').subarray(8).toString().startsWith('picture-private-');
    } else if (mode.startsWith('picture')) {
      viewed = reply.result.content;
    } else report.calls.push(reply);
    save();
    print({ type: 'user', message: { content: [{
      type: 'tool_result', tool_use_id: id, ...(reply.result.isError ? { is_error: true } : {}), content: reply.result.content,
    }] } });
    return reply.result.content[0].text;
  }

  function assistant(block) {
    if (received && (receipt === 'pinned' || receipt === 'stream')) {
      print({ type: 'stream_event', event: { type: 'message_start' }, user_message_uuids: received });
    }
    const ids = receipt === 'pinned' || receipt === 'assistant' ? received
      : receipt === 'answer' && block.type === 'text' ? consumed : undefined;
    print({ type: 'assistant', user_message_uuids: ids, message: { content: [block] } });
    received = undefined;
  }

  async function singleCall(request) {
    assistant(request);
    return call(request);
  }

  async function batch(...calls) {
    if (!batchHook) return;
    const done = Promise.withResolvers();
    batchDone = done.resolve;
    print({ type: 'control_request', request_id: 'batch_' + calls[0].tool_use_id, request: {
      subtype: 'hook_callback', callback_id: batchHook, input: { hook_event_name: 'PostToolBatch', tool_calls: calls },
    } });
    await done.promise;
  }

  function startHelper() {
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    helper.unref();
    process.on('exit', () => helper.kill());
    report.helper = helper.pid;
    save();
  }

  function answer(text) {
    assistant({ type: 'text', text });
    const ids = receipt === 'pinned' || receipt === 'result' ? consumed : undefined;
    print({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: session, user_message_uuids: ids });
  }

  function ending(reason, streamed = false) {
    const emit = (type, fields) => print({ type: 'stream_event', session_id: session, parent_tool_use_id: null, event: { type, ...fields } });
    if (!streamed) emit('message_start');
    if (reason === 'thinking') emit('content_block_start', { content_block: { type: 'thinking' } });
    const stop_reason = reason === 'max_tokens' || reason === 'refusal' ? reason : 'end_turn';
    emit('message_delta', { delta: { stop_reason } });
    emit('message_stop');
  }

  if (mode === 'host-cut') {
    await modelRequest(true);
    ending('max_tokens', true);
    // Give the driver time to process message_stop and grant a continuation if it misread visible text as blank.
    await modelRequest(false, 16);
    // The CLI continues mid-answer and reports only the continuation.
    return answer('remaining words.');
  }
  if (mode === 'host' || mode === 'host-tool' || mode === 'host-activate') {
    const early = await modelRequest(true);
    if (mode !== 'host') {
      await singleCall(mode === 'host-activate' ? use('activate_skill', { name: 'agent-authoring' }) : use(requested, { order: '43' }));
      await modelRequest();
      answer('The parcel was delivered.');
    } else answer(early);
    return;
  }
  await modelRequest();
  if (mode.startsWith('ending-')) {
    const reason = mode.slice(7);
    ending(reason);
    if (reason === 'repeat') ending('max_tokens');
    if (reason !== 'terminal' && reason !== 'repeat') await modelRequest();
    return answer(reason === 'terminal' || reason === 'repeat' ? '' : 'Done');
  }
  if (mode === 'compact') {
    // The summary just used the permit. Wait for the hook before the next request.
    const done = Promise.withResolvers();
    batchDone = done.resolve;
    print({ type: 'control_request', request_id: 'compact', request: { subtype: 'hook_callback', callback_id: compactHook,
      input: { hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'private summary' } } });
    await done.promise;
    report.compacted = true;
    save();
    await modelRequest();
    return answer('Done');
  }
  if (mode.startsWith('reject-')) {
    const missing = { tool_name: 'Read', tool_input: { path: 'a' }, tool_use_id: 'call_first' };
    const lookup = use(tools[0].name, { order: '43' });
    if (mode === 'reject-mixed') {
      await singleCall(lookup);
      await batch(missing, { tool_name: lookup.name, tool_input: lookup.input, tool_use_id: lookup.id });
    } else {
      if (mode === 'reject-two') await batch(missing, { ...missing, tool_name: 'missing.odd tool', tool_use_id: 'call_second' });
      else await batch(missing);
      if (mode === 'reject-recover') await singleCall(lookup);
    }
    return answer('Done');
  }
  if (mode === 'page') {
    await singleCall(use(requested, { order: '43' }));
    await modelRequest();
    return answer('The page describes apples.\nThere are several varieties.');
  }
  if (mode === 'reference') {
    const block = report.stdin.match(/^[^\n]*\n<prior_work>\n(.*)\n<\/prior_work>/);
    const prior = block ? JSON.parse(block[1]).flatMap(item => item.calls?.map(call => call.output) ?? []).reverse().join('\n') : '';
    return answer(/reference=([a-f0-9-]+)/.exec(prior)?.[1] ?? 'UNKNOWN');
  }
  if (mode === 'script' || mode === 'picture-script') {
    const script = JSON.parse(readFileSync(reportFile + '.script', 'utf8'));
    receipt = script.receipt ?? 'pinned';
    let text;
    // A later edit in the same thread must not reuse a durable generation call ID.
    const prefix = mode === 'picture-script' ? 'toolu_picture_' + process.pid + '_' : 'toolu_edit_';
    for (const [index, { name, args }] of script.calls.entries()) {
      if (name === '$REJECT') await batch({ tool_name: 'submit_routine_result', tool_input: args, tool_use_id: prefix + index });
      else if (name === '$ENDING') ending(args.reason);
      else await singleCall(use(name, args, prefix + (report.resume ? 'resume_' : '') + index));
      text = await modelRequest();
    }
    answer(mode === 'picture-script' ? text : script.reply);
    return;
  }
  if (mode.startsWith('picture')) {
    let text;
    if (!report.resume) {
      const reads = mode === 'picture-budget' ? 9 : 1;
      for (let i = 0; i < reads; i++) {
        await singleCall(use('read_slack_file', { file: 'file:1', view: true }, 'toolu_picture_' + i));
        text = await modelRequest();
      }
    }
    if (mode === 'picture-repair') {
      await singleCall(report.resume ? use('complete_file_delivery', { files: [] }, 'toolu_finish')
        : use('bash', { command: 'printf finished' }, 'toolu_shell'));
      viewed = undefined;
      await modelRequest();
      text = 'Purple.';
    }
    answer(text);
  } else if (mode === 'vendor-error') {
    await singleCall(use('activate_skill', { name: 'agent-authoring' }));
    await modelRequest();
    print({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 401', session_id: session });
  } else if (mode === 'deadline') {
    answer(report.stdin.match(/The shipping deadline is (\w+)\./)?.[1] ?? 'Unknown');
  } else if (mode === 'plain-text') {
    answer('OK');
  } else if (mode === 'file-check') {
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
}
