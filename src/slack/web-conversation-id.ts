/**
 * A web conversation's channel id: `Dweb_` and 16 lowercase base32
 * characters. Slack ids are uppercase, so none can match.
 */
const WEB_CONVERSATION_ID_INSIDE = /Dweb_[a-z2-7]{16}/;
const WEB_CONVERSATION_ID = new RegExp(`^${WEB_CONVERSATION_ID_INSIDE.source}$`);
const MAX_DEPTH = 32;

export function isWebConversationId(value: unknown): value is string {
  return typeof value === 'string' && WEB_CONVERSATION_ID.test(value);
}

/**
 * True when a Slack request's arguments name a web conversation in any string,
 * key or value, at any depth. Binary data is skipped. Arguments nested deeper
 * than any Slack request answer true, so the guard fails closed.
 */
export function carriesWebConversationId(args: unknown): boolean {
  return carries(args, 0);
}

function carries(value: unknown, depth: number): boolean {
  if (typeof value === 'string') return WEB_CONVERSATION_ID_INSIDE.test(value);
  if (!value || typeof value !== 'object' || isBinary(value)) return false;
  if (depth >= MAX_DEPTH) return true;
  const entries: Array<[string, unknown]> = value instanceof URLSearchParams || value instanceof FormData
    ? [...value]
    : Object.entries(value);
  return entries.some(([key, child]) => WEB_CONVERSATION_ID_INSIDE.test(key) || carries(child, depth + 1));
}

function isBinary(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob ||
    value instanceof ReadableStream || typeof (value as { pipe?: unknown }).pipe === 'function';
}
