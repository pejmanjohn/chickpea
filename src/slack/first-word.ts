import type { AssistantMessageEvent, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { streamableSlackMarkdownPrefix } from './message-format.ts';

export const FIRST_WORD_MS = 80;

export function firstBatchReady(text: string): boolean {
  return text.length >= 4096 || new TextEncoder().encode(text).length >= 4096 ||
    (/[ \r\n]/.test(text) && !!streamableSlackMarkdownPrefix(text));
}

/** Only the first contiguous block. A timer flushes even if the provider goes quiet. */
export async function forwardFirstWord(
  source: AssistantMessageEventStream,
  target: AssistantMessageEventStream,
  signal?: AbortSignal,
) {
  let held: Extract<AssistantMessageEvent, { type: 'text_delta' }> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  function flush() {
    clearTimeout(timer);
    done = true;
    if (held && !signal?.aborted) target.push(held);
    held = undefined;
  }
  try {
    for await (const event of source) {
      if (held && (event.type === 'error' || signal?.aborted)) {
        clearTimeout(timer);
        held = undefined;
        done = true;
      }
      if (held && (event.type !== 'text_delta' || held.contentIndex !== event.contentIndex)) flush();
      if (event.type === 'text_delta' && signal?.aborted) continue;
      if (!done && event.type === 'text_delta' && (event.delta || held)) {
        if (!held) timer = setTimeout(flush, FIRST_WORD_MS);
        held = { ...event, delta: (held?.delta ?? '') + event.delta };
        if (firstBatchReady(held.delta)) flush();
      } else {
        target.push(event);
      }
    }
    const result = await source.result();
    if (held && result.stopReason !== 'error' && result.stopReason !== 'aborted') flush();
    target.end(result);
  } finally {
    clearTimeout(timer);
  }
}
