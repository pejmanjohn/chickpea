import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chownSync, closeSync, fchownSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { RestoredCall, RestoredFileCheck } from './daemon-protocol.ts';
import { BUNDLE, DROP, SETPRIV, verifyCli } from './engine-bootstrap.ts';
import { EngineTiming } from './engine-timing.ts';
import { startMcpBridge } from './mcp-bridge.ts';
import type { WorkerExecution } from './practice-worker.ts';

export interface ClaudeCodeLaunch {
  timing?: EngineTiming;
  binary: string;
  home: string;
  placeholder: string;
  maxModelRequests: number;
  restore?: readonly RestoredCall[];
  fileCheck?: RestoredFileCheck;
  uid: number;
  gid: number;
  caFile: string;
  sweep(): boolean;
  /** Test fixtures only: a loopback Messages server in place of the model host. */
  fixtureMessagesUrl?: string;
  spawn?: typeof nodeSpawn;
  verify?: (pid: number) => Promise<void>;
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The answer comes only from the final result line. Partial text comes only from top-level text deltas. */
function readLine(line: string, onStream: () => void, onDelta: (text: string) => void): { answer: string } | { failed: true } | undefined {
  let message: Record<string, unknown> | undefined;
  try {
    message = record(JSON.parse(line));
  } catch {
    return undefined;
  }
  if (message?.type === 'result') {
    return message.subtype === 'success' && message.is_error === false && typeof message.result === 'string'
      ? { answer: message.result } : { failed: true };
  }
  if (message?.type !== 'stream_event' || message.parent_tool_use_id != null) return undefined;
  onStream();
  const event = record(message.event);
  const delta = record(event?.delta);
  if (event?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
    onDelta(delta.text);
  }
  return undefined;
}

export function claudeCodeExecution(launch: ClaudeCodeLaunch): WorkerExecution {
  const { home, uid, gid, timing = new EngineTiming() } = launch;
  const spawn = launch.spawn ?? nodeSpawn;
  if (launch.fixtureMessagesUrl !== undefined && !LOOPBACK_URL.test(launch.fixtureMessagesUrl)) {
    throw new Error('Fixture Messages URL must be loopback.');
  }
  let bridge: Awaited<ReturnType<typeof startMcpBridge>> | undefined;
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let running = false;
  let stopped = false;

  function sweep() {
    if (!launch.sweep()) throw new Error('Engine processes survived cleanup.');
  }

  function owned(path: string, write?: string) {
    if (write === undefined) {
      mkdirSync(path, { mode: 0o700 });
      chownSync(path, uid, gid);
      return;
    }
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(fd, write);
      fchownSync(fd, uid, gid);
    } finally {
      closeSync(fd);
    }
  }

  async function stop() {
    stopped = true;
    if (child?.pid !== undefined && running) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    await closed;
    return true;
  }

  return {
    async execute(turn, requestPermit) {
      const model = /^anthropic\/([a-zA-Z0-9._-]+)$/.exec(turn.model)?.[1];
      if (!model) throw new Error('Unsupported Claude Code model route.');
      turn.signal.throwIfAborted();
      timing.sync('cli', 'home_ready', () => {
        sweep();
        owned(home);
        owned(join(home, '.claude'));
      });
      const systemPrompt = join(home, 'system-prompt.md');
      let resume: string | undefined;
      function removeHistory() {
        if (!resume) return;
        rmSync(resume, { force: true });
        resume = undefined;
      }
      try {
        const permit = async () => { await timing.measure('cli', 'permit_wait', requestPermit); };
        bridge = await timing.measure('cli', 'bridge_listening', () => startMcpBridge([], permit, timing));
        await permit();
        if (stopped) throw new Error('Claude Code stopped.');
        const sessionId = randomUUID();
        timing.sync('cli', 'prompt_written', () => owned(systemPrompt, turn.instructions + '\n\n' + TOOL_INSTRUCTION));
        if (launch.restore?.length) {
          resume = join(home, sessionId + '.jsonl');
          owned(resume, history(home, sessionId, turn.message, launch.restore, launch.fileCheck?.previousAnswer));
        }
        const config = { mcpServers: { chickpea: { type: 'http', url: bridge.url } } };
        const cli = timing.sync('cli', 'spawn', () => spawn(SETPRIV, [...DROP, launch.binary,
          '--no-session-persistence', '--strict-mcp-config', '--mcp-config', JSON.stringify(config),
          '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', 'mcp__chickpea', '--model', model,
          ...(resume ? ['--resume', resume] : []),
          '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          '--max-turns', String(launch.maxModelRequests), '--system-prompt-file', systemPrompt, '--print',
        ], {
          cwd: home, detached: true,
          env: {
            HOME: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
            PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
            CLAUDE_CODE_OAUTH_TOKEN: launch.placeholder,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
            CLAUDE_CODE_MAX_RETRIES: '0', MCP_TOOL_TIMEOUT: '600000', NODE_EXTRA_CA_CERTS: launch.caFile, REQUESTS_CA_BUNDLE: BUNDLE,
            ...(launch.fixtureMessagesUrl ? { ANTHROPIC_BASE_URL: launch.fixtureMessagesUrl } : {}),
          },
        }));
        const exit = timing.start('cli', 'exit');
        const close = timing.start('cli', 'close');
        const stdout = timing.start('cli', 'first_stdout');
        const answer = timing.start('cli', 'first_answer');
        cli.once('exit', code => exit(code === 0 ? 'ok' : 'error'));
        child = cli;
        running = true;
        closed = new Promise<void>((resolve) => {
          cli.once('close', code => { close(code === 0 ? 'ok' : 'error'); resolve(); });
          cli.once('error', () => { if (cli.pid === undefined) resolve(); });
        }).then(() => { running = false; });
        let outcome: ReturnType<typeof readLine>;
        cli.stderr.resume();
        cli.stdin.on('error', () => {});
        try {
          if (!cli.pid) throw new Error('Engine launch failed.');
          const pid = cli.pid;
          await timing.measure('cli', 'privilege_check', () => (launch.verify ?? verifyCli)(pid));
          if (stopped || !running) throw new Error('Claude Code stopped.');
          turn.signal.throwIfAborted();
          bridge.retool(turn.reads);
        } catch (error) {
          await stop();
          throw error;
        }
        cli.stdout.once('data', () => stdout());
        createInterface({ input: cli.stdout }).on('line', (line) => {
          outcome ??= readLine(line, removeHistory, (text) => {
            if (text) answer();
            turn.onAnswerDelta?.(text);
          });
          if (outcome && 'answer' in outcome && outcome.answer) answer();
        });
        timing.sync('cli', 'stdin_sent', () => cli.stdin.end(resume ? launch.fileCheck?.continuation ?? CONTINUATION : turn.message));
        await closed;
        if (cli.exitCode !== 0 || !outcome || !('answer' in outcome)) throw new Error('Claude Code turn did not complete.');
        return outcome.answer;
      } finally {
        removeHistory();
        await bridge?.close();
      }
    },

    retool(reads) {
      if (!bridge) throw new Error('Claude Code has no tool bridge.');
      bridge.retool(reads);
    },

    stop,

    async erase() {
      if (running) throw new Error('Claude Code is still running.');
      sweep();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
