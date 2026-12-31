import { admitWorkspaceTurn, hasWorkspaceTurnHost } from '../slack/workspace-turn-host.ts';
import { errorFacts } from '../observability/error-facts.ts';
import { agentAppAnswersIn, agentAppPostingBot, chickpeaBotIsMember } from '../slack/agent-apps/index.ts';
import { provisionSlackInteractionMember, slackInteractionMayUseGrantedChannel } from '../auth/slack-admission.ts';
import { effectiveSlackConfigFromAssignment } from '../config/effective-config.ts';
import { resolveModelCredentialAttribution } from '../config/model-credential-refs.ts';
import { resolveModelPolicyForAssignment } from '../config/model-policy.ts';
import { ModelResolutionError } from '../config/errors.ts';
import type { AssignmentSurface } from '../config/resolver.ts';
import { getOrReplaceSnapshotForRoute } from '../config/snapshot-store.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import {
  type AgentRoutingActor,
  type AgentRoutingResult,
  mayUseThreadAgent,
  parseAgentUserGroupMentions,
  resolveAgentRoute,
} from '../slack/agent-routing.ts';
import {
  type PrivateAgentActor,
  type AgentPlacementSource,
  resolveTurnAgentAccess,
} from '../slack/agent-access.ts';
import { CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import { frontDeskConversation } from '../slack/front-desk.ts';
import { readFrontDeskDirectory } from '../slack/front-desk-directory.ts';
import { resolveSlackPublicUrl } from '../slack/credentials.ts';
import { createSlackWebClient } from '../slack/run-turn.ts';
import { slackAgentThreadKey, slackConversationKind, slackGuestThreadKey } from '../slack/thread-key.ts';
import { mentionsSlackBot } from '../slack/turn-normalization.ts';
import { hydrateSlackPublicHandoffFallback } from '../slack/web-client-context.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { createSlackReadGate, sharesSlackAppReadBudget } from '../slack/read-budget.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import {
  type SlackChannel as SlackConversation,
  type SlackMember,
  type SlackTransport,
  isRetryableDependencyFailure,
} from '../slack/transport/types.ts';
import { offerAgentForChannel } from '../slack/agent-channel-offer.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import type { IdentityResolution } from '../identity/types.ts';
import { resolveHostSlackManagementProposal } from '../management/slack-approval.ts';
import { agentAvatarInstallation, agentAvatarUrlForPresentation } from '../slack/agent-presence/avatar-assets.ts';
import type { SlackTurnAdmission } from './slack-admission-contract.ts';
import { refuseIneligibleSlackStop } from './slack-steering.ts';

export interface ResolvedAgentRoutingActor {
  requesterTimezone?: string;
  routing: AgentRoutingActor;
  principal?: AuthPrincipal;
  identity?: IdentityResolution;
}

export function privateAgentActor(
  actor: ResolvedAgentRoutingActor,
  slackUserId: string,
): PrivateAgentActor {
  return {
    fullMember: actor.routing.fullMember,
    slackUserId,
    ...(actor.principal ? { membershipId: actor.principal.membershipId, role: actor.principal.role } : {}),
  };
}

export async function resolveAgentRoutingActor(input: {
  workspaceId: string;
  userId: string;
  channelId?: string;
  /** A Slack message/reaction event is current proof that its author belongs
   * to the exact source Channel at event time. */
  sourceChannelMembership?: boolean;
  member?: Promise<SlackMember>;
  botUserId: string;
  transport: SlackTransport;
  stores: AppStores;
}): Promise<ResolvedAgentRoutingActor> {
  const member = await (input.member ?? input.transport.lookupMember(input.userId));
  let principal: AuthPrincipal | undefined;
  let identity: IdentityResolution | undefined;
  let fullMember = false;
  const provisioned = await provisionSlackInteractionMember({
    identity: input.stores.identity,
    slackTeamId: input.workspaceId,
    botUserId: input.botUserId,
    user: {
      id: member.id,
      teamId: member.teamId,
      displayName: member.displayName ?? member.name,
      email: member.email,
      deleted: member.deleted,
      bot: member.bot,
      appUser: member.appUser,
      restricted: member.restricted,
      ultraRestricted: member.ultraRestricted,
      stranger: member.stranger,
    },
  });
  if (
    'resolution' in provisioned && provisioned.resolution &&
    (provisioned.outcome === 'active' || provisioned.outcome === 'provisioned') &&
    provisioned.resolution.membership.status === 'active'
  ) {
    fullMember = true;
    identity = provisioned.resolution;
    principal = {
      userId: provisioned.resolution.user.id,
      membershipId: provisioned.resolution.membership.id,
      organizationId: provisioned.resolution.membership.organizationId,
      role: provisioned.resolution.membership.role,
      authenticatorKind: 'slack_event',
      credentialId: `slack:${input.workspaceId}:${input.userId}`,
      correlationId: `slack-event:${input.workspaceId}:${input.userId}`,
      machine: false,
    };
  }
  const channelMember = input.channelId && slackInteractionMayUseGrantedChannel(provisioned)
    ? input.sourceChannelMembership === true ||
      await input.transport.channelHasMember(input.channelId, input.userId)
    : false;
  return {
    routing: {
      channelMember,
      fullMember,
    },
    ...(principal ? { principal } : {}),
    ...(identity ? { identity } : {}),
    ...(member.timezone ? { requesterTimezone: member.timezone } : {}),
  };
}

export async function resolvedAgentAvatarUrl(
  agent: ResolvedAssignment['agent'],
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  publicUrl?: Promise<string | undefined>,
): Promise<string | undefined> {
  // Every admitted turn and App Home seed passes here first, with the
  // request's (or the state store's local) stores: the one backfill point.
  const origin = avatarNeedsPublicUrl(agent, platformEnv)
    ? await (publicUrl ?? resolveSlackPublicUrl(platformEnv, stores.settings, stores.identity))
    : undefined;
  return agentAvatarUrlForPresentation(agent, origin, agentAvatarInstallation(platformEnv));
}

function avatarNeedsPublicUrl(agent: ResolvedAssignment['agent'], platformEnv: PlatformEnv | undefined): boolean {
  return !agent.slackPresence?.avatar.url || Boolean(agentAvatarInstallation(platformEnv));
}

export async function postAgentRoutingFeedback(input: {
  turn: NormalizedSlackTurn;
  surface: AssignmentSurface;
  result: Exclude<AgentRoutingResult, { kind: 'ignore' | 'routed' }>;
  client: ReturnType<typeof createSlackWebClient>;
  /** The Agent app bots this delivery answers for: a thread reply naming one names its Agent. */
  appBotUserIds?: readonly string[];
}): Promise<void> {
  const denial = input.result.kind === 'denied' ? input.result : undefined;
  const alternatives = denial?.alternatives.length
    ? ` Available here: ${denial.alternatives.map(({ handle }) => `@${handle}`).join(', ')}.`
    : '';
  const text = denial?.reason === 'temporarily_unavailable'
    ? 'That Agent address could not be verified right now. Try again.'
    : denial?.reason === 'not_workspace_wide'
      ? 'Only Agents everyone in this workspace can use answer in group DMs.'
      : `That Agent is not available here.${alternatives}`;
  if (slackConversationKind(input.turn) === 'mpim') {
    // Only the asker hears why, in their thread; a reaction asked nothing.
    if (input.turn.source === 'reaction_added') return;
    await input.client.chat.postEphemeral({
      channel: input.turn.channelId,
      user: input.turn.userId,
      ...(input.turn.threadTs !== input.turn.messageTs ? { thread_ts: input.turn.threadTs } : {}),
      text,
    });
    return;
  }
  if (input.surface === 'channel') {
    // Explicit base-app and Agent-handle mentions receive a private denial.
    // Ambient roots remain silent, and a denied Agent never becomes visible
    // through the alternatives list.
    const explicitAgentMention = input.turn.source === 'agent_mention' ||
      (input.turn.source === 'implicit_thread_reply' && !turnRequiresOwnedThread(input.turn, input.appBotUserIds));
    if (input.turn.source !== 'app_mention' && !explicitAgentMention) return;
    await input.client.chat.postEphemeral({
      channel: input.turn.channelId,
      user: input.turn.userId,
      text,
    });
    return;
  }
  await input.client.chat.postMessage({
    channel: input.turn.channelId,
    thread_ts: input.turn.threadTs,
    text,
  });
}

async function replyToRefusedMessageOnce(
  state: SlackStateStore,
  msgKey: string,
  reply: () => Promise<void>,
): Promise<void> {
  const key = `${msgKey}:routing-reply`;
  if (!(await state.claim(key))) return;
  try {
    await reply();
  } catch (error) {
    await state.release(key).catch(() => undefined);
    throw error;
  }
}

/** What routing and the Agent's configuration settled for a turn before anything is claimed. */
interface RoutedAdmission {
  assignment: ResolvedAssignment;
  routedBaseAssignment: ResolvedAssignment | undefined;
  /** A mention of a different Agent hands the thread over: no mid-run 👀 (R12). */
  routedHandoff: boolean;
  agentRoutingActor: ResolvedAgentRoutingActor | undefined;
  agentSourceVisibility: 'public' | 'private' | undefined;
  liveChannelName: string | undefined;
  /** Slack said the bot that heard this turn is not in its Channel; unverified is not the same. */
  hearingBotNotInChannel: boolean;
  routedReads: {
    activeWork: Promise<boolean>;
    proposal?: ReturnType<typeof resolveHostSlackManagementProposal>;
    publicUrl?: Promise<string | undefined>;
  } | undefined;
}

/**
 * Route the turn to an Agent and resolve the configuration it runs with.
 * Undefined when no Agent takes it: ignored, refused (with any feedback
 * already sent), or without a usable assignment.
 */
export async function resolveAdmissionAssignment(input: {
  admission: SlackTurnAdmission;
  resolvedBotUserId: string;
  /** Web Chat's bound client cannot list the requester's Slack channels. */
  placementFacts: AgentPlacementSource;
  runtimeTransport: SlackTransport;
  runtimeClient: ReturnType<typeof createSlackWebClient>;
  member: ReturnType<SlackTransport['lookupMember']>;
  conversation: SlackConversation | undefined;
  surface: AssignmentSurface;
  channelFacts: Promise<SlackConversation> | undefined;
  state: SlackStateStore;
  evtKey: string;
  msgKey: string;
  threadKey: string;
}): Promise<RoutedAdmission | undefined> {
  const { turn, installation, stores, platformEnv, execution, ui, ask, siblingBotUserIds, appBots } = input.admission;
  const {
    resolvedBotUserId, runtimeTransport, runtimeClient, member, conversation, surface, channelFacts,
    state, evtKey, msgKey, threadKey,
  } = input;
  let assignment: ResolvedAssignment;
  let routedBaseAssignment: ResolvedAssignment | undefined;
  // A mention of a different Agent hands the thread over: no mid-run 👀 (R12).
  let routedHandoff = false;
  let agentRoutingActor: ResolvedAgentRoutingActor | undefined;
  let agentSourceVisibility: 'public' | 'private' | undefined;
  let liveChannelName: string | undefined;
  // Slack said the bot that heard this turn is not in its Channel; unverified is not the same.
  let hearingBotNotInChannel = false;
  let routedReads: {
    activeWork: Promise<boolean>;
    proposal?: ReturnType<typeof resolveHostSlackManagementProposal>;
    publicUrl?: Promise<string | undefined>;
  } | undefined;
  // e. Resolve the config for this turn before canonical admission acquires
  //    the claims. A failure here must not release keys owned by a concurrent
  //    sibling event or Slack retry. Reaction events that cannot resolve a
  //    Slack target are consumed above as transport noise, before config work.
  //    Every newly admitted event resolves current configuration. The durable
  //    TurnJob below freezes that result for retries and an in-flight response;
  //    a later event in the same Slack thread resolves again. Channels remain
  //    fail-closed and never fall through to the global direct-message default.
  try {
    const store = stores.config;
      agentRoutingActor = await resolveAgentRoutingActor({
        workspaceId: turn.workspaceId,
        userId: turn.userId,
        member,
        ...(surface === 'channel' ? { channelId: turn.channelId } : {}),
        ...(surface === 'channel' ? { sourceChannelMembership: true } : {}),
        botUserId: resolvedBotUserId,
        transport: runtimeTransport,
        stores,
      });
      if (conversation?.mpim && conversation.shared) {
        // A group DM shared beyond the workspace gets no Agent's answer.
        agentRoutingActor = {
          ...agentRoutingActor,
          routing: { ...agentRoutingActor.routing, fullMember: false },
        };
      }
      // An Approve or Cancel click answers the Agent that posted the card. A
      // guest's card is answered by that guest, as an ask is.
      const cardAgentId = ui?.surface.namespace === 'host' && ui.surface.spec.kind === 'approval'
        ? ui.surface.agentId
        : undefined;
      const threadAgentId = cardAgentId
        ? (await store.getAgentThreadRoute(turn.workspaceId, turn.channelId, turn.threadTs))?.agentId
        : undefined;
      const guestCardAgentId = threadAgentId && threadAgentId !== cardAgentId ? cardAgentId : undefined;
      const routed = await resolveAgentRoute({
        turn,
        surface,
        actor: agentRoutingActor.routing,
        ...(execution?.agentApp ? { agentApp: execution.agentApp } : {}),
        config: store,
        installation,
        transport: runtimeTransport,
        ...(input.admission.webAgentId !== undefined ? { webAgentId: input.admission.webAgentId } : {}),
        ...(ask?.kind === 'takeover'
          ? { frontDeskAgentId: ask.targetAgentId }
          : ask
            ? { askAgentId: ask.targetAgentId }
            : guestCardAgentId ? { askAgentId: guestCardAgentId } : {}),
        authorizeUserAgent: async (agent) => resolveTurnAgentAccess({
          agent,
          conversation: slackConversationKind(turn),
          workspaceId: turn.workspaceId,
          grants: await store.listAgentChannelGrants(turn.workspaceId),
          actor: privateAgentActor(agentRoutingActor!, turn.userId),
          transport: input.placementFacts,
        }),
        // The bot that heard this message is in the Channel; another is asked about through it. Chickpea's
        // bot answers for an app Agent whose own bot is not there.
        postingBotInChannel: async (agent) => {
          const chickpea = execution?.agentApp ? installation.botUserId : resolvedBotUserId;
          for (const bot of [agentAppPostingBot(agent), chickpea]) {
            if (!bot) continue;
            if (bot === resolvedBotUserId || await runtimeTransport.channelHasMember(turn.channelId, bot)) return true;
          }
          return !chickpea;
        },
        agentAppAnswersHere: (agent) => agentAppAnswersIn(platformEnv, agent, turn.channelId),
        ...(execution?.agentApp && execution.installationBot && installation.botUserId
          ? { chickpeaBotIsIn: () => chickpeaBotIsMember({ botUserId: installation.botUserId!, transport: execution.installationBot! }, turn.channelId) }
          : {}),
      });
      if (routed.kind === 'ignore') {
        if (ask?.kind === 'takeover') ask.outcome = 'silent';
        return;
      }
      if (routed.kind !== 'routed' && ui) return;
      // Only a Channel can have an Agent added to it.
      if (routed.kind === 'not_in_channel' && surface === 'channel') {
        const actor = agentRoutingActor;
        await replyToRefusedMessageOnce(state, msgKey, () => offerAgentForChannel({
          workspaceId: turn.workspaceId,
          channelId: turn.channelId,
          userId: turn.userId,
          ...(turn.threadTs !== turn.messageTs ? { threadTs: turn.threadTs } : {}),
          agent: routed.agent,
          ...(routed.postingBotAbsent ? { postingBotAbsent: true } : {}),
          actor,
          identity: stores.identity,
          transport: runtimeTransport,
          client: runtimeClient,
        }));
        return;
      }
      if (routed.kind !== 'routed' && ask) {
        // The asking Agent's teammates list names whom it can reach; an ask
        // that cannot run here is not answered, and nobody is told in Slack.
        console.info(`[chickpea] host-addressed turn not admitted: ${routed.kind === 'denied' ? routed.reason : routed.kind}`);
        if (ask.kind === 'takeover' && routed.kind === 'denied' && routed.reason === 'handed_off') ask.outcome = 'duplicate';
        return;
      }
      if (routed.kind !== 'routed') {
        // Guests and Slack Connect users are refused before this check and
        // keep today's behaviour.
        if (
          routed.kind === 'denied' &&
          (routed.reason === 'not_available' || routed.reason === 'not_workspace_wide') &&
          agentRoutingActor.routing.fullMember &&
          await refuseIneligibleSlackStop({
            turn,
            evtKey,
            msgKey,
            state,
            config: store,
            client: runtimeClient,
            botUserId: resolvedBotUserId,
            runtimeContract: installation.runtimeContract,
          })
        ) return;
        await replyToRefusedMessageOnce(state, msgKey, () => postAgentRoutingFeedback({
          turn,
          surface,
          result: routed,
          client: runtimeClient,
          appBotUserIds: siblingBotUserIds,
        }));
        return;
      }
      routedHandoff = routed.handoff;
      if (routed.coAddressed) turn.coAddressed = routed.coAddressed;
      let routedAssignment = routed.assignment;
      if (routed.handoffFallbackRequired && routed.previousAgentId && routed.route.handoff) {
        const fallbackContext = await hydrateSlackPublicHandoffFallback(
          runtimeClient,
          turn,
          routed.previousAgentId,
          {
            readGate: createSlackReadGate({
              state,
              workspaceId: turn.workspaceId,
              gated: sharesSlackAppReadBudget({ transportMode: installation.transportMode, env: platformEnv }),
            }),
            ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
            agentAppBots: appBots,
          },
        );
        await store.putAgentThreadRoute({
          workspaceId: routed.route.workspaceId,
          channelId: routed.route.channelId,
          threadTs: routed.route.threadTs,
          agentId: routed.route.agentId,
          agentGeneration: routed.route.agentGeneration,
          ownerIncarnation: routed.route.ownerIncarnation,
          handoff: { ...routed.route.handoff, context: fallbackContext },
        }, routed.route.revision);
        routedAssignment = {
          ...routed.assignment,
          ...(fallbackContext.length ? { handoffContext: fallbackContext } : {}),
        };
      }
      // Routing writes the route before admission, so a redelivered root finds
      // it: the thread is still Chickpea's own, from this very message.
      if (
        !ask && !ui && (routed.source === 'default_agent' || routed.source === 'thread_owner') &&
        turn.source === 'dm_message' && installation.runtimeContract === 'chickpea-v1' &&
        routedAssignment.agentId === CHICKPEA_AGENT_ID && frontDeskConversation(turn)
      ) {
        // Frozen with the turn, so the turn's own retries offer the same Agents.
        const frontDesk = await readFrontDeskDirectory({
          workspaceId: turn.workspaceId,
          channelId: turn.channelId,
          actor: privateAgentActor(agentRoutingActor, turn.userId),
          transport: execution?.placementFacts ?? runtimeTransport,
          config: store,
          settings: stores.settings,
          ...(platformEnv ? { platformEnv } : {}),
        }).catch((err: unknown) => {
          if (isRetryableDependencyFailure(err)) throw err;
          console.warn('[chickpea] front desk list unavailable:', errorFacts(err));
          return undefined;
        });
        if (frontDesk) routedAssignment = { ...routedAssignment, frontDesk };
      }
      routedBaseAssignment = routedAssignment;
      const guestAgent = routedAssignment.threadGuest ? routedAssignment.agent : undefined;
      const snapshotKey = guestAgent ? slackGuestThreadKey(threadKey, guestAgent.id) : threadKey;
      const existingSnapshot = stores.snapshots.get(snapshotKey);
      void existingSnapshot.catch(() => undefined);
      const { routeAssignment, workspaceVendor, selectionFailure } = await import('../config/model-routing.ts');
      // Both possible selections travel in the one read formerly used for funding.
      // A missing answer defers only a turn that needs that provider.
      const choices: ReturnType<typeof store.getModelConnections> = store.getModelConnections?.(platformEnv).catch(() => ({})) ?? Promise.resolve({});
      const [policyAssignment, selections] = await Promise.all([
        resolveModelPolicyForAssignment(routedAssignment, store, stores.settings, process.env, installation, platformEnv, choices),
        choices,
      ]);
      const selection = (vendor: import('../config/model-routing.ts').Vendor) => selections?.[vendor];
      const reader = { getModelConnection: async (vendor: import('../config/model-routing.ts').Vendor) => {
        const view = selection(vendor);
        if (!view) throw await selectionFailure(vendor);
        return view;
      } };
      function attribution(model: string) {
        const provider = model.split('/')[0]!;
        const view = workspaceVendor(provider) ? selection(provider) : undefined;
        if (workspaceVendor(provider) && (view?.method !== 'api_key' || !view.usable)) return Promise.resolve(null);
        return resolveModelCredentialAttribution(model, platformEnv, stores.settings, stores.usage,
          { selectedRef: view?.ref ?? undefined });
      }
      const admittedCredential = hasWorkspaceTurnHost(policyAssignment.model) ? undefined :
        { model: policyAssignment.model, credential: attribution(policyAssignment.model) };
      void admittedCredential?.credential.catch(() => undefined);
      const proposalMembershipId = !ui && !ask && turn.source !== 'reaction_added'
        ? agentRoutingActor.principal?.membershipId
        : undefined;
      routedReads = {
        activeWork: state.isActiveWork(slackAgentThreadKey(turn, routedAssignment)),
        ...(proposalMembershipId
          ? {
              proposal: resolveHostSlackManagementProposal({
                turn,
                assignment: routedAssignment,
                actorMembershipId: proposalMembershipId,
                identity: stores.identity,
                ...(agentRoutingActor.identity ? { knownIdentity: agentRoutingActor.identity } : {}),
                management: stores.management,
              }),
            }
          : {}),
        ...(avatarNeedsPublicUrl(routedAssignment.agent, platformEnv)
          ? { publicUrl: resolveSlackPublicUrl(platformEnv, stores.settings, stores.identity) }
          : {}),
      };
      for (const read of Object.values(routedReads)) {
        void read.catch(() => undefined);
      }
      if (channelFacts) {
        const channel = await channelFacts;
        turn.sharedChannel = channel.shared === true;
        if (channel.member && channel.id === turn.channelId &&
            (channel.contextTeamId === undefined || channel.contextTeamId === turn.workspaceId)) {
          turn.channelMembership = { botUserId: resolvedBotUserId, verifiedAt: Date.now() };
        }
        hearingBotNotInChannel = channel.id === turn.channelId && !channel.member;
        agentSourceVisibility = channel.private ? 'private' : 'public';
        liveChannelName = channel.name;
        if (liveChannelName && routedAssignment.channelLabel !== liveChannelName) {
          // The Slack Channel was renamed after this Agent's grant cached its
          // name. Record the current name on the Channel and all its grants; a
          // failed refresh only leaves the previous labels in place.
          await store.refreshChannelLabel(turn.workspaceId, turn.channelId, liveChannelName)
            .catch(() => undefined);
        }
      } else {
        agentSourceVisibility = 'private';
      }
      const snapshot = await getOrReplaceSnapshotForRoute(
        stores.snapshots,
        snapshotKey,
        guestAgent
          ? {
              agentId: guestAgent.id,
              agentGeneration: guestAgent.configurationGeneration ?? guestAgent.revision,
              modelAttribution: policyAssignment.modelAttribution,
            }
          : { ...routed.route, modelAttribution: policyAssignment.modelAttribution },
        () => effectiveSlackConfigFromAssignment(policyAssignment),
        Date.now,
        existingSnapshot,
      );
      // A thread snapshot freezes the model. The workspace selects its payer
      // for this new job before any API attribution for that model.
      const workspace = await admitWorkspaceTurn(snapshot, platformEnv);
      const frozenAssignment = workspace ?? await routeAssignment(
        await withAdmittedModelCredential(snapshot, platformEnv, stores,
          snapshot.model === admittedCredential?.model ? admittedCredential :
            { model: snapshot.model, credential: attribution(snapshot.model) }),
        reader, platformEnv, turn,
      );
      // The thread snapshot freezes model policy. Each new workspace job
      // needs the current channel revision, after any label refresh above.
      const channel = workspace?.workspaceTurnKey && surface === 'channel'
        ? await store.getChannel(turn.workspaceId, turn.channelId) : undefined;
      assignment = {
        ...frozenAssignment,
        ...(channel?.revision && { channelRevision: channel.revision }),
        ...(routedAssignment.runtimeContract
          ? { runtimeContract: routedAssignment.runtimeContract }
          : {}),
        ...(routedAssignment.ownerIncarnation
          ? { ownerIncarnation: routedAssignment.ownerIncarnation }
          : {}),
        ...(routedAssignment.handoffContext?.length
          ? { handoffContext: routedAssignment.handoffContext }
          : {}),
        ...(routedAssignment.interactionMode
          ? { interactionMode: routedAssignment.interactionMode }
          : {}),
        ...(routedAssignment.threadGuest ? { threadGuest: true as const } : {}),
        ...(routedAssignment.teammates?.length
          ? { teammates: routedAssignment.teammates }
          : {}),
        ...(routedAssignment.frontDesk ? { frontDesk: routedAssignment.frontDesk } : {}),
      };
  } catch (err) {
    // A model that cannot resolve is NOT fail-closed: admit with a best-effort
    // assignment so the turn still delivers the sanitized provider-failure
    // final (no snapshot is written — a misconfigured-model thread has no
    // usable config to freeze). Everything else (unassigned/disabled channel,
    // disabled DM default) is fail-closed and stays silent.
    if (err instanceof ModelResolutionError) {
      if (!routedBaseAssignment) return;
      const { modelProblem } = await import('../routines/execution-failure.ts');
      const cause = modelProblem(err);
      assignment = { ...routedBaseAssignment, ...(cause && { modelProblem: cause, modelUnavailable: true }) };
      const webSend = isWebConversationId(turn.channelId) && input.admission.web?.send;
      const { agent } = assignment;
      if (err.repair?.status === 'unsupported' && agent.kind === 'user' && agent.model) {
        // The catalog rejected this pin before it could freeze its attribution.
        assignment.modelAttribution = { source: 'pinned', providerId: err.repair.providerId };
        if (webSend) assignment.model = agent.model;
      }
      if (cause && webSend) agentSourceVisibility = 'private';
    } else if (isRetryableDependencyFailure(err)) {
      // A rate-limited or unreachable Slack/gateway lookup (users.info,
      // conversations.info, ...) or a transient store disconnect is not a
      // configuration decision. Nothing was claimed yet, so throwing lets the
      // durable gateway inbox retry this delivery with backoff instead of
      // completing it; a Slack retry would otherwise dedupe as a duplicate
      // and the mention would be lost.
      console.warn('[chickpea] turn admission deferred:', errorFacts(err));
      throw err;
    } else {
      console.error('[chickpea] no assignment for turn:', errorFacts(err));
      // Fail-closed with feedback: the channel stays silent, but the person
      // who explicitly mentioned the bot gets an ephemeral pointer at /admin.
      // Detached so the events ack is not delayed by the Slack Web API call.
      return;
    }
  }
  return {
    assignment,
    routedBaseAssignment,
    routedHandoff,
    agentRoutingActor,
    agentSourceVisibility,
    liveChannelName,
    hearingBotNotInChannel,
    routedReads,
  };
}

/**
 * R3 across a handoff: whether the sender may use `agentId`, the Agent whose
 * run a stop or check-in reached, by the rule routing applies to a reply of
 * theirs to it in this thread. An Agent that no longer exists is a no; a
 * retryable lookup failure throws.
 */
export async function mayUseRunningSlackAgent(input: {
  agentId: string;
  turn: NormalizedSlackTurn;
  surface: AssignmentSurface;
  actor: ResolvedAgentRoutingActor;
  config: AppStores['config'];
  placementFacts: AgentPlacementSource;
}): Promise<boolean> {
  const { turn, config, actor } = input;
  const agent = await config.getAgent(input.agentId).catch((err: unknown) => {
    if (isRetryableDependencyFailure(err)) throw err;
    return undefined;
  });
  return mayUseThreadAgent({
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    agent,
    surface: input.surface,
    actor: actor.routing,
    config,
    authorizeUserAgent: async (candidate) => resolveTurnAgentAccess({
      agent: candidate,
      conversation: slackConversationKind(turn),
      workspaceId: turn.workspaceId,
      grants: await config.listAgentChannelGrants(turn.workspaceId),
      actor: privateAgentActor(actor, turn.userId),
      transport: input.placementFacts,
    }),
  });
}

/**
 * A thread's snapshot keeps its configuration, not its model credential: each
 * turn takes the credential current when it is admitted, and its TurnJob keeps
 * that one for retries. An older snapshot's first-turn credential is dropped.
 */
export async function withAdmittedModelCredential<T extends Pick<ResolvedAssignment, 'modelCredential' | 'modelRoute'> & { model: string }>(
  config: T,
  platformEnv: PlatformEnv | undefined,
  stores: Pick<AppStores, 'settings' | 'usage'>,
  admitted?: { model: string; credential: ReturnType<typeof resolveModelCredentialAttribution> },
): Promise<Omit<T, 'modelCredential'> & Pick<ResolvedAssignment, 'modelCredential'>> {
  const { modelCredential: _snapshotCredential, ...current } = config;
  const modelCredential = await (admitted?.model === config.model
    ? admitted.credential
    : resolveModelCredentialAttribution(config.model, platformEnv, stores.settings, stores.usage, { modelRoute: config.modelRoute }));
  return modelCredential ? { ...current, modelCredential } : current;
}

/**
 * Whether a turn continues only a thread an Agent already owns. A reaction
 * or a plain reply does; a reply that names an Agent's handle does not: it
 * addresses that Agent directly, like a root mention, so "@oncall what is
 * this?" under an alert nobody has answered reaches @oncall. Routing still
 * decides which Agent that is and whether it may work in this channel.
 */
export function turnRequiresOwnedThread(
  turn: Pick<NormalizedSlackTurn, 'source' | 'text'>,
  /** The Agent app bots this delivery answers for: naming one addresses its Agent. */
  appBotUserIds: readonly string[] = [],
): boolean {
  if (turn.source === 'reaction_added') return true;
  return turn.source === 'implicit_thread_reply' && parseAgentUserGroupMentions(turn.text).length === 0 &&
    !mentionsSlackBot(turn.text, appBotUserIds);
}
