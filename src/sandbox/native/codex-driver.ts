import { CoreError } from '../../core-error.ts';
import { spawn } from 'node:child_process';
import { chownSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { codexMethods, knownMethod } from './codex-methods.ts';
import type { RestoredCall, RestoredFileCheck } from './daemon-protocol.ts';
import { CODEX_BINARY, codexCompactionLimit } from './engine-spec.ts';
import { DROP, SETPRIV, verifyCli } from './engine-bootstrap.ts';
import type { DriverLaunch, DriverTurn, EngineDriver, PreparedProcess } from './engine-driver.ts';
import type { ExitStage } from './engine-timing.ts';
import type { CodexFailure, CodexReason } from './codex-timing.ts';
import { MAX_ENGINE_RESULT_LENGTH, ToolFailure, type EngineReadResult } from './practice-worker.ts';

export { CODEX_BINARY, codexMethods };
export type CodexTurn = DriverTurn & { restore?: readonly RestoredCall[]; fileCheck?: RestoredFileCheck };

// 0.179.0 uses four bytes per configured token (utils/string/src/truncate.rs).
// A well-formed UTF-16 code unit costs at most three UTF-8 bytes.
const config = `tool_output_token_limit=${MAX_ENGINE_RESULT_LENGTH}
cli_auth_credentials_store="file"
check_for_update_on_startup=false
web_search="disabled"
project_doc_max_bytes=0
model_provider="bridge"
[model_providers.bridge]
name="Chickpea"
base_url="https://chatgpt.com/backend-api/codex"
wire_api="responses"
requires_openai_auth=true
supports_websockets=false
request_max_retries=0
stream_max_retries=0
[analytics]
enabled=false
[feedback]
enabled=false
[otel]
metrics_exporter="none"
exporter="none"
trace_exporter="none"
[tools]
update_plan.enabled=false
[agents]
enabled=false
[features]
statsig_gates=false
shell_tool=false
apps=false
goals=false
view_image=false
image_generation=false
plugins=false
in_app_chat=false
default_mode_request_user_input=false
tool_search=false
enable_request_compression=false
`;

function output(text: string) {
  if (text.length > MAX_ENGINE_RESULT_LENGTH || !text.isWellFormed()) throw new ProtocolError('tool_output', 'Invalid or oversized Codex tool result.');
  return text;
}

class ProtocolError extends CoreError {
  constructor(readonly reason: CodexReason, message = 'Unexpected Codex protocol message.') { super(message); }
}

function check(ok: unknown, reason: CodexReason): asserts ok {
  if (!ok) throw new ProtocolError(reason);
}

function object(value: unknown, reason: CodexReason) {
  check(value && typeof value === 'object' && !Array.isArray(value), reason);
  return value as Record<string, unknown>;
}

function id(value: unknown, reason: CodexReason) {
  check(typeof value === 'string' && value && value.length <= 256, reason);
  return value;
}

function failureCode(error: unknown): CodexFailure {
  if (!error || typeof error !== 'object') return 'codex_turn';
  if ('code' in error) {
    switch (error.code) {
      case -32600: return 'codex_invalid_request';
      case -32602: return 'codex_params';
      case -32603: return 'codex_internal';
      case -32001: return 'codex_limit';
    }
  }
  const info = 'codexErrorInfo' in error && error.codexErrorInfo;
  switch (info && typeof info === 'object' ? Object.keys(info)[0] : info) {
    case 'badRequest': return 'codex_invalid_request';
    case 'modelNotFound': return 'codex_model';
    case 'unauthorized': return 'codex_auth';
    case 'contextWindowExceeded': return 'codex_context';
    case 'sandboxError': return 'codex_sandbox';
    case 'internalServerError': return 'codex_internal';
    case 'rateLimitExceeded': case 'usageLimitExceeded': case 'serverOverloaded': return 'codex_limit';
    case 'httpConnectionFailed': case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected': case 'responseTooManyFailedAttempts': return 'codex_connection';
    default: return 'codex_turn';
  }
}

function validateUsage(value: unknown) {
  const usage = object(value, 'usage');
  for (const totals of [usage.total, usage.last]) {
    const counts = object(totals, 'breakdown');
    for (const key of ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens']) {
      check(Number.isSafeInteger(counts[key]), 'count');
    }
    check(!('cacheWriteInputTokens' in counts) || Number.isSafeInteger(counts.cacheWriteInputTokens), 'cache_count');
  }
  check(usage.modelContextWindow == null || Number.isSafeInteger(usage.modelContextWindow), 'window');
}

function checkModeration(value: unknown) {
  if (value == null) return;
  const decision = object(value, 'decision');
  // The pin can target a final message with a hide, block or annotated
  // replacement. This route can only deliver the unmodified answer.
  check(decision.moderated === false, 'moderation');
  if (decision.display != null) {
    const display = object(decision.display, 'presentation');
    check(display.mode === 'show' && display.annotation == null && display.trustedContacts === 'skip', 'display');
  }
}

function catalog(reads: DriverTurn['reads']) {
  const names = new Set<string>();
  return reads.map(({ name, description, inputSchema }) => {
    check(/^[a-zA-Z0-9_-]{1,128}$/.test(name) && !names.has(name), 'catalog');
    names.add(name);
    return { type: 'function', name, description, inputSchema, deferLoading: false };
  });
}

async function prepare(launch: DriverLaunch): Promise<PreparedProcess> {
  const { home, uid, gid, signal, timing } = launch;
  const cwd = join(home, 'work');
  const cfg = join(home, 'cfg');
  const tmp = join(home, 'tmp');
  let recorded = false;
  function record(reason: CodexReason, code: CodexFailure = 'codex_protocol', method?: unknown) {
    if (recorded) return;
    recorded = true;
    timing?.driverFailure(code, reason, method === undefined ? undefined : knownMethod(method) ? method : 'other');
  }
  function fault(reason: CodexReason, message: string) {
    record(reason);
    return new Error(message);
  }
  function capture(error: unknown, fallback: CodexReason) {
    if (!signal?.aborted && !turn?.signal.aborted) record(error instanceof ProtocolError ? error.reason : fallback);
  }
  let turn: CodexTurn | undefined;
  let owned = false;
  let running = false;
  function sweep() {
    if (!launch.sweep()) throw fault('sweep', 'Engine processes survived cleanup.');
  }
  async function erase() {
    if (running) throw fault('running', 'Codex is still running.');
    sweep();
    try { if (owned) rmSync(home, { recursive: true, force: true }); }
    catch (error) { record('erase'); throw error; }
    owned = false;
  }
  function start() {
    signal?.throwIfAborted();
    if (!launch.spawn && launch.binary !== CODEX_BINARY) throw fault('binary', 'Unexpected Codex executable.');
    sweep();
    for (const dir of [home, cfg, cwd, tmp]) {
      mkdirSync(dir, { mode: 0o700 });
      if (dir === home) owned = true;
      chownSync(dir, uid, gid);
    }
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const auth = JSON.stringify({
      auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
      tokens: {
        id_token: encode({ alg: 'none' }) + '.' + encode({ sub: 'synthetic' }) + '.fake',
        access_token: launch.placeholder, refresh_token: 'synthetic-refresh', account_id: 'synthetic-account',
      },
    });
    for (const [name, data] of [['config.toml', config], ['auth.json', auth]] as const) {
      const file = join(cfg, name);
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
      chownSync(file, uid, gid);
    }
    timing?.start('cli', 'home_ready')();
    return (launch.spawn ?? spawn)(SETPRIV, [...DROP, launch.binary, 'app-server', '--listen', 'stdio://'], {
      detached: true, cwd, env: {
        HOME: home, TMPDIR: tmp, CODEX_HOME: cfg, CODEX_CA_CERTIFICATE: launch.caFile,
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
      },
    });
  }
  let child: ReturnType<typeof start>;
  const spawnedAt = Date.now();
  try { child = timing ? timing.sync('cli', 'spawn', start) : start(); }
  catch (error) { capture(error, 'spawn'); if (owned) await erase(); throw error; }
  running = true;

  const closed = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  const answer = Promise.withResolvers<string>();
  void failed.promise.catch(() => {});
  let stopping: Promise<boolean> | undefined;
  let next = 0;
  let pending: { method: string; announcedTurn?: string; resolve(accepted: boolean): void } | undefined;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let model: string | undefined;
  let reads: DriverTurn['reads'] = [];
  let finalId: string | undefined;
  let text: string | undefined;
  let completed = false;
  const calls = new Set<string>();
  const rpcIds = new Set<unknown>();
  let queued = 0;
  let serial = Promise.resolve();
  let modelSteps = 0;
  let echoBytes = 0;
  let batchContinuation = false;
  let rejected: { callId: string; name: string }[] = [];

  function live() {
    if (stopping || !running || !child.pid || child.exitCode !== null || child.signalCode !== null) {
      if (!stopping) record('process');
      throw new ProtocolError('process');
    }
    turn?.signal.throwIfAborted();
  }
  function send(frame: object) {
    live();
    try { child.stdin.write(JSON.stringify(frame) + '\n'); }
    catch (error) { record('write'); throw error; }
  }
  async function shutdown() {
    failed.reject(new Error('Codex stopped.'));
    if (running && child.pid) {
      const pid = child.pid;
      if (turnId && !completed && child.stdin.writable) {
        child.stdin.write(JSON.stringify({ id: ++next, method: 'turn/interrupt', params: { threadId, turnId } }) + '\n');
        await Promise.race([closed.promise, wait(250, undefined, { ref: false })]);
      }
      child.stdin.end();
      await Promise.race([closed.promise, wait(250, undefined, { ref: false })]);
      if (running) {
        try { process.kill(-pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    await closed.promise;
    return true;
  }
  function stop() {
    return stopping ??= shutdown().catch(error => { record('shutdown'); throw error; });
  }
  function abort() { void stop().catch(() => {}); }
  function protocolFailure(reason: CodexReason, code: CodexFailure = 'codex_protocol', method?: unknown) {
    if (stopping) return;
    record(reason, code, method);
    abort();
  }
  function fail(error?: unknown) {
    if (!stopping) capture(error, 'tool_call');
    failed.reject(error instanceof Error ? error : new Error('Codex failed.'));
    abort();
  }
  async function verify() {
    live();
    const pid = child.pid!;
    const proof = () => Promise.race([launch.verify ? launch.verify(pid) : verifyCli(pid, undefined, undefined, CODEX_BINARY), failed.promise]);
    try { await (timing ? timing.measure('cli', 'privilege_check', proof) : proof()); }
    catch (error) { if (!stopping) capture(error, 'proof'); throw error; }
    live();
  }
  async function request(method: string, params: object) {
    check(!pending, 'pending');
    const finish = method === 'initialize' ? timing?.start('cli', 'app_initialize') :
      method === 'thread/start' ? timing?.start('cli', 'thread_start') : undefined;
    const reply = Promise.withResolvers<boolean>();
    pending = { method, resolve: reply.resolve };
    send({ id: ++next, method, params });
    const timeout = setTimeout(() => protocolFailure('timeout'), 15_000);
    try {
      const accepted = await Promise.race([reply.promise, failed.promise]);
      live();
      finish?.();
      return accepted;
    } finally {
      finish?.('error');
      clearTimeout(timeout);
    }
  }
  function response(msg: Record<string, unknown>) {
    check(pending && msg.id === next, 'rpc_id');
    if (pending.method === 'turn/steer' && 'error' in msg && !('result' in msg) &&
        [-32600, -32001].includes(object(msg.error, 'rpc_error').code as number)) {
      pending.resolve(false);
      pending = undefined;
      return;
    }
    if ('error' in msg) return protocolFailure('rpc_error', failureCode(msg.error));
    const result = object(msg.result, 'result');
    if (pending.method === 'initialize') {
      // Generated client prefix from cli-pins.json by npm run engines:update.
      check(typeof result.userAgent === 'string' && result.userAgent.startsWith('chickpea/0.180.0 '), 'version');
    } else if (pending.method === 'thread/start') {
      const thread = object(result.thread, 'thread_reply');
      const sandbox = object(result.sandbox, 'sandbox');
      check(result.isolatedDynamicTools === true && result.model === model && result.modelProvider === 'bridge' &&
        thread.ephemeral === true && Array.isArray(thread.environments) && !thread.environments.length &&
        result.approvalPolicy === 'never' && sandbox.type === 'readOnly' && sandbox.networkAccess === false, 'isolation');
      threadId = id(thread.id, 'thread_id');
    } else if (pending.method === 'turn/start') {
      const started = object(result.turn, 'started');
      check(started.status === 'inProgress' && (!pending.announcedTurn || pending.announcedTurn === started.id), 'start_reply');
      turnId = id(started.id, 'turn_id');
    }
    if (pending.method === 'turn/steer') check(result.turnId === turnId, 'turn');
    pending.resolve(true);
    pending = undefined;
  }
  async function steer(text: string, received: () => void) {
    live();
    if (!threadId || !turnId || completed || !queued) return;
    if (await request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] })) received();
  }
  async function permit() {
    live();
    // Each reply needs fresh authority, but the pin drains the entire batch
    // before reporting usage and sending one continuation request.
    if (!batchContinuation) modelSteps++;
    check(turn && modelSteps <= launch.maxModelRequests, 'permit_limit');
    const credit = () => Promise.race([turn!.requestPermit(queued ? steer : undefined), failed.promise]);
    try { await (timing ? timing.measure('cli', 'permit_wait', credit) : credit()); }
    catch (error) { if (!stopping) capture(error, 'permit'); throw error; }
    live();
  }
  function enqueue(rpc: unknown, p: Record<string, unknown>) {
    const call = id(p.callId, 'call_id');
    const args = object(p.arguments, 'arguments');
    check(/^[\w-]{1,128}$/.test(call) && !finalId && !calls.has(call) && !rpcIds.has(rpc) && p.namespace == null &&
      (typeof rpc === 'string' || Number.isSafeInteger(rpc)) && reads.some(r => r.name === p.tool), 'tool');
    calls.add(call);
    rpcIds.add(rpc);
    queued++;
    serial = serial.then(async () => {
      live();
      const read = reads.find(r => r.name === p.tool);
      check(read, 'tool_lost');
      let result: EngineReadResult;
      let success = true;
      try {
        result = read.callWithImages ? await read.callWithImages(args, call) : { output: await read.call(args, call) };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        success = false;
        result = { output: error.output };
      }
      output(result.output);
      await permit();
      batchContinuation = true;
      const contentItems: object[] = [{ type: 'inputText', text: result.output }];
      for (const { mediaType, bytes } of result.images ?? []) {
        // 0.179.0 echoes the original data URL in item/completed, even when it resizes for the model.
        echoBytes = Math.max(echoBytes, bytes.length);
        contentItems.push({ type: 'inputImage', imageUrl: `data:${mediaType};base64,${bytes}` });
      }
      send({ id: rpc, result: { success, contentItems } });
      queued--;
    }).catch(fail);
  }
  function receive(msg: Record<string, unknown>) {
    if (!('method' in msg)) return response(msg);
    check(!('error' in msg) && !('result' in msg), 'mixed');
    const method = msg.method;
    check(typeof method === 'string', 'method');
    if (!knownMethod(method)) {
      const kind = ['account', 'thread', 'turn', 'item'].find(
        prefix => method === prefix || method.startsWith(prefix + '/')) ?? 'other';
      console.warn({ event: 'chickpea.codex.unknown_notification', kind });
      check(false, 'unknown');
    }
    const policy = codexMethods[method];
    check(policy !== 'refused', 'refused');
    check(('id' in msg) === (method === 'item/tool/call'), 'envelope');
    const p = object(msg.params, 'params');
    if (policy === 'ignored') {
      check(p.threadId == null || p.threadId === threadId, 'info_thread');
      check(p.turnId == null || p.turnId === turnId, 'info_turn');
      return;
    }
    if (method === 'error') return protocolFailure('error_event', failureCode(p.error));
    if (method === 'warning') {
      // 0.179.0 probes its separate Code Mode host even in isolatedDynamicTools
      // mode. Only our mounted functions are available, with no host to start.
      if (threadId && p.threadId === threadId && p.message ===
          'Code Mode is unavailable because failed to spawn code-mode host ' + CODEX_BINARY +
          '-code-mode-host: host executable was not found. Code mode will fail closed; ' +
          'enable `features.code_mode_host` and install `codex-code-mode-host`.') return;
      return protocolFailure('warning', 'codex_warning', method);
    }
    if (method === 'configWarning') {
      check(typeof p.summary === 'string' && p.summary.startsWith('Codex could not find bubblewrap on PATH.'), 'config');
      return;
    }
    if (method === 'remoteControl/status/changed') return check(p.status === 'disabled', 'remote');
    if (method === 'thread/started') return check(threadId && object(p.thread, 'announcement').id === threadId, 'thread_start');
    check(threadId && p.threadId === threadId, 'thread');
    if (policy === 'thread') return check(p.turnId == null || p.turnId === turnId, 'thread_turn');
    if (method === 'turn/started') {
      // The event listener can beat the turn/start reply. Only the matching
      // reply releases tool calls and output for this turn.
      const announced = id(object(p.turn, 'start_event').id, 'announced_id');
      if (pending?.method === 'turn/start') pending.announcedTurn ??= announced;
      return check(announced === (turnId ?? pending?.announcedTurn), 'turn_start');
    }
    if (method === 'turn/completed') {
      const done = object(p.turn, 'done');
      check(turnId && done.id === turnId, 'completion');
      if (done.status !== 'completed' || done.error != null) return protocolFailure('turn_error', failureCode(done.error));
      check(text && !queued && !completed, 'answer');
      completed = true;
      stage = 'after_answer';
      answer.resolve(text);
      return;
    }
    // 0.179.0 announces injected history as raw items of a turn of its own. Only
    // this turn's calls can need a permit, so another turn's items say nothing.
    if (method === 'rawResponseItem/completed' && turn?.rejectedTool && p.turnId !== turnId) return;
    check(turn && turnId && !completed && p.turnId === turnId, 'turn');
    if (method === 'rawResponseItem/completed' && turn.rejectedTool) {
      const item = object(p.item, 'item');
      if (item.type === 'function_call' && !reads.some(read => read.name === item.name)) {
        const callId = id(item.call_id, 'call_id');
        check(typeof item.name === 'string' && !calls.has(callId), 'tool');
        calls.add(callId);
        rejected.push({ callId, name: item.name });
      }
      return;
    }
    if (policy === 'turn') return;
    if (method === 'item/tool/call') return enqueue(msg.id, p);
    if (method === 'turn/moderationMetadata') {
      checkModeration(object(p.metadata, 'metadata').final_answer_moderation);
    } else if (method === 'thread/tokenUsage/updated') {
      validateUsage(p.tokenUsage);
      check(!queued, 'batch');
      // The pin answers unsupported functions locally. Usage closes the batch
      // after all dynamic calls, including any that already got a permit.
      const batch = rejected;
      rejected = [];
      if (!batchContinuation && batch.length) {
        serial = serial.then(async () => {
          for (const { callId, name } of batch) {
            live();
            await turn!.rejectedTool!(callId, name);
          }
          await permit();
        }).catch(fail);
      }
      batchContinuation = false;
    } else if (method === 'item/agentMessage/delta') {
      check(typeof p.delta === 'string', 'delta');
      if (finalId && id(p.itemId, 'delta_id') === finalId && text === undefined) {
        turn.onAnswerDelta?.(p.delta);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = object(p.item, 'item');
      // 0.179.0 starts this item before requesting compaction. Stop here:
      // the only authorized continuation is another ordinary model request.
      if (method === 'item/started' && item.type === 'contextCompaction') {
        return protocolFailure('window', 'codex_context', method);
      }
      if (item.type === 'dynamicToolCall') {
        check(item.namespace == null && reads.some(r => r.name === item.tool), 'dynamic');
      } else if (item.type === 'agentMessage') {
        if (item.phase !== 'final_answer') return;
        checkModeration(item.moderation);
        if (method === 'item/started') {
          check(!finalId && !queued, 'answer_start');
          finalId = id(item.id, 'item_id');
          timing?.start('cli', 'first_answer')();
        } else {
          check(finalId && item.id === finalId && text === undefined && typeof item.text === 'string', 'answer_done');
          text = item.text;
        }
      } else check(item.type === 'userMessage' || item.type === 'reasoning', 'item_type');
    } else check(false, 'unhandled');
  }

  let stage: ExitStage = 'before_output';
  child.once('exit', (code, signal) => {
    timing?.start('cli', 'exit')();
    timing?.processExit(code, signal, stage);
  });
  child.stdout.once('data', () => {
    stage = 'before_request';
    timing?.start('cli', 'first_stdout')();
  });
  child.once('close', () => { timing?.start('cli', 'close')(); running = false; closed.resolve(); protocolFailure('closed'); });
  child.on('error', () => protocolFailure('child'));
  child.stdin.on('error', () => protocolFailure('stdin'));
  child.stderr.resume();
  child.stdout.on('error', () => protocolFailure('stdout'));
  child.stdout.once('end', () => protocolFailure('eof'));
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stopping) return;
    buffer += chunk;
    let method: unknown;
    try {
      check(buffer.length <= 2 * 1024 * 1024 + echoBytes, 'buffer');
      for (let end; !stopping && (end = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const frame = object(JSON.parse(line), 'frame');
        method = 'method' in frame ? frame.method ?? 'other' : undefined;
        receive(frame);
        method = undefined;
      }
    } catch (error) {
      protocolFailure(error instanceof ProtocolError ? error.reason : error instanceof SyntaxError ? 'json' : 'receive',
        'codex_protocol', method);
    }
  });

  async function run(input: CodexTurn) {
    turn = input;
    input.signal.addEventListener('abort', abort, { once: true });
    try {
      await verify();
      // Restore's first permit is the daemon's claim gate. Hold even the catalog behind it.
      if (input.restore?.length) {
        await permit();
        await verify();
      }
      timing?.start('cli', 'claimed')();
      model = /^openai\/([a-zA-Z0-9._-]+)$/.exec(input.model)?.[1];
      check(model, 'model');
      reads = input.reads;
      const dynamicTools = catalog(reads);
      await request('thread/start', {
        ...(input.rejectedTool ? { experimentalRawEvents: true } : {}),
        model, cwd, ephemeral: true, baseInstructions: input.instructions, developerInstructions: '',
        approvalPolicy: 'never', sandbox: 'read-only', environments: [], isolatedDynamicTools: true, dynamicTools,
      });
      let message = input.message;
      const items: object[] = [];
      if (input.restore?.length) {
        items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] });
        for (const restored of input.restore) {
          const call = id(restored.callId, 'restore_id');
          check(!calls.has(call), 'restore_duplicate');
          calls.add(call);
          items.push({ type: 'function_call', call_id: call, name: restored.name, arguments: JSON.stringify(restored.args) },
            { type: 'function_call_output', call_id: call, output: output(restored.output) });
        }
        if (input.fileCheck) items.push({ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: input.fileCheck.previousAnswer }] });
        message = input.fileCheck?.continuation ?? 'Continue the same Slack request using the completed tool results above.';
      } else check(!input.fileCheck, 'restore_file');
      if (!input.restore?.length) await permit();
      await verify();
      if (input.history || items.length) {
        // Reserve the restored IDs first. Neither set can be reused by a live call.
        const earlier = input.history ? (await import('./codex-history.ts')).codexHistory(input.history, calls) : [];
        const injected = earlier.concat(items);
        // A relaunch can replay up to 2 MiB of this turn even after all older
        // exchanges have been dropped. 0.179.0 estimates injected items at
        // four bytes/token, rounding up per item, and compacts at >= 90%.
        // Count JSON framing too, including the Lite catalog and instructions.
        const size = Buffer.byteLength(JSON.stringify([input.instructions, dynamicTools, injected])) +
          16_384 + reads.length * 128;
        // For one release, accept starts from Workers that predate clientWindow.
        const legacyLarge = input.model === 'openai/gpt-6.1-sol' || input.model === 'openai/gpt-6.1-terra';
        if (size >= codexCompactionLimit(input.clientWindow ?? (legacyLarge ? 500_000 : 272_000)) * 4) {
          record('window', 'codex_context');
          throw new Error('Codex context limit exceeded.');
        }
        await request('thread/inject_items', { threadId, items: injected });
        await verify();
      }
      stage = 'during_request';
      timing?.start('cli', 'input_released')();
      await request('turn/start', { threadId, input: [{ type: 'text', text: message }], effort: input.effort ?? 'medium' });
      const result = await Promise.race([answer.promise, failed.promise]);
      live();
      return result;
    } catch (error) {
      if (!stopping) capture(error, 'run');
      throw error;
    } finally {
      input.signal.removeEventListener('abort', abort);
      await stop();
    }
  }
  function retool(nextReads: DriverTurn['reads']) {
    live();
    let compatible: boolean;
    try { compatible = !!turnId && JSON.stringify(catalog(nextReads)) === JSON.stringify(catalog(reads)); }
    catch (error) { capture(error, 'catalog_update'); throw error; }
    if (!compatible) {
      abort();
      throw fault('retool', 'Codex tool changes require a restored launch.');
    }
    reads = nextReads;
  }

  signal?.addEventListener('abort', abort, { once: true });
  try {
    await verify();
    await request('initialize', { clientInfo: { name: 'chickpea', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    timing?.start('cli', 'prepared')();
  } catch (error) {
    if (!stopping) capture(error, 'prepare');
    await stop();
    await erase();
    throw error;
  } finally { signal?.removeEventListener('abort', abort); }

  let state: PreparedProcess['state'] = 'parked';
  let disposal: Promise<void> | undefined;
  function discard() { void handle.dispose().catch(() => {}); }
  function detach() {
    clearTimeout(expiry);
    signal?.removeEventListener('abort', discard);
  }
  const handle: PreparedProcess = {
    get state() { return state; },
    async verifyParked() {
      if (state !== 'parked') throw fault('consumed', 'Process already consumed.');
      await verify();
      if (state !== 'parked') throw fault('lost', 'Process lost during proof.');
      return Math.max(0, Date.now() - spawnedAt);
    },
    claim(input) {
      if (state !== 'parked') throw fault('claim', 'Codex process already consumed.');
      live();
      state = 'claimed';
      detach();
      return { result: run(input), stop, erase, retool };
    },
    dispose() {
      if (state === 'claimed') throw fault('dispose', 'Codex process already claimed.');
      state = 'disposed';
      detach();
      return disposal ??= stop().then(erase);
    },
  };
  const expiry = launch.blank ? undefined : setTimeout(discard, 15_000);
  signal?.addEventListener('abort', discard, { once: true });
  void closed.promise.then(() => { if (state === 'parked') discard(); });
  return handle;
}

export const codexDriver: EngineDriver = { id: 'codex', prepare };
