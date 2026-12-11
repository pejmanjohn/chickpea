import type { SlackConversationKind } from './thread-key.ts';
import { isWebConversationId } from './web-conversation-id.ts';

/**
 * Where a conversation lives. A web conversation has a DM's Slack shape, so
 * only code that treats web chat differently asks for this kind.
 */
export type ConversationKind = SlackConversationKind | 'web';

/**
 * `web` exactly when the channel id is a web conversation's. The channel id
 * is the web destination: no record carries the kind, so none can disagree.
 */
export function conversationKind(channelId: string, slackKind: SlackConversationKind): ConversationKind {
  return isWebConversationId(channelId) ? 'web' : slackKind;
}

/** False for a web id under any Slack kind but `im`: a record that says so is refused, never repaired. */
export function webConversationIsDmShaped(channelId: string, slackKind: SlackConversationKind): boolean {
  return slackKind === 'im' || !isWebConversationId(channelId);
}

/**
 * Whether a Slack delivery names a web conversation as its channel: an
 * event's `channel` or reacted-to `item.channel`, or an interaction's
 * `channel.id` or `container.channel_id`. Slack never sends one, and only
 * the web entry point may admit one. Text is not read: a person may type an id.
 */
export function slackDeliveryNamesWebConversation(payload: unknown): boolean {
  const root = record(payload);
  const event = record(root?.event);
  return [
    event?.channel,
    record(event?.channel)?.id,
    record(event?.item)?.channel,
    record(root?.channel)?.id,
    record(root?.container)?.channel_id,
  ].some(isWebConversationId);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}
