import type { WebClient } from '@slack/web-api';

import type { ConfigStore } from '../config/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import type { WebChatStore } from '../web-chat/types.ts';
import type { NormalizedSlackTurn } from './types.ts';
import type { SlackInstallationContextResolver, SlackInstallationExecutionResolver } from './installation-execution.ts';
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
          authorizeWebTurn: async (turn: NormalizedSlackTurn) => {
            const [{ authorizeWebTurn }, { createDirectSlackTransportFromWebClient }] = await Promise.all([
              import('../web-chat/turn-fence.ts'),
              import('./transport/direct.ts'),
            ]);
            return authorizeWebTurn({
              turn,
              store: store(),
              ...authority(),
              placementFacts: bound.transport ?? createDirectSlackTransportFromWebClient(execution.client),
            });
          },
        }
      : {}),
  } as T;
}

/** The stores a web turn's authorization is read from before it is dispatched, repaired or reattached. */
export interface WebTurnAuthority {
  identity: Pick<IdentityStore, 'getMembership'>;
  config: Pick<ConfigStore, 'getAgent' | 'listAgentChannelGrants'>;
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
