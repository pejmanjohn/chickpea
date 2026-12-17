import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { chownSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { startMcpBridge } from './mcp-bridge.ts';
import type { WorkerExecution } from './practice-worker.ts';

export interface ClaudeCodeLaunch {
  binary: string;
  home: string;
  placeholder: string;
  maxModelRequests: number;
  uid: number;
  gid: number;
  caFile: string;
  /** Test fixtures only: a loopback Messages server in place of api.anthropic.com. */
  fixtureMessagesUrl?: string;
  spawn?: typeof nodeSpawn;
}

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const tool = (name: string) => 'mcp__practice__' + name;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The answer comes only from the final result line. Partial text comes only from top-level text deltas. */
function readLine(line: string, onDelta: (text: string) => void): { answer: string } | { failed: true } | undefined {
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
  const event = record(message.event);
  const delta = record(event?.delta);
  if (event?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
    onDelta(delta.text);
  }
  return undefined;
}

export function claudeCodeExecution(launch: ClaudeCodeLaunch): WorkerExecution {
  const { home, uid, gid } = launch;
  const spawn = launch.spawn ?? nodeSpawn;
  if (launch.fixtureMessagesUrl !== undefined && !LOOPBACK_URL.test(launch.fixtureMessagesUrl)) {
    throw new Error('Fixture Messages URL must be loopback.');
  }
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let running = false;
  let stopped = false;

  function owned(path: string, write?: string) {
    if (write === undefined) mkdirSync(path, { mode: 0o700 });
    else writeFileSync(path, write, { mode: 0o600, flag: 'wx' });
    chownSync(path, uid, gid);
  }

  return {
    async execute(turn, requestPermit) {
      const model = /^anthropic\/([a-zA-Z0-9._-]+)$/.exec(turn.model)?.[1];
      if (!model) throw new Error('Unsupported Claude Code model route.');
      turn.signal.throwIfAborted();
      owned(home);
      owned(join(home, '.claude'));
      const systemPrompt = join(home, 'system-prompt.md');
      owned(systemPrompt, turn.instructions);
      let bridge: Awaited<ReturnType<typeof startMcpBridge>> | undefined;
      try {
        bridge = await startMcpBridge(turn.reads, async () => { await requestPermit(); });
        await requestPermit();
        if (stopped) throw new Error('Claude Code stopped.');
        const config = { mcpServers: { practice: { type: 'http', url: bridge.url } } };
        const allowed = turn.reads.flatMap(({ name }) => ['--allowedTools', tool(name)]);
        const cli = spawn(launch.binary, [
          '--no-session-persistence', '--strict-mcp-config', '--mcp-config', JSON.stringify(config),
          '--permission-mode', 'dontAsk', '--tools', '', ...allowed, '--model', model,
          '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          '--max-turns', String(launch.maxModelRequests), '--system-prompt-file', systemPrompt, '--print',
        ], {
          cwd: home, uid, gid, detached: true,
          env: {
            HOME: home, TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
            PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
            CLAUDE_CODE_OAUTH_TOKEN: launch.placeholder,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
            CLAUDE_CODE_MAX_RETRIES: '0', NODE_EXTRA_CA_CERTS: launch.caFile,
            ...(launch.fixtureMessagesUrl ? { ANTHROPIC_BASE_URL: launch.fixtureMessagesUrl } : {}),
          },
        });
        child = cli;
        running = true;
        closed = new Promise<void>((resolve) => {
          cli.once('close', () => resolve());
          cli.once('error', () => { if (cli.pid === undefined) resolve(); });
        }).then(() => { running = false; });
        let outcome: ReturnType<typeof readLine>;
        cli.stderr.resume();
        cli.stdin.on('error', () => {});
        createInterface({ input: cli.stdout }).on('line', (line) => {
          outcome ??= readLine(line, (text) => turn.onAnswerDelta?.(text));
        });
        cli.stdin.end(turn.message);
        await closed;
        if (cli.exitCode !== 0 || !outcome || !('answer' in outcome)) throw new Error('Claude Code turn did not complete.');
        return outcome.answer;
      } finally {
        await bridge?.close();
      }
    },

    async stop() {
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
    },

    async erase() {
      if (running) throw new Error('Claude Code is still running.');
      rmSync(home, { recursive: true, force: true });
    },
  };
}
