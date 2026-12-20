import { permitsContributor, turnPayer } from '../slack/turn-payer.ts';
import { admissionSpeaker, agentSlackAppsHost } from '../slack/agent-apps/index.ts';
import { provisionSlackInteractionMember } from '../auth/slack-admission.ts';
import { resolveEffectiveSlackConfig } from '../config/effective-config.ts';
import { resolveModelCredentialAttribution } from '../config/model-credential-refs.ts';
import { liveChannelConfigurationEnabled } from '../config/live-channel-config.ts';
import { getOrCreateSnapshot } from '../config/snapshot-store.ts';
import { webConversationIsDmShaped } from '../slack/conversation-kind.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { bindWebConversation } from '../slack/web-conversation-binding.ts';
import { getWebChatStore } from '../config/state-backend.ts';
import { frontDeskTakeoverKey } from '../slack/front-desk.ts';
import {
  classifySlackInteraction,
  resolveImmediateSlackInteractionIntent,
  shouldResolveSlackManagementApproval,
  slackSteeringCommand,
} from '../slack/interaction-intent.ts';
import { parseMemoryCommand } from '../memory/commands.ts';
import { parseRoutineCommand } from '../routines/command-routing.ts';
import { isRoutineSlackTurn } from '../routines/slack-context.ts';
import {
  type SlackAdmissionTruth,
  resolveSlackAdmissionTruth,
  slackAdmissionTruthReader,
} from '../slack/work-admission.ts';
import { createSlackWebClient, sanitizeError } from '../slack/run-turn.ts';
import { slackAgentThreadKey, slackConversationKind, slackThreadKey, slackTurnSurface } from '../slack/thread-key.ts';
import { agentSlackAddress } from '../slack/agent-app-bots.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import { slackMidRunReceipt } from '../slack/web-client-presenter.ts';
import { createDirectSlackTransport } from '../slack/transport/direct.ts';
import { ownerUserGroupToken } from '../slack/user-group-authority.ts';
import {
  type SlackChannel as SlackConversation,
  type SlackTransport,
  isRetryableDependencyFailure,
} from '../slack/transport/types.ts';
import { isHandedBackTurn } from '../slack/agent-asks.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { resolveTypedSlackManagementApproval } from '../management/slack-approval.ts';
import { admitSlackBrowserActionReply } from '../slack/browser-action-admission.ts';
import { authorizeUiResponse } from '../slack/ui/authorize.ts';
import { refreshLegacyAgentAvatar } from '../slack/agent-presence/avatar-assets.ts';
import {
  NOT_ADMITTED,
  SlackDurableEnqueueError,
  type SlackTurnAdmission,
  type SlackTurnAdmissionOutcome,
  askMessageKey,
} from './slack-admission-contract.ts';
import {
  acquireCandidateClassifier,
  classifyCandidateTurn,
  recordInteractionClassifierUsage,
} from './slack-admission-classifier.ts';
import { commitTurnAdmission } from './slack-admission-commit.ts';
import {
  mayUseRunningSlackAgent,
  resolveAdmissionAssignment,
  resolvedAgentAvatarUrl,
  turnRequiresOwnedThread,
  withAdmittedModelCredential,
} from './slack-admission-route.ts';
import { slackSteeringRequest, steerTopLevelDirectMessage } from './slack-steering.ts';

/**
 * Admit one normalized turn: resolve its requester, route it to an Agent,
 * check that person's access, decide what only admission may decide (a
 * command, an approval, a stop), then claim it and queue its TurnJob.
 */
export async function admitSlackTurn(input: SlackTurnAdmission): Promise<SlackTurnAdmissionOutcome> {
  const {
    turn, installation, stores, credentials, platformEnv, execution, ui, ask, siblingBotUserIds, threadRoute,
  } = input;
  const resolvedBotUserId = input.botUserId;
  if (!webConversationIsDmShaped(turn.channelId, slackConversationKind(turn))) {
    console.warn('[chickpea] turn not admitted: a web conversation is a DM');
    return NOT_ADMITTED;
  }
  if (ui) {
    turn.uiResponse = {
      surfaceId: ui.surface.id,
      namespace: ui.surface.namespace,
      kind: ui.surface.spec.kind,
      choice: ui.choice,
      ...(ui.values?.length ? { values: ui.values } : {}),
    };
  }
  const timing = execution?.timing;
  if (timing) timing.normalized = Date.now();
  const state = stores.slackState;
  const liveChannelConfig = liveChannelConfigurationEnabled(platformEnv);
  const candidateTurn = turn.source === 'reaction_added';
  let threadKey = slackThreadKey(turn);

  // d. Claim BOTH the event id and the (channel, message-ts) so the
  //    app_mention + message fan-out for a single mention replies once.
  const evtKey = `evt:${input.eventId}`;
  // Several Agents can answer one message (asked by a reply, or mentioned
  // together by a person): each Agent's turn on it is its own.
  const msgKey = ask
    ? ask.kind === 'takeover'
      ? frontDeskTakeoverKey(turn.channelId, turn.messageTs)
      : ask.messageKey ?? askMessageKey(turn.channelId, turn.messageTs, ask.targetAgentId)
    : `msg:${turn.channelId}:${turn.messageTs}`;

  const installationTransport = execution?.transport ?? (
    credentials.botToken ? createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, stores.settings)) : undefined
  );
  const installationClient = execution?.client ?? (
    credentials.botToken ? createSlackWebClient(credentials.botToken) : undefined
  );
  const web = isWebConversationId(turn.channelId) ? input.web : undefined;
  if (isWebConversationId(turn.channelId)) {
    // The whole chat rule, before anything reads the turn's text.
    if (!web || !installationTransport) return NOT_ADMITTED;
    const { authorizeWebAdmission } = await import('../web-chat/turn-fence.ts');
    if (!(await authorizeWebAdmission(input, web, installationTransport))) return NOT_ADMITTED;
  }
  // The turn's own calls go to its conversation; Chickpea's access check keeps the installation's placement facts.
  const { transport: runtimeTransport, client: runtimeClient } = installationTransport && installationClient
    ? await bindWebConversation(
        { transport: installationTransport, client: installationClient, botUserId: resolvedBotUserId },
        turn.workspaceId,
        turn.channelId,
        () => stores.webChat ?? getWebChatStore(platformEnv),
      )
    : { transport: installationTransport, client: installationClient };
  if (turn.source === 'reaction_added') {
    if (!runtimeClient || !(await resolveReactionTargetContext(turn, runtimeClient))) {
      await state.claim(evtKey);
      await state.claim(msgKey);
      return NOT_ADMITTED;
    }
    threadKey = slackThreadKey(turn);
  }

  // Implicit thread replies require a thread this app already started (a
  // prior mention/DM). An unknown thread key produces nothing on the wire
  // (S13). With the file-backed state store the registry survives restarts;
  // `:memory:` keeps the old process-local semantics. Checked before any
  // claim, or any Slack read, so a dropped reply stays fully silent.
  if (
    !ask &&
    turnRequiresOwnedThread(turn, siblingBotUserIds) &&
    !(await threadRoute(turn.channelId, turn.threadTs))
  ) {
    return NOT_ADMITTED;
  }
  if (!runtimeTransport || !runtimeClient || !resolvedBotUserId) return NOT_ADMITTED;
  const member = runtimeTransport.lookupMember(turn.userId).then(async person => {
    const at = Date.now();
    if (!web) await import('../slack/actor-name.ts').then(m => m.noteActor(turn, person, at)).catch(() => undefined);
    return person;
  });
  void member.catch(() => undefined);
  let conversation: SlackConversation | undefined;
  try {
    conversation = await resolveTurnConversation(turn, runtimeTransport);
  } catch (err) {
    if (isRetryableDependencyFailure(err)) throw err;
    console.warn('[chickpea] turn conversation unavailable:', sanitizeError(err));
    return NOT_ADMITTED;
  }
  const surface = slackTurnSurface(turn);
  const channelFacts = surface !== 'channel'
    ? undefined
    : conversation ? Promise.resolve(conversation) : runtimeTransport.lookupChannel(turn.channelId);
  void channelFacts?.catch(() => undefined);

  if (timing) timing.conversation = Date.now();
  const routed = await resolveAdmissionAssignment({
    admission: input,
    resolvedBotUserId,
    runtimeTransport,
    runtimeClient,
    member,
    conversation,
    surface,
    channelFacts,
    state,
    evtKey,
    msgKey,
    threadKey,
  });
  if (timing) timing.routed = Date.now();
  if (!routed) return NOT_ADMITTED;
  let { assignment } = routed;
  const {
    routedBaseAssignment,
    routedHandoff,
    agentRoutingActor,
    agentSourceVisibility,
    liveChannelName,
    hearingBotNotInChannel,
    routedReads,
  } = routed;

  // Direct-message assignments are intentionally live rather than snapshotted,
  // so attach the same non-secret credential attribution at admission time.
  // A model-resolution error still follows the existing sanitized-failure path.
  let { payer } = routed;
  const { admissionJudges, approvalTurn, fundedAssignment } = await import('../slack/turn-funding.ts');
  const { localOnly, classify, approve } = admissionJudges(payer);
  if (!payer && !assignment.modelCredential) {
    try {
      if (assignment.model) {
        const modelCredential = await resolveModelCredentialAttribution(
          assignment.model,
          platformEnv,
          stores.settings,
          stores.usage,
        );
        if (modelCredential) assignment = { ...assignment, modelCredential };
      }
    } catch {
      // Reporting enrichment cannot change whether the turn is admitted.
    }
  }
  if (
    assignment.runtimeContract === 'chickpea-v1' &&
    slackConversationKind(turn) === 'im' &&
    turn.messageTs === turn.threadTs
  ) {
    // A user-Agent root is a new owned conversation, not an invitation to
    // hydrate unrelated Agent roots from the shared base-app DM history. A
    // group DM root reads the group's recent messages, as a Channel root does.
    turn.contextMode = 'thread';
  }
  // Resolve actor/source truth only after assignment succeeds. This keeps an
  // unassigned channel's established zero-Slack-API behavior intact while
  // still authorizing before any canonical content or Run is written.
  const { botToken } = credentials;
  const slackClient = runtimeClient;
  threadKey = slackAgentThreadKey(turn, assignment);
  turn.activeWorkAtAdmission = await (routedReads?.activeWork ?? state.isActiveWork(threadKey));
  const commandAddress = {
    botUserId: resolvedBotUserId,
    ...agentSlackAddress(assignment.agent),
  };
  // A message a person typed: neither a click nor an Agent's ask. Only such
  // a message can run a command, approve, stop, check in, or answer a
  // browser step; an Agent's words never do, whatever they say.
  const typedByPerson = !ui && !ask;
  let deterministicCommand = typedByPerson && (Boolean(parseMemoryCommand(turn.text)) ||
    (isRoutineSlackTurn(turn) && Boolean(parseRoutineCommand(turn.text, commandAddress))));
  let admissionTruth: SlackAdmissionTruth = {
    eligible: false,
    reason: 'slack_truth_unavailable',
  };
  let admittedActorMembershipId = agentRoutingActor?.principal?.membershipId;
  let admittedIdentity = agentRoutingActor?.identity;
  let admittedRequesterTimezone = agentRoutingActor?.requesterTimezone;
  if (agentRoutingActor && agentSourceVisibility) {
    admissionTruth = {
      eligible: true,
      reason: 'eligible',
      sourceVisibility: agentSourceVisibility,
      actorTrustTier: 'member',
    };
  } else if (botToken && resolvedBotUserId) {
    try {
      admissionTruth = await resolveSlackAdmissionTruth(
        turn,
        resolvedBotUserId,
        slackAdmissionTruthReader(botToken),
        async (user) => {
          admittedRequesterTimezone = user.timezone;
          const authControl = await stores.identity.getAuthControl();
          // Slack can be connected before the workspace Owner finishes the
          // separate product-auth handoff. Preserve that setup/runtime lane;
          // automatic member authority begins only once Slack auth is active.
          if (authControl?.authMode !== 'slack_active') return true;
          const member = await provisionSlackInteractionMember({
            identity: stores.identity,
            slackTeamId: turn.workspaceId,
            botUserId: resolvedBotUserId,
            user,
          });
          if (
            'resolution' in member && member.resolution &&
            (member.outcome === 'provisioned' || member.outcome === 'active') &&
            member.resolution.membership.status === 'active'
          ) {
            admittedActorMembershipId = member.resolution.membership.id;
            admittedIdentity = member.resolution;
          }
          return member.outcome === 'provisioned' || member.outcome === 'active';
        },
      );
    } catch (error) {
      if (payer && isRetryableDependencyFailure(error)) throw error;
      // Shadow truth is observational in U3. A transient resolver failure must
      // not change the established Slack execution path before authority cutover.
    }
  }
  if (admissionTruth.eligible && admittedRequesterTimezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: admittedRequesterTimezone });
      turn.requesterTimezone = admittedRequesterTimezone;
    } catch { /* Do not infer a timezone from invalid profile data. */ }
  }
  if (admissionTruth.eligible && admittedActorMembershipId) {
    turn.actorMembershipId = admittedActorMembershipId;
  }

  if (timing) timing.principal = Date.now();
  // Check the freshly resolved principal, never an identity copied by a host ask.
  if (payer && (admissionTruth.reason === 'slack_truth_unavailable' ||
      (admissionTruth.eligible && !admittedActorMembershipId))) {
    throw new SlackDurableEnqueueError('Engine requester could not be verified.');
  }
  if (web && payer && !payer.route) return NOT_ADMITTED;
  const hostOnly = payer && !permitsContributor(payer, assignment.agentId, {
    userId: turn.userId, actorMembershipId: admittedActorMembershipId,
  });
  if (payer && (!admissionTruth.eligible || (hostOnly && (web || ask || candidateTurn || turn.setupWake ||
      (ui && ui.surface.namespace !== 'host'))))) {
    if (ask?.kind === 'takeover') ask.outcome = 'silent';
    // Each later mention still goes through its own admission.
    if (turn.coAddressed?.position === 0) await input.admitCoAddressedTurns();
    return NOT_ADMITTED;
  }

  // A click is structured data: it never enters the typed approve/stop
  // matching below. Only a host-namespace click on a live host record can
  // stamp an approval, and only after the clicker passed the gate above.
  if (ui) {
    const refusal = admissionTruth.eligible && !candidateTurn
      ? await authorizeUiResponse({
          admission: ui,
          turn,
          assignment,
          actorMembershipId: admittedActorMembershipId,
          stores,
          ...(web ? { web } : {}),
        })
      : 'unavailable';
    if (refusal) {
      ui.outcome = refusal;
      return NOT_ADMITTED;
    }
    turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
    if (turn.managementApprovalProposalId) deterministicCommand = true;
    else if (hostOnly) {
      const claimed = await state.executeUiSurface?.({
        kind: 'claim_surface', id: ui.surface.id, namespace: 'host',
        resolution: { byUserId: turn.userId, at: Date.now(), choice: ui.choice },
      });
      ui.outcome = claimed?.kind === 'surface' && claimed.surface ? 'admitted' : 'answered';
      return NOT_ADMITTED;
    }
  }

  // An exact "approve" or "stop" answers a browser step this Agent is holding
  // for the same person in the same thread. It is checked before management
  // approvals because it is bound to this thread, and the Agent then runs
  // with the reply (the approved step is bound to this message).
  const browserActionAnswered = typedByPerson && admissionTruth.eligible && !candidateTurn
    ? await admitSlackBrowserActionReply({
        turn,
        assignment,
        settings: stores.settings,
        actorMembershipId: admittedActorMembershipId,
        address: commandAddress,
        // In a web conversation the admission's own transaction answers the step.
        ...(web || hostOnly ? { peek: true } : {}),
      })
    : undefined;
  if (web && browserActionAnswered?.reply) web.browserReply = browserActionAnswered.reply;

  // A stop phrase or check-in typed alone is decided at admission, outside
  // the thread's queue, so it reaches a running (even a stuck) run without a
  // model (KTD1). A plain "stop" that answered a browser step above keeps
  // that meaning (R21). A message addressed to a different Agent (or to
  // @Chickpea in another Agent's thread) hands the thread over and is not
  // steering: routing checked the sender against the new Agent only, and a
  // stop must come from someone who may use the running one (R3). A click or
  // form answer on an interactive surface is never steering. The phrase is
  // read even where steering does not act on it, because a stop phrase handed
  // to another Agent, or heard with no Slack client, is still never an answer
  // to a waiting change.
  const steeringPhrase = typedByPerson ? slackSteeringCommand(turn.text, commandAddress) : undefined;
  const steeringCommand = steeringPhrase && !browserActionAnswered && !candidateTurn && !routedHandoff && slackClient
    ? steeringPhrase
    : undefined;
  // A web conversation is one thread: its first message steers there, inside its own admission.
  if (steeringCommand && slackClient && !web && slackConversationKind(turn) === 'im' &&
      turn.messageTs === turn.threadTs) {
    await steerTopLevelDirectMessage({
      command: steeringCommand,
      turn,
      evtKey,
      msgKey,
      state,
      client: slackClient,
      platformEnv,
    });
    return NOT_ADMITTED;
  }
  // Bound to the routed Agent: another Agent's run (the previous owner's,
  // after a handoff) is steered only once the sender may use that Agent (R3).
  let steering = steeringCommand
    ? slackSteeringRequest(steeringCommand, turnStopThreadKey(turn, assignment), turn, assignment.agentId)
    : undefined;
  const mayUseRunningAgent = (agentId: string) => agentRoutingActor && runtimeTransport
    ? mayUseRunningSlackAgent({
        agentId,
        turn,
        surface,
        actor: agentRoutingActor,
        config: stores.config,
        placementFacts: execution?.placementFacts ?? installationTransport!,
      })
    : Promise.resolve(false);
  if (hostOnly && (steering || browserActionAnswered)) {
    const { settleMemberControl } = await import('./slack-member-control.ts');
    await settleMemberControl({
      input, assignment, evtKey, msgKey, slackClient, steering, mayUseRunningAgent, browserActionAnswered,
    });
    return NOT_ADMITTED;
  }
  // An eligible message posted while its thread's run is in progress gets
  // Chickpea's 👀 at once, before any model reads it (R12, KTD9). A stop or
  // check-in is answered instead, a reaction or surface click is not a
  // message, and a mention of a different Agent takes the thread over rather
  // than waiting on its run.
  // The receipt is recorded with the message's TurnJob before the reaction is
  // added, so the 👀 always has a turn that removes it.
  const midRun = typedByPerson && !steering && !candidateTurn && !routedHandoff && slackClient
    ? {
        threadKey: turnStopThreadKey(turn, assignment),
        receipt: slackMidRunReceipt({ channelId: turn.channelId, messageTs: turn.messageTs }),
      }
    : undefined;

  // A stop phrase or check-in keeps its host meaning and is never judged.
  const typedApprovalJudged = typedByPerson && !browserActionAnswered && !steeringPhrase &&
    admissionTruth.eligible && Boolean(admittedActorMembershipId);
  const addressed = typedApprovalJudged && !web ? approvalTurn(turn, commandAddress) : turn;
  const typedApproval = typedApprovalJudged && admittedActorMembershipId
    ? await resolveTypedSlackManagementApproval({
        turn: addressed,
        assignment,
        actorMembershipId: admittedActorMembershipId,
        identity: stores.identity,
        ...(admittedIdentity ? { knownIdentity: admittedIdentity } : {}),
        management: stores.management,
        ...(routedReads?.proposal ? { proposal: routedReads.proposal } : {}),
        latestAgentTurnMessageTs: async (query) => await state.latestAgentTurnMessageTs?.(query),
        ...(web ? { declineAtAdmission: true } : {}),
        // A web send's words answer a change set only as a message its conversation holds, stored under the chat rule.
        ...(web ? {
          bind: async (proposalId: string) => (await import('../web-chat/turn-fence.ts')).storeWebSend(state, web, turn, proposalId),
        } : {}),
        judge: async (reply) => {
          const requestedModel = assignment.model ?? null;
          const judgment = await approve({ ...reply, requestedModel }, {
            env: platformEnv,
            settings: stores.settings,
            // A web send's message is held for its one reader by the store.
            ...(web ? {} : { once: () => state.claim(`approval:${msgKey}`) }),
          });
          if (!localOnly) await recordInteractionClassifierUsage({
            turn,
            assignment,
            classification: judgment,
            requestedModel,
            surface,
            stores,
            platformEnv,
            operation: 'management_approval',
          }).catch(() => {
            console.warn('[chickpea] approval judgment usage was not recorded');
          });
          // Only a direct reply to the latest proposal reaches this judge.
          // An unclear answer grants nothing, but it still deserves a reply.
          if (judgment.approval === 'other') turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
          return judgment.approval;
        },
      }).catch((err: unknown) => {
        // An exact approval fails the turn as before; other wording stays conversation.
        if (shouldResolveSlackManagementApproval(addressed.text)) throw err;
        console.warn('[chickpea] typed approval was not judged:', sanitizeError(err));
        return undefined;
      })
    : undefined;
  if (web?.refusal) return NOT_ADMITTED;
  if (typedApproval?.kind === 'approve') {
    turn.managementApprovalProposalId = typedApproval.proposalId;
    turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
    deterministicCommand = true;
  }
  // A typed reply that left a change set waiting; the read began at routing.
  if (typedApprovalJudged && !typedApproval &&
      (await routedReads?.proposal?.catch(() => undefined))?.status === 'pending') {
    turn.managementProposalPending = true;
  }
  const declinedProposalId = typedApproval?.kind === 'decline' ? typedApproval.proposalId : undefined;
  if (web && declinedProposalId) web.declinedProposalId = declinedProposalId;

  if (hostOnly && !(await import('../slack/turn-commands.ts')).isHostOnlySlackCommand(turn, commandAddress)) {
    if (declinedProposalId) {
      const { retireApprovalSurfacesForTypedAnswer, surfaceMessenger } = await import('../slack/ui/host-surfaces.ts');
      await retireApprovalSurfacesForTypedAnswer({
        state, messenger: surfaceMessenger(slackClient, turn.channelId),
        scope: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: assignment.agentId },
        match: { proposalId: declinedProposalId }, resolution: { byUserId: turn.userId, at: Date.now(), choice: 1 },
      });
    }
    if (turn.coAddressed?.position === 0) await input.admitCoAddressedTurns();
    return NOT_ADMITTED;
  }

  // A person handed the thread to another Agent while the chain was out: the
  // answer is already in the thread for that Agent, and nobody is owed it.
  if (turn.agentAsk?.handedBack && assignment.threadGuest === true) {
    console.info('[chickpea] handed-back answer dropped: the thread has a new Agent');
    await state.claim(evtKey);
    await state.claim(msgKey);
    return NOT_ADMITTED;
  }
  // The thread's own Agent, handed a teammate's answer, replies or stays
  // silent: it never opens a checklist or reacts instead.
  const handedBack = isHandedBackTurn(turn, assignment);
  // A setup's wake has no Slack message to react to: it always replies.
  if (handedBack || turn.setupWake) turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
  if (!ui && !deterministicCommand && !browserActionAnswered && !candidateTurn && !handedBack && !turn.setupWake) {
    const immediateIntent = resolveImmediateSlackInteractionIntent({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      eventId: turn.eventId,
      text: turn.text,
      source: turn.source,
      guaranteed: true,
      ...(turn.activeWorkAtAdmission === undefined
        ? {}
        : { activeWork: turn.activeWorkAtAdmission }),
      profileInstructions:
        'instructions' in assignment && typeof assignment.instructions === 'string'
          ? assignment.instructions
          : assignment.agent.instructions,
    });
    if (immediateIntent) turn.interactionIntent ??= immediateIntent;
  }

  // Inbound reactions are candidates, not durable work.
  if (candidateTurn && !admissionTruth.eligible) {
    console.info(
      `[chickpea] Slack candidate denied: ${admissionTruth.reason} (${turn.source})`,
    );
    await state.claim(evtKey);
    await state.claim(msgKey);
    return NOT_ADMITTED;
  }

  let promotedDecisionKey: string | undefined;
  let promotedClassifierUsage:
    | {
        classification: Awaited<ReturnType<typeof classifySlackInteraction>>;
        requestedModel: string | null;
      }
    | undefined;
  if (!deterministicCommand && candidateTurn) {
    const decisionKey = `decision:${msgKey}`;
    if (!(await state.claim(decisionKey))) return NOT_ADMITTED;
    const releaseClassifier = acquireCandidateClassifier(
      `${turn.workspaceId}:${turn.channelId}`,
    );
    if (!releaseClassifier) {
      await state.claim(evtKey);
      await state.claim(msgKey);
      return NOT_ADMITTED;
    }
    try {
      const { classification, requestedModel } = await classifyCandidateTurn(
        turn,
        assignment,
        platformEnv,
        slackClient as ReturnType<typeof createSlackWebClient>,
        {
          config: stores.config,
          classify,
          installation: {
            transportMode: installation.transportMode,
            ...(installation.botUserId ? { botUserId: installation.botUserId } : {}),
          },
        },
      );
      if (classification.intent.disposition === 'ignore') {
        if (!localOnly) await recordInteractionClassifierUsage({
          turn,
          assignment,
          classification,
          requestedModel,
          surface,
          stores,
          platformEnv,
        });
        await state.claim(evtKey);
        await state.claim(msgKey);
        return NOT_ADMITTED;
      }
      turn.interactionIntent = classification.intent;
      promotedDecisionKey = decisionKey;
      if (!localOnly) promotedClassifierUsage = { classification, requestedModel };

      // Candidate classification may take long enough for configuration to
      // change. Re-resolve at promotion; the ensuing TurnJob is the freeze.
      if (surface === 'channel') {
        const funding = await stores.config.getAgentFunding(assignment.agentId);
        payer = turnPayer(platformEnv, assignment.agentId, funding);
        assignment = funding.kind === 'engine' ? fundedAssignment(assignment, funding.modelPin)
          : payer ? assignment : await withAdmittedModelCredential(liveChannelConfig
          ? await resolveEffectiveSlackConfig(turn.workspaceId, turn.channelId, {
              agents: stores.config,
              grants: stores.config,
              settings: stores.settings,
            }, process.env, assignment.agentId, platformEnv)
          : await getOrCreateSnapshot(stores.snapshots, threadKey, () =>
              resolveEffectiveSlackConfig(turn.workspaceId, turn.channelId, {
                agents: stores.config,
                grants: stores.config,
                settings: stores.settings,
              }, process.env, assignment.agentId, platformEnv)), platformEnv, stores);
      }
    } finally {
      releaseClassifier();
    }
  }

  // Keep thread behavior frozen while adopting a migrated legacy avatar for
  // this new turn. The admitted Run still freezes that selection for retries.
  if (routedBaseAssignment) {
    assignment = {
      ...assignment,
      agent: refreshLegacyAgentAvatar(assignment.agent, routedBaseAssignment.agent),
    };
  }
  // A thread snapshot freezes the Channel label from its first turn. This
  // turn's usage names the Channel as Slack calls it now.
  if (liveChannelName && assignment.channelLabel !== liveChannelName) {
    assignment = { ...assignment, channelLabel: liveChannelName };
  }
  const assignmentAvatarUrl = await resolvedAgentAvatarUrl(
    assignment.agent,
    stores,
    platformEnv,
    routedReads?.publicUrl,
  );
  // The bot that answers this run, from where it was heard; routing read the Agent's current presence.
  const liveAgent = routedBaseAssignment?.agent.id === assignment.agent.id ? routedBaseAssignment.agent : assignment.agent;
  turn.speaker = await admissionSpeaker({
    turn,
    agentId: assignment.agent.id,
    // Without the port no Agent app's bot answers.
    presence: agentSlackAppsHost() ? liveAgent.slackPresence : undefined,
    hearing: {
      botUserId: resolvedBotUserId,
      agentApp: Boolean(execution?.agentApp),
      ...(ask && !(ask.kind === 'ask' && ask.dmKnown) ? { byHost: true } : {}),
      ...(hearingBotNotInChannel ? { notInChannel: true } : {}),
      ...(execution?.installationBot && installation.botUserId
        ? { installationBot: { botUserId: installation.botUserId, transport: execution.installationBot } }
        : {}),
    },
    env: platformEnv,
  });
  // Admission marked the Agent app's own DM, which no other bot is in.
  if (slackConversationKind(turn) === 'im' && turn.dmBotUserId !== undefined) {
    assignment = { ...assignment, inAgentAppDm: true };
  }

  if (timing) timing.decision = Date.now();
  return commitTurnAdmission({
    payer,
    admission: input,
    assignment,
    admissionTruth,
    evtKey,
    msgKey,
    threadKey,
    surface,
    liveChannelConfig,
    slackClient,
    speaker: turn.speaker,
    steering,
    midRun,
    mayUseRunningAgent,
    deterministicCommand,
    typedByPerson,
    promotedDecisionKey,
    promotedClassifierUsage,
    assignmentAvatarUrl,
    declinedProposalId,
    browserActionAnswered,
  });
}

/**
 * Slack's facts about a turn's conversation, read once at admission. Slack
 * names no conversation kind on an `app_mention` or a reaction, and a group
 * DM's id (`C…` now, `G…` before) looks like a Channel's, so such a turn in a
 * group DM is marked as one here. A group DM is always read, for whether it
 * is shared beyond the workspace; a Channel's facts serve its later Channel
 * lookup.
 */
export async function resolveTurnConversation(
  turn: NormalizedSlackTurn,
  transport: Pick<SlackTransport, 'lookupChannel'>,
): Promise<SlackConversation | undefined> {
  if (turn.channelType ? turn.channelType !== 'mpim' : turn.channelId.startsWith('D')) return undefined;
  const conversation = await transport.lookupChannel(turn.channelId);
  if (conversation.mpim) turn.channelType = 'mpim';
  turn.sharedChannel = conversation.shared === true;
  return conversation;
}

async function resolveReactionTargetContext(
  turn: NormalizedSlackTurn,
  client: ReturnType<typeof createSlackWebClient>,
): Promise<boolean> {
  const targetTs = turn.reactionTargetTs;
  if (!targetTs) return false;
  try {
    const result = await client.reactions.get({
      channel: turn.channelId,
      timestamp: targetTs,
      full: true,
    });
    const message = result.message as
      | { ts?: unknown; thread_ts?: unknown; text?: unknown }
      | undefined;
    const messageTs = typeof message?.ts === 'string' && message.ts
      ? message.ts
      : targetTs;
    const threadTs = typeof message?.thread_ts === 'string' && message.thread_ts
      ? message.thread_ts
      : messageTs;
    if (typeof message?.text !== 'string' || !message.text.trim()) return false;
    turn.threadTs = threadTs;
    turn.reactionTargetText = message.text.trim();
    return true;
  } catch {
    return false;
  }
}
