import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getCurrentSystemPrompt, getCurrentTools, type Message } from '@earendil-works/pi-ai';
import * as v from 'valibot';

import { isCurrentRequestContinuationMarker, parseModelVisibleCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { readProgress, type LinkRequest } from '../sandbox/native/practice-worker.ts';

type Command = LinkRequest['command'];
type ToolBinding = { name: string; alias: string };
type Step =
  | { kind: 'answer'; text: string }
  | { kind: 'tool'; name: string; callId: string; args: Record<string, unknown> };

interface SlackHarnessLink {
  job: LinkRequest['job'];
  exchange(request: LinkRequest): Promise<unknown>;
}

interface SlackSubmission {
  turnJobId: string;
  tools: 'mounted' | readonly ToolBinding[];
  authorize(): Promise<boolean>;
  open(): SlackHarnessLink;
}

interface Session {
  link: SlackHarnessLink;
  prompt: string;
  tools: Map<string, string>;
  nextSeq: number;
  pending?: { seq: number; name: string; callId: string; args: Record<string, unknown> };
  answered: boolean;
}

// Codex reserves mcp__ and message_user. Reserve cp_ for generated aliases.
function bindTools(messages: Message[], selection: SlackSubmission['tools']) {
  const mounted = getCurrentTools(messages);
  const bindings = selection === 'mounted' ? mounted.map(({ name }, index) => ({
    name,
    alias: /^[A-Za-z0-9_-]{1,64}$/.test(name) && !/^(mcp__|cp_|message_user$)/.test(name)
      ? name : ('cp_' + index + '_' + name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64),
  })) : selection;
  const tools = new Map<string, string>();
  const reads = bindings.map(({ name, alias }) => {
    const tool = mounted.find((item) => item.name === name);
    if (!tool || !alias || tools.has(alias)) throw new Error('Unavailable Slack tool.');
    tools.set(alias, name);
    return { name: alias, description: tool.description, inputSchema: v.parse(v.record(v.string(), v.unknown()), tool.parameters) };
  });
  return { tools, reads };
}

async function bounded<T>(operation: Promise<T>, expiresAt: number, signal?: AbortSignal) {
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal?.reason);
  const timer = setTimeout(() => interrupted.reject(new Error('Slack worker expired.')), expiresAt - Date.now());
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    return await Promise.race([operation, interrupted.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function send(link: SlackHarnessLink, command: Command, signal?: AbortSignal) {
  const { job } = link;
  // Cleanup has its own deadline, even after the turn is stopped or expired.
  const expiresAt = command.kind === 'stop' || command.kind === 'erase' ? Date.now() + 6000 : job.expiresAt;
  for (;;) {
    if (Date.now() >= expiresAt) throw new Error('Slack worker expired.');
    const progress = readProgress(job, await bounded(link.exchange({ job, command }), expiresAt, signal));
    if (command.kind !== 'stop' || progress.kind !== 'stopping') return progress;
    // Repeating Stop is safe while the worker waits for process exit.
    await pause(Math.min(250, expiresAt - Date.now()));
  }
}

function text(content: string | { type: string; text?: string }[]) {
  if (typeof content === 'string' && content) return content;
  if (typeof content !== 'string' && content.length === 1 && content[0]?.type === 'text' && content[0].text) {
    return content[0].text;
  }
  throw new Error('Expected one text part.');
}

/** runTurn supplies bounded visible history. Keep only this job's Slack signals, including late corrections. */
export function slackHarnessPrompt(messages: Message[], turnJobId: string) {
  const signals: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    if (item.role !== 'user') {
      if (!signals.length) throw new Error('Expected a fresh Slack request.');
      continue;
    }
    if (isCurrentRequestContinuationMarker(item)) continue;
    const message = text(item.content);
    const header = message.split('\n', 1)[0]!;
    if (!header.startsWith('<slack_message ') || !header.includes(` turnJobId="${turnJobId}"`)) break;
    if (!parseModelVisibleCurrentRequestEnvelope(message)) throw new Error('Invalid Slack turn.');
    signals.push(message);
  }
  if (!signals.length) throw new Error('Expected the current Slack turn.');
  return { instructions: getCurrentSystemPrompt(messages), message: signals.reverse().join('\n\n') };
}

/** Only Flue runs the Slack Agent's tools. A late Slack message supersedes the native draft. */
export class SlackHarnessTurn {
  private session?: Session;
  private busy = false;
  private readonly calls = new Set<string>();

  constructor(private readonly submission: SlackSubmission) {}

  private check(session: Session, signal: AbortSignal) {
    signal.throwIfAborted();
    if (session !== this.session || Date.now() >= session.link.job.expiresAt) throw new Error('Slack worker expired.');
  }

  private async authorize(session: Session, signal: AbortSignal) {
    this.check(session, signal);
    const allowed = await bounded(this.submission.authorize(), session.link.job.expiresAt, signal);
    this.check(session, signal);
    if (!allowed) throw new Error('Slack turn access ended.');
  }

  private async start(messages: Message[]): Promise<Command> {
    const prompt = slackHarnessPrompt(messages, this.submission.turnJobId);
    if (this.session && !prompt.message.startsWith(this.session.prompt + '\n\n')) {
      throw new Error('Expected a new Slack follow-up.');
    }
    const { tools, reads } = bindTools(messages, this.submission.tools);
    await this.close();
    this.session = { link: this.submission.open(), prompt: prompt.message, tools, nextSeq: 1, answered: false };
    return { kind: 'start', turn: { ...prompt, reads, exactReadHistory: true } };
  }

  private result(messages: Message[]): Command {
    const result = messages.at(-1);
    const reply = messages.at(-2);
    const call = reply?.role === 'assistant' && reply.content.length === 1 ? reply.content[0] : undefined;
    const session = this.session;
    const pending = session?.pending;
    if (!session || !pending || result?.role !== 'toolResult' || result.isError ||
        result.toolName !== pending.name || result.toolCallId !== pending.callId ||
        call?.type !== 'toolCall' || call.id !== pending.callId || call.name !== pending.name ||
        !isDeepStrictEqual(call.arguments, pending.args) ||
        !getCurrentTools(messages).some(({ name }) => name === pending.name)) {
      throw new Error('Missing or mismatched Slack tool result.');
    }
    const lastUser = messages.findLastIndex((item) => item.role === 'user');
    if (slackHarnessPrompt(messages.slice(0, lastUser + 1), this.submission.turnJobId).message !== session.prompt) {
      throw new Error('Slack request changed during a tool call.');
    }
    delete session.pending;
    return { kind: 'result', seq: pending.seq, output: text(result.content) };
  }

  async step(messages: Message[], signal: AbortSignal): Promise<Step> {
    if (this.busy) throw new Error('Slack worker already has a step in progress.');
    this.busy = true;
    try {
      return await this.advance(messages, signal);
    } finally {
      this.busy = false;
    }
  }

  private async advance(messages: Message[], signal: AbortSignal): Promise<Step> {
    signal.throwIfAborted();
    let command = messages.at(-1)?.role === 'toolResult' ? this.result(messages) : await this.start(messages);
    const session = this.session;
    if (!session) throw new Error('Missing Slack worker.');
    for (;;) {
      if (command.kind !== 'poll') await this.authorize(session, signal);
      else this.check(session, signal);
      const event = await send(session.link, command, signal);
      this.check(session, signal);
      if (event.kind === 'running' || event.kind === 'stopping') {
        await pause(25, undefined, { signal });
        command = { kind: 'poll' };
        continue;
      }
      if (event.kind === 'answer') {
        if (session.nextSeq === 1) throw new Error('Unexpected Slack answer.');
        await this.authorize(session, signal);
        session.answered = true;
        return event;
      }
      if ((event.kind !== 'model' && event.kind !== 'read') || event.seq !== session.nextSeq++) {
        throw new Error('Slack worker ended or lost its place.');
      }
      if (event.kind === 'model') {
        command = { kind: 'permit', seq: event.seq };
        continue;
      }
      const name = session.tools.get(event.name);
      const { seq, args } = event;
      // An MCP client need not expose the provider's call id.
      const callId = event.callId ?? session.link.job.submissionId + '_' + seq;
      if (seq === 1 || !name || this.calls.has(callId)) throw new Error('Unexpected Slack tool.');
      await this.authorize(session, signal);
      this.calls.add(callId);
      session.pending = { seq, name, callId, args: structuredClone(args) };
      return { kind: 'tool', name, callId, args };
    }
  }

  async close() {
    if (!this.session) return;
    const { link, answered } = this.session;
    if ((!answered && (await send(link, { kind: 'stop' })).kind !== 'stopped') ||
        (await send(link, { kind: 'erase' })).kind !== 'erased') throw new Error('Slack worker cleanup unconfirmed.');
    delete this.session;
  }
}
