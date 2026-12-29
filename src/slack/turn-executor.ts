import { workspaceTurnRecovery } from './workspace-turn-host.ts';
import { TurnFailureLog } from './turn-failure.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type {
  SlackInteractionProgressPatch,
  TurnProgress,
  TurnPullRequestProgress,
} from '../config/state-rpc.ts';
import type { TurnLatencyContext } from '../observability/runtime-latency.ts';
import { isStateStoreDisconnect } from '../config/cf-state-proxies.ts';
import { reportInteractiveDelivery } from '../config/hosted-activity.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import { endTurnReads } from '../config/turn-reads.ts';
import type { CodingTaskStopReport } from '../sandbox/coding-task-stop.ts';
import { slackTurnSandboxKey } from '../sandbox/thread-key.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { givenUpRecoveryText } from '../usage/run-settlement.ts';
import type { UsageStore } from '../usage/types.ts';
import type { WorkStore } from '../work/types.ts';
import { attemptFailureFacts, errorKind, isPlatformReset } from '../observability/error-facts.ts';
import type { AdmissionAgentWake } from './admission-agent-wake.ts';
import type { SlackPresentationStatePort } from './agent-view-presentation.ts';
import { alarmYieldIsFree, type AlarmTurnJobControl } from './alarm-turn-drain.ts';
import type { SlackStateLogic, SlackStateStore } from './claim-store.ts';
import type { SlackStatusRegistry } from './status-registry.ts';
import { postSteeringReply, steeringReplyTarget } from './steering-replies.ts';
import {
  AgentObservationYield,
  AgentPromptFailure,
  StateStoreUnavailable,
  WebTurnUnstaged,
} from './flue-dispatch.ts';
import {
  effectiveTurnSlackInstallationId,
  normalizeSlackInstallationExecutionError,
  turnJobRunSpeaker,
  verifySlackInstallationTurnAccess,
  type SlackInstallationExecutionContext,
  type SlackInstallationExecutionResolver,
} from './installation-execution.ts';
import { recordSlackInstallationUnavailable } from './installation-observability.ts';
import {
  abandonTerminalSlackPresentationBestEffort,
  postRecoveryNoticeBestEffort,
} from './presentation-repair.ts';
import { recordDeliveredSlackAgentMessage } from './public-context.ts';
import { createAgentAskCollector, type SlackAgentAskDispatcher } from './agent-asks.ts';
import type { SlackFrontDeskHandoffDispatcher, SlackFrontDeskHandoffRequest } from './front-desk.ts';
import {
  deliverAgentFailureFinal,
  type runTurn,
  type startEarlyJudgment,
  type RunTurnOptions,
  type SlackStopEnding,
} from './run-turn.ts';
import type { ThreadImageRecord } from './thread-images.ts';
import { slackAgentThreadKey } from './thread-key.ts';
import {
  MAX_DEPENDENCY_RETRY_AFTER_MS,
  retryableDependencyRetryAfterMs,
} from './transport/types.ts';
import type {
  FlueDispatchReceiptV1,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
  TurnEndedRow,
  TurnStopFinish,
} from './turn-job-types.ts';
import type { NormalizedSlackTurn } from './types.ts';
import {
  isTurnJobStopRefusal,
  MAX_POST_DISPATCH_ATTEMPTS,
  MAX_TURN_ATTEMPTS,
  replayTextForTurnProgress,
  TURN_STOP_HOLD_RETRY_MS,
  turnJobGate,
  type PendingTurnJob,
  type TurnJobStoreLogic,
} from './turn-jobs.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import {
  isWebTurnRefusal,
  logWebTurnNotRunnable,
  logWebTurnRefused,
  webTurnSupport,
  webWaitOpen,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
} from './web-conversation-support.ts';
import {
  removeSlackReceipt,
  STOP_ALREADY_FINISHED_TEXT,
  type SlackStopNoteFacts,
} from './web-client-presenter.ts';
import type { TurnEnvelopeV1 } from '../agents/turn-envelope.ts';

type MaybePromise<T> = T | Promise<T>;

/** Each method of `T`, which may also answer asynchronously (over RPC). */
type AsyncCapable<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => MaybePromise<R>
    : T[K];
};

/**
 * Everything one durable turn job touches while it runs, as ports. The shared
 * state store's alarm passes its own stores; a per-thread runner passes its
 * own presentation state and status registry and forwards the per-turn
 * writes to the state store over RPC.
 */
export interface TurnExecutionPorts {
  env: PlatformEnv;
  turnJobs: AsyncCapable<Pick<
    TurnJobStoreLogic,
    | 'recordAttempt'
    | 'markRecoveryRequired'
    | 'prepareFlueDispatch'
    | 'reconcileFlueExistingInstance'
    | 'recordFlueReceipt'
    | 'recordFlueSettlement'
    | 'recordPullRequest'
    | 'freezeRuntimePlan'
    | 'getBoundRuntimePlan'
    | 'getThreadContinuation'
    | 'recordUsagePersistence'
    | 'recordInteractionIntent'
    | 'recordSlackInteractionProgress'
    | 'markDelivered'
    | 'markError'
    | 'finishStop'
  >> & Partial<AsyncCapable<Pick<TurnJobStoreLogic, 'fold'>>> & { waitingIds?(id: string): string[] };
  /**
   * Slack claims and the per-thread active-work flag; and, from a thread
   * runner, the note of a front desk hand-off the state store wakes the
   * Agent's runner on (absent where turns run in the state store itself).
   */
  slack: AsyncCapable<Pick<
    SlackStateLogic,
    'setActiveWork' | 'markCodingActiveWork' | 'isCodingActiveWork' | 'release'
  >> & Pick<SlackStateStore, 'noteFrontDeskHandoff'>;
  /** Thread context for every Agent message the turn delivers. */
  config: Parameters<typeof recordDeliveredSlackAgentMessage>[0];
  /**
   * Admits the asks a delivered reply made of other Agents. Each host
   * supplies its own (the thread runner, the state store's alarm executor);
   * absent only where a caller admits none.
   */
  dispatchAgentAsks?: SlackAgentAskDispatcher;
  /**
   * Admits the takeover a delivered front-desk hand-off asked for, the way
   * `dispatchAgentAsks` admits asks; absent only where a caller admits none.
   */
  dispatchFrontDeskHandoff?: SlackFrontDeskHandoffDispatcher;
  presentationState: SlackPresentationStatePort;
  /**
   * Local stores when the turn runs inside the shared state store. A thread
   * runner omits them, so the turn reaches them over RPC like any other
   * Durable Object.
   */
  settingsStore?: SettingsStore;
  usageStore?: UsageStore;
  workStore?: WorkStore;
  appStores?: AppStores;
  /**
   * How an approval turn applies its proposal. The shared state store's alarm
   * resolves its local management runtime (`managementApproval`); a thread
   * runner applies it in the state store over one RPC
   * (`invokeManagementApproval`). Each executor must supply one: without
   * either, a Cloudflare approval turn fails before it replies.
   */
  managementApproval?: RunTurnOptions['managementApproval'];
  invokeManagementApproval?: RunTurnOptions['invokeManagementApproval'];
  /**
   * Queues the turn that carries on after an approval changed the Agent's
   * connections, into this thread's queue like an ask; absent, the
   * approval's receipt stands alone.
   */
  admitSetupWake?: RunTurnOptions['admitSetupWake'];
  /** Where observed activity for this turn lands; the module default otherwise. */
  statusRegistry?: SlackStatusRegistry;
  telemetry: ProductTelemetryCapture;
  /** Current credentials for one Slack installation, as the bot the Agent answers as. */
  resolveInstallation: SlackInstallationExecutionResolver;
  /**
   * A coding Sandbox Durable Object (a thread's, or a guest's own), once per
   * identity it may run under; none when this deployment has no Sandbox binding.
   */
  sandboxes(sandboxKey: string): Array<() => SandboxTurnReader>;
  runTurn: typeof runTurn;
  /**
   * Starts the Clef calls of the turn's judgment before its installation and
   * fold, for `runTurn` to adopt. Absent, the judgment starts them where it
   * judges. The model classifier always starts there.
   */
  startJudgment?: typeof startEarlyJudgment;
}

/** What a turn's recovery reads from its coding Sandbox. */
export interface SandboxTurnReader {
  getTurnId(): Promise<string | undefined>;
  getTurnProgress(): Promise<TurnProgress>;
}

export interface TurnExecutionOptions {
  /** Which lane and executor the turn_latency record names, and what a runner's hand-off measured. */
  latency: Pick<
    TurnLatencyContext,
    'timeline' | 'lane' | 'executor' | 'handoffMs' | 'runnerWakeLeadMs' | 'admissionStatusMs' | 'admissionStatusAt'
  >;
  /** The wake admission sent this turn's Agent object as it handed the turn over (see RunTurnOptions). */
  agentWake?: AdmissionAgentWake;
  /**
   * Recorded with the dispatch so the agent relays observed activity to the
   * executor that registered this turn's status (see status-relay.ts).
   */
  observationRoute?: Pick<FlueTurnObservationV1, 'executor' | 'runnerKey'>;
  /** Present when the caller can stop observation (a yield, not a failure). */
  control?: AlarmTurnJobControl;
  /** The public URL the caller already resolved (null: none); see RunTurnOptions. */
  publicUrl?: string | null;
  /** See RunTurnOptions. */
  runReviewSettings?: SettingsStore;
  /**
   * The job stays pending and should be driven again soon; `afterMs` is the
   * least delay an unavailable installation asked for.
   */
  onRetry(afterMs?: number, reason?: 'state_store_unavailable'): void;
  /**
   * The coding-worker confirmation of this turn's stop (KTD4), for its stop
   * note: a thread runner's RunnerStops.codingReport. Absent where the
   * executor runs no coding cascade; the note then says coding work may still
   * be winding down whenever this turn ran any.
   */
  codingStopReport?: () => Promise<CodingTaskStopReport | undefined>;
  /**
   * Whether this executor already knows of a stop of this turn, without a
   * round trip (a thread runner's stop marker; the alarm executor's own row).
   * A turn that finished before its stop took effect tells the stopper so
   * privately (R22). A stop on the row as read needs no check.
   */
  stopRecorded?: () => boolean | Promise<boolean>;
  /** Synchronous Stop check at the progressive Slack write boundary. */
  locallyStopped?: () => boolean;
  /** A level only a test names. */
  webConversationLevel?: number;
}

/**
 * Run one pending turn job to a settled outcome. Returns `false` when the
 * job stays pending (a retry, a yield, a durable reattachment, or a row now
 * held for operator recovery), which ends its thread for this drain; `true`
 * when the thread may continue with its next job.
 */
export async function executeTurnJob(
  job: PendingTurnJob,
  ports: TurnExecutionPorts,
  options: TurnExecutionOptions,
): Promise<boolean> {
  // A row a stop holds, or one an earlier run took as a follow-up, waits,
  // without spending an attempt, for that run's ending to settle or release
  // it. A stopped row with no Flue receipt must never dispatch, because
  // abort() does not cover a later dispatch: it takes the stopped ending at
  // once (KTD3), with no model call.
  const gate = turnJobGate(job);
  if (gate === 'hold') {
    options.onRetry(TURN_STOP_HOLD_RETRY_MS);
    return false;
  }
  const webSupport = webTurnSupport(job, Date.now(), options.webConversationLevel);
  if (webSupport === 'awaited') {
    options.onRetry(WEB_CONVERSATION_SUPPORT_RETRY_MS);
    return false;
  }
  if (webSupport === 'abandoned') {
    await ports.turnJobs.markError(job.id);
    logWebTurnNotRunnable();
    return true;
  }
  const stoppedBeforeDispatch = gate === 'stopped_before_dispatch';
  if (!job.turn.interactionIntent && job.progress.interactionIntent) {
    job.turn.interactionIntent = job.progress.interactionIntent;
  }
  // The judgment's Clef calls go now, beside the installation's resolution
  // and the fold claim, instead of after them. A web turn's text is
  // classified only once its authorization below has passed, by its judgment.
  const workspace = job.assignment.workspaceTurnKey !== undefined;
  const earlyJudgment = stoppedBeforeDispatch || job.assignment.modelUnavailable || isWebConversationId(job.turn.channelId)
    ? undefined
    : ports.startJudgment?.(job.turn, job.assignment, ports.env);
  let installationContext: SlackInstallationExecutionContext;
  try {
    installationContext = await ports.resolveInstallation(
      effectiveTurnSlackInstallationId(job.turn),
      turnJobRunSpeaker(job),
      job.turn.channelId,
    );
    await verifySlackInstallationTurnAccess(installationContext, job.turn);
  } catch (error) {
    const unavailable = normalizeSlackInstallationExecutionError(
      error,
      effectiveTurnSlackInstallationId(job.turn),
    );
    // A refused web turn is its person's or its conversation's change, not an installation to repair.
    if (!isWebTurnRefusal(unavailable)) recordSlackInstallationUnavailable(unavailable);
    if (unavailable.retryable) {
      // Bounded like every other hint: an hour-long Retry-After must not park
      // the whole drain's re-arm.
      options.onRetry(Math.min(unavailable.retryAfterMs ?? 0, MAX_DEPENDENCY_RETRY_AFTER_MS));
      console.warn(
        `[chickpea] Slack installation preflight will retry (${unavailable.reasonCode})`,
      );
      return false;
    }
    const refusedWebTurn = isWebTurnRefusal(unavailable);
    if (refusedWebTurn) {
      await ports.turnJobs.markError(job.id);
      logWebTurnRefused();
    } else {
      await ports.turnJobs.markRecoveryRequired(job.id, 'slack_installation_unavailable');
      if (job.stop?.role !== 'stopped') new TurnFailureLog(job, job).end({ cause: 'credential_unavailable', stage: 'authorization' }, 'not_posted');
    }
    if (job.turn.interactionIntent?.disposition === 'work') {
      await ports.slack.setActiveWork(
        slackAgentThreadKey(job.turn, job.assignment),
        job.id,
        false,
      );
    }
    return refusedWebTurn;
  }
  const client = installationContext.client;
  const attempt = job.attempts + 1;
  const agentAsks = createAgentAskCollector({
    turn: job.turn,
    assignment: job.assignment,
    dispatch: ports.dispatchAgentAsks,
  });
  let delivered = false;
  let deferredTerminal = false;
  let frontDeskHandoff: SlackFrontDeskHandoffRequest | undefined;
  let activeWorkKey = job.turn.interactionIntent?.disposition === 'work'
    ? slackAgentThreadKey(job.turn, job.assignment)
    : undefined;
  const holdWorkspaceTurn = async () => {
    await ports.turnJobs.markRecoveryRequired(job.id, workspaceTurnRecovery);
    if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
    return false;
  };
  if (workspace && job.attempts > 0) return holdWorkspaceTurn();
  const attemptRecorded = Promise.resolve(ports.turnJobs.recordAttempt(job.id, attempt));
  attemptRecorded.catch(() => undefined);
  // A stop recorded after this row was read: dispatch preparation refused it.
  let stopRefused = false;
  // The turn entered its stopped ending: nothing may post a failure for it.
  let stopEnding = false;
  // The stop left coding work unconfirmed: its active-work marker stays.
  let keepCodingActiveWork = false;
  // This attempt saw the Agent delegate a coding task.
  let codingTaskSeen = false;
  const flueDispatch = {
    ...(job.earlyEngine && !job.earlyEngine.ordinary ? { earlyEngine: true, earlySubmissionId: job.earlyEngine.submissionId } : {}),
    ...(job.dispatchEnvelope ? { dispatchEnvelope: job.dispatchEnvelope } : {}),
    ...(job.dispatchReceipt ? { dispatchReceipt: job.dispatchReceipt } : {}),
    ...(job.flueSettlement ? { flueSettlement: job.flueSettlement } : {}),
    prepare: async (
      message: string,
      observation: FlueTurnObservationV1,
      threadImages?: readonly ThreadImageRecord[],
      admittedListIds?: readonly string[],
      turnEnvelope?: TurnEnvelopeV1,
      threadFileIds?: readonly string[],
      workspaceChangeTools?: boolean,
    ) => {
      // The turn's prefetched reads answer its preparation only.
      endTurnReads();
      try {
        return await ports.turnJobs.prepareFlueDispatch(
          job.id,
          message,
          options.observationRoute ? { ...observation, ...options.observationRoute } : observation,
          threadImages,
          admittedListIds,
          turnEnvelope,
          threadFileIds,
          workspaceChangeTools,
        );
      } catch (error) {
        if (!isTurnJobStopRefusal(error)) throw error;
        stopRefused = true;
        throw stopRefusedDispatch(error);
      }
    },
    reconcileExistingInstance: (uid: string) =>
      ports.turnJobs.reconcileFlueExistingInstance(job.id, uid),
    recordReceipt: (receipt: FlueDispatchReceiptV1) =>
      ports.turnJobs.recordFlueReceipt(job.id, receipt),
    recordSettlement: (settlement: FlueSettlementCheckpointV1) =>
      ports.turnJobs.recordFlueSettlement(job.id, settlement),
    markRecoveryRequired: (reason: string) =>
      ports.turnJobs.markRecoveryRequired(job.id, reason),
  };
  const presentationState = ports.presentationState;
  const failureLog = new TurnFailureLog(job, flueDispatch);
  const turnLatency = {
    ...(job.enqueuedAt === undefined ? {} : { admittedAt: job.enqueuedAt }),
    ...(job.receivedAt === undefined ? {} : { receivedAt: job.receivedAt }),
    ...options.latency,
  };
  // The plan this job froze, kept current as runTurn freezes it.
  let frozenPlan = job.runtimePlan;
  let startMembers: string[] | undefined;
  const deliverRecoveryFailure = async (reasonCode: string, error: unknown): Promise<boolean> => {
    const recoveryText = await givenUpRecoveryText(ports.env, flueDispatch, frozenPlan, job.turn.channelId);
    try {
      await ports.runTurn(job.turn, job.assignment, ports.env, {
        client,
        installationContext,
        turnId: job.id,
        ...(job.runId ? { runId: job.runId, runAttempt: attempt } : {}),
        turnLatency,
        ...(ports.settingsStore ? { settingsStore: ports.settingsStore } : {}),
        ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
        ...(ports.statusRegistry ? { statusRegistry: ports.statusRegistry } : {}),
        presentationState,
        replayText: recoveryText,
        replayTerminalResult: 'failure',
        onPublicMessageDelivered: (delivery) =>
          recordDeliveredSlackAgentMessage(
            ports.config, job.turn, job.assignment, delivery,
          ),
        onDelivered: async () => {
          delivered = true;
          await ports.turnJobs.markError(job.id);
          if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
        },
      });
      await failureLog.failed(error, 'posted');
      return true;
    } catch {
      // The recovery notice shares the run's V3 presentation. When that
      // presentation already holds an unresolved terminal (the reason the
      // preceding attempts threw), this replay throws the same way, so
      // abandon it: that is the only transition which lets durable repair
      // suspend the Agent Session and clear the visible activity status.
      console.error('[chickpea] durable recovery final failed:', { reasonCode });
      if (job.runId) {
        await abandonTerminalSlackPresentationBestEffort({
          runId: job.runId,
          state: presentationState,
          client,
          requireUnresolvedDelivery: true,
        });
      }
      // The thread must not end on a truncated prefix with no word.
      const posted = await postRecoveryNoticeBestEffort({
        client,
        state: presentationState,
        ...(job.runId ? { runId: job.runId } : {}),
        turnId: job.id,
        channelId: job.turn.channelId,
        threadTs: job.turn.threadTs,
        text: recoveryText,
      });
      await ports.turnJobs.markRecoveryRequired(job.id, reasonCode);
      await failureLog.failed(error, posted ? 'posted' : 'unknown');
      if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
      return false;
    }
  };
  try {
    const persistSandboxProgress = async (
      use?: { codingWorkspaceOpened?: boolean },
    ): Promise<string | undefined> => {
      // Only a turn that could have opened a coding workspace has
      // progress there. A turn whose own reply says it opened none skips
      // the Sandbox Durable Object entirely; an unknown one still checks.
      if (!frozenPlan?.codingWorkspace || use?.codingWorkspaceOpened === false) return undefined;
      // The same Durable Object the workspace uses (the thread's, or a
      // guest's own), not the agent key, which names no workspace.
      const sandboxKey = slackTurnSandboxKey({ ...job, runtimePlan: frozenPlan });
      for (const openSandbox of ports.sandboxes(sandboxKey)) {
        try {
          const sandbox = openSandbox();
          if ((await sandbox.getTurnId()) !== job.id) continue;
          const progress = await sandbox.getTurnProgress();
          if (progress.pullRequest) {
            await ports.turnJobs.recordPullRequest(job.id, progress.pullRequest);
          }
          const replayText = replayTextForTurnProgress(progress);
          if (replayText !== undefined) return replayText;
        } catch {
          // One identity can be unavailable during a rolling deploy. Keep
          // checking the bridge identity before degrading recovery.
        }
      }
      // Retry protection is best-effort on the read path. Either Sandbox
      // identity retains its marker, so a later alarm can try again.
      return undefined;
    };
    // A dispatched, unsettled turn reattaches to its own reply, which is
    // the answer; a PR it opened mid-run must not replace that answer
    // with a replayed notice while the submission is still running. A
    // stopped run never replays one: its stop note says what was done.
    const reattaching = job.dispatchReceipt !== undefined && job.flueSettlement === undefined;
    const stoppedRun = stoppedBeforeDispatch ||
      (job.stop?.role === 'stopped' && job.flueSettlement?.outcome === 'aborted');
    const replayText = reattaching || stoppedRun
      ? undefined
      : replayTextForTurnProgress(job.progress) ?? (await persistSandboxProgress());
    const runtimePlanDecision = job.runtimePlan && job.agentInstanceId
      ? {
          runtimePlan: job.runtimePlan,
          instanceId: job.agentInstanceId,
        }
      : undefined;
    // A reattached coding turn keeps the coding backoff it already earned.
    const codingTaskStarted = reattaching && activeWorkKey !== undefined &&
      await ports.slack.isCodingActiveWork(activeWorkKey, job.id);
    /**
     * The progress this turn's coding Sandbox recorded for it, for a stop
     * note; defined only when this turn opened a workspace there.
     */
    const readStoppedSandbox = async (): Promise<TurnProgress | undefined> => {
      if (!frozenPlan?.codingWorkspace) return undefined;
      const sandboxKey = slackTurnSandboxKey({ ...job, runtimePlan: frozenPlan });
      const { readSandboxTurnProgress } = await import('../sandbox/coding-task-stop.ts');
      return readSandboxTurnProgress(ports.sandboxes(sandboxKey), job.id);
    };
    // The stopped ending (KTD3). The state store drops (and counts) the rows
    // the stop held before anything is delivered: once the turn is marked
    // delivered, an unfinished stop would release them instead.
    const stoppedEnding: SlackStopEnding = {
      ...(stoppedBeforeDispatch ? { beforeDispatch: true } : {}),
      ...(job.progress.usageTelemetry?.admission ? { usageAdmitted: true } : {}),
      finish: async (): Promise<SlackStopNoteFacts | undefined> => {
        stopEnding = true;
        const finished = await ports.turnJobs.finishStop(job.id, 'dropped');
        if (!finished) {
          stopEnding = false;
          return undefined;
        }
        if (finished.outcome === 'dropped') {
          await removeEndedReceipts(finished.rows, client, (id, patch) =>
            ports.turnJobs.recordSlackInteractionProgress(id, patch));
        }
        // Dropped rows never ran: they made no Slack effect and hold no Work
        // execution. The state store settled their Runs and closed their
        // presentations with the drop (see SlackStateLogic.finishTurnStop);
        // they keep their claims so a Slack retry never runs them. Only the
        // stopped run itself could have coding work or progress.
        const sandboxProgress = stoppedBeforeDispatch ? undefined : await readStoppedSandbox();
        const report = stoppedBeforeDispatch
          ? undefined
          : await options.codingStopReport?.().catch(() => undefined);
        const ending = stopNoteFacts({
          finished,
          beforeDispatch: stoppedBeforeDispatch,
          progress: job.progress,
          ...(sandboxProgress ? { sandboxProgress } : {}),
          codingRan: codingTaskStarted || codingTaskSeen || sandboxProgress !== undefined,
          ...(report ? { report } : {}),
        });
        keepCodingActiveWork = ending.keepCodingActiveWork;
        return ending.facts;
      },
    };
    // R22 needs the stop known before the turn is marked delivered.
    const stopKnown = async (): Promise<boolean> => {
      try {
        return job.stop?.role === 'stopped' || await options.stopRecorded?.() === true;
      } catch {
        return false;
      }
    };
    const claimsFollowUps = ports.turnJobs.fold !== undefined && replayText === undefined &&
      !stoppedBeforeDispatch;
    if (!claimsFollowUps) await attemptRecorded;
    await ports.runTurn(job.turn, job.assignment, ports.env, {
      ...(options.observationRoute?.executor === 'runner' ? { engineRunnerAttempt: attempt } : {}),
      client,
      installationContext,
      turnId: job.id,
      usageExecutionId: `exec:${job.id}:flue`,
      ...(job.runId ? { runId: job.runId, runAttempt: attempt } : {}),
      ...(options.control
        ? { observationSignal: options.control.signal, onObservationStarted: options.control.observing }
        : {}),
      turnLatency,
      ...(ports.workStore ? { workStore: ports.workStore } : {}),
      ...(ports.settingsStore ? { settingsStore: ports.settingsStore } : {}),
      ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
      ...(options.runReviewSettings ? { runReviewSettings: options.runReviewSettings } : {}),
      ...(ports.usageStore ? { usageStore: ports.usageStore } : {}),
      ...(ports.appStores ? { appStores: ports.appStores } : {}),
      ...(ports.managementApproval ? { managementApproval: ports.managementApproval } : {}),
      ...(ports.invokeManagementApproval
        ? { invokeManagementApproval: ports.invokeManagementApproval }
        : {}),
      ...(ports.admitSetupWake ? { admitSetupWake: ports.admitSetupWake } : {}),
      ...(ports.statusRegistry ? { statusRegistry: ports.statusRegistry } : {}),
      ...(runtimePlanDecision ? { runtimePlanDecision } : {}),
      ...(options.agentWake ? { admissionAgentWake: options.agentWake } : {}),
      ...(earlyJudgment ? { earlyJudgment } : {}),
      onRuntimePlan: async (candidate) => {
        const decision = await ports.turnJobs.freezeRuntimePlan(job.id, candidate);
        frozenPlan = decision.runtimePlan;
        return decision;
      },
      getBoundRuntimePlan: (...args) => ports.turnJobs.getBoundRuntimePlan(...args),
      getThreadContinuation: (...args) => ports.turnJobs.getThreadContinuation(...args),
      // Only an executor that reads each row again before running it may
      // fold: the alarm executor runs rows it listed earlier, so a follow-up
      // its own head took could run again.
      ...(ports.turnJobs.fold
        ? {
            claimFold: async (request) => {
              const [claim] = await Promise.all([ports.turnJobs.fold!(request), attemptRecorded]);
              startMembers = claim.messages.map(m => m.turnJobId);
              return claim;
            },
            recordFollowUpProgress: async (id, patch) => {
              await ports.turnJobs.recordSlackInteractionProgress(id, patch);
            },
          }
        : {}),
      flueDispatch,
      failureLog,
      presentationState,
      progressiveAttributionProven: true,
      onUsagePersistence: (event) => {
        // A local store records synchronously, exactly as before. Over RPC it
        // is coverage bookkeeping only: it never fails or delays the turn.
        const recorded = ports.turnJobs.recordUsagePersistence(job.id, event);
        if (recorded instanceof Promise) {
          void recorded.catch(() => console.warn('[chickpea] usage persistence record failed'));
        }
      },
      onInteractionIntent: async (intent) => {
        await ports.turnJobs.recordInteractionIntent(job.id, intent);
        if (intent.disposition !== 'work') return;
        activeWorkKey = slackAgentThreadKey(job.turn, job.assignment);
        await ports.slack.setActiveWork(activeWorkKey, job.id, true);
      },
      onCodingTaskStarted: async () => {
        codingTaskSeen = true;
        if (activeWorkKey) await ports.slack.markCodingActiveWork(activeWorkKey, job.id);
      },
      ...(codingTaskStarted ? { codingTaskStarted: true } : {}),
      ...(job.progress.slackInteraction
        ? { interactionProgress: job.progress.slackInteraction }
        : {}),
      onInteractionProgress: async (patch) => {
        await ports.turnJobs.recordSlackInteractionProgress(job.id, patch);
      },
      onPublicMessageDelivered: (delivery) => {
        agentAsks.note(delivery);
        return recordDeliveredSlackAgentMessage(ports.config, job.turn, job.assignment, delivery);
      },
      onFrontDeskHandoff: (request) => {
        frontDeskHandoff = request;
        // The state store wakes the Agent's runner now, about two seconds
        // before the takeover is admitted (TagStateStore.noteFrontDeskHandoff).
        // The run never waits for it, and a failure fails nothing.
        try {
          void Promise.resolve(ports.slack.noteFrontDeskHandoff?.({
            workspaceId: request.turn.workspaceId,
            channelId: request.turn.channelId,
            threadTs: request.turn.threadTs,
            messageTs: request.turn.messageTs,
            agentId: request.agentId,
            decidedAt: Date.now(),
          })).catch(() => undefined);
        } catch {
          // The hand-off addresses the runner either way.
        }
      },
      ...(replayText === undefined ? {} : { replayText }),
      locallyStopped: () => job.stop?.role === 'stopped' || options.locallyStopped?.() === true,
      ...(workspace ? { workspaceStopRecorded: async () => await options.stopRecorded?.() === true } : {}),
      stopEnding: stoppedEnding,
      ...(job.previousStop ? { previousStop: job.previousStop } : {}),
      beforeDelivery: persistSandboxProgress,
      // Record terminal delivery before runTurn's post-delivery Sandbox
      // turn close. A hung control-plane call must never leave an
      // already-posted Slack final eligible for relay retry.
      onDelivered: async (outcome) => {
        // The Slack final is posted: nothing may re-run the turn from here,
        // even when recording it below fails.
        delivered = true;
        // A stop that reached a run which finished first (R22).
        const raced = outcome !== 'stopped' && await stopKnown();
        const settled = await ports.turnJobs.markDelivered(job.id);
        if (frozenPlan?.runtimeModelRoute?.source === 'native_engine' && ports.turnJobs.waitingIds) {
          try {
            const waiting = ports.turnJobs.waitingIds(job.id);
            if (waiting.length || settled.length) {
              const { recordSteering } = await import('../observability/native-steering.ts');
              recordSteering(job.id, waiting, startMembers, settled, outcome === 'stopped', turnLatency.timeline?.steering,
                flueDispatch.dispatchReceipt?.submissionId ?? flueDispatch.earlySubmissionId);
            }
          } catch { /* A missing observation cannot affect delivery. */ }
        }
        // Coding work a stop could not confirm keeps its marker until it expires.
        if (activeWorkKey && !keepCodingActiveWork) {
          await ports.slack.setActiveWork(activeWorkKey, job.id, false);
        }
        // The follow-ups this reply answered, before the thread's next turn.
        await removeEndedReceipts(settled, client, (id, patch) =>
          ports.turnJobs.recordSlackInteractionProgress(id, patch));
        if (outcome) {
          ports.telemetry.capture({
            event: 'run_completed',
            workspaceId: job.turn.workspaceId,
            agentId: job.assignment.agentId,
            triggerKind: 'interactive',
            outcome,
          });
        }
        if (raced) {
          await tellStopperAlreadyFinished(job.turn, (outcome) => ports.turnJobs.finishStop(job.id, outcome), client);
        }
        // Teammates this reply asked, once it is recorded as delivered. A
        // stopped run, or one someone tried to stop, asks nobody.
        if (outcome !== 'stopped' && !raced) await agentAsks.flush(outcome);
        if (outcome === 'succeeded' && !raced && frontDeskHandoff && ports.dispatchFrontDeskHandoff) {
          await ports.dispatchFrontDeskHandoff(frontDeskHandoff).catch((error: unknown) => {
            console.warn('[chickpea] front desk hand-off dispatch failed:', errorKind(error));
          });
        }
        const scope = installationScopeOf(ports.env);
        if (outcome === 'succeeded' && scope) await reportInteractiveDelivery(scope.installationId);
      },
      onDeferredTerminal: async () => {
        deferredTerminal = true;
        if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
      },
    });
    if (deferredTerminal) return true;
    // Delivery was tombstoned at the exact presentation boundary above.
    // Claims stay held — a completed turn never re-runs.
    return true;
  } catch (err) {
    // Any failure after the terminal presentation boundary is cleanup, not a
    // failed turn. The durable tombstone prevents a duplicate final; keep the
    // claims held and let a later thread turn start normally. Checked first:
    // nothing below may post a second final once one is out.
    if (delivered) {
      console.warn('[chickpea] post-delivery cleanup did not complete');
      return true;
    }
    await attemptRecorded;
    if (workspace) return holdWorkspaceTurn();
    const unstaged = err instanceof WebTurnUnstaged && webWaitOpen(job, Date.now());
    if (stopRefused || unstaged) {
      // Nothing was dispatched: give the attempt back and wait like a held row.
      await Promise.resolve(ports.turnJobs.recordAttempt(job.id, job.attempts)).catch(() => undefined);
      if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
      options.onRetry(unstaged ? WEB_CONVERSATION_SUPPORT_RETRY_MS : TURN_STOP_HOLD_RETRY_MS);
      return false;
    }
    // A disconnect that escaped the turn unmapped (thrown before it began)
    // is the same outage.
    if (err instanceof StateStoreUnavailable ||
        (!(err instanceof AgentPromptFailure) && isStateStoreDisconnect(err))) {
      const since = flueDispatch.dispatchReceipt?.acceptedAt ??
        (job.enqueuedAt === undefined ? undefined : new Date(job.enqueuedAt).toISOString());
      if (alarmYieldIsFree(since, Date.now())) {
        // A runner's state store is being replaced. Retry without spending
        // an attempt; a dispatched turn reattaches to its submission.
        options.onRetry(undefined, 'state_store_unavailable');
        await Promise.resolve(ports.turnJobs.recordAttempt(job.id, job.attempts)).catch(() => undefined);
        console.warn('[chickpea] state store unavailable; the turn will be retried');
        return false;
      }
      // Past the submission's durability, retries spend attempts, so the
      // existing caps end the turn with the recovery notice.
      console.warn('[chickpea] state store still unavailable past the turn durability');
    }
    let terminalError = err;
    if (err instanceof AgentObservationYield ||
        interruptedAfterYield(err, options.control?.signal, flueDispatch.dispatchReceipt)) {
      if (alarmYieldIsFree(flueDispatch.dispatchReceipt?.acceptedAt, Date.now())) {
        // The alarm stopped observing on purpose; nothing failed. Restore
        // the attempt count so a long turn never spends its reattachment
        // budget on yields, and keep its receipt, active work, and claims.
        await ports.turnJobs.recordAttempt(job.id, job.attempts);
        const interruption = err instanceof AgentObservationYield ? err.cause : err;
        if (interruption === undefined) {
          console.info('[chickpea] Flue turn yielded for reattachment by the next alarm');
        } else {
          // A code update resets this runner and what it reads together, so
          // the platform's reset can surface before the yield does. Name it.
          console.info('[chickpea] Flue turn yielded for reattachment by the next alarm', {
            interruptedBy: attemptFailureFacts(interruption),
          });
        }
        return false;
      }
      // Past its durability the submission should have settled. Spend
      // attempts from here so the bounded reattachment policy below ends
      // it with the durable recovery notice.
      if (!(err instanceof AgentObservationYield)) terminalError = new AgentObservationYield(err);
      console.warn('[chickpea] Flue turn outlived its submission durability');
    }
    if (stopEnding || stoppedBeforeDispatch) {
      // The stopped ending posts its note and nothing else, never a failure
      // text or recovery notice: a later attempt replays the same ending,
      // which posts the note once. Past the bound it gives up quietly.
      console.warn('[chickpea] stopped ending will retry', { causes: attemptFailureFacts(err) });
      if (attempt >= MAX_POST_DISPATCH_ATTEMPTS) {
        if (job.runId) {
          await abandonTerminalSlackPresentationBestEffort({
            runId: job.runId,
            state: presentationState,
            client,
            requireUnresolvedDelivery: true,
          });
        }
        await ports.turnJobs.markError(job.id);
        if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
        return true;
      }
      options.onRetry(retryableDependencyRetryAfterMs(err));
      return false;
    }
    if (err instanceof AgentPromptFailure && err.recoveryRequired) {
      console.error('[chickpea] Flue turn requires operator reconciliation');
      return deliverRecoveryFailure('flue_dispatch_reconciliation_required', err);
    }
    if (flueDispatch.dispatchEnvelope) {
      console.error('[chickpea] durable reattachment failed:', {
        causes: attemptFailureFacts(err),
      });
      // A dispatched turn is never discarded or replaced. A later alarm
      // replays its admission key, receipt read, or terminal settlement.
      if (attempt >= MAX_POST_DISPATCH_ATTEMPTS) {
        console.error('[chickpea] Flue turn exhausted durable reattachment attempts');
        return deliverRecoveryFailure('post_dispatch_attempts_exhausted', terminalError);
      } else {
        // A rate-limited Slack/gateway call carries its own Retry-After.
        options.onRetry(retryableDependencyRetryAfterMs(err));
      }
      if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
      console.warn('[chickpea] Flue turn retained for durable reattachment');
      return false;
    }
    if (attempt >= MAX_TURN_ATTEMPTS) {
      // Terminal: best-effort sanitized final so the thread is not left
      // silent, then release the claims (parity with the node .catch's
      // "failed delivery frees the claim") and tombstone so no further
      // attempt runs.
      let noticeError: unknown;
      const posted = await deliverAgentFailureFinal(
        job.turn,
        job.assignment,
        client,
        ports.env,
        (delivery) =>
          recordDeliveredSlackAgentMessage(
            ports.config,
            job.turn,
            job.assignment,
            delivery,
          ),
        {
          state: presentationState,
          ...(job.runId ? { runId: job.runId } : {}),
          ...(ports.settingsStore ? { settingsStore: ports.settingsStore } : {}),
        },
      ).then(() => true, error => { noticeError = error; return false; });
      // The failure final may be posted: settle the row first, so a failed
      // release below can never let a later attempt post a second final.
      await ports.turnJobs.markError(job.id);
      await failureLog.failed(err, posted ? 'posted' : 'unknown', undefined, noticeError);
      if (activeWorkKey) await ports.slack.setActiveWork(activeWorkKey, job.id, false);
      // The turn is settled; a claim that cannot be released now only keeps
      // deduplicating until the terminal row ages out.
      for (const key of [job.evtKey, job.msgKey, `decision:${job.msgKey}`]) {
        try {
          await ports.slack.release(key);
        } catch {
          console.warn('[chickpea] a settled turn kept one of its claims');
        }
      }
      return true;
    } else {
      options.onRetry(retryableDependencyRetryAfterMs(err));
      return false;
    }
  }
}

/**
 * What a stopped run's note says (KTD3, R5, R6, R23), from the stop's ending
 * and what the host can see of the run. Shared with the Node relay (KTD16).
 * `keepCodingActiveWork`: a coding job's stop is not confirmed settled, so
 * the thread's coding active-work marker must stay until it expires.
 */
export function stopNoteFacts(input: {
  finished: TurnStopFinish;
  /** The stopped turn never dispatched: its own message was never read. */
  beforeDispatch: boolean;
  /** The stopped row's recorded progress. */
  progress: TurnProgress;
  /** The coding Sandbox's progress for this turn, when the turn used it. */
  sandboxProgress?: TurnProgress;
  /** The run delegated or ran coding work. */
  codingRan: boolean;
  /** The coding workers' stop confirmation, where the executor runs the cascade. */
  report?: CodingTaskStopReport;
}): { facts: SlackStopNoteFacts; keepCodingActiveWork: boolean } {
  const { finished, report } = input;
  // R23: a job whose stop is unconfirmed may still be running; without a
  // report, any coding work the run did is unconfirmed.
  const windingDown = report
    ? !report.recordsRead || report.tasks.some((task) => !task.confirmed)
    : input.codingRan;
  const pullRequests: TurnPullRequestProgress[] = [
    ...(report?.tasks ?? []).flatMap((task) => task.pullRequest ? [task.pullRequest] : []),
    ...(input.sandboxProgress?.pullRequest ? [input.sandboxProgress.pullRequest] : []),
    ...(input.progress.pullRequest ? [input.progress.pullRequest] : []),
  ];
  return {
    facts: {
      stopperUserId: finished.record.stopperUserId,
      unread: (finished.outcome === 'dropped' ? finished.count - finished.read : 0) + (input.beforeDispatch ? 1 : 0),
      pullRequests,
      windingDown,
    },
    keepCodingActiveWork: report ? !report.allSettled : input.codingRan,
  };
}

/**
 * A dispatch preparation the row's stop record refused (TurnJobStopRefusal),
 * as run-turn must see it: retryable, so it passes through without a
 * failure final, and the executor gives the attempt back and waits like a
 * held row. Shared with the Node relay (KTD16).
 */
export function stopRefusedDispatch(refusal: unknown): AgentPromptFailure {
  return new AgentPromptFailure('agent', 409, false, true, refusal);
}

/**
 * The 👀 of messages that ended without a turn of their own (KTD3, KTD9), or
 * the 👍 that replaced it once a run read one: the rows a stop dropped, and
 * the follow-ups a delivered reply answered (removed as the reply posts, so
 * none still shows unread while the thread's next turn runs). Each receipt
 * Chickpea added when its message arrived mid-run comes off that message
 * here, and is finished. Only receipts Chickpea recorded as its own are
 * listed (TurnEndedRow). Best effort and content-free: a failure leaves the
 * row's receipt pending for the durable interaction cleanup. Rows a stop
 * released keep theirs for their own turn. Shared with the Node relay (KTD16).
 */
export async function removeEndedReceipts(
  rows: readonly TurnEndedRow[],
  client: Pick<SlackInstallationExecutionContext['client'], 'reactions'>,
  recordProgress: (id: string, patch: SlackInteractionProgressPatch) => MaybePromise<unknown>,
): Promise<void> {
  for (const row of rows) {
    if (!row.receipt) continue;
    try {
      await removeSlackReceipt(client, row.receipt);
      await recordProgress(row.id, {
        acknowledgment: { ...row.receipt, created: true, cleanup: 'done' },
      });
    } catch {
      console.warn('[chickpea] a message that ended without its own turn kept its reaction for now');
    }
  }
}

/**
 * R22: a stop reached a run that had already finished. Its answer posted as
 * usual and the rows the stop held run as ordinary turns (the delivery
 * released them); the person who stopped it is told privately. Call it after
 * the turn is marked delivered, so it is never repeated. Best effort; shared
 * with the Node relay (KTD16).
 */
export async function tellStopperAlreadyFinished(
  turn: NormalizedSlackTurn,
  finishStop: (outcome: 'released') => MaybePromise<TurnStopFinish | undefined>,
  client: Pick<SlackInstallationExecutionContext['client'], 'chat'>,
): Promise<void> {
  try {
    const finished = await finishStop('released');
    // A stop whose ending dropped rows did stop a run: its note said so.
    if (finished?.outcome !== 'released') return;
    await postSteeringReply(
      client,
      { ...steeringReplyTarget(turn), userId: finished.record.stopperUserId },
      STOP_ALREADY_FINISHED_TEXT,
    );
  } catch {
    console.warn('[chickpea] the note to a stopper whose run had finished was not sent');
  }
}

/**
 * A dispatched turn whose observation was already stopped on purpose (the
 * alarm budget, or a code update that superseded this runner) and then failed
 * with an interruption rather than a decided outcome: the platform resets this
 * runner and the objects it reads together, so the reset often surfaces before
 * the yield does. Nothing settled; it is the same yield. Only a recognised
 * interruption qualifies: the platform's reset, a state store disconnect, or a
 * retryable transport failure. Any other error (a bug in this code, a settled
 * failure, a reconciliation requirement) keeps its meaning.
 */
function interruptedAfterYield(
  err: unknown,
  signal: AbortSignal | undefined,
  receipt: FlueDispatchReceiptV1 | undefined,
): boolean {
  if (!signal?.aborted || !receipt) return false;
  if (isPlatformReset(err) || isStateStoreDisconnect(err)) return true;
  return err instanceof AgentPromptFailure && err.retryable && !err.recoveryRequired;
}
