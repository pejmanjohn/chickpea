import type { AssistantMessageEvent, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { boundCurrentRequestConversation } from '../memory/tool-policy.ts';
import { answerReleasePoint, releaseCheckDue } from './answer-release.ts';
import type { AnswerReleaseSetting } from './answer-release-setting.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { streamableSlackMarkdownPrefix } from './message-format.ts';

export function firstBatchHold(host: AnswerReleaseSetting | false | undefined): number | undefined {
  const channel = host && boundCurrentRequestConversation()?.channelId;
  return host && channel && !isWebConversationId(channel) ? host.holdChars : undefined;
}

// Bound uncommitted text even if the provider stalls under open markup.
export function firstBatchWait(hold: number | undefined): number {
  return hold === undefined ? 80 : 1500;
}

export function firstBatchReady(text: string, hold?: number): boolean {
  if (text.length >= 4096 || new TextEncoder().encode(text).length >= 4096) return true;
  if (hold === undefined) return /[ \r\n]/.test(text) && !!streamableSlackMarkdownPrefix(text);
  // The relay will see this entire batch as its first delta.
  return releaseCheckDue({ text, nextCheckAt: 0 }, text, hold) && answerReleasePoint(text, hold) !== undefined;
}

type Delta = Extract<AssistantMessageEvent, { type: 'text_delta' }>;
type BatchMode = 'host' | 'declared' | false | (AnswerReleaseSetting & { stopped(): Promise<boolean> });

/** Only the first contiguous block. A timer flushes even if the provider goes quiet. */
export async function forwardFirstWord(
  source: AssistantMessageEventStream,
  target: AssistantMessageEventStream,
  signal?: AbortSignal,
  modeForStep: () => BatchMode = () => 'host',
  fail: (error: unknown) => void = error => { throw error; },
) {
  // Pi consumes the source queue. Keep original events until a successful
  // flush so an early failure can resume without losing or joining deltas.
  let held: Delta[] = [];
  let text = '';
  let mode: BatchMode | undefined;
  let hold: number | undefined;
  let toolCalled = false;
  let blocked: 'aborted' | 'error' | undefined;
  let pending: Promise<void> | undefined;
  let pushed = false;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function push(event: AssistantMessageEvent) {
    target.push(event);
    pushed = true;
  }
  function replay() {
    for (const event of held) push(event);
    held = [];
  }
  function recover(error: unknown, current?: AssistantMessageEvent) {
    clearTimeout(timer);
    mode = false;
    if (!pushed) {
      try {
        const unbuffered = current && current !== held.at(-1);
        replay();
        if (current && unbuffered) push(current);
        return;
      } catch (retryError) { error = retryError; }
    }
    failed = true;
    fail(error);
  }
  async function flush(interrupted = false) {
    clearTimeout(timer);
    const last = held.at(-1);
    if (last) {
      if (hold !== undefined && typeof mode === 'object') {
        if (!interrupted && !signal?.aborted) {
          try { if (await mode.stopped()) blocked = 'aborted'; }
          catch { blocked = 'error'; }
        }
        if (signal?.aborted) blocked = 'aborted';
      }
      if (!blocked && !interrupted && !signal?.aborted) push({ ...last, delta: text });
      // The default path keeps the provider's original interruption history.
      // Never promote a held host fragment into a speculative answer.
      else if (mode === 'declared') replay();
    }
    held = [];
    text = '';
    mode = false;
  }
  function timedFlush() {
    pending = flush().catch(error => recover(error));
  }

  try {
    for await (const event of source) {
      if (pending) {
        await pending;
        pending = undefined;
      }
      if (failed) return;
      if (blocked) continue;
      try {
        if (event.type === 'toolcall_start' || event.type === 'toolcall_delta' || event.type === 'toolcall_end') toolCalled = true;
        if (held.length && (event.type !== 'text_delta' || event.contentIndex !== held[0]!.contentIndex)) {
          await flush(event.type === 'error');
          if (blocked) continue;
        }
        if (mode === false || event.type !== 'text_delta' || (!event.delta && !held.length)) {
          push(event);
          continue;
        }
        held.push(event);
        if (mode === undefined) {
          mode = modeForStep();
          if (!toolCalled && typeof mode === 'object') hold = firstBatchHold(mode);
        }
        if (!mode) replay();
        else if (signal?.aborted) await flush(true);
        else {
          if (!timer) timer = setTimeout(timedFlush, firstBatchWait(hold));
          text += event.delta;
          if (firstBatchReady(text, hold)) await flush();
        }
      } catch (error) {
        recover(error, event);
      }
    }
    if (pending) await pending;
    if (failed) return;
    const result = await source.result();
    try { await flush(result.stopReason === 'error' || result.stopReason === 'aborted'); }
    catch (error) { recover(error); }
    if (blocked) {
      // Even a provider that beats the abort still owes its terminal usage.
      const error = { ...result, content: [], stopReason: blocked };
      target.push({ type: 'error', reason: blocked, error });
      target.end(error);
    } else if (!failed) target.end(result);
  } finally {
    clearTimeout(timer);
  }
}
