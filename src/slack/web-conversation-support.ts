import { isWebConversationId } from './web-conversation-id.ts';

/**
 * Whether this build runs a turn in a web conversation. One value for the
 * build, read by each consumer as it takes a turn up, never from a report: a
 * report can be stale by then. A build from before this constant runs no
 * check, so the chat routes stay off until the installation's state store
 * reports support (web-conversation-report.ts).
 */
const BUILD_SUPPORTS_WEB_CONVERSATIONS = true;

let supported: boolean = BUILD_SUPPORTS_WEB_CONVERSATIONS;

export function buildSupportsWebConversations(): boolean {
  return supported;
}

/**
 * True for a turn in a web conversation this build cannot run. Its consumer
 * dispatches, repairs, and reattaches nothing, and leaves it pending for a
 * build that can, as it leaves a turn whose installation is unavailable.
 */
export function webTurnAwaitsSupport(channelId: string): boolean {
  return !supported && isWebConversationId(channelId);
}

/** How soon a consumer looks again at a web turn it left pending. */
export const WEB_CONVERSATION_SUPPORT_RETRY_MS = 5_000;

export const WEB_CONVERSATION_UNSUPPORTED_REASON = 'web_conversation_unsupported';

/** Tests only: a build from before web conversations; `undefined` restores this build's value. */
export function useWebConversationSupportForTests(value: boolean | undefined): void {
  supported = value ?? BUILD_SUPPORTS_WEB_CONVERSATIONS;
}
