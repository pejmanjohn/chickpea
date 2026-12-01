/**
 * Runs one headless turn of a coding agent (Claude Code or Codex) for the live
 * gauntlet, with the plugin's skills and a deployment's management tools
 * reached through chickpea-cli. Both clients get the same throwaway home
 * layout, the same harness note and the same tool wrappers, so their numbers
 * are measured the same way.
 *
 * Every stdout event is saved with the time it arrived. The setup link the
 * person opens (README rule 5) is written to links.txt the moment it is
 * decided, so the person can open it while the agent waits.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export type Client = 'claude' | 'codex';

export interface TurnOptions {
  client: Client;
  /** The deployment whose management tools the agent calls. */
  origin: string;
  /** The plugin build's `dist` folder. Read only. */
  plugin: string;
  /** Throwaway home for this door; created on first use. */
  home: string;
  /** Folder for this run's transcript files. */
  out: string;
  turn: number;
  prompt: string;
  /** Session id printed by turn 1; continues that conversation. */
  resume?: string;
  /** Claude Code model; Codex uses its own default. */
  model?: string;
}

const REPO = resolve(import.meta.dirname, '../../..');
const NODE = process.execPath;
const CLAUDE_BIN = join(homedir(), '.local/bin/claude');
const CODEX_BIN = '/opt/homebrew/bin/codex';
/** The model gateway's variables, passed to Claude Code by name. */
const CLAUDE_ENV = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

export function harnessNote(origin: string): string {
  return [
    'Test harness note, not from the person: in this session Chickpea\'s management tools are not loaded as MCP tools.',
    `Call any Chickpea tool with Bash: chickpea call ${origin} <tool_name> --args '<JSON arguments>' --json --quiet.`,
    'It prints {ok, result} or {ok: false, error}.',
    'Run chickpea-schema <tool_name> to read a tool\'s description and input schema, as an MCP client would show them; chickpea-schema alone lists the tool names.',
    'You are already signed in. This client shows no Chickpea cards.',
  ].join(' ');
}

function writeExecutable(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o755 });
}

function linkOnce(target: string, path: string): void {
  if (existsSync(path) || isSymlink(path)) return;
  symlinkSync(target, path);
}

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** The first JSON value in CLI output, which can carry a hint after it. */
function firstJson(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in CLI output');
  for (let end = text.length; end > start; end -= 1) {
    try { return JSON.parse(text.slice(start, end)); } catch { /* shorter */ }
  }
  throw new Error('unparseable CLI output');
}

/** Builds the throwaway home. Safe to run again. */
export function prepareHome(options: Pick<TurnOptions, 'client' | 'origin' | 'plugin' | 'home'>): void {
  const { home, origin, plugin } = options;
  for (const dir of ['bin', 'work']) mkdirSync(join(home, dir), { recursive: true });
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  // The signed-in CLI can hold sessions for other deployments, production
  // included, so the wrapper refuses every origin but the one under test.
  const pinned = origin.replace(/\/+$/, '');
  writeExecutable(join(home, 'bin/chickpea'), [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    "${pinned}"|"${pinned}/") ;;`,
    `    http://*|https://*) echo "This harness only reaches ${pinned}." >&2; exit 64 ;;`,
    '  esac',
    'done',
    `exec env XDG_CONFIG_HOME="${configHome}" "${NODE}" --import "${REPO}/node_modules/tsx/dist/loader.mjs" "${REPO}/packages/cli/src/bin.ts" "$@"`,
    '',
  ].join('\n'));
  const toolsFile = join(home, 'tools.json');
  if (!existsSync(toolsFile)) {
    const listed = spawnSync(join(home, 'bin/chickpea'), ['tools', 'list', origin, '--json', '--quiet'], { encoding: 'utf8', maxBuffer: 64 << 20 });
    if (listed.status !== 0) throw new Error(`chickpea tools list failed: ${listed.stderr}`);
    writeFileSync(toolsFile, JSON.stringify(firstJson(listed.stdout)));
  }
  writeExecutable(join(home, 'bin/chickpea-schema'), [
    `#!${NODE}`,
    `const tools = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(toolsFile)}, 'utf8'));`,
    'const name = process.argv[2];',
    'if (!name) { console.log(tools.map((t) => t.name).join("\\n")); process.exit(0); }',
    'const tool = tools.find((t) => t.name === name);',
    'if (!tool) { console.error(`No tool named ${name}. Run chickpea-schema for the list.`); process.exit(1); }',
    'console.log(JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }, null, 2));',
    '',
  ].join('\n'));
  const note = harnessNote(origin);
  if (options.client === 'claude') {
    writeFileSync(join(home, 'empty-mcp.json'), '{"mcpServers":{}}\n');
    return;
  }
  const codexHome = join(home, '.codex');
  mkdirSync(join(codexHome, 'skills'), { recursive: true });
  // `apps` off: with a ChatGPT sign-in, Codex otherwise loads the account's
  // ChatGPT apps as MCP tools, which can include the production Chickpea app.
  writeFileSync(join(codexHome, 'config.toml'), 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n\n[features]\napps = false\n');
  linkOnce(join(homedir(), '.codex/auth.json'), join(codexHome, 'auth.json'));
  const skills = join(plugin, 'codex/plugins/chickpea/skills');
  for (const skill of readdirSync(skills)) linkOnce(join(skills, skill), join(codexHome, 'skills', skill));
  writeFileSync(join(home, 'work/AGENTS.md'), `${note}\n`);
}

function clientCommand(options: TurnOptions): { bin: string; args: string[]; env: Record<string, string> } {
  const { home } = options;
  const path = [join(home, 'bin'), resolve(NODE, '..'), '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const base: Record<string, string> = { HOME: home, PATH: path, TERM: 'dumb', NO_COLOR: '1', LANG: 'en_US.UTF-8' };
  if (options.client === 'claude') {
    const env = { ...base, DISABLE_UPDATES: '1' };
    for (const name of CLAUDE_ENV) {
      const value = process.env[name];
      if (value) Object.assign(env, { [name]: value });
    }
    const args = [
      '-p', options.prompt,
      '--plugin-dir', join(options.plugin, 'claude/plugins/chickpea'),
      '--strict-mcp-config', '--mcp-config', join(home, 'empty-mcp.json'),
      '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose',
      '--append-system-prompt', harnessNote(options.origin),
      ...(options.model ? ['--model', options.model] : []),
      ...(options.resume ? ['--resume', options.resume] : []),
    ];
    return { bin: CLAUDE_BIN, args, env };
  }
  const env = { ...base, CODEX_HOME: join(home, '.codex') };
  const args = options.resume
    ? ['exec', 'resume', options.resume, '--json', '--skip-git-repo-check', options.prompt]
    : ['exec', '--json', '--skip-git-repo-check', '-C', join(home, 'work'), options.prompt];
  return { bin: CODEX_BIN, args, env };
}

/** Whether a command calls get_setup_status; reading its schema with chickpea-schema is not a wait. */
const waitsOnSetup = (command: string): boolean => command.replace(/chickpea-schema(\s+[\w-]+)?/g, '').includes('get_setup_status');

const SETUP_LINK = /https:\/\/[^\s"'\\<>)\]]+\/setup\/setup_[^\s"'\\<>)\]]+/g;

/** What one client event shows: setup links in the agent's own messages, links in tool output, and whether it waits on a setup. */
function eventParts(client: Client, event: unknown): { messages: string[]; toolOutput: string[]; waits: boolean } {
  const parts = { messages: [] as string[], toolOutput: [] as string[], waits: false };
  if (typeof event !== 'object' || event === null) return parts;
  const e = event as Record<string, unknown>;
  if (client === 'claude') {
    const content = (e.message as { content?: unknown } | undefined)?.content;
    for (const c of Array.isArray(content) ? content as Array<Record<string, unknown>> : []) {
      if (e.type === 'assistant' && c.type === 'text') parts.messages.push(String(c.text));
      if (e.type === 'assistant' && c.type === 'tool_use') parts.waits ||= waitsOnSetup(JSON.stringify(c.input));
      if (e.type === 'user' && c.type === 'tool_result') parts.toolOutput.push(JSON.stringify(c.content));
    }
    return parts;
  }
  const item = e.item as Record<string, unknown> | undefined;
  if (!item) return parts;
  if (item.type === 'agent_message' && e.type === 'item.completed') parts.messages.push(String(item.text));
  if (item.type === 'command_execution') {
    parts.waits = waitsOnSetup(String(item.command));
    if (e.type === 'item.completed') parts.toolOutput.push(String(item.aggregated_output ?? ''));
  }
  return parts;
}

export interface LinkState { lastToolLink?: string; opened: Set<string> }

/**
 * The setup link the person opens, by the README's rule: the one in the
 * agent's message; or, when the agent starts waiting on a setup with no link
 * in any message, the latest one in tool output (and the agent should have
 * sent it). Returns each link once.
 */
export function personLink(client: Client, event: unknown, state: LinkState): { url: string; from: 'message' | 'tool_output' } | null {
  const { messages, toolOutput, waits } = eventParts(client, event);
  for (const text of toolOutput) {
    const found = text.match(SETUP_LINK)?.at(-1);
    if (found) state.lastToolLink = found;
  }
  for (const text of messages) {
    const url = text.match(SETUP_LINK)?.at(-1);
    if (url && !state.opened.has(url)) {
      state.opened.add(url);
      return { url, from: 'message' };
    }
  }
  if (waits && state.lastToolLink && !state.opened.has(state.lastToolLink)) {
    state.opened.add(state.lastToolLink);
    return { url: state.lastToolLink, from: 'tool_output' };
  }
  return null;
}

export interface TurnResult {
  session: string | null;
  model: string | null;
  exit: number | null;
  startedAt: string;
  endedAt: string;
  ms: number;
  finalText: string;
}

interface Stamped { ts: string; event: unknown }

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  prepareHome(options);
  mkdirSync(options.out, { recursive: true });
  const stem = join(options.out, `turn${options.turn}`);
  const { bin, args, env } = clientCommand(options);
  const startedAt = new Date();
  const events = createWriteStream(`${stem}.jsonl`);
  const stderr = createWriteStream(`${stem}.stderr`);
  const links: LinkState = {
    opened: new Set(existsSync(join(options.out, 'links.txt'))
      ? readFileSync(join(options.out, 'links.txt'), 'utf8').split('\n').map((l) => l.split('\t')[2]).filter((u): u is string => Boolean(u))
      : []),
  };
  const child = spawn(bin, args, { cwd: join(options.home, 'work'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.pipe(stderr);
  const stamped: Stamped[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const ts = new Date().toISOString();
    let event: unknown = line;
    try { event = JSON.parse(line); } catch { /* keep the raw line */ }
    stamped.push({ ts, event });
    events.write(`${JSON.stringify({ ts, event })}\n`);
    const link = personLink(options.client, event, links);
    if (link) {
      appendFileSync(join(options.out, 'links.txt'), `${ts}\t${link.from}\t${link.url}\n`);
      process.stderr.write(`link ${ts} ${link.from} ${link.url}\n`);
    }
  });
  const exit = await new Promise<number | null>((done) => child.on('close', done));
  events.end();
  const endedAt = new Date();
  const summary = summarize(options.client, stamped);
  const model = summary.model ?? (options.client === 'codex' ? codexModel(options.home, summary.session) : null);
  const result: TurnResult = {
    session: summary.session,
    model,
    exit,
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    ms: endedAt.getTime() - startedAt.getTime(),
    finalText: summary.finalText,
  };
  writeFileSync(`${stem}.meta.json`, `${JSON.stringify({ client: options.client, turn: options.turn, prompt: options.prompt, resume: options.resume ?? null, ...result }, null, 2)}\n`);
  writeFileSync(`${stem}.md`, summary.transcript);
  return result;
}

interface Summary { session: string | null; model: string | null; finalText: string; transcript: string }

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** A readable transcript of one turn, with each event's arrival time. */
export function summarize(client: Client, stamped: readonly Stamped[]): Summary {
  let session: string | null = null;
  let model: string | null = null;
  let finalText = '';
  const out: string[] = [];
  for (const { ts, event } of stamped) {
    const time = ts.slice(11, 19);
    if (typeof event !== 'object' || event === null) continue;
    const e = event as Record<string, unknown>;
    if (client === 'claude') {
      if (e.type === 'system' && e.subtype === 'init') {
        session = String(e.session_id);
        model = String(e.model);
        out.push(`[${time}] init session=${session} model=${model}`);
      } else if (e.type === 'assistant' || e.type === 'user') {
        const content = (e.message as { content?: unknown })?.content;
        for (const c of Array.isArray(content) ? content as Array<Record<string, unknown>> : []) {
          if (c.type === 'text') out.push(`[${time}] ASSISTANT: ${String(c.text)}`);
          else if (c.type === 'tool_use') out.push(`[${time}] CALL ${String(c.name)}: ${clip(JSON.stringify(c.input), 1500)}`);
          else if (c.type === 'tool_result') {
            const body = typeof c.content === 'string' ? c.content
              : (Array.isArray(c.content) ? c.content.map((x: { text?: string }) => x.text ?? '').join(' ') : '');
            out.push(`[${time}] RESULT: ${clip(body, 2500)}`);
          }
        }
      } else if (e.type === 'result') {
        finalText = String(e.result ?? '');
        out.push(`[${time}] END turns=${String(e.num_turns)} cost=${String(e.total_cost_usd)} error=${String(e.is_error)}`);
      }
    } else {
      if (e.type === 'thread.started') {
        session = String(e.thread_id);
        out.push(`[${time}] thread ${session}`);
      } else if (e.type === 'item.completed') {
        const item = e.item as Record<string, unknown>;
        if (item.type === 'agent_message') {
          finalText = String(item.text ?? '');
          out.push(`[${time}] ASSISTANT: ${finalText}`);
        } else if (item.type === 'command_execution') {
          out.push(`[${time}] CALL shell: ${clip(String(item.command), 1500)}`);
          out.push(`[${time}] RESULT (exit ${String(item.exit_code)}): ${clip(String(item.aggregated_output ?? ''), 2500)}`);
        } else if (item.type !== 'reasoning') {
          out.push(`[${time}] ${String(item.type)}: ${clip(JSON.stringify(item), 1500)}`);
        }
      } else if (e.type === 'turn.completed') {
        out.push(`[${time}] END usage=${JSON.stringify(e.usage)}`);
      } else if (e.type === 'turn.failed' || e.type === 'error') {
        out.push(`[${time}] ERROR ${JSON.stringify(e)}`);
      }
    }
  }
  return { session, model, finalText, transcript: `${out.join('\n')}\n` };
}

/** Codex prints no model in its events; its session file names it. */
function codexModel(home: string, session: string | null): string | null {
  if (!session) return null;
  const found = spawnSync('/usr/bin/grep', ['-rhoE', '"model":"[^"]+"', '--include', `*${session}*.jsonl`, join(home, '.codex/sessions')], { encoding: 'utf8' });
  const match = /"model":"([^"]+)"/.exec(found.stdout ?? '');
  return match?.[1] ?? null;
}
