import type { AssistantMessageEvent, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { boundCurrentRequestConversation } from '../memory/tool-policy.ts';
import { answerReleasePoint, releaseCheckDue } from './answer-release.ts';
import type { AnswerReleaseSetting } from './answer-release-setting.ts';
import { answerBatchClock } from './presentation-tool-policy.ts';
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

// Enqueuing even a little early arms a full second from that enqueue.
export function firstBatchDeadline(text: string, hold: number | undefined, limit: number, lastEnd?: number) {
  if (text.length >= 4096 || new TextEncoder().encode(text).length >= 4096) return 0;
  if (hold === undefined) return /[ \r\n]/.test(text) && streamableSlackMarkdownPrefix(text) ? 0 : limit;
  // The relay will see this entire batch as its first delta.
  if (!releaseCheckDue({ text, nextCheckAt: 0 }, text, hold) || answerReleasePoint(text, hold) === undefined) return limit;
  return lastEnd === undefined ? 0 : Math.min(limit, lastEnd + 1000);
}

type Delta = Extract<AssistantMessageEvent, { type: 'text_delta' }>;
type BatchMode = 'host' | 'declared' | false | AnswerReleaseSetting;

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
  const clock = answerBatchClock();
  let held: Delta[] = [];
  let text = '';
  let mode: BatchMode | undefined;
  let hold: number | undefined;
  let toolCalled = false;
  let limit = 0;
  let deadline: number | undefined;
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
  function flush(interrupted = false) {
    clearTimeout(timer);
    const last = held.at(-1);
    if (last) {
      if (!interrupted && !signal?.aborted) push({ ...last, delta: text });
      // The declared path keeps the provider's original interruption history.
      // Never promote a held host fragment into a speculative answer.
      else if (mode === 'declared') replay();
    }
    held = [];
    text = '';
    mode = false;
  }
  // The first call reuses the instant that set the limit: a second clock read
  // can land a millisecond later and shorten the whole wait by one.
  function schedule(now = Date.now()) {
    const next = firstBatchDeadline(text, hold, limit, clock?.lastEnd);
    const delay = next - now;
    if (delay <= 0) return flush();
    if (next === deadline) return;
    clearTimeout(timer);
    deadline = next;
    timer = setTimeout(timedFlush, delay);
  }
  function timedFlush() {
    // A queued reasoning block may have committed after we set the timer.
    try {
      if (deadline === limit) flush();
      else {
        deadline = undefined;
        schedule();
      }
    } catch (error) { recover(error); }
  }

  try {
    for await (const event of source) {
      if (failed) return;
      try {
        if (event.type === 'toolcall_start' || event.type === 'toolcall_delta' || event.type === 'toolcall_end') toolCalled = true;
        if (held.length && (event.type !== 'text_delta' || event.contentIndex !== held[0]!.contentIndex)) {
          flush(event.type === 'error');
        }
        if (mode === false || event.type !== 'text_delta' || (!event.delta && !held.length)) {
          push(event);
          if (clock && (event.type === 'thinking_end' || event.type === 'text_end') && event.content) clock.lastEnd = Date.now();
          continue;
        }
        held.push(event);
        mode ??= modeForStep();
        if (!mode) replay();
        else if (signal?.aborted) flush(true);
        else {
          let now: number | undefined;
          if (!timer) {
            if (clock && !toolCalled && typeof mode === 'object') hold = firstBatchHold(mode);
            now = Date.now();
            limit = now + firstBatchWait(hold);
          }
          text += event.delta;
          schedule(now);
        }
      } catch (error) {
        recover(error, event);
      }
    }
    if (failed) return;
    const result = await source.result();
    try { flush(result.stopReason === 'error' || result.stopReason === 'aborted'); }
    catch (error) { recover(error); }
    if (!failed) target.end(result);
  } finally {
    clearTimeout(timer);
  }
}
