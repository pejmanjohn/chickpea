import type { AppStores } from '../config/state-backend.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type { WebChatConversation, WebChatStore, WebRetirementResponse, WebStopReservation } from './types.ts';

/**
 * The stop itself, as the state store decides it (WebRetirementRequest
 * `stop`). Node's relay delivers a stop this records when it next wakes;
 * stopWebChatTurn wakes it. Undefined from a store that keeps no web stop.
 */
export async function askWebChatTurnToStop(input: {
  conversation: Pick<WebChatConversation, 'workspaceId' | 'channelId' | 'membershipId' | 'rootTs'>;
  reservation?: WebStopReservation;
  stores: Pick<AppStores, 'slackState' | 'config'>;
}): Promise<WebRetirementResponse | undefined> {
  const { stores, reservation } = input;
  const { workspaceId, channelId, membershipId, rootTs } = input.conversation;
  if (!rootTs && !reservation) return undefined;
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  return stores.slackState.retireWebChat?.({
    op: 'stop',
    workspaceId,
    channelId,
    membershipId,
    threadKey: turnStopThreadKey(
      { workspaceId, channelId, threadTs: rootTs ?? 'dm', sessionThreadTs: 'dm' },
      installation?.runtimeContract ? { runtimeContract: installation.runtimeContract } : {},
    ),
    ...(reservation ? { reservation } : {}),
  });
}

/**
 * Asks the turns that hold up an Agent's deletion to stop, each as its
 * conversation's own person would, so a deletion asked again a moment later
 * finds them ended. `threadKeys` are the web threads the deletion waits for.
 * Best effort: the refusal stands either way. True when a stop was recorded
 * that Node's relay has yet to deliver.
 */
export async function stopWebChatsAtWork(input: {
  threadKeys: readonly string[];
  stores: Pick<AppStores, 'slackState' | 'config'>;
  webChat: WebChatStore;
}): Promise<boolean> {
  const { stores, webChat } = input;
  const recorded = await Promise.all(input.threadKeys.map(async (threadKey) => {
    const [workspaceId = '', channelId = ''] = threadKey.split(':');
    const described = await webChat.execute({ op: 'describe', workspaceId, channelId });
    if (!described.ok) return false;
    const stopped = await askWebChatTurnToStop({ conversation: described.conversation, stores });
    return stopped?.op === 'stop' && stopped.decision?.outcome === 'stopped' && stopped.decision.stop.created;
  })).catch(() => {
    console.warn('[chickpea] An Agent\'s deletion could not ask its running web turn to stop');
    return [];
  });
  return recorded.some(Boolean);
}
