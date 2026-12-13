import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as v from 'valibot';

import type { ChickpeaResponseMetadata } from '../../usage/response-metadata.ts';
import type { NativeOutcome, NativeTurn, NativeWorkerHost } from '../native-coding-worker.ts';

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const totals = v.object({
  inputTokens: count, cachedInputTokens: count, outputTokens: count, totalTokens: count,
  cacheWriteInputTokens: v.optional(count, 0),
});

export function codexUsage(value: unknown): ChickpeaResponseMetadata['usage'] | undefined {
  const parsed = v.safeParse(totals, value);
  if (!parsed.success) return undefined;
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens, cacheWriteInputTokens } = parsed.output;
  // Responses includes cached input in its input count. Chickpea counts it separately.
  if (inputTokens < cachedInputTokens || totalTokens !== inputTokens + outputTokens || cacheWriteInputTokens) return undefined;
  return { input: inputTokens - cachedInputTokens, output: outputTokens, cacheRead: cachedInputTokens, cacheWrite: 0, totalTokens };
}

const envelope = v.object({
  id: v.optional(v.union([v.number(), v.string()])),
  method: v.optional(v.string()),
  params: v.optional(v.record(v.string(), v.unknown())),
  result: v.optional(v.unknown()),
  error: v.optional(v.unknown()),
});
const identity = v.object({ id: v.pipe(v.string(), v.nonEmpty()) });
const itemShape = v.object({
  type: v.string(), text: v.optional(v.string()), phase: v.nullish(v.string()),
});

type Launch = Parameters<NativeWorkerHost['launch']>[0];

/** The host supplies a dedicated, isolated stdio app-server with its model endpoint already bound. */
export async function startCodexTurn(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  { binding, message, progress }: Launch,
): Promise<NativeTurn> {
  const { model, runtimeModel, effort } = binding.codingModel;
  const result = Promise.withResolvers<NativeOutcome>();
  const requests = new Map<number, { method: string; pending: PromiseWithResolvers<void> }>();
  let nextId = 0;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let usage: ChickpeaResponseMetadata['usage'] | undefined;
  let text: string | undefined;
  let closed = false;

  function close(outcome: NativeOutcome) {
    if (closed) return;
    closed = true;
    result.resolve(outcome);
    for (const { pending } of requests.values()) pending.reject(new Error('Codex connection closed.'));
    requests.clear();
    child.stdin.end();
  }

  function lost() {
    close({ state: 'unknown' });
  }

  function request(method: string, params: object) {
    if (closed) throw new Error('Codex unavailable.');
    const id = ++nextId;
    const pending = Promise.withResolvers<void>();
    requests.set(id, { method, pending });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const timer = setTimeout(lost, 15_000);
    return pending.promise.finally(() => clearTimeout(timer));
  }

  function receive(line: string) {
    const msg = v.parse(envelope, JSON.parse(line));
    if (msg.id !== undefined) {
      // This adapter grants no server-initiated actions or permissions.
      if (msg.method || typeof msg.id !== 'number') return lost();
      const call = requests.get(msg.id);
      if (!call) return;
      if (msg.error) {
        call.pending.reject(new Error('Codex rejected the request.'));
      } else {
        // readline may emit the next notification before an awaiting caller resumes.
        if (call.method === 'thread/start') threadId = v.parse(v.object({ thread: identity }), msg.result).thread.id;
        if (call.method === 'turn/start') turnId = v.parse(v.object({ turn: identity }), msg.result).turn.id;
        call.pending.resolve();
      }
      requests.delete(msg.id);
      return;
    }

    const p = msg.params;
    if (!p || !threadId || p.threadId !== threadId) return;
    if (msg.method === 'turn/completed') {
      const turn = v.parse(v.object({ id: v.string(), status: v.string() }), p.turn);
      if (turn.id !== turnId) return;
      if (turn.status === 'interrupted') return close({ state: 'interrupted' });
      if (turn.status === 'failed') return close({ state: 'failed' });
      if (turn.status !== 'completed' || !text) return lost();
      return close({ state: 'completed', text, ...(usage ? { reportedUsage: usage } : {}) });
    }
    if (!turnId || p.turnId !== turnId) return;
    if (msg.method === 'thread/tokenUsage/updated') {
      const tokenUsage = v.parse(v.object({ total: v.unknown() }), p.tokenUsage);
      usage = codexUsage(tokenUsage.total);
    }
    if (msg.method !== 'item/started' && msg.method !== 'item/completed') return;
    const item = v.parse(itemShape, p.item);
    if (msg.method === 'item/started') {
      if (item.type === 'commandExecution') progress('bash');
      if (item.type === 'fileChange') progress('edit');
    } else if (item.type === 'agentMessage' && item.phase !== 'commentary') {
      text = item.text;
    }
  }

  child.stderr.resume();
  child.on('error', lost);
  child.stdin.on('error', lost);
  const lines = createInterface({ input: child.stdout });
  lines.on('close', lost);
  lines.on('error', lost);
  lines.on('line', (line) => {
    if (closed) return;
    try { receive(line); } catch { lost(); }
  });

  const input = (text: string) => [{ type: 'text', text }];
  try {
    if (!/^openai\/[a-zA-Z0-9._-]+$/.test(model) || runtimeModel !== model || binding.codingModel.runtimeModelRoute) {
      throw new Error('Unsupported Codex model route.');
    }
    await request('initialize', { clientInfo: { name: 'chickpea', version: '1' } });
    child.stdin.write('{"method":"initialized"}\n');
    await request('thread/start', { model: model.slice('openai/'.length), cwd, ephemeral: true });
    await request('turn/start', { threadId, input: input(message), effort: effort ?? 'medium' });
    return {
      outcome: result.promise,
      async steer(guidance) {
        await request('turn/steer', { threadId, expectedTurnId: turnId, input: input(guidance) });
      },
      async interrupt() {
        await request('turn/interrupt', { threadId, turnId });
      },
    };
  } catch (error) {
    lost();
    throw error;
  }
}
