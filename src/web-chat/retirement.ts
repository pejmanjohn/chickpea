import { requireInstallationScope, splitInstallationObjectName } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { CHICKPEA_SLACK_AGENT_BINDING } from '../slack/bounded-agent-observation.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import type { ObjectHostRequest } from '../state/object-host.ts';
import type { WebChatConversation } from './types.ts';

/** Erases one Flue instance's transcript. Rejects when it could not: the conversation then stays to be purged. */
export type WebTranscriptEraser = (instanceId: string) => Promise<void>;

type RetirementStore = Pick<SlackStateStore, 'retireWebChat'>;

/**
 * The transcript erase of this deployment: on a Cloudflare deployment serving
 * many installations, the host erase of the Agent's own instance. Undefined
 * where this build has none (a standalone Cloudflare installation, which the
 * host erase refuses, and Node): a conversation with a transcript then keeps
 * its rows and its binding until an erase exists, and is never purged around
 * its transcript.
 */
export function webTranscriptEraser(env: PlatformEnv | undefined): WebTranscriptEraser | undefined {
  const scope = env && requireInstallationScope(env);
  if (!scope) return undefined;
  return async (instanceId) => {
    if (splitInstallationObjectName(instanceId).scope?.installationId !== scope.installationId) {
      throw new Error('The transcript belongs to another installation.');
    }
    const namespace = env[CHICKPEA_SLACK_AGENT_BINDING] as
      { idFromName(name: string): unknown; get(id: unknown): unknown } | undefined;
    if (typeof namespace?.idFromName !== 'function' || typeof namespace.get !== 'function') {
      throw new Error(`Durable Object binding ${CHICKPEA_SLACK_AGENT_BINDING} is unavailable.`);
    }
    const stub = namespace.get(namespace.idFromName(instanceId)) as {
      chickpeaHostErase(request: ObjectHostRequest): Promise<unknown>;
    };
    await stub.chickpeaHostErase({ installationId: scope.installationId });
  };
}

/**
 * Purges every retired web conversation whose work has settled: its
 * transcripts are erased first, then its bindings and its rows go in one
 * transaction. One still running, or whose transcript could not be erased,
 * is left for the next call; a repeat purges nothing twice.
 */
export async function purgeRetiredWebConversations(input: {
  state: RetirementStore;
  erase: WebTranscriptEraser | undefined;
}): Promise<{ purged: number; pending: number }> {
  const scanned = await input.state.retireWebChat?.({ op: 'scan' });
  if (scanned?.op !== 'scan') return { purged: 0, pending: 0 };
  let purged = 0;
  for (const retired of scanned.retired) {
    if (retired.state !== 'ready') continue;
    const erased: string[] = [];
    for (const { continuityKey, instanceId } of retired.transcripts) {
      try {
        if (!input.erase) throw new Error('This deployment has no transcript erase.');
        await input.erase(instanceId);
        erased.push(continuityKey);
      } catch (error) {
        console.warn('[chickpea] A web conversation transcript was not erased:', error instanceof Error ? error.message : typeof error);
      }
    }
    if (erased.length !== retired.transcripts.length) continue;
    const result = await input.state.retireWebChat!({
      op: 'purge', workspaceId: retired.workspaceId, channelId: retired.channelId, erased,
    });
    if (result.op === 'purge' && result.outcome === 'purged') purged += 1;
  }
  return { purged, pending: scanned.retired.length - purged };
}

/**
 * New chat: retires the generation and starts the next in one transaction,
 * then purges what has settled. Undefined when the generation named is not
 * live, so a stale tab clears nothing. A turn still running in the retired
 * generation holds its purge; the scheduled sweep finishes it.
 */
export async function startNewWebChat(input: {
  state: RetirementStore;
  workspaceId: string;
  channelId: string;
  erase: WebTranscriptEraser | undefined;
}): Promise<WebChatConversation | undefined> {
  const restarted = await input.state.retireWebChat?.({
    op: 'restart', workspaceId: input.workspaceId, channelId: input.channelId,
  });
  if (restarted?.op !== 'restart' || !restarted.conversation) return undefined;
  await purgeRetiredWebConversations(input).catch(() => {
    console.warn('[chickpea] A retired web conversation was left for the next purge');
  });
  return restarted.conversation;
}
