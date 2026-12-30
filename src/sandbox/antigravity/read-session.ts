import { randomUUID } from 'node:crypto';
import { sha256HexNode } from '../../security/digest.ts';
import * as v from 'valibot';

import { checkedRead, MAX_READS, type ApprovedReadCatalog, type ReviewReply } from './read-catalog.ts';
import { readListing } from './read-listing.ts';

const name = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const text = v.pipe(v.string(), v.maxLength(16_384), v.check(value => !!value.trim()));
// Keep every property of the JSON object for the tool's own validation.
// A record parser can turn arrays into objects or omit some field names.
const data = v.custom<Record<string, unknown>>(value =>
  value !== null && typeof value === 'object' && !Array.isArray(value));
const binding = { version: v.literal(1), id: v.pipe(v.string(), v.uuid()) };
const header = { ...binding, sequence: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(MAX_READS + 1)) };
const description = v.pipe(v.strictObject({
  ...binding, context: v.boolean(), contextOnly: v.exactOptional(v.literal(true)),
  tools: v.pipe(v.array(v.strictObject({
    name, description: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)), inputSchema: data,
  })), v.maxLength(128)),
}), v.check(value => value.tools.length > 0
  ? value.contextOnly === undefined
  : value.contextOnly === true && value.context));
const request = v.variant('kind', [
  v.strictObject({ ...header, kind: v.literal('read'), callId: name, name, args: data }),
  v.strictObject({ ...header, kind: v.literal('review'), text }),
]);
const readResult = v.strictObject({
  ...header, kind: v.literal('result'), output: text, next: v.picklist(['read', 'reply', 'either']),
});
const reviewed = v.strictObject({ ...header, kind: v.literal('reviewed') });
type Access = { signal: AbortSignal; authorize(): Promise<boolean> };
type Exchange = (request: unknown, signal: AbortSignal) => Promise<unknown>;

function unavailable(): never {
  throw new Error('Read session unavailable.');
}

// Messages here are plain JSON on a dedicated transport per execution.
// Its owner must enforce the byte limit before decoding and close both ends
// on disconnect. A lost operation has no retry or fresh-session fallback.
function parse<S extends v.GenericSchema>(schema: S, value: unknown, bytes = 131_072): v.InferOutput<S> {
  try {
    const json = JSON.stringify(value);
    if (json && Buffer.byteLength(json) <= bytes) {
      const result = v.safeParse(schema, JSON.parse(json));
      if (result.success) return result.output;
    }
  } catch { /* Do not expose transport or parsing details. */ }
  return unavailable();
}

/** Validate the exact descriptor and the listing the guest will mount.
 * No authorization, timers or operations start during preparation. */
export function checkReadCatalog(catalog: ApprovedReadCatalog) {
  const { tools, contextOnly, reviewWithoutRead, prepare } = catalog;
  if (typeof prepare !== 'function' || (reviewWithoutRead !== undefined && typeof reviewWithoutRead !== 'function') ||
      !Array.isArray(tools) || tools.length > 128 || (tools.length ? contextOnly !== undefined : contextOnly !== true)) {
    return unavailable();
  }
  const descriptor = parse(description, {
    version: 1, id: randomUUID(), tools, context: reviewWithoutRead !== undefined,
    ...(contextOnly && { contextOnly }),
  }, 524_288);
  if (descriptor.tools.length !== tools.length) return unavailable();
  if (!descriptor.contextOnly) {
    try { readListing(descriptor.tools); } catch { return unavailable(); }
  }
  return { descriptor, prepare: prepare.bind(catalog), reviewWithoutRead };
}

/** Identity of the checked guest declarations in order. Each connection
 * creates its own session ID, independent of this catalog digest. */
export function readDescriptorDigest(descriptor: ReturnType<typeof checkReadCatalog>['descriptor']) {
  const { version, tools, context, contextOnly } = descriptor;
  return sha256HexNode(JSON.stringify(['workspace-read-catalog', version, tools, context, contextOnly === true]));
}

/** Keep a private snapshot for a single assignment. Only start the session
 * lifetime once the host actually grants the launch. */
export function prepareReadSession(catalog: ApprovedReadCatalog) {
  const checked = checkReadCatalog(catalog);
  let opened = false;
  const open = (access: Access) => {
    if (opened || access.signal.aborted) return unavailable();
    opened = true;
    return openReadSession(checked, access);
  };
  return Object.freeze(Object.assign(open, { sessionId: checked.descriptor.id }));
}

export function createReadSession(catalog: ApprovedReadCatalog, access: Access) {
  return prepareReadSession(catalog)(access);
}

/** Chickpea keeps the trusted catalog, permission checks and answer review.
 * Only the descriptor and exchange messages belong on the runner connection.
 * Check approved against the actual observed answer before settlement. */
function openReadSession(catalog: ReturnType<typeof checkReadCatalog>, access: Access) {
  const { descriptor } = catalog;
  const { id } = descriptor;
  const names = new Set(descriptor.tools.map(tool => tool.name));
  const calls = new Set<string>();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, access.signal, AbortSignal.timeout(120_000)]);
  let review: ReviewReply | string | undefined = catalog.reviewWithoutRead;
  let replyOnly = false;
  let accepted: string | undefined;
  let busy = false;

  function close() {
    review = undefined;
    accepted = undefined;
    stop.abort();
  }

  async function check() {
    if (signal.aborted || await access.authorize() !== true || signal.aborted) unavailable();
  }

  async function exchange(message: unknown) {
    if (busy || accepted !== undefined || signal.aborted) {
      close();
      return unavailable();
    }
    busy = true;
    try {
      const value = parse(request, message);
      if (value.id !== id || value.sequence !== calls.size + 1) return unavailable();
      const address = { version: 1, id, sequence: value.sequence } as const;
      await check();
      if (value.kind === 'review') {
        const decision = typeof review === 'function' ? await review(value.text, signal) : value.text === review;
        if (decision !== true) return unavailable();
        await check();
        accepted = value.text;
        return { ...address, kind: 'reviewed' } as const;
      }

      if (replyOnly || calls.size >= MAX_READS || calls.has(value.callId) || !names.has(value.name) ||
          Buffer.byteLength(JSON.stringify(value.args)) > 32_768) return unavailable();
      review = undefined;
      calls.add(value.callId);
      const remainingAfter = MAX_READS - calls.size;
      const execute = catalog.prepare(value.name, value.args, { callId: value.callId, remainingAfter });
      if (!execute || signal.aborted) return unavailable();
      const result = checkedRead(await execute(signal), remainingAfter);
      if (!result) return unavailable();
      const { output, next, approval } = result;
      review = approval;
      replyOnly = next === 'reply';
      await check();
      return { ...address, kind: 'result', output, next } as const;
    } catch {
      close();
      return unavailable();
    } finally {
      busy = false;
    }
  }

  return {
    descriptor, exchange, close,
    approved(value: string) { return !signal.aborted && accepted !== undefined && accepted === value; },
  };
}

/** One runner-side mirror. Only the matching ACP permission and MCP call
 * can invoke the prepared read. All decisions remain with the owner. */
export function sessionCatalog(raw: unknown, exchange: Exchange): ApprovedReadCatalog {
  const { id, tools, context, contextOnly } = parse(description, raw, 524_288);
  const names = new Set(tools.map(tool => tool.name));
  if (names.size !== tools.length) return unavailable();
  const calls = new Set<string>();
  let state: 'read' | 'reply' | 'either' | 'closed' = context ? 'either' : 'read';

  function reviewer(sequence: number): ReviewReply {
    return async (answer, signal) => {
      if (state !== 'either' && state !== 'reply' || sequence !== calls.size + 1 || signal.aborted) return false;
      state = 'closed';
      const value = await exchange({ version: 1, id, sequence, kind: 'review', text: answer }, signal);
      const reply = parse(reviewed, value);
      return !signal.aborted && reply.id === id && reply.sequence === sequence;
    };
  }

  return {
    tools,
    ...(contextOnly && { contextOnly }),
    ...(context && { reviewWithoutRead: reviewer(1) }),
    prepare(name, args, { callId, remainingAfter }) {
      if (state !== 'read' && state !== 'either' || !names.has(name) || calls.has(callId) ||
          calls.size >= MAX_READS || remainingAfter !== MAX_READS - calls.size - 1) return;
      state = 'closed';
      calls.add(callId);
      const sequence = calls.size;
      const command = parse(request, { version: 1, id, sequence, kind: 'read', name, args, callId });
      let available = true;
      return async signal => {
        if (!available || signal.aborted) return unavailable();
        available = false;
        const result = parse(readResult, await exchange(command, signal));
        if (signal.aborted || result.id !== id || result.sequence !== sequence ||
            remainingAfter === 0 && result.next !== 'reply') return unavailable();
        state = result.next;
        return state === 'read' ? { output: result.output, more: true }
          : { output: result.output, reviewReply: reviewer(sequence + 1), ...(state === 'reply' && { replyOnly: true }) };
      };
    },
  };
}
