import { isWebChannelId } from './web-conversation-id.ts';

/** The conversations Slack itself holds. */
export type SlackConversationKind = 'channel' | 'im' | 'mpim';

/**
 * Where a turn's conversation lives. A `web` conversation has a DM's Slack
 * shape (slackConversationKind reads it as `im`), so only code that treats
 * web chat differently asks for this kind.
 */
export type ConversationKind = SlackConversationKind | 'web';

/**
 * One generation of one web conversation: where a web turn's work is
 * delivered. A `web` kind never travels without it.
 */
export interface WebConversationDestination {
  kind: 'web';
  conversationId: string;
  /** New chat retires a generation, so work addressed to an older one is refused. */
  generation: number;
}

/** A record that may be addressed to a web conversation. Absent on every Slack conversation's record. */
export interface WebAddressed {
  webDestination?: WebConversationDestination;
}

const WEB_CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class ConversationKindMismatchError extends Error {
  override readonly name = 'ConversationKindMismatchError';
  constructor() {
    super('Conversation kind does not match its channel id.');
  }
}

/** Strict: a destination this release cannot read is refused, never repaired. */
export function parseWebConversationDestination(value: unknown): WebConversationDestination {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Web conversation destination must be an object.');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3 || record.kind !== 'web') {
    throw new Error('Web conversation destination is invalid.');
  }
  return {
    kind: 'web',
    conversationId: webConversationId(record.conversationId),
    generation: webGeneration(record.generation),
  };
}

function webConversationId(value: unknown): string {
  if (typeof value !== 'string' || !WEB_CONVERSATION_ID.test(value)) {
    throw new Error('Web conversation id is invalid.');
  }
  return value;
}

function webGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('Web conversation generation is invalid.');
  }
  return value;
}

/**
 * A stored record's web destination, read against its channel id. A web
 * destination on a channel that is not a web conversation's, and a web
 * channel with no web destination, are both refused.
 */
export function readWebDestination(channelId: string, value: unknown): WebConversationDestination | undefined {
  const destination = value === undefined ? undefined : parseWebConversationDestination(value);
  if (!webDestinationMatchesChannel(channelId, destination)) throw new ConversationKindMismatchError();
  return destination;
}

/** Whether a web destination and a channel id agree: both a web conversation's, or neither. */
export function webDestinationMatchesChannel(
  channelId: string,
  destination: WebConversationDestination | undefined,
): boolean {
  return isWebChannelId(channelId) === (destination !== undefined);
}

/** The property a record derived from `source` carries on: its web destination, or nothing. */
export function carriedWebDestination(source: WebAddressed): WebAddressed {
  return source.webDestination ? { webDestination: source.webDestination } : {};
}

export function sameWebDestination(
  left: WebConversationDestination | undefined,
  right: WebConversationDestination | undefined,
): boolean {
  return left?.conversationId === right?.conversationId && left?.generation === right?.generation;
}

/** A web destination as the string attributes a Slack signal carries. */
export function webDestinationAttributes(destination: WebConversationDestination): {
  conversationKind: 'web';
  webConversationId: string;
  webGeneration: string;
} {
  return {
    conversationKind: 'web',
    webConversationId: destination.conversationId,
    webGeneration: String(destination.generation),
  };
}

/**
 * The web destination a signal's attributes name, read against its channel
 * id. A `web` kind without its destination, a destination under another
 * kind, and either side disagreeing with the channel id are refused.
 */
export function readWebDestinationAttributes(
  channelId: string,
  attributes: { conversationKind?: unknown; webConversationId?: unknown; webGeneration?: unknown },
): WebConversationDestination | undefined {
  const { conversationKind, webConversationId, webGeneration } = attributes;
  const named = webConversationId !== undefined || webGeneration !== undefined;
  if ((conversationKind === 'web') !== named) throw new ConversationKindMismatchError();
  if (!named) return readWebDestination(channelId, undefined);
  if (typeof webGeneration !== 'string' || !/^[1-9]\d{0,15}$/.test(webGeneration)) {
    throw new Error('Web conversation generation is invalid.');
  }
  return readWebDestination(channelId, {
    kind: 'web',
    conversationId: webConversationId,
    generation: Number(webGeneration),
  });
}
