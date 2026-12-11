import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import { wakeNodeTurnRelay } from '../slack/node-turn-relay.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type { WebChatConversation, WebChatStore } from './types.ts';

/**
 * New chat. A turn still running in the conversation is asked to stop
 * through the Stop path, as Slack's Stop button asks: best effort, and a
 * step already under way may finish. Then the generation is retired, its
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
  const { conversation } = described;
  if (conversation.rootTs) {
    try {
      const installation = await stores.config.getWorkspaceInstallation(workspaceId);
      const decision = await stores.slackState.steerTurn?.({
        kind: 'stop',
        threadKey: turnStopThreadKey(
          { workspaceId, channelId, threadTs: conversation.rootTs, sessionThreadTs: 'dm' },
          installation?.runtimeContract ? { runtimeContract: installation.runtimeContract } : {},
        ),
        source: 'button',
        stopperUserId: input.slackUserId,
        cutoffTs: (Date.now() / 1_000).toFixed(6),
        agentId: conversation.agentId,
      });
      // Node's relay delivers the stop in this process; on Cloudflare the state store offered it already.
      if (decision?.outcome === 'stopped' && decision.stop.created) void wakeNodeTurnRelay(input.platformEnv);
    } catch {
      console.warn('[chickpea] New chat could not ask the running web turn to stop');
    }
  }
  const restarted = await stores.slackState.retireWebChat?.({
    op: 'restart', workspaceId, channelId, slackUserId: input.slackUserId,
  });
  return restarted?.op === 'restart' ? restarted.conversation : undefined;
}
