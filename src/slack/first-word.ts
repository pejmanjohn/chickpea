import type { AssistantMessageEvent, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { streamableSlackMarkdownPrefix } from './message-format.ts';

export const FIRST_WORD_MS = 80;

export function firstBatchReady(text: string): boolean {
  return text.length >= 4096 || new TextEncoder().encode(text).length >= 4096 ||
    (/[ \r\n]/.test(text) && !!streamableSlackMarkdownPrefix(text));
}

type Delta = Extract<AssistantMessageEvent, { type: 'text_delta' }>;
type BatchMode = 'host' | 'declared' | false;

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
      // The default path keeps the provider's original interruption history.
      // Never promote a held host fragment into a speculative answer.
      else if (mode === 'declared') replay();
    }
    held = [];
    text = '';
    mode = false;
  }
  function timedFlush() {
    try { flush(); } catch (error) { recover(error); }
  }

  try {
    for await (const event of source) {
      if (failed) return;
      try {
        if (held.length && (event.type !== 'text_delta' || event.contentIndex !== held[0]!.contentIndex)) {
          flush(event.type === 'error');
        }
        if (mode === false || event.type !== 'text_delta' || (!event.delta && !held.length)) {
          push(event);
          continue;
        }
        held.push(event);
        mode ??= modeForStep();
        if (!mode) replay();
        else if (signal?.aborted) flush(true);
        else {
          if (!timer) timer = setTimeout(timedFlush, FIRST_WORD_MS);
          text += event.delta;
          if (firstBatchReady(text)) flush();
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
