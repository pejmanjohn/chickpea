import { spawn } from 'node:child_process';
import { chownSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { codexMethods, knownMethod } from './codex-methods.ts';
import type { RestoredCall, RestoredFileCheck } from './daemon-protocol.ts';
import { CODEX_BINARY, DROP, SETPRIV, verifyCli } from './engine-bootstrap.ts';
import type { DriverLaunch, DriverTurn, EngineDriver, PreparedProcess } from './engine-driver.ts';
import type { CodexFailure } from './engine-timing.ts';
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
  if (text.length > MAX_ENGINE_RESULT_LENGTH || !text.isWellFormed()) throw new Error('Invalid or oversized Codex tool result.');
  return text;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unexpected Codex protocol message.');
}

function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function id(value: unknown) {
  check(typeof value === 'string' && value && value.length <= 256);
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
  const usage = object(value);
  for (const totals of [usage.total, usage.last]) {
    const counts = object(totals);
    for (const key of ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens']) {
      check(Number.isSafeInteger(counts[key]));
    }
    check(!('cacheWriteInputTokens' in counts) || Number.isSafeInteger(counts.cacheWriteInputTokens));
  }
  check(usage.modelContextWindow == null || Number.isSafeInteger(usage.modelContextWindow));
}

function checkModeration(value: unknown) {
  if (value == null) return;
  const decision = object(value);
  // The pin can target a final message with a hide, block or annotated
  // replacement. This route can only deliver the unmodified answer.
  check(decision.moderated === false);
  if (decision.display != null) {
    const display = object(decision.display);
    check(display.mode === 'show' && display.annotation == null && display.trustedContacts === 'skip');
  }
}

function catalog(reads: DriverTurn['reads']) {
  const names = new Set<string>();
  return reads.map(({ name, description, inputSchema }) => {
    check(/^[a-zA-Z0-9_-]{1,128}$/.test(name) && !names.has(name));
    names.add(name);
    return { type: 'function', name, description, inputSchema, deferLoading: false };
  });
}

async function prepare(launch: DriverLaunch): Promise<PreparedProcess> {
  const { home, uid, gid, signal, timing } = launch;
  const cwd = join(home, 'work');
  const cfg = join(home, 'cfg');
  const tmp = join(home, 'tmp');
  let owned = false;
  let running = false;
  function sweep() {
    if (!launch.sweep()) throw new Error('Engine processes survived cleanup.');
  }
  async function erase() {
    if (running) throw new Error('Codex is still running.');
    sweep();
    if (owned) rmSync(home, { recursive: true, force: true });
    owned = false;
  }
  function start() {
    signal?.throwIfAborted();
    if (!launch.spawn && launch.binary !== CODEX_BINARY) throw new Error('Unexpected Codex executable.');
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
  catch (error) { if (owned) await erase(); throw error; }
  running = true;

  const closed = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  const answer = Promise.withResolvers<string>();
  void failed.promise.catch(() => {});
  let stopping: Promise<boolean> | undefined;
  let next = 0;
  let pending: { method: string; announcedTurn?: string; resolve(): void } | undefined;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let turn: CodexTurn | undefined;
  let model: string | undefined;
  let reads: DriverTurn['reads'] = [];
  let finalId: string | undefined;
  let text: string | undefined;
  let completed = false;
  const calls = new Set<string>();
  const rpcIds = new Set<unknown>();
  let queued = 0;
  let serial = Promise.resolve();
  let permits = 0;
  let echoBytes = 0;
  let continuation = false;

  function live() {
    check(!stopping && running && child.pid && child.exitCode === null && child.signalCode === null);
    turn?.signal.throwIfAborted();
  }
  function send(frame: object) {
    live();
    child.stdin.write(JSON.stringify(frame) + '\n');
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
  function stop() { return stopping ??= shutdown(); }
  function abort() { void stop().catch(() => {}); }
  function protocolFailure(reason: CodexFailure) {
    timing?.start('cli', reason)('error');
    abort();
  }
  function fail(error?: unknown) {
    failed.reject(error instanceof Error ? error : new Error('Codex failed.'));
    abort();
  }
  async function verify() {
    live();
    const pid = child.pid!;
    const proof = () => Promise.race([launch.verify ? launch.verify(pid) : verifyCli(pid, undefined, undefined, CODEX_BINARY), failed.promise]);
    await (timing ? timing.measure('cli', 'privilege_check', proof) : proof());
    live();
  }
  async function request(method: string, params: object) {
    check(!pending);
    const finish = method === 'initialize' ? timing?.start('cli', 'app_initialize') :
      method === 'thread/start' ? timing?.start('cli', 'thread_start') : undefined;
    const reply = Promise.withResolvers<void>();
    pending = { method, resolve: reply.resolve };
    send({ id: ++next, method, params });
    const timeout = setTimeout(abort, 15_000);
    try {
      await Promise.race([reply.promise, failed.promise]);
      finish?.();
    } finally {
      finish?.('error');
      clearTimeout(timeout);
    }
    live();
  }
  function response(msg: Record<string, unknown>) {
    check(pending && msg.id === next);
    if ('error' in msg) return protocolFailure(failureCode(msg.error));
    const result = object(msg.result);
    if (pending.method === 'initialize') {
      check(typeof result.userAgent === 'string' && result.userAgent.startsWith('chickpea/0.179.0 '));
    } else if (pending.method === 'thread/start') {
      const thread = object(result.thread);
      const sandbox = object(result.sandbox);
      check(result.isolatedDynamicTools === true && result.model === model && result.modelProvider === 'bridge' &&
        thread.ephemeral === true && Array.isArray(thread.environments) && !thread.environments.length &&
        result.approvalPolicy === 'never' && sandbox.type === 'readOnly' && sandbox.networkAccess === false);
      threadId = id(thread.id);
    } else if (pending.method === 'turn/start') {
      const started = object(result.turn);
      check(started.status === 'inProgress' && (!pending.announcedTurn || pending.announcedTurn === started.id));
      turnId = id(started.id);
    }
    pending.resolve();
    pending = undefined;
  }
  async function permit() {
    live();
    check(turn && permits < launch.maxModelRequests);
    permits++;
    const credit = () => Promise.race([turn!.requestPermit(), failed.promise]);
    await (timing ? timing.measure('cli', 'permit_wait', credit) : credit());
    live();
  }
  function enqueue(rpc: unknown, p: Record<string, unknown>) {
    const call = id(p.callId);
    const args = object(p.arguments);
    check(/^[\w-]{1,128}$/.test(call) && !finalId && !calls.has(call) && !rpcIds.has(rpc) && p.namespace == null &&
      (typeof rpc === 'string' || Number.isSafeInteger(rpc)) && reads.some(r => r.name === p.tool));
    calls.add(call);
    rpcIds.add(rpc);
    queued++;
    serial = serial.then(async () => {
      live();
      const read = reads.find(r => r.name === p.tool);
      check(read);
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
      // Codex drains all tools before thread/tokenUsage/updated. One
      // continuation permit covers the whole batch, even for serial RPCs.
      if (queued === 1 && !continuation) {
        await permit();
        continuation = true;
      }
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
    check(!('error' in msg) && !('result' in msg));
    const method = msg.method;
    check(typeof method === 'string');
    if (!knownMethod(method)) {
      const kind = ['account', 'thread', 'turn', 'item'].find(
        prefix => method === prefix || method.startsWith(prefix + '/')) ?? 'other';
      console.warn({ event: 'chickpea.codex.unknown_notification', kind });
      check(false);
    }
    const policy = codexMethods[method];
    check(policy !== 'refused');
    check(('id' in msg) === (method === 'item/tool/call'));
    const p = object(msg.params);
    if (policy === 'ignored') {
      check(p.threadId == null || p.threadId === threadId);
      check(p.turnId == null || p.turnId === turnId);
      return;
    }
    if (method === 'error') return protocolFailure(failureCode(p.error));
    if (method === 'warning') {
      // 0.179.0 probes its separate Code Mode host even in isolatedDynamicTools
      // mode. Only our mounted functions are available, with no host to start.
      const warning = p;
      if (threadId && warning.threadId === threadId && warning.message ===
          'Code Mode is unavailable because failed to spawn code-mode host ' + CODEX_BINARY +
          '-code-mode-host: host executable was not found. Code mode will fail closed; ' +
          'enable `features.code_mode_host` and install `codex-code-mode-host`.') return;
      return protocolFailure('codex_warning');
    }
    if (method === 'configWarning') {
      check(typeof p.summary === 'string' && p.summary.startsWith('Codex could not find bubblewrap on PATH.'));
      return;
    }
    if (method === 'remoteControl/status/changed') return check(p.status === 'disabled');
    if (method === 'thread/started') return check(threadId && object(p.thread).id === threadId);
    check(threadId && p.threadId === threadId);
    if (policy === 'thread') return check(p.turnId == null || p.turnId === turnId);
    if (method === 'turn/started') {
      // The event listener can beat the turn/start reply. Only the matching
      // reply releases tool calls and output for this turn.
      const announced = id(object(p.turn).id);
      if (pending?.method === 'turn/start') pending.announcedTurn ??= announced;
      return check(announced === (turnId ?? pending?.announcedTurn));
    }
    if (method === 'turn/completed') {
      const done = object(p.turn);
      check(turnId && done.id === turnId);
      if (done.status !== 'completed' || done.error != null) return protocolFailure(failureCode(done.error));
      check(text && !queued && !completed);
      completed = true;
      answer.resolve(text);
      return;
    }
    check(turn && turnId && !completed && p.turnId === turnId);
    if (policy === 'turn') return;
    if (method === 'item/tool/call') return enqueue(msg.id, p);
    if (method === 'turn/moderationMetadata') {
      checkModeration(object(p.metadata).final_answer_moderation);
    } else if (method === 'thread/tokenUsage/updated') {
      validateUsage(p.tokenUsage);
      check(!queued);
      continuation = false;
    } else if (method === 'item/agentMessage/delta') {
      check(typeof p.delta === 'string');
      if (finalId && id(p.itemId) === finalId && text === undefined) {
        turn.onAnswerDelta?.(p.delta);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = object(p.item);
      if (item.type === 'dynamicToolCall') {
        check(item.namespace == null && reads.some(r => r.name === item.tool));
      } else if (item.type === 'agentMessage') {
        if (item.phase !== 'final_answer') return;
        checkModeration(item.moderation);
        if (method === 'item/started') {
          check(!finalId && !queued);
          finalId = id(item.id);
          timing?.start('cli', 'first_answer')();
        } else {
          check(finalId && item.id === finalId && text === undefined && typeof item.text === 'string');
          text = item.text;
        }
      } else check(item.type === 'userMessage' || item.type === 'reasoning');
    } else check(false);
  }

  child.once('exit', () => timing?.start('cli', 'exit')());
  child.stdout.once('data', () => timing?.start('cli', 'first_stdout')());
  child.once('close', () => { timing?.start('cli', 'close')(); running = false; closed.resolve(); abort(); });
  child.on('error', abort);
  child.stdin.on('error', abort);
  child.stderr.resume();
  child.stdout.on('error', abort);
  child.stdout.once('end', abort);
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stopping) return;
    buffer += chunk;
    try {
      check(buffer.length <= 2 * 1024 * 1024 + echoBytes);
      for (let end; !stopping && (end = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        receive(object(JSON.parse(line)));
      }
    } catch { protocolFailure('codex_protocol'); }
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
      check(model);
      reads = input.reads;
      await request('thread/start', {
        model, cwd, ephemeral: true, baseInstructions: input.instructions, developerInstructions: '',
        approvalPolicy: 'never', sandbox: 'read-only', environments: [], isolatedDynamicTools: true, dynamicTools: catalog(reads),
      });
      let message = input.message;
      if (input.restore?.length) {
        const items: object[] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] }];
        for (const restored of input.restore) {
          const call = id(restored.callId);
          check(!calls.has(call));
          calls.add(call);
          items.push({ type: 'function_call', call_id: call, name: restored.name, arguments: JSON.stringify(restored.args) },
            { type: 'function_call_output', call_id: call, output: output(restored.output) });
        }
        if (input.fileCheck) items.push({ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: input.fileCheck.previousAnswer }] });
        await request('thread/inject_items', { threadId, items });
        message = input.fileCheck?.continuation ?? 'Continue the same Slack request using the completed tool results above.';
      } else check(!input.fileCheck);
      if (!input.restore?.length) await permit();
      await verify();
      timing?.start('cli', 'input_released')();
      await request('turn/start', { threadId, input: [{ type: 'text', text: message }], effort: input.effort ?? 'low' });
      const result = await Promise.race([answer.promise, failed.promise]);
      live();
      return result;
    } finally {
      input.signal.removeEventListener('abort', abort);
      await stop();
    }
  }
  function retool(nextReads: DriverTurn['reads']) {
    live();
    if (!turnId || JSON.stringify(catalog(nextReads)) !== JSON.stringify(catalog(reads))) {
      abort();
      throw new Error('Codex tool changes require a restored launch.');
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
      if (state !== 'parked') throw new Error('Process already consumed.');
      await verify();
      if (state !== 'parked') throw new Error('Process lost during proof.');
      return Math.max(0, Date.now() - spawnedAt);
    },
    claim(input) {
      if (state !== 'parked') throw new Error('Codex process already consumed.');
      live();
      state = 'claimed';
      detach();
      return { result: run(input), stop, erase, retool };
    },
    dispose() {
      if (state === 'claimed') throw new Error('Codex process already claimed.');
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
