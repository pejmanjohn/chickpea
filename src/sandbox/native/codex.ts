import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as v from 'valibot';

import type { PrivateTurn } from '../../agents/native-practice.ts';
import type { CompletedSlackTool } from '../../agents/slack-harness.ts';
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
const toolCall = v.object({
  threadId: v.string(), turnId: v.string(), callId: v.pipe(v.string(), v.nonEmpty()),
  namespace: v.optional(v.null()), tool: v.string(), arguments: v.record(v.string(), v.unknown()),
});

type Launch = Parameters<NativeWorkerHost['launch']>[0];

/** The host supplies a dedicated, isolated stdio app-server with its model endpoint already bound. */
export function startCodexTurn(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  coding: Launch,
): Promise<NativeTurn> {
  return start(child, cwd, { coding });
}

export async function executeCodexPracticeTurn(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  turn: PrivateTurn,
  completed?: readonly CompletedSlackTool[],
): Promise<string> {
  const run = await start(child, cwd, { practice: turn }, completed);
  const outcome = await run.outcome;
  if (outcome.state !== 'completed') throw new Error('Codex practice turn did not complete.');
  return outcome.text;
}

async function start(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  { coding, practice }: { coding: Launch; practice?: never } | { practice: PrivateTurn; coding?: never },
  completed?: readonly CompletedSlackTool[],
): Promise<NativeTurn> {
  const { model, effort } = coding ? coding.binding.codingModel : practice;
  const message = coding ? coding.message : practice.message;
  const result = Promise.withResolvers<NativeOutcome>();
  const requests = new Map<number, { method: string; pending: PromiseWithResolvers<void> }>();
  let nextId = 0;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let usage: ChickpeaResponseMetadata['usage'] | undefined;
  let text: string | undefined;
  let answerId: string | undefined;
  let closed = false;
  const seenCalls = new Set<string>();
  const inFlight = new Set<string | number>();

  function close(outcome: NativeOutcome) {
    if (closed) return;
    closed = true;
    practice?.signal.removeEventListener('abort', lost);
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

  function readTool(id: string | number, params: unknown) {
    const call = v.parse(toolCall, params);
    const read = practice?.reads.find(({ name }) => name === call.tool);
    if (!read || text !== undefined || call.threadId !== threadId || call.turnId !== turnId ||
        seenCalls.has(call.callId) || inFlight.has(id)) return lost();
    seenCalls.add(call.callId);
    inFlight.add(id);
    void read.call(call.arguments, call.callId).then((answer) => {
      if (closed) return;
      inFlight.delete(id);
      const result = { success: true, contentItems: [{ type: 'inputText', text: answer }] };
      child.stdin.write(JSON.stringify({ id, result }) + '\n');
    }).catch(lost);
  }

  function receive(line: string) {
    const msg = v.parse(envelope, JSON.parse(line));
    if (msg.id !== undefined) {
      if (msg.method !== undefined) {
        if (practice && msg.method === 'item/tool/call') return readTool(msg.id, msg.params);
        return lost();
      }
      if (typeof msg.id !== 'number') return lost();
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
      if (turn.status !== 'completed' || !text || inFlight.size) return lost();
      return close({ state: 'completed', text, ...(usage ? { reportedUsage: usage } : {}) });
    }
    if (!turnId || p.turnId !== turnId) return;
    if (msg.method === 'item/agentMessage/delta' && answerId && p.itemId === answerId && typeof p.delta === 'string') {
      practice?.onAnswerDelta?.(p.delta);
      return;
    }
    if (msg.method === 'thread/tokenUsage/updated') {
      const tokenUsage = v.parse(v.object({ total: v.unknown() }), p.tokenUsage);
      usage = codexUsage(tokenUsage.total);
    }
    if (msg.method !== 'item/started' && msg.method !== 'item/completed') return;
    const item = v.parse(itemShape, p.item);
    if (practice && !['userMessage', 'agentMessage', 'reasoning', 'dynamicToolCall'].includes(item.type)) return lost();
    if (msg.method === 'item/started') {
      if (practice && item.type === 'agentMessage' && item.phase === 'final_answer') {
        const parsed = v.safeParse(identity, p.item);
        answerId = parsed.success ? parsed.output.id : undefined;
      }
      if (item.type === 'commandExecution') coding?.progress('bash');
      if (item.type === 'fileChange') coding?.progress('edit');
    } else if (item.type === 'agentMessage' && (practice ? item.phase === 'final_answer' : item.phase !== 'commentary')) {
      answerId = undefined;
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
    practice?.signal.throwIfAborted();
    practice?.signal.addEventListener('abort', lost, { once: true });
    const route = coding?.binding.codingModel;
    if (!/^openai\/[a-zA-Z0-9._-]+$/.test(model) || (route && (route.runtimeModel !== model || route.runtimeModelRoute))) {
      throw new Error('Unsupported Codex model route.');
    }
    await request('initialize', {
      clientInfo: { name: 'chickpea', version: '1' },
      ...(practice ? { capabilities: { experimentalApi: true } } : {}),
    });
    child.stdin.write('{"method":"initialized"}\n');
    await request('thread/start', {
      model: model.slice('openai/'.length), cwd, ephemeral: true,
      ...(practice ? {
        baseInstructions: practice.instructions, approvalPolicy: 'never', sandbox: 'read-only', environments: [],
        config: {
          web_search: 'disabled', project_doc_max_bytes: 0,
          ...(practice.exactReadHistory ? { tool_output_token_limit: 32_000 } : {}),
          features: {
            shell_tool: false, multi_agent: false, apps: false, goals: false, view_image: false,
            image_generation: false, plugins: false, in_app_chat: false,
          },
        },
        dynamicTools: practice.reads.map(({ name, description, inputSchema }) => ({
          type: 'function', name, description, inputSchema, deferLoading: false,
        })),
      } : {}),
    });
    if (completed?.length) {
      await request('thread/inject_items', { threadId, items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] },
        ...completed.flatMap(({ name, callId, args, output }) => [
          { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) },
          { type: 'function_call_output', call_id: callId, output },
        ]),
      ] });
    }
    const prompt = completed?.length ? 'Continue the same Slack request using the completed tool results above.' : message;
    await request('turn/start', { threadId, input: input(prompt), effort: effort ?? 'medium' });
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
