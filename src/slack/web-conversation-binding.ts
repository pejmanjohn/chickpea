import type { WebClient } from '@slack/web-api';

import type { WebChatAccessInput } from '../web-chat/access.ts';
import type { WebChatStore } from '../web-chat/types.ts';
import type {
  SlackInstallationContextResolver, SlackInstallationExecutionResolver, WebTurnIdentity,
} from './installation-execution.ts';
import type { SlackTransport } from './transport/types.ts';
import { isWebConversationId } from './web-conversation-id.ts';

/**
 * The execution a resolver built, bound to the conversation it serves. For a
 * web channel id, its client and transport become the web conversation
 * client of that generation, whose person the store names, and it keeps no
 * token. Any other conversation, or none, keeps the execution as it is.
 *
 * Call this last, on what credential caching and speaker selection returned,
 * so nothing cached carries a binding: an Agent app's own bot is wrapped as
 * the installation's is. The client loads on first use, off the startup path.
 */
export async function bindWebConversation<T extends { client: WebClient; botUserId?: string | undefined }>(
  execution: T,
  workspaceId: string,
  channelId: string | null | undefined,
  store: () => WebChatStore,
  authority?: () => WebTurnAuthority,
): Promise<T> {
  if (!isWebConversationId(channelId)) return execution;
  const { botUserId } = execution;
  if (!botUserId) throw new Error('A web conversation cannot be bound without its bot user id');
  const { createWebConversationClient, createWebConversationTransport } = await import('./web-conversation-client.ts');
  const { botToken: _token, ...bound } = execution as T & { botToken?: string; transport?: SlackTransport };
  const client = createWebConversationClient({
    workspaceId,
    channelId,
    botUserId,
    store: store(),
    slack: execution.client,
  });
  return {
    ...bound,
    client,
    ...(bound.transport ? { transport: createWebConversationTransport(client, bound.transport.mode) } : {}),
    ...(authority
      ? {
          // Asked of the installation's own client: the web conversation's answers for no real Channel.
          authorizeWebTurn: async (turn: WebTurnIdentity) => {
            const [{ authorizeWebTurn }, { createDirectSlackTransportFromWebClient }] = await Promise.all([
              import('../web-chat/turn-fence.ts'),
              import('./transport/direct.ts'),
            ]);
            const slack = bound.transport ?? createDirectSlackTransportFromWebClient(execution.client);
            return authorizeWebTurn({
              turn,
              store: store(),
              ...authority(),
              slackMember: (slackUserId) => slack.lookupMember(slackUserId),
              placementFacts: slack,
            });
          },
        }
      : {}),
  } as T;
}

/** The stores the chat rule is read from before a web turn is dispatched, repaired or reattached. */
export type WebTurnAuthority = Pick<WebChatAccessInput, 'identity' | 'config'>;

/**
 * The chat rule for the person a web run answered, asked before that run's
 * presentation is repaired. `resolve` is an executor's bound resolver; one
 * that cannot ask refuses.
 */
export function webRepairAuthorizer(resolve: SlackInstallationExecutionResolver) {
  return async (root: { workspaceId: string; channelId: string; requesterUserId: string }) =>
    await (await resolve(root.workspaceId, undefined, root.channelId)).authorizeWebTurn?.({
      workspaceId: root.workspaceId, channelId: root.channelId, userId: root.requesterUserId,
    }) ?? 'denied' as const;
}

/** A resolver that binds each execution to the conversation its caller names. */
export function withWebConversationBinding(
  resolve: SlackInstallationContextResolver,
  store: () => WebChatStore,
  /** An executor names them, so a context it resolves for a web turn can authorize that turn again. */
  authority?: () => WebTurnAuthority,
): SlackInstallationExecutionResolver {
  return async (workspaceId, run, channelId) =>
    bindWebConversation(await resolve(workspaceId, run), workspaceId, channelId, store, authority);
}
