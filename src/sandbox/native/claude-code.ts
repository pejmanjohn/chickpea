import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, chownSync, closeSync, fchownSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { prewarm, query, type Options, type Query, type SDKUserMessage, type SpareProcess } from '@anthropic-ai/claude-agent-sdk';

import type { RestoredCall, RestoredFileCheck } from './daemon-protocol.ts';
import { BUNDLE, CLAUDE_BINARY, DROP, SETPRIV, verifyCli } from './engine-bootstrap.ts';
import type { DriverLaunch, DriverTurn, EngineDriver, PreparedProcess } from './engine-driver.ts';
import { EngineTiming } from './engine-timing.ts';
import { startMcpBridge } from './mcp-bridge.ts';
import type { WorkerExecution } from './practice-worker.ts';

export interface ClaudeCodeLaunch extends DriverLaunch {
  restore?: readonly RestoredCall[];
  fileCheck?: RestoredFileCheck;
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
      timestamp: new Date().toISOString(), cwd: home, isSidechain: false, version: '2.1.345',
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

function processFor(launch: DriverLaunch) {
  const { home, uid, gid, timing = new EngineTiming() } = launch;
  if (!launch.spawn && launch.binary !== CLAUDE_BINARY) throw new Error('Unexpected Claude Code executable.');
  if (launch.fixtureMessagesUrl !== undefined && !LOOPBACK_URL.test(launch.fixtureMessagesUrl)) {
    throw new Error('Fixture Messages URL must be loopback.');
  }
  const env = {
    HOME: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    CLAUDE_CODE_OAUTH_TOKEN: launch.placeholder,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_MAX_RETRIES: '0', MCP_TOOL_TIMEOUT: '600000', NODE_EXTRA_CA_CERTS: launch.caFile, REQUESTS_CA_BUNDLE: BUNDLE,
    ...(launch.fixtureMessagesUrl ? { ANTHROPIC_BASE_URL: launch.fixtureMessagesUrl } : {}),
  };
  const parking = join(home, 'parking');
  const inbox = Promise.withResolvers<SDKUserMessage | undefined>();
  const closed = Promise.withResolvers<void>();
  const endInput = Promise.withResolvers<void>();
  let child: ChildProcessWithoutNullStreams | undefined;
  let spare: SpareProcess | undefined;
  let active: Query | undefined;
  let bridge: Awaited<ReturnType<typeof startMcpBridge>> | undefined;
  let running = false;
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

  function options(restore?: { path: string; model: string; gate: PassThrough }): Options {
    const cwd = restore ? home : parking;
    return {
      cwd, pathToClaudeCodeExecutable: launch.binary, env: { ...env }, systemPrompt: '',
      tools: [], allowedTools: ['mcp__chickpea'], strictMcpConfig: true,
      maxTurns: launch.maxModelRequests, includePartialMessages: true, persistSession: false,
      spawnClaudeCodeProcess({ command, args }) {
        const expected = [
          '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
          '--max-turns=' + launch.maxModelRequests,
          ...(restore ? ['--model=' + restore.model, '--resume=' + restore.path] : []),
          '--allowedTools=mcp__chickpea', '--tools=', '--strict-mcp-config',
          ...(restore ? ['--permission-mode=dontAsk'] : []), '--include-partial-messages',
          ...(restore ? ['--await-initialize'] : []), '--no-session-persistence', ...(restore ? [] : ['--await-claim']),
        ];
        if (child || stopping || command !== launch.binary || JSON.stringify(args) !== JSON.stringify(expected)) {
          throw new Error('Unexpected SDK launch.');
        }
        const spawn = launch.spawn ?? nodeSpawn;
        const cli = timing.sync('cli', 'spawn', () => spawn(SETPRIV, [...DROP, command, ...args], { cwd, detached: true, env }));
        child = cli;
        running = true;
        const exit = timing.start('cli', 'exit');
        const close = timing.start('cli', 'close');
        const stdout = timing.start('cli', 'first_stdout');
        cli.stdout.once('data', () => stdout());
        cli.stderr.resume();
        cli.stdin.on('error', () => {});
        // The SDK uses the default ten listeners during a spare's shutdown.
        cli.setMaxListeners(cli.getMaxListeners() + 1);
        cli.once('exit', code => exit(code === 0 ? 'ok' : 'error'));
        cli.once('close', code => {
          running = false;
          close(code === 0 ? 'ok' : 'error');
          closed.resolve();
        });
        cli.once('error', () => {
          if (!cli.pid) { running = false; closed.resolve(); }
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
    return Promise.race([operation, closed.promise.then(() => { throw new Error('Claude Code stopped.'); })]);
  }

  async function verify() {
    const pid = live().pid!;
    await timing.measure('cli', 'privilege_check', () => whileRunning((launch.verify ?? verifyCli)(pid)));
    live();
  }

  async function shutdown() {
    if (!active) spare?.close();
    if (running && child?.pid) {
      const pid = child.pid;
      if (active) {
        // Interrupt is cooperative. Neither a hung control channel nor a queued
        // prompt can delay the process-group fallback indefinitely.
        const interrupted = active.interrupt().then(ack => !ack?.still_queued?.length, () => false);
        if (await Promise.race([interrupted, wait(250, false, { ref: false })])) active.close();
      }
      inbox.resolve(undefined);
      endInput.resolve();
      await Promise.race([closed.promise, wait(250, undefined, { ref: false })]);
      if (running) {
        try { process.kill(-pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    if (child) await closed.promise;
    active?.close();
    await spare?.exited;
    await bridge?.close();
    return true;
  }

  function stop() {
    return stopping ??= shutdown();
  }

  async function erase() {
    if (running) throw new Error('Claude Code is still running.');
    sweep();
    if (createdHome) rmSync(home, { recursive: true, force: true });
    createdHome = false;
    removeHistory();
  }

  function removeHistory() {
    if (restoreDir) rmSync(restoreDir, { recursive: true, force: true });
    restoreDir = undefined;
  }

  async function* input() {
    const item = await inbox.promise;
    if (item && !stopping) {
      yield item;
      // Closing stdin after the first item would also close the control
      // channel. Keep interrupt available until the result or process exit.
      await Promise.race([endInput.promise, closed.promise]);
    }
  }

  async function run(turn: DriverTurn, restore?: readonly RestoredCall[], fileCheck?: RestoredFileCheck) {
    const abort = () => { void stop().catch(() => {}); };
    turn.signal.addEventListener('abort', abort, { once: true });
    const permit = async () => {
      turn.signal.throwIfAborted();
      live();
      await timing.measure('cli', 'permit_wait', () => whileRunning(turn.requestPermit()));
      turn.signal.throwIfAborted();
      live();
    };
    async function listen() {
      bridge = await timing.measure('cli', 'bridge_listening', () =>
        startMcpBridge(restore?.length ? [] : turn.reads, permit, timing, () => released && !stopping));
      return { chickpea: { type: 'http' as const, url: bridge.url } };
    }
    try {
      const model = modelName(turn.model);
      turn.signal.throwIfAborted();
      const system = turn.instructions + '\n\n' + TOOL_INSTRUCTION;
      let sessionId: string;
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
        const mcpServers = await listen();
        turn.signal.throwIfAborted();
        active = query({ prompt: input(), options: {
          ...options({ path, model, gate }), model, permissionMode: 'dontAsk', resume: path, systemPrompt: system, mcpServers,
        } });
        await verify();
        await permit();
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeFileSync(fd, history(home, sessionId, turn.message, restore, fileCheck?.previousAnswer));
          fchownSync(fd, uid, gid);
        } finally { closeSync(fd); }
        await verify();
        chmodSync(dir, 0o711);
        bridge!.retool(turn.reads);
        timing.sync('cli', 'prompt_written', () => gate.pipe(live().stdin));
        const init = await active.initializationResult();
        if (!init.mcp_servers_applied) throw new Error('MCP initialization failed.');
      } else {
        if (!spare) throw new Error('Missing Claude Code process.');
        await verify();
        const parked = spare;
        active = timing.sync('cli', 'prompt_written', () => parked.claim({ prompt: input(), options: {
          cwd: home, model, permissionMode: 'dontAsk',
          agents: { turn: { description: 'Current turn', prompt: system } }, settings: { agent: 'turn' },
        } }));
        ({ sessionId } = await timing.measure('cli', 'claimed', () => parked.claimed));
        live();
        const servers = await listen();
        live();
        const change = await active.setMcpServers(servers);
        if (Object.keys(change.errors).length || change.added.length !== 1 || change.added[0] !== 'chickpea' || change.removed.length) {
          throw new Error('MCP attachment failed.');
        }
      }
      // An initialize acknowledgment can precede the first tools/list on restore.
      const deadline = Date.now() + 5000;
      for (;;) {
        live();
        const [server, ...extra] = await active.mcpServerStatus();
        if (extra.length || server?.name !== 'chickpea' || server.config?.type !== 'http' ||
            server.config.url !== bridge?.url) throw new Error('Unexpected MCP server.');
        if (server.status === 'pending' && Date.now() < deadline) {
          await wait(20);
          continue;
        }
        const names = (server.tools ?? []).map(tool => tool.name);
        if (server.status !== 'connected' || !bridge?.matches(names)) {
          throw new Error('Unexpected MCP catalog.');
        }
        timing.start('cli', 'bridge_attached')();
        if (!restore?.length) await permit();
        await verify();
        if (!bridge.matches(names)) throw new Error('MCP catalog changed before input.');
        break;
      }
      turn.signal.throwIfAborted();
      const content = restore?.length ? fileCheck?.continuation ?? CONTINUATION : turn.message;
      released = true;
      timing.sync('cli', 'stdin_sent', () => inbox.resolve({
        type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content },
      }));
      timing.start('cli', 'input_released')();
      const first = timing.start('cli', 'first_answer');
      let answer: string | undefined;
      for await (const message of active) {
        if (message.type === 'result') {
          if (answer !== undefined || message.subtype !== 'success' || message.is_error !== false || typeof message.result !== 'string') {
            throw new Error('Claude Code turn failed.');
          }
          endInput.resolve();
          answer = message.result;
          if (answer) first();
        } else if (message.type === 'stream_event' && message.parent_tool_use_id == null && answer === undefined) {
          removeHistory();
          const event = message.event;
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            if (event.delta.text) first();
            turn.onAnswerDelta?.(event.delta.text);
          }
        }
      }
      await closed.promise;
      if (stopping || child?.exitCode !== 0 || answer === undefined) throw new Error('Claude Code turn did not complete.');
      return answer;
    } finally {
      turn.signal.removeEventListener('abort', abort);
      await stop();
      removeHistory();
      await bridge?.close();
    }
  }

  function retool(reads: DriverTurn['reads']) {
    if (!bridge || !released) throw new Error('Claude Code has no tool bridge.');
    bridge.retool(reads);
  }

  async function prepare(signal = launch.signal): Promise<PreparedProcess> {
    const abort = () => { void stop().catch(() => {}); };
    setup();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      spare = await prewarm({ options: options() });
      void spare.claimed.catch(() => {});
      await verify();
      timing.start('cli', 'prepared')();
    } catch (error) {
      await stop();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    let state: PreparedProcess['state'] = 'parked';
    let disposal: Promise<void> | undefined;
    const handle: PreparedProcess = {
      get state() { return state; },
      claim(turn) {
        if (state !== 'parked') throw new Error('Claude Code process already consumed.');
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
    const expiry = setTimeout(discard, 15_000);
    launch.signal?.addEventListener('abort', discard, { once: true });
    void spare.exited.then(() => { if (state === 'parked') discard(); });
    return handle;
  }

  return { prepare, run, stop, retool, erase };
}

export const claudeCodeDriver: EngineDriver = {
  id: 'claude-code',
  async prepare(launch) {
    if ('restore' in launch || 'fileCheck' in launch) throw new Error('Restore requires a cold launch.');
    const process = processFor(launch);
    try { return await process.prepare(); }
    catch (error) { await process.erase(); throw error; }
  },
};

/** Protocol v3 adapter. Restores require a new query and cannot consume a spare. */
export function claudeCodeExecution(launch: ClaudeCodeLaunch): WorkerExecution {
  const process = processFor(launch);
  return {
    async execute(turn, requestPermit) {
      modelName(turn.model);
      turn.signal.throwIfAborted();
      const input = { ...turn, requestPermit };
      if (launch.restore?.length) return process.run(input, launch.restore, launch.fileCheck);
      const prepared = await process.prepare(turn.signal);
      return prepared.claim(input).result;
    },
    stop: process.stop, erase: process.erase, retool: process.retool,
  };
}
