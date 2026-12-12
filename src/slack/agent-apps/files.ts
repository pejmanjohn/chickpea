import type { WebClient } from '@slack/web-api';

import type { RuntimePlanV2 } from '../../agents/runtime-plan.ts';
import {
  getConfigStore, getSettingsStore, getSlackCredentialResolutionDependencies, getWebChatStore, type PlatformEnv,
} from '../../config/state-backend.ts';
import { bindWebConversation } from '../web-conversation-binding.ts';
import { createSlackAttachmentClient, readDirectSlackAttachment } from '../attachment-client.ts';
import { createSlackFileTransport, type SlackFileTransport } from '../file-transport.ts';
import type { GatewayAttachmentClient } from '../gateway/client.ts';
import { resolveSlackInstallationExecutionContext } from '../installation-execution.ts';
import { runSpeaker, type SlackRunSpeakerSource } from '../run-principal.ts';
import type { SlackSpeaker } from '../speaker.ts';
import { isWebConversationId } from '../web-conversation-id.ts';
import { createWebFileTransport, type WebFileTransport } from '../web-file-transport.ts';
import { speakerOwnBot } from './place.ts';

type RunPlan = Pick<RuntimePlanV2, 'agentId'> & { conversation: Pick<RuntimePlanV2['conversation'], 'workspaceId'> };

/**
 * The Agent app's own bot when the run speaks as it (runSpeaker), and
 * undefined, meaning the installation's bot, for every other run, including
 * one with no run to read a speaker from. An `own_bot` run whose app can no
 * longer answer throws `agent_app_unavailable`, so nothing it does reaches
 * Slack as Chickpea's bot instead.
 */
async function runOwnBot(
  env: PlatformEnv | undefined,
  plan: { workspaceId: string; agentId: string },
  run: SlackRunSpeakerSource | undefined,
  speakerOf?: (runKey: string) => Promise<SlackSpeaker | undefined>,
) {
  return speakerOwnBot(env, plan, run && await runSpeaker(env, run, speakerOf));
}

/**
 * Reads a run's Slack files as the bot the run speaks as (runOwnBot). A file
 * shared in an Agent app's own DM, or in a private Channel only that app's bot
 * is in, is visible to that bot alone, so a run whose admission chose it reads
 * with its token, and fails as its run does when that app can no longer
 * answer. Every other run reads through the installation, as before. A web
 * conversation reads its own shared files locally before any bot is chosen.
 */
export function runAttachmentClient(
  env: PlatformEnv | undefined,
  plan: RunPlan & { conversation: { channelId: string } },
  run: SlackRunSpeakerSource | undefined,
  options: { installation?: GatewayAttachmentClient; speakerOf?: (runKey: string) => Promise<SlackSpeaker | undefined> } = {},
): GatewayAttachmentClient {
  const { agentId, conversation: { workspaceId, channelId } } = plan;
  const { installation = createSlackAttachmentClient(env), speakerOf } = options;
  return {
    async readAttachment(fileId, maxBytes, signal, accept) {
      if (isWebConversationId(channelId)) {
        const { webAttachmentClient } = await import('../../web-chat/attachment.ts');
        return webAttachmentClient(getWebChatStore(env), workspaceId, channelId, agentId)
          .readAttachment(fileId, maxBytes, signal, accept);
      }
      const bot = await runOwnBot(env, { workspaceId, agentId }, run, speakerOf);
      if (!bot) return installation.readAttachment(fileId, maxBytes, signal, accept);
      return readDirectSlackAttachment({
        fileId, maxBytes, token: bot.botToken!, workspaceId, ...(signal ? { signal } : {}), ...(accept ? { accept } : {}),
      });
    },
  };
}

/**
 * The client a run acts in its conversation with: the bot it speaks as
 * (runOwnBot). A file the run makes is staged and completed with it, so the
 * file belongs to the bot whose reply shares it. The installation resolves
 * first either way, so a revoked or gated installation refuses an Agent app's
 * run too.
 */
export async function runSlackClient(
  env: PlatformEnv | undefined,
  plan: RunPlan & { conversation: { channelId?: string } },
  run: SlackRunSpeakerSource | undefined,
): Promise<WebClient> {
  const installation = await resolveSlackInstallationExecutionContext(plan.conversation.workspaceId, env, {
    config: getConfigStore(env),
    settings: getSettingsStore(env),
    credentialDependencies: getSlackCredentialResolutionDependencies(env),
  });
  const bot = await runOwnBot(env, { workspaceId: installation.workspaceId, agentId: plan.agentId }, run);
  const { workspaceId, channelId } = plan.conversation;
  return (await bindWebConversation(bot ?? installation, workspaceId, channelId, () => getWebChatStore(env))).client;
}

/**
 * Where a run's files go. A web conversation's go to its own store, through
 * a transport that holds no Slack client. Any other run's go to Slack with
 * `client`, the client the run already resolved, or the one runSlackClient
 * resolves.
 */
export async function runFileTransport(
  env: PlatformEnv | undefined,
  plan: RunPlan & { conversation: { channelId?: string }; artifactDestination: { channelId: string } },
  run: SlackRunSpeakerSource | undefined,
  client: () => Promise<WebClient> = () => runSlackClient(env, plan, run),
): Promise<SlackFileTransport | WebFileTransport> {
  const { channelId } = plan.artifactDestination;
  return isWebConversationId(channelId)
    ? createWebFileTransport({ workspaceId: plan.conversation.workspaceId, channelId, store: getWebChatStore(env) })
    : createSlackFileTransport(await client());
}
