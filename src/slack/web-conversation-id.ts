import { Readable } from 'node:stream';

/**
 * A web conversation's channel id: `Dweb_` and 16 lowercase base32
 * characters. Slack ids are uppercase, so none can match.
 */
const WEB_CONVERSATION_ID_INSIDE = /Dweb_[a-z2-7]{16}/;
const WEB_CONVERSATION_ID = new RegExp(`^${WEB_CONVERSATION_ID_INSIDE.source}$`);
const MAX_DEPTH = 32;
/** The top-level Slack arguments Chickpea passes that name a conversation or a person. */
const CONVERSATION_FIELDS = new Set([
  'channel', 'channel_id', 'channel_ids', 'channels',
  'user', 'user_id', 'user_ids', 'users', 'initiator_user_id', 'recipient_user_id',
]);

/**
 * `channel_not_found` when a conversation or person argument is a web id, as
 * Slack answers for a missing one. `web_conversation_reference` when it is
 * elsewhere, such as in text, so no caller reads it as a channel problem.
 */
export type WebConversationRefusal = 'channel_not_found' | 'web_conversation_reference';

export function isWebConversationId(value: unknown): value is string {
  return typeof value === 'string' && WEB_CONVERSATION_ID.test(value);
}

/**
 * Checks every key and value as the gateway encodes them (own enumerable
 * properties) and as the SDK sends them (`JSON.stringify`). Binary data is
 * skipped. Too deep, cyclic, or unencodable arguments are refused.
 */
export function webConversationRefusal(args: unknown): WebConversationRefusal | undefined {
  const fields = isObject(args) ? entriesOf(args) : [];
  if (fields.some(([key, value]) => CONVERSATION_FIELDS.has(key) && carries(value))) return 'channel_not_found';
  return carries(args) ? 'web_conversation_reference' : undefined;
}

function carries(value: unknown): boolean {
  return walks(value, 0) || serializes(value);
}

function walks(value: unknown, depth: number): boolean {
  if (typeof value === 'string') return WEB_CONVERSATION_ID_INSIDE.test(value);
  if (!isObject(value)) return false;
  if (depth >= MAX_DEPTH) return true;
  return entriesOf(value).some(([key, child]) => WEB_CONVERSATION_ID_INSIDE.test(key) || walks(child, depth + 1));
}

function serializes(value: unknown): boolean {
  try {
    const json = JSON.stringify(value, function (this: Record<string, unknown>, key: string, child: unknown) {
      return isBinary(this[key]) ? undefined : child;
    });
    return json !== undefined && WEB_CONVERSATION_ID_INSIDE.test(json);
  } catch {
    return true;
  }
}

function entriesOf(value: object): Array<[string, unknown]> {
  return value instanceof URLSearchParams || value instanceof FormData ? [...value] : Object.entries(value);
}

function isObject(value: unknown): value is object {
  return !!value && typeof value === 'object' && !isBinary(value);
}

function isBinary(value: unknown): boolean {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Blob ||
    value instanceof ReadableStream || value instanceof Readable;
}
