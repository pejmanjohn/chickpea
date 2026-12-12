import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import { wakeNodeTurnRelay } from '../slack/node-turn-relay.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type { WebChatConversation, WebChatStore } from './types.ts';

/** The cutoff of a Stop pressed now: it stops what was sent before it, and nothing sent after. */
export const webChatStopCutoff = (): string => (Date.now() / 1_000).toFixed(6);

/**
 * Asks the turn running in the conversation to stop, as Slack's Stop button
 * asks: best effort, and a step already under way may finish. A conversation
 * with no message has no turn. The caller has checked the chat rule and
 * that the generation is the person's live one.
 */
export async function stopWebChatTurn(input: {
  conversation: Pick<WebChatConversation, 'workspaceId' | 'channelId' | 'agentId' | 'rootTs'>;
  /** The Slack user the person is linked to now. */
  slackUserId: string;
  /** The cutoff of the Stop this repeats; now, for a first one. */
  cutoffTs?: string;
  stores: Pick<AppStores, 'slackState' | 'config'>;
  platformEnv?: PlatformEnv;
}): Promise<void> {
  const { conversation, stores } = input;
  const { workspaceId, channelId, rootTs } = conversation;
  if (!rootTs) return;
  const installation = await stores.config.getWorkspaceInstallation(workspaceId);
  const decision = await stores.slackState.steerTurn?.({
    kind: 'stop',
    threadKey: turnStopThreadKey(
      { workspaceId, channelId, threadTs: rootTs, sessionThreadTs: 'dm' },
      installation?.runtimeContract ? { runtimeContract: installation.runtimeContract } : {},
    ),
    source: 'button',
    stopperUserId: input.slackUserId,
    cutoffTs: input.cutoffTs ?? webChatStopCutoff(),
    agentId: conversation.agentId,
  });
  // Node's relay delivers the stop in this process; on Cloudflare the state store offered it already.
  if (decision?.outcome === 'stopped' && decision.stop.created) void wakeNodeTurnRelay(input.platformEnv);
}

/**
 * New chat. A turn still running in the conversation is asked to stop
 * through the Stop path (stopWebChatTurn). Then the generation is retired, its
 * conversation deleted and the next started, in one transaction. Whatever
 * the stopped turn writes afterwards is refused by the tombstone. Undefined
 * when the generation named is not the person's live one, so a stale tab
 * stops and clears nothing. The caller has checked the chat rule.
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
  if (!described.ok || described.conversation.membershipId !== input.membershipId) return undefined;
  await stopWebChatTurn({
    conversation: described.conversation,
    slackUserId: input.slackUserId,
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
