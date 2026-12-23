import * as v from 'valibot';

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const providerReceipt = v.object({
  id: v.pipe(v.string(), v.regex(/^resp_[a-zA-Z0-9_-]{1,200}$/)),
  status: v.picklist(['completed', 'incomplete']),
  model: v.string(),
  usage: v.object({
    input_tokens: count, output_tokens: count, total_tokens: count,
    input_tokens_details: v.optional(v.object({ cached_tokens: count })),
    output_tokens_details: v.optional(v.object({ reasoning_tokens: count })),
  }),
});

export type ProviderReceipt = v.InferOutput<typeof providerReceipt>;
const completion = v.object({
  id: providerReceipt.entries.id, model: v.string(), status: v.literal('completed'), output: v.array(v.unknown()),
});
type Failure = 'truncated' | 'invalid' | 'stalled' | 'oversize' | 'interrupted';
export type StreamEnd = ProviderReceipt | Failure;

function validated(raw: unknown, type: string): ProviderReceipt | undefined {
  const parsed = v.safeParse(providerReceipt, raw);
  if (!parsed.success || 'response.' + parsed.output.status !== type) return;
  const { input_tokens, output_tokens, total_tokens, input_tokens_details, output_tokens_details } = parsed.output.usage;
  if (input_tokens + output_tokens !== total_tokens || (input_tokens_details?.cached_tokens ?? 0) > input_tokens ||
      (output_tokens_details?.reasoning_tokens ?? 0) > output_tokens) return;
  return parsed.output;
}

const MAX_BYTES = 1024 * 1024;
const MAX_EVENTS = 4096;
const DRAIN_MS = 5000;

type Relay = {
  deadline: number;
  idleMs: number;
  removed?: AbortSignal;
  finish(end: StreamEnd, completed?: v.InferOutput<typeof completion>): void;
  waitUntil(work: Promise<void>): void;
};

export function practiceResponseStream(source: ReadableStream<Uint8Array>, relay: Relay) {
  const reader = source.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const encoder = new TextEncoder();
  let downstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: Failure | undefined;
  let idleUntil = Date.now() + relay.idleMs;
  let deadline = relay.deadline;
  let pending = '';
  let tail = '';
  let bytes = 0;
  let events = 0;
  let receipt: ProviderReceipt | undefined;
  let terminal = false;
  let hold = false;
  let completed: v.InferOutput<typeof completion> | undefined;
  let invalid = false;

  function stop(reason: Failure) {
    if (failure) return;
    failure = reason;
    void reader.cancel().catch(() => undefined);
  }

  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => stop('stalled'), Math.max(0, Math.min(deadline, idleUntil) - Date.now()));
  }

  function drain() {
    if (!downstream) return;
    downstream = undefined;
    deadline = Math.min(deadline, Date.now() + DRAIN_MS);
    arm();
  }

  function removed() {
    downstream?.close();
    drain();
  }

  function frame(wire: string) {
    if (++events > MAX_EVENTS) return stop('oversize');
    const text = events === 1 ? wire.replace(/^\uFEFF/, '') : wire;
    const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5)).join('\n');
    if (data === '[DONE]') {
      if (!terminal) invalid = true;
    } else if (data) {
      try {
        const event = JSON.parse(data);
        if (terminal || typeof event.type !== 'string') invalid = true;
        if (event.item?.type === 'function_call') hold = true;
        if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          terminal = true;
          receipt = validated(event.response, event.type);
          if (event.type === 'response.completed') {
            const parsed = v.safeParse(completion, event.response);
            if (parsed.success) completed = parsed.output;
          }
        }
        if (event.type === 'response.failed' || event.type === 'error') invalid = true;
      } catch {
        invalid = true;
      }
    }
    if (hold || terminal) tail += wire;
    else downstream?.enqueue(encoder.encode(wire));
  }

  async function pump() {
    try {
      arm();
      while (!failure) {
        const { value, done } = await reader.read();
        if (Date.now() >= Math.min(deadline, idleUntil)) stop('stalled');
        if (done || failure) break;
        if (!value.byteLength) continue;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) {
          stop('oversize');
          break;
        }
        idleUntil = Date.now() + relay.idleMs;
        arm();
        const boundary = /\r?\n\r?\n/g;
        boundary.lastIndex = Math.max(0, pending.length - 3);
        pending += decoder.decode(value, { stream: true });
        let start = 0;
        for (let match = boundary.exec(pending); match && !failure; match = boundary.exec(pending)) {
          frame(pending.slice(start, boundary.lastIndex));
          start = boundary.lastIndex;
        }
        pending = pending.slice(start);
      }
      if (!failure) pending += decoder.decode();
    } catch {
      stop(Date.now() >= Math.min(deadline, idleUntil) ? 'stalled' : 'interrupted');
    } finally {
      clearTimeout(timer);
      relay.removed?.removeEventListener('abort', removed);
    }
    const broken = failure ?? (invalid ? 'invalid' : pending.trim() || !terminal ? 'truncated' : undefined);
    relay.finish(broken ?? receipt ?? 'invalid', broken ? undefined : completed);
    if (failure) downstream?.error(new Error('Practice stream ' + failure));
    else {
      if ((tail || pending) && !(hold && (broken || !receipt))) downstream?.enqueue(encoder.encode(tail + pending));
      downstream?.close();
    }
    downstream = undefined;
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      downstream = controller;
      if (relay.removed?.aborted) removed();
      else relay.removed?.addEventListener('abort', removed, { once: true });
      relay.waitUntil(pump());
    },
    cancel: drain,
  });
}
