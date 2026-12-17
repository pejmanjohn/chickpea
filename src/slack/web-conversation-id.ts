/** `Dweb_` and 16 lowercase base32 characters. Slack ids are uppercase, so none can match. */
const WEB_CONVERSATION_ID = /Dweb_[a-z2-7]{16}/;
const MAX_DEPTH = 32;
/** The top-level Slack arguments Chickpea passes that name a conversation or a person. */
const CONVERSATION_FIELDS = new Set([
  'channel', 'channel_id', 'channel_ids', 'channels',
  'user', 'user_id', 'user_ids', 'users', 'initiator_user_id', 'recipient_user_id',
]);

/**
 * `channel_not_found`, as Slack answers, for a web id as a conversation or
 * person argument. `web_conversation_reference` for one elsewhere, which no
 * caller reads as a channel problem.
 */
export type WebConversationRefusal = 'channel_not_found' | 'web_conversation_reference';

/** The same ids as a SQLite GLOB pattern. */
export const WEB_CONVERSATION_ID_GLOB = `Dweb_${'[a-z2-7]'.repeat(16)}`;

/**
 * `isWebConversationId` as a SQLite condition on `column`. A Durable Object's
 * SQLite refuses a LIKE or GLOB pattern over 50 bytes, and
 * `WEB_CONVERSATION_ID_GLOB` is 133, so the test is three short ones.
 */
export function webConversationIdSql(column: string): string {
  return `(length(${column}) = 21 AND ${column} GLOB 'Dweb_*' AND ${column} NOT GLOB 'Dweb_*[^a-z2-7]*')`;
}

export function isWebConversationId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 21 && WEB_CONVERSATION_ID.test(value);
}

/** Where a person is told to reply instead: a web conversation is one chat, with no thread to name. */
export function replyPlace(channelId: unknown): 'chat' | 'thread' {
  return isWebConversationId(channelId) ? 'chat' : 'thread';
}

/**
 * Web work enters only through web admission: a shared Slack entry point
 * handed a web conversation refuses it.
 */
export function refuseWebConversation(channelId: unknown, entry: string): void {
  if (isWebConversationId(channelId)) throw new Error(`${entry} admits nothing into a web conversation.`);
}

/** True when a coordinate is a web conversation's id or a key built from one (a thread key, a claim key). */
export function namesWebConversation(...coordinates: unknown[]): boolean {
  return coordinates.some((coordinate) => typeof coordinate === 'string' && WEB_CONVERSATION_ID.test(coordinate));
}

/** True for the key of a web conversation's thread (`workspace:channel:ts`), by the channel id it names. */
export function isWebThreadKey(threadKey: string): boolean {
  return isWebConversationId(threadKey.split(':')[1]);
}

/** `refuseWebConversation` for an entry point handed several coordinates: any one naming a web conversation refuses. */
export function refuseWebCoordinates(entry: string, ...coordinates: unknown[]): void {
  if (namesWebConversation(...coordinates)) throw new Error(`${entry} admits nothing into a web conversation.`);
}

/** A fresh id for one generation of a web conversation: 80 random bits. */
export function mintWebConversationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `Dweb_${Array.from(bytes, (byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('')}`;
}

/** The web conversation ids `value` holds, such as the one a web trigger or view id starts with. */
export function webConversationIdsIn(value: string): string[] {
  return value.match(new RegExp(WEB_CONVERSATION_ID, 'g')) ?? [];
}

/** `text` as a browser may be sent it: a web conversation id is a server-side name, so each reads as `replacement`. */
export function withoutWebConversationIds(text: string, replacement: string): string {
  return text.replace(new RegExp(WEB_CONVERSATION_ID, 'g'), replacement);
}

/**
 * `text` as a reader outside the conversation may be sent it: a link or word
 * that names a web conversation, as written or percent-encoded, opens nothing,
 * so it reads as `replacement`, as each id left does. The punctuation that
 * ends a sentence stays.
 */
export function withoutWebConversationLinks(text: string, replacement: string): string {
  const names = (word: string) => WEB_CONVERSATION_ID.test(decoded(word));
  const scrubbed = text
    .replace(/<https?:\/\/[^<>]*>/gi, (link) => names(link) ? replacement : link)
    .replace(/https?:\/\/[^\s<>|)]*[^\s<>|).,;:!?]|[^\s<>|]*%[0-9a-f]{2}[^\s<>|]*[^\s<>|).,;:!?]/gi,
      (word) => names(word) ? replacement : word);
  return withoutWebConversationIds(scrubbed, replacement);
}

/** `value` with its percent-encoding undone, as many times as it was applied (at most a few), or as it is. */
function decoded(value: string): string {
  let current = value;
  for (let pass = 0; pass < 4 && /%[0-9a-f]{2}/i.test(current); pass += 1) {
    try {
      current = decodeURIComponent(current);
    } catch {
      current = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  }
  return current;
}

/**
 * Reads every key and value as the gateway encodes them (own enumerable
 * properties) and as the SDK's `JSON.stringify` does (`toJSON` results, boxed
 * strings, array indices), but no binary data. Arguments too deep, cyclic, or
 * unreadable are refused.
 */
export function webConversationRefusal(args: unknown): WebConversationRefusal | undefined {
  try {
    const fields = isObject(args) ? entriesOf(args) : [];
    if (fields.some(([key, value]) => CONVERSATION_FIELDS.has(key) && walks(value, 0, true))) return 'channel_not_found';
    return walks(args, 0, true) ? 'web_conversation_reference' : undefined;
  } catch {
    return 'web_conversation_reference';
  }
}

/** `JSON.stringify` sends a `toJSON` result as it is. */
function walks(value: unknown, depth: number, json: boolean): boolean {
  if (typeof value === 'string' || value instanceof String) return WEB_CONVERSATION_ID.test(String(value));
  if (!isObject(value)) return false;
  if (depth >= MAX_DEPTH) return true;
  const { toJSON } = value as { toJSON?: unknown };
  if (json && typeof toJSON === 'function' && walks(toJSON.call(value), depth + 1, false)) return true;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) if (walks(value[index], depth + 1, true)) return true;
    return false;
  }
  return entriesOf(value).some(([key, child]) => WEB_CONVERSATION_ID.test(key) || walks(child, depth + 1, true));
}

function entriesOf(value: object): Array<[string, unknown]> {
  if (Array.isArray(value)) return [];
  return value instanceof URLSearchParams || value instanceof FormData ? [...value] : Object.entries(value);
}

function isObject(value: unknown): value is object {
  return !!value && typeof value === 'object' && !isBinary(value);
}

function isBinary(value: unknown): boolean {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Blob;
}
