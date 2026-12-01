/**
 * Runs one headless turn of a coding agent (Claude Code or Codex) for the live
 * gauntlet, with the plugin's skills and a deployment's management tools
 * reached through chickpea-cli. Both clients get the same throwaway home
 * layout, the same harness note and the same tool wrappers, so their numbers
 * are measured the same way.
 *
 * Every stdout event is saved with the time it arrived. Setup and sign-in
 * links are written to links.txt the moment they appear, so the person can
 * open them while the agent waits.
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
  writeExecutable(join(home, 'bin/chickpea'), [
    '#!/bin/sh',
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
  writeFileSync(join(codexHome, 'config.toml'), 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n');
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

/** Setup pages, sign-in pages and OAuth redirects the person may need to open. */
export function personLinks(line: string, origin: string): string[] {
  const host = new URL(origin).host;
  const found = line.match(/https?:\/\/[^\s"'\\<>)\]]+/g) ?? [];
  return found.filter((url) => {
    if (/\/(setup|oauth|authorize|connect)\b/i.test(url)) return true;
    return url.includes(host) && /\/setup\//.test(url);
  });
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
  const seen = new Set(existsSync(join(options.out, 'links.txt'))
    ? readFileSync(join(options.out, 'links.txt'), 'utf8').split('\n').map((l) => l.split('\t')[1]).filter(Boolean)
    : []);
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
    for (const url of personLinks(line, options.origin)) {
      if (seen.has(url)) continue;
      seen.add(url);
      appendFileSync(join(options.out, 'links.txt'), `${ts}\t${url}\n`);
      process.stderr.write(`link ${ts} ${url}\n`);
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
