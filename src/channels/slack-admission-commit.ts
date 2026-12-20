import { permitsContributor, type TurnPayer } from '../slack/turn-payer.ts';
import type { SlackSpeaker } from '../slack/speaker.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { AssignmentSurface } from '../config/resolver.ts';
import { type TurnJob, tagStateStub } from '../config/state-rpc.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { classifySlackInteraction } from '../slack/interaction-intent.ts';
import { type SlackAdmissionTruth, prepareSlackShadowAdmission } from '../slack/work-admission.ts';
import { createSlackWebClient, sanitizeError } from '../slack/run-turn.ts';
import { slackConversationKind } from '../slack/thread-key.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { wakeNodeTurnRelay } from '../slack/node-turn-relay.ts';
import { slackSemanticActivityStatusEnabled } from '../slack/semantic-status-flag.ts';
import { recordAcceptedSlackHumanMessage } from '../slack/public-context.ts';
import {
  type SlackCanonicalAdmissionInput,
  type SlackStateStore,
  selectSlackPresentationOwner,
  slackSessionGenerationFromTimestamp,
} from '../slack/claim-store.ts';
import type { TurnMidRunReceipt, TurnSteeringInterception } from '../slack/turn-job-types.ts';
import { addSlackReceiptReaction, removeSlackReaction } from '../slack/web-client-presenter.ts';
import { ownBotClient } from '../slack/agent-apps/index.ts';
import { AGENT_ASK_TURN_LIMIT } from '../slack/agent-asks.ts';
import { selectSlackExecutionAuthority } from '../work/authority.ts';
import { opaqueId } from '../work/admission.ts';
import { DEFAULT_EGRESS_POLICY } from '../config/egress.ts';
import { emitManagementMetric } from '../management/telemetry.ts';
import { admitSlackBrowserActionReply } from '../slack/browser-action-admission.ts';
import { retireApprovalSurfacesForTypedAnswer, surfaceMessenger } from '../slack/ui/host-surfaces.ts';
import { initialActivityStatus } from '../activity/status.ts';
import {
  DUPLICATE,
  NOT_ADMITTED,
  SlackDurableEnqueueError,
  type SlackEventExecution,
  type SlackTurnAdmission,
  type SlackTurnAdmissionOutcome,
} from './slack-admission-contract.ts';
import { type SlackSteeringAdmission, releaseSteeringMessage, settleSlackSteering } from './slack-steering.ts';
import { recordInteractionClassifierUsage } from './slack-admission-classifier.ts';

/**
 * Another delivery of a message whose first Agent's turn is queued. The
 * delivery that admitted it may have stopped before admitting the other
 * Agents the message named, so this admits each one not queued yet; a
 * delivery after one that finished adds nothing. A message whose claims a
 * stop or a refusal took has no first turn queued, and so no others.
 */
async function resumeCoAddressedTurns(input: {
  admission: Pick<SlackTurnAdmission, 'turn' | 'admitCoAddressedTurns'>;
  state: SlackStateStore;
  msgKey: string;
}): Promise<void> {
  const { state } = input;
  const { turn } = input.admission;
  if (turn.coAddressed?.position !== 0 || !state.turnJobView) return;
  const queued = async (turnJobId: string) => (await state.turnJobView!(turnJobId)).status !== 'missing';
  if (!(await queued(input.msgKey))) return;
  await input.admission.admitCoAddressedTurns(queued);
}

/**
 * Add an admitted message a person typed to its thread's public record. The
 * turn runs either way; without the row, later turns read no copy of the
 * message, and the front desk reads it as deleted and hands it to no Agent.
 */
async function recordAcceptedMessage(...args: Parameters<typeof recordAcceptedSlackHumanMessage>): Promise<void> {
  await recordAcceptedSlackHumanMessage(...args).catch((err: unknown) => {
    console.error(
      '[chickpea] accepted Slack message was not added to public context; later turns will not see it, ' +
        'and the front desk will not hand it to an Agent:',
      sanitizeError(err),
    );
  });
}

/**
 * Claim a decided turn and hand its TurnJob to the queue: canonical
 * admission where the turn is eligible for it, the legacy claims otherwise.
 */
export async function commitTurnAdmission(input: {
  payer: TurnPayer | undefined;
  admission: SlackTurnAdmission;
  assignment: ResolvedAssignment;
  admissionTruth: SlackAdmissionTruth;
  evtKey: string;
  msgKey: string;
  threadKey: string;
  surface: AssignmentSurface;
  liveChannelConfig: boolean;
  slackClient: ReturnType<typeof createSlackWebClient>;
  /** The bot that answers this run, as admission stamped it on the turn. */
  speaker: SlackSpeaker;
  steering: SlackSteeringAdmission | undefined;
  midRun: { threadKey: string; receipt: TurnMidRunReceipt } | undefined;
  mayUseRunningAgent(agentId: string): Promise<boolean>;
  deterministicCommand: boolean;
  /** A message a person typed: neither a click nor a host-addressed turn. */
  typedByPerson: boolean;
  promotedDecisionKey: string | undefined;
  promotedClassifierUsage:
    | { classification: Awaited<ReturnType<typeof classifySlackInteraction>>; requestedModel: string | null }
    | undefined;
  assignmentAvatarUrl: string | undefined;
  declinedProposalId: string | undefined;
  browserActionAnswered: Awaited<ReturnType<typeof admitSlackBrowserActionReply>> | undefined;
}): Promise<SlackTurnAdmissionOutcome> {
  const { turn, installation, stores, platformEnv, execution, ui, ask } = input.admission;
  const {
    assignment, admissionTruth, evtKey, msgKey, threadKey, surface, liveChannelConfig, slackClient, midRun,
    mayUseRunningAgent, deterministicCommand, typedByPerson, promotedDecisionKey, promotedClassifierUsage,
    assignmentAvatarUrl,
  } = input;
  let { steering } = input;
  const state = stores.slackState;
  let claimsHeldByCanonicalAdmission = false;
  // Without canonical admission the turn takes its claims itself.
  const claimLegacyTurn = async (): Promise<boolean> => {
    if (await state.claim(evtKey)) {
      if (await state.claim(msgKey)) return true;
      await state.release(evtKey);
    }
    if (ask?.kind === 'takeover') {
      ask.outcome = 'duplicate';
      return false;
    }
    logTurnAlreadyAdmitted(assignment.agentId, execution);
    await resumeCoAddressedTurns({ admission: input.admission, state, msgKey });
    return false;
  };
  let canonicalRunId: string | undefined;
  let canonicalTurnJob: TurnJob | undefined;
  let midRunReceipt: TurnMidRunReceipt | undefined;
  // Slack removes only the caller's own reaction, and the run removes the 👀 with its speaker's token.
  const midRunReceiptClient = async () => {
    const { speaker } = input;
    if (speaker.kind !== 'own_bot' || execution?.botUserId === speaker.botUserId) return slackClient;
    return ownBotClient(platformEnv, turn.workspaceId, assignment.agent.id, speaker);
  };
  // Canonical Work admission stores a concrete configured model. A missing
  // model is an operator configuration error, but it must still follow the
  // established legacy turn path so Slack receives one sanitized failure
  // instead of an intake exception and silence.
  let modelReadyForCanonicalAdmission = true;
  modelReadyForCanonicalAdmission = Boolean(turn.managementApprovalProposalId) ||
    Boolean(assignment.model && assignment.modelAttribution);

  // Promotion can re-resolve the assignment after the first admission check.
  const { payer } = input;
  if ((payer?.reason && (ask || isWebConversationId(turn.channelId))) ||
      (!permitsContributor(payer, assignment.agentId, turn) &&
        !(deterministicCommand && (await import('../slack/turn-commands.ts')).isHostOnlySlackCommand(turn)))) return NOT_ADMITTED;
  // A web conversation admits through its own store method, which the legacy claim path never reaches.
  const webTurn = isWebConversationId(turn.channelId);
  const recordHumanMessage = typedByPerson || (ui !== undefined && !webTurn);
  if (webTurn && !(admissionTruth.eligible && modelReadyForCanonicalAdmission)) return NOT_ADMITTED;
  // A click resolves its surface inside canonical admission, atomically with
  // its TurnJob; it never takes the legacy claim path that could not.
  if (ui && !(admissionTruth.eligible && modelReadyForCanonicalAdmission)) return NOT_ADMITTED;
  // An ask is admitted canonically or not at all: its limit is counted there.
  // A takeover has no limit and has already moved the thread, so it goes on
  // as a mention of its Agent would.
  if (ask?.kind === 'ask' && !(admissionTruth.eligible && modelReadyForCanonicalAdmission)) {
    console.info('[chickpea] host-addressed turn not admitted: not_eligible');
    return NOT_ADMITTED;
  }
  if (admissionTruth.eligible && modelReadyForCanonicalAdmission) {
    emitManagementMetric('live_revision.admission', {
      surface,
      action: surface === 'channel' && !liveChannelConfig ? 'snapshot' : 'live',
      outcome: 'admitted',
    });
    const selectedExecution = selectSlackExecutionAuthority({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      assignment,
      egressPolicy: DEFAULT_EGRESS_POLICY,
      legacyOnlyTurn: deterministicCommand,
      ...(platformEnv ? { env: platformEnv } : {}),
    });
    const admission = prepareSlackShadowAdmission({
      turn,
      assignment,
      sourceVisibility: admissionTruth.sourceVisibility,
      admittedAt: Date.now(),
      executionAuthority: selectedExecution.authority,
    });
    canonicalTurnJob = {
      id: msgKey,
      evtKey,
      msgKey,
      turn,
      assignment,
      runId: admission.run.id,
      executionAuthority: admission.run.executionAuthority,
    };
    const sessionGeneration = slackSessionGenerationFromTimestamp(turn.messageTs);
    const owner = selectSlackPresentationOwner({
      installationHealth: installation.health,
      agentId: assignment.agent.id,
      agentName: assignment.agent.name,
      speaker: input.speaker,
      conversationKind: slackConversationKind(turn),
      ...(assignmentAvatarUrl ? { avatarUrl: assignmentAvatarUrl } : {}),
      ...(assignment.agent.slackPresence
        ? { slackPresence: assignment.agent.slackPresence }
        : {}),
    });
    const admittedActivity = initialActivityStatus(
      turn.interactionIntent?.disposition === 'work'
        ? turn.interactionIntent.checklist
        : undefined,
      turn.text,
    );
    const semanticActivityEnabled = slackSemanticActivityStatusEnabled(platformEnv);
    // A stop or check-in the thread's run took is settled outside the catch:
    // a failure there has given the claims back already, for the gateway's
    // retry. When its run ended meanwhile, the message is admitted again as
    // an ordinary turn, its claims given back first since the admission
    // takes them itself.
    for (;;) {
      let steered: TurnSteeringInterception | undefined;
      try {
        const canonical: SlackCanonicalAdmissionInput = {
          evtKey,
          msgKey,
          threadKey,
          admission,
          turnJob: canonicalTurnJob,
          ...(steering ? { steering } : {}),
          ...(midRun ? { midRun } : {}),
          ...(ask?.turn.agentAsk ? { agentAskLimit: AGENT_ASK_TURN_LIMIT } : {}),
          presentation: {
            schemaVersion: 3,
            root: {
              workspaceId: turn.workspaceId,
              channelId: turn.channelId,
              threadTs: turn.threadTs,
              requesterUserId: turn.userId,
            },
            owner,
            sessionGeneration,
            ...(semanticActivityEnabled
              ? {
                  currentActivity: {
                    kind: admittedActivity.kind,
                    action: admittedActivity.action,
                    object: admittedActivity.object,
                    family: admittedActivity.family,
                    phase: admittedActivity.phase,
                    generation: sessionGeneration,
                    sequence: 1,
                    operation: {
                      operationId: opaqueId(
                        'activity',
                        `${admission.run.id}:${canonicalTurnJob.id}:1`,
                      ),
                      certainty: 'pending' as const,
                    },
                  },
                }
              : {}),
            ...(turn.interactionIntent?.disposition === 'work'
              ? { taskLabels: turn.interactionIntent.checklist }
              : {}),
          },
          ...(ui
            ? {
                uiSurfaceClaim: {
                  surfaceId: ui.surface.id,
                  namespace: ui.surface.namespace,
                  resolution: {
                    byUserId: turn.userId,
                    at: Date.now(),
                    choice: ui.choice,
                    ...(ui.values?.length ? { values: ui.values } : {}),
                    // The run this press starts, so get_agent_run can follow the press to it.
                    turnJobId: canonicalTurnJob.id,
                  },
                },
              }
            : {}),
        };
        if (execution?.timing) execution.timing.transaction = Date.now();
        // A web conversation admits through its own store method; a refusal is left on the admission.
        const result = webTurn
          ? await (await import('../web-chat/turn-fence.ts')).admitWebCanonically(state, input.admission.web ??= {}, canonical)
          : await state.admitCanonical(canonical);
        if (execution?.timing) execution.timing.committed = Date.now();
        if (!result.claimed) {
          if (input.admission.web?.refusal) return NOT_ADMITTED;
          if (ui) {
            ui.outcome = 'answered';
          } else if (ask?.kind === 'takeover') {
            // One hand-off per message: a retry, a second click, or a click
            // after the hand-off finds this message's takeover claimed.
            ask.outcome = 'duplicate';
          } else {
            logTurnAlreadyAdmitted(assignment.agentId, execution);
            await resumeCoAddressedTurns({ admission: input.admission, state, msgKey });
          }
          return DUPLICATE;
        }
        if ('agentAskLimitReached' in result) {
          if (ask?.kind === 'ask' && ask.onLimitReached && slackClient) await ask.onLimitReached(slackClient).catch(() => {
            console.warn('[chickpea] agent ask pause note was not posted');
          });
          return NOT_ADMITTED;
        }
        if ('agentAskCoalesced' in result) {
          console.info('[chickpea] agent ask joined the asked Agent\'s queued turn');
          return NOT_ADMITTED;
        }
        if ('steered' in result) {
          steered = result.steered;
        } else {
          if (ui) ui.outcome = 'admitted';
          claimsHeldByCanonicalAdmission = true;
          canonicalRunId = result.admission.run.id;
          if (result.midRunReceipt) midRunReceipt = midRun?.receipt;
        }
      } catch (err) {
        if (webTurn) {
          // A web turn has no legacy lane: the transaction rolled back, and the caller may send again.
          console.error('[chickpea] web conversation admission failed:', sanitizeError(err));
          (input.admission.web ??= {}).refusal = 'failed';
          return NOT_ADMITTED;
        }
        if (admission.run.executionAuthority === 'ledger') {
          // A selected canary must never fall back across authority lanes. The
          // transaction rolled its claims back, so Slack may safely redeliver.
          if (execution?.durableIngress) {
            console.error('[chickpea] ledger Work admission failed: durable_ingress_failure');
          } else {
            console.error('[chickpea] ledger Work admission failed:', sanitizeError(err));
          }
          if (promotedDecisionKey) await state.release(promotedDecisionKey);
          // An ask's own retry loop is its redelivery.
          if (execution?.enqueueTurn || execution?.durableIngress || ask) {
            throw new SlackDurableEnqueueError('Canonical Work admission failed.');
          }
          return NOT_ADMITTED;
        }
        if (ui) {
          console.error('[chickpea] Slack click admission failed:', sanitizeError(err));
          return NOT_ADMITTED;
        }
        if (ask) {
          // Never the uncounted legacy path: the claims rolled back, so the
          // ask's own retry may admit it again.
          console.error('[chickpea] agent ask admission failed:', sanitizeError(err));
          throw new SlackDurableEnqueueError('Agent ask admission failed.');
        }
        // U3 is deliberately observational. Preserve the existing product path
        // while surfacing a body-free operator gap for follow-up.
        console.error('[chickpea] shadow Work admission failed:', sanitizeError(err));
        if (!(await claimLegacyTurn())) return DUPLICATE;
      }
      if (!steered) break;
      const settled = await settleSlackSteering({
        decision: steered,
        request: steering!,
        keys: [evtKey, msgKey],
        mayUse: mayUseRunningAgent,
        turn,
        state,
        client: slackClient!,
        platformEnv,
      });
      if (settled !== 'ended') return NOT_ADMITTED;
      await releaseSteeringMessage(state, evtKey, msgKey);
      steering = undefined;
      // The run ended, so the stop took nothing: the message counts once its own turn is admitted.
      delete input.admission.web?.stored;
    }
  } else if (!(await claimLegacyTurn())) {
    return DUPLICATE;
  }

  if (steering && !claimsHeldByCanonicalAdmission) {
    // The legacy lane (no canonical admission) holds the claims already. Its
    // enqueue below is a separate write, so a stop racing the thread's first
    // message may queue behind it there; the canonical lane decides both in
    // one transaction. A run that ended while the sender was checked against
    // it leaves the message to that enqueue, as with nothing running.
    const decision = await state.steerTurn?.(steering).catch((err: unknown) => {
      console.warn('[chickpea] steering decision failed:', sanitizeError(err));
      return undefined;
    });
    if (decision && decision.outcome !== 'enqueue') {
      const settled = await settleSlackSteering({
        decision,
        request: steering,
        keys: [evtKey, msgKey],
        mayUse: mayUseRunningAgent,
        turn,
        state,
        client: slackClient!,
        platformEnv,
      });
      if (settled !== 'ended') return NOT_ADMITTED;
    }
  }
  if (midRun && !claimsHeldByCanonicalAdmission) {
    // The legacy lane's enqueue below is a separate write: a run that ends in
    // between leaves this message a 👀 its own turn reuses and removes.
    const decision = await state.steerTurn?.({ kind: 'message', threadKey: midRun.threadKey })
      .catch(() => undefined);
    if (decision?.outcome === 'enqueue' && decision.undelivered) midRunReceipt = midRun.receipt;
  }

  const durableCanonicalTurnJob = canonicalRunId ? canonicalTurnJob : undefined;
  const admitted: SlackTurnAdmissionOutcome = {
    kind: 'admitted',
    turnJobId: msgKey,
    ...(canonicalRunId ? { runId: canonicalRunId } : {}),
  };

  if (promotedClassifierUsage) {
    await recordInteractionClassifierUsage({
      turn,
      assignment,
      ...promotedClassifierUsage,
      surface,
      stores,
      platformEnv,
      ...(canonicalRunId ? { runId: canonicalRunId } : {}),
    });
  }

  // f. The old HTTP self-call — and the Host-derived origin trust it forced,
  //    since Slack signatures don't cover Host — is gone: the agent prompt
  //    now dispatches through the durable Flue 2 adapter with the
  //    platform env captured at the top of this handler, so there is no
  //    origin to spoof or configure.

  // g. Mark this thread as started so its later implicit replies are admitted
  //    (mentions and DMs both open a thread the app owns). Registered
  //    pre-turn (before runTurn) on purpose: it admits implicit replies that
  //    arrive while the root turn is still in flight, matching the old lane's
  //    session-created-before-provider-call semantics. A failed turn leaves
  //    the thread registered (only the claims are released, for retry).
  if (!claimsHeldByCanonicalAdmission) await state.start(threadKey);
  // In a web conversation a step is answered, and a change set declined, only by the admission's transaction.
  const declinedProposalId = webTurn && !input.admission.web?.declined ? undefined : input.declinedProposalId;
  const answeredProposalId = turn.managementApprovalProposalId ?? declinedProposalId;
  const browserActionAnswered = webTurn && !input.admission.web?.browserAnswered ? undefined : input.browserActionAnswered;
  if (!ui && slackClient && (answeredProposalId || browserActionAnswered)) {
    // A typed approve, decline or stop settles the card offering the same choice.
    await retireApprovalSurfacesForTypedAnswer({
      state,
      messenger: surfaceMessenger(slackClient, turn.channelId),
      scope: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: assignment.agent.id },
      match: {
        ...(answeredProposalId ? { proposalId: answeredProposalId } : {}),
        ...(browserActionAnswered ? { browserActionId: browserActionAnswered.id } : {}),
      },
      resolution: {
        byUserId: turn.userId,
        at: Date.now(),
        choice: declinedProposalId || browserActionAnswered?.kind === 'stopped' ? 1 : 0,
      },
    }).catch(() => {
      console.warn('[chickpea] typed approval did not retire its card');
    });
  }
  const marksActiveWork = turn.interactionIntent?.disposition === 'work';
  if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, true);

  // h. Persist the turn before starting the target-owned durable driver.
  //    - NODE wakes its SQLite-backed relay after either canonical admission
  //      or a legacy fallback enqueue.
  //    - CLOUDFLARE cannot drive a turn inside the events
  //      invocation's `waitUntil` is cancelled ~30s after the response
  //      (tail-log-confirmed), killing any longer model turn. So the handler
  //      ENQUEUES the job into the state Durable Object (a canonical
  //      admission RPC does it itself) — awaited, so the job + armed alarm
  //      are durable BEFORE the ack (milliseconds) — and the DO's
  //      alarm() runs the SAME runTurn with the platform's 15-minute wall-time
  //      budget. The claims are already held; each driver owns terminal claim
  //      release and preserves any admitted Flue envelope for reattachment.
  if (isCloudflareTarget()) {
    // id = msgKey: the message claim key already dedupes the app_mention +
    // message fan-out, so keying the job by it makes the enqueue idempotent.
    const job: TurnJob = durableCanonicalTurnJob ?? {
      id: msgKey,
      evtKey,
      msgKey,
      turn,
      assignment,
      ...(midRunReceipt ? { midRunReceipt } : {}),
    };
    // An ask admitted inside the state store enqueues into its own queue
    // whatever the installation's transport; the stub is for a Worker.
    const enqueueTurn = execution?.enqueueTurn ?? ask?.enqueueTurn;
    if (execution?.timing) execution.timing.enqueue = Date.now();
    const enqueued = enqueueTurn
      ? await enqueueTurn(job)
      : durableCanonicalTurnJob
        ? { ok: true as const, value: null }
        : await tagStateStub(platformEnv).enqueueTurn(job);
    if (execution?.timing) execution.timing.enqueued = Date.now();
    if (!enqueued.ok) {
      // Enqueue failed before anything ran: free the claims so a Slack
      // redelivery can re-drive, and stay silent.
      await state.release(evtKey);
      await state.release(msgKey);
      if (promotedDecisionKey) await state.release(promotedDecisionKey);
      if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, false);
      console.error('[chickpea] enqueue turn failed:', enqueued.error.message);
      throw new SlackDurableEnqueueError(enqueued.error.message);
    }
    if (ask?.kind === 'ask') ask.onQueued?.();
    if (midRunReceipt && slackClient) {
      await addMidRunReaction({ client: midRunReceiptClient, state, jobId: job.id, receipt: midRunReceipt });
    }
    if (recordHumanMessage) {
      await recordAcceptedMessage(stores.config, turn, assignment, input.admission.files);
    }
    if (ask?.kind === 'takeover') ask.outcome = 'admitted';
    await input.admission.admitCoAddressedTurns();
    return admitted;
  }
  if (!durableCanonicalTurnJob) {
    try {
      const enqueued = await state.enqueueTurn?.({
        id: msgKey,
        evtKey,
        msgKey,
        turn,
        assignment,
        ...(midRunReceipt ? { midRunReceipt } : {}),
      });
      if (enqueued === undefined) {
        throw new Error('Node turn store is unavailable.');
      }
    } catch (err) {
      // Persistence failed before a durable driver owned the turn. Release the
      // claims and active-work marker so Slack can safely redeliver it.
      await state.release(evtKey);
      await state.release(msgKey);
      if (promotedDecisionKey) await state.release(promotedDecisionKey);
      if (marksActiveWork) await state.setActiveWork(threadKey, msgKey, false);
      if (execution?.durableIngress) {
        console.error('[chickpea] Node turn enqueue failed: durable_ingress_failure');
      } else {
        console.error('[chickpea] Node turn enqueue failed:', sanitizeError(err));
      }
      if (execution?.durableIngress) {
        throw new SlackDurableEnqueueError('Node turn persistence failed.');
      }
      return NOT_ADMITTED;
    }
  }
  if (ask?.kind === 'ask') ask.onQueued?.();
  if (midRunReceipt && slackClient) {
    await addMidRunReaction({ client: midRunReceiptClient, state, jobId: msgKey, receipt: midRunReceipt });
  }
  if (recordHumanMessage) {
    await recordAcceptedMessage(stores.config, turn, assignment, input.admission.files);
  }
  if (ask?.kind === 'takeover') ask.outcome = 'admitted';
  await input.admission.admitCoAddressedTurns();
  const wake = wakeNodeTurnRelay(platformEnv).catch((err) => {
    if (execution?.durableIngress) {
      console.error('[chickpea] node turn wake failed: durable_ingress_failure');
    } else {
      console.error('[chickpea] node turn wake failed:', sanitizeError(err));
    }
  });
  // A host-addressed turn is admitted from inside another turn's admission
  // or run: waiting for the relay here could hold the next Agent's admission
  // until earlier turns finish. A web turn's request answers once the turn is
  // queued, so the panel can show it running and offer Stop.
  if (execution?.durableIngress || ask || webTurn) {
    void wake;
    return admitted;
  }
  await wake;
  return admitted;
}

/**
 * A routed turn whose Slack event, or another delivery of its message (the
 * same mention heard by a second bot), was admitted already. Nothing more is
 * posted for it, so the operator log is where a turn that never runs shows.
 */
function logTurnAlreadyAdmitted(agentId: string, execution: SlackEventExecution | undefined): void {
  console.info({
    event: 'chickpea.turn.not_admitted',
    reason: 'already_admitted',
    agentId,
    delivery: execution?.agentApp ? 'agent_app' : 'installation',
  });
}

/**
 * Add the mid-run 👀 whose receipt admission recorded with the message's
 * TurnJob (R12, KTD9). The receipt already says Chickpea's own, so the queued
 * turn reuses it and its finish, or a stop that drops it, removes it. When
 * Slack does not create the reaction here (Chickpea's is already there,
 * Slack refuses it, or the bot that answers the run cannot be reached), the
 * receipt is corrected so nothing ever removes a 👀 Chickpea did not add. Best effort: the admitted turn never depends on it.
 */
async function addMidRunReaction(
  input: Omit<MidRunReaction, 'client'> & { client(): Promise<MidRunReaction['client'] | undefined> },
): Promise<void> {
  let client: MidRunReaction['client'] | undefined;
  let added: { name: string; created: boolean } | undefined;
  try {
    client = await input.client();
    if (client) added = await addSlackReceiptReaction(client, 'seen_mid_run', input.receipt);
  } catch {
    console.warn('[chickpea] mid-run reaction failed');
  }
  if (client && added?.created) {
    await removeLateMidRunReaction({ ...input, client }, added.name);
    return;
  }
  try {
    await input.state.recordSlackInteractionProgress?.(input.jobId, {
      acknowledgment: {
        ...input.receipt, created: false, cleanup: 'done', reaction: 'seen_mid_run',
      },
    });
  } catch {
    console.warn('[chickpea] mid-run reaction receipt was not corrected');
  }
}

interface MidRunReaction {
  client: Pick<ReturnType<typeof createSlackWebClient>, 'reactions'>;
  state: SlackStateStore;
  jobId: string;
  receipt: TurnMidRunReceipt;
}

/**
 * The receipt is written before Slack adds the 👀, so what removes it (a stop
 * that drops the message, or the turn's own finish) can run first: Slack
 * answers `no_reaction`, that counts as removed, and the late 👀 would stay.
 * Once Slack says the 👀 is Chickpea's, read the row again; when it has left
 * the queue (dropped, delivered or gone) or its receipt is already finished,
 * take that 👀 off the recorded message at once. A row still queued keeps it
 * for its turn. When a run already read the message, its 👍 is the receipt
 * now: only the late 👀 comes off. Only where the state store serves its
 * rows here (Node, and the Cloudflare state store's own gateway intake).
 */
async function removeLateMidRunReaction(input: MidRunReaction, name: string): Promise<void> {
  if (!input.state.turnJobView) return;
  try {
    const view = await input.state.turnJobView(input.jobId);
    const settled = view.status === 'done' || view.status === 'error' || view.status === 'missing';
    const acknowledgment = view.job?.progress.slackInteraction?.acknowledgment;
    const read = acknowledgment?.read === 'done';
    if (!settled && !read && acknowledgment?.cleanup !== 'done') return;
    await removeSlackReaction(input.client, name, input.receipt);
    if (read) return;
    await input.state.recordSlackInteractionProgress?.(input.jobId, {
      acknowledgment: {
        ...input.receipt, name, created: true, cleanup: 'done', reaction: 'seen_mid_run',
      },
    });
  } catch {
    console.warn('[chickpea] a late mid-run reaction was not removed');
  }
}
