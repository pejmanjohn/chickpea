import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getCurrentSystemPrompt, getCurrentTools, type Message } from '@earendil-works/pi-ai';
import * as v from 'valibot';

import { isCurrentRequestContinuationMarker, parseModelVisibleCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { MAX_LINK_RESULT_LENGTH, readProgress, type LinkRequest } from '../sandbox/native/practice-worker.ts';

type Command = LinkRequest['command'];
type ToolBinding = { name: string; alias: string };
type ToolCall = { name: string; callId: string; args: Record<string, unknown> };
export type CompletedSlackTool = ToolCall & { output: string };
const MAX_COMPLETED_CALL_BYTES = 1024 * 1024;
type Step =
  | { kind: 'answer'; text: string }
  | ({ kind: 'tool' } & ToolCall);

interface SlackHarnessLink {
  job: LinkRequest['job'];
  restore?(completed: readonly CompletedSlackTool[]): void;
  exchange(request: LinkRequest): Promise<unknown>;
}

interface SlackSubmission {
  turnJobId: string;
  tools: 'mounted' | readonly ToolBinding[];
  authorize(): Promise<boolean>;
  open(expiresAt?: number): SlackHarnessLink;
}

interface Session {
  link: SlackHarnessLink;
  prompt: string;
  bindings: ReturnType<typeof bindTools>;
  completed: CompletedSlackTool[];
  completedBytes: number;
  nextSeq: number;
  pending?: ToolCall & { seq: number };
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
  let attachment: ReturnType<typeof parseModelVisibleCurrentRequestEnvelope>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    if (item.role !== 'user') {
      if (!signals.length) throw new Error('Expected a fresh Slack request.');
      continue;
    }
    if (isCurrentRequestContinuationMarker(item)) continue;
    const message = text(item.content);
    const header = message.split('\n', 1)[0]!;
    if (!header.includes(` turnJobId="${turnJobId}"`)) break;
    const file = header.startsWith('<slack_attachment_context ');
    if (!file && !header.startsWith('<slack_message ')) break;
    const request = parseModelVisibleCurrentRequestEnvelope(message);
    if (!request || (attachment && (file || !isDeepStrictEqual(attachment, request)))) throw new Error('Invalid Slack turn.');
    attachment = file ? request : undefined;
    signals.push(message);
  }
  if (!signals.length || attachment) throw new Error('Expected the current Slack turn.');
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
    const bindings = bindTools(messages, this.submission.tools);
    await this.close();
    this.session = {
      link: this.submission.open(), prompt: prompt.message, bindings,
      completed: [], completedBytes: 0, nextSeq: 1, answered: false,
    };
    return { kind: 'start', turn: { ...prompt, reads: bindings.reads, exactReadHistory: true } };
  }

  private async result(messages: Message[], index: number, signal: AbortSignal): Promise<Command> {
    const result = messages[index];
    const reply = messages[index - 1];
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
    const lastUser = messages.findLastIndex((item, i) => i < index && item.role === 'user' && !isCurrentRequestContinuationMarker(item));
    if (slackHarnessPrompt(messages.slice(0, lastUser + 1), this.submission.turnJobId).message !== session.prompt) {
      throw new Error('Slack request changed during a tool call.');
    }
    const output = text(result.content);
    delete session.pending;
    if (this.submission.tools === 'mounted') {
      const bindings = bindTools(messages, 'mounted');
      const { name, callId, args } = pending;
      const completed = { name, callId, args, output };
      session.completedBytes += Buffer.byteLength(JSON.stringify(completed));
      if (session.completedBytes > MAX_COMPLETED_CALL_BYTES) throw new Error('Slack tool history limit exceeded.');
      session.completed.push(completed);
      if (output.length > MAX_LINK_RESULT_LENGTH || !isDeepStrictEqual(bindings, session.bindings)) {
        return this.refresh(session, bindings, messages, signal);
      }
    }
    return { kind: 'result', seq: pending.seq, output };
  }

  // Codex fixes tools at thread creation. A skill can add tools, and a Slack file page can exceed a link result.
  private async refresh(session: Session, bindings: Session['bindings'], messages: Message[], signal: AbortSignal): Promise<Command> {
    const aliases = new Map([...bindings.tools].map(([alias, tool]) => [tool, alias]));
    const completed = session.completed.map((item) => {
      const alias = aliases.get(item.name);
      if (!alias) throw new Error('Slack tool withdrawn during the turn.');
      return { ...item, name: alias };
    });
    await this.authorize(session, signal);
    await this.close();
    const previous = session.link.job;
    signal.throwIfAborted();
    if (Date.now() >= previous.expiresAt) throw new Error('Slack worker expired.');
    const link = this.submission.open(previous.expiresAt);
    const { job } = link;
    if (!link.restore || job.instanceId !== previous.instanceId || job.harness !== previous.harness || job.model !== previous.model ||
        job.fundingId !== previous.fundingId || job.expiresAt > previous.expiresAt || job.submissionId === previous.submissionId) {
      throw new Error('Unexpected Slack replacement.');
    }
    this.session = { ...session, link, bindings, nextSeq: 1 };
    await this.authorize(this.session, signal);
    link.restore(completed);
    return { kind: 'start', turn: { instructions: getCurrentSystemPrompt(messages), message: session.prompt,
      reads: bindings.reads, exactReadHistory: true } };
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
    const last = messages.findLastIndex((item) => item.role !== 'system' && !isCurrentRequestContinuationMarker(item));
    let command = messages[last]?.role === 'toolResult' ? await this.result(messages, last, signal) : await this.start(messages);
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
      const name = session.bindings.tools.get(event.name);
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
