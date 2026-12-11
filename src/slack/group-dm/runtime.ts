import type { RuntimePlanV2 } from '../../agents/runtime-plan.ts';
import { deploymentTenancy } from '../../config/installation-scope.ts';
import {
  getConfigStore,
  getIdentityStore,
  getSettingsStore,
  getSlackCredentialResolutionDependencies,
  getWebChatStore,
  type PlatformEnv,
} from '../../config/state-backend.ts';
import type { ConfigStore } from '../../config/store.ts';
import type { AgentChannelGrant, CustomAgentConfig } from '../../config/types.ts';
import type { IdentityStore } from '../../identity/types.ts';
import type { SlackManagementIdentity } from '../../management/slack-tools.ts';
import { resolveGroupDmEligibility, type PrivateAgentPlacementFacts } from '../agent-access.ts';
import { agentAvatarInstallation, agentAvatarUrlForPresentation } from '../agent-presence/avatar-assets.ts';
import { resolveSlackPublicUrl } from '../credentials.ts';
import { resolveSlackInstallationExecutionContext } from '../installation-execution.ts';
import { slackConversationFacts } from '../reading/authority.ts';
import { readingBot } from '../reading/tools.ts';
import { bindWebConversation } from '../web-conversation-binding.ts';
import { principalManagementSignal, type SlackRunPrincipal } from '../run-principal.ts';
import { routeRepliesToAgent } from '../requested-conversations/replies.ts';
import { requesterAgentRefusal } from '../requested-conversations/standing.ts';
import { createDirectSlackTransportFromWebClient } from '../transport/direct.ts';
import { GroupDmReceipts } from './receipts.ts';
import { groupDmFailure, SlackGroupDmRefusal, SlackGroupDmService } from './service.ts';

export async function startSlackGroupDm(
  plan: Pick<RuntimePlanV2, 'agentId' | 'actorMembershipId'>,
  principal: SlackRunPrincipal,
  env: PlatformEnv | undefined,
  people: readonly string[],
  message: string,
): Promise<Record<string, unknown>> {
  let service: SlackGroupDmService;
  try {
    service = await slackGroupDmService(plan, principal, env);
  } catch (error) {
    return groupDmFailure(error, deploymentTenancy(env) === 'installation');
  }
  return service.start(people, message);
}

async function slackGroupDmService(
  plan: Pick<RuntimePlanV2, 'agentId' | 'actorMembershipId'>,
  principal: SlackRunPrincipal,
  env: PlatformEnv | undefined,
): Promise<SlackGroupDmService> {
  const config = getConfigStore(env);
  const identity = getIdentityStore(env);
  const settings = getSettingsStore(env);
  const workspace = await resolveSlackInstallationExecutionContext(principal.workspaceId, env, {
    config,
    settings,
    credentialDependencies: getSlackCredentialResolutionDependencies(env),
    rejectRateLimitedCalls: true,
  });
  const [agent, publicUrl] = await Promise.all([config.getAgent(plan.agentId), resolveSlackPublicUrl(env, settings)]);
  const avatarUrl = agentAvatarUrlForPresentation(agent, publicUrl, agentAvatarInstallation(env));
  const current = { channelId: principal.channelId, threadTs: principal.thread, messageTs: principal.watermark };
  // The run's own bot reads the conversation it was asked in: Chickpea's bot cannot see an Agent app's own DM.
  // A web conversation answers for itself; the Slack write below keeps Chickpea's own client.
  const asked = await bindWebConversation(
    await readingBot(workspace, env, principal), principal.workspaceId, principal.channelId, () => getWebChatStore(env),
  );
  return new SlackGroupDmService({
    workspaceId: principal.workspaceId,
    requesterSlackUserId: principal.slackUserId,
    namedPeople: principal.namedPeople,
    currentConversation: { current, conversation: slackConversationFacts(asked.client, current) },
    chickpeaBot: workspace.client,
    persona: { username: agent.name, ...(avatarUrl ? { icon_url: avatarUrl } : {}) },
    assertStanding: () => assertGroupDmStanding({
      plan,
      signal: principalManagementSignal(principal),
      agent,
      config,
      identity,
      placementFacts: createDirectSlackTransportFromWebClient(workspace.client),
    }),
    receipts: new GroupDmReceipts(settings, principal.runKey),
    routeRepliesToAgent: (channelId, messageTs, message) => routeRepliesToAgent(config, {
      workspaceId: principal.workspaceId,
      channelId,
      messageTs,
      text: message,
      agent,
    }),
    hosted: deploymentTenancy(env) === 'installation',
  });
}

export async function assertGroupDmStanding(input: {
  plan: Pick<RuntimePlanV2, 'agentId' | 'actorMembershipId'>;
  signal: SlackManagementIdentity;
  agent: CustomAgentConfig;
  config: Pick<ConfigStore, 'listAgentChannelGrants'>;
  identity: IdentityStore;
  placementFacts: PrivateAgentPlacementFacts;
}): Promise<void> {
  const { signal, agent } = input;
  let grants: Promise<AgentChannelGrant[]> | undefined;
  const listGrants = () => grants ??= input.config.listAgentChannelGrants(signal.workspaceId);
  const refusal = await requesterAgentRefusal({ ...input, grants: listGrants });
  if (refusal) throw new SlackGroupDmRefusal(refusal);
  if (agent.kind !== 'user') return;
  const eligibility = await resolveGroupDmEligibility({
    agent,
    workspaceId: signal.workspaceId,
    grants: await listGrants(),
    transport: input.placementFacts,
  });
  if (eligibility === 'unknown') throw new SlackGroupDmRefusal('unavailable');
  if (eligibility === 'not_eligible') throw new SlackGroupDmRefusal('not_in_group_dms');
}
