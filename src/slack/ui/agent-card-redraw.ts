import type { WebClient } from '@slack/web-api';

import {
  getConfigStore,
  getSettingsStore,
  getSlackCredentialResolutionDependencies,
  getSlackStateStore,
  getWebChatStore,
  type PlatformEnv,
} from '../../config/state-backend.ts';
import { withWebConversationBinding } from '../web-conversation-binding.ts';
import { storedRunSpeaker, withAgentAppExecution } from '../agent-apps/index.ts';
import { resolveSlackInstallationExecutionContext } from '../installation-execution.ts';
import { createSlackReadGate } from '../read-budget.ts';
import { runSpeaker, type SlackRunPrincipal } from '../run-principal.ts';
import { readCardSetMessage, redrawCardSet } from './card-set-message.ts';
import type { UiSurfaceRecord } from './surface.ts';

/**
 * update_card's redraw, from inside the Agent's run (`principal`). While the
 * run that posted the card is pending it edits with that run's speaker, the
 * bot that posted it. Once that run has finished its speaker is no longer
 * read, so it edits with this run's (runSpeaker); when a bot joined or left
 * the Channel between the two runs that is the other bot, and Slack refuses
 * the edit. It redraws from the set's copy of the answer, or reads it back
 * within the shared read budget when it has none.
 */
export async function redrawCardSetAsAgent(
  env: PlatformEnv | undefined,
  principal: SlackRunPrincipal,
  surface: UiSurfaceRecord,
): Promise<boolean> {
  const installation = (workspaceId: string) => resolveSlackInstallationExecutionContext(workspaceId, env, {
    config: getConfigStore(env),
    settings: getSettingsStore(env),
    credentialDependencies: getSlackCredentialResolutionDependencies(env),
    rejectRateLimitedCalls: true,
  });
  const speaker = await storedRunSpeaker(env, surface.turnJobId) ??
    (principal.runKey === surface.turnJobId ? undefined : await runSpeaker(env, principal));
  const bot = await withWebConversationBinding(
    withAgentAppExecution(installation, env, { rejectRateLimitedCalls: true }),
    () => getWebChatStore(env),
  )(surface.workspaceId, { agentId: principal.agentId, ...(speaker ? { speaker } : {}) }, surface.channelId);
  const state = getSlackStateStore(env);
  return redrawCardSet({
    state,
    surface,
    read: () => readCardSetMessage(
      bot.client,
      createSlackReadGate({ state, workspaceId: surface.workspaceId, gated: bot.sharedAppReads }),
      surface,
    ),
    update: async (ts, rendered) => {
      await bot.client.chat.update({
        channel: surface.channelId, ts, ...rendered,
      } as unknown as Parameters<WebClient['chat']['update']>[0]);
    },
  });
}
