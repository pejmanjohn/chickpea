import { CoreError } from '../../core-error.ts';
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, chownSync, closeSync, fchownSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { prewarm, query, type Options, type Query, type SDKUserMessage, type SDKResultMessage, type SDKAssistantMessageError, type SpareProcess } from '@anthropic-ai/claude-agent-sdk';

import { COMPACTED } from '../../agents/rejected-tool.ts';
import { isBlankReply } from './engine-ending.ts';
import { ENGINE_MAX_OUTPUT_TOKENS } from './practice-worker.ts';
import { ENGINE_TURN_MAX_MS, type RestoredCall, type RestoredFileCheck } from './daemon-protocol.ts';
import { CLAUDE_BINARY, CLAUDE_VERSION } from './engine-spec.ts';
import { BUNDLE, DROP, SETPRIV, verifyCli } from './engine-bootstrap.ts';
import type { DriverLaunch, DriverTurn, EngineDriver, PreparedProcess } from './engine-driver.ts';
import type { ClaudeFailure, ClaudeReason } from './claude-timing.ts';
import { EngineTiming, type ExitStage } from './engine-timing.ts';
import { startMcpBridge } from './mcp-bridge.ts';
import type { WorkerExecution } from './practice-worker.ts';

export interface ClaudeCodeLaunch extends DriverLaunch {
  restore?: readonly RestoredCall[];
  fileCheck?: RestoredFileCheck;
}

// Startup precedes the separate 15s park. Control exchanges are local and get
// short deadlines. The result spans the whole turn, including every tool the
// host runs, so it has no deadline here: process exit, Stop and the turn's own
// deadline end it.
const STARTUP_MS = 10_000;
const CONTROL_MS = 5_000;
const REFRESH_MS = 150;
type SdkStage = 'startup' | 'claim' | 'initialize' | 'attach' | 'steer' | 'status' | 'result' | 'drain';

export class ClaudeSdkError extends CoreError {
  constructor(readonly stage: SdkStage, readonly code: 'timeout' | 'exited' | 'refused' | 'failed',
    readonly reason?: 'option_not_applied' | 'settings_not_applied') {
    super('Claude Code ' + stage + ' ' + code + (reason ? ' (' + reason + ')' : '') + '.');
  }
}

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const TOOL_INSTRUCTION = 'A tool these instructions call X is named mcp__chickpea__X, and you use a tool only by calling it.';
const CONTINUATION = 'Continue the same Slack request using the completed tool results above.';

function history(home: string, sessionId: string, message: string, calls: readonly RestoredCall[], previousAnswer?: string) {
  let parentUuid: string | null = null;
  function line(role: string, content: unknown) {
    const uuid = randomUUID();
    const entry = JSON.stringify({
      sessionId, uuid, parentUuid, type: role, message: { role, content },
      timestamp: new Date().toISOString(), cwd: home, isSidechain: false, version: CLAUDE_VERSION,
    });
    parentUuid = uuid;
    return entry + '\n';
  }
  let body = line('user', message);
  for (const { name, callId, args, output, error } of calls) {
    body += line('assistant', [{ type: 'tool_use', id: callId, name: 'mcp__chickpea__' + name, input: args }]);
    body += line('user', [{
      type: 'tool_result', tool_use_id: callId, ...(error ? { is_error: true } : {}), content: [{ type: 'text', text: output }],
    }]);
  }
  if (previousAnswer) body += line('assistant', [{ type: 'text', text: previousAnswer }]);
  return body;
}

function modelName(route: string) {
  const model = /^anthropic\/([a-zA-Z0-9._-]+)$/.exec(route)?.[1];
  if (!model) throw new Error('Unsupported Claude Code model route.');
  return model;
}

// The pinned CLI exits 1 after an interrupted tool. A crash can exit 1
// too, and can write its failure result before the interrupt receipt.
function interruptedTool(output: string) {
  try {
    const lines = output.trimEnd().split('\n');
    const result = JSON.parse(lines.pop()!);
    if (result.type !== 'result' || result.subtype !== 'error_during_execution' || result.is_error !== true ||
        result.stop_reason !== 'tool_use' || result.queued_turn_count !== 0 ||
        (result.terminal_reason !== 'aborted_streaming' && result.terminal_reason !== 'aborted_tools')) return false;
    let receipt = JSON.parse(lines.pop()!);
    while (receipt.type === 'user') receipt = JSON.parse(lines.pop()!);
    const queued = receipt.response?.response?.still_queued;
    return receipt.type === 'control_response' && receipt.response?.subtype === 'success' &&
      Array.isArray(queued) && queued.length === 0;
  } catch {
    return false;
  }
}

// Only a failed terminal result can attest to a provider error. Never
// classify the result text, a retry or an earlier assistant message.
function resultFailure(result: SDKResultMessage, error?: SDKAssistantMessageError): ClaudeFailure {
  if (result.is_error !== true) return 'claude_result';
  if (result.terminal_reason === 'prompt_too_long') return 'claude_context';
  if (result.terminal_reason === 'five_hour_line_reached') return 'claude_limit';
  const status = result.subtype === 'success' ? result.api_error_status : undefined;
  if (status === 401) return 'claude_auth';
  if (status === 429) return 'claude_limit';
  if (result.terminal_reason === 'api_error' || result.terminal_reason === 'model_error') {
    if (error === 'model_not_found') return 'claude_model';
    if (error === 'authentication_failed') return 'claude_auth';
    if (error === 'rate_limit') return 'claude_limit';
    return 'claude_api';
  }
  return typeof status === 'number' && status >= 400 && status < 600 ? 'claude_api' : 'claude_result';
}

function processFor(launch: DriverLaunch) {
  const { home, uid, gid, timing = new EngineTiming() } = launch;
  let current: DriverTurn | undefined;
  let recorded = false;
  let stage: ExitStage = 'before_output';
  function record(phase: ClaudeFailure, reason: ClaudeReason, error?: unknown) {
    if (recorded || phase !== 'claude_cleanup' && (launch.signal?.aborted || current?.signal.aborted)) return;
    recorded = true;
    if (error instanceof ClaudeSdkError) timing.driverFailure(`claude_${error.stage}`, error.reason ?? error.code);
    else timing.driverFailure(phase, reason);
  }
  function fault(phase: ClaudeFailure, reason: ClaudeReason, message: string) {
    record(phase, reason);
    return new Error(message);
  }
  if (!launch.spawn && launch.binary !== CLAUDE_BINARY) throw fault('claude_startup', 'binary', 'Unexpected Claude Code executable.');
  if (launch.fixtureMessagesUrl !== undefined && !LOOPBACK_URL.test(launch.fixtureMessagesUrl)) {
    throw new Error('Fixture Messages URL must be loopback.');
  }
  const env = {
    HOME: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    CLAUDE_CODE_OAUTH_TOKEN: launch.placeholder,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(ENGINE_MAX_OUTPUT_TOKENS),
    CLAUDE_CODE_MAX_RETRIES: '0', MCP_TOOL_TIMEOUT: String(ENGINE_TURN_MAX_MS), NODE_EXTRA_CA_CERTS: launch.caFile, REQUESTS_CA_BUNDLE: BUNDLE,
    ...(launch.fixtureMessagesUrl ? { ANTHROPIC_BASE_URL: launch.fixtureMessagesUrl } : {}),
  };
  const parking = join(home, 'parking');
  let inbox = Promise.withResolvers<SDKUserMessage | undefined>();
  let followUp: { id: string; queued: PromiseWithResolvers<void>; received(): void } | undefined;
  const exited = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const endInput = Promise.withResolvers<void>();
  let spawnedAt = 0;
  let child: ChildProcessWithoutNullStreams | undefined;
  let spare: SpareProcess | undefined;
  let active: Query | undefined;
  let bridge: Awaited<ReturnType<typeof startMcpBridge>> | undefined;
  let bridged = false;
  let beforeResult: (() => Promise<void>) | undefined;
  let beforeRequest: (() => Promise<void>) | undefined;
  let running = false;
  let groupKilled = false;
  let interruptConfirmed = false;
  let interruptOutput = '';
  let released = false;
  let stopping: Promise<boolean> | undefined;
  let restoreDir: string | undefined;
  let createdHome = false;

  function sweep() {
    if (!launch.sweep()) throw new Error('Engine processes survived cleanup.');
  }

  function setup() {
    launch.signal?.throwIfAborted();
    if (stopping || child) throw new Error('Claude Code stopped.');
    timing.sync('cli', 'home_ready', () => {
      sweep();
      for (const dir of [home, env.CLAUDE_CONFIG_DIR, parking]) {
        mkdirSync(dir, { mode: 0o700 });
        if (dir === home) createdHome = true;
        chownSync(dir, uid, gid);
      }
    });
  }

  function options(restore?: { path: string; model: string; gate: PassThrough; effort: DriverTurn['effort']; maxThinkingTokens: number | undefined }): Options {
    const cwd = restore ? home : parking;
    return {
      ...(restore?.maxThinkingTokens ? { thinking: { type: 'enabled', budgetTokens: restore.maxThinkingTokens } } : {}),
      cwd, pathToClaudeCodeExecutable: launch.binary, env: { ...env }, systemPrompt: '',
      tools: [], allowedTools: ['mcp__chickpea'], strictMcpConfig: true,
      hooks: { PostToolBatch: [{ timeout: ENGINE_TURN_MAX_MS / 1000, hooks: [async input => {
        if (input.hook_event_name !== 'PostToolBatch') return {};
        // A mixed batch already obtained its continuation through the MCP bridge.
        const handled = bridged;
        bridged = false;
        if (handled || !input.tool_calls.length) return {};
        try {
          if (!released || !current?.rejectedTool) throw new Error('Unexpected tool batch.');
          for (const call of input.tool_calls) {
            live();
            await current.rejectedTool(call.tool_use_id, call.tool_name);
          }
          await beforeResult!();
          return {};
        } catch {
          if (!stopping) record('claude_tool', 'failed');
          void stop().catch(() => {});
          return { continue: false };
        }
      }] }], PostCompact: [{ timeout: ENGINE_TURN_MAX_MS / 1000, hooks: [async () => {
        // The summary was a model request of its own. The CLI waits here
        // before it sends the request that the summary made room for.
        try {
          if (!released || !current?.rejectedTool) throw new Error('Unexpected compaction.');
          live();
          await current.rejectedTool(randomUUID(), COMPACTED);
          await beforeRequest!();
          return {};
        } catch {
          if (!stopping) record('claude_permit', 'failed');
          void stop().catch(() => {});
          return { continue: false };
        }
      }] }] },
      maxTurns: launch.maxModelRequests, includePartialMessages: true, persistSession: false,
      spawnClaudeCodeProcess({ command, args }) {
        const expected = [
          '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
          ...(restore?.maxThinkingTokens ? ['--max-thinking-tokens=' + restore.maxThinkingTokens] : []),
          ...(restore?.effort ? ['--effort=' + restore.effort] : []), '--max-turns=' + launch.maxModelRequests,
          ...(restore ? ['--model=' + restore.model, '--resume=' + restore.path] : []),
          '--allowedTools=mcp__chickpea', '--tools=', '--strict-mcp-config',
          ...(restore ? ['--permission-mode=dontAsk'] : []), '--include-partial-messages',
          '--await-initialize', '--no-session-persistence', ...(restore ? [] : ['--await-claim']),
        ];
        if (child || stopping || command !== launch.binary || JSON.stringify(args) !== JSON.stringify(expected)) {
          throw fault('claude_startup', 'spawn', 'Unexpected SDK launch.');
        }
        const spawn = launch.spawn ?? nodeSpawn;
        spawnedAt = Date.now();
        const cli = timing.sync('cli', 'spawn', () => {
          try { return spawn(SETPRIV, [...DROP, command, ...args], { cwd, detached: true, env }); }
          catch (error) { record('claude_startup', 'spawn'); throw error; }
        });
        child = cli;
        running = true;
        const exit = timing.start('cli', 'exit');
        const close = timing.start('cli', 'close');
        const stdout = timing.start('cli', 'first_stdout');
        cli.stdout.once('data', () => { stage = 'before_request'; stdout(); });
        cli.stderr.resume();
        cli.stdin.on('error', () => {});
        // The SDK uses the default ten listeners during a spare's shutdown.
        cli.setMaxListeners(cli.getMaxListeners() + 1);
        let exitedAt: number | undefined;
        let expectedExit = false;
        cli.once('exit', (code, signal) => {
          exitedAt = timing.now();
          expectedExit = code === 0 || !!stopping && (signal === 'SIGTERM' && cli.killed || signal === 'SIGKILL' && groupKilled);
          exited.resolve();
          timing.processExit(code, signal, stage);
        });
        cli.once('close', code => {
          running = false;
          // The last stdout frame may still be in the pipe at exit.
          const interrupted = code === 1 && interruptConfirmed && interruptedTool(interruptOutput);
          interruptOutput = '';
          const outcome = expectedExit || interrupted ? 'ok' : 'error';
          if (exitedAt !== undefined) exit(outcome, undefined, exitedAt);
          close(outcome);
          closed.resolve();
        });
        cli.once('error', () => {
          if (!cli.pid) { record('claude_startup', 'spawn'); running = false; exited.resolve(); closed.resolve(); }
        });
        if (!restore) return cli;
        // Keep even the SDK initialize frame in the daemon until proof and permit.
        return {
          stdin: restore.gate, stdout: cli.stdout,
          get killed() { return cli.killed; }, get exitCode() { return cli.exitCode; },
          get signalCode() { return cli.signalCode; },
          kill: cli.kill.bind(cli), on: cli.on.bind(cli), once: cli.once.bind(cli), off: cli.off.bind(cli),
        };
      },
    };
  }

  function live() {
    launch.signal?.throwIfAborted();
    if (stopping || !running || !child?.pid || child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Claude Code stopped.');
    }
    return child;
  }

  function whileRunning<T>(operation: Promise<T>) {
    return Promise.race([operation, exited.promise.then(() => { throw new Error('Claude Code stopped.'); })]);
  }

  async function sdkWait<T>(stage: SdkStage, operation: Promise<T>, ms: number | null = CONTROL_MS) {
    const timeout = Promise.withResolvers<never>();
    const timer = ms === null ? undefined : setTimeout(() => timeout.reject(new ClaudeSdkError(stage, 'timeout')), ms);
    try {
      const waits = [operation, timeout.promise];
      // After the result we expect exit, but still require SDK EOF and closed pipes.
      if (stage !== 'drain') waits.push(exited.promise.then(() => { throw new ClaudeSdkError(stage, 'exited'); }));
      return await Promise.race(waits);
    } catch (error) {
      if (error instanceof ClaudeSdkError) throw error;
      // A vendor error may quote a prompt, a server URL or tool output.
      const message = error instanceof Error ? error.message : '';
      if (stage === 'claim') {
        const reason = message.split(':', 1)[0];
        throw new ClaudeSdkError(stage, 'refused',
          reason === 'option_not_applied' || reason === 'settings_not_applied' ? reason : undefined);
      }
      throw new ClaudeSdkError(stage, 'failed');
    } finally {
      clearTimeout(timer);
    }
  }

  function processEnded() {
    return !running || !child || child.exitCode !== null || child.signalCode !== null;
  }

  async function verify() {
    try {
      const pid = live().pid!;
      await timing.measure('cli', 'privilege_check', () => {
        const verifyProcess = launch.verify ?? ((id: number) => verifyCli(id, undefined, undefined, CLAUDE_BINARY));
        return whileRunning(verifyProcess(pid));
      });
      live();
    } catch (error) {
      if (!stopping) record('claude_proof', processEnded() ? 'exited' : 'failed');
      throw error;
    }
  }

  async function shutdown() {
    // Revoke discovery and any outstanding tool response before waiting for
    // an interrupt receipt. The CLI can still use the SDK control channel.
    const closingBridge = bridge?.close();
    if (!active) spare?.close();
    if (running && child?.pid) {
      const pid = child.pid;
      if (active) {
        // SDK close stops the iterator before the terminal frame. Observe only
        // the bounded tail during shutdown, without delaying close or logging it.
        if (released) child.stdout.on('data', chunk => {
          interruptOutput = (interruptOutput + chunk.toString()).slice(-16_384);
        });
        // Interrupt is cooperative. Neither a hung control channel nor a queued
        // prompt can delay the process-group fallback indefinitely.
        const interrupted = active.interrupt().then(ack => {
          interruptConfirmed = ack?.still_queued?.length === 0;
          return !ack?.still_queued?.length;
        }, () => false);
        if (await Promise.race([interrupted, wait(250, false, { ref: false })])) active.close();
      }
      inbox.resolve(undefined);
      endInput.resolve();
      await Promise.race([closed.promise, wait(250, undefined, { ref: false })]);
      if (running) {
        try { groupKilled = process.kill(-pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    if (child) await closed.promise;
    active?.close();
    await spare?.exited;
    await closingBridge;
    return true;
  }

  function stop() {
    return stopping ??= shutdown().catch(error => {
      record('claude_cleanup', 'failed');
      throw error;
    });
  }

  async function erase() {
    try {
      if (running) throw new Error('Claude Code is still running.');
      sweep();
      if (createdHome) rmSync(home, { recursive: true, force: true });
      createdHome = false;
      removeHistory();
    } catch (error) {
      record('claude_cleanup', 'failed');
      throw error;
    }
  }

  function removeHistory() {
    if (restoreDir) rmSync(restoreDir, { recursive: true, force: true });
    restoreDir = undefined;
  }

  async function* input() {
    while (!stopping) {
      // Closing stdin after the first item would also close the control
      // channel. Keep interrupt available until the result or process exit.
      const item = await Promise.race([inbox.promise, endInput.promise, closed.promise]);
      if (!item || stopping) return;
      inbox = Promise.withResolvers<SDKUserMessage | undefined>();
      yield item;
    }
  }

  async function listen(reads: DriverTurn['reads']) {
    bridge = await timing.measure('cli', 'bridge_listening', () =>
      startMcpBridge(reads, () => { bridged = true; return beforeResult!(); }, timing, () => released && !stopping));
    // MCP_TOOL_TIMEOUT alone leaves Claude's shorter silent-call watchdog active.
    return { chickpea: { type: 'http' as const, url: bridge.url, timeout: ENGINE_TURN_MAX_MS } };
  }

  async function catalog(query: Query, deadline: number, refreshing: boolean) {
    for (;;) {
      live();
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        if (refreshing) return undefined;
        throw new ClaudeSdkError('status', 'timeout');
      }
      const status = await sdkWait('status', query.mcpServerStatus(), remaining).catch(error => {
        if (refreshing && error instanceof ClaudeSdkError && error.code === 'timeout') return undefined;
        throw error;
      });
      if (!status) return undefined;
      const [server, ...extra] = status;
      if (extra.length || server?.name !== 'chickpea' || server.config?.type !== 'http' ||
          server.config.url !== bridge?.url) throw fault('claude_status', 'server', 'Unexpected MCP server.');
      const names = (server.tools ?? []).map(tool => tool.name);
      if (server.status === 'connected' && bridge?.matches(names)) return names;
      // Only the previous empty list is a possible transient result.
      if (server.status !== 'pending' && !(refreshing && server.status === 'connected' && !names.length)) {
        throw fault('claude_status', 'catalog', 'Unexpected MCP catalog.');
      }
      await wait(refreshing ? 5 : 20);
    }
  }

  async function run(turn: DriverTurn, restore?: readonly RestoredCall[], fileCheck?: RestoredFileCheck) {
    const abort = () => { void stop().catch(() => {}); };
    turn.signal.addEventListener('abort', abort, { once: true });
    let sessionId: string;
    const steer = async (text: string, received: () => void) => {
      if (followUp || stopping) return;
      const id = randomUUID();
      const queued = Promise.withResolvers<void>();
      followUp = { id, queued, received };
      inbox.resolve({ type: 'user', uuid: id, session_id: sessionId, parent_tool_use_id: null,
        client_composed: true, message: { role: 'user', content: text } });
      // Without the queue acknowledgement the tool result can win the race,
      // and the CLI would start an independent turn after the current reply.
      try { await sdkWait('steer', queued.promise); }
      catch (error) {
        if (!stopping) record('claude_steer', 'failed', error);
        void stop().catch(() => {});
        throw error;
      }
    };
    const permit = async (afterTool = false) => {
      turn.signal.throwIfAborted();
      live();
      try { await timing.measure('cli', 'permit_wait', () => whileRunning(turn.requestPermit(afterTool ? steer : undefined))); }
      catch (error) {
        if (!stopping) record('claude_permit', processEnded() ? 'exited' : 'failed');
        throw error;
      }
      turn.signal.throwIfAborted();
      live();
    };
    current = turn;
    beforeResult = () => permit(true);
    beforeRequest = () => permit();
    let names: string[] | undefined;
    let completed = false;
    let phase: ClaudeFailure = restore?.length ? 'claude_restore' : 'claude_claim';
    try {
      const model = checkedModel(turn.model);
      turn.signal.throwIfAborted();
      const message = async () => turn.history
        ? (await import('./claude-history.ts')).claudeHistory(turn.history) + turn.message : turn.message;
      const system = turn.instructions + '\n\n' + TOOL_INSTRUCTION;
      if (restore?.length) {
        setup();
        sessionId = randomUUID();
        // A sibling under the daemon-owned parent. Never write through a
        // directory the CLI can replace while the daemon is running as root.
        const dir = home + '-restore';
        mkdirSync(dir, { mode: 0o700 });
        restoreDir = dir;
        const path = join(dir, sessionId + '.jsonl');
        const gate = new PassThrough();
        const mcpServers = await listen([]);
        turn.signal.throwIfAborted();
        active = query({ prompt: input(), options: {
          ...options({ path, model, gate, effort: turn.effort, maxThinkingTokens: turn.maxThinkingTokens }),
          ...(turn.effort ? { effort: turn.effort } : {}),
          model, permissionMode: 'dontAsk', resume: path, systemPrompt: system, mcpServers,
        } });
        await verify();
        // Unlike a fresh claim, restore needs a permit before the catalog check:
        // the CLI reads private history as soon as initialization is released.
        await permit();
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeFileSync(fd, history(home, sessionId, await message(), restore, fileCheck?.previousAnswer));
          fchownSync(fd, uid, gid);
        } finally { closeSync(fd); }
        await verify();
        chmodSync(dir, 0o711);
        bridge!.retool(turn.reads);
        timing.sync('cli', 'prompt_written', () => gate.pipe(live().stdin));
        phase = 'claude_initialize';
        const init = await sdkWait('initialize', active.initializationResult());
        if (!init.mcp_servers_applied) throw fault('claude_initialize', 'not_applied', 'MCP initialization failed.');
      } else {
        if (!spare) throw new Error('Missing Claude Code process.');
        await verify();
        const parked = spare;
        active = timing.sync('cli', 'prompt_written', () => parked.claim({ prompt: input(), options: {
          cwd: home, model, permissionMode: 'dontAsk',
          ...(turn.maxThinkingTokens ? { maxThinkingTokens: turn.maxThinkingTokens } : {}),
          agents: { turn: { description: 'Current turn', prompt: system } }, settings: { agent: 'turn', ...(turn.effort ? { effortLevel: turn.effort } : {}) },
        } }));
        ({ sessionId } = await timing.measure('cli', 'claimed', () => sdkWait('claim', parked.claimed)));
        live();
        const query = active;
        phase = 'claude_status';
        const deadline = performance.now() + REFRESH_MS;
        if (await timing.measure('cli', 'catalog_refresh', () => bridge!.mount(turn.reads, REFRESH_MS), ok => !ok)) {
          names = await timing.measure('cli', 'catalog_status', () => catalog(query, deadline, true), result => !result);
        }
        if (!names) {
          // Isolate late list responses on the old URL. Only discovery on
          // the new endpoint can prove a successful replacement.
          phase = 'claude_attach';
          await timing.measure('cli', 'catalog_fallback', async () => {
            await bridge!.close();
            live();
            const servers = await listen(turn.reads);
            live();
            const change = await sdkWait('attach', query.setMcpServers(servers));
            if (Object.keys(change.errors).length || change.added.length !== 1 || change.added[0] !== 'chickpea' ||
                change.removed.some(name => name !== 'chickpea')) throw fault('claude_attach', 'not_applied', 'MCP attachment failed.');
          });
        }
      }
      phase = 'claude_status';
      const session = active;
      names ??= await timing.measure('cli', 'catalog_status', () => catalog(session, performance.now() + CONTROL_MS, false));
      if (!names || !bridge) throw fault('claude_status', 'catalog', 'Missing MCP catalog.');
      timing.start('cli', 'bridge_attached')();
      if (!restore?.length) await permit();
      await verify();
      if (!bridge.matches(names)) throw fault('claude_status', 'catalog_changed', 'MCP catalog changed before input.');
      turn.signal.throwIfAborted();
      const content = restore?.length ? fileCheck?.continuation ?? CONTINUATION : await message();
      phase = 'claude_result';
      stage = 'during_request';
      released = true;
      timing.sync('cli', 'stdin_sent', () => inbox.resolve({
        type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content },
      }));
      timing.start('cli', 'input_released')();
      const answer = await sdkWait('result', readResult(active, turn, permit), null);
      stage = 'after_answer';
      phase = 'claude_drain';
      endInput.resolve();
      // No more calls are legal. Release the idle SSE connection before
      // waiting for exit, including clients that drain HTTP before EOF.
      await bridge.close();
      await sdkWait('drain', drain(active));
      if (stopping || child?.exitCode !== 0) throw new Error('Claude Code turn did not complete.');
      completed = true;
      return answer;
    } catch (error) {
      if (!stopping) record(phase, 'failed', error);
      throw error;
    } finally {
      turn.signal.removeEventListener('abort', abort);
      const cleanup = stop().finally(async () => {
        removeHistory();
        // Stop may have raced listen(), before the bridge was assigned.
        await bridge?.close();
      });
      // Cleanup must gate success, but must not replace a timeout or refusal.
      if (completed) await cleanup;
      else await cleanup.catch(() => {});
    }
  }

  async function readResult(query: Query, turn: DriverTurn, permit: () => Promise<void>) {
    const first = timing.start('cli', 'first_answer');
    let hasContent = false;
    let stopReason: string | null = null;
    let previousBlank = false;
    let assistantError: SDKAssistantMessageError | undefined;
    for (;;) {
      const { value: message, done } = await query.next();
      if (done || stopping) throw new Error('Claude Code stopped.');
      if (followUp) {
        // The pinned CLI emits command_lifecycle on the SDK stream before the
        // public message union describes it. Only a reply names consumed input.
        const event: { type: string; command_uuid?: string; state?: unknown } = message;
        if (event.type === 'command_lifecycle' && event.command_uuid === followUp.id && event.state === 'queued') {
          followUp.queued.resolve();
        }
        if ((message.type === 'assistant' || message.type === 'stream_event' || message.type === 'result') &&
            message.user_message_uuids?.includes(followUp.id)) {
          followUp.received();
          followUp = undefined;
        }
      }
      if (message.type === 'assistant' && message.parent_tool_use_id === null) assistantError = message.error;
      if (message.type === 'user') assistantError = undefined;
      if (message.type === 'result') {
        if (message.subtype !== 'success' || message.is_error !== false || typeof message.result !== 'string') {
          throw fault(resultFailure(message, assistantError), 'error_result', 'Claude Code turn failed.');
        }
        if (message.result) first();
        return message.result;
      }
      if (message.type === 'stream_event' && message.parent_tool_use_id == null) {
        removeHistory();
        const event = message.event;
        if (event.type === 'message_start') {
          assistantError = undefined;
          hasContent = false;
          stopReason = null;
        } else if (event.type === 'content_block_start') {
          const block = event.content_block;
          if (block.type === 'tool_use' || block.type === 'text' && block.text) hasContent = true;
        } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          if (event.delta.text) { hasContent = true; first(); }
          turn.onAnswerDelta?.(event.delta.text);
        } else if (event.type === 'message_delta') {
          stopReason = event.delta.stop_reason;
        } else if (event.type === 'message_stop') {
          // The CLI returns only the last result, so never continue visible text.
          const blank = isBlankReply(stopReason, hasContent);
          if (blank) {
            if (previousBlank || !turn.rejectedTool) throw fault('claude_result', 'incomplete', 'Claude Code reply incomplete.');
            await turn.rejectedTool(randomUUID(), null);
            await permit();
          }
          previousBlank = blank;
        }
      }
    }
  }

  async function drain(query: Query) {
    for await (const message of query) {
      if (message.type === 'result') throw fault('claude_drain', 'duplicate_result', 'Duplicate Claude Code result.');
    }
    await closed.promise;
  }

  function retool(reads: DriverTurn['reads']) {
    if (!bridge || !released) throw fault('claude_tool', 'failed', 'Claude Code has no tool bridge.');
    bridge.retool(reads);
  }

  async function prepare(signal = launch.signal): Promise<PreparedProcess> {
    const abort = () => { void stop().catch(() => {}); };
    try { setup(); }
    catch (error) { if (!signal?.aborted) record('claude_startup', 'failed'); throw error; }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const mcpServers = await timing.measure('cli', 'empty_bridge', () => listen([]));
      signal?.throwIfAborted();
      spare = await prewarm({ options: { ...options(), mcpServers }, initializeTimeoutMs: STARTUP_MS }).catch(error => {
        if (error instanceof Error && error.message.startsWith('Subprocess initialization did not complete within')) {
          throw new ClaudeSdkError('startup', 'timeout');
        }
        if (!child && launch.spawn) throw error;
        throw new ClaudeSdkError('startup', 'failed');
      });
      void spare.claimed.catch(() => {});
      await verify();
      timing.start('cli', 'prepared')();
      signal?.throwIfAborted();
      live();
    } catch (error) {
      if (!stopping && !signal?.aborted) record('claude_startup', 'failed', error);
      await stop().catch(() => {});
      // Abort can win while listen() is assigning the parked bridge.
      await bridge?.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    let state: PreparedProcess['state'] = 'parked';
    let disposal: Promise<void> | undefined;
    const handle: PreparedProcess = {
      get state() { return state; },
      async verifyParked() {
        if (state !== 'parked') throw new Error('Process already consumed.');
        await verify();
        if (state !== 'parked') throw new Error('Process lost during proof.');
        return Math.max(0, Date.now() - spawnedAt);
      },
      claim(turn) {
        if (state !== 'parked') throw new Error('Claude Code process already consumed.');
        live();
        state = 'claimed';
        clearTimeout(expiry);
        launch.signal?.removeEventListener('abort', discard);
        return { result: run(turn), stop, retool, erase };
      },
      dispose() {
        if (state === 'claimed') throw new Error('Claude Code process already claimed.');
        state = 'disposed';
        clearTimeout(expiry);
        launch.signal?.removeEventListener('abort', discard);
        return disposal ??= stop().then(erase);
      },
    };
    function discard() { void handle.dispose().catch(() => {}); }
    const expiry = launch.blank ? undefined : setTimeout(discard, 15_000);
    launch.signal?.addEventListener('abort', discard, { once: true });
    void exited.promise.then(() => {
      if (state !== 'parked') return;
      if (!stopping) record('claude_claim', 'exited');
      discard();
    });
    return handle;
  }

  function checkedModel(model: string) {
    try { return modelName(model); }
    catch (error) { record('claude_startup', 'model'); throw error; }
  }

  return { prepare, run, stop, retool, erase, checkedModel };
}

export const claudeCodeDriver: EngineDriver = {
  id: 'claude-code', coldRestore: claudeCodeExecution,
  async prepare(launch) {
    if ('restore' in launch || 'fileCheck' in launch) throw new Error('Restore requires a cold launch.');
    const process = processFor(launch);
    try { return await process.prepare(); }
    catch (error) { await process.erase().catch(() => {}); throw error; }
  },
};

/** Protocol v3 adapter. Restores require a new query and cannot consume a spare. */
export function claudeCodeExecution(launch: ClaudeCodeLaunch): WorkerExecution {
  const process = processFor(launch);
  return {
    async execute(turn, requestPermit) {
      process.checkedModel(turn.model);
      turn.signal.throwIfAborted();
      const input = { ...turn, requestPermit };
      if (launch.restore?.length) return process.run(input, launch.restore, launch.fileCheck);
      const prepared = await process.prepare(turn.signal);
      return prepared.claim(input).result;
    },
    stop: process.stop, erase: process.erase, retool: process.retool,
  };
}
