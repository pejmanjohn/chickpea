import { CoreError } from '../../core-error.ts';
import type { WholeTurnAnswer } from '../../slack/whole-turn-driver.ts';
import type { ReadBridge } from './read-bridge.ts';
import { ACP_CANCEL_MS, ACP_CLOSE_MS } from './turn-limits.ts';

/** A fresh, isolated agy acp process. The launcher owns profile verification,
 * quota checks, strict permissions, network isolation and process cleanup.
 * Never inherit a workspace, credentials or a catalog from a previous run. */
export interface AcpChannel {
  stdout: AsyncIterable<Uint8Array>;
  write(line: string): void;
  /** End or destroy stdout, including pipes inherited by descendants.
   * Kill the process group if necessary. The four-second budget includes
   * releasing inherited pipes and finishing the stdout iterator. */
  close(): Promise<void>;
}

interface AcpTurn {
  channel: AcpChannel;
  signal: AbortSignal;
  message: string;
  /** Check the current owner, lease, profile and included funding. */
  authorize(): Promise<boolean>;
  read?: ReadBridge;
}

type Data = Record<string, unknown>;
function object(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ACP object.');
  return value as Data;
}

function select(items: unknown, key: string, value: string) {
  if (!Array.isArray(items)) throw new Error('Missing ACP choices.');
  const matches = items.map(object).filter(item => item[key] === value);
  if (matches.length !== 1) throw new Error('Unsupported ACP choice.');
  return matches[0]!;
}

// Bound bytes before concatenation. A single unterminated stdout line must
// never consume unbounded memory. Do not attach a parse error to telemetry.
async function* frames(source: AcpChannel['stdout']) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = new Uint8Array(512 * 1024);
  let length = 0;
  let remaining = 8 * 1024 * 1024;
  let count = 0;
  for await (const chunk of source) {
    remaining -= chunk.byteLength;
    if (remaining < 0) throw new Error('ACP stream too large.');
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (part.length + length > buffer.length) throw new Error('ACP frame too large.');
      buffer.set(part, length);
      length += part.length;
      if (end === -1) break;
      if (++count > 32_768) throw new Error('Too many ACP frames.');
      const message = object(JSON.parse(decoder.decode(buffer.subarray(0, length))));
      if (message.jsonrpc !== '2.0') throw new Error('Invalid ACP version.');
      yield message;
      length = 0;
      start = end + 1;
    }
  }
}

function usageOf(result: Data): WholeTurnAnswer['usage'] {
  let value = result.usage;
  if (value == null && result._meta != null) {
    const meta = object(result._meta).antigravity;
    if (meta != null) value = object(meta).turnUsage;
  }
  if (value == null) return null;
  const usage = object(value);
  function count(key: string) {
    const n = usage[key];
    if (n == null) return null;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('Invalid ACP count.');
    return n;
  }
  return {
    inputTokens: count('inputTokens'), outputTokens: count('outputTokens'), totalTokens: count('totalTokens'),
    cacheReadTokens: count('cachedReadTokens'), cacheWriteTokens: count('cachedWriteTokens'),
  };
}

const selections = { mode: 'default', model: 'gemini-4-neon', thought_level: 'low' } as const;

function confirm(options: unknown) {
  for (const [id, value] of Object.entries(selections)) {
    const item = select(options, 'id', id);
    select(item.options, 'value', value);
    if (item.currentValue !== value) throw new Error('ACP selection changed.');
  }
}

export class AntigravityCleanupFailure extends CoreError {
  constructor() { super('Antigravity cleanup failed.'); }
}

// A blocked iterator can outlive even a supervisor that reports success.
// The caller must quarantine this assignment if teardown cannot be verified.
export async function boundedCleanup<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AntigravityCleanupFailure()), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

type Failure = 'cancelled' | 'timeout' | 'initialize' | 'session' | 'selection' | 'prompt' | 'permission' | 'terminal';
export class AntigravityTurnFailure extends CoreError {
  readonly kind: Failure;
  constructor(kind: Failure) {
    super(kind === 'cancelled' ? 'Antigravity turn cancelled.' : 'Antigravity turn unavailable.');
    this.kind = kind;
  }
}

/** One session, one prompt. There is deliberately no retry or append path. */
export async function runAntigravityTurn(turn: AcpTurn): Promise<WholeTurnAnswer> {
  const { channel, read, message } = turn;
  const deadline = AbortSignal.timeout(120_000);
  const signal = AbortSignal.any([turn.signal, deadline]);
  let phase: Failure = 'initialize';
  const incoming = frames(channel.stdout);
  let sessionId: string | undefined;
  let sequence = 0;
  let prompting = false;
  let answer = '';
  let toolId: string | undefined;
  let authorized = false;
  const cancelled = Promise.withResolvers<never>();
  let grace: ReturnType<typeof setTimeout> | undefined;

  function write(frame: Data) {
    channel.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  function cancel() {
    read?.revoke();
    const end = () => cancelled.reject(new Error('ACP turn cancelled.'));
    if (prompting && sessionId) {
      try {
        write({ method: 'session/cancel', params: { sessionId } });
        // Give the agent time to end the outstanding prompt before EOF.
        // Tool access is already revoked. Never accept an answer during Stop.
        grace = setTimeout(end, ACP_CANCEL_MS);
        return;
      } catch { /* still close if the process already exited */ }
    }
    end();
  }

  async function allowed() {
    signal.throwIfAborted();
    if (await turn.authorize() !== true) throw new Error('ACP authority unavailable.');
    signal.throwIfAborted();
  }

  function update(value: unknown) {
    const event = object(value);
    switch (event.sessionUpdate) {
      case 'config_option_update':
        confirm(event.configOptions);
        break;
      case 'current_mode_update':
        if (event.currentModeId !== selections.mode) throw new Error('ACP mode changed.');
        break;
      case 'agent_message_chunk': {
        const content = object(event.content);
        if (content.type !== 'text' || typeof content.text !== 'string') throw new Error('Unsupported ACP output.');
        if (!read || (!toolId && read.released())) answer += content.text;
        if (answer.length > 16_384) throw new Error('ACP answer too large.');
        break;
      }
      case 'tool_call':
        if (!read?.ready() || toolId || typeof event.toolCallId !== 'string' || !event.toolCallId) {
          throw new Error('Unexpected ACP tool.');
        }
        // A decision to read makes all preceding text a draft. Only the
        // answer following the last completed read can reach host review.
        answer = '';
        toolId = event.toolCallId;
        break;
      case 'tool_call_update':
        if (!toolId || event.toolCallId !== toolId || event.status === 'failed') {
          throw new Error('Invalid ACP tool lifecycle.');
        }
        if (event.status === 'completed') {
          if (!authorized || !read?.complete(toolId)) throw new Error('Unverified read.');
          toolId = undefined;
          authorized = false;
        }
        break;
      // Thought, progress, usage estimates and tool contents are never answers.
    }
  }

  async function request(method: string, params: Data): Promise<Data> {
    signal.throwIfAborted();
    const id = ++sequence;
    write({ id, method, params });
    for (;;) {
      const { done, value } = await incoming.next();
      if (signal.aborted && prompting && !done && 'method' in value && !('id' in value)) continue;
      signal.throwIfAborted();
      if (done) throw new Error('ACP session ended.');
      if (!('method' in value)) {
        if (value.id !== id || 'error' in value) throw new Error('ACP request failed.');
        return object(value.result);
      }
      if ('result' in value || 'error' in value) throw new Error('Invalid ACP envelope.');
      if ('id' in value) {
        if (value.method !== 'session/request_permission' ||
            !(typeof value.id === 'string' && value.id.length <= 128 || Number.isSafeInteger(value.id))) {
          throw new Error('Unsupported ACP request.');
        }
        phase = 'permission';
        const p = object(value.params);
        let optionId: string | undefined;
        if (read && sessionId && p.sessionId === sessionId && prompting && toolId && !authorized) {
          await allowed();
          optionId = read.permission(p, toolId);
        }
        const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
        write({ id: value.id, result: { outcome } });
        if (!optionId) throw new Error('ACP permission refused.');
        authorized = true;
        phase = 'prompt';
      } else if (value.method === 'session/update') {
        const p = object(value.params);
        if (!sessionId || p.sessionId !== sessionId) throw new Error('Wrong ACP session.');
        if (prompting) update(p.update);
      }
    }
  }

  async function run(): Promise<WholeTurnAnswer> {
    if (!message.trim() || message.length > 64_000) throw new Error('Invalid ACP prompt.');
    await allowed();
    const init = await request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'chickpea', version: '1' },
    });
    const agent = object(init.agentInfo);
    const capabilities = object(init.agentCapabilities);
    select(init.authMethods, 'id', 'oauth-personal');
    if (init.protocolVersion !== 1 || agent.name !== 'Antigravity ACP Server' || agent.version !== '1.6.4' ||
        object(capabilities.mcpCapabilities).http !== true) throw new Error('Unsupported ACP agent.');
    await allowed();
    phase = 'session';
    const session = await request('session/new', { cwd: '/opt/empty', mcpServers: read ? [read.server] : [] });
    const tier = object(object(object(session._meta).antigravity).tier).name;
    if (tier !== 'Google AI Pro' && tier !== 'Google AI Ultra') throw new Error('Unsupported plan.');
    if (typeof session.sessionId !== 'string' || !session.sessionId || session.sessionId.length > 256) {
      throw new Error('Invalid ACP session.');
    }
    sessionId = session.sessionId;
    phase = 'selection';
    let options = session.configOptions;
    for (const [configId, value] of Object.entries(selections)) {
      const item = select(options, 'id', configId);
      select(item.options, 'value', value);
      if (item.currentValue !== value) {
        options = (await request('session/set_config_option', { sessionId, configId, value })).configOptions;
      }
    }
    confirm(options);
    await allowed();
    phase = 'prompt';
    prompting = true;
    const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: message }] });
    phase = 'terminal';
    prompting = false;
    if (result.stopReason !== 'end_turn' || !answer.trim() || toolId) throw new Error('Incomplete ACP turn.');
    await allowed();
    if (read && !await read.verifyReply(answer.trim())) throw new Error('Unverified reply.');
    signal.throwIfAborted();
    // The selected session model is not a backend model receipt.
    return { text: answer.trim(), returnedModel: null, usage: usageOf(result) };
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    return await Promise.race([run(), cancelled.promise]);
  } catch {
    // Do not forward vendor messages, parser errors, frame excerpts or abort reasons.
    throw new AntigravityTurnFailure(deadline.aborted ? 'timeout' : turn.signal.aborted ? 'cancelled' : phase);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(grace);
    read?.revoke();
    // A cancellation may race the next stdout frame. Leaving the iterator
    // paused there can keep the child's close event pending after it exits.
    // Release a paused reader here. An outstanding next() needs the
    // supervisor to end the stream, so close both sides concurrently.
    const cleanup = await boundedCleanup(Promise.allSettled([
      incoming.return(undefined),
      Promise.resolve().then(() => channel.close()),
      read?.close(),
    ]), ACP_CLOSE_MS);
    if (cleanup.some(step => step.status === 'rejected')) throw new AntigravityCleanupFailure();
  }
}
