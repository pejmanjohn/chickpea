import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import { wakeNodeTurnRelay } from '../slack/node-turn-relay.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type { WebChatConversation, WebChatStore } from './types.ts';

/**
 * Asks the turn running in the conversation to stop, as Slack's Stop button
 * asks: best effort, and a step already under way may finish. The state
 * store decides it, through the web conversation's own stop, only while the
 * generation is live and its person's. A conversation with no message has
 * no turn. The caller has checked the chat rule.
 */
export async function stopWebChatTurn(input: {
  conversation: Pick<WebChatConversation, 'workspaceId' | 'channelId' | 'membershipId' | 'rootTs'>;
  stores: Pick<AppStores, 'slackState' | 'config'>;
  platformEnv?: PlatformEnv;
}): Promise<void> {
  const { stores } = input;
  const { workspaceId, channelId, membershipId, rootTs } = input.conversation;
  if (!rootTs) return;
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  const stopped = await stores.slackState.retireWebChat?.({
    op: 'stop',
    workspaceId,
    channelId,
    membershipId,
    threadKey: turnStopThreadKey(
      { workspaceId, channelId, threadTs: rootTs, sessionThreadTs: 'dm' },
      installation?.runtimeContract ? { runtimeContract: installation.runtimeContract } : {},
    ),
    cutoffTs: (Date.now() / 1_000).toFixed(6),
  });
  const decision = stopped?.op === 'stop' ? stopped.decision : undefined;
  // Node's relay delivers the stop in this process; on Cloudflare the state store offered it already.
  if (decision?.outcome === 'stopped' && decision.stop.created) void wakeNodeTurnRelay(input.platformEnv);
}

/**
 * New chat. A turn still running in the conversation is asked to stop
 * (stopWebChatTurn). Then the generation is retired, its conversation
 * deleted and the next started, in one transaction. Whatever the stopped
 * turn writes afterwards is refused by the tombstone. Undefined when the
 * generation named is not the person's live one, so a stale tab stops and
 * clears nothing; a store that could not say throws, and the caller may ask
 * again. The caller has checked the chat rule.
 */
export async function startNewWebChat(input: {
  workspaceId: string;
  /** The generation the browser's handle names. */
  channelId: string;
  /** The signed-in person: their membership, and the Slack user it is linked to now. */
  membershipId: string;
  slackUserId: string;
  stores: Pick<AppStores, 'slackState' | 'config'>;
  webChat: WebChatStore;
  platformEnv?: PlatformEnv;
}): Promise<WebChatConversation | undefined> {
  const { workspaceId, channelId, stores } = input;
  const described = await input.webChat.execute({ op: 'describe', workspaceId, channelId });
  if (!described.ok) {
    if (described.error === 'channel_not_found') return undefined;
    throw new Error('The web conversation store did not answer.');
  }
  if (described.conversation.membershipId !== input.membershipId) return undefined;
  await stopWebChatTurn({
    conversation: described.conversation,
    stores,
    ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
  }).catch(() => {
    console.warn('[chickpea] New chat could not ask the running web turn to stop');
  });
  const restarted = await stores.slackState.retireWebChat?.({
    op: 'restart', workspaceId, channelId, slackUserId: input.slackUserId,
  });
  return restarted?.op === 'restart' ? restarted.conversation : undefined;
}
