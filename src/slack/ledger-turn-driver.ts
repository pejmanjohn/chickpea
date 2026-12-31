import { confirmWorkspaceRedelivery, workspaceTurnRecovery } from './workspace-turn-host.ts';
import { TurnFailureLog } from './turn-failure.ts';
import type { WebClient } from '@slack/web-api';

import { reportInteractiveDelivery } from '../config/hosted-activity.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import { getConfigStore, getIdentityStore, getSettingsStore, getWebChatStore, type AppStores, type PlatformEnv } from '../config/state-backend.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { givenUpRecoveryText } from '../usage/run-settlement.ts';
import type { UsageStore } from '../usage/types.ts';
import { opaqueId } from '../work/admission.ts';
import type { RunDriverHandlerResult } from '../work/driver.ts';
import type {
  InteractiveRunClaim,
  RunRecord,
  WorkStore,
} from '../work/types.ts';
import type { SlackPublicDelivery } from './public-context.ts';
import { runTurn, type RunTurnOptions } from './run-turn.ts';
import {
  deliverPersistedSlackPayload,
  rejectedFileFallbackPayload,
  parseSlackDeliveryRef,
  PersistedSlackDeliveryError,
  type PersistedSlackDeliveryReceipt,
} from './web-client-presenter.ts';
import {
  MAX_POST_DISPATCH_ATTEMPTS,
  MAX_TURN_ATTEMPTS,
  type PendingTurnJob,
} from './turn-jobs.ts';
import {
  isWebTurnRefusal,
  logWebTurnNotRunnable,
  logWebTurnRefused,
  WEB_TURN_REFUSED_REASON,
  webTurnAwaitsSupport,
  webTurnSupport,
  webWaitOpen,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
  WEB_CONVERSATION_UNSUPPORTED_REASON,
} from './web-conversation-support.ts';
import type { NormalizedSlackTurn } from './types.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type {
  FlueDispatchReceiptV1,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
  FrozenRuntimePlanDecision,
  SlackThreadContinuation,
} from './turn-job-types.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { slackAgentThreadKey } from './thread-key.ts';
import {
  cacheSlackInstallationExecutionContexts,
  effectiveTurnSlackInstallationId,
  normalizeSlackInstallationExecutionError,
  ownBotRun,
  resolveSlackInstallationExecutionContext,
  verifySlackInstallationTurnAccess,
  type SlackInstallationAccessVerifier,
  type SlackInstallationExecutionContext,
  type SlackInstallationContextResolver,
  type SlackInstallationExecutionResolver,
} from './installation-execution.ts';
import { withWebConversationBinding } from './web-conversation-binding.ts';
import { recordSlackInstallationUnavailable } from './installation-observability.ts';
import type { SlackInteractionIntent } from './interaction-intent.ts';
import type { SlackInteractionProgressPatch } from '../config/state-rpc.ts';
import { AgentPromptFailure, WebTurnUnstaged, type SlackFlueDispatchState } from './flue-dispatch.ts';
import {
  abandonTerminalSlackPresentationBestEffort,
  hasRetryableTerminalRepair,
  postRecoveryNoticeBestEffort,
  repairTerminalSlackPresentation,
} from './presentation-repair.ts';
import { SlackAgentViewPresentation, type SlackPresentationStatePort } from './agent-view-presentation.ts';
import type {
  SlackPresentationMutation,
  SlackRunPresentation,
} from './run-presentations.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';

type MaybePromise<T> = T | Promise<T>;

interface LedgerSlackTurnStore {
  getBoundRuntimePlan?(continuityKey: string, beforeMessageTs: string, actorMembershipId: string, agentId: string): MaybePromise<RuntimePlanV2 | undefined>;
  getThreadContinuation?(
    continuityKey: string,
    instanceId: string,
    beforeMessageTs: string,
  ): MaybePromise<SlackThreadContinuation | undefined>;
  stageTurnInput?(json: string): MaybePromise<void>;
  getPendingByRunId(runId: string): MaybePromise<PendingTurnJob | undefined>;
  endedTurnChannelByRunId?(runId: string): MaybePromise<string | undefined>;
  freezeRuntimePlan(
    id: string,
    candidate: RuntimePlanV2,
  ): MaybePromise<FrozenRuntimePlanDecision>;
  prepareFlueDispatch(
    id: string,
    message: string,
    observation: FlueTurnObservationV1,
    threadImages?: readonly import('./thread-images.ts').ThreadImageRecord[],
    admittedListIds?: readonly string[],
    turnEnvelope?: import('../agents/turn-envelope.ts').TurnEnvelopeV1,
    threadFileIds?: readonly string[],
    workspaceChangeTools?: boolean,
  ): MaybePromise<import('./turn-job-types.ts').FlueDispatchEnvelopeV1>;
  reconcileFlueExistingInstance(
    id: string,
    uid: string,
  ): MaybePromise<import('./turn-job-types.ts').FlueDispatchEnvelopeV1>;
  recordFlueReceipt(id: string, receipt: FlueDispatchReceiptV1): MaybePromise<FlueDispatchReceiptV1>;
  recordFlueSettlement(
    id: string,
    settlement: FlueSettlementCheckpointV1,
  ): MaybePromise<FlueSettlementCheckpointV1>;
  markRecoveryRequired(id: string, reason: string): MaybePromise<void>;
  recordAttempt(id: string, attempts: number): MaybePromise<void>;
  recordInteractionIntent(id: string, intent: SlackInteractionIntent): MaybePromise<unknown>;
  recordSlackInteractionProgress(
    id: string,
    patch: SlackInteractionProgressPatch,
  ): MaybePromise<unknown>;
  markDelivered(id: string): MaybePromise<unknown>;
  markError(id: string): MaybePromise<void>;
}

export type LedgerSlackTurnExecutor = (
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  platformEnv: PlatformEnv | undefined,
  options?: RunTurnOptions,
) => Promise<void>;

interface LedgerSlackRunHandlerOptions {
  work: WorkStore;
  turns: LedgerSlackTurnStore;
  client?: WebClient;
  resolveInstallation?: SlackInstallationExecutionResolver;
  verifyInstallationAccess?: SlackInstallationAccessVerifier;
  platformEnv?: PlatformEnv;
  settingsStore?: SettingsStore;
  /** A drain inside the installation reads Web authority on its own stores. */
  webStores?: Pick<AppStores, 'identity' | 'config' | 'webChat'>;
  usageStore?: UsageStore;
  presentationState?: SlackPresentationStatePort;
  executeTurn?: LedgerSlackTurnExecutor;
  setActiveWork?: (key: string, generation: string, active: boolean) => MaybePromise<void>;
  /** Extends a turn's existing active-work marker once it delegates a coding task. */
  markCodingActiveWork?: (key: string, generation: string) => MaybePromise<void>;
  onPublicMessageDelivered?: (
    turn: NormalizedSlackTurn,
    assignment: ResolvedAssignment,
    delivery: SlackPublicDelivery,
  ) => MaybePromise<void>;
  now?: () => number;
  productTelemetry?: ProductTelemetryCapture;
  /** A level only a test names. */
  webConversationLevel?: number | undefined;
}

/** Slack adapter handler for a ledger-owned claim. It keeps adapter payloads in
 * the compatibility TurnJob table for the v1 cutover, but only the common Run
 * lease/fence owns execution. A response-ready claim replays persisted render
 * bytes and never re-enters the model path. */
export function createLedgerSlackRunHandler(
  options: LedgerSlackRunHandlerOptions,
): (claim: InteractiveRunClaim) => Promise<RunDriverHandlerResult> {
  const now = options.now ?? Date.now;
  const executeTurn = options.executeTurn ?? runTurn;
  const { markCodingActiveWork } = options;
  const shouldResolveIdentity = Boolean(options.resolveInstallation) ||
    (!options.client && !options.executeTurn);
  const given = options.resolveInstallation;
  // The cache holds contexts no conversation is bound to; the binding wraps what it returns.
  const resolveInstallation: SlackInstallationContextResolver = given ? (workspaceId, run) => given(workspaceId, run, null) :
    ((workspaceId: string) => resolveSlackInstallationExecutionContext(
      workspaceId,
      options.platformEnv,
      { ...(options.settingsStore ? { settings: options.settingsStore } : {}) },
    ));
  const verifyInstallationAccess = options.verifyInstallationAccess ?? verifySlackInstallationTurnAccess;
  const installationFor = withWebConversationBinding(
    cacheSlackInstallationExecutionContexts(resolveInstallation),
    () => options.webStores?.webChat ?? getWebChatStore(options.platformEnv),
    () => ({
      identity: options.webStores?.identity ?? getIdentityStore(options.platformEnv),
      config: options.webStores?.config ?? getConfigStore(options.platformEnv),
      agentApps: { env: options.platformEnv, settings: options.settingsStore ?? getSettingsStore(options.platformEnv) },
    }),
  );
  return async (claim) => {
    const job = await options.turns.getPendingByRunId(claim.run.id);
    const webSkipped: RunDriverHandlerResult =
      { kind: 'settled', reasonCode: WEB_CONVERSATION_UNSUPPORTED_REASON, terminalDisposition: 'skipped' };
    if (!job || job.executionAuthority !== 'ledger') {
      // An abandoned web turn's row ended before its Run settled.
      const ended = job ? undefined : await options.turns.endedTurnChannelByRunId?.(claim.run.id);
      if (ended && webTurnAwaitsSupport(ended, options.webConversationLevel)) return webSkipped;
      new TurnFailureLog(job ?? { id: claim.run.id, attempts: 0, enqueuedAt: claim.run.createdAt })
        .end({ stage: 'storage', cause: 'result_invalid' }, 'not_posted');
      return { kind: 'recovery_required', reasonCode: 'ledger_adapter_payload_missing' };
    }
    if (claim.binding.adapterKind !== 'slack') {
      await options.turns.markError(job.id);
      new TurnFailureLog(job, job).end({ stage: 'prepare', cause: 'admission_failed' }, 'not_posted');
      await clearActiveWork(options, job);
      return { kind: 'recovery_required', reasonCode: 'ledger_adapter_unsupported' };
    }
    const webSupport = webTurnSupport(job, now(), options.webConversationLevel);
    const webAwaited: RunDriverHandlerResult = {
      kind: 'requeue',
      reasonCode: WEB_CONVERSATION_UNSUPPORTED_REASON,
      retryAfterMs: WEB_CONVERSATION_SUPPORT_RETRY_MS,
      heldForDrain: true,
    };
    if (webSupport === 'awaited') return webAwaited;
    if (webSupport === 'abandoned') {
      await options.turns.markError(job.id);
      logWebTurnNotRunnable();
      return webSkipped;
    }
    const attempt = job.attempts + 1;
    if (!job.turn.interactionIntent && job.progress.interactionIntent) {
      job.turn.interactionIntent = job.progress.interactionIntent;
    }
    let installationContext: SlackInstallationExecutionContext | undefined;
    if (shouldResolveIdentity) {
      try {
        const workspaceId = effectiveTurnSlackInstallationId(job.turn);
        installationContext = await installationFor(workspaceId, ownBotRun(job), job.turn.channelId);
        await verifyInstallationAccess(installationContext, job.turn);
      } catch (error) {
        const unavailable = normalizeSlackInstallationExecutionError(
          error,
          effectiveTurnSlackInstallationId(job.turn),
        );
        if (!isWebTurnRefusal(unavailable)) recordSlackInstallationUnavailable(unavailable);
        if (unavailable.retryable) {
          return {
            kind: 'requeue',
            reasonCode: 'slack_installation_temporarily_unavailable',
            ...(unavailable.retryAfterMs === undefined
              ? {}
              : { retryAfterMs: unavailable.retryAfterMs }),
          };
        }
        if (isWebTurnRefusal(unavailable)) {
          await options.turns.markError(job.id);
          await clearActiveWork(options, job);
          logWebTurnRefused();
          return { kind: 'settled', reasonCode: WEB_TURN_REFUSED_REASON, terminalDisposition: 'skipped' };
        }
        await options.turns.markRecoveryRequired(job.id, 'slack_installation_unavailable');
        if (job.stop?.role !== 'stopped') new TurnFailureLog(job, job).end({ cause: 'credential_unavailable', stage: 'authorization' }, 'not_posted');
        await clearActiveWork(options, job);
        return { kind: 'recovery_required', reasonCode: 'slack_installation_unavailable' };
      }
    }
    await options.turns.recordAttempt(job.id, attempt);
    const client = installationContext?.client ?? options.client;
    if (!client) {
      await options.turns.markRecoveryRequired(job.id, 'slack_installation_unavailable');
      if (job.stop?.role !== 'stopped') new TurnFailureLog(job, job).end({ cause: 'credential_unavailable', stage: 'authorization' }, 'not_posted');
      await clearActiveWork(options, job);
      return { kind: 'recovery_required', reasonCode: 'slack_installation_unavailable' };
    }
    if (claim.phase === 'delivery') {
      return deliverPersistedResponse(options, claim, job, client, attempt, now);
    }
    const workspace = job.assignment.workspaceTurnKey !== undefined;
    if (workspace && (job.attempts > 0 || job.stop && job.stop.role !== 'released')) return holdWorkspaceTurn(options, job);
    const runtimePlanDecision = job.runtimePlan && job.agentInstanceId
      ? {
          runtimePlan: job.runtimePlan,
          instanceId: job.agentInstanceId,
        }
      : undefined;
    // Dispatch writes the receipt it records onto this object, and the plan
    // is frozen during the attempt, so the give-up below reads both here
    // rather than from the job this attempt loaded.
    let frozenPlan = job.runtimePlan;
    const flueDispatch: SlackFlueDispatchState = {
      ...(job.dispatchEnvelope ? { dispatchEnvelope: job.dispatchEnvelope } : {}),
      ...(job.dispatchReceipt ? { dispatchReceipt: job.dispatchReceipt } : {}),
      ...(job.flueSettlement ? { flueSettlement: job.flueSettlement } : {}),
      prepare: (message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds, workspaceChangeTools) =>
        options.turns.prepareFlueDispatch(
          job.id, message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds, workspaceChangeTools,
        ),
      reconcileExistingInstance: (uid) =>
        options.turns.reconcileFlueExistingInstance(job.id, uid),
      recordReceipt: (receipt) => options.turns.recordFlueReceipt(job.id, receipt),
      recordSettlement: (settlement) =>
        options.turns.recordFlueSettlement(job.id, settlement),
      markRecoveryRequired: (reason) =>
        options.turns.markRecoveryRequired(job.id, reason),
      ...(options.turns.stageTurnInput
        ? { stageTurnInput: options.turns.stageTurnInput.bind(options.turns) }
        : {}),
    };
    const failureLog = new TurnFailureLog(job, flueDispatch);
    try {
      await executeTurn(job.turn, job.assignment, options.platformEnv, {
        client,
        ...(installationContext ? { installationContext } : {}),
        turnId: job.id,
        usageExecutionId: `exec:${job.id}:flue`,
        runId: claim.run.id,
        runAttempt: claim.fencingToken,
        runFencingToken: claim.fencingToken,
        executionAuthority: 'ledger',
        ...(workspace ? { workspaceStopRecorded: async () => {
          const current = await options.turns.getPendingByRunId(claim.run.id);
          if (current?.id !== job.id) throw new Error('Workspace turn unavailable.');
          return current.stop !== undefined && current.stop.role !== 'released';
        } } : {}),
        ...(runtimePlanDecision ? { runtimePlanDecision } : {}),
        onRuntimePlan: async (candidate) => {
          const decision = await options.turns.freezeRuntimePlan(job.id, candidate);
          frozenPlan = decision.runtimePlan;
          return decision;
        },
        ...(options.turns.getBoundRuntimePlan ? { getBoundRuntimePlan: options.turns.getBoundRuntimePlan.bind(options.turns) } : {}),
        ...(options.turns.getThreadContinuation
          ? { getThreadContinuation: options.turns.getThreadContinuation.bind(options.turns) }
          : {}),
        flueDispatch,
        failureLog,
        workStore: options.work,
        ...(options.presentationState
          ? {
              presentationState: options.presentationState,
              progressiveAttributionProven: true,
            }
          : {}),
        ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
        ...(options.usageStore ? { usageStore: options.usageStore } : {}),
        onInteractionIntent: async (intent) => {
          await options.turns.recordInteractionIntent(job.id, intent);
          if (intent.disposition === 'work') {
            await options.setActiveWork?.(
              slackAgentThreadKey(job.turn, job.assignment),
              job.id,
              true,
            );
          }
        },
        ...(markCodingActiveWork
          ? {
              onCodingTaskStarted: () =>
                markCodingActiveWork(slackAgentThreadKey(job.turn, job.assignment), job.id),
            }
          : {}),
        ...(job.progress.slackInteraction
          ? { interactionProgress: job.progress.slackInteraction }
          : {}),
        onInteractionProgress: async (patch) => {
          await options.turns.recordSlackInteractionProgress(job.id, patch);
        },
        ...(options.onPublicMessageDelivered
          ? {
              onPublicMessageDelivered: (delivery) =>
                options.onPublicMessageDelivered!(job.turn, job.assignment, delivery),
            }
          : {}),
        onDelivered: async (outcome) => {
          await options.turns.markDelivered(job.id);
          await clearActiveWork(options, job);
          if (outcome) {
            options.productTelemetry?.capture({
              event: 'run_completed',
              workspaceId: job.turn.workspaceId,
              agentId: job.assignment.agentId,
              triggerKind: 'interactive',
              outcome,
            });
          }
          const scope = installationScopeOf(options.platformEnv);
          if (outcome === 'succeeded' && scope) await reportInteractiveDelivery(scope.installationId);
        },
      });
    } catch (error) {
      if (workspace) return classifyExecutionFailure(options, claim, job, client, attempt, now, failureLog, error);
      if (error instanceof AgentPromptFailure && error.recoveryRequired) {
        return deliverDurableRecoveryFailure(
          options, claim, job, client, installationContext,
          'flue_dispatch_reconciliation_required', flueDispatch, frozenPlan, failureLog, error,
        );
      }
      if (error instanceof WebTurnUnstaged && webWaitOpen(job, now())) {
        await options.turns.recordAttempt(job.id, job.attempts);
        return webAwaited;
      }
      if (error instanceof AgentPromptFailure && error.retryable) {
        if (attempt >= MAX_POST_DISPATCH_ATTEMPTS) {
          return deliverDurableRecoveryFailure(
            options, claim, job, client, installationContext,
            'post_dispatch_attempts_exhausted', flueDispatch, frozenPlan, failureLog, error,
          );
        }
        return { kind: 'requeue', reasonCode: 'flue_reattachment_interrupted' };
      }
      return classifyExecutionFailure(options, claim, job, client, attempt, now, failureLog, error);
    }
    const run = await options.work.getRun(claim.run.id);
    if (run?.status === 'settled') {
      await options.turns.markDelivered(job.id);
      await clearActiveWork(options, job);
      return { kind: 'completed' };
    }
    if (run?.status === 'recovery_required') {
      await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
      await options.turns.markError(job.id);
      await failureLog.failed(undefined, 'unknown');
      await clearActiveWork(options, job);
      return { kind: 'completed' };
    }
    return classifyExecutionFailure(options, claim, job, client, attempt, now, failureLog);
  };
}

async function deliverDurableRecoveryFailure(
  options: LedgerSlackRunHandlerOptions,
  claim: InteractiveRunClaim,
  job: PendingTurnJob,
  client: WebClient,
  installationContext: SlackInstallationExecutionContext | undefined,
  reasonCode: string,
  dispatch: Pick<SlackFlueDispatchState, 'dispatchReceipt' | 'flueSettlement'>,
  plan: RuntimePlanV2 | undefined,
  failureLog: TurnFailureLog,
  error: unknown,
): Promise<RunDriverHandlerResult> {
  const recoveryText = await givenUpRecoveryText(options.platformEnv, dispatch, plan, job.turn.channelId);
  try {
    await (options.executeTurn ?? runTurn)(job.turn, job.assignment, options.platformEnv, {
      client,
      ...(installationContext ? { installationContext } : {}),
      turnId: job.id,
      runId: claim.run.id,
      runAttempt: claim.fencingToken,
      runFencingToken: claim.fencingToken,
      executionAuthority: 'ledger',
      replayText: recoveryText,
      replayTerminalResult: 'failure',
      ...(options.presentationState ? { presentationState: options.presentationState } : {}),
      ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
      ...(options.onPublicMessageDelivered
        ? {
            onPublicMessageDelivered: (delivery) =>
              options.onPublicMessageDelivered!(job.turn, job.assignment, delivery),
          }
        : {}),
      onDelivered: async () => {
        await options.turns.markError(job.id);
        await clearActiveWork(options, job);
      },
    });
    await failureLog.failed(error, 'posted');
    // The user now has a terminal explanation, but the original dispatched
    // execution is still ambiguous. Keep the canonical Run in recovery so the
    // driver releases its lease with the true execution outcome instead of
    // treating the notice itself as a successful run.
    return { kind: 'recovery_required', reasonCode };
  } catch {
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    // The thread must not end on a truncated prefix with no word.
    const posted = await postRecoveryNoticeBestEffort({
      client,
      state: options.presentationState,
      runId: claim.run.id,
      turnId: job.id,
      channelId: job.turn.channelId,
      threadTs: job.turn.threadTs,
      text: recoveryText,
    });
    await options.turns.markRecoveryRequired(job.id, reasonCode);
    await failureLog.failed(error, posted ? 'posted' : 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'recovery_required', reasonCode };
  }
}

async function holdWorkspaceTurn(
  options: LedgerSlackRunHandlerOptions, job: PendingTurnJob,
): Promise<RunDriverHandlerResult> {
  await options.turns.markRecoveryRequired(job.id, workspaceTurnRecovery);
  await clearActiveWork(options, job);
  return { kind: 'recovery_required', reasonCode: workspaceTurnRecovery };
}

async function workspaceDeliveryAllowed(
  options: LedgerSlackRunHandlerOptions, claim: InteractiveRunClaim, job: PendingTurnJob,
  run: RunRecord, method: string, renderedPayload: string,
) {
  if (job.stop && job.stop.role !== 'released' || !options.platformEnv || !run.policyApprovedOutputRef || !run.deliveryAttemptId ||
      run.fencingToken !== claim.fencingToken || run.status !== 'response_ready' || run.deliveryStatus !== 'failed' ||
      method !== run.deliveryMethod || (method !== 'slack_chat_post_message' && method !== 'slack_chat_stream')) return false;
  const execution = await options.work.latestRunExecution(run.id);
  if (!execution || execution.outcome !== 'succeeded' || execution.rawSettlementStatus !== 'whole_turn_succeeded') return false;
  const approved = await options.work.getContent(run.policyApprovedOutputRef);
  if (!approved?.body) return false;
  return confirmWorkspaceRedelivery({
    env: options.platformEnv, turn: job.turn, assignment: job.assignment, turnId: job.id,
    execution: { runId: run.id, executionId: execution.id, fence: claim.fencingToken },
    approvedOutput: approved.body, renderedPayload,
  });
}

async function deliverPersistedResponse(
  options: LedgerSlackRunHandlerOptions,
  claim: InteractiveRunClaim,
  job: PendingTurnJob,
  client: WebClient,
  attempt: number,
  now: () => number,
): Promise<RunDriverHandlerResult> {
  const failureLog = new TurnFailureLog(job, job);
  let run = await options.work.getRun(claim.run.id);
  const rendered = run?.renderedPayloadRef
    ? await options.work.getContent(run.renderedPayloadRef)
    : undefined;
  if (!run || !rendered?.body) {
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    await options.turns.markError(job.id);
    failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'recovery_required', reasonCode: 'ledger_render_missing' };
  }
  let presentation = await options.presentationState?.getRunPresentation(claim.run.id);
  let renderedBody = rendered.body;
  let renderedMethod = persistedDeliveryMethod(renderedBody);
  // A confirmed failure may retry only the original render, with fresh
  // permission from its host. No launch, new prompt or file fallback.
  if (job.assignment.workspaceTurnKey !== undefined &&
      !await workspaceDeliveryAllowed(options, claim, job, run, renderedMethod, renderedBody).catch(() => false)) {
    return holdWorkspaceTurn(options, job);
  }
  if (renderedMethod === 'slack_files_complete' && run.deliveryStatus === 'failed' &&
      run.safeFailureCode === 'slack_files_complete_failed') {
    // The durable Slack rejection proves the file completion did not publish.
    // Record the matching terminal rejection before replacing the render, so
    // a crash between either write can still resume the owed text safely.
    try {
      const fallback = rejectedFileFallbackPayload(renderedBody);
      if (presentation?.schemaVersion === 3) {
        if (presentation.stream.state !== 'fallback' || presentation.terminalDelivery.state === 'abandoned' ||
            (presentation.terminalDelivery.state === 'intended' &&
              presentation.terminalDelivery.operation.certainty === 'acknowledged')) {
          throw new Error('File rejection conflicts with the terminal presentation.');
        }
        if (presentation.terminalDelivery.state === 'intended' &&
            presentation.terminalDelivery.operation.certainty !== 'failed') {
          presentation = await applyPresentationMutation(options.presentationState!, presentation, {
            kind: 'record_terminal_delivery_receipt',
            operationId: presentation.terminalDelivery.operation.operationId,
            certainty: 'failed',
          });
        }
      }
      const approved = run.policyApprovedOutputRef
        ? await options.work.getContent(run.policyApprovedOutputRef)
        : undefined;
      if (approved?.body == null) throw new Error('Approved file reply is unavailable.');
      run = await options.work.recordRunResponse({
        runId: run.id,
        fencingToken: claim.fencingToken,
        sensitivity: approved.sensitivity,
        approvedOutput: approved.body,
        renderedPayload: fallback,
        recordedAt: now(),
      });
      renderedBody = fallback;
      renderedMethod = 'slack_chat_post_message';
    } catch (error) {
      if (error instanceof PersistedSlackDeliveryError || attempt >= MAX_TURN_ATTEMPTS) {
        await options.turns.markRecoveryRequired(job.id, 'slack_file_fallback_unavailable');
        failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
        await clearActiveWork(options, job);
        return { kind: 'recovery_required', reasonCode: 'slack_file_fallback_unavailable' };
      }
      return { kind: 'requeue', reasonCode: 'slack_file_fallback_preparation_interrupted' };
    }
  }
  // A pending file completion is already the outward attempt. Recovery reads
  // every expected file's exact share and keeps that attempt's immutable id.
  const reconcileFiles = renderedMethod === 'slack_files_complete' && run.deliveryStatus === 'pending' &&
    run.deliveryMethod === renderedMethod && Boolean(run.deliveryAttemptId);
  if (presentation && presentationRequiresOperatorRecovery(
    presentation,
    renderedMethod,
    run.deliveryStatus,
    reconcileFiles,
  )) {
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    await options.turns.markRecoveryRequired(job.id, 'slack_presentation_effect_unresolved');
    failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'recovery_required', reasonCode: 'slack_presentation_effect_unresolved' };
  }
  if (
    presentation && !reconcileFiles &&
    (presentation.stream.state === 'artifact_delivered' ||
      presentation.stream.state === 'finalized') &&
    run.deliveryStatus === 'pending' &&
    run.deliveryAttemptId
  ) {
    const settledPresentation = await settleRecoveredV3Terminal(
      options.presentationState,
      presentation,
      client,
    );
    if (!recoveredV3TerminalIsSettled(settledPresentation)) {
      return { kind: 'requeue', reasonCode: 'slack_presentation_terminal_repair_pending' };
    }
    await options.work.finalizeRunDelivery({
      runId: claim.run.id,
      fencingToken: claim.fencingToken,
      attemptId: run.deliveryAttemptId,
      outcome: 'delivered',
      deliveryRef: presentation.stream.messageTs
        ? `slack:${presentation.root.channelId}:${presentation.stream.messageTs}`
        : `slack:${presentation.root.channelId}:acknowledged`,
      finalizedAt: now(),
    });
    await recordRecoveredPublicReply(options, job, run, presentation.stream.messageTs);
    await options.turns.markDelivered(job.id);
    if (presentation?.schemaVersion === 3 && presentation.terminalDelivery.state === 'intended' &&
        presentation.terminalDelivery.result === 'failure') {
      await failureLog.posted();
    }
    await markRecoveredPresentationFinalized(options.presentationState, presentation);
    await clearActiveWork(options, job);
    return { kind: 'completed' };
  }
  const attemptId = reconcileFiles ? run.deliveryAttemptId! : opaqueId(
    'delivery',
    `${claim.run.id}:${claim.fencingToken}:persisted`,
  );
  const fallbackPresenter = presentation?.schemaVersion === 3 &&
    presentation.stream.state === 'fallback' && FALLBACK_REPLAY_METHODS.has(renderedMethod) &&
    options.presentationState
    ? new SlackAgentViewPresentation({
        client, state: options.presentationState, runId: presentation.runId,
        runFencingToken: presentation.runFencingToken,
        footer: { agentId: job.assignment.agentId, agentName: job.assignment.agent.name },
      })
    : undefined;
  // If a replacement render was recorded before a crash, not_ready proves
  // Work has not started its outward attempt. A pending terminal intent may
  // be reused; an unknown terminal receipt still blocks a new text write.
  const resumeUnstartedTerminal = run.deliveryStatus === 'not_ready' && run.deliveryAttemptId === null &&
    presentation?.schemaVersion === 3 && presentation.terminalDelivery.state === 'intended' &&
    presentation.terminalDelivery.operation.certainty === 'pending';
  if (fallbackPresenter && !reconcileFiles && !resumeUnstartedTerminal &&
      !await fallbackPresenter.prepareDeferredTerminalDelivery(
    presentation?.schemaVersion === 3 && presentation.terminalDelivery.state === 'intended' &&
      presentation.terminalDelivery.result === 'failure' ? 'failure' : 'answer',
  )) {
    // A fallback receipt that cannot authorize a new write has no automatic
    // repair path. Stop claims until its external effect is reconciled.
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    await options.turns.markRecoveryRequired(job.id, 'slack_presentation_effect_unresolved');
    failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'recovery_required', reasonCode: 'slack_presentation_effect_unresolved' };
  }
  try {
    if (!reconcileFiles) {
      await options.work.startRunDelivery({
        runId: claim.run.id,
        fencingToken: claim.fencingToken,
        method: renderedMethod,
        attemptId,
        startedAt: now(),
      });
    }
    const delivered = await deliverPersistedSlackPayload(client, renderedBody);
    if (fallbackPresenter) {
      await fallbackPresenter.markFallbackDelivered(parseSlackDeliveryRef(delivered.deliveryRef)?.messageTs);
    }
    const recoveredPresentation = await recordRecoveredPresentationDelivery(
      options.presentationState,
      presentation,
      delivered,
    );
    const settledPresentation = await settleRecoveredV3Terminal(
      options.presentationState,
      recoveredPresentation,
      client,
    );
    if (!recoveredV3TerminalIsSettled(settledPresentation)) {
      return { kind: 'requeue', reasonCode: 'slack_presentation_terminal_repair_pending' };
    }
    await options.work.finalizeRunDelivery({
      runId: claim.run.id,
      fencingToken: claim.fencingToken,
      attemptId,
      outcome: 'delivered',
      deliveryRef: delivered.deliveryRef,
      finalizedAt: now(),
    });
    await recordRecoveredPublicReply(options, job, run,
      parseSlackDeliveryRef(delivered.deliveryRef)?.messageTs);
    await options.turns.markDelivered(job.id);
    if (presentation?.schemaVersion === 3 && presentation.terminalDelivery.state === 'intended' &&
        presentation.terminalDelivery.result === 'failure') {
      await failureLog.posted();
    }
    await markRecoveredPresentationFinalized(
      options.presentationState,
      settledPresentation,
    );
    await clearActiveWork(options, job);
    return { kind: 'completed' };
  } catch (error) {
    const failure = error instanceof PersistedSlackDeliveryError
      ? error
      : new PersistedSlackDeliveryError('unknown', 'delivery_receipt_persist_unknown');
    try {
      // Readback may confirm that an already-unknown terminal is still
      // unknown. Its receipt cannot transition unknown -> unknown again.
      if (!(presentation?.schemaVersion === 3 && presentation.terminalDelivery.state === 'intended' &&
          presentation.terminalDelivery.operation.certainty === failure.outcome)) {
        await fallbackPresenter?.markFallbackDeliveryFailed(failure.outcome);
      }
      await options.work.finalizeRunDelivery({
        runId: claim.run.id,
        fencingToken: claim.fencingToken,
        attemptId,
        outcome: failure.outcome,
        safeFailureCode: failure.safeFailureCode,
        finalizedAt: now(),
      });
    } catch {
      await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
      await options.turns.markError(job.id);
      failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
      await clearActiveWork(options, job);
      return { kind: 'recovery_required', reasonCode: 'delivery_receipt_persist_unknown' };
    }
    if (failure.outcome === 'unknown') {
      await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
      await options.turns.markError(job.id);
      failureLog.end({ cause: 'delivery_failed', stage: 'delivery' }, 'unknown');
      await clearActiveWork(options, job);
      return { kind: 'completed' };
    }
    if (attempt >= MAX_TURN_ATTEMPTS) {
      await options.work.settleRunWithoutDelivery({
        runId: claim.run.id,
        fencingToken: claim.fencingToken,
        terminalDisposition: 'failed',
        safeFailureCode: 'slack_delivery_exhausted',
        settledAt: now(),
      });
      await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
      await options.turns.markError(job.id);
      await failureLog.failed(error, 'not_posted', 'delivery');
      await clearActiveWork(options, job);
      return { kind: 'completed' };
    }
    return { kind: 'requeue', reasonCode: 'confirmed_delivery_failure' };
  }
}

async function recordRecoveredPublicReply(
  options: LedgerSlackRunHandlerOptions,
  job: PendingTurnJob,
  run: RunRecord,
  messageTs: string | undefined,
): Promise<void> {
  if (!messageTs || !run.policyApprovedOutputRef || !options.onPublicMessageDelivered) return;
  // Context is best effort after the durable receipt; never retry a Slack send
  // because its public-context projection failed.
  try {
    const approved = await options.work.getContent(run.policyApprovedOutputRef);
    if (approved?.body != null) await options.onPublicMessageDelivered(job.turn, job.assignment, {
      messageTs, text: approved.body,
    });
  } catch {
    console.warn('[slack] recovered public context could not be recorded');
  }
}

async function settleRecoveredV3Terminal(
  state: SlackPresentationStatePort | undefined,
  presentation: SlackRunPresentation | undefined,
  client: WebClient,
): Promise<SlackRunPresentation | undefined> {
  if (!state || !presentation || presentation.schemaVersion !== 3) return presentation;
  const current = await state.getRunPresentation(presentation.runId) ?? presentation;
  if (current.schemaVersion !== 3 || !hasRetryableTerminalRepair(current)) return current;
  return repairTerminalSlackPresentation(current, state, client);
}

function recoveredV3TerminalIsSettled(
  presentation: SlackRunPresentation | undefined,
): boolean {
  return !presentation || presentation.schemaVersion !== 3 || (
    presentation.lifecyclePhase === 'settled' &&
    presentation.activityProjection.state !== 'visible'
  );
}

/** Fallback artifacts whose persisted render may replay after a confirmed rejection. */
const FALLBACK_REPLAY_METHODS = new Set(['slack_chat_post_message', 'slack_files_complete']);

function persistedDeliveryMethod(renderedPayload: string): string {
  try {
    const parsed = JSON.parse(renderedPayload) as { method?: unknown };
    return typeof parsed?.method === 'string' ? parsed.method : 'invalid';
  } catch {
    return 'invalid';
  }
}

function presentationRequiresOperatorRecovery(
  presentation: SlackRunPresentation,
  method: string,
  deliveryStatus: string,
  reconcileFiles = false,
): boolean {
  if (presentation.stream.state === 'fallback') {
    return !FALLBACK_REPLAY_METHODS.has(method) ||
      (!reconcileFiles && deliveryStatus !== 'failed' && deliveryStatus !== 'not_ready');
  }
  if (presentation.stream.state === 'starting' || presentation.stream.state === 'unknown') {
    // These states have no proven coordinate for a possibly accepted start or
    // replacement post. Replaying could create a second visible answer.
    return true;
  }
  if (
    presentation.stream.state === 'streaming' ||
    presentation.stream.state === 'reconciling' ||
    presentation.stream.state === 'finalizing'
  ) {
    return method !== 'slack_chat_stream_resume' && method !== 'slack_chat_stream_correct';
  }
  return false;
}

async function recordRecoveredPresentationDelivery(
  state: SlackPresentationStatePort | undefined,
  initial: SlackRunPresentation | undefined,
  receipt: PersistedSlackDeliveryReceipt,
): Promise<SlackRunPresentation | undefined> {
  if (!state || !initial) return initial;
  let current = await state.getRunPresentation(initial.runId) ?? initial;
  try {
    if (current.stream.state === 'streaming') {
      current = await applyPresentationMutation(state, current, {
        kind: 'close_stream',
        outcome: receipt.method === 'slack_chat_stream_correct'
          ? 'corrected'
          : current.stream.acknowledgedByteLength > 0
            ? 'progressive'
            : 'terminal_only',
      });
    }
    if (current.schemaVersion !== 3 && current.stream.state === 'reconciling' && current.plan &&
        receipt.terminalTaskStatus &&
        current.plan.tasks.every((task) => task.status !== 'complete' && task.status !== 'error')) {
      current = await applyPresentationMutation(state, current, {
        kind: 'set_task_status',
        status: receipt.terminalTaskStatus,
      });
    }
    if (current.stream.state === 'reconciling') {
      current = await applyPresentationMutation(state, current, { kind: 'mark_finalizing' });
    }
    if (current.stream.state === 'finalizing') {
      current = await applyPresentationMutation(state, current, {
        kind: 'mark_artifact_delivered',
        outcome: current.stream.presentationOutcome ?? 'terminal_only',
      });
    }
  } catch {
    // Work's exact delivery receipt remains canonical. The presentation row
    // stays repair-visible if its independent projection could not advance.
  }
  return current;
}

async function markRecoveredPresentationFinalized(
  state: SlackPresentationStatePort | undefined,
  initial: SlackRunPresentation | undefined,
): Promise<void> {
  if (!state || !initial) return;
  try {
    const current = await state.getRunPresentation(initial.runId) ?? initial;
    if (current.stream.state === 'artifact_delivered') {
      await applyPresentationMutation(state, current, { kind: 'mark_finalized' });
    }
  } catch {
    // The delivered Work/Run is authoritative; retention can repair this
    // content-free projection without repeating a Slack effect.
  }
}

async function applyPresentationMutation(
  state: SlackPresentationStatePort,
  current: SlackRunPresentation,
  mutation: SlackPresentationMutation,
): Promise<SlackRunPresentation> {
  const result = await state.transitionRunPresentation({
    runId: current.runId,
    workBindingGeneration: current.workBindingGeneration,
    runFencingToken: current.runFencingToken,
    expectedProjectionVersion: current.projectionVersion,
    expectedStreamState: current.stream.state,
    mutation,
  });
  if (result.outcome !== 'applied') {
    throw new Error('Recovered Slack presentation writer is stale.');
  }
  return result.presentation;
}

async function classifyExecutionFailure(
  options: LedgerSlackRunHandlerOptions,
  claim: InteractiveRunClaim,
  job: PendingTurnJob,
  client: WebClient,
  attempt: number,
  now: () => number,
  failureLog: TurnFailureLog,
  error?: unknown,
): Promise<RunDriverHandlerResult> {
  const run = await options.work.getRun(claim.run.id);
  // Only Work's terminal receipt or a confirmed rejection can resolve a
  // workspace exception automatically. Never requeue model execution.
  if (job.assignment.workspaceTurnKey !== undefined && run?.status !== 'settled' &&
      !(run?.status === 'response_ready' && run.deliveryStatus === 'failed')) {
    const held = await holdWorkspaceTurn(options, job);
    // An uncertain delivery can already have ended the Work lease. Leave
    // the Slack job held without asking the driver to release it twice.
    return run?.status === 'recovery_required' ? { kind: 'completed' } : held;
  }
  if (!run) {
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    await options.turns.markError(job.id);
    await failureLog.failed(error, 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'recovery_required', reasonCode: 'ledger_run_missing' };
  }
  if (run.status === 'settled') {
    await options.turns.markDelivered(job.id);
    await clearActiveWork(options, job);
    return { kind: 'completed' };
  }
  if (run.status === 'recovery_required' || run.deliveryStatus === 'unknown') {
    await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
    await options.turns.markError(job.id);
    await failureLog.failed(error, 'unknown');
    await clearActiveWork(options, job);
    return { kind: 'completed' };
  }
  if (run.status === 'response_ready' && run.deliveryStatus === 'failed') {
    if (attempt >= MAX_TURN_ATTEMPTS) {
      await options.work.settleRunWithoutDelivery({
        runId: claim.run.id,
        fencingToken: claim.fencingToken,
        terminalDisposition: 'failed',
        safeFailureCode: 'slack_delivery_exhausted',
        settledAt: now(),
      });
      await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
      await options.turns.markError(job.id);
      await failureLog.failed(error, 'not_posted', 'delivery');
      await clearActiveWork(options, job);
      return { kind: 'completed' };
    }
    return { kind: 'requeue', reasonCode: 'confirmed_delivery_failure' };
  }
  if (run.status === 'preparing_input' || run.status === 'input_ready' || run.status === 'executing') {
    const latest = await options.work.latestRunExecution(claim.run.id);
    if (!latest || latest.modelInvocationStatus === 'ready' ||
        latest.modelInvocationStatus === 'not_invoked' || latest.outcome === 'not_submitted') {
      if (attempt >= MAX_TURN_ATTEMPTS) {
        await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
        await options.turns.markError(job.id);
        await failureLog.failed(error, 'unknown');
        await clearActiveWork(options, job);
        return { kind: 'recovery_required', reasonCode: 'ledger_turn_attempts_exhausted' };
      }
      return { kind: 'requeue', reasonCode: 'ledger_turn_failed_before_submit' };
    }
  }
  await abandonTerminalPresentationBestEffort(options, claim.run.id, client);
  await options.turns.markError(job.id);
  await failureLog.failed(error, 'unknown');
  await clearActiveWork(options, job);
  return { kind: 'recovery_required', reasonCode: 'ledger_turn_outcome_ambiguous' };
}

async function abandonTerminalPresentationBestEffort(
  options: LedgerSlackRunHandlerOptions,
  runId: string,
  client: WebClient,
): Promise<void> {
  await abandonTerminalSlackPresentationBestEffort({
    runId,
    state: options.presentationState,
    client,
  });
}

async function clearActiveWork(
  options: LedgerSlackRunHandlerOptions,
  job: PendingTurnJob,
): Promise<void> {
  if (job.turn.interactionIntent?.disposition !== 'work') return;
  await options.setActiveWork?.(
    slackAgentThreadKey(job.turn, job.assignment),
    job.id,
    false,
  );
}
