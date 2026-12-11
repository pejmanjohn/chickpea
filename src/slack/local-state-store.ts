import type { WorkStoreLogic } from '../work/store.ts';
import type { SlackCanonicalAdmissionInput, SlackStateStore, SlackStateLogic } from './claim-store.ts';
import { deliverDueStopNotices, MAX_TURN_DRAIN_BATCH, type TurnJobStoreLogic } from './turn-jobs.ts';
import type { SlackRunPresentationStoreLogic } from './run-presentations.ts';
import { defaultSlackStatusRegistry } from './status-registry.ts';
import type { UiSurfaceStoreLogic } from './ui/surface-store.ts';
import { BUILD_WEB_CONVERSATION_LEVEL, WEB_TURN_NEEDS_LEVEL } from './web-conversation-support.ts';
import type { WebChatStoreLogic } from '../web-chat/store.ts';

/**
 * Promise-shaped Slack state port for code already running inside the shared
 * state owner. Unlike a generic async wrapper, this adapter composes the raw
 * logic classes that jointly own canonical admission, durable turns, and run
 * presentations. Those collaborators must participate in the same SQLite
 * transaction; omitting them makes follow-up Slack turns fail at admission.
 */
export function localSlackStateStore(input: {
  slack: SlackStateLogic;
  work: WorkStoreLogic;
  turnJobs: TurnJobStoreLogic;
  presentations: SlackRunPresentationStoreLogic;
  uiSurfaces?: UiSurfaceStoreLogic;
  /** Web conversations over the same database. Without them nothing is admitted into one. */
  webChat?: () => Promise<WebChatStoreLogic>;
  /** A level only a test names. */
  webConversationLevel?: number;
}): SlackStateStore {
  const { slack, work, turnJobs, presentations, uiSurfaces } = input;
  return {
    endUnsettledWebTurns: async (startedBefore) => turnJobs.endUnsettledWebTurns(startedBefore),
    retireWebChat: async (request) =>
      input.webChat ? (await input.webChat()).retirement(request, turnJobs) : { op: 'unsupported' },
    admitWebTurn: async (request) => {
      if (!input.webChat || (input.webConversationLevel ?? BUILD_WEB_CONVERSATION_LEVEL) < WEB_TURN_NEEDS_LEVEL) {
        return { ok: false, error: 'unsupported' };
      }
      return (await input.webChat()).admitTurn(request, (admission) =>
        slack.admitCanonicalInTransaction(admission, work, turnJobs, presentations, uiSurfaces));
    },
    claim: async (key) => slack.claim(key),
    release: async (key) => slack.release(key),
    start: async (key) => slack.start(key),
    has: async (key) => slack.has(key),
    isActiveWork: async (key) => slack.isActiveWork(key),
    setActiveWork: async (key, generation, active) =>
      slack.setActiveWork(key, generation, active),
    admitCanonical: async (admission: SlackCanonicalAdmissionInput) =>
      slack.admitCanonical(admission, work, turnJobs, presentations, uiSurfaces),
    admitEdit: async (edit) => slack.admitEdit(edit, work, turnJobs, presentations),
    enqueueTurn: async (job) => turnJobs.enqueue(job),
    steerTurn: async (request, enqueue) => turnJobs.steer(request, enqueue),
    finishTurnStop: async (headId, outcome) =>
      slack.finishTurnStop(headId, outcome, turnJobs, work, presentations),
    foldTurn: async (request) => turnJobs.fold(request),
    turnReadThrough: async (headId) => turnJobs.readThrough(headId),
    runningDirectThreads: async (query) => turnJobs.runningDirectThreadKeys(query),
    // This process's executor (the Node relay, or the state store's alarm)
    // registers its turns' status here, so their run facts live here too.
    runFacts: async (turnJobId) => defaultSlackStatusRegistry.runFactsView(turnJobId),
    resumeTurnAfterOAuth: async (originalTaskId, continuationId) =>
      turnJobs.resumeAfterOAuth(originalTaskId, continuationId),
    pinAgentBinding: async (binding, expected) => turnJobs.pinAgentBinding(binding, expected),
    getAgentBinding: async (continuityKey) => turnJobs.getAgentBinding(continuityKey),
    getBoundRuntimePlan: async (...args) => turnJobs.getBoundRuntimePlan(...args),
    getThreadContinuation: async (...args) => turnJobs.getThreadContinuation(...args),
    stageTurnInput: async (json) => turnJobs.stageTurnInput(json),
    runtimeDrainCounts: async () => turnJobs.runtimeDrainCounts(),
    countPendingDeliveriesForWorkspace: async (workspaceId) =>
      turnJobs.countPendingDeliveriesForWorkspace(workspaceId),
    listPendingTurns: async () => turnJobs.listPending(MAX_TURN_DRAIN_BATCH),
    turnJobView: async (id) => turnJobs.runnerView(id),
    ownBotRun: async (id) => turnJobs.ownBotRun(id),
    // Plain statements around the receiver: no transaction is held across it.
    deliverStopNotices: async (receive) => {
      await deliverDueStopNotices({ turnJobs, receiver: receive });
      return turnJobs.nextStopNoticeDueAt();
    },
    getPendingTurnByRunId: async (runId) => turnJobs.getPendingByRunId(runId),
    freezeRuntimePlan: async (id, candidate) => turnJobs.freezeRuntimePlan(id, candidate),
    prepareFlueDispatch: async (
      id, message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds, workspaceChangeTools,
    ) => turnJobs.prepareFlueDispatch(
      id, message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds, workspaceChangeTools,
    ),
    getTurnEnvelope: async (id) => turnJobs.getTurnEnvelope(id),
    reconcileFlueExistingInstance: async (id, uid) =>
      turnJobs.reconcileFlueExistingInstance(id, uid),
    recordFlueReceipt: async (id, receipt) => turnJobs.recordFlueReceipt(id, receipt),
    recordFlueSettlement: async (id, settlement) =>
      turnJobs.recordFlueSettlement(id, settlement),
    matchFlueObservation: async (instanceId, submissionId) =>
      turnJobs.matchFlueObservation(instanceId, submissionId),
    recordTurnAttempt: async (id, attempts) => turnJobs.recordAttempt(id, attempts),
    recordInteractionIntent: async (id, intent) => {
      turnJobs.recordInteractionIntent(id, intent);
    },
    recordSlackInteractionProgress: async (id, patch) => {
      turnJobs.recordSlackInteractionProgress(id, patch);
    },
    listPendingSlackInteractionCleanups: async () =>
      turnJobs.listPendingSlackInteractionCleanups(MAX_TURN_DRAIN_BATCH),
    hasPendingSlackInteractionCleanup: async () => turnJobs.hasPendingSlackInteractionCleanup(),
    markTurnDelivered: async (id) => slack.endTurn(id, turnJobs, work, presentations),
    markTurnError: async (id) => turnJobs.markError(id),
    markTurnRecoveryRequired: async (id, reason) => turnJobs.markRecoveryRequired(id, reason),
    listTurnRecoveryRequired: async (limit = 50) => turnJobs.listRecoveryRequired(limit),
    retrySlackInstallationRecovery: async (workspaceId) =>
      turnJobs.retrySlackInstallationRecovery(workspaceId),
    resolveTurnRecoveryRequired: async (id) => turnJobs.resolveRecoveryRequired(id),
    getRunPresentation: async (runId) => presentations.get(runId),
    listProposalApprovalTurns: async (input) => turnJobs.listProposalApprovalTurns(input),
    latestAgentTurnMessageTs: async (input) => turnJobs.latestAgentTurnMessageTs(input),
    typedSlackMessage: async (input) => turnJobs.typedSlackMessage(input),
    getLatestThreadSessionGeneration: async (root) =>
      presentations.getLatestThreadSessionGeneration(root),
    transitionRunPresentation: async (transition) => presentations.transition(transition),
    reserveSlackAppend: async (workspaceId) => presentations.reserveAppend(workspaceId),
    slackAppendCooldownUntil: async (workspaceId) => presentations.appendCooldownUntil(workspaceId),
    applySlackAppendCooldown: async (workspaceId, retryAfterMs) =>
      presentations.applyAppendCooldown(workspaceId, retryAfterMs),
    reserveSlackActivityStatus: async (workspaceId) =>
      presentations.reserveActivityStatus(workspaceId),
    applySlackActivityStatusCooldown: async (workspaceId, retryAfterMs) =>
      presentations.applyActivityStatusCooldown(workspaceId, retryAfterMs),
    reserveSlackRead: async (workspaceId, method) =>
      presentations.reserveSlackRead(workspaceId, method),
    applySlackReadCooldown: async (workspaceId, method, retryAfterMs) =>
      presentations.applySlackReadCooldown(workspaceId, method, retryAfterMs),
    listRunPresentationsForRepair: async (limit = 50) =>
      presentations.listAutoRepairableV3(limit),
    maintainRunPresentations: async (limit = 100) => presentations.maintain(limit),
    summarizeRunPresentations: async (workspaceId) => presentations.summarize(workspaceId),
    ...(uiSurfaces
      ? { executeUiSurface: async (request: Parameters<UiSurfaceStoreLogic['execute']>[0]) => uiSurfaces.execute(request) }
      : {}),
    discardTurn: async (id) => turnJobs.discard(id),
  };
}
